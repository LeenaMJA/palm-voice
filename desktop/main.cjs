'use strict';

const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, dialog, ipcMain, session, shell, systemPreferences } = require('electron');

const PORT = 43179;
const STUDIO_ORIGIN = 'http://127.0.0.1:' + PORT;
const MUSIC_ORIGIN = 'https://music.apple.com';
const APPLE_SIGN_IN_HOSTS = new Set([
  'authorize.music.apple.com',
  'account.apple.com',
  'appleid.apple.com',
  'idmsa.apple.com',
]);

let studioWindow;
let backend;
let quitting = false;
let mediaPermissions = Promise.resolve();

function parseURL(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isStudio(value) {
  return parseURL(value)?.origin === STUDIO_ORIGIN;
}

function isAppleSignIn(value) {
  const url = parseURL(value);
  return url?.protocol === 'https:' && APPLE_SIGN_IN_HOSTS.has(url.hostname);
}

function openMusic(url) {
  if (url === undefined) {
    if (process.platform === 'darwin') return shell.openPath('/System/Applications/Music.app').then((error) => !error);
    return shell.openExternal(MUSIC_ORIGIN).then(() => true);
  }
  if (typeof url !== 'string') return Promise.resolve(false);
  const music = parseURL(url);
  if (music?.origin !== MUSIC_ORIGIN || music.username || music.password) return Promise.resolve(false);
  return shell.openExternal(music.href).then(() => true);
}

function configurePermissions() {
  const studio = session.defaultSession;
  studio.setPermissionCheckHandler((contents, permission, requestingOrigin) => {
    return contents === studioWindow?.webContents && permission === 'media' && isStudio(requestingOrigin);
  });
  studio.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (contents !== studioWindow?.webContents || permission !== 'media' || !isStudio(details.requestingUrl)) {
      callback(false);
      return;
    }
    if (process.platform !== 'darwin') {
      callback(true);
      return;
    }
    const devices = new Set((details.mediaTypes ?? []).map((type) => ({ audio: 'microphone', video: 'camera' })[type]).filter(Boolean));
    mediaPermissions = mediaPermissions.then(async () => {
      for (const device of devices) {
        if (!await systemPreferences.askForMediaAccess(device)) return false;
      }
      return true;
    }).catch(() => false);
    mediaPermissions.then(callback);
  });
}

function attachSignInControls(contents) {
  function allowApple(event, url) {
    if (!isAppleSignIn(url) && parseURL(url)?.origin !== MUSIC_ORIGIN) event.preventDefault();
  }
  contents.on('will-navigate', allowApple);
  contents.on('will-redirect', allowApple);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

function createWindow() {
  studioWindow = new BrowserWindow({
    title: 'Palm Voice',
    width: 1350,
    height: 930,
    minWidth: 480,
    minHeight: 610,
    backgroundColor: '#13121a',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  function allowStudio(event, url) {
    if (!isStudio(url)) event.preventDefault();
  }
  studioWindow.webContents.on('will-navigate', allowStudio);
  studioWindow.webContents.on('will-redirect', allowStudio);
  studioWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAppleSignIn(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          title: 'Sign in to Apple Music',
          width: 560,
          height: 700,
          autoHideMenuBar: true,
          webPreferences: { preload: '', nodeIntegration: false, contextIsolation: true, sandbox: true },
        },
      };
    }
    if (parseURL(url)?.origin === MUSIC_ORIGIN) void openMusic(url).catch(() => {});
    return { action: 'deny' };
  });
  studioWindow.webContents.on('did-create-window', (popup) => attachSignInControls(popup.webContents));
  studioWindow.once('ready-to-show', () => studioWindow?.show());
  studioWindow.on('closed', () => { studioWindow = null; });
  return studioWindow.loadURL(STUDIO_ORIGIN + '/');
}

function launchBackend() {
  const backendDir = path.join(process.resourcesPath, 'backend');
  // Stock macOS Electron reports itself as unbundled when its executable keeps
  // the name Electron. The build puts this entry point in Resources/app.
  const installedAppDir = path.join(process.resourcesPath, 'app');
  const bundled = app.isPackaged || path.resolve(__dirname) === path.resolve(installedAppDir);
  const studioDir = bundled ? path.join(__dirname, 'studio') : path.resolve(__dirname, '..');
  const server = path.join(studioDir, 'server.py');
  const python = bundled ? path.join(backendDir, 'python', 'bin', 'python3.12') : 'python3';
  const localModel = path.join(backendDir, 'models');
  const modelDirectory = existsSync(localModel)
    ? localModel
    : process.env.PALM_VOICE_MODEL_DIR || path.join(app.getPath('userData'), 'models');

  if (!existsSync(server) || (bundled && !existsSync(python))) {
    throw new Error('Palm Voice is missing files needed to start. Extract the complete app and try again.');
  }

  return new Promise((resolve, reject) => {
    const child = spawn(python, [
      server, '--host', '127.0.0.1', '--port', String(PORT), '--watch-parent',
    ], {
      cwd: studioDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...(bundled ? {
          PYTHONHOME: '',
          PYTHONPATH: '',
          SSL_CERT_FILE: path.join(backendDir, 'python', 'lib', 'python3.12', 'site-packages', 'certifi', 'cacert.pem'),
        } : {}),
        PATH: path.join(backendDir, 'bin') + path.delimiter + (process.env.PATH || '/usr/bin:/bin'),
        PALM_VOICE_MODEL_DIR: modelDirectory,
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONNOUSERSITE: '1',
      },
    });
    backend = child;
    let stdout = '';
    let stderr = '';
    let ready = false;
    const timeout = setTimeout(() => reject(new Error('The local audio service took too long to start.')), 15000);

    child.stdout.on('data', (chunk) => {
      if (ready) return;
      stdout = (stdout + chunk.toString()).slice(-4000);
      if (stdout.includes('Palm Voice is running at http://localhost:' + PORT + '/')) {
        ready = true;
        clearTimeout(timeout);
        resolve();
      }
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-1500); });
    child.on('error', (error) => {
      clearTimeout(timeout);
      if (!ready) reject(error);
      else if (!quitting) showStartupError(error);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timeout);
      if (backend === child) backend = null;
      const message = stderr.trim() || 'The local audio service exited (' + (signal || code) + ').';
      if (!ready) reject(new Error(message));
      else if (!quitting) showStartupError(new Error(message));
    });
  });
}

function showStartupError(error) {
  if (quitting) return;
  dialog.showErrorBox('Palm Voice could not start', error.message);
  app.quit();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (studioWindow?.isMinimized()) studioWindow.restore();
    studioWindow?.focus();
  });
  app.on('before-quit', () => {
    quitting = true;
    backend?.stdin.end();
    backend?.kill();
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(async () => {
    ipcMain.handle('palm-voice:open-apple-music', (event, url) => {
      if (event.sender !== studioWindow?.webContents || !isStudio(event.senderFrame?.url)) return false;
      return openMusic(url);
    });
    configurePermissions();
    await launchBackend();
    await createWindow();
  }).catch(showStartupError);
}

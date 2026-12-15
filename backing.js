import { AppleMusic, parseAppleMusicLink } from './apple-music.js';

const byId = (id) => document.getElementById(id);
const picker = byId('backing-file');
const separate = byId('separate');
const player = byId('backing-audio');
const download = byId('download-instrumental');
const appleAccount = byId('apple-account');
const appleConnect = byId('apple-connect');
const appleDisconnect = byId('apple-disconnect');
const applePause = byId('apple-pause');
const appleSearch = byId('apple-search');
const appleResults = byId('apple-results');
const appleEmbed = byId('apple-embed');
const closeApplePlayer = byId('apple-close-player');
const openAppleApp = byId('apple-open-app');
const desktopAppleMusic = typeof window.palmVoiceDesktop?.openAppleMusic === 'function';

let audioUrl = null;
let instrumentalUrl = null;
let separationLimits = null;
let music = null;
let backingForLayers = null;
let backingVersion = 0;

export function getLayerBacking(pause = true) {
  if (pause && backingForLayers) {
    player.pause();
    if (!appleEmbed.hidden) closeEmbed();
    if (music?.status.playing) void music.pause().catch(() => {});
  }
  return backingForLayers;
}

async function prepareLayerBacking(file) {
  const version = ++backingVersion;
  backingForLayers = null;
  try {
    const decoder = new OfflineAudioContext(2, 1, 48000);
    const buffer = await decoder.decodeAudioData(await file.arrayBuffer());
    if (version === backingVersion) {
      const channels = Array.from({ length: Math.min(2, buffer.numberOfChannels) }, (_, index) => buffer.getChannelData(index));
      backingForLayers = { id: 'backing-file', channels, sampleRate: buffer.sampleRate, gain: 0.6 };
    }
  } catch {
    // The browser may still be able to play the file in the standalone player.
  }
}

function status(id, text, error = false) {
  const element = byId(id + '-status');
  element.hidden = !text;
  element.textContent = text;
  element.dataset.error = String(error);
}

function closeEmbed() {
  appleEmbed.replaceChildren();
  appleEmbed.hidden = true;
  closeApplePlayer.hidden = true;
}

async function openDesktopAppleMusic(url, title) {
  try {
    const opened = await window.palmVoiceDesktop.openAppleMusic(url);
    if (opened === false) throw new Error('Apple Music did not open.');
    status('apple', title ? 'Opened ' + title + ' on Apple Music.' : 'Apple Music opened.');
  } catch {
    status('apple', 'Couldn’t open Apple Music. Try again or open the Music app on your Mac.', true);
  }
}

if (desktopAppleMusic) {
  byId('apple-open-link').textContent = 'Open link';
  byId('apple-desktop-note').hidden = false;
  openAppleApp.hidden = false;
  openAppleApp.addEventListener('click', () => void openDesktopAppleMusic());
}

function selectPanel(apple) {
  byId('file-tab').setAttribute('aria-pressed', String(!apple));
  byId('apple-tab').setAttribute('aria-pressed', String(apple));
  byId('file-panel').hidden = apple;
  byId('apple-panel').hidden = !apple;
}

byId('file-tab').addEventListener('click', () => selectPanel(false));
byId('apple-tab').addEventListener('click', () => selectPanel(true));

function clearFile() {
  backingVersion++;
  backingForLayers = null;
  player.pause();
  player.removeAttribute('src');
  player.load();
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  if (instrumentalUrl) URL.revokeObjectURL(instrumentalUrl);
  audioUrl = null;
  instrumentalUrl = null;
  byId('file-player').hidden = true;
  download.hidden = true;
}

function showPlayer(url) {
  player.src = url;
  player.volume = 0.6;
  byId('file-player').hidden = false;
}

picker.addEventListener('change', () => {
  const file = picker.files[0];
  clearFile();
  separate.disabled = !file;
  byId('use-backing').disabled = !file;
  byId('backing-filename').textContent = file?.name ?? 'No file selected';
  status('file', '');
});

player.addEventListener('play', () => {
  if (!appleEmbed.hidden) closeEmbed();
  if (music?.status.playing) void music.pause().catch(() => {});
});

player.addEventListener('error', () => {
  if (player.getAttribute('src')) status('file', 'Your browser couldn’t play this audio file.', true);
});

byId('use-backing').addEventListener('click', () => {
  const file = picker.files[0];
  if (!file) return;
  if (!audioUrl) audioUrl = URL.createObjectURL(file);
  if (player.src !== audioUrl) void prepareLayerBacking(file);
  if (player.src !== audioUrl) showPlayer(audioUrl);
  void player.play().catch(() => status('file', 'Use the audio player to start playback.', true));
});

async function getSeparationLimits() {
  if (separationLimits?.available) return separationLimits;
  const response = await fetch('./api/separation');
  if (!response.ok) return null;
  separationLimits = await response.json();
  return separationLimits;
}

separate.addEventListener('click', async () => {
  const file = picker.files[0];
  if (!file) return;
  separate.disabled = true;
  picker.disabled = true;
  status('file', 'Preparing vocal separation…');
  try {
    const limits = await getSeparationLimits();
    if (!limits?.available) {
      status('file', limits?.reason || 'Vocal separation is unavailable on this server. You can still play an existing instrumental.', true);
      return;
    }
    if (limits.maxBytes && file.size > limits.maxBytes) {
      status('file', 'Choose a file smaller than ' + Math.floor(limits.maxBytes / 1024 ** 2) + ' MiB.', true);
      return;
    }
    status('file', 'Separating the vocals. This can take a few minutes for a full song.');
    let response = await fetch('./api/separate', {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Audio-Name': encodeURIComponent(file.name),
        'Prefer': 'respond-async',
      },
      body: file,
    });
    if (response.status === 202) {
      const { jobId } = await response.json();
      if (typeof jobId !== 'string' || !jobId) throw new Error('Missing separation job ID.');
      do {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        response = await fetch('./api/separation/' + encodeURIComponent(jobId), { cache: 'no-store' });
        if (response.status === 202) {
          const { progress } = await response.json();
          if (Number.isFinite(progress) && progress > 0) {
            status('file', 'Separating the vocals · ' + Math.floor(Math.min(1, progress) * 100) + '%');
          }
        }
      } while (response.status === 202);
    }
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      status('file', result?.error || 'Vocal separation failed. Check the file and try again.', true);
      return;
    }
    const instrumental = await response.blob();
    if (instrumentalUrl) URL.revokeObjectURL(instrumentalUrl);
    instrumentalUrl = URL.createObjectURL(instrumental);
    showPlayer(instrumentalUrl);
    void prepareLayerBacking(instrumental);
    download.href = instrumentalUrl;
    download.download = file.name.replace(/\.[^.]+$/, '') + ' - instrumental.wav';
    download.hidden = false;
    status('file', 'Instrumental ready to play or download.');
  } catch {
    status('file', 'Couldn’t reach the vocal separation service. You can still play the original file.', true);
  } finally {
    picker.disabled = false;
    separate.disabled = false;
  }
});

function renderApple({ configured, connected, playing }) {
  byId('apple-configure-details').hidden = configured;
  appleAccount.hidden = !configured;
  appleConnect.hidden = connected;
  appleDisconnect.hidden = !connected;
  appleSearch.hidden = !connected;
  applePause.hidden = desktopAppleMusic || !playing;
  appleResults.hidden = !connected || !appleResults.childElementCount;
}

byId('apple-configure').addEventListener('submit', async (event) => {
  event.preventDefault();
  const setup = byId('apple-setup');
  const tokenInput = byId('apple-token');
  const token = tokenInput.value.trim();
  if (!token) return;
  setup.disabled = true;
  status('apple', 'Loading MusicKit…');
  try {
    if (!music) music = new AppleMusic(renderApple);
    await music.configure(token);
    tokenInput.value = '';
    renderApple(music.status);
    status('apple', 'MusicKit is ready. Connect to sign in with Apple.');
  } catch {
    status('apple', 'MusicKit setup failed. Check that the developer token is valid for this site and try again.', true);
  } finally {
    setup.disabled = false;
  }
});

appleConnect.addEventListener('click', async () => {
  appleConnect.disabled = true;
  status('apple', 'Waiting for Apple sign-in…');
  try {
    await music.connect();
    renderApple(music.status);
    status('apple', music.status.connected ? 'Apple Music connected.' : 'Apple Music sign-in was not completed.');
  } catch {
    status('apple', 'Apple Music sign-in was blocked or canceled. Allow the Apple sign-in window and try again.', true);
  } finally {
    appleConnect.disabled = false;
  }
});

appleDisconnect.addEventListener('click', async () => {
  try {
    await music.disconnect();
    appleResults.replaceChildren();
    renderApple(music.status);
    status('apple', 'Apple Music disconnected.');
  } catch {
    status('apple', 'Couldn’t disconnect Apple Music. Try again.', true);
  }
});

applePause.addEventListener('click', async () => {
  try {
    await music.pause();
    renderApple(music.status);
    status('apple', 'Backing track paused.');
  } catch {
    status('apple', 'Couldn’t pause the backing track.', true);
  }
});

function showResults(songs) {
  const rows = songs.map((song) => {
    const row = document.createElement('li');
    const info = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = song.title;
    const artist = document.createElement('span');
    artist.textContent = [song.artist, song.album].filter(Boolean).join(' · ');
    info.append(title, artist);
    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'secondary-button';
    play.textContent = desktopAppleMusic ? 'Open in Apple Music' : 'Play';
    play.setAttribute('aria-label', desktopAppleMusic ? 'Open ' + song.title + ' in Apple Music' : 'Play ' + song.title);
    play.addEventListener('click', async () => {
      if (desktopAppleMusic) {
        if (song.url) {
          player.pause();
          await openDesktopAppleMusic(song.url, song.title);
        } else {
          status('apple', 'Apple Music didn’t provide a link for this track.', true);
        }
        return;
      }
      player.pause();
      closeEmbed();
      play.disabled = true;
      status('apple', 'Loading ' + song.title + '…');
      try {
        await music.play(song.id);
        renderApple(music.status);
        status('apple', 'Playing ' + song.title + '.');
      } catch {
        status('apple', 'Apple Music couldn’t play this track. Full playback requires an active subscription and regional availability.', true);
      } finally {
        play.disabled = false;
      }
    });
    row.append(info, play);
    return row;
  });
  appleResults.replaceChildren(...rows);
  renderApple(music.status);
}

appleSearch.addEventListener('submit', async (event) => {
  event.preventDefault();
  const query = byId('apple-query').value.trim();
  if (!query) return;
  const settings = { instrumentalsOnly: byId('apple-instrumental').checked };
  const button = byId('apple-find');
  button.disabled = true;
  status('apple', 'Searching Apple Music…');
  try {
    const songs = await music.search(query, settings);
    showResults(songs);
    status('apple', songs.length ? '' : 'No matching tracks. Try a different title or artist.');
  } catch {
    status('apple', 'Apple Music search failed. Check the connection and try again.', true);
  } finally {
    button.disabled = false;
  }
});

byId('apple-link-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const url = parseAppleMusicLink(byId('apple-link').value.trim());
  if (!url) {
    status('apple', 'Paste an Apple Music song, album, or playlist link.', true);
    return;
  }
  player.pause();
  if (desktopAppleMusic) {
    void openDesktopAppleMusic(url.href);
    return;
  }
  if (music?.status.playing) void music.pause().catch(() => {});
  const embedUrl = new URL('https://embed.music.apple.com' + url.pathname);
  const track = url.searchParams.get('i');
  if (track && /^\d+$/.test(track)) embedUrl.searchParams.set('i', track);
  const frame = document.createElement('iframe');
  frame.src = embedUrl.href;
  frame.title = 'Apple Music player';
  frame.allow = 'autoplay *; encrypted-media *; fullscreen *';
  frame.setAttribute('sandbox', 'allow-forms allow-popups allow-popups-to-escape-sandbox allow-same-origin allow-scripts allow-storage-access-by-user-activation allow-top-navigation-by-user-activation');
  frame.height = track || url.pathname.includes('/song/') ? '175' : '350';
  appleEmbed.replaceChildren(frame);
  appleEmbed.hidden = false;
  closeApplePlayer.hidden = false;
  status('apple', '');
});

closeApplePlayer.addEventListener('click', closeEmbed);

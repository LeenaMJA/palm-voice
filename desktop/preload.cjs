'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('palmVoiceDesktop', Object.freeze({
  openAppleMusic: (url) => ipcRenderer.invoke('palm-voice:open-apple-music', url),
}));

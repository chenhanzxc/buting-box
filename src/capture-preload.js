'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('captureApi', {
  onInit: (callback) => ipcRenderer.on('capture:init', (_e, data) => callback(data)),
  done: (rect) => ipcRenderer.send('capture:done', rect),
  cancel: () => ipcRenderer.send('capture:cancel')
});

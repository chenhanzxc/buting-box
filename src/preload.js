'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('box', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  runNow: () => ipcRenderer.invoke('task:run-now'),
  login: () => ipcRenderer.invoke('task:login'),
  getLastResult: () => ipcRenderer.invoke('task:last'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  checkEnv: () => ipcRenderer.invoke('env:check'),
  installEnvDeps: () => ipcRenderer.invoke('env:install'),
  getFallbackStatus: () => ipcRenderer.invoke('fallback:status'),
  repairFallback: () => ipcRenderer.invoke('fallback:repair'),
  getLogs: () => ipcRenderer.invoke('logs:get'),
  getVersion: () => ipcRenderer.invoke('app:version'),
  getHomepage: () => ipcRenderer.invoke('app:homepage'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  openCalculator: () => ipcRenderer.send('calculator:open'),
  getTheme: () => ipcRenderer.invoke('theme:get'),
  onTheme: (callback) => ipcRenderer.on('theme:set', (_e, theme) => callback(theme)),
  notifyTheme: (theme) => ipcRenderer.send('theme:changed', theme),
  startCapture: (options) => ipcRenderer.invoke('capture:start', options),
  getDefaultCaptureDir: () => ipcRenderer.invoke('capture:default-dir'),
  pickCaptureDir: () => ipcRenderer.invoke('capture:pick-dir'),
  onCaptureResult: (callback) => ipcRenderer.on('capture:result', (_e, data) => callback(data)),
  onNavigate: (callback) => ipcRenderer.on('nav:go', (_e, tab) => callback(tab)),
  onEnvFocus: (callback) => ipcRenderer.on('env:focus', () => callback()),
  onTaskResult: (callback) => ipcRenderer.on('task:result', (_e, data) => callback(data)),
  onUpdateResult: (callback) => ipcRenderer.on('update:result', (_e, data) => callback(data))
});

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('captureApi', {
  onInit: (callback) => ipcRenderer.on('capture:init', (_e, data) => callback(data)),
  onReset: (callback) => ipcRenderer.on('capture:reset', () => callback()),
  onPaint: (callback) => ipcRenderer.on('capture:paint', () => callback()),
  done: (rect) => ipcRenderer.send('capture:done', rect),
  cancel: () => ipcRenderer.send('capture:cancel'),
  // 渲染层已清空旧选区并载入新截图，主进程收到后再显示遮罩
  ready: () => ipcRenderer.send('capture:ready'),
  // 窗口 show() 后由渲染层在可见状态下回执「画面已提交」，主进程再显现
  painted: () => ipcRenderer.send('capture:painted')
});

'use strict';
/* Bridge for the panel mirror overlay window: receives panel
   clones to display, forwards user events to the main renderer. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('panelOverlay', {
  onRender: (cb) =>
    ipcRenderer.on('paradox:panel-overlay-render', (_e, p) => cb(p)),
  onCommand: (cb) =>
    ipcRenderer.on('paradox:panel-overlay-command', (_e, cmd) => cb(cmd)),
  sendEvent: (ev) => ipcRenderer.send('paradox:panel-overlay-event', ev)
});

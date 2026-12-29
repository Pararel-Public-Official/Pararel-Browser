'use strict';
/* Preload for the Hover & Click overlay window: receives chip
   render payloads from the main process and forwards pointer /
   key events back. State lives in the main renderer. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('crossOverlay', {
  onRender: (cb) =>
    ipcRenderer.on('paradox:cross-overlay-render', (_e, payload) =>
      cb(payload)
    ),
  sendEvent: (ev) => ipcRenderer.send('paradox:cross-overlay-event', ev)
});

'use strict';
/* Preload for the Pararel UI main-menu overlay window: receives
   item payloads from the main process and forwards clicks/keys
   back. State and action handlers live in the main renderer. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('menuOverlay', {
  onRender: (cb) =>
    ipcRenderer.on('paradox:menu-overlay-render', (_e, payload) =>
      cb(payload)
    ),
  sendEvent: (ev) => ipcRenderer.send('paradox:menu-overlay-event', ev)
});

'use strict';
/* Bridge for the translated-PDF viewer overlay window: receives
   the PDF bytes and translated page blocks from the main
   process, forwards viewer events back. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pdfOverlay', {
  onRender: (cb) =>
    ipcRenderer.on('paradox:pdf-overlay-render', (_e, p) => cb(p)),
  sendEvent: (ev) => ipcRenderer.send('paradox:pdf-overlay-event', ev)
});

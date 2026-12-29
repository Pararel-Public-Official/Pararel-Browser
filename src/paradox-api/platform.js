'use strict';
/* Pararel-ParadoX API — platform surface (x1.0-xp1.1).
   App, windows and layout, dialogs, clipboard, OS secret
   storage, images and the IPC transport. Adopted from the
   93-function ParadoX API spec shared by ParadoX's author;
   implemented independently on the Pararel side (major updates
   agree the spec together, implementations stay separate).
   Only this layer (and index.js) touches Electron directly;
   src/main.js must not require('electron') — guarded by
   test/paradox-api.test.js. Handles (window, view, image) are
   opaque to callers and handed back into this layer. */
const {
  app,
  BrowserWindow,
  WebContentsView,
  dialog,
  shell,
  clipboard,
  safeStorage,
  nativeImage,
  Menu,
  ipcMain
} = require('electron');

/* ---- app ---- */
function appPath(name) {
  return app.getPath(name);
}
function appVersion() {
  return app.getVersion();
}
function appLocale() {
  return app.getLocale();
}
function engineVersions() {
  return {
    electron: process.versions.electron || '',
    chrome: process.versions.chrome || '',
    node: process.versions.node || ''
  };
}
function isPackaged() {
  return !!app.isPackaged;
}
function gpuFeatureStatus() {
  return app.getGPUFeatureStatus();
}
function quitApp() {
  app.quit();
}
function disableHardwareAcceleration() {
  app.disableHardwareAcceleration();
}
function appendCommandSwitch(name, value) {
  if (value === undefined) app.commandLine.appendSwitch(name);
  else app.commandLine.appendSwitch(name, value);
}
function setFallbackUserAgent(ua) {
  app.userAgentFallback = ua;
}
function onAppEvent(name, handler) {
  app.on(name, handler);
}
function whenAppReady() {
  return app.whenReady();
}
function requestSingleInstanceLock() {
  return app.requestSingleInstanceLock();
}
/* Pararel extension of the spec surface: identity / userData
   placement must happen before ready and is platform work. */
function setAppName(name) {
  app.setName(name);
}
function setAppPath(name, value) {
  app.setPath(name, value);
}

/* ---- windows & layout ---- */
/* Window creation forces sandbox + contextIsolation + no Node
   here so callers never repeat it. Other webPreferences
   (preload, session, additionalArguments, ...) pass through. */
function createWindow(opts) {
  const o = Object.assign({}, opts || {});
  o.webPreferences = Object.assign({}, o.webPreferences || {}, {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true
  });
  return new BrowserWindow(o);
}
function createChromeView(opts) {
  const o = opts || {};
  return new WebContentsView({
    webPreferences: {
      session: o.session,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: o.preload || undefined,
      additionalArguments: o.additionalArguments || []
    }
  });
}
/* Single-window overlays (Pararel extension): popups that used
   to be transparent child BrowserWindows are WebContentsViews
   inside the one main window, stacked above the page view.
   A separate transparent window can swallow scroll/input on
   Wayland and can float over other apps on X11; a view inside
   the main window can do neither, and the page view underneath
   keeps its size (no shrink) while the popup's transparent
   parts show the page through. The window-shaped helpers below
   accept an overlay view as well as a real window, so callers
   keep one vocabulary. Bounds are main-window content
   coordinates for views. */
const overlayParents = new WeakMap(); // view -> parent window
function isOverlayView(handle) {
  return handle instanceof WebContentsView;
}
function createOverlayView(parent, opts) {
  const o = opts || {};
  const view = new WebContentsView({
    webPreferences: Object.assign({}, o.webPreferences || {}, {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    })
  });
  view.setBackgroundColor(o.backgroundColor || '#00000000');
  view.setBounds({
    x: 0,
    y: 0,
    width: Math.max(1, Math.round(o.width) || 1),
    height: Math.max(1, Math.round(o.height) || 1)
  });
  view.setVisible(false);
  overlayParents.set(view, parent);
  parent.contentView.addChildView(view);
  return view;
}
/* Re-adding a child view makes it the topmost view, which is
   how an overlay stays above page views created after it. */
function raiseOverlayView(view) {
  const parent = overlayParents.get(view);
  if (parent && !parent.isDestroyed()) parent.contentView.addChildView(view);
}
function destroyOverlayView(view) {
  const parent = overlayParents.get(view);
  if (parent && !parent.isDestroyed()) {
    try {
      parent.contentView.removeChildView(view);
    } catch (_e) {
      /* already removed */
    }
  }
  overlayParents.delete(view);
  try {
    view.webContents.close();
  } catch (_e) {
    /* already gone */
  }
}
function getAppPath() {
  return app.getAppPath();
}
function isWindowDestroyed(win) {
  if (!win) return true;
  if (isOverlayView(win)) return win.webContents.isDestroyed();
  return win.isDestroyed();
}
function focusWindow(win) {
  if (!win || isWindowDestroyed(win)) return;
  if (isOverlayView(win)) win.webContents.focus();
  else {
    win.focus();
    /* With WebContentsView overlays inside the window,
       win.focus() alone does not give keyboard focus to the
       chrome renderer: after a focused overlay view hides,
       no webContents is focused and Tab / arrows reach
       nobody. Focus the chrome webContents explicitly. */
    if (win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.focus();
    }
  }
}
function showWindow(win) {
  if (!win || isWindowDestroyed(win)) return;
  if (isOverlayView(win)) {
    raiseOverlayView(win);
    win.setVisible(true);
  } else win.show();
}
function maximizeWindow(win) {
  if (win && !win.isDestroyed()) win.maximize();
}
function restoreWindow(win) {
  if (win && !win.isDestroyed()) win.restore();
}
function isWindowMinimized(win) {
  return !!(win && !win.isDestroyed() && win.isMinimized());
}
function closeWindow(win) {
  if (!win || isWindowDestroyed(win)) return;
  if (isOverlayView(win)) destroyOverlayView(win);
  else win.close();
}
function hideMenuBar(win) {
  if (win && !isOverlayView(win) && !win.isDestroyed())
    win.setMenuBarVisibility(false);
}
function windowContentSize(win) {
  return win.getContentSize();
}
function nativeWindowHandle(win) {
  return win.getNativeWindowHandle();
}
function onWindowEvent(win, name, handler) {
  if (isOverlayView(win)) {
    /* View equivalents: focus/blur are webContents events and
       a view's end is its webContents being destroyed. */
    win.webContents.on(name === 'closed' ? 'destroyed' : name, handler);
    return;
  }
  win.on(name, handler);
}
function onceWindowEvent(win, name, handler) {
  if (isOverlayView(win)) {
    win.webContents.once(name === 'closed' ? 'destroyed' : name, handler);
    return;
  }
  win.once(name, handler);
}
function loadWindowUrl(win, url, opts) {
  return win.loadURL(url, opts);
}
function addViewToWindow(win, view) {
  win.contentView.addChildView(view);
}
function removeViewFromWindow(win, view) {
  win.contentView.removeChildView(view);
}
function windowChildViews(win) {
  return win.contentView.children;
}
function setViewBounds(view, bounds) {
  view.setBounds(bounds);
}
function viewBounds(view) {
  return view.getBounds();
}
function setViewVisible(view, visible) {
  view.setVisible(!!visible);
}
function setViewBackgroundColor(view, color) {
  view.setBackgroundColor(color);
}
/* Pararel extensions: overlays (H&C / cascade / panel mirror /
   menu / Pararel-PDF-viewer) are views inside the single main
   window that must never shrink the page; they need bounds,
   visibility and inactive-show control the shared spec surface
   does not name yet. */
function windowBounds(win) {
  return win.getBounds();
}
function windowContentBounds(win) {
  return win.getContentBounds();
}
function setWindowBounds(win, bounds) {
  if (win && !isWindowDestroyed(win)) win.setBounds(bounds);
}
function isWindowVisible(win) {
  if (!win || isWindowDestroyed(win)) return false;
  return isOverlayView(win) ? win.getVisible() : win.isVisible();
}
function hideWindow(win) {
  if (!win || isWindowDestroyed(win)) return;
  if (isOverlayView(win)) win.setVisible(false);
  else win.hide();
}
function showWindowInactive(win) {
  if (!win || isWindowDestroyed(win)) return;
  if (isOverlayView(win)) {
    /* Inactive for a view means: paint above the page without
       taking keyboard focus from chrome/page. */
    raiseOverlayView(win);
    win.setVisible(true);
  } else win.showInactive();
}
function isWindowFocused(win) {
  if (!win || isWindowDestroyed(win)) return false;
  return isOverlayView(win)
    ? win.webContents.isFocused()
    : win.isFocused();
}
function loadWindowFile(win, file, opts) {
  if (isOverlayView(win)) return win.webContents.loadFile(file, opts);
  return win.loadFile(file, opts);
}

/* ---- dialogs / clipboard / external ---- */
function showSaveDialog(win, opts) {
  return win ? dialog.showSaveDialog(win, opts) : dialog.showSaveDialog(opts);
}
function showOpenDialog(win, opts) {
  return win ? dialog.showOpenDialog(win, opts) : dialog.showOpenDialog(opts);
}
function popupMenu(template, win) {
  const menu = Menu.buildFromTemplate(template || []);
  if (win) menu.popup({ window: win });
  else menu.popup();
  return menu;
}
function clipboardWriteText(text) {
  clipboard.writeText(String(text == null ? '' : text));
}
function clipboardReadText() {
  return clipboard.readText();
}
function openExternal(url) {
  return shell.openExternal(url);
}
function openPath(filePath) {
  return shell.openPath(filePath);
}
function showItemInFolder(filePath) {
  shell.showItemInFolder(filePath);
}

/* ---- OS secret storage ---- */
function encryptionAvailable() {
  return safeStorage.isEncryptionAvailable();
}
function encryptString(plain) {
  return safeStorage.encryptString(plain);
}
function decryptString(buffer) {
  return safeStorage.decryptString(buffer);
}

/* ---- images ---- */
function imageFromBuffer(buffer) {
  return nativeImage.createFromBuffer(buffer);
}
function imageFromBitmap(bitmap, opts) {
  return nativeImage.createFromBitmap(bitmap, opts);
}
function imageIsEmpty(image) {
  return !image || image.isEmpty();
}
function imageSize(image) {
  return image.getSize();
}
function resizeImage(image, opts) {
  return image.resize(opts);
}
function imageToBitmap(image) {
  return image.toBitmap();
}
function imageToPng(image) {
  return image.toPNG();
}
/* Pararel extension: favicon / smoke compositing needs the
   data-URL form. */
function imageToDataUrl(image) {
  return image.toDataURL();
}

/* ---- IPC transport ---- */
function ipcHandle(channel, handler) {
  ipcMain.handle(channel, handler);
}
function ipcOn(channel, handler) {
  ipcMain.on(channel, handler);
}

module.exports = {
  appPath,
  appVersion,
  appLocale,
  engineVersions,
  isPackaged,
  gpuFeatureStatus,
  quitApp,
  disableHardwareAcceleration,
  appendCommandSwitch,
  setFallbackUserAgent,
  onAppEvent,
  whenAppReady,
  requestSingleInstanceLock,
  setAppName,
  setAppPath,
  createWindow,
  createChromeView,
  createOverlayView,
  raiseOverlayView,
  destroyOverlayView,
  getAppPath,
  isWindowDestroyed,
  focusWindow,
  showWindow,
  maximizeWindow,
  restoreWindow,
  isWindowMinimized,
  closeWindow,
  hideMenuBar,
  windowContentSize,
  nativeWindowHandle,
  onWindowEvent,
  onceWindowEvent,
  loadWindowUrl,
  addViewToWindow,
  removeViewFromWindow,
  windowChildViews,
  setViewBounds,
  viewBounds,
  setViewVisible,
  setViewBackgroundColor,
  windowBounds,
  windowContentBounds,
  setWindowBounds,
  isWindowVisible,
  hideWindow,
  showWindowInactive,
  isWindowFocused,
  loadWindowFile,
  showSaveDialog,
  showOpenDialog,
  popupMenu,
  clipboardWriteText,
  clipboardReadText,
  openExternal,
  openPath,
  showItemInFolder,
  encryptionAvailable,
  encryptString,
  decryptString,
  imageFromBuffer,
  imageFromBitmap,
  imageIsEmpty,
  imageSize,
  resizeImage,
  imageToBitmap,
  imageToPng,
  imageToDataUrl,
  ipcHandle,
  ipcOn
};

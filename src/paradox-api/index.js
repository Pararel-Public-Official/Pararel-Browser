'use strict';
/* Pararel-ParadoX API — engine surface (x1.0-xp1.1), plus the
   platform surface re-exported from ./platform.js so callers
   use ParadoxApi.* for both, as the spec prescribes.
   Pararel's own implementation of the 93-function ParadoX API
   spec shared by ParadoX's author, adopted as
   Pararel-ParadoX API x1.0-xp1.1 (public track stays x1.0).
   Major updates agree the spec together and are implemented
   independently; minor updates (insides only) are independent
   too. See README.md here.
   Rule: src/main.js must not call Electron/Chromium APIs
   directly and must not require('electron'); it calls this
   layer. Guarded by test/paradox-api.test.js. Preloads are the
   documented LEAK. Handles are opaque; tab functions accept a
   view, a window, or the inner webContents handle alike. */
const { session, WebContentsView } = require('electron');
const platform = require('./platform');
function wcOf(handle) {
  if (!handle) return handle;
  return handle.webContents || handle;
}
function getSession(partition) { return session.fromPartition(partition); }
async function clearSessionData(ses, opts) {
  const o = opts || {};
  if (o.cache) await ses.clearCache();
  if (o.storages) await ses.clearStorageData({ storages: o.storages });
  else if (!o.cacheOnly) await ses.clearStorageData();
}
/* handler(details, callback); details keeps engine shape (LEAK). */
function interceptRequests(ses, handler) {
  ses.webRequest.onBeforeSendHeaders(handler);
}
/* Pararel extension: response headers (extensionless PDF detect). */
function interceptResponseHeaders(ses, handler) {
  ses.webRequest.onHeadersReceived(handler);
}
function setSessionUserAgent(ses, ua, langs) { ses.setUserAgent(ua, langs); }
function listCookies(ses, filter) { return ses.cookies.get(filter || {}); }
function removeCookie(ses, url, name) { return ses.cookies.remove(url, name); }
/* Pararel extension: cookie snapshot copy for section/tab
   inheritance (same device, same mode only; enforced in main). */
function setCookie(ses, details) { return ses.cookies.set(details); }
function flushCookies(ses) { return ses.cookies.flushStore(); }
function fetchInSession(ses, url, opts) { return ses.fetch(url, opts); }
function createTabView(opts) {
  const o = opts || {};
  return new WebContentsView({ webPreferences: {
    session: o.session, nodeIntegration: false,
    contextIsolation: true, sandbox: true,
    preload: o.preload || undefined,
    additionalArguments: o.additionalArguments || [] } });
}
function destroyTabView(view) {
  try { wcOf(view).close(); } catch (_e) { /* already gone */ }
}
function navigate(view, url) { return wcOf(view).loadURL(url); }
function loadTabFile(view, file, opts) { return wcOf(view).loadFile(file, opts); }
function reloadTab(view, hard) {
  if (hard) wcOf(view).reloadIgnoringCache(); else wcOf(view).reload();
}
/* Event names/args are the engine's for now (documented LEAK). */
function onTabEvent(view, name, handler) { wcOf(view).on(name, handler); }
function onceTabEvent(view, name, handler) { wcOf(view).once(name, handler); }
function setTabWindowOpenHandler(view, handler) {
  wcOf(view).setWindowOpenHandler(handler);
}
function tabId(view) { return wcOf(view).id; }
function isTabDestroyed(view) { return !view || wcOf(view).isDestroyed(); }
function tabUrl(view) { return wcOf(view).getURL(); }
function tabTitle(view) { return wcOf(view).getTitle(); }
function focusTab(view) { wcOf(view).focus(); }
function sessionOfTab(view) { return wcOf(view).session; }
function tabUserAgent(view) { return wcOf(view).getUserAgent(); }
function applyTabUserAgent(view, ua) { wcOf(view).setUserAgent(ua); }
function executeInTab(view, code, userGesture) {
  return wcOf(view).executeJavaScript(code, !!userGesture);
}
function sendTabInput(view, event) { wcOf(view).sendInputEvent(event); }
function sendToTab(view, channel, payload) { wcOf(view).send(channel, payload); }
function setTabZoom(view, factor) { wcOf(view).setZoomFactor(factor); }
function findInTab(view, text, opts) { return wcOf(view).findInPage(text, opts); }
function stopFindInTab(view, action) { wcOf(view).stopFindInPage(action); }
function clearTabHistory(view) { wcOf(view).clearHistory(); }
function copyTabImageAt(view, x, y) { wcOf(view).copyImageAt(x, y); }
function downloadTabUrl(view, url) { wcOf(view).downloadURL(url); }
function captureTab(view) { return wcOf(view).capturePage(); }
/* Pararel extensions: context-menu editing, inspect, PDF print. */
function editTab(view, command) {
  const wc = wcOf(view);
  if (command === 'cut') wc.cut();
  else if (command === 'copy') wc.copy();
  else if (command === 'paste') wc.paste();
  else if (command === 'selectAll') wc.selectAll();
}
function inspectTab(view, x, y) {
  const wc = wcOf(view);
  wc.openDevTools({ mode: 'detach' });
  wc.inspectElement(x, y);
}
function printTab(view, opts, callback) { wcOf(view).print(opts, callback); }
function setPermissionPolicy(ses, allow) {
  ses.setPermissionRequestHandler((_wc, permission, callback) =>
    callback(!!allow(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => !!allow(permission));
}
/* handler(item); item wrapped, raw handle does not leak. */
function wrapDownloadItem(item) {
  return {
    getFilename: () => item.getFilename(),
    getUrl: () => item.getURL(),
    getTotalBytes: () => item.getTotalBytes(),
    getReceivedBytes: () => item.getReceivedBytes(),
    getSavePath: () => item.getSavePath(),
    setSavePath: (p) => item.setSavePath(p),
    pause: () => item.pause(),
    resume: () => item.resume(),
    cancel: () => item.cancel(),
    onUpdated: (handler) => item.on('updated', handler),
    onDone: (handler) => item.once('done', handler)
  };
}
function onDownload(ses, handler) {
  ses.on('will-download', (_event, item) => handler(wrapDownloadItem(item)));
}
async function loadExtension(ses, dir) {
  const loaded = await ses.extensions.loadExtension(dir, {
    allowFileAccess: false });
  return loaded && loaded.id ? loaded.id : null;
}
function removeExtension(ses, electronId) {
  ses.extensions.removeExtension(electronId);
}
module.exports = Object.assign({}, platform, {
  getSession, clearSessionData, interceptRequests,
  interceptResponseHeaders, setSessionUserAgent, listCookies,
  removeCookie, setCookie, flushCookies, fetchInSession,
  createTabView, destroyTabView,
  navigate, loadTabFile, reloadTab, onTabEvent, onceTabEvent,
  setTabWindowOpenHandler, tabId, isTabDestroyed, tabUrl,
  tabTitle, focusTab, sessionOfTab, tabUserAgent,
  applyTabUserAgent, executeInTab, sendTabInput, sendToTab,
  setTabZoom, findInTab, stopFindInTab, clearTabHistory,
  copyTabImageAt, downloadTabUrl, captureTab, editTab,
  inspectTab, printTab, setPermissionPolicy, onDownload,
  loadExtension, removeExtension
});

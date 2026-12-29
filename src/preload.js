'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('paradox', {
  platform: process.platform,
  noUserCss: process.argv.includes('--paradox-no-user-css'),
  loadState: () => ipcRenderer.invoke('paradox:load-state'),
  saveState: (state) => ipcRenderer.invoke('paradox:save-state', state),
  setShortcuts: (overrides, capture) =>
    ipcRenderer.invoke('paradox:set-shortcuts', overrides, !!capture),
  viewCreate: (tab) => ipcRenderer.invoke('paradox:view-create', tab),
  viewLoad: (tab, url) => ipcRenderer.invoke('paradox:view-load', tab, url),
  viewReload: (tabId, hard) =>
    ipcRenderer.invoke('paradox:view-reload', tabId, !!hard),
  viewFind: (tabId, text, opts) =>
    ipcRenderer.invoke('paradox:view-find', tabId, text, opts),
  viewFindStop: (tabId) => ipcRenderer.invoke('paradox:view-find-stop', tabId),
  viewZoom: (tabId, factor) =>
    ipcRenderer.invoke('paradox:view-zoom', tabId, factor),
  clearBrowsingData: (req) =>
    ipcRenderer.invoke('paradox:clear-browsing-data', req),
  viewClose: (tabId) => ipcRenderer.invoke('paradox:view-close', tabId),
  openExternal: (url) => ipcRenderer.invoke('paradox:open-external', url),
  viewShow: (tabId) => ipcRenderer.invoke('paradox:view-show', tabId),
  viewOverlay: (rect) => ipcRenderer.invoke('paradox:view-overlay', rect),
  setCrossHover: (open) =>
    ipcRenderer.invoke('paradox:set-cross-hover', !!open),
  setBranchMenu: (open) =>
    ipcRenderer.invoke('paradox:set-branch-menu', !!open),
  crossOverlayShow: (payload) =>
    ipcRenderer.send('paradox:cross-overlay-show', payload),
  crossOverlayHide: () => ipcRenderer.send('paradox:cross-overlay-hide'),
  onCrossEvent: (cb) =>
    ipcRenderer.on('paradox:cross-event', (_e, ev) => cb(ev)),
  menuOverlayShow: (payload) =>
    ipcRenderer.send('paradox:menu-overlay-show', payload),
  menuOverlayHide: () => ipcRenderer.send('paradox:menu-overlay-hide'),
  onMenuEvent: (cb) =>
    ipcRenderer.on('paradox:menu-event', (_e, ev) => cb(ev)),
  onContextMenu: (cb) =>
    ipcRenderer.on('paradox:context-menu', (_e, p) => cb(p)),
  contextAction: (req) => ipcRenderer.invoke('paradox:context-action', req),
  panelOverlayShow: (payload) =>
    ipcRenderer.send('paradox:panel-overlay-show', payload),
  panelOverlayHide: () => ipcRenderer.send('paradox:panel-overlay-hide'),
  panelOverlayCommand: (cmd) =>
    ipcRenderer.send('paradox:panel-overlay-command', cmd),
  onPanelEvent: (cb) =>
    ipcRenderer.on('paradox:panel-event', (_e, ev) => cb(ev)),
  onAppBlur: (cb) =>
    ipcRenderer.on('paradox:app-blur', (_e, ev) => cb(ev)),
  replayTab: () => ipcRenderer.invoke('paradox:replay-tab'),
  viewFocus: (tabId) => ipcRenderer.invoke('paradox:view-focus', tabId),
  chromeHeight: (h) => ipcRenderer.invoke('paradox:chrome-height', h),
  suggest: (q, engine) => ipcRenderer.invoke('paradox:suggest', q, engine),
  clearTemp: (tabId) => ipcRenderer.invoke('paradox:clear-temp', tabId),
  clearSecret: () => ipcRenderer.invoke('paradox:clear-secret'),
  clearSection: (mode, sectionId, cookieGroup) =>
    ipcRenderer.invoke('paradox:clear-section', mode, sectionId, cookieGroup),
  copyCookies: (fromTab, toTab) =>
    ipcRenderer.invoke('paradox:copy-cookies', fromTab, toTab),
  pageMeta: (tabId) => ipcRenderer.invoke('paradox:page-meta', tabId),
  faviconFetch: (tabId, urls, targetUrl, tabInfo) =>
    ipcRenderer.invoke(
      'paradox:favicon-fetch',
      tabId,
      urls,
      targetUrl,
      tabInfo
    ),
  pwStatus: () => ipcRenderer.invoke('paradox:pw-status'),
  pwSetup: (pin) => ipcRenderer.invoke('paradox:pw-setup', pin),
  pwUnlock: (pin) => ipcRenderer.invoke('paradox:pw-unlock', pin),
  pwSetupHello: () => ipcRenderer.invoke('paradox:pw-setup-hello'),
  pwUnlockHello: () => ipcRenderer.invoke('paradox:pw-unlock-hello'),
  pwEnableHello: () => ipcRenderer.invoke('paradox:pw-enable-hello'),
  pwAddPin: (pin) => ipcRenderer.invoke('paradox:pw-add-pin', pin),
  pwLock: () => ipcRenderer.invoke('paradox:pw-lock'),
  pwList: () => ipcRenderer.invoke('paradox:pw-list'),
  pwSave: (origin, username, password) =>
    ipcRenderer.invoke('paradox:pw-save', origin, username, password),
  pwDelete: (id) => ipcRenderer.invoke('paradox:pw-delete', id),
  pwMatching: (origin) => ipcRenderer.invoke('paradox:pw-matching', origin),
  pwFill: (tabId, entryId) =>
    ipcRenderer.invoke('paradox:pw-fill', tabId, entryId),
  aiStatus: () => ipcRenderer.invoke('paradox:ai-status'),
  aiSetKey: (provider, key) =>
    ipcRenderer.invoke('paradox:ai-set-key', provider, key),
  aiClearKey: (provider) =>
    ipcRenderer.invoke('paradox:ai-clear-key', provider),
  aiPageText: (tabId) => ipcRenderer.invoke('paradox:ai-page-text', tabId),
  aiChat: (req) => ipcRenderer.invoke('paradox:ai-chat', req),
  translatePage: (req) => ipcRenderer.invoke('paradox:translate-page', req),
  translatePdf: (req) => ipcRenderer.invoke('paradox:translate-pdf', req),
  pdfViewerOpen: (req) => ipcRenderer.invoke('paradox:pdf-viewer-open', req),
  pdfViewerOriginal: (tabId) =>
    ipcRenderer.invoke('paradox:pdf-viewer-original', tabId),
  onPdfDetected: (cb) =>
    ipcRenderer.on('paradox:pdf-detected', (_e, p) => cb(p)),
  pdfOverlayVisible: (visible) =>
    ipcRenderer.send('paradox:pdf-overlay-visible', !!visible),
  pdfOverlayClose: () => ipcRenderer.send('paradox:pdf-overlay-close'),
  translateRestore: (tabId) =>
    ipcRenderer.invoke('paradox:translate-restore', tabId),
  summary: (req) => ipcRenderer.invoke('paradox:summary', req),
  summaryJump: (req) => ipcRenderer.invoke('paradox:summary-jump', req),
  summaryClear: (tabId) =>
    ipcRenderer.invoke('paradox:summary-clear', tabId),
  onTranslateProgress: (cb) =>
    ipcRenderer.on('paradox:translate-progress', (_e, p) => cb(p)),
  extList: () => ipcRenderer.invoke('paradox:ext-list'),
  syncStatus: () => ipcRenderer.invoke('paradox:sync-status'),
  syncConfigure: (req) => ipcRenderer.invoke('paradox:sync-configure', req),
  syncNow: (localData) => ipcRenderer.invoke('paradox:sync-now', localData),
  updateStatus: () => ipcRenderer.invoke('paradox:update-status'),
  updateConfigure: (req) => ipcRenderer.invoke('paradox:update-configure', req),
  updateCheck: () => ipcRenderer.invoke('paradox:update-check'),
  updateDownload: () => ipcRenderer.invoke('paradox:update-download'),
  updateApply: () => ipcRenderer.invoke('paradox:update-apply'),
  updateRollback: () => ipcRenderer.invoke('paradox:update-rollback'),
  extInstall: (kind) => ipcRenderer.invoke('paradox:ext-install', kind),
  extInstallConfirm: (token) =>
    ipcRenderer.invoke('paradox:ext-install-confirm', token),
  extInstallCancel: (token) =>
    ipcRenderer.invoke('paradox:ext-install-cancel', token),
  extSetEnabled: (id, enabled) =>
    ipcRenderer.invoke('paradox:ext-set-enabled', id, !!enabled),
  extRemove: (id) => ipcRenderer.invoke('paradox:ext-remove', id),
  extOpen: (id, kind, tab) =>
    ipcRenderer.invoke('paradox:ext-open', id, kind, tab),
  bgPresets: () => ipcRenderer.invoke('paradox:bg-presets'),
  bgPick: () => ipcRenderer.invoke('paradox:bg-pick'),
  bgData: (id) => ipcRenderer.invoke('paradox:bg-data', id),
  bgRemove: (id) => ipcRenderer.invoke('paradox:bg-remove', id),
  cssPick: () => ipcRenderer.invoke('paradox:css-pick'),
  languagesList: () => ipcRenderer.invoke('paradox:languages-list'),
  languagesOpenFolder: () =>
    ipcRenderer.invoke('paradox:languages-open-folder'),
  languagesImport: () => ipcRenderer.invoke('paradox:languages-import'),
  languagesCreateSample: () =>
    ipcRenderer.invoke('paradox:languages-create-sample'),
  downloadsList: (mode) => ipcRenderer.invoke('paradox:downloads-list', mode),
  downloadCancel: (id) => ipcRenderer.invoke('paradox:download-cancel', id),
  downloadOpen: (id) => ipcRenderer.invoke('paradox:download-open', id),
  downloadShow: (id) => ipcRenderer.invoke('paradox:download-show', id),
  downloadRemove: (id) => ipcRenderer.invoke('paradox:download-remove', id),
  downloadsClear: (mode) => ipcRenderer.invoke('paradox:downloads-clear', mode),
  onNav: (cb) => ipcRenderer.on('paradox:nav', (_e, p) => cb(p)),
  onTitle: (cb) => ipcRenderer.on('paradox:title', (_e, p) => cb(p)),
  onFavicon: (cb) => ipcRenderer.on('paradox:favicon', (_e, p) => cb(p)),
  onLoading: (cb) => ipcRenderer.on('paradox:loading', (_e, p) => cb(p)),
  onOpenTab: (cb) => ipcRenderer.on('paradox:open-tab', (_e, p) => cb(p)),
  onShortcut: (cb) => ipcRenderer.on('paradox:shortcut', (_e, p) => cb(p)),
  onCredOffer: (cb) => ipcRenderer.on('paradox:cred-offer', (_e, p) => cb(p)),
  onLoginForm: (cb) => ipcRenderer.on('paradox:login-form', (_e, p) => cb(p)),
  onFindResult: (cb) => ipcRenderer.on('paradox:find-result', (_e, p) => cb(p)),
  onDownload: (cb) => ipcRenderer.on('paradox:download', (_e, p) => cb(p)),
  appInfo: () => ipcRenderer.invoke('paradox:app-info'),
  onExtApiRequest: (cb) =>
    ipcRenderer.on('paradox:ext-api-request', (_e, p) => cb(p)),
  extEvent: (ev) => ipcRenderer.send('paradox:ext-event', ev),
  extApiRespond: (requestId, payload) =>
    ipcRenderer.send('paradox:ext-api-response', { requestId, ...payload })
});

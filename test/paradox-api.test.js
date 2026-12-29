'use strict';
/* Pararel-ParadoX API x1.0-xp1.1: the 93-function spec surface
   (engine index.js + platform platform.js) exists, and
   src/main.js never touches Electron directly. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const ENGINE = [
  'getSession', 'clearSessionData', 'interceptRequests',
  'setSessionUserAgent', 'listCookies', 'removeCookie',
  'fetchInSession', 'createTabView', 'destroyTabView', 'navigate',
  'loadTabFile', 'reloadTab', 'onTabEvent', 'onceTabEvent',
  'setTabWindowOpenHandler', 'tabId', 'isTabDestroyed', 'tabUrl',
  'tabTitle', 'focusTab', 'sessionOfTab', 'tabUserAgent',
  'applyTabUserAgent', 'executeInTab', 'sendTabInput', 'sendToTab',
  'setTabZoom', 'findInTab', 'stopFindInTab', 'clearTabHistory',
  'copyTabImageAt', 'downloadTabUrl', 'captureTab',
  'setPermissionPolicy', 'onDownload', 'loadExtension',
  'removeExtension'
];
const PLATFORM = [
  'appPath', 'appVersion', 'appLocale', 'engineVersions',
  'isPackaged', 'gpuFeatureStatus', 'quitApp',
  'disableHardwareAcceleration', 'appendCommandSwitch',
  'setFallbackUserAgent', 'onAppEvent', 'whenAppReady',
  'requestSingleInstanceLock', 'createWindow', 'createChromeView',
  'isWindowDestroyed', 'focusWindow', 'showWindow',
  'maximizeWindow', 'restoreWindow', 'isWindowMinimized',
  'closeWindow', 'hideMenuBar', 'windowContentSize',
  'nativeWindowHandle', 'onWindowEvent', 'onceWindowEvent',
  'loadWindowUrl', 'addViewToWindow', 'removeViewFromWindow',
  'windowChildViews', 'setViewBounds', 'viewBounds',
  'setViewVisible', 'setViewBackgroundColor', 'showSaveDialog',
  'showOpenDialog', 'popupMenu', 'clipboardWriteText',
  'clipboardReadText', 'openExternal', 'openPath',
  'showItemInFolder', 'encryptionAvailable', 'encryptString',
  'decryptString', 'imageFromBuffer', 'imageFromBitmap',
  'imageIsEmpty', 'imageSize', 'resizeImage', 'imageToBitmap',
  'imageToPng', 'ipcHandle', 'ipcOn'
];

test('paradox-api: spec surface exists on ParadoxApi.*', () => {
  /* In plain Node require('electron') yields the binary path,
     so the layer loads and its function table can be checked
     without launching Electron. */
  const ParadoxApi = require('../src/paradox-api');
  for (const name of [...ENGINE, ...PLATFORM]) {
    assert.strictEqual(typeof ParadoxApi[name], 'function', name);
  }
});

test('paradox-api: main.js does not require electron directly', () => {
  const main = read('src/main.js');
  assert.ok(!/require\(['"]electron['"]\)/.test(main));
  /* details.webContentsId in request interception is the
     documented LEAK shape; direct .webContents. calls are not. */
  assert.ok(!/\.\s*webContents\s*\./.test(main), 'no .webContents. calls');
  assert.ok(!/\bnew BrowserWindow\b/.test(main));
  assert.ok(!/\bipcMain\./.test(main));
});

test('paradox-api: only the layer and preloads require electron', () => {
  const allowed = new Set([
    'src/paradox-api/index.js',
    'src/paradox-api/platform.js'
  ]);
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => e.isDirectory()
      ? (e.name === 'pdf' || e.name === 'translation' || e.name === 'locales' || e.name === 'renderer'
        ? [] : walk(path.join(dir, e.name)))
      : [path.join(dir, e.name)]);
  for (const file of walk(path.join(root, 'src'))) {
    if (!file.endsWith('.js')) continue;
    const rel = path.relative(root, file);
    if (allowed.has(rel) || path.basename(rel).startsWith('preload')) continue;
    assert.ok(
      !/require\(['"]electron['"]\)/.test(fs.readFileSync(file, 'utf8')),
      rel + ' must go through src/paradox-api'
    );
  }
});

test('paradox-api: extension surface has library/events and keeps pdf', () => {
  const preload = read('src/preload-extension.js');
  for (const needle of ['library:', 'events:', 'poll:', 'pdf:']) {
    assert.ok(preload.includes(needle), needle);
  }
  const Ext = require('../src/extensions');
  const granted = Ext.paradoxPermissions({
    permissions: ['paradoxLibrary', 'paradoxBookmarks', 'paradoxDownloads'],
    optional_permissions: ['paradoxRead']
  });
  assert.deepStrictEqual(
    [granted.library, granted.bookmarks, granted.downloads, granted.read],
    [true, true, true, false]
  );
  const summary = Ext.permissionSummary({
    manifest_version: 3, name: 'x', version: '1',
    permissions: ['paradoxLibrary', 'paradoxBookmarks', 'paradoxDownloads']
  });
  assert.strictEqual(summary.permissions.length, 3);
  for (const p of summary.permissions) assert.ok(p.label.includes('読み取り'), p.label);
});

test('paradox-api: main.js has no bare Electron identifiers', () => {
  const main = read('src/main.js');
  const bare =
    /(?<![\w$.])(safeStorage|ipcMain|BrowserWindow|WebContentsView|contextBridge|nativeImage)\s*\./g;
  assert.deepStrictEqual(main.match(bare) || [], []);
});

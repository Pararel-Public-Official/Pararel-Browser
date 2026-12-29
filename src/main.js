'use strict';
/* Pararel-ParadoX API (x1.0-xp1.1): main.js never requires
   Electron directly; every engine/platform call goes through
   this layer (guarded by test/paradox-api.test.js). */
const ParadoxApi = require('./paradox-api');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { PasswordStore, originOf } = require('./passwords');
const { verifyHello, checkHelloAvailability } = require('./hello');
const {
  shortcutAction,
  crossKeyRoute,
  comboFromInput,
  isPlainShortcutCombo,
  browserIdentity,
  electronUserAgent,
  userAgentForUrl,
  isGoogleSignInUrl,
  applyClientHints,
  partitionForTab,
  sectionPartition,
  isParadoxPartition,
  orderFaviconUrls,
  parseFaviconLinks,
  originOfUrl,
  downloadModeForPartition,
  sanitizeDownloadFilename,
  uniqueDownloadFilename
} = require('./logic');
const Ai = require('./ai');
const Ext = require('./extensions');
const Sync = require('./sync');
const Update = require('./update');
const Version = require('./version');
const PararelApi = require('./pararel-api');
const Summary = require('./summary');
const I18n = require('./i18n');
const PdfExtract = require('./pdf-extract');
const tr = (key, params) => I18n.t(key, params);

/* Pararel identity: the taskbar/dock matches windows to a .desktop
   file by app name, so without this the window groups under the
   installed ParadoX (package name paradox-browser) and shows its
   icon. Keep the existing userData dir so settings/state survive. */
ParadoxApi.setAppName('Pararel');
ParadoxApi.setAppPath(
  'userData',
  path.join(ParadoxApi.appPath('appData'), 'paradox-browser')
);

const SMOKE = process.argv.includes('--smoke-test');
/* Recovery switch: --no-user-css (or PARADOX_NO_USER_CSS=1) starts
   without applying the user's custom UI CSS, in case it hides the
   settings UI itself. The stored CSS is left untouched. */
const NO_USER_CSS =
  process.argv.includes('--no-user-css') ||
  process.env.PARADOX_NO_USER_CSS === '1';

/* Startup log (userData/paradox.log). The first Windows build hung before
   the window appeared, so every boot stage is recorded to make the next
   failure diagnosable from the log alone. Best effort: logging must never
   break startup. */
function logLine(msg) {
  try {
    const dir = ParadoxApi.appPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, 'paradox.log'),
      new Date().toISOString() + ' ' + msg + '\n'
    );
  } catch (_e) {
    /* ignore */
  }
  if (SMOKE) console.log('[paradox] ' + msg);
}

/* Hardware acceleration: on Windows the GPU process hung the whole
   desktop on first launch (window never appeared, Task Manager stopped
   responding, fans spun up), so Windows defaults to software rendering.
   Opt back in with --enable-gpu or PARADOX_ENABLE_GPU=1. Other platforms
   keep GPU acceleration unless --disable-gpu / PARADOX_DISABLE_GPU=1. */
const gpuOptOut =
  process.argv.includes('--disable-gpu') ||
  process.env.PARADOX_DISABLE_GPU === '1';
const gpuOptIn =
  process.argv.includes('--enable-gpu') ||
  process.env.PARADOX_ENABLE_GPU === '1';
const disableGpu = gpuOptOut || (process.platform === 'win32' && !gpuOptIn);
if (disableGpu) ParadoxApi.disableHardwareAcceleration();

/* Passkeys (WebAuthn): let sites try them. Conditional mediation
   (autofill passkey suggestions) is behind a Chromium feature flag;
   the permission handlers in createView allow WebAuthn-flavoured
   permission names if Chromium ever routes them there. If the
   platform prompt still fails, the site's own error page offers
   "another way" (password), as before. */
ParadoxApi.appendCommandSwitch(
  'enable-features',
  'WebAuthenticationConditionalUI'
);

/* Browser identity (see logic.browserIdentity): ParadoX names
   itself as what it is, a Chromium browser — Chrome/<version>
   compatibility token in the UA, "Chromium" + "ParadoX" in the
   Client Hints brands, no "Google Chrome" brand claim, and the
   signals mutually consistent (UA, sec-ch-ua headers in
   configureSession, navigator.userAgentData in preload-view.js).
 *
 * Google sign-in is the exception. The Chrome-shaped identity
   above was still refused on CachyOS ("this browser or app may
   not be secure"), matching 2026 measurements from other
   Electron apps: a Chrome-claiming UA whose other signals say
   Chromium/Electron fails Google's full check, while Electron's
   own plain UA (app name + Chrome + Electron tokens) presented
   only on accounts.google.com / accounts.youtube.com reaches
   the password screen and completes 2FA / OAuth callbacks. So
   while a tab's main frame is on a Google accounts host, that
   tab presents ELECTRON_UA — request header and
   navigator.userAgent — with Client Hints left untouched, and
   switches back on leaving. Switching happens at navigation
   start (will-navigate / did-start-navigation / will-redirect,
   plus before loadURL) and is enforced again per request in
   onBeforeSendHeaders, so redirect entries (DMM OAuth etc.) are
   covered even before the tab state catches up. */
const IDENTITY = browserIdentity(
  process.platform,
  process.versions.chrome,
  Version.APP_VERSION
);
const ELECTRON_UA = electronUserAgent(
  process.platform,
  process.versions.chrome,
  process.versions.electron,
  Version.APP_VERSION
);
ParadoxApi.setFallbackUserAgent(IDENTITY.userAgent);

/* webContents.id -> true while that tab's main frame is on a
   Google accounts host. Read by the per-request header rewrite
   so subresources of a sign-in page keep the same UA as the
   main frame. */
const googleAccountsTabs = new Set();

function noteTabHost(wc, url) {
  if (isGoogleSignInUrl(url)) googleAccountsTabs.add(ParadoxApi.tabId(wc));
  else googleAccountsTabs.delete(ParadoxApi.tabId(wc));
}

function setTabUserAgent(wc, url) {
  noteTabHost(wc, url);
  const ua = userAgentForUrl(url, IDENTITY, ELECTRON_UA);
  if (ParadoxApi.tabUserAgent(wc) !== ua) ParadoxApi.applyTabUserAgent(wc, ua);
}

/* Apply the settings language to the main process strings.
   'auto' resolves against the OS locale; the settings value
   itself stays 'auto' so it round-trips through sync. */
function applyLanguageSetting(language) {
  I18n.setSystemLocale(ParadoxApi.appLocale());
  I18n.setLanguage(language);
}

function acceptLanguages() {
  /* session.setUserAgent's second argument is a plain language
     list; Electron adds the q-values itself. */
  const locale = ParadoxApi.appLocale() || 'en-US';
  return locale.toLowerCase().startsWith('en')
    ? locale + ',en'
    : locale + ',en-US,en';
}

/* Per-session identity: same UA as the fallback, an Accept-Language
   matching the OS locale, and Client Hints headers rewritten to
   carry the ParadoX brand next to Chromium's. Configured once per
   partition; the permission handlers are (re)installed by
   createView as before. */
const configuredPartitions = new Set();
function configureSession(partition, ses) {
  if (configuredPartitions.has(partition)) return;
  configuredPartitions.add(partition);
  ParadoxApi.setSessionUserAgent(ses, IDENTITY.userAgent, acceptLanguages());
  ParadoxApi.interceptRequests(ses, (details, callback) => {
    /* Google accounts identity, enforced per request: a main-
       frame request decides by its own URL (covers the redirect
       that first lands on accounts.google.com, before the tab
       state updates); other requests follow the tab's current
       main frame, so a sign-in page's subresources match it.
       On accounts hosts the UA is the plain Electron one and
       Client Hints are not processed at all. */
    const onAccounts =
      details.resourceType === 'mainFrame'
        ? isGoogleSignInUrl(details.url)
        : googleAccountsTabs.has(details.webContentsId) ||
          isGoogleSignInUrl(details.url);
    const headers = Object.assign({}, details.requestHeaders);
    const uaKey =
      Object.keys(headers).find((k) => k.toLowerCase() === 'user-agent') ||
      'User-Agent';
    headers[uaKey] = onAccounts ? ELECTRON_UA : IDENTITY.userAgent;
    callback({
      requestHeaders: onAccounts
        ? headers
        : applyClientHints(headers, IDENTITY, details.url)
    });
  });
  /* PDFs served without a .pdf suffix: the main frame's
     Content-Type is the only sign before Chromium's plugin
     viewer takes over. Tell the renderer, which opens
     Pararel-PDF-viewer for it (unless settings hand PDFs back
     to the built-in viewer). Our own re-fetch of the bytes is
     not a main-frame request, so it does not retrigger this. */
  ParadoxApi.interceptResponseHeaders(ses, (details, callback) => {
    try {
      if (details.resourceType === 'mainFrame' && details.responseHeaders) {
        const header = (name) => {
          const key = Object.keys(details.responseHeaders).find(
            (k) => k.toLowerCase() === name
          );
          const value = key ? details.responseHeaders[key] : null;
          return Array.isArray(value) ? value[0] : value;
        };
        const type = String(header('content-type') || '').toLowerCase();
        if (type.startsWith('application/pdf')) {
          for (const [tabId, view] of views) {
            if (
              !ParadoxApi.isTabDestroyed(view) &&
              ParadoxApi.tabId(view) === details.webContentsId
            ) {
              send('paradox:pdf-detected', {
                tabId,
                url: details.url,
                fileName: PdfExtract.contentDispositionFilename(
                  header('content-disposition')
                )
              });
              break;
            }
          }
        }
      }
    } catch (_e) { /* detection is best effort */ }
    callback({});
  });
  if (isParadoxPartition(partition)) {
    knownPartitions.add(partition);
    /* Extensions are loaded lazily on first navigation in a
       partition (view-load), not here: seeding the partition
       with the canonical settings must happen before Chromium
       opens the extension's storage, and a partition created
       at startup (e.g. the secret sweep) must not lock in
       empty settings before another mode sets them. */
  }
  /* Downloads work in every mode; the partition tells us which
     mode started one, so secret / temp downloads stay out of the
     persistent history (see the downloads block below). */
  ParadoxApi.onDownload(ses, (item) => {
    handleDownload(partition, item);
  });
}

/* ---------- downloads ----------
   Every download asks where to save (defaulting to the OS
   downloads folder with a name that does not overwrite an
   existing file); cancelling that dialog cancels the download.
   Progress, completion and failure are pushed to the renderer
   (paradox:download) and listed in the … menu's ダウンロード
   dialog, where an active download can be cancelled and a
   finished file opened or shown in its folder.
 *
 * History: normal-mode downloads only, persisted in
 * userData/paradox-downloads.json (newest first, capped).
 * Secret / temp downloads live in memory for this session only
 * and are shown only in their own mode's list — nothing about
 * them is written to disk.
 *
 * PARADOX_DOWNLOAD_DIR, when set, skips the save dialog and
 * saves there directly (headless testing / scripted use). */
const downloads = new Map(); // id -> {entry, item|null}
let downloadHistoryLoaded = false;
const DOWNLOAD_HISTORY_MAX = 200;

function downloadHistoryFile() {
  return path.join(ParadoxApi.appPath('userData'), 'paradox-downloads.json');
}

function loadDownloadHistory() {
  if (downloadHistoryLoaded) return;
  downloadHistoryLoaded = true;
  try {
    const list = JSON.parse(fs.readFileSync(downloadHistoryFile(), 'utf8'));
    if (!Array.isArray(list)) return;
    for (const raw of list.slice(0, DOWNLOAD_HISTORY_MAX)) {
      if (
        !raw ||
        typeof raw.id !== 'string' ||
        typeof raw.filename !== 'string'
      )
        continue;
      const entry = {
        id: raw.id,
        filename: raw.filename,
        path: typeof raw.path === 'string' ? raw.path : '',
        url: typeof raw.url === 'string' ? raw.url : '',
        mode: 'normal',
        state: ['completed', 'cancelled', 'interrupted'].includes(raw.state)
          ? raw.state
          : 'interrupted',
        received: Number(raw.received) || 0,
        total: Number(raw.total) || 0,
        startedAt: Number(raw.startedAt) || 0,
        finishedAt: Number(raw.finishedAt) || 0
      };
      downloads.set(entry.id, { entry, item: null });
    }
  } catch (_e) {
    /* no history yet */
  }
}

function persistDownloadHistory() {
  loadDownloadHistory();
  const list = [...downloads.values()]
    .map((d) => d.entry)
    .filter(
      (e) =>
        e.mode === 'normal' &&
        ['completed', 'cancelled', 'interrupted'].includes(e.state)
    )
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, DOWNLOAD_HISTORY_MAX);
  try {
    fs.mkdirSync(ParadoxApi.appPath('userData'), { recursive: true });
    fs.writeFileSync(
      downloadHistoryFile(),
      JSON.stringify(list, null, 2) + '\n'
    );
  } catch (err) {
    logLine('download history save failed: ' + ((err && err.message) || err));
  }
}

function downloadSnapshot(entry) {
  return Object.assign({}, entry);
}

function emitDownload(entry) {
  send('paradox:download', downloadSnapshot(entry));
}

function uniquePathInDir(dir, filename) {
  let taken = [];
  try {
    taken = fs.readdirSync(dir);
  } catch (_e) {
    /* new dir */
  }
  /* Also avoid names other in-flight downloads are writing to. */
  for (const d of downloads.values()) {
    if (d.entry.path && path.dirname(d.entry.path) === dir) {
      taken.push(path.basename(d.entry.path));
    }
  }
  return path.join(dir, uniqueDownloadFilename(filename, taken));
}

async function handleDownload(partition, item) {
  loadDownloadHistory();
  const mode = downloadModeForPartition(partition);
  const entry = {
    id: crypto.randomUUID(),
    filename: sanitizeDownloadFilename(item.getFilename()),
    path: '',
    url: item.getUrl() || '',
    mode,
    state: 'choosing',
    received: 0,
    total: item.getTotalBytes() || 0,
    startedAt: Date.now(),
    finishedAt: 0
  };
  downloads.set(entry.id, { entry, item });
  emitDownload(entry);
  logLine('download started mode=' + mode + ' file=' + entry.filename);

  let lastEmit = 0;
  item.onUpdated( (_e, state) => {
    entry.received = item.getReceivedBytes() || 0;
    entry.total = item.getTotalBytes() || entry.total;
    if (state === 'progressing' && entry.state === 'choosing') {
      entry.state = 'progressing';
    }
    const now = Date.now();
    if (now - lastEmit >= 200) {
      lastEmit = now;
      emitDownload(entry);
    }
  });
  item.onDone( (_e, state) => {
    entry.state = state; // completed | cancelled | interrupted
    entry.received = item.getReceivedBytes() || entry.received;
    entry.total = item.getTotalBytes() || entry.total;
    entry.path = item.getSavePath() || entry.path;
    if (entry.path) entry.filename = path.basename(entry.path);
    entry.finishedAt = Date.now();
    const rec = downloads.get(entry.id);
    if (rec) rec.item = null;
    emitDownload(entry);
    if (state === 'completed') {
      emitExtEvent('download.completed', mode, null, {
        filename: entry.filename,
        url: entry.url,
        totalBytes: entry.total,
        state
      });
    }
    if (mode === 'normal') persistDownloadHistory();
    logLine('download ' + state + ' file=' + entry.filename);
  });

  /* Choose the destination before any bytes land. Pausing first
     keeps a fast download from finishing into a default path
     while the dialog is open. */
  try {
    item.pause();
  } catch (_e) {
    /* already flowing */
  }
  let savePath = '';
  const forcedDir = process.env.PARADOX_DOWNLOAD_DIR;
  if (forcedDir) {
    try {
      fs.mkdirSync(forcedDir, { recursive: true });
    } catch (_e) {}
    savePath = uniquePathInDir(forcedDir, entry.filename);
  } else {
    let downloadsDir = '';
    try {
      downloadsDir = ParadoxApi.appPath('downloads');
    } catch (_e) {}
    if (!downloadsDir) downloadsDir = ParadoxApi.appPath('home');
    const defaultPath = uniquePathInDir(downloadsDir, entry.filename);
    try {
      const opts = { defaultPath, buttonLabel: tr('common.save') };
      const res =
        win && !ParadoxApi.isWindowDestroyed(win)
          ? await ParadoxApi.showSaveDialog(win, opts)
          : await ParadoxApi.showSaveDialog(null, opts);
      if (!res.canceled && res.filePath) savePath = res.filePath;
    } catch (err) {
      logLine('download save dialog failed: ' + ((err && err.message) || err));
    }
  }
  if (!savePath) {
    /* User cancelled the save dialog (or it failed): cancel the
       download itself rather than dropping the file somewhere
       unasked. The done handler records it as cancelled. */
    try {
      item.cancel();
    } catch (_e) {
      /* already done */
    }
    return;
  }
  /* The dialog may have been confirmed over an existing file
     only if the user explicitly picked that name; a fresh name
     in an existing folder still gets de-duplicated. */
  entry.path = savePath;
  entry.filename = path.basename(savePath);
  entry.state = 'progressing';
  item.setSavePath(savePath);
  emitDownload(entry);
  try {
    item.resume();
  } catch (_e) {
    /* not paused */
  }
}

function downloadListForMode(mode) {
  loadDownloadHistory();
  const want = ['normal', 'secret', 'temp'].includes(mode) ? mode : 'normal';
  return [...downloads.values()]
    .map((d) => d.entry)
    .filter((e) => e.mode === want)
    .sort((a, b) => b.startedAt - a.startedAt)
    .map(downloadSnapshot);
}

ParadoxApi.ipcHandle('paradox:downloads-list', (_e, mode) =>
  downloadListForMode(mode)
);
ParadoxApi.ipcHandle('paradox:download-cancel', (_e, id) => {
  const rec = downloads.get(String(id || ''));
  if (!rec || !rec.item) return false;
  try {
    rec.item.cancel();
  } catch (_e) {
    return false;
  }
  return true;
});
ParadoxApi.ipcHandle('paradox:download-open', async (_e, id) => {
  const rec = downloads.get(String(id || ''));
  if (!rec || !rec.entry.path) return false;
  if (!fs.existsSync(rec.entry.path)) return false;
  const err = await ParadoxApi.openPath(rec.entry.path);
  return !err;
});
ParadoxApi.ipcHandle('paradox:download-show', (_e, id) => {
  const rec = downloads.get(String(id || ''));
  if (!rec || !rec.entry.path) return false;
  if (!fs.existsSync(rec.entry.path)) return false;
  ParadoxApi.showItemInFolder(rec.entry.path);
  return true;
});
ParadoxApi.ipcHandle('paradox:download-remove', (_e, id) => {
  const rec = downloads.get(String(id || ''));
  if (!rec || rec.item) return false; // active: cancel first
  downloads.delete(rec.entry.id);
  if (rec.entry.mode === 'normal') persistDownloadHistory();
  return true;
});
ParadoxApi.ipcHandle('paradox:downloads-clear', (_e, mode) => {
  loadDownloadHistory();
  const want = ['normal', 'secret', 'temp'].includes(mode) ? mode : 'normal';
  for (const [id, rec] of [...downloads.entries()]) {
    if (rec.entry.mode === want && !rec.item) downloads.delete(id);
  }
  if (want === 'normal') persistDownloadHistory();
  return downloadListForMode(want);
});

/* ---------- Chrome extensions ----------
   Electron implements only part of the Chrome extensions API and
   cannot install from the Web Store or load .crx directly, so
   extensions the user explicitly picks (folder / zip / crx) are
   copied under userData/extensions/<id>/ (src/extensions.js) and
   loaded from there on every boot.
 *
 * Scope: every mode. Extensions load into normal section
 * partitions (each Cookie sharing group), secret partitions
 * and per-tab temp partitions alike, and stay installed with
 * their settings across all of them: settings live in a
 * canonical store (src/extensions.js) that is seeded into a
 * partition before loading and harvested back when the
 * partition is torn down, so a temp tab expiring or the last
 * secret tab closing wipes site data but never the extension
 * or its settings. Cookie/site-data separation between modes,
 * sections and temp tabs is unchanged. Secret partitions are
 * persistent on disk for this (Electron refuses extension
 * loading in an in-memory session); their site data is wiped
 * on last-secret-tab close and at startup. */
const knownPartitions = new Set(['persist:paradox-normal']);
const extLoadedIn = new Map(); // partition -> Set<extensionId>
/* Electron assigns its own id to an extension without a manifest
   key (derived from its path), which differs from our registry
   id. chrome-extension:// URLs must use Electron's id, so keep
   the mapping per partition. */
const extElectronIds = new Map(); // partition -> Map<ourId, electronId>
const extLoading = new Map(); // partition -> in-flight Promise
const extLoadErrors = new Map(); // extensionId -> last error message

function userDataDir() {
  return ParadoxApi.appPath('userData');
}

function ensureExtensionsLoaded(partition) {
  if (
    !isParadoxPartition(partition) ||
    !String(partition).startsWith('persist:')
  ) {
    return Promise.resolve();
  }
  knownPartitions.add(partition);
  if (extLoading.has(partition)) return extLoading.get(partition);
  const pass = (async () => {
    const ses = ParadoxApi.getSession(partition);
    configureSession(partition, ses);
    if (!extLoadedIn.has(partition)) extLoadedIn.set(partition, new Set());
    const loaded = extLoadedIn.get(partition);
    for (const ext of Ext.listInstalled(userDataDir())) {
      if (!ext.enabled || ext.error || loaded.has(ext.id)) continue;
      /* Seed this partition with the extension's persistent
         settings (or harvest pre-existing ones into the
         canonical store) before Chromium opens them. */
      try {
        Ext.syncExtensionDataOnLoad(
          userDataDir(),
          partition,
          ext.id,
          Ext.electronExtensionId(ext.dir)
        );
      } catch (_e) {
        /* best effort */
      }
      try {
        const loadedExtId = await ParadoxApi.loadExtension(ses, ext.dir);
        loaded.add(ext.id);
        if (!extElectronIds.has(partition)) {
          extElectronIds.set(partition, new Map());
        }
        if (loadedExtId) {
          extElectronIds.get(partition).set(ext.id, loadedExtId);
        }
        extLoadErrors.delete(ext.id);
        logLine('extension loaded id=' + ext.id + ' partition=' + partition);
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        extLoadErrors.set(ext.id, message);
        logLine(
          'extension load failed id=' +
            ext.id +
            ' partition=' +
            partition +
            ' error=' +
            message
        );
      }
    }
  })();
  extLoading.set(partition, pass);
  pass
    .finally(() => {
      if (extLoading.get(partition) === pass) extLoading.delete(partition);
    })
    .catch(() => {});
  return pass;
}

async function ensureExtensionsLoadedEverywhere() {
  await Promise.all(
    [...knownPartitions].map((p) => ensureExtensionsLoaded(p).catch(() => {}))
  );
}

/* Harvest one extension's settings from every known partition
   into the canonical store (last partition harvested wins).
   Called before unloading/teardown so settings survive. */
function harvestExtensionEverywhere(id) {
  const ext = Ext.listInstalled(userDataDir()).find((e) => e.id === id);
  if (!ext) return;
  const electronId = Ext.electronExtensionId(ext.dir);
  for (const partition of knownPartitions) {
    if (!extLoadedIn.has(partition) || !extLoadedIn.get(partition).has(id))
      continue;
    try {
      Ext.harvestExtensionData(userDataDir(), partition, id, electronId);
    } catch (_e) {
      /* best effort */
    }
  }
}

function harvestAllExtensions() {
  for (const ext of Ext.listInstalled(userDataDir())) {
    harvestExtensionEverywhere(ext.id);
  }
}

function unloadExtensionEverywhere(id) {
  harvestExtensionEverywhere(id);
  for (const partition of knownPartitions) {
    const loaded = extLoadedIn.get(partition);
    if (loaded && loaded.has(id)) {
      const electronId = extElectronIds.has(partition)
        ? extElectronIds.get(partition).get(id)
        : null;
      try {
        ParadoxApi.removeExtension(
          ParadoxApi.getSession(partition),
          electronId || id
        );
      } catch (_e) {
        /* not loaded there */
      }
      loaded.delete(id);
      if (extElectronIds.has(partition)) {
        extElectronIds.get(partition).delete(id);
      }
    }
  }
  extLoadErrors.delete(id);
}

function extensionIconDataUrl(dir, iconPath) {
  if (!iconPath) return null;
  try {
    const file = path.join(dir, ...iconPath.split('/'));
    const buf = fs.readFileSync(file);
    if (buf.length && buf.length <= 512 * 1024) {
      return faviconDataUrl(buf, '');
    }
  } catch (_e) {
    /* letter fallback in the renderer */
  }
  return null;
}

/* Metadata for the renderer: never the on-disk dir, plus the icon
   as a small data URL and the last load error, if any. */
function extensionListForRenderer() {
  return Ext.listInstalled(userDataDir()).map((ext) => ({
    id: ext.id,
    name: ext.name,
    version: ext.version,
    description: ext.description,
    manifestVersion: ext.manifestVersion,
    enabled: ext.enabled,
    popup: ext.popup,
    options: ext.options,
    warnings: ext.warnings,
    source: ext.source,
    icon: extensionIconDataUrl(ext.dir, ext.iconPath),
    error: ext.error || extLoadErrors.get(ext.id) || null
  }));
}

/* Staged installs awaiting the confirmation screen, by token.
   The payload sits in a dot staging dir, unregistered and never
   loaded, until the user taps 追加する; キャンセル (or quitting,
   or picking another extension) discards it whole. */
const pendingExtInstalls = new Map(); // token -> prepared

function discardPendingExtInstalls() {
  for (const prepared of pendingExtInstalls.values()) {
    Ext.discardPrepared(prepared);
  }
  pendingExtInstalls.clear();
}

logLine(
  'start version=' +
    Version.DISPLAY_VERSION +
    ' channel=' +
    Version.CHANNEL +
    ' internalVersion=' +
    ParadoxApi.appVersion() +
    ' platform=' +
    process.platform +
    ' arch=' +
    process.arch +
    ' electron=' +
    process.versions.electron +
    ' chrome=' +
    process.versions.chrome +
    ' hardwareAcceleration=' +
    (disableGpu ? 'disabled' : 'enabled') +
    ' argv=' +
    process.argv.slice(1).join(' ')
);

process.on('uncaughtException', (err) => {
  logLine('uncaughtException: ' + ((err && err.stack) || err));
});
process.on('unhandledRejection', (err) => {
  logLine('unhandledRejection: ' + ((err && err.stack) || err));
});
ParadoxApi.onAppEvent('child-process-gone', (_e, details) => {
  logLine(
    'child-process-gone type=' +
      details.type +
      ' reason=' +
      details.reason +
      ' exitCode=' +
      details.exitCode
  );
});

let win = null;
/* User-customised shortcut bindings (state.shortcuts overrides),
   pushed by the renderer on load and on every change; also read
   from the state file so page-focus shortcuts are right even
   before the renderer finishes loading. While the shortcut
   dialog is capturing a key, dispatch is paused so the pressed
   combo reaches the dialog instead of firing the action. */
let shortcutOverrides = null;
let shortcutCapture = false;
/* Compact cross Hover & Click open state, mirrored from
   the renderer so page-focus keys can be routed to it while it
   is open. Its shortcut is the customisable 'cross-toggle'
   action (plain Tab by default). keyBypass marks a key we
   replay into a page ourselves (see below) so it is not
   claimed a second time; lastCrossClaim remembers the key
   claimed for cross-toggle so the renderer can ask for it
   back when it cannot open the popup. */
let crossHoverOpen = false;
/* Cascade (branch menu) open state, mirrored like crossHoverOpen:
   the cascade popup is a non-focusable mirror over the page, so
   keyboard focus stays in the page/chrome and arrow/Enter/Esc
   must be routed by the main process while it is open. Without
   this, Tab opened the cascade but arrows scrolled the page. */
let branchMenuOpen = false;
const keyBypass = new Map(); // webContents id -> {key,mods,until}
const lastCrossClaim = new Map(); // webContents id -> {input,at}

/* Hover & Click overlay: a transparent WebContentsView
   inside the single main window, stacked above the page
   view, so the page neither shrinks nor moves and shows
   through between the chips. (It used to be a transparent
   child BrowserWindow; a separate window can swallow
   scroll/input on Wayland and float over other apps on
   X11, a view inside the main window cannot.) State stays
   in the main renderer; this view only renders chip
   payloads it is sent and forwards pointer events back.

   The view is sized once per open session (chip extent
   plus slack) and then stays put while the user hovers:
   re-centring shifts the chips inside it. It used to be
   moved+resized to the extent on every render, and on X11
   that geometry change presented a frame before the new
   chips painted, so the old layout flashed displaced and
   snapped back — the shake on hover. setBounds below is
   therefore deduped: unchanged bounds are never re-sent.
   It is shown without taking keyboard focus, so
   arrow/Enter/Esc routing is unchanged; if a click does
   focus it, its keydown handler forwards the same keys. */
const CROSS_OVERLAY_W = 416;
const CROSS_OVERLAY_H = 174;
let crossWin = null;
let crossWinReady = false;
let crossPayload = null; // last payload, resent when ready
let crossDragWin = null; // {screenX, screenY, bounds} mid right-drag
/* True once the main window has lost focus to another app.
   Overlays are views inside it now, so they can no longer
   float over the app the user switched to; they are still
   hidden explicitly on app blur (transient popups close for
   good, panels/PDF come back on focus) so returning to
   Pararel never resurrects a stale popup. */
let appBlurred = false;
let overlayBlurTimer = null;
let pdfBlurTimer = null;
let panelHiddenByBlur = false;

function positionCrossOverlay() {
  if (!crossWin || ParadoxApi.isWindowDestroyed(crossWin) || !crossPayload) return;
  if (!win || ParadoxApi.isWindowDestroyed(win)) return;
  /* Renderer anchor and view bounds are both in main-window
     content coordinates. offsetX/offsetY is where the anchor
     sits inside the overlay view, so the view's top-left is
     anchor - offset. */
  const width = Math.max(1, Math.round(crossPayload.width) || CROSS_OVERLAY_W);
  const height = Math.max(
    1,
    Math.round(crossPayload.height) || CROSS_OVERLAY_H
  );
  const offsetX =
    typeof crossPayload.offsetX === 'number' ? crossPayload.offsetX : width / 2;
  const offsetY =
    typeof crossPayload.offsetY === 'number'
      ? crossPayload.offsetY
      : height / 2;
  const bounds = {
    x: Math.round(crossPayload.anchor.x - offsetX),
    y: Math.round(crossPayload.anchor.y - offsetY),
    width,
    height
  };
  const cur = ParadoxApi.windowBounds(crossWin);
  if (
    cur.x === bounds.x &&
    cur.y === bounds.y &&
    cur.width === bounds.width &&
    cur.height === bounds.height
  ) {
    return; // already there: a redundant setBounds still
    // costs a compositor round-trip on X11
  }
  ParadoxApi.setWindowBounds(crossWin, bounds);
}

function ensureCrossWindow() {
  if (crossWin && !ParadoxApi.isWindowDestroyed(crossWin)) return crossWin;
  crossWinReady = false;
  crossWin = ParadoxApi.createOverlayView(win, {
    width: CROSS_OVERLAY_W,
    height: CROSS_OVERLAY_H,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload-cross.js')
    }
  });
  ParadoxApi.onceTabEvent(crossWin, 'did-finish-load', () => {
    crossWinReady = true;
    if (crossPayload) showCrossOverlay();
  });
  ParadoxApi.onWindowEvent(crossWin, 'closed', () => {
    crossWin = null;
    crossWinReady = false;
  });
  attachKeyRouting(crossWin);
  ParadoxApi.loadWindowFile(crossWin, path.join(__dirname, 'renderer', 'cross-overlay.html'));
  return crossWin;
}

function showCrossOverlay() {
  if (appBlurred) return; // never float over another app
  if (!crossPayload || !win || ParadoxApi.isWindowDestroyed(win)) return;
  ensureCrossWindow();
  if (!crossWinReady) {
    positionCrossOverlay();
    return; // did-finish-load re-runs this
  }
  /* Render first, then move: on the rare renders where the
     window does move (slack overflow), the new chips are at
     least already on their way to the compositor instead of
     the old layout being dragged to the new position and
     then repainted. Most renders do not move the window at
     all (positionCrossOverlay dedupes). */
  ParadoxApi.sendToTab(crossWin, 'paradox:cross-overlay-render', crossPayload);
  positionCrossOverlay();
  if (!ParadoxApi.isWindowVisible(crossWin)) ParadoxApi.showWindowInactive(crossWin);
}

function hideCrossOverlay() {
  crossPayload = null;
  crossDragWin = null;
  restoreFocusFromOverlay(crossWin);
  if (crossWin && !ParadoxApi.isWindowDestroyed(crossWin) && ParadoxApi.isWindowVisible(crossWin)) {
    ParadoxApi.hideWindow(crossWin);
  }
}

/* Pararel UI main menu overlay: a view above the page inside
   the single main window, like Hover & Click, so opening the
   menu never shrinks the page view. Unlike the cross overlay
   it takes focus, so Esc / arrow keys / the retention slider
   work and losing focus closes it. */
let menuWin = null;
let menuWinReady = false;
let menuPayload = null;

function positionMenuOverlay() {
  if (!menuWin || ParadoxApi.isWindowDestroyed(menuWin) || !menuPayload) return;
  if (!win || ParadoxApi.isWindowDestroyed(win)) return;
  const [cbw, cbh] = ParadoxApi.windowContentSize(win);
  const cb = { x: 0, y: 0, width: cbw, height: cbh };
  const width = Math.max(1, Math.round(menuPayload.width) || 364);
  const height = Math.max(1, Math.round(menuPayload.height) || 400);
  /* Anchor is in main-window content coordinates (12px of
     transparent slack is baked into the payload size).
     'below-right': anchor is the menu button's bottom-right and
     the card's top-right sits just under it. 'point': anchor is
     the right-click point and the card's top-left sits there,
     clamped inside the window. */
  let bounds;
  if (menuPayload.anchorMode === 'point') {
    bounds = {
      x: Math.round(
        Math.min(
          Math.max(cb.x, cb.x + menuPayload.anchor.x - 12),
          Math.max(cb.x, cb.x + cb.width - width)
        )
      ),
      y: Math.round(
        Math.min(
          Math.max(cb.y, cb.y + menuPayload.anchor.y - 12),
          Math.max(cb.y, cb.y + cb.height - height)
        )
      ),
      width,
      height
    };
  } else {
    bounds = {
      x: Math.round(cb.x + menuPayload.anchor.x - width + 12),
      y: Math.round(cb.y + menuPayload.anchor.y - 6),
      width,
      height
    };
  }
  const cur = ParadoxApi.windowBounds(menuWin);
  if (
    cur.x === bounds.x &&
    cur.y === bounds.y &&
    cur.width === bounds.width &&
    cur.height === bounds.height
  ) {
    return;
  }
  ParadoxApi.setWindowBounds(menuWin, bounds);
}

function ensureMenuWindow() {
  if (menuWin && !ParadoxApi.isWindowDestroyed(menuWin)) return menuWin;
  menuWinReady = false;
  menuWin = ParadoxApi.createOverlayView(win, {
    width: 364,
    height: 400,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload-menu.js')
    }
  });
  ParadoxApi.onceTabEvent(menuWin, 'did-finish-load', () => {
    menuWinReady = true;
    if (menuPayload) showMenuOverlay();
    if (panelPayload) showPanelOverlay();
  });
  ParadoxApi.onWindowEvent(menuWin, 'blur', () => {
    if (menuPayload) {
      hideMenuOverlay();
      send('paradox:menu-event', { type: 'closed' });
    }
    scheduleOverlayBlurCheck();
  });
  ParadoxApi.onWindowEvent(menuWin, 'focus', onPararelWindowFocus);
  ParadoxApi.onWindowEvent(menuWin, 'closed', () => {
    menuWin = null;
    menuWinReady = false;
  });
  attachKeyRouting(menuWin);
  ParadoxApi.loadWindowFile(menuWin, path.join(__dirname, 'renderer', 'menu-overlay.html'));
  return menuWin;
}

function showMenuOverlay() {
  if (appBlurred) return; // never float over another app
  if (!menuPayload || !win || ParadoxApi.isWindowDestroyed(win)) return;
  ensureMenuWindow();
  if (!menuWinReady) {
    positionMenuOverlay();
    return; // did-finish-load re-runs this
  }
  ParadoxApi.sendToTab(menuWin, 'paradox:menu-overlay-render', menuPayload);
  positionMenuOverlay();
  if (!ParadoxApi.isWindowVisible(menuWin)) ParadoxApi.showWindow(menuWin);
  ParadoxApi.focusWindow(menuWin);
}

function hideMenuOverlay() {
  menuPayload = null;
  restoreFocusFromOverlay(menuWin);
  if (menuWin && !ParadoxApi.isWindowDestroyed(menuWin) && ParadoxApi.isWindowVisible(menuWin)) {
    ParadoxApi.hideWindow(menuWin);
  }
}

/* Is an editable element focused in this page? Checked before
   claiming a plain (no Ctrl/Alt) cross-toggle key for the
   Hover & Click, so Tab keeps moving through page forms and
   plain letters keep typing exactly as before. Walks shadow
   roots and same-origin iframes; a cross-origin iframe counts
   as editable because its inner focus cannot be inspected and
   preserving form Tab there matters more than opening. */
const EDITABLE_FOCUS_SCRIPT = `(function () {
  try {
    if (document.designMode === 'on') return true;
    var a = document.activeElement;
    while (a) {
      var tag = (a.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        return true;
      }
      if (a.isContentEditable) return true;
      var role = a.getAttribute && a.getAttribute('role');
      if (['textbox', 'searchbox', 'combobox', 'listbox',
           'spinbutton'].indexOf(role) >= 0) return true;
      if (a.shadowRoot && a.shadowRoot.activeElement) {
        a = a.shadowRoot.activeElement;
        continue;
      }
      if (tag === 'IFRAME') {
        try {
          a = a.contentDocument && a.contentDocument.activeElement;
          if (!a) return true;
          continue;
        } catch (e) {
          return true;
        }
      }
      return false;
    }
    return false;
  } catch (e) {
    return true;
  }
})()`;

/* Give a claimed key back to the page (an editable element
   was focused, or the renderer could not open the popup), so
   it does its normal job there: Tab moves focus, a letter
   types, arrows move the caret. The bypass mark stops the
   replayed keyDown being claimed again in before-input. */
function replayKey(wc, input) {
  if (!wc || ParadoxApi.isTabDestroyed(wc) || !input || !input.key) return;
  const mods = {
    control: !!input.control,
    meta: !!input.meta,
    alt: !!input.alt,
    shift: !!input.shift
  };
  keyBypass.set(ParadoxApi.tabId(wc), {
    key: input.key,
    mods,
    until: Date.now() + 1000
  });
  const modifiers = Object.keys(mods).filter((m) => mods[m]);
  const keyCode = input.key === ' ' ? 'Space' : input.key;
  ParadoxApi.sendTabInput(wc, { type: 'keyDown', keyCode, modifiers });
  if (input.key.length === 1) {
    ParadoxApi.sendTabInput(wc, { type: 'char', keyCode: input.key, modifiers });
  }
  ParadoxApi.sendTabInput(wc, { type: 'keyUp', keyCode, modifiers });
}
function replayTab(wc) {
  replayKey(wc, { key: 'Tab' });
}

/* Browser shortcuts while a page (or an overlay view) has
   focus: intercept in the main process (before-input-event)
   and route to the renderer, which owns tab state.
   Alt+Left/Right in particular must not drive Chromium's own
   history, whose navigation events would look like fresh
   navigations and multiply worldline nodes.
   The overlay views (cross / panel / menu) get the same
   routing as pages: focus can legitimately sit in one of
   them (a panel takes focus; showing the cross overlay can
   focus it; clicking a chip focuses it), and without routing
   there, Tab and the arrow keys died in whichever overlay
   happened to hold focus — e.g. selecting Gravity in
   Settings, closing the panel, and finding Tab and arrows
   dead because focus was left in the hidden panel view. */
function routeKeyInput(wc, event, input) {
  if (input.type !== 'keyDown') return;
  const bypass = keyBypass.get(ParadoxApi.tabId(wc));
  if (bypass) {
    keyBypass.delete(ParadoxApi.tabId(wc));
    if (
      bypass.until > Date.now() &&
      bypass.key === input.key &&
      bypass.mods.control === !!input.control &&
      bypass.mods.meta === !!input.meta &&
      bypass.mods.alt === !!input.alt &&
      bypass.mods.shift === !!input.shift
    ) {
      return; // our own replay: let the holder have it
    }
  }
  if (shortcutCapture) return;
  const action = crossKeyRoute(
    input,
    shortcutOverrides,
    crossHoverOpen || branchMenuOpen
  );
  if (!action) return;
  if (action === 'cross-toggle' && !crossHoverOpen && !branchMenuOpen) {
    /* Claim the H&C shortcut (plain Tab by default,
       changeable / unbindable in the shortcut settings).
       A plain key (no Ctrl/Alt) is only claimed when no
       editable element is focused; in a form it is
       replayed so focus / typing / caret movement work as
       usual. If the renderer cannot open the popup (a panel
       is up), it asks for the same replay via
       paradox:replay-tab. Ctrl/Alt combos fire like other
       browser shortcuts, even while typing. */
    event.preventDefault();
    const claimed = {
      key: input.key,
      control: !!input.control,
      meta: !!input.meta,
      alt: !!input.alt,
      shift: !!input.shift
    };
    lastCrossClaim.set(ParadoxApi.tabId(wc), {
      input: claimed,
      at: Date.now()
    });
    if (isPlainShortcutCombo(comboFromInput(input))) {
      ParadoxApi.executeInTab(wc, EDITABLE_FOCUS_SCRIPT, true)
        .then((editable) => {
          if (editable) replayKey(wc, claimed);
          else send('paradox:shortcut', 'cross-toggle');
        })
        .catch(() => replayKey(wc, claimed));
    } else {
      send('paradox:shortcut', 'cross-toggle');
    }
    return;
  }
  event.preventDefault();
  send('paradox:shortcut', action);
}
function attachKeyRouting(wc) {
  ParadoxApi.onTabEvent(wc, 'before-input-event', (event, input) =>
    routeKeyInput(wc, event, input)
  );
}

/* Hiding a focused overlay view (setVisible(false)) leaves
   keyboard focus nowhere: no webContents is focused, so Tab
   and arrow keys reach nobody until the user clicks
   something. Hand focus back to the chrome renderer, whose
   keydown handler owns cross-toggle / arrows from there.
   Never steal OS focus back when the app itself is blurred
   (overlays also hide on app switch). */
function restoreFocusFromOverlay(view) {
  if (!view || ParadoxApi.isWindowDestroyed(view)) return;
  if (!win || ParadoxApi.isWindowDestroyed(win)) return;
  if (!ParadoxApi.isWindowFocused(view)) return;
  if (appBlurred) return;
  ParadoxApi.focusWindow(win);
}
let chromeHeight = 118;
const views = new Map(); // tabId -> WebContentsView
/* tabId -> URL last requested via view-load. Tab views are kept
   alive across tab switches (only visibility changes), so
   re-activating a tab must not loadURL again: form input,
   scroll position and page state survive the round trip. */
const viewRequestedUrl = new Map();
let visibleTabId = null;
const viewModes = new Map(); // tabId -> mode, for password gating
const viewPartitions = new Map(); // tabId -> partition its view uses
let passwordStore = null;

/* Only well-known contact schemes may leave the browser without
   confirmation; arbitrary custom protocols / file: from a web
   page must not launch other apps silently. */
function openExternalFromPage(url) {
  if (/^(mailto|tel|sms):/i.test(String(url || ''))) {
    ParadoxApi.openExternal(url).catch(() => {});
  } else {
    logLine('blocked external scheme: ' + String(url || '').slice(0, 80));
  }
}

function passwords() {
  if (!passwordStore) {
    /* On Windows the vault key can also be wrapped with safeStorage
       (DPAPI, bound to the Windows user account). Unwrapping is
       gated by a Windows Hello consent check (see hello.js and the
       pw-*-hello IPC handlers below); DPAPI alone would let any
       process running as this user decrypt, so the consent check is
       what makes it "Windows PIN / biometric" unlock. */
    const helloOpts =
      process.platform === 'win32'
        ? {
            wrapHelloKey: (vaultKey) => {
              if (!ParadoxApi.encryptionAvailable()) return null;
              return ParadoxApi.encryptString(
                vaultKey.toString('base64')
              ).toString('base64');
            },
            unwrapHelloKey: (wrapped) => {
              if (!ParadoxApi.encryptionAvailable()) return null;
              const plain = ParadoxApi.decryptString(
                Buffer.from(wrapped, 'base64')
              );
              const key = Buffer.from(plain, 'base64');
              return key.length === 32 ? key : null;
            }
          }
        : {};
    passwordStore = new PasswordStore(
      path.join(ParadoxApi.appPath('userData'), 'paradox-passwords.json'),
      Object.assign({}, helloOpts, {
        /* 24h unlock session across restarts: vault key wrapped
           with the same scheme as AI keys / sync secrets. */
        sessionFile: path.join(
          ParadoxApi.appPath('userData'),
          'paradox-passwords.session.json'
        ),
        wrapSessionKey: (vaultKey) =>
          encryptApiKey(vaultKey.toString('base64')),
        unwrapSessionKey: (wrapped) => {
          const plain = decryptApiKey(wrapped);
          if (!plain) return null;
          const key = Buffer.from(plain, 'base64');
          return key.length === 32 ? key : null;
        }
      })
    );
  }
  return passwordStore;
}

/* Windows Hello availability, checked once per session via
   PowerShell/WinRT and cached (it only changes when the user sets
   up or removes a Windows PIN). Null = not checked yet / not
   Windows. */
let helloAvailability = null;
async function getHelloAvailability() {
  if (process.platform !== 'win32') return null;
  if (helloAvailability) return helloAvailability;
  const res = await checkHelloAvailability();
  helloAvailability = res.result || 'Error';
  logLine(
    'windows hello availability=' +
      helloAvailability +
      ' exit=' +
      (res.exitCode ?? '?')
  );
  for (const line of res.debug || []) logLine('windows hello ' + line);
  if (res.stderr) logLine('windows hello stderr=' + res.stderr);
  return helloAvailability;
}

function mainWindowHwnd() {
  /* HWND of the main window, so the Windows Hello prompt can be
     parented to ParadoX (RequestVerificationForWindowAsync).
     getNativeWindowHandle returns a Buffer holding the handle
     (4 bytes on 32-bit, 8 on 64-bit). */
  if (process.platform !== 'win32' || !win || ParadoxApi.isWindowDestroyed(win)) return 0;
  try {
    const buf = ParadoxApi.nativeWindowHandle(win);
    const value =
      buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
    return Number.isSafeInteger(value) ? value : 0;
  } catch (_e) {
    return 0;
  }
}

async function helloConsent() {
  if (win && !ParadoxApi.isWindowDestroyed(win)) {
    if (ParadoxApi.isWindowMinimized(win)) ParadoxApi.restoreWindow(win);
    ParadoxApi.showWindow(win);
    ParadoxApi.focusWindow(win);
  }
  const res = await verifyHello({ hwnd: mainWindowHwnd() });
  logLine(
    'windows hello verify result=' +
      (res.result || res.error || 'unknown') +
      ' exit=' +
      (res.exitCode ?? '?')
  );
  for (const line of res.debug || []) logLine('windows hello ' + line);
  if (res.stderr) logLine('windows hello stderr=' + res.stderr);
  if (res.result && res.result !== 'Verified') {
    /* Availability may have changed (PIN removed etc.); re-check
       next time instead of trusting the cache. */
    helloAvailability = null;
  }
  return res;
}

function stateFile() {
  return path.join(ParadoxApi.appPath('userData'), 'paradox-state.json');
}

/* One-time cleanup for the Google sign-in identity change: a
   refusal from Google can leave cookies on accounts.google.com
   that send the next attempt straight back to the rejection
   page ("poison cookies"). On the first launch of this build,
   drop those cookies once — normal partition only; secret and
   temp partitions are untouched. No working Google session can
   exist in the normal partition yet (sign-in was refused), so
   nothing usable is lost. The marker file makes it once-only;
   it is written even if clearing fails, so a broken cookie
   store cannot turn this into an every-launch wipe. */
async function clearGoogleAccountsCookiesOnce() {
  const marker = path.join(
    ParadoxApi.appPath('userData'),
    'paradox-google-accounts-cookies-cleared'
  );
  try {
    if (fs.existsSync(marker)) return;
  } catch (_e) {
    /* fall through and try */
  }
  try {
    const ses = ParadoxApi.getSession('persist:paradox-normal');
    configureSession('persist:paradox-normal', ses);
    const cookies = await ParadoxApi.listCookies(ses, {});
    let removed = 0;
    for (const cookie of cookies) {
      const domain = String(cookie.domain || '').replace(/^\./, '');
      if (
        domain !== 'accounts.google.com' &&
        !domain.endsWith('.accounts.google.com')
      )
        continue;
      const url = 'https://' + domain + (cookie.path || '/');
      try {
        await ParadoxApi.removeCookie(ses, url, cookie.name);
        removed++;
      } catch (_e) {
        /* best effort per cookie */
      }
    }
    logLine('google accounts cookies cleared once: ' + removed);
  } catch (err) {
    logLine(
      'google accounts cookie clear failed: ' + ((err && err.message) || err)
    );
  }
  try {
    fs.mkdirSync(ParadoxApi.appPath('userData'), { recursive: true });
    fs.writeFileSync(marker, new Date().toISOString() + '\n');
  } catch (_e) {
    /* best effort */
  }
}

/* Cookies / login state are separated per section within a
   mode (see logic.partitionForTab): the main section keeps the
   legacy partition so existing logins survive, other sections
   get their own, secret sections are per section (site data
   wiped when the last secret tab closes),
   and temp tabs keep their per-tab partition. */
function partitionFor(tab) {
  return partitionForTab(tab);
}

function layoutViews() {
  if (!win) return;
  /* The page view NEVER shrinks for a popup: menus, panels,
     suggestions, H&C/T-VH&C and toasts are overlay views
     stacked above it inside this single window. The visible
     page always gets the full area below the chrome. */
  const [w, h] = ParadoxApi.windowContentSize(win);
  for (const [tabId, view] of views) {
    const visible = tabId === visibleTabId;
    ParadoxApi.setViewVisible(view, visible);
    if (visible) {
      ParadoxApi.setViewBounds(view, {
        x: 0,
        y: chromeHeight,
        width: w,
        height: Math.max(0, h - chromeHeight)
      });
    }
  }
  /* Page views are added after overlay views when a tab is
     created; keep any visible overlay on top. */
  for (const overlay of [pdfWin, crossWin, panelWin, menuWin]) {
    if (
      overlay &&
      !ParadoxApi.isWindowDestroyed(overlay) &&
      ParadoxApi.isWindowVisible(overlay)
    ) {
      ParadoxApi.raiseOverlayView(overlay);
    }
  }
}

function send(channel, payload) {
  if (win && !ParadoxApi.isWindowDestroyed(win)) ParadoxApi.sendToTab(win, channel, payload);
}

function createView(tab) {
  const partition = partitionFor(tab);
  if (views.has(tab.id)) {
    /* The tab moved to another section/mode: its view still sits
       on the old section's storage. Recreate it on the new
       partition so cookies/login state are the destination
       section's, never carried over. */
    if (viewPartitions.get(tab.id) === partition) {
      return views.get(tab.id);
    }
    destroyView(tab.id);
  }
  const ses = ParadoxApi.getSession(partition);
  configureSession(partition, ses);
  /* Deny page permissions by default, but never block WebAuthn:
     passkey prompts are the OS dialog itself, and if Chromium
     routes a publickey-credentials permission here it must pass. */
  const allowWebAuthn = (permission) =>
    /webauthn|publickey/i.test(String(permission || ''));
  ParadoxApi.setPermissionPolicy(ses, allowWebAuthn);
  const view = ParadoxApi.createTabView({
    session: ses,
    preload: path.join(__dirname, 'preload-view.js'),
    additionalArguments: [
      '--paradox-mode=' + tab.mode,
      '--paradox-version=' + Version.APP_VERSION,
      '--paradox-identity-ua=' + IDENTITY.userAgent,
      '--paradox-electron-ua=' + ELECTRON_UA
    ]
  });
  viewModes.set(tab.id, tab.mode);
  viewPartitions.set(tab.id, partition);
  const wc = view;
  attachKeyRouting(wc);
  ParadoxApi.onTabEvent(wc, 'found-in-page', (_e, result) => {
    send('paradox:find-result', {
      tabId: tab.id,
      active: result.activeMatchOrdinal || 0,
      total: result.matches || 0,
      final: !!result.finalUpdate
    });
  });
  ParadoxApi.setTabWindowOpenHandler(wc, ({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      send('paradox:open-tab', { fromTabId: tab.id, url });
    } else {
      openExternalFromPage(url);
    }
    return { action: 'deny' };
  });
  ParadoxApi.onTabEvent(wc, 'will-navigate', (event, url) => {
    if (!/^(https?|about|data):/i.test(url)) {
      event.preventDefault();
      openExternalFromPage(url);
      return;
    }
    /* Switch identity at navigation start, before the new
       document commits, so navigator.userAgent matches the
       request header (Google accounts hosts get the plain
       Electron UA; see IDENTITY comment). */
    setTabUserAgent(wc, url);
  });
  ParadoxApi.onTabEvent(wc, 'did-start-navigation', (_event, url, _isInPlace, isMainFrame) => {
    if (isMainFrame) setTabUserAgent(wc, url);
  });
  let redirecting = false;
  /* Redirect entries into (or out of) Google sign-in, e.g. DMM
     OAuth: only record the host here. Calling setUserAgent
     during a redirect breaks the navigation itself (measured
     locally: will-redirect / did-redirect-navigation loop or
     stall, and switching on commit reloads the landing page —
     dangerous on an OAuth callback URL with a one-time code).
     The request header is already correct via
     onBeforeSendHeaders, and the preload pins
     navigator.userAgent for the landing document when it would
     otherwise disagree. The webContents UA itself catches up
     at the next navigation start. */
  ParadoxApi.onTabEvent(wc, 'will-redirect', (_event, url, _isInPlace, isMainFrame) => {
    redirecting = true;
    if (isMainFrame) noteTabHost(wc, url);
  });
  ParadoxApi.onTabEvent(wc, 'did-navigate', (_event, url) => {
    noteTabHost(wc, url);
  });
  const onNav = (inPage) => (_event, url, isMainFrame) => {
    if (inPage && isMainFrame === false) return;
    /* The view now shows this URL (link click, redirect, SPA):
       a later tab re-activation asking for it is a no-op. */
    viewRequestedUrl.set(tab.id, url);
    send('paradox:nav', {
      tabId: tab.id,
      url,
      title: ParadoxApi.tabTitle(wc),
      redirect: redirecting,
      inPage: !!inPage
    });
    redirecting = false;
  };
  ParadoxApi.onTabEvent(wc, 'did-navigate', onNav(false));
  ParadoxApi.onTabEvent(wc, 'did-navigate-in-page', onNav(true));
  if (tab.mode === 'normal') {
    const watch = () => {
      watchLoginForm(tab.id, wc);
    };
    ParadoxApi.onTabEvent(wc, 'dom-ready', watch);
    ParadoxApi.onTabEvent(wc, 'did-navigate-in-page', watch);
  }
  ParadoxApi.onTabEvent(wc, 'page-title-updated', (_e, title) => {
    send('paradox:title', { tabId: tab.id, title, url: ParadoxApi.tabUrl(wc) });
  });
  /* The icon(s) the page itself declares. The renderer decides
     whether the origin still needs one (cache hit / session-only
     for secret and temp) and asks paradox:favicon-fetch to get it. */
  ParadoxApi.onTabEvent(wc, 'page-favicon-updated', (_e, favicons) => {
    send('paradox:favicon', {
      tabId: tab.id,
      url: ParadoxApi.tabUrl(wc),
      favicons: Array.isArray(favicons) ? favicons.slice(0, 8) : []
    });
  });
  ParadoxApi.onTabEvent(wc, 'did-start-loading', () =>
    send('paradox:loading', { tabId: tab.id, loading: true })
  );
  ParadoxApi.onTabEvent(wc, 'did-stop-loading', () =>
    send('paradox:loading', { tabId: tab.id, loading: false })
  );
  /* Right-click on the page: the renderer builds the context
     menu (it owns i18n, tree state and the overlay view);
     main only reports what was clicked and where, in
     main-window content coordinates. */
  ParadoxApi.onTabEvent(wc, 'context-menu', (_e, params) => {
    const b = ParadoxApi.viewBounds(view);
    send('paradox:context-menu', {
      tabId: tab.id,
      x: params.x,
      y: params.y,
      anchorX: b.x + params.x,
      anchorY: b.y + params.y,
      linkURL: params.linkURL || '',
      srcURL: params.srcURL || '',
      mediaType: params.mediaType || 'none',
      selectionText: params.selectionText || '',
      isEditable: !!params.isEditable,
      editFlags: params.editFlags || {},
      pageURL: params.pageURL || ParadoxApi.tabUrl(wc)
    });
  });
  ParadoxApi.addViewToWindow(win, view);
  views.set(tab.id, view);
  layoutViews();
  return view;
}

function destroyView(tabId) {
  const view = views.get(tabId);
  if (!view) return;
  googleAccountsTabs.delete(ParadoxApi.tabId(view));
  views.delete(tabId);
  viewRequestedUrl.delete(tabId);
  viewModes.delete(tabId);
  viewPartitions.delete(tabId);
  pdfDocuments.delete(tabId);
  if (pdfOverlay && pdfOverlay.tabId === tabId) closePdfOverlay(tabId);
  if (visibleTabId === tabId) visibleTabId = null;
  try {
    ParadoxApi.removeViewFromWindow(win, view);
  } catch (_e) {
    /* already gone */
  }
  ParadoxApi.destroyTabView(view);
  layoutViews();
}

/* Wipe a partition's site data. Extension settings are first
   harvested into the canonical store, so they survive in every
   mode. With preserveExtensionData (secret wipe) the extension
   settings directories also stay in place and the extension
   stays loaded, ready for the next secret tab; everything else
   in the partition directory is deleted. Without it (temp
   expiry, section deletion) the whole directory goes and the
   partition is forgotten, so a later partition of the same
   name is re-seeded from the canonical store. */
async function clearPartition(partition, opts) {
  const preserve = !!(opts && opts.preserveExtensionData);
  for (const ext of Ext.listInstalled(userDataDir())) {
    if (!extLoadedIn.has(partition) || !extLoadedIn.get(partition).has(ext.id))
      continue;
    try {
      Ext.harvestExtensionData(
        userDataDir(),
        partition,
        ext.id,
        Ext.electronExtensionId(ext.dir)
      );
    } catch (_e) {
      /* best effort */
    }
  }
  try {
    const ses = ParadoxApi.getSession(partition);
    await ParadoxApi.clearSessionData(ses, { cache: true });
  } catch (_e) {
    /* best effort */
  }
  if (partition.startsWith('persist:')) {
    const dir = path.join(
      ParadoxApi.appPath('userData'),
      'Partitions',
      partition.slice('persist:'.length)
    );
    if (!preserve) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_e) {
        /* in use */
      }
      knownPartitions.delete(partition);
      extLoadedIn.delete(partition);
      extElectronIds.delete(partition);
    } else {
      const keep = new Set([
        'Local Extension Settings',
        'Sync Extension Settings',
        'Extension State'
      ]);
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (_e) {
        /* no directory yet */
      }
      for (const entry of entries) {
        if (keep.has(entry.name)) continue;
        const target = path.join(dir, entry.name);
        if (entry.name === 'IndexedDB' && entry.isDirectory()) {
          /* Keep only the extensions' own IndexedDB. */
          let subs = [];
          try {
            subs = fs.readdirSync(target);
          } catch (_e) {
            /* gone */
          }
          for (const sub of subs) {
            if (!sub.startsWith('chrome-extension_')) {
              try {
                fs.rmSync(path.join(target, sub), {
                  recursive: true,
                  force: true
                });
              } catch (_e) {
                /* in use */
              }
            }
          }
          continue;
        }
        try {
          fs.rmSync(target, { recursive: true, force: true });
        } catch (_e) {
          /* in use */
        }
      }
    }
  }
}

/* Inject a login-form watcher into a normal-mode page. On submit (or a
   click on a submit-like button with a filled password field) the
   credential is handed to the main process via the preload bridge,
   which asks the user whether to save it. The watcher only reads the
   form at submit time; it never fills anything by itself. */
const LOGIN_WATCHER = `(function () {
  if (window.__paradoxWatching) return;
  window.__paradoxWatching = true;
  function fields() {
    var pw = document.querySelector('input[type="password"]');
    if (!pw || !pw.value) return null;
    var user = document.querySelector(
      'input[autocomplete="username"], input[autocomplete="email"],' +
      'input[type="email"], input[type="tel"]');
    if (!user) {
      var inputs = Array.prototype.slice.call(
        document.querySelectorAll('input'));
      var before = inputs.slice(0, inputs.indexOf(pw)).filter(function (i) {
        return ['text', 'email', 'tel', ''].indexOf(i.type) >= 0 && i.value;
      });
      user = before[before.length - 1] || null;
    }
    return { username: user ? user.value : '', password: pw.value };
  }
  function report() {
    var f = fields();
    if (f && window.__paradoxCred) {
      window.__paradoxCred.submit(f.username, f.password);
    }
  }
  document.addEventListener('submit', report, true);
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest
      ? e.target.closest('button, input[type="submit"]') : null;
    if (t) setTimeout(report, 0);
  }, true);
})();`;

function watchLoginForm(tabId, wc) {
  if (viewModes.get(tabId) !== 'normal') return;
  const url = ParadoxApi.tabUrl(wc);
  if (!/^https?:/i.test(url)) return;
  ParadoxApi.executeInTab(wc, LOGIN_WATCHER, true).catch(() => {});
  /* Tell the renderer a login form is present, so it can offer
     autofill. Only the origin is sent, no page content. */
  ParadoxApi.executeInTab(wc, 
    `!!document.querySelector('input[type="password"]')`,
    true
  )
    .then((has) => {
      if (has) send('paradox:login-form', { tabId, origin: originOf(url) });
    })
    .catch(() => {});
}

/* Fill the login form in a tab with a stored credential. The entry
   must belong to the page's current origin (checked in the store),
   and only normal-mode tabs may be filled. */
async function fillCredential(tabId, entryId) {
  const view = views.get(tabId);
  if (!view || viewModes.get(tabId) !== 'normal') {
    return { ok: false, error: 'mode' };
  }
  const wc = view;
  const origin = originOf(ParadoxApi.tabUrl(wc));
  if (!origin) return { ok: false, error: 'origin' };
  const store = passwords();
  if (!store.unlocked()) return { ok: false, error: 'locked' };
  const cred = store.credential(entryId, origin);
  if (!cred) return { ok: false, error: 'no-entry' };
  const script = `(function (username, password) {
    function setValue(input, value) {
      if (!input) return false;
      var proto = Object.getPrototypeOf(input);
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(input, value);
      else input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    var pw = document.querySelector('input[type="password"]');
    if (!pw) return false;
    var user = document.querySelector(
      'input[autocomplete="username"], input[autocomplete="email"],' +
      'input[type="email"], input[type="tel"]');
    if (!user) {
      var inputs = Array.prototype.slice.call(
        document.querySelectorAll('input'));
      var before = inputs.slice(0, inputs.indexOf(pw)).filter(function (i) {
        return ['text', 'email', 'tel', ''].indexOf(i.type) >= 0;
      });
      user = before[before.length - 1] || null;
    }
    if (username) setValue(user, username);
    setValue(pw, password);
    pw.focus();
    return true;
  })(${JSON.stringify(cred.username)}, ${JSON.stringify(cred.password)})`;
  try {
    const filled = await ParadoxApi.executeInTab(wc, script, true);
    return filled ? { ok: true } : { ok: false, error: 'no-form' };
  } catch (_e) {
    return { ok: false, error: 'fill-failed' };
  }
}

function createWindow() {
  logLine('createWindow');
  win = ParadoxApi.createWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 520,
    title: 'Pararel',
    icon: path.join(__dirname, 'renderer', 'logo.png'),
    backgroundColor: '#dee1e6',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      additionalArguments: NO_USER_CSS ? ['--paradox-no-user-css'] : []
    }
  });
  ParadoxApi.hideMenuBar(win);
  ParadoxApi.onTabEvent(win, 'before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const action = shortcutCapture
      ? null
      : shortcutAction(input, shortcutOverrides);
    /* cross-toggle with chrome focus is handled by the
       renderer's own keydown listener, which can see whether
       a chrome input is focused: a plain Tab there must move
       focus as usual instead of opening H&C, and that needs
       the key left unclaimed here. */
    if (action && action !== 'cross-toggle') {
      event.preventDefault();
      send('paradox:shortcut', action);
    }
  });
  ParadoxApi.onWindowEvent(win, 'app-command', (event, command) => {
    if (command === 'browser-backward') {
      event.preventDefault();
      send('paradox:shortcut', 'back');
    } else if (command === 'browser-forward') {
      event.preventDefault();
      send('paradox:shortcut', 'forward');
    }
  });
  let shown = false;
  const showWin = (why) => {
    if (shown || !win || ParadoxApi.isWindowDestroyed(win)) return;
    shown = true;
    logLine('window shown (' + why + ')');
    ParadoxApi.showWindow(win);
  };
  ParadoxApi.onceWindowEvent(win, 'ready-to-show', () => showWin('ready-to-show'));
  /* If ready-to-show never fires (renderer/GPU trouble), still show the
     window so the user sees something instead of a silent hang. */
  setTimeout(() => showWin('fallback timeout'), 4000);
  ParadoxApi.onTabEvent(win, 'did-finish-load', () => {
    /* Renderer loaded: if this boot is a just-applied update,
       confirm it so the update helper keeps the new version
       instead of rolling back. */
    try {
      if (Update.confirmBoot(ParadoxApi.appPath('userData'), Version.FULL_VERSION)) {
        logLine('update boot confirmed version=' + Version.FULL_VERSION);
      }
    } catch (_e) {
      /* confirmation is best effort; helper timeout decides */
    }
    crossHoverOpen = false;
    branchMenuOpen = false;
    hideCrossOverlay();
    hideMenuOverlay();
    hidePanelOverlay();
    closePdfOverlay(null);
    logLine('renderer did-finish-load');
  });
  ParadoxApi.onTabEvent(win, 'did-fail-load', (_e, code, desc) =>
    logLine('renderer did-fail-load code=' + code + ' ' + desc)
  );
  ParadoxApi.onTabEvent(win, 'unresponsive', () => logLine('renderer unresponsive'));
  ParadoxApi.onTabEvent(win, 'responsive', () => logLine('renderer responsive again'));
  ParadoxApi.onTabEvent(win, 'render-process-gone', (_e, details) =>
    logLine(
      'render-process-gone reason=' +
        details.reason +
        ' exitCode=' +
        details.exitCode
    )
  );
  const shotState = SMOKE
    ? process.argv.find((a) => a.startsWith('--screenshot-state='))
    : null;
  ParadoxApi.loadWindowFile(win, 
    path.join(__dirname, 'renderer', 'index.html'),
    shotState ? { search: 'screenshot=' + shotState.slice('--screenshot-state='.length) } : {}
  );
  ParadoxApi.onWindowEvent(win, 'resize', () => {
    layoutViews();
    positionCrossOverlay();
    positionMenuOverlay();
    positionPanelOverlay();
    positionPdfOverlay();
  });
  /* Overlays are views inside this window, so they follow it
     by construction; repositioning on move is a deduped
     no-op kept for safety. */
  ParadoxApi.onWindowEvent(win, 'move', () => {
    positionCrossOverlay();
    positionMenuOverlay();
    positionPanelOverlay();
    positionPdfOverlay();
  });
  ParadoxApi.onWindowEvent(win, 'blur', scheduleOverlayBlurCheck);
  /* A panel/PDF viewer hidden by the app switch comes back;
     transient popups were closed on blur and stay closed.
     onPararelWindowFocus does the re-showing for every
     Pararel window, not just this one. */
  const reshowBlurHidden = () => onPararelWindowFocus();
  ParadoxApi.onWindowEvent(win, 'focus', reshowBlurHidden);
  ParadoxApi.onWindowEvent(win, 'minimize', () => {
    hideOverlaysOnAppBlur(true);
  });
  ParadoxApi.onWindowEvent(win, 'restore', reshowBlurHidden);
  ParadoxApi.onWindowEvent(win, 'closed', () => {
    hideCrossOverlay();
    hideMenuOverlay();
    hidePanelOverlay();
    closePdfOverlay(null);
    if (crossWin && !ParadoxApi.isWindowDestroyed(crossWin)) ParadoxApi.closeWindow(crossWin);
    if (menuWin && !ParadoxApi.isWindowDestroyed(menuWin)) ParadoxApi.closeWindow(menuWin);
    if (panelWin && !ParadoxApi.isWindowDestroyed(panelWin)) ParadoxApi.closeWindow(panelWin);
    if (pdfWin && !ParadoxApi.isWindowDestroyed(pdfWin)) ParadoxApi.closeWindow(pdfWin);
    win = null;
    logLine('window closed');
  });

  if (SMOKE) {
    ParadoxApi.onceTabEvent(win, 'did-finish-load', async () => {
      try {
        const view = createView({ id: 'smoke', mode: 'normal' });
        await ParadoxApi.navigate(view, 
          'data:text/html,<title>smoke</title><h1>ok</h1>'
        );
        console.log('PARADOX_SMOKE_OK title=' + ParadoxApi.tabTitle(view));
      } catch (err) {
        console.log('PARADOX_SMOKE_FAIL ' + (err && err.message));
      }
      const shotArg = process.argv.find((a) => a.startsWith('--screenshot='));
      if (shotArg) {
        const delayArg = process.argv.find((a) =>
          a.startsWith('--screenshot-delay=')
        );
        const delay = delayArg
          ? Math.max(0, Number(delayArg.split('=')[1]) || 0)
          : 900;
        await new Promise((r) => setTimeout(r, delay));
        try {
          /* Composite chrome + page view + Hover & Click overlay
             so screenshots show what the user sees (capturePage
             on the main window alone misses both native layers). */
          const base = await ParadoxApi.captureTab(win);
          const { width: bw, height: bh } = ParadoxApi.imageSize(base);
          const [cw] = ParadoxApi.windowContentSize(win);
          const scale = cw ? bw / cw : 1;
          const bitmap = Buffer.from(ParadoxApi.imageToBitmap(base));
          const blend = (img, dx, dy) => {
            const { width: iw, height: ih } = ParadoxApi.imageSize(img);
            const src = ParadoxApi.imageToBitmap(img);
            for (let y = 0; y < ih; y++) {
              const ty = Math.round(dy * scale) + y;
              if (ty < 0 || ty >= bh) continue;
              for (let x = 0; x < iw; x++) {
                const tx = Math.round(dx * scale) + x;
                if (tx < 0 || tx >= bw) continue;
                const si = (y * iw + x) * 4;
                const ti = (ty * bw + tx) * 4;
                const a = src[si + 3] / 255;
                if (a <= 0) continue;
                for (let c = 0; c < 3; c++) {
                  bitmap[ti + c] = Math.round(
                    src[si + c] * a + bitmap[ti + c] * (1 - a)
                  );
                }
                bitmap[ti + 3] = 255;
              }
            }
          };
          const pageView = visibleTabId ? views.get(visibleTabId) : null;
          if (pageView && !ParadoxApi.isTabDestroyed(pageView)) {
            const b = ParadoxApi.viewBounds(pageView);
            blend(await ParadoxApi.captureTab(pageView), b.x, b.y);
          }
          if (pdfWin && !ParadoxApi.isWindowDestroyed(pdfWin) && ParadoxApi.isWindowVisible(pdfWin)) {
            const ob = ParadoxApi.windowBounds(pdfWin);
            blend(await ParadoxApi.captureTab(pdfWin), ob.x, ob.y);
          }
          if (crossWin && !ParadoxApi.isWindowDestroyed(crossWin) && ParadoxApi.isWindowVisible(crossWin)) {
            const ob = ParadoxApi.windowBounds(crossWin);
            blend(await ParadoxApi.captureTab(crossWin), ob.x, ob.y);
          }
          if (panelWin && !ParadoxApi.isWindowDestroyed(panelWin) && ParadoxApi.isWindowVisible(panelWin)) {
            const ob = ParadoxApi.windowBounds(panelWin);
            blend(await ParadoxApi.captureTab(panelWin), ob.x, ob.y);
          }
          if (menuWin && !ParadoxApi.isWindowDestroyed(menuWin) && ParadoxApi.isWindowVisible(menuWin)) {
            const ob = ParadoxApi.windowBounds(menuWin);
            blend(await ParadoxApi.captureTab(menuWin), ob.x, ob.y);
          }
          const img = ParadoxApi.imageFromBitmap(bitmap, {
            width: bw,
            height: bh
          });
          fs.writeFileSync(shotArg.slice('--screenshot='.length), ParadoxApi.imageToPng(img));
          console.log('PARADOX_SCREENSHOT_OK');
        } catch (err) {
          console.log('PARADOX_SCREENSHOT_FAIL ' + (err && err.message));
        }
      }
      setTimeout(() => ParadoxApi.quitApp(), 300);
    });
  }
}

ParadoxApi.ipcHandle('paradox:load-state', () => {
  try {
    let raw;
    try {
      raw = fs.readFileSync(stateFile(), 'utf8');
      JSON.parse(raw);
    } catch (_e) {
      raw = fs.readFileSync(stateFile() + '.bak', 'utf8');
    }
    const state = JSON.parse(raw);
    if (state && state.shortcuts) shortcutOverrides = state.shortcuts;
    if (state && state.settings && state.settings.language) {
      applyLanguageSetting(state.settings.language);
    }
    return state;
  } catch (_e) {
    return null;
  }
});

ParadoxApi.ipcHandle('paradox:set-shortcuts', (_e, overrides, capture) => {
  if (overrides && typeof overrides === 'object') {
    shortcutOverrides = overrides;
  }
  shortcutCapture = !!capture;
  return true;
});

ParadoxApi.ipcHandle('paradox:save-state', (_e, state) => {
  if (state && state.shortcuts) shortcutOverrides = state.shortcuts;
  if (state && state.settings && state.settings.language) {
    applyLanguageSetting(state.settings.language);
  }
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    const tmp = stateFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    try {
      fs.copyFileSync(stateFile(), stateFile() + '.bak');
    } catch (_e) {}
    fs.renameSync(tmp, stateFile());
    return true;
  } catch (_e) {
    return false;
  }
});

ParadoxApi.ipcHandle('paradox:view-create', (_e, tab) => {
  createView(tab);
  return true;
});

ParadoxApi.ipcHandle('paradox:view-load', async (_e, tab, url) => {
  const existed = views.has(tab.id);
  const view = createView(tab);
  if (url && url !== 'paradox://home') {
    /* Same tab, same URL as last time: the page is already
       loaded in the kept-alive view (tab switch back). Do not
       reload it. Explicit reload goes through view-reload. */
    if (existed && viewRequestedUrl.get(tab.id) === url) {
      return true;
    }
    viewRequestedUrl.set(tab.id, url);
    /* Tabs in every mode wait (briefly) for extensions to load
       into their session, so content scripts apply to this
       page instead of only the next one. A slow/broken extension
       must not stall navigation: cap the wait. */
    const partition = viewPartitions.get(tab.id);
    if (isParadoxPartition(partition)) {
      await Promise.race([
        ensureExtensionsLoaded(partition).catch(() => {}),
        new Promise((r) => setTimeout(r, 3000))
      ]);
    }
    /* Identity for the target host before the first request
       (direct entry into Google sign-in included). */
    setTabUserAgent(view, url);
    ParadoxApi.navigate(view, url).catch(() => {});
  }
  return true;
});

ParadoxApi.ipcHandle('paradox:view-reload', (_e, tabId, hard) => {
  const view = views.get(tabId);
  if (view) {
    ParadoxApi.reloadTab(view, hard);
  }
  return true;
});

ParadoxApi.ipcHandle('paradox:view-find', (_e, tabId, text, opts) => {
  const view = views.get(tabId);
  if (!view) return false;
  if (!text) {
    ParadoxApi.stopFindInTab(view, 'clearSelection');
    return true;
  }
  ParadoxApi.findInTab(view, String(text).slice(0, 500), {
    forward: !opts || opts.forward !== false,
    findNext: !!(opts && opts.findNext),
    matchCase: false
  });
  return true;
});

ParadoxApi.ipcHandle('paradox:view-find-stop', (_e, tabId) => {
  const view = views.get(tabId);
  if (view) ParadoxApi.stopFindInTab(view, 'clearSelection');
  return true;
});

ParadoxApi.ipcHandle('paradox:view-zoom', (_e, tabId, factor) => {
  const f = Math.max(0.25, Math.min(5, Number(factor) || 1));
  const view = tabId ? views.get(tabId) : null;
  if (view) ParadoxApi.setTabZoom(view, f);
  else if (win && !ParadoxApi.isWindowDestroyed(win)) ParadoxApi.setTabZoom(win, f);
  return Math.round(f * 100);
});

/* Clear browsing data for the given partitions. Cache and cookies
   have no per-period API in Electron, so those are cleared in full;
   the renderer says so in the dialog. Browsing (navigation) history
   is cleared per open view. Tree history lives in renderer state
   and is cleared there. */
ParadoxApi.ipcHandle('paradox:clear-browsing-data', async (_e, req) => {
  const partitions = (
    req && Array.isArray(req.partitions) ? req.partitions : []
  ).filter((name) => isParadoxPartition(name));
  for (const name of [...new Set(partitions)]) {
    const ses = ParadoxApi.getSession(name);
    try {
      if (req.cache) {
        await ParadoxApi.clearSessionData(ses, {
          cache: true,
          cacheOnly: true
        });
      }
      if (req.cookies) {
        await ParadoxApi.clearSessionData(ses, { storages: ['cookies'] });
      }
    } catch (_e2) {
      /* best effort */
    }
  }
  if (req && req.history) {
    for (const view of views.values()) {
      try {
        ParadoxApi.clearTabHistory(view);
      } catch (_e2) {
        /* ignore */
      }
    }
  }
  return true;
});

ParadoxApi.ipcHandle('paradox:view-close', (_e, tabId) => {
  destroyView(tabId);
  return true;
});

/* Open a page in the system default browser. Fallback for sign-in
   flows Google refuses in an unrecognised browser (OAuth in
   embedded/unlisted browsers is blocked by policy); the login
   then happens outside ParadoX and its session does not come
   back, which the chrome banner says out loud. http(s) only. */
ParadoxApi.ipcHandle('paradox:open-external', async (_e, url) => {
  if (!/^https?:\/\//i.test(String(url || ''))) return false;
  try {
    await ParadoxApi.openExternal(String(url));
    return true;
  } catch (_e) {
    return false;
  }
});

ParadoxApi.ipcHandle('paradox:view-show', (_e, tabId) => {
  visibleTabId = tabId || null;
  layoutViews();
  return true;
});

/* Kept for renderer compatibility: popups are overlay views
   above the page now, so there is no rect to shrink around. */
ParadoxApi.ipcHandle('paradox:view-overlay', () => true);

ParadoxApi.ipcHandle('paradox:set-cross-hover', (_e, open) => {
  crossHoverOpen = !!open;
  if (crossHoverOpen) lastCrossClaim.clear();
  if (!crossHoverOpen) hideCrossOverlay();
  return true;
});

ParadoxApi.ipcHandle('paradox:set-branch-menu', (_e, open) => {
  branchMenuOpen = !!open;
  if (branchMenuOpen) lastCrossClaim.clear();
  return true;
});

/* Fire-and-forget (ipcOn, not handle): the renderer
   never used the reply, and an invoke round-trip per hover
   only added a task-queue hop between the cursor stopping
   and the chips answering. */
/* Panel mirror overlay (Pararel UI): panels, dialogs, the
   suggestions dropdown, cascade/mini-tree, find bar and toast
   are cloned into this transparent view above the page inside
   the single main window, so the page view never shrinks. The
   main renderer keeps the real DOM; events are forwarded back
   to it by element path. */
let panelWin = null;
let panelWinReady = false;
let panelPayload = null;
const PANEL_SLACK = 20; // room for the panel shadow

function positionPanelOverlay() {
  if (!panelWin || ParadoxApi.isWindowDestroyed(panelWin) || !panelPayload || !win) return;
  const [cbw, cbh] = ParadoxApi.windowContentSize(win);
  const cb = { x: 0, y: 0, width: cbw, height: cbh };
  const r = panelPayload.rect;
  const width = Math.round(r.width) + PANEL_SLACK * 2;
  /* No slack above the popup: hover popups (cascade, mini-tree,
     suggestions) hang 6px below their anchor button, so a 20px
     transparent strip above the box would cover the button's
     lower half. The overlay appearing under the stationary
     cursor fired mouseleave on the button, scheduling the
     popup's close; closing uncovered the button, mouseenter
     reopened it, and the loop flickered the cursor between
     pointer (button) and arrow (overlay slack) while the
     cascade never stayed open. The shadow's top edge is
     clipped instead, which is barely visible. */
  const height = Math.round(r.height) + PANEL_SLACK;
  const x = Math.round(
    Math.min(Math.max(cb.x, cb.x + r.x - PANEL_SLACK), cb.x + cb.width - width)
  );
  const y = Math.round(
    Math.min(Math.max(cb.y, cb.y + r.y), cb.y + cb.height - height)
  );
  const bounds = { x, y, width, height };
  const cur = ParadoxApi.windowBounds(panelWin);
  if (
    cur.x !== bounds.x ||
    cur.y !== bounds.y ||
    cur.width !== bounds.width ||
    cur.height !== bounds.height
  ) {
    ParadoxApi.setWindowBounds(panelWin, bounds);
  }
  /* Where the clone sits inside the overlay view. */
  panelPayload.offsetX = Math.round(cb.x + r.x - x);
  panelPayload.offsetY = Math.round(cb.y + r.y - y);
}

function ensurePanelWindow() {
  if (panelWin && !ParadoxApi.isWindowDestroyed(panelWin)) return panelWin;
  panelWinReady = false;
  panelWin = ParadoxApi.createOverlayView(win, {
    width: 364,
    height: 400,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload-panel.js')
    }
  });
  attachKeyRouting(panelWin);
  ParadoxApi.loadWindowFile(panelWin, path.join(__dirname, 'renderer', 'panel-overlay.html'));
  ParadoxApi.onceTabEvent(panelWin, 'did-finish-load', () => {
    panelWinReady = true;
    if (panelPayload) showPanelOverlay();
  });
  ParadoxApi.onWindowEvent(panelWin, 'blur', scheduleOverlayBlurCheck);
  ParadoxApi.onWindowEvent(panelWin, 'focus', onPararelWindowFocus);
  ParadoxApi.onWindowEvent(panelWin, 'closed', () => {
    panelWin = null;
    panelWinReady = false;
  });
  return panelWin;
}

function showPanelOverlay() {
  if (appBlurred) return; // never float over another app
  if (!win || ParadoxApi.isWindowDestroyed(win) || !panelPayload) return;
  const w = ensurePanelWindow();
  positionPanelOverlay();
  if (panelWinReady) {
    ParadoxApi.sendToTab(w, 'paradox:panel-overlay-render', panelPayload);
    if (panelPayload.focusable) {
      ParadoxApi.showWindow(w);
      ParadoxApi.focusWindow(w);
    } else ParadoxApi.showWindowInactive(w);
  }
}

function hidePanelOverlay() {
  panelPayload = null;
  panelHiddenByBlur = false;
  restoreFocusFromOverlay(panelWin);
  if (panelWin && !ParadoxApi.isWindowDestroyed(panelWin) && ParadoxApi.isWindowVisible(panelWin)) {
    ParadoxApi.hideWindow(panelWin);
  }
}

/* Pararel-PDF-viewer overlay: an opaque view over the page
   area inside the single main window (below the chrome, so
   the translate button
   stays reachable) rendering the PDF with PDF.js and the
   translated blocks in place of the original text. The page
   view underneath never shrinks and keeps its URL/history;
   closing the overlay reveals Chromium's PDF viewer exactly
   as it was. The renderer says when the overlay may be
   visible (only while its tab is the active one); app blur
   hides it like every overlay and focus brings it back. */
let pdfWin = null;
let pdfWinReady = false;
let pdfOverlay = null; // { tabId, jobId, visible, fileName, buffer, url }
/* Per-tab PDF documents behind Pararel-PDF-viewer: the bytes
   (fetched once through the tab's own session), the server
   file name, and the translated pages once they exist, so
   switching tabs or toggling original/translation replays
   from here instead of re-fetching and re-translating. The
   Chromium PDF plugin underneath is untouched and stays
   enabled; settings can hand PDFs back to it. */
const pdfDocuments = new Map(); // tabId -> doc
let pdfViewerSeq = 0;
let pdfOverlayQueue = [];
let pdfHiddenByBlur = false;
/* While the viewer's own save/print dialog is up, focus leaves
   Pararel's windows; that must not hide the viewer under its
   own dialog (or blank the printout). */
let pdfDialogOpen = false;

function positionPdfOverlay() {
  if (!pdfWin || ParadoxApi.isWindowDestroyed(pdfWin) || !win || ParadoxApi.isWindowDestroyed(win)) return;
  const [cbw, cbh] = ParadoxApi.windowContentSize(win);
  const bounds = {
    x: 0,
    y: chromeHeight,
    width: cbw,
    height: Math.max(0, cbh - chromeHeight)
  };
  const cur = ParadoxApi.windowBounds(pdfWin);
  if (
    cur.x !== bounds.x ||
    cur.y !== bounds.y ||
    cur.width !== bounds.width ||
    cur.height !== bounds.height
  ) {
    ParadoxApi.setWindowBounds(pdfWin, bounds);
  }
}

function ensurePdfWindow() {
  if (pdfWin && !ParadoxApi.isWindowDestroyed(pdfWin)) return pdfWin;
  pdfWinReady = false;
  pdfWin = ParadoxApi.createOverlayView(win, {
    width: 800,
    height: 600,
    backgroundColor: '#2b2b30',
    webPreferences: {
      preload: path.join(__dirname, 'preload-pdf.js')
    }
  });
  ParadoxApi.loadWindowFile(pdfWin, path.join(__dirname, 'renderer', 'pdf-overlay.html'));
  ParadoxApi.onceTabEvent(pdfWin, 'did-finish-load', () => {
    pdfWinReady = true;
    const queued = pdfOverlayQueue;
    pdfOverlayQueue = [];
    for (const msg of queued)
      ParadoxApi.sendToTab(pdfWin, 'paradox:pdf-overlay-render', msg);
    showPdfOverlay();
  });
  /* Browser shortcuts keep working while the viewer has focus,
     routed to the renderer like chrome-focus keys. */
  ParadoxApi.onTabEvent(pdfWin, 'before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || shortcutCapture) return;
    const action = shortcutAction(input, shortcutOverrides);
    if (action && action !== 'cross-toggle') {
      event.preventDefault();
      send('paradox:shortcut', action);
    }
  });
  ParadoxApi.onWindowEvent(pdfWin, 'blur', scheduleOverlayBlurCheck);
  ParadoxApi.onWindowEvent(pdfWin, 'focus', onPararelWindowFocus);
  ParadoxApi.onWindowEvent(pdfWin, 'closed', () => {
    pdfWin = null;
    pdfWinReady = false;
  });
  return pdfWin;
}

function sendPdfOverlay(msg) {
  const w = ensurePdfWindow();
  if (pdfWinReady) ParadoxApi.sendToTab(w, 'paradox:pdf-overlay-render', msg);
  else pdfOverlayQueue.push(msg);
}

function showPdfOverlay() {
  if (appBlurred) return; // never float over another app
  if (!win || ParadoxApi.isWindowDestroyed(win) || !pdfOverlay || !pdfOverlay.visible)
    return;
  const w = ensurePdfWindow();
  positionPdfOverlay();
  if (pdfWinReady && !ParadoxApi.isWindowVisible(w)) ParadoxApi.showWindowInactive(w);
  /* A panel (e.g. the summary panel) floats above the PDF
     viewer: re-raising the viewer must not bury it. */
  if (panelPayload && panelWin && !ParadoxApi.isWindowDestroyed(panelWin)) {
    ParadoxApi.raiseOverlayView(panelWin);
  }
}

function openPdfOverlay(tabId, jobId, payload) {
  pdfOverlay = {
    tabId,
    jobId,
    visible: true,
    fileName: payload.fileName || 'PDF',
    /* Kept for the viewer's download button (saves the
       original PDF, like Chromium's viewer does). */
    buffer: payload.bytes ? Buffer.from(payload.bytes) : null,
    url: payload.url || ''
  };
  pdfHiddenByBlur = false;
  clearTimeout(pdfBlurTimer);
  pdfBlurTimer = null;
  pdfOverlayQueue = pdfOverlayQueue.filter((m) => m.type !== 'open');
  sendPdfOverlay({ type: 'open', jobId, ...payload });
  showPdfOverlay();
}

function closePdfOverlay(tabId) {
  if (!pdfOverlay) return;
  if (tabId != null && pdfOverlay.tabId !== tabId) return;
  pdfOverlay = null;
  pdfHiddenByBlur = false;
  clearTimeout(pdfBlurTimer);
  pdfBlurTimer = null;
  pdfOverlayQueue = [];
  if (pdfWin && !ParadoxApi.isWindowDestroyed(pdfWin)) {
    if (pdfWinReady)
      ParadoxApi.sendToTab(pdfWin, 'paradox:pdf-overlay-render', {
        type: 'close'
      });
    if (ParadoxApi.isWindowVisible(pdfWin)) ParadoxApi.hideWindow(pdfWin);
  }
}

function pdfDocumentUrl(url) {
  return String(url || '').split('#')[0];
}

/* Show a cached document in Pararel-PDF-viewer. With
   translated:true the already-translated pages replay over
   the original text; otherwise it opens as the original,
   exactly like the built-in viewer would show it. */
function openPdfDocumentView(tabId, doc, opts) {
  const jobId = ++pdfViewerSeq;
  doc.viewerJobId = jobId;
  openPdfOverlay(tabId, jobId, {
    fileName: doc.fileName || 'PDF',
    labels: doc.labels || {},
    bytes: new Uint8Array(doc.buffer),
    url: doc.url,
    translated: !!(opts && opts.translated)
  });
  if (
    (doc.extReplacements && doc.extReplacements.size) ||
    (doc.extAnnotations && doc.extAnnotations.length)
  ) {
    sendPdfOverlay({
      type: 'ext-write',
      jobId,
      replacements: [...(doc.extReplacements || new Map()).values()],
      annotations: doc.extAnnotations || []
    });
  }
  if (opts && opts.translated && doc.translatedPages) {
    for (const pageMsg of doc.translatedPages.values())
      sendPdfOverlay({ ...pageMsg, jobId });
    sendPdfOverlay({
      type: 'done',
      jobId,
      totalPages: doc.totalPages || 0,
      truncated: !!doc.truncated
    });
  }
  return jobId;
}

ParadoxApi.ipcOn('paradox:pdf-overlay-visible', (_e, visible) => {
  if (!pdfOverlay) return;
  pdfOverlay.visible = !!visible;
  if (pdfOverlay.visible) showPdfOverlay();
  else if (pdfWin && !ParadoxApi.isWindowDestroyed(pdfWin) && ParadoxApi.isWindowVisible(pdfWin))
    ParadoxApi.hideWindow(pdfWin);
});

ParadoxApi.ipcOn('paradox:pdf-overlay-close', () => {
  closePdfOverlay(null);
});

/* The translated viewer's toolbar mirrors Chromium's PDF
   viewer, including download (saves the original PDF) and
   print (prints the translated view the user is looking at). */
ParadoxApi.ipcOn('paradox:pdf-overlay-event', async (_e, ev) => {
  if (!pdfOverlay || !ev) return;
  if (ev.type === 'state') {
    if (ev.jobId === pdfOverlay.jobId) {
      pdfOverlay.state = {
        currentPage: Number(ev.currentPage) || 1,
        zoom: Number(ev.zoom) || 100,
        totalPages: Number(ev.totalPages) || 0
      };
    }
    return;
  }
  if (ev.type === 'download') {
    if (!pdfOverlay.buffer) return;
    const buffer = pdfOverlay.buffer;
    let filename = sanitizeDownloadFilename(pdfOverlay.fileName || 'PDF');
    if (!/\.pdf$/i.test(filename)) filename += '.pdf';
    let savePath = '';
    const forcedDir = process.env.PARADOX_DOWNLOAD_DIR;
    pdfDialogOpen = true;
    try {
      if (forcedDir) {
        try {
          fs.mkdirSync(forcedDir, { recursive: true });
        } catch (_e2) {}
        savePath = uniquePathInDir(forcedDir, filename);
      } else {
        let downloadsDir = '';
        try {
          downloadsDir = ParadoxApi.appPath('downloads');
        } catch (_e2) {}
        if (!downloadsDir) downloadsDir = ParadoxApi.appPath('home');
        const opts = {
          defaultPath: uniquePathInDir(downloadsDir, filename),
          buttonLabel: tr('common.save')
        };
        const res =
          win && !ParadoxApi.isWindowDestroyed(win)
            ? await ParadoxApi.showSaveDialog(win, opts)
            : await ParadoxApi.showSaveDialog(null, opts);
        if (!res.canceled && res.filePath) savePath = res.filePath;
      }
      if (savePath) {
        fs.writeFileSync(savePath, buffer);
        logLine('pdf viewer download saved file=' + path.basename(savePath));
      }
    } catch (err) {
      logLine(
        'pdf viewer download failed ' + ((err && err.message) || err)
      );
    } finally {
      pdfDialogOpen = false;
      showPdfOverlay();
    }
  } else if (ev.type === 'print') {
    if (!pdfWin || ParadoxApi.isWindowDestroyed(pdfWin)) return;
    const jobId = pdfOverlay.jobId;
    pdfDialogOpen = true;
    try {
      ParadoxApi.printTab(pdfWin, 
        { printBackground: true, silent: false },
        (success, reason) => {
          pdfDialogOpen = false;
          if (!success && reason)
            logLine('pdf viewer print: ' + reason);
          if (pdfOverlay && pdfOverlay.jobId === jobId)
            sendPdfOverlay({ type: 'print-done', jobId });
          showPdfOverlay();
        }
      );
    } catch (err) {
      pdfDialogOpen = false;
      logLine('pdf viewer print failed ' + ((err && err.message) || err));
      if (pdfOverlay && pdfOverlay.jobId === jobId)
        sendPdfOverlay({ type: 'print-done', jobId });
    }
  }
});

/* App-level focus tracking for the overlay views. Focus
   moving between Pararel's own windows (main -> menu/panel
   overlay, which are focusable) must not close anything, so a
   blur only schedules a check: if no Pararel window holds
   focus a moment later, the user switched to another app and
   every overlay comes down. Transient popups (H&C/T-VH&C,
   cascade, mini-tree, suggestions, menu) are closed for good
   via the renderer; a panel/dialog/find bar is only hidden
   and comes back when the main window regains focus, so
   switching away and back does not lose it.

   The translated-PDF viewer is the exception: it is a
   full page-area view, not a popup, and hiding it reveals
   the original PDF underneath. A screenshot tool taking
   focus for a moment therefore flashed the original text
   back into view (and into the shot). So the PDF viewer
   gets a grace period: transient popups still come down
   immediately (the v40 floating-over-Firefox fix), but the
   PDF viewer only hides if no Pararel window has regained
   focus after PDF_BLUR_GRACE_MS. A real app switch still
   hides it, just a moment later; a screenshot's brief
   focus grab never hides it at all. Minimising hides
   everything at once, grace or not. */
const PDF_BLUR_GRACE_MS = 2500;
function pararelWindowFocused() {
  /* Single window: only the main window's OS focus counts.
     An overlay view's webContents can still report focused
     after the window itself blurred, which must not veto
     the blur handling. */
  return !!(win && !ParadoxApi.isWindowDestroyed(win) && ParadoxApi.isWindowFocused(win));
}

function hideOverlaysOnAppBlur(force) {
  if (!force && pararelWindowFocused()) return;
  appBlurred = true;
  crossHoverOpen = false;
  branchMenuOpen = false;
  hideCrossOverlay();
  if (menuPayload) {
    hideMenuOverlay();
    send('paradox:menu-event', { type: 'closed' });
  }
  if (panelWin && !ParadoxApi.isWindowDestroyed(panelWin) && ParadoxApi.isWindowVisible(panelWin)) {
    panelHiddenByBlur = !!panelPayload;
    ParadoxApi.hideWindow(panelWin);
  }
  if (force) {
    clearTimeout(pdfBlurTimer);
    pdfBlurTimer = null;
    hidePdfViewerOnBlur();
  } else if (
    pdfWin && !ParadoxApi.isWindowDestroyed(pdfWin) && ParadoxApi.isWindowVisible(pdfWin) && !pdfDialogOpen
  ) {
    clearTimeout(pdfBlurTimer);
    pdfBlurTimer = setTimeout(() => {
      pdfBlurTimer = null;
      if (!pararelWindowFocused()) hidePdfViewerOnBlur();
    }, PDF_BLUR_GRACE_MS);
  }
  send('paradox:app-blur', {});
}

function hidePdfViewerOnBlur() {
  if (pdfWin && !ParadoxApi.isWindowDestroyed(pdfWin) && ParadoxApi.isWindowVisible(pdfWin) && !pdfDialogOpen) {
    pdfHiddenByBlur = !!pdfOverlay;
    ParadoxApi.hideWindow(pdfWin);
  }
}

function scheduleOverlayBlurCheck() {
  clearTimeout(overlayBlurTimer);
  overlayBlurTimer = setTimeout(() => {
    overlayBlurTimer = null;
    hideOverlaysOnAppBlur(false);
  }, 60);
}

function onPararelWindowFocus() {
  clearTimeout(overlayBlurTimer);
  overlayBlurTimer = null;
  clearTimeout(pdfBlurTimer);
  pdfBlurTimer = null;
  appBlurred = false;
  /* Whatever window regained focus (main, panel, PDF viewer),
     stateful overlays hidden by the app switch come back.
     Previously only the main window's focus re-showed them,
     so focus returning to another Pararel window left the
     PDF viewer hidden with the original showing. */
  if (panelHiddenByBlur && panelPayload) {
    panelHiddenByBlur = false;
    showPanelOverlay();
  }
  if (pdfHiddenByBlur && pdfOverlay) {
    pdfHiddenByBlur = false;
    showPdfOverlay();
  }
}

ParadoxApi.ipcOn('paradox:panel-overlay-show', (_e, payload) => {
  panelPayload = payload;
  showPanelOverlay();
});

ParadoxApi.ipcOn('paradox:panel-overlay-hide', () => {
  hidePanelOverlay();
});

ParadoxApi.ipcOn('paradox:panel-overlay-command', (_e, cmd) => {
  if (panelWin && !ParadoxApi.isWindowDestroyed(panelWin) && panelWinReady) {
    ParadoxApi.sendToTab(panelWin, 'paradox:panel-overlay-command', cmd);
  }
});

/* User events from the mirrored panel, forwarded to the main
   renderer which applies them to the real DOM. */
ParadoxApi.ipcOn('paradox:panel-overlay-event', (event, ev) => {
  if (!panelWin || ParadoxApi.tabId(event.sender) !== ParadoxApi.tabId(panelWin)) return;
  if (ev && ev.type === 'contextmenu' && panelPayload) {
    /* Translate overlay-local coords to main-window content
       coords for the context menu anchor. */
    const b = ParadoxApi.windowBounds(panelWin);
    ev.anchorX = b.x + (ev.clientX || 0);
    ev.anchorY = b.y + (ev.clientY || 0);
  }
  send('paradox:panel-event', ev);
});

ParadoxApi.ipcOn('paradox:cross-overlay-show', (_e, payload) => {
  crossPayload = payload;
  showCrossOverlay();
});

ParadoxApi.ipcOn('paradox:cross-overlay-hide', () => {
  hideCrossOverlay();
});

ParadoxApi.ipcOn('paradox:menu-overlay-show', (_e, payload) => {
  menuPayload = payload;
  showMenuOverlay();
});

ParadoxApi.ipcOn('paradox:menu-overlay-hide', () => {
  hideMenuOverlay();
});

/* Context-menu actions that need the page webContents or the
   system clipboard (the renderer owns the menu itself). */
ParadoxApi.ipcHandle('paradox:context-action', (_e, req) => {
  if (!req) return false;
  const view = req.tabId ? views.get(req.tabId) : null;
  const wc = view && !ParadoxApi.isTabDestroyed(view) ? view : null;
  switch (req.action) {
    case 'copy-text':
      ParadoxApi.clipboardWriteText(String(req.text || ''));
      return true;
    case 'save-image':
      if (wc && req.url) ParadoxApi.downloadTabUrl(wc, req.url);
      return !!wc;
    case 'copy-image':
      if (wc) ParadoxApi.copyTabImageAt(wc, Math.round(req.x) || 0, Math.round(req.y) || 0);
      return !!wc;
    case 'inspect':
      if (wc) {
        ParadoxApi.inspectTab(wc, Math.round(req.x) || 0, Math.round(req.y) || 0);
      }
      return !!wc;
    case 'edit':
      if (!wc) return false;
      if (req.command === 'cut') ParadoxApi.editTab(wc, 'cut');
      else if (req.command === 'copy') ParadoxApi.editTab(wc, 'copy');
      else if (req.command === 'paste') ParadoxApi.editTab(wc, 'paste');
      else if (req.command === 'selectAll') ParadoxApi.editTab(wc, 'selectAll');
      else return false;
      return true;
    default:
      return false;
  }
});

/* Clicks/keys from the menu overlay, forwarded to the main
   renderer which owns the menu action handlers. */
ParadoxApi.ipcOn('paradox:menu-overlay-event', (e, ev) => {
  if (!menuWin || ParadoxApi.isWindowDestroyed(menuWin)) return;
  if (ParadoxApi.tabId(e.sender) !== ParadoxApi.tabId(menuWin)) return;
  if (ev && ev.type === 'close') hideMenuOverlay();
  send('paradox:menu-event', ev);
});

/* Pointer/key events from the overlay view, forwarded to the
   main renderer which owns the Hover & Click state. The one
   exception is the right-drag: the main process moves the
   overlay view itself (position only, content untouched,
   like dragging any window) instead of routing every
   mousemove through the renderer for a full re-render. The
   renderer still hears drag-start/move/end so it can settle
   its anchor on release. */
ParadoxApi.ipcOn('paradox:cross-overlay-event', (e, ev) => {
  if (!crossWin || ParadoxApi.isWindowDestroyed(crossWin)) return;
  if (ParadoxApi.tabId(e.sender) !== ParadoxApi.tabId(crossWin)) return;
  if (ev && ev.type === 'drag-start') {
    crossDragWin = {
      screenX: ev.screenX,
      screenY: ev.screenY,
      bounds: ParadoxApi.windowBounds(crossWin)
    };
  } else if (ev && ev.type === 'drag-move' && crossDragWin) {
    const x = Math.round(
      crossDragWin.bounds.x + (ev.screenX - crossDragWin.screenX)
    );
    const y = Math.round(
      crossDragWin.bounds.y + (ev.screenY - crossDragWin.screenY)
    );
    const cur = ParadoxApi.windowBounds(crossWin);
    if (cur.x !== x || cur.y !== y) {
      ParadoxApi.setWindowBounds(crossWin, { x, y, width: cur.width, height: cur.height });
    }
  } else if (ev && ev.type === 'drag-end') {
    if (crossDragWin && typeof ev.screenX === 'number') {
      const x = Math.round(
        crossDragWin.bounds.x + (ev.screenX - crossDragWin.screenX)
      );
      const y = Math.round(
        crossDragWin.bounds.y + (ev.screenY - crossDragWin.screenY)
      );
      const cur = ParadoxApi.windowBounds(crossWin);
      if (cur.x !== x || cur.y !== y) {
        ParadoxApi.setWindowBounds(crossWin, { x, y, width: cur.width, height: cur.height });
      }
    }
    crossDragWin = null;
  }
  send('paradox:cross-event', ev);
});

/* The renderer could not open the cross Hover & Click for a
   key claimed in the page (e.g. a panel is open): replay a
   plain claimed key into the visible page so focus / typing
   still happens there. A Ctrl/Alt combo is simply swallowed
   (replaying it could trigger a page shortcut). */
ParadoxApi.ipcHandle('paradox:replay-tab', () => {
  const view = visibleTabId ? views.get(visibleTabId) : null;
  if (!view) return true;
  const wc = view;
  const claim = lastCrossClaim.get(ParadoxApi.tabId(wc));
  lastCrossClaim.delete(ParadoxApi.tabId(wc));
  if (claim && Date.now() - claim.at < 5000) {
    if (isPlainShortcutCombo(comboFromInput(claim.input))) {
      replayKey(wc, claim.input);
    }
  } else {
    replayTab(wc);
  }
  return true;
});

ParadoxApi.ipcHandle('paradox:view-focus', (_e, tabId) => {
  const view = views.get(tabId);
  if (view && !ParadoxApi.isTabDestroyed(view)) {
    ParadoxApi.focusTab(view);
  }
  return true;
});

/* Address-bar / home-search suggestions from the chosen search
   engine. Only engines with a public suggestion endpoint are
   queried (DuckDuckGo / Google / Bing); Brave, Yahoo! JAPAN and
   custom engines get local candidates only, so typed text never
   goes somewhere the user did not pick. Fetched here so the
   renderer CSP stays closed; the renderer debounces and never
   calls this in secret mode. Failures just mean no search
   suggestions. The query is not logged. */
const SUGGEST_ENDPOINTS = {
  duckduckgo: (q) =>
    'https://duckduckgo.com/ac/?type=list&q=' + encodeURIComponent(q),
  google: (q) =>
    'https://suggestqueries.google.com/complete/search?client=firefox&q=' +
    encodeURIComponent(q),
  bing: (q) => 'https://api.bing.com/osjson.aspx?query=' + encodeURIComponent(q)
};
ParadoxApi.ipcHandle('paradox:suggest', async (_e, query, engine) => {
  const q = String(query || '')
    .trim()
    .slice(0, 200);
  const endpoint = SUGGEST_ENDPOINTS[engine || 'duckduckgo'];
  if (!q || !endpoint) return [];
  try {
    const res = await fetch(endpoint(q), {
      signal: AbortSignal.timeout(2500)
    });
    if (!res.ok) return [];
    const data = await res.json();
    const list = Array.isArray(data) && Array.isArray(data[1]) ? data[1] : [];
    return list.filter((s) => typeof s === 'string' && s).slice(0, 8);
  } catch (_e) {
    return [];
  }
});

ParadoxApi.ipcHandle('paradox:chrome-height', (_e, height) => {
  chromeHeight = Math.max(0, Math.round(height));
  layoutViews();
  positionPdfOverlay();
  return true;
});

ParadoxApi.ipcHandle('paradox:clear-temp', async (_e, tabId) => {
  destroyView(tabId);
  await clearPartition('persist:paradox-temp-' + tabId);
  return true;
});

/* All secret site data is gone once no secret tab remains:
   the main secret partition plus every secret section's.
   Extensions and their settings are preserved (harvested to
   the canonical store and left in place, still loaded). */
async function clearSecretPartitions() {
  const names = new Set(['persist:paradox-secret']);
  for (const name of configuredPartitions) {
    if (name.startsWith('persist:paradox-secret')) names.add(name);
  }
  /* Sections from a previous run may have left partition
     directories behind (crash before the wipe); sweep those. */
  try {
    const base = path.join(ParadoxApi.appPath('userData'), 'Partitions');
    for (const entry of fs.readdirSync(base)) {
      if (
        entry === 'paradox-secret' ||
        entry.startsWith('paradox-secret-sec-')
      ) {
        names.add('persist:' + entry);
      }
    }
  } catch (_e) {
    /* no partitions yet */
  }
  for (const name of names) {
    await clearPartition(name, { preserveExtensionData: true });
  }
}
ParadoxApi.ipcHandle('paradox:clear-secret', async () => {
  await clearSecretPartitions();
  return true;
});

/* Section deletion also deletes that section's storage
   (cookies, cache, site data). Temp sections have no section
   partition — their tabs' per-tab partitions are cleared with
   the tabs — so this is a no-op there. Main cannot be deleted
   from the UI, but refuse it here too: its partition is the
   legacy one holding existing logins. */
ParadoxApi.ipcHandle(
  'paradox:clear-section',
  async (_e, mode, sectionId, cookieGroup) => {
    if (!sectionId || sectionId === 'main') return false;
    if (cookieGroup === 'main') return false;
    const partition = sectionPartition(mode, sectionId, cookieGroup);
    if (!partition) return true;
    await clearPartition(partition);
    return true;
  }
);

/* Cookie inheritance snapshot: copy every cookie from one
   tab's partition to another's, on this device only. The two
   tabs must be in the same mode — secret/temp cookies never
   cross into normal (or each other), and nothing here is ever
   synced. Partition directories themselves are not duplicated
   (Chromium owns their layout); cookies are copied one by one
   through the session API, preserving domain/path/expiry/
   httpOnly/secure/sameSite. Site data other than cookies
   (localStorage, IndexedDB) is not copied. */
function partitionMode(partition) {
  const p = String(partition || '');
  if (p.startsWith('persist:paradox-secret')) return 'secret';
  if (p.startsWith('persist:paradox-temp-')) return 'temp';
  if (p.startsWith('persist:paradox-normal')) return 'normal';
  return null;
}
ParadoxApi.ipcHandle('paradox:copy-cookies', async (_e, fromTab, toTab) => {
  if (!fromTab || !toTab || fromTab.mode !== toTab.mode) {
    return { ok: false, copied: 0, failed: 0, error: 'mode-mismatch' };
  }
  const fromPartition = partitionFor(fromTab);
  const toPartition = partitionFor(toTab);
  if (
    !isParadoxPartition(fromPartition) ||
    !isParadoxPartition(toPartition) ||
    partitionMode(fromPartition) !== fromTab.mode ||
    partitionMode(toPartition) !== toTab.mode
  ) {
    return { ok: false, copied: 0, failed: 0, error: 'bad-partition' };
  }
  if (fromPartition === toPartition) {
    return { ok: true, copied: 0, failed: 0, samePartition: true };
  }
  const fromSes = ParadoxApi.getSession(fromPartition);
  const toSes = ParadoxApi.getSession(toPartition);
  configureSession(fromPartition, fromSes);
  configureSession(toPartition, toSes);
  const cookies = await ParadoxApi.listCookies(fromSes, {});
  let copied = 0;
  let failed = 0;
  for (const cookie of cookies) {
    try {
      const host = String(cookie.domain || '').replace(/^\./, '');
      if (!host || !cookie.name) {
        failed++;
        continue;
      }
      const details = {
        url:
          (cookie.secure ? 'https://' : 'http://') +
          host +
          (cookie.path || '/'),
        name: cookie.name,
        value: cookie.value || '',
        path: cookie.path || '/',
        secure: !!cookie.secure,
        httpOnly: !!cookie.httpOnly
      };
      if (!cookie.hostOnly) details.domain = cookie.domain;
      if (!cookie.session && cookie.expirationDate) {
        details.expirationDate = cookie.expirationDate;
      }
      if (cookie.sameSite && cookie.sameSite !== 'unspecified') {
        details.sameSite = cookie.sameSite;
      }
      await ParadoxApi.setCookie(toSes, details);
      copied++;
    } catch (_err) {
      failed++;
    }
  }
  try {
    await ParadoxApi.flushCookies(toSes);
  } catch (_err) {
    /* flush is best effort; cookies are already set */
  }
  logLine(
    'cookies copied mode=' + fromTab.mode +
      ' copied=' + copied + ' failed=' + failed
  );
  return { ok: failed === 0, copied, failed };
});

/* Sample the representative colour of a site's favicon, so bookmark
   tiles can be tinted with the site's icon colour. Best effort only:
   any failure returns null and the renderer falls back to its palette. */
async function faviconColor(wc) {
  try {
    const pageUrl = ParadoxApi.tabUrl(wc);
    if (!/^https?:/i.test(pageUrl)) return null;
    let iconUrl = '';
    try {
      iconUrl = await ParadoxApi.executeInTab(wc, 
        `(document.querySelector('link[rel~="icon"]')||{}).href || ''`,
        true
      );
    } catch (_e) {
      /* fall through to /favicon.ico */
    }
    if (!iconUrl) iconUrl = new URL('/favicon.ico', pageUrl).href;
    const res = await fetch(iconUrl, {
      signal: AbortSignal.timeout(4000),
      headers: { 'user-agent': 'ParadoX/0.3' }
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 512 * 1024) return null;
    const img = ParadoxApi.imageFromBuffer(buf);
    if (ParadoxApi.imageIsEmpty(img)) return null;
    const { width, height } = ParadoxApi.imageSize(img);
    const small = ParadoxApi.resizeImage(img, {
      width: 16,
      height: Math.max(1, Math.round((16 * height) / width))
    });
    const bmp = ParadoxApi.imageToBitmap(small); // BGRA
    let r = 0,
      g = 0,
      b = 0,
      wsum = 0;
    for (let i = 0; i + 3 < bmp.length; i += 4) {
      const a = bmp[i + 3] / 255;
      if (a < 0.4) continue;
      const pr = bmp[i + 2],
        pg = bmp[i + 1],
        pb = bmp[i];
      const mx = Math.max(pr, pg, pb),
        mn = Math.min(pr, pg, pb);
      /* weight saturated, mid-bright pixels most: they carry the brand */
      const sat = mx === 0 ? 0 : (mx - mn) / mx;
      const w = a * (0.25 + sat * 2) * (mx > 245 && sat < 0.08 ? 0.15 : 1);
      r += pr * w;
      g += pg * w;
      b += pb * w;
      wsum += w;
    }
    if (!wsum) return null;
    return [r, g, b].map((v) =>
      Math.max(0, Math.min(255, Math.round(v / wsum)))
    );
  } catch (_e) {
    return null;
  }
}

/* Fetch one site's favicon and return it as a small data URL for
   the tab strip / tree panel. Candidates are the URLs the page
   declared (page-favicon-updated); with none, /favicon.ico on the
   page's own origin is tried. The fetch goes through the tab's own
   session, so an icon behind the same login as the page still
   loads, and secret/temp icons never touch another partition.
   Raster icons are re-encoded as a 64px PNG (crisp in the
   home shortcut disc, still tiny in the cache); SVG / ICO that
   nativeImage cannot decode are passed through only when small and
   free of scripts / external references. Anything else -> null,
   and the renderer shows a letter tile instead. */
function faviconDataUrl(buf, contentType) {
  if (!buf || !buf.length || buf.length > 512 * 1024) return null;
  const img = ParadoxApi.imageFromBuffer(buf);
  if (!ParadoxApi.imageIsEmpty(img)) {
    const { width, height } = ParadoxApi.imageSize(img);
    if (!width || !height) return null;
    const scale = Math.min(1, 64 / Math.max(width, height));
    const small =
      scale < 1
        ? ParadoxApi.resizeImage(img, {
            width: Math.max(1, Math.round(width * scale)),
            height: Math.max(1, Math.round(height * scale))
          })
        : img;
    const png = ParadoxApi.imageToPng(small);
    return png.length
      ? 'data:image/png;base64,' + png.toString('base64')
      : null;
  }
  const head = buf.subarray(0, 512).toString('utf8');
  const isSvg =
    /image\/svg/i.test(contentType || '') ||
    /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)?<svg[\s>]/i.test(head);
  if (isSvg && buf.length <= 64 * 1024) {
    const text = buf.toString('utf8');
    if (!/<script|on\w+\s*=|href\s*=\s*["'](?!#|data:image\/)/i.test(text)) {
      return 'data:image/svg+xml;base64,' + buf.toString('base64');
    }
    return null;
  }
  const isIco =
    buf.length > 4 &&
    buf[0] === 0 &&
    buf[1] === 0 &&
    (buf[2] === 1 || buf[2] === 2) &&
    buf[3] === 0;
  if (isIco && buf.length <= 128 * 1024) {
    return 'data:image/x-icon;base64,' + buf.toString('base64');
  }
  return null;
}

ParadoxApi.ipcHandle('paradox:favicon-fetch', async (_e, tabId, urls, targetUrl, tabInfo) => {
  const view = views.get(tabId);
  /* targetUrl is set for home shortcut tiles: the site may never
     have been visited, so its declared icons are unknown, and a
     home tab has no view at all. Resolve the tab's session from
     its partition instead, keeping secret/temp shortcut icons
     inside their own partition. */
  let ses = view ? ParadoxApi.sessionOfTab(view) : null;
  if (!ses && tabInfo) {
    const partition = partitionFor(tabInfo);
    ses = ParadoxApi.getSession(partition);
    configureSession(partition, ses);
  }
  if (!ses) return null;
  const origin = originOfUrl(
    targetUrl || (view ? ParadoxApi.tabUrl(view) : '')
  );
  if (!origin) return null;
  let candidates = orderFaviconUrls(urls);
  if (!candidates.length && targetUrl) {
    try {
      const page = await ParadoxApi.fetchInSession(ses, targetUrl, {
        signal: AbortSignal.timeout(5000),
        headers: { accept: 'text/html' }
      });
      if (page.ok && /text\/html/i.test(page.headers.get('content-type') || '')) {
        candidates = parseFaviconLinks(
          (await page.text()).slice(0, 256 * 1024),
          page.url || targetUrl
        );
      }
    } catch (_e) {
      /* fall through to the well-known paths */
    }
    candidates = orderFaviconUrls([
      ...candidates,
      origin + '/favicon.ico',
      origin + '/apple-touch-icon.png'
    ]);
  }
  if (!candidates.length) candidates = [origin + '/favicon.ico'];
  for (const url of candidates.slice(0, 6)) {
    try {
      if (/^data:image\//i.test(url)) {
        const comma = url.indexOf(',');
        if (comma < 0) continue;
        const meta = url.slice(0, comma);
        const buf = /;base64/i.test(meta)
          ? Buffer.from(url.slice(comma + 1), 'base64')
          : Buffer.from(decodeURIComponent(url.slice(comma + 1)), 'utf8');
        const data = faviconDataUrl(buf, meta);
        if (data) return data;
        continue;
      }
      const res = await ParadoxApi.fetchInSession(ses, url, {
        signal: AbortSignal.timeout(5000),
        headers: { accept: 'image/*' }
      });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      const data = faviconDataUrl(buf, res.headers.get('content-type') || '');
      if (data) return data;
    } catch (_e2) {
      /* try the next candidate */
    }
  }
  return null;
});

ParadoxApi.ipcHandle('paradox:page-meta', async (_e, tabId) => {
  const view = views.get(tabId);
  if (!view) return null;
  const wc = view;
  let description = '';
  try {
    description = await ParadoxApi.executeInTab(wc, 
      `(document.querySelector('meta[name="description"]')||{}).content || ''`,
      true
    );
  } catch (_e) {
    /* page may not allow it */
  }
  const iconColor = await faviconColor(wc);
  return {
    title: ParadoxApi.tabTitle(wc),
    url: ParadoxApi.tabUrl(wc),
    description: String(description || ''),
    iconColor
  };
});

/* ---------- password vault IPC ---------- */

ParadoxApi.ipcHandle('paradox:pw-status', async () => ({
  ...passwords().status(),
  platform: process.platform,
  helloAvailability: await getHelloAvailability()
}));
ParadoxApi.ipcHandle('paradox:pw-setup', (_e, pin) => passwords().setup(pin));
ParadoxApi.ipcHandle('paradox:pw-unlock', (_e, pin) => passwords().unlock(pin));
/* Windows Hello setup/unlock/migration. Each requires a fresh
   Hello consent check in this process before the DPAPI-wrapped
   vault key is created or unwrapped. Any non-Verified result is
   returned to the renderer so it can fall back to the app PIN. */
/* Failure detail for the renderer dialog, so the user can report
   why the Hello prompt did not appear without digging out the log. */
function helloFailure(consent) {
  return {
    ok: false,
    error: 'hello-not-verified',
    result: consent.result || consent.error || 'unknown',
    debug: consent.debug || [],
    exitCode: consent.exitCode ?? null,
    stderr: consent.stderr || '',
    availability: helloAvailability
  };
}
ParadoxApi.ipcHandle('paradox:pw-setup-hello', async () => {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'hello-unsupported' };
  }
  /* No availability gate: always attempt the consent prompt. */
  const consent = await helloConsent();
  if (!consent.ok) return helloFailure(consent);
  return passwords().setupHello();
});
ParadoxApi.ipcHandle('paradox:pw-unlock-hello', async () => {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'hello-unsupported' };
  }
  const consent = await helloConsent();
  if (!consent.ok) return helloFailure(consent);
  return passwords().unlockHello();
});
ParadoxApi.ipcHandle('paradox:pw-enable-hello', async () => {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'hello-unsupported' };
  }
  if (!passwords().unlocked()) return { ok: false, error: 'locked' };
  const consent = await helloConsent();
  if (!consent.ok) return helloFailure(consent);
  const res = passwords().addHelloWrap();
  logLine('windows hello wrap added ok=' + res.ok);
  return res;
});
ParadoxApi.ipcHandle('paradox:pw-add-pin', (_e, pin) => passwords().addPinWrap(pin));
ParadoxApi.ipcHandle('paradox:pw-lock', () => passwords().lock());
ParadoxApi.ipcHandle('paradox:pw-list', () => passwords().list());
ParadoxApi.ipcHandle('paradox:pw-save', (_e, origin, username, password) =>
  passwords().save(origin, username, password)
);
ParadoxApi.ipcHandle('paradox:pw-delete', (_e, id) => passwords().remove(id));
ParadoxApi.ipcHandle('paradox:pw-matching', (_e, origin) =>
  passwords().matching(origin)
);
ParadoxApi.ipcHandle('paradox:pw-fill', (_e, tabId, entryId) =>
  fillCredential(tabId, entryId)
);

/* A submitted login form in a normal-mode tab. The origin comes from
   the view's real URL; page-supplied data is only the credential.
   The renderer asks the user whether to save it. */
ParadoxApi.ipcOn('paradox:cred-captured', (event, cred) => {
  let tabId = null;
  for (const [id, view] of views) {
    if (ParadoxApi.tabId(view) === ParadoxApi.tabId(event.sender)) {
      tabId = id;
      break;
    }
  }
  if (!tabId || viewModes.get(tabId) !== 'normal') return;
  const origin = originOf(ParadoxApi.tabUrl(event.sender));
  if (!origin || !cred || !cred.password) return;
  logLine('login form submitted origin=' + origin);
  send('paradox:cred-offer', {
    tabId,
    origin,
    username: String(cred.username || ''),
    password: String(cred.password || '')
  });
});

/* ---------- AI feature: encrypted API keys + chat ----------
   API keys are never written in plaintext and never sent to the
   renderer. They are encrypted with safeStorage (DPAPI on Windows,
   keychain/secret-service where available) and kept in
   paradox-ai.json; only "is a key set for provider X" is reported.
   When safeStorage is unavailable, keys are AES-256-GCM encrypted
   with a random local key file (0600) as a fallback. */
function aiKeyFile() {
  return path.join(ParadoxApi.appPath('userData'), 'paradox-ai.json');
}
function readAiKeys() {
  try {
    const data = JSON.parse(fs.readFileSync(aiKeyFile(), 'utf8'));
    return data && typeof data === 'object' && data.keys ? data : { keys: {} };
  } catch (_e) {
    return { keys: {} };
  }
}
function writeAiKeys(data) {
  fs.mkdirSync(path.dirname(aiKeyFile()), { recursive: true });
  fs.writeFileSync(aiKeyFile(), JSON.stringify(data), { mode: 0o600 });
}
function fallbackKey() {
  const file = path.join(ParadoxApi.appPath('userData'), 'paradox-ai.key');
  try {
    const key = fs.readFileSync(file);
    if (key.length === 32) return key;
  } catch (_e) {
    /* create below */
  }
  const key = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, key, { mode: 0o600 });
  return key;
}
function encryptApiKey(plain) {
  if (ParadoxApi.encryptionAvailable()) {
    return 'ss:' + ParadoxApi.encryptString(plain).toString('base64');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', fallbackKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return (
    'gcm:' + Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64')
  );
}
function decryptApiKey(stored) {
  try {
    if (typeof stored !== 'string') return null;
    if (stored.startsWith('ss:')) {
      if (!ParadoxApi.encryptionAvailable()) return null;
      return ParadoxApi.decryptString(Buffer.from(stored.slice(3), 'base64'));
    }
    if (stored.startsWith('gcm:')) {
      const buf = Buffer.from(stored.slice(4), 'base64');
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        fallbackKey(),
        buf.subarray(0, 12)
      );
      decipher.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([
        decipher.update(buf.subarray(28)),
        decipher.final()
      ]).toString('utf8');
    }
  } catch (_e) {
    /* corrupted / different machine */
  }
  return null;
}
function validProvider(p) {
  return Object.prototype.hasOwnProperty.call(Ai.AI_PROVIDERS, p) ? p : null;
}

ParadoxApi.ipcHandle('paradox:ai-status', () => {
  const data = readAiKeys();
  const set = {};
  for (const p of Object.keys(Ai.AI_PROVIDERS)) set[p] = !!data.keys[p];
  return {
    keys: set,
    encryption: ParadoxApi.encryptionAvailable() ? 'safeStorage' : 'aes-gcm'
  };
});
ParadoxApi.ipcHandle('paradox:ai-set-key', (_e, provider, key) => {
  const p = validProvider(provider);
  const value = String(key || '').trim();
  if (!p || !value || value.length > 500) return { ok: false };
  const data = readAiKeys();
  data.keys[p] = encryptApiKey(value);
  writeAiKeys(data);
  logLine('ai api key saved provider=' + p);
  return { ok: true };
});
ParadoxApi.ipcHandle('paradox:ai-clear-key', (_e, provider) => {
  const p = validProvider(provider);
  if (!p) return { ok: false };
  const data = readAiKeys();
  delete data.keys[p];
  writeAiKeys(data);
  return { ok: true };
});

/* ---------- ParadoX-to-ParadoX sync ----------
   Self-hosted sync server (see paradox-sync-server): the server
   only stores ciphertext. The payload is encrypted here with
   the user's passphrase (src/sync.js) before it leaves the app;
   the passphrase is never sent anywhere. Token and passphrase
   are stored encrypted (same scheme as AI keys) in
   paradox-sync.json — never plaintext in the state file.
   Password vault, cookies and secret/temp data are not part of
   the payload (logic.extractSyncData). */
function syncConfigFile() {
  return path.join(ParadoxApi.appPath('userData'), 'paradox-sync.json');
}
function readSyncConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(syncConfigFile(), 'utf8'));
    if (data && typeof data === 'object') return data;
  } catch (_e) {
    /* not configured yet */
  }
  return {};
}
function writeSyncConfig(data) {
  fs.mkdirSync(path.dirname(syncConfigFile()), { recursive: true });
  fs.writeFileSync(syncConfigFile(), JSON.stringify(data), { mode: 0o600 });
}
function syncStatusOf(cfg) {
  return {
    enabled: cfg.enabled === true,
    serverUrl: cfg.serverUrl || '',
    hasToken: !!cfg.token,
    hasPassphrase: !!cfg.passphrase,
    lastSyncAt: cfg.lastSyncAt || null,
    lastVersion: cfg.lastVersion || 0,
    lastError: cfg.lastError || null
  };
}
ParadoxApi.ipcHandle('paradox:sync-status', () => syncStatusOf(readSyncConfig()));
ParadoxApi.ipcHandle('paradox:sync-configure', (_e, req) => {
  const cfg = readSyncConfig();
  const r = req || {};
  if (typeof r.serverUrl === 'string') {
    const url = Sync.normalizeServerUrl(r.serverUrl);
    if (r.serverUrl.trim() && !url) {
      return { ok: false, error: tr('ui.invalidServerURL') };
    }
    cfg.serverUrl = url || '';
  }
  if (typeof r.token === 'string' && r.token.trim()) {
    cfg.token = encryptApiKey(r.token.trim());
  }
  if (typeof r.passphrase === 'string' && r.passphrase) {
    cfg.passphrase = encryptApiKey(r.passphrase);
  }
  if (typeof r.enabled === 'boolean') cfg.enabled = r.enabled;
  if (cfg.enabled && (!cfg.serverUrl || !cfg.token || !cfg.passphrase)) {
    return {
      ok: false,
      error: tr('ui.aServerURLTokenAndPassphraseAreRequired')
    };
  }
  writeSyncConfig(cfg);
  logLine('sync configured enabled=' + (cfg.enabled === true));
  return { ok: true, status: syncStatusOf(cfg) };
});
let syncInFlight = null;
ParadoxApi.ipcHandle('paradox:sync-now', async (_e, localData) => {
  const cfg = readSyncConfig();
  if (!cfg.enabled) return { ok: false, error: tr('ui.syncIsDisabled') };
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    try {
      const token = decryptApiKey(cfg.token);
      const passphrase = decryptApiKey(cfg.passphrase);
      if (!token || !passphrase) {
        throw new Error(tr('ui.couldnTDecryptTheTokenPassphrase'));
      }
      const result = await Sync.syncRound({
        serverUrl: cfg.serverUrl,
        token,
        passphrase,
        localData
      });
      const fresh = readSyncConfig();
      fresh.lastSyncAt = new Date().toISOString();
      fresh.lastVersion = result.version;
      fresh.lastError = null;
      writeSyncConfig(fresh);
      logLine('sync ok version=' + result.version);
      return {
        ok: true,
        merged: result.merged,
        status: syncStatusOf(fresh)
      };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      const fresh = readSyncConfig();
      fresh.lastError = message;
      writeSyncConfig(fresh);
      logLine('sync failed error=' + message);
      return { ok: false, error: message, status: syncStatusOf(fresh) };
    } finally {
      syncInFlight = null;
    }
  })();
  return syncInFlight;
});

/* ---------- update distribution ----------
   Separate from sync: an update-server URL alone (no token or
   passphrase) enables update checks. The server is the same
   self-hosted one behind the reverse proxy; the manifest and
   files are public and cacheable there. Downloads are verified
   against the manifest SHA-256 before being kept; applying is
   guided (Windows: unzip over the old folder; Flatpak:
   flatpak install the bundle) rather than silent self-replace. */
function updateConfigFile() {
  return path.join(ParadoxApi.appPath('userData'), 'paradox-update.json');
}
function readUpdateConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(updateConfigFile(), 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch (_e) {
    return {};
  }
}
function writeUpdateConfig(cfg) {
  fs.mkdirSync(path.dirname(updateConfigFile()), { recursive: true });
  fs.writeFileSync(updateConfigFile(), JSON.stringify(cfg), { mode: 0o600 });
}
function updatePlatformKey() {
  return Update.platformKey(
    process.platform,
    !!process.env.FLATPAK_ID || fs.existsSync('/.flatpak-info')
  );
}
function updateInstallInfo() {
  const flatpak =
    !!process.env.FLATPAK_ID || fs.existsSync('/.flatpak-info');
  const exe = ParadoxApi.appPath('exe');
  const packaged = ParadoxApi.isPackaged();
  const installDir = packaged ? path.dirname(exe) : ParadoxApi.getAppPath();
  let writable = false;
  try {
    fs.accessSync(installDir, fs.constants.W_OK);
    writable = true;
  } catch (_e) {
    writable = false;
  }
  return {
    flatpak,
    packaged,
    installDir,
    /* Flatpak's install is read-only; it keeps the guided
       manual flow. Directory installs (and source runs) can
       apply with rollback. */
    applySupported: !flatpak && writable,
    launch: packaged
      ? { exe, args: [] }
      : { exe, args: [ParadoxApi.getAppPath()] }
  };
}
function spawnUpdateHelper(stateFile, mode) {
  const helper = path.join(__dirname, 'update-helper.js');
  const child = spawn(
    process.execPath,
    [helper, stateFile, '--wait-pid', String(process.pid), '--mode', mode],
    {
      detached: true,
      stdio: 'ignore',
      env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' })
    }
  );
  child.unref();
}
function updateStatusInternal() {
  const cfg = readUpdateConfig();
  const state = Update.readUpdateState(ParadoxApi.appPath('userData'));
  const info = updateInstallInfo();
  return {
    serverUrl: cfg.serverUrl || '',
    version: Version.DISPLAY_VERSION,
    fullVersion: Version.FULL_VERSION,
    channel: Version.CHANNEL,
    platform: updatePlatformKey(),
    lastCheckAt: cfg.lastCheckAt || null,
    lastError: cfg.lastError || null,
    applySupported: info.applySupported,
    updateState: state ? state.status : null,
    backupVersion:
      state && (state.status === 'confirmed' || state.status === 'prepared')
        ? state.fromVersion
        : null
  };
}
ParadoxApi.ipcHandle('paradox:update-configure', (_e, req) => {
  const url = String((req && req.serverUrl) || '').trim();
  if (url && !Sync.normalizeServerUrl(url)) {
    return { ok: false, error: tr('ui.invalidUpdateServerURL') };
  }
  const cfg = readUpdateConfig();
  cfg.serverUrl = url ? Sync.normalizeServerUrl(url) : '';
  writeUpdateConfig(cfg);
  return { ok: true };
});
async function updateCheckInternal() {
  const cfg = readUpdateConfig();
  if (!cfg.serverUrl) return { ok: false, error: tr('ui.updateServerNotSet') };
  try {
    const manifest = await Update.fetchManifest(cfg.serverUrl);
    cfg.lastCheckAt = new Date().toISOString();
    cfg.lastError = null;
    writeUpdateConfig(cfg);
    if (!manifest) return { ok: true, update: null };
    const newer =
      Update.compareVersions(manifest.version, Version.FULL_VERSION) > 0;
    return {
      ok: true,
      update: newer
        ? {
            version: manifest.version,
            notes: manifest.notes || '',
            file: manifest.files[updatePlatformKey()] || null
          }
        : null,
      latest: manifest.version
    };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    cfg.lastError = message;
    writeUpdateConfig(cfg);
    return { ok: false, error: message };
  }
}
async function updateDownloadInternal() {
  const cfg = readUpdateConfig();
  if (!cfg.serverUrl) return { ok: false, error: tr('ui.updateServerNotSet') };
  try {
    const manifest = await Update.fetchManifest(cfg.serverUrl);
    if (
      !manifest ||
      Update.compareVersions(manifest.version, Version.FULL_VERSION) <= 0
    ) {
      return { ok: false, error: tr('ui.noNewerVersionAvailable') };
    }
    let destDir = ParadoxApi.appPath('userData');
    try {
      destDir = ParadoxApi.appPath('downloads');
    } catch (_e) {}
    const result = await Update.downloadUpdate(
      cfg.serverUrl,
      manifest,
      updatePlatformKey(),
      destDir
    );
    logLine(
      'update downloaded version=' + manifest.version + ' file=' + result.path
    );
    ParadoxApi.showItemInFolder(result.path);
    return {
      ok: true,
      version: manifest.version,
      path: result.path,
      guide:
        updatePlatformKey() === 'win'
          ? tr('ui.quitParadoXExtractTheZipAndReplaceThe')
          : updatePlatformKey() === 'flatpak'
            ? 'flatpak install --user ' + result.path + tr('ui.replaceTheCurrentFolderWithThis')
            : tr('ui.extractTheDownloadedFileAndReplaceTheCurrent')
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
}

/* Download, stage, back up the current version, then hand
   over to the update helper and quit. The helper applies
   after this process exits, launches the new version, and
   rolls back automatically if it does not confirm boot.
   With no update server configured this is a clean error,
   never a crash. */
async function updateApplyInternal() {
  const cfg = readUpdateConfig();
  if (!cfg.serverUrl) return { ok: false, error: tr('ui.updateServerNotSet') };
  const info = updateInstallInfo();
  if (!info.applySupported)
    return { ok: false, error: tr('ui.updateApplyNotSupported') };
  try {
    const manifest = await Update.fetchManifest(cfg.serverUrl);
    if (
      !manifest ||
      Update.compareVersions(manifest.version, Version.FULL_VERSION) <= 0
    ) {
      return { ok: false, error: tr('ui.noNewerVersionAvailable') };
    }
    const userData = ParadoxApi.appPath('userData');
    const downloadDir = path.join(userData, 'updates', 'downloads');
    const result = await Update.downloadUpdate(
      cfg.serverUrl,
      manifest,
      updatePlatformKey(),
      downloadDir
    );
    const state = Update.prepareUpdate({
      archivePath: result.path,
      userDataDir: userData,
      installDir: info.installDir,
      fromVersion: Version.FULL_VERSION,
      toVersion: manifest.version,
      launch: info.launch
    });
    logLine(
      'update prepared version=' +
        manifest.version +
        ' files=' +
        state.stagedFiles.length +
        ' backup=' +
        state.overwrittenFiles.length
    );
    spawnUpdateHelper(state.stateFile, 'apply');
    setTimeout(() => ParadoxApi.quitApp(), 600);
    return { ok: true, version: manifest.version, restarting: true };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
}
/* Manual rollback to the backed-up previous version, via
   the same helper (it restores files after this process
   exits and relaunches). */
async function updateRollbackInternal() {
  const userData = ParadoxApi.appPath('userData');
  const state = Update.readUpdateState(userData);
  if (!state || !state.backupDir || !fs.existsSync(state.backupDir)) {
    return { ok: false, error: tr('ui.noBackupToRollBackTo') };
  }
  if (state.status === 'rolled-back') {
    return { ok: false, error: tr('ui.noBackupToRollBackTo') };
  }
  logLine('manual rollback to ' + state.fromVersion);
  spawnUpdateHelper(Update.updateStateFile(userData), 'rollback');
  setTimeout(() => ParadoxApi.quitApp(), 600);
  return { ok: true, version: state.fromVersion, restarting: true };
}
ParadoxApi.ipcHandle('paradox:update-status', () => updateStatusInternal());
ParadoxApi.ipcHandle('paradox:update-check', () => updateCheckInternal());
ParadoxApi.ipcHandle('paradox:update-download', () => updateDownloadInternal());
ParadoxApi.ipcHandle('paradox:update-apply', () => updateApplyInternal());
ParadoxApi.ipcHandle('paradox:update-rollback', () => updateRollbackInternal());

/* Extract readable page text for the AI panel. Normal mode only:
   secret/temp page content is never read for AI, even on request. */
ParadoxApi.ipcHandle('paradox:ai-page-text', async (_e, tabId) => {
  const view = views.get(tabId);
  if (!view || viewModes.get(tabId) !== 'normal') return null;
  const wc = view;
  if (!/^https?:/i.test(ParadoxApi.tabUrl(wc))) return null;
  try {
    const text = await ParadoxApi.executeInTab(wc, 
      `(document.body ? document.body.innerText : '').slice(0, 12000)`,
      true
    );
    return { title: ParadoxApi.tabTitle(wc), url: ParadoxApi.tabUrl(wc), text: String(text || '') };
  } catch (_e) {
    return null;
  }
});


/* ---------- on-device page translation ----------
   Firefox-style: Bergamot engine + Mozilla's Firefox Translations
   models, downloaded per language pair on first use and then
   fully offline (src/translate.js, src/translation/NOTICE.md).
   Page text is extracted here, translated in a worker thread,
   and written back into the same text nodes; the originals stay
   in the page so one more press restores them. Nothing about
   the page is sent anywhere — the only network traffic is the
   model download itself. Manual translation is allowed in
   secret/temp mode for that reason; auto-translate (renderer
   side) never runs there. */
const Translate = require('./translate');
let translationEngine = null;
function getTranslationEngine(tabId) {
  if (!translationEngine) {
    translationEngine = new Translate.TranslationEngine({
      userDataDir: ParadoxApi.appPath('userData'),
      onProgress: (p) => send('paradox:translate-progress', p)
    });
  }
  return translationEngine;
}

/* Collect translatable blocks in the page and stash the
   originals on window.__pararelTranslate for restore.
 *
 * A segment is a whole block (paragraph, list item, heading,
 * table cell, ...), not a single text node: node-by-node
 * translation shreds sentences at every link or <code> and the
 * fragments come back as nonsense ("Arch only supports the" ->
 * 「アーチはあくまでサポートです」). Code and — for English
 * pages — proper nouns and identifiers become protected slots
 * kept verbatim, but they travel as their original plain text,
 * not empty placeholders (an empty <4> made the model drop the
 * subject); insertProtectedMarkers re-anchors them afterwards.
 * Inline elements (links, emphasis)
 * are NOT marked in the segment: numeric tags around link text
 * wreck the translation ("They <3>are not supported</3> by <4>."
 * loses its subject), so their text travels as plain text and
 * is translated separately, then wrapped back in afterwards
 * (wrapInlineTranslations in src/translate.js). Each block's
 * document position is recorded so
 * translation can start with what is on screen and work
 * outwards instead of translating the whole page first.
 *
 * The three functions below run in the page, not here: they are
 * serialized with Function#toString and must not reference
 * anything from this scope. */
function translateExtractInPage(protectProper) {
  const MAX_BLOCKS = 800;
  const MAX_CHARS = 60000;
  const hardSkipTags = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'PRE', 'TEXTAREA', 'INPUT',
    'SELECT', 'OPTION', 'SVG', 'MATH', 'IFRAME', 'CANVAS',
    'VIDEO', 'AUDIO'
  ]);
  const protectedTags = new Set(['CODE', 'KBD', 'SAMP', 'TT', 'VAR', 'SUP']);
  const inlineTags = new Set([
    'A', 'EM', 'STRONG', 'B', 'I', 'U', 'S', 'MARK', 'SMALL',
    'SUB', 'ABBR', 'CITE', 'Q', 'TIME', 'DFN', 'INS', 'DEL'
  ]);
  const blockTags = new Set([
    'P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TD', 'TH',
    'DT', 'DD', 'BLOCKQUOTE', 'FIGCAPTION', 'SUMMARY', 'CAPTION',
    'ADDRESS', 'BUTTON', 'LABEL', 'LEGEND', 'DIV', 'SECTION',
    'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'MAIN', 'NAV',
    'FIGURE', 'DETAILS', 'FIELDSET', 'FORM', 'BODY'
  ]);
  const infoCache = new Map();
  const posCache = new Map();
  const hiddenCache = new Map();

  /* Classify a text node's parent: hard-skipped, or its block
     ancestor plus the inline/protected element it belongs to. */
  function infoOf(el) {
    if (infoCache.has(el)) return infoCache.get(el);
    let hard = false;
    let block = null;
    let inlineEl = null;
    let protectedEl = null;
    let cur = el;
    while (cur) {
      const tag = cur.tagName;
      if (hardSkipTags.has(tag) || cur.isContentEditable) {
        hard = true;
        break;
      }
      /* MediaWiki [edit] links are chrome, not page text. */
      if (cur.classList && cur.classList.contains('mw-editsection')) {
        hard = true;
        break;
      }
      const noTranslate =
        cur.getAttribute && cur.getAttribute('translate') === 'no';
      if (noTranslate && blockTags.has(tag)) {
        hard = true;
        break;
      }
      if (!protectedEl && (protectedTags.has(tag) || noTranslate))
        protectedEl = cur;
      if (
        inlineTags.has(tag) ||
        (tag === 'SPAN' &&
          (cur.hasAttribute('class') || cur.hasAttribute('style')))
      )
        inlineEl = cur; // outermost inline element wins
      if (blockTags.has(tag)) {
        block = cur;
        break;
      }
      cur = cur.parentElement;
    }
    if (!block) block = document.body || document.documentElement;
    /* A link inside a footnote marker, or emphasis inside code,
       is part of the protected element, not its own slot. */
    if (protectedEl && inlineEl && protectedEl.contains(inlineEl))
      inlineEl = null;
    const info = { hard, block, inlineEl, protectedEl };
    infoCache.set(el, info);
    return info;
  }

  function isHidden(el, block) {
    let cur = el;
    while (cur) {
      if (!hiddenCache.has(cur)) {
        const style = getComputedStyle(cur);
        hiddenCache.set(
          cur,
          style.display === 'none' || style.visibility === 'hidden'
        );
      }
      if (hiddenCache.get(cur)) return true;
      if (cur === block) break;
      cur = cur.parentElement;
    }
    return false;
  }

  /* Block position for viewport-first ordering; null when the
     block is not rendered (closed menus, display:none). */
  function positionOf(block) {
    if (posCache.has(block)) return posCache.get(block);
    const rect = block.getBoundingClientRect();
    let pos = null;
    if (rect.width !== 0 || rect.height !== 0) {
      let fixed = false;
      let cur = block;
      while (cur) {
        if (getComputedStyle(cur).position === 'fixed') {
          fixed = true;
          break;
        }
        cur = cur.parentElement;
      }
      pos = [
        rect.top + window.scrollY,
        rect.bottom + window.scrollY,
        fixed ? 1 : 0
      ];
    }
    posCache.set(block, pos);
    return pos;
  }

  /* Split English proper nouns and identifiers out of a text
     piece so they survive verbatim. The model invents spellings
     for names it does not know ("Arch" -> "Arcch"/「アーチ」,
     "amd64" -> "AMD64"), so this covers multi-word capitalized
     sequences ("Arch Linux"), single capitalized words that are
     proper nouns (mid-sentence, or anywhere when the page uses
     them mid-sentence — collected into a dictionary first, so
     sentence-initial "Arch only supports..." is protected too),
     acronyms, alphanumeric identifiers (amd64, i686), camelCase
     and snake_case. Title-case text where most words are
     capitalized (headings) is left alone. */
  const properRe =
    /[A-Z][a-z]+(?:[A-Z][a-z]*)*(?: [A-Z][a-z]+(?:[A-Z][a-z]*)*)+|[A-Za-z]*[a-z][A-Z][A-Za-z]*|[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+|\b[A-Za-z]+[0-9]+[A-Za-z0-9_]*\b|\b[0-9]+[A-Za-z]+[A-Za-z0-9_]*\b|\b[A-Z]{2,}\b|[A-Z][a-z]+/g;
  const calendarWords = new Set([
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November',
    'December', 'Monday', 'Tuesday', 'Wednesday', 'Thursday',
    'Friday', 'Saturday', 'Sunday'
  ]);
  const properStopwords = new Set([
    'The', 'This', 'That', 'There', 'They', 'It', 'If', 'In', 'On',
    'For', 'With', 'As', 'By', 'To', 'From', 'But', 'And', 'Or',
    'You', 'We', 'He', 'She', 'See', 'An', 'A'
  ]);
  let properDictionary = new Set();

  /* Page-level proper-noun dictionary: capitalized words used
     mid-sentence anywhere on the page ("wish for Arch to...",
     "does Arch support?") are proper nouns even when they also
     start sentences. */
  function collectProperDictionary() {
    const dict = new Set();
    const scan = document.createTreeWalker(
      document.body || document.documentElement,
      NodeFilter.SHOW_TEXT
    );
    let textNode;
    while ((textNode = scan.nextNode()) && dict.size < 500) {
      const el = textNode.parentElement;
      if (!el || infoOf(el).hard) continue;
      const text = textNode.nodeValue || '';
      const re = /(?:^|[a-z,;:)\]"']\s+)([A-Z][a-z]+)/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const word = m[1];
        /* Node-initial words count only when the node itself is
           mid-sentence, which we cannot know here; the regex
           prefix already requires a lowercase/comma context
           inside the node for those, except at node start where
           the previous node may end a sentence. Require an
           in-node context: skip matches at offset 0. */
        if (m.index === 0 && text.startsWith(word)) continue;
        if (!calendarWords.has(word) && !properStopwords.has(word))
          dict.add(word);
      }
      const multi =
        /[A-Z][a-z]+(?: [A-Z][a-z]+)+/g;
      while ((m = multi.exec(text)) !== null) {
        for (const word of m[0].split(' ')) {
          if (!calendarWords.has(word) && !properStopwords.has(word))
            dict.add(word);
        }
      }
    }
    return dict;
  }

  function splitProper(text, segmentLength, blockText) {
    if (!protectProper) return [{ text, proper: false, segmentText: text }];
    const words = text.match(/[A-Za-z]+/g) || [];
    if (words.length > 3) {
      const capitalized = words.filter((w) => /^[A-Z]/.test(w)).length;
      if (capitalized / words.length > 0.6)
        return [{ text, proper: false, segmentText: text }];
    }
    const pieces = [];
    let last = 0;
    let match;
    properRe.lastIndex = 0;
    while ((match = properRe.exec(text)) !== null) {
      const value = match[0];
      if (value.length > segmentLength * 0.5) continue;
      if (value.split(' ').every((w) => calendarWords.has(w))) continue;
      if (/^[A-Z][a-z]+$/.test(value)) {
        /* Single capitalized word: a proper noun when the page
           dictionary knows it, or when it sits mid-sentence.
           Sentence-initial common words stay translatable. */
        if (properStopwords.has(value)) continue;
        const before = text.slice(0, match.index);
        const midSentence = /[a-z,;:)\]"']\s*$/.test(before);
        if (!midSentence && !properDictionary.has(value)) continue;
      }
      if (match.index > last) {
        const plain = text.slice(last, match.index);
        pieces.push({ text: plain, proper: false, segmentText: plain });
      }
      /* A proper noun as the subject of an infinitive ("wish for
         Arch to support...") breaks as a placeholder — the model
         drops it and the meaning flips. Substitute a well-known
         name the model keeps verbatim, and swap it back after
         translation (substitutions are returned per segment). */
      const beforeText = text.slice(0, match.index);
      const afterText = text.slice(match.index + value.length);
      if (
        /^[A-Z][a-z]+(?: [A-Z][a-z]+)*$/.test(value) &&
        /\b(for|want|wants|wished|wish|wishes|need|needs|like|likes)\s+$/i
          .test(beforeText) &&
        /^\s+to\b/.test(afterText)
      ) {
        const placeholder =
          ['Firefox', 'Chromium', 'Debian'].find(
            (name) =>
              name !== value && !(blockText || '').includes(name)
          ) || 'Firefox';
        pieces.push({
          text: value,
          proper: false,
          segmentText: placeholder,
          substitute: { from: placeholder, to: value }
        });
      } else {
        pieces.push({ text: value, proper: true, segmentText: value });
      }
      last = match.index + value.length;
    }
    if (!pieces.length) return [{ text, proper: false, segmentText: text }];
    if (last < text.length) {
      const plain = text.slice(last);
      pieces.push({ text: plain, proper: false, segmentText: plain });
    }
    return pieces;
  }

  const segments = [];
  const positions = [];
  const inlineTexts = [];
  const substitutions = [];
  const blocks = [];
  const nodeOriginals = new Map();
  let totalChars = 0;
  let group = null; // {block, items, chars}
  let done = false;

  function flushGroup() {
    if (!group) return;
    const items = group.items;
    const block = group.block;
    group = null;
    while (
      items.length &&
      items[0].kind === 'plain' &&
      !/\S/.test(items[0].text)
    )
      items.shift();
    while (
      items.length &&
      items[items.length - 1].kind === 'plain' &&
      !/\S/.test(items[items.length - 1].text)
    )
      items.pop();
    if (!items.length) return;
    const spoken = items
      .filter((item) => item.kind !== 'protected')
      .map((item) => item.text)
      .join('');
    if (!/[\p{L}]/u.test(spoken)) return;
    const pos = positionOf(block);
    if (!pos) return;

    const idByEl = new Map();
    let nextId = 0;
    const idOf = (el) => {
      if (!idByEl.has(el)) idByEl.set(el, nextId++);
      return idByEl.get(el);
    };
    const slots = [];
    const blockSubstitutions = [];
    for (const item of items) {
      if (item.kind === 'protected') {
        slots.push({
          node: item.node,
          kind: 'protected',
          id: idOf(item.el),
          insideEl: item.insideEl,
          original: item.text
        });
        continue;
      }
      const pieces = splitProper(item.text, spoken.length, spoken);
      /* Carved-out proper nouns get their own text node so the
         pieces can be reordered with the translation. */
      let pieceNodes = [item.node];
      if (pieces.length > 1 && item.node.parentNode) {
        pieceNodes = pieces.map((piece) =>
          document.createTextNode(piece.text));
        for (const pieceNode of pieceNodes)
          item.node.parentNode.insertBefore(pieceNode, item.node);
        item.node.remove();
      }
      pieces.forEach((piece, pieceIndex) => {
        if (piece.substitute &&
            !blockSubstitutions.some(
              (sub) => sub.from === piece.substitute.from &&
                sub.to === piece.substitute.to
            ))
          blockSubstitutions.push(piece.substitute);
        if (piece.proper) {
          slots.push({
            node: pieceNodes[pieceIndex],
            kind: 'protected',
            id: nextId++,
            insideEl: item.kind === 'inline' ? item.el : null,
            original: piece.text,
            segmentText: piece.segmentText
          });
        } else {
          slots.push({
            node: pieceNodes[pieceIndex],
            kind: item.kind,
            id: item.kind === 'inline' ? idOf(item.el) : null,
            insideEl: null,
            original: piece.text,
            segmentText: piece.segmentText
          });
        }
      });
    }

    for (const slot of slots) {
      slot.insideId =
        slot.insideEl && idByEl.has(slot.insideEl)
          ? idByEl.get(slot.insideEl)
          : null;
    }
    /* Inline text travels unmarked (see the header comment), and
       protected slots travel as their original plain text: an
       empty numeric placeholder gives the model nothing to
       attach grammar to ("They are not supported by <4>." lost
       its subject). The marker is re-inserted after translation
       by insertProtectedMarkers in src/translate.js. The inline
       elements' own texts are collected for separate translation
       and wrap-back. */
    const protectedTextById = new Map();
    for (const slot of slots) {
      if (slot.kind === 'protected')
        protectedTextById.set(
          slot.id, (protectedTextById.get(slot.id) || '') + slot.original);
    }
    let segment = '';
    const emittedProtected = new Set();
    for (const slot of slots) {
      if (slot.kind === 'protected') {
        if (!emittedProtected.has(slot.id)) {
          emittedProtected.add(slot.id);
          segment += protectedTextById.get(slot.id);
        }
      } else {
        segment += slot.segmentText;
      }
    }
    const inlineById = new Map();
    for (const slot of slots) {
      const key =
        slot.kind === 'inline'
          ? slot.id
          : slot.insideEl && idByEl.has(slot.insideEl)
            ? idByEl.get(slot.insideEl)
            : null;
      if (key == null) continue;
      if (!inlineById.has(key))
        inlineById.set(key, { id: key, text: '', segmentText: '' });
      const entry = inlineById.get(key);
      entry.text += slot.original;
      entry.segmentText +=
        slot.kind === 'protected' ? slot.original : slot.segmentText;
    }
    const blockInlineTexts = [...inlineById.values()]
      .map((entry) => ({
        id: entry.id,
        text: entry.text.trim(),
        segmentText: entry.segmentText.trim()
      }))
      .filter(
        (entry) =>
          entry.text.length >= 2 &&
          /* An inline element covering (nearly) the whole block
             needs no wrap-back: its own text nodes receive the
             chunks, and wrapping the whole translation would
             scramble the order around protected placeholders. */
          entry.text.length < spoken.trim().length * 0.8
      );
    if (totalChars + segment.length > MAX_CHARS) {
      done = true;
      return;
    }
    totalChars += segment.length;
    for (const slot of slots) {
      if (!nodeOriginals.has(slot.node))
        nodeOriginals.set(slot.node, slot.node.nodeValue);
    }
    /* The movable unit of a slot is the block's child that
       contains it (a link, a code element, a bare text node):
       applying a translation moves these units into translated
       word order. */
    const units = [];
    for (const slot of slots) {
      let unit = slot.node;
      while (unit.parentNode && unit.parentNode !== block)
        unit = unit.parentNode;
      slot.unit = unit;
      if (!units.includes(unit)) units.push(unit);
    }
    segments.push(segment);
    positions.push(pos);
    inlineTexts.push(blockInlineTexts);
    substitutions.push(blockSubstitutions);
    blocks.push({ element: block, slots, units, anchor: null });
    if (blocks.length >= MAX_BLOCKS) done = true;
  }

  if (protectProper) properDictionary = collectProperDictionary();
  const walker = document.createTreeWalker(
    document.body || document.documentElement,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE)
          return node.tagName === 'BR'
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP;
        const el = node.parentElement;
        if (!el || infoOf(el).hard) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    }
  );
  let node;
  while (!done && (node = walker.nextNode())) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      flushGroup(); // <br> ends the current block segment
      continue;
    }
    const info = infoOf(node.parentElement);
    if (isHidden(node.parentElement, info.block)) continue;
    if (group && group.block !== info.block) flushGroup();
    if (done) break;
    if (!group) group = { block: info.block, items: [], chars: 0 };
    const kind = info.protectedEl
      ? 'protected'
      : info.inlineEl
        ? 'inline'
        : 'plain';
    group.items.push({
      node,
      text: node.nodeValue,
      kind,
      el: info.protectedEl || info.inlineEl,
      insideEl: info.protectedEl ? info.inlineEl : null
    });
    group.chars += node.nodeValue.length;
    /* Very long blocks are split at a sentence end so one huge
       paragraph cannot stall the viewport-first display. */
    if (
      group.chars > 3000 ||
      (group.chars > 1500 && /[.!?。]\s*$/.test(node.nodeValue))
    )
      flushGroup();
  }
  flushGroup();

  const title = document.title || '';
  window.__pararelTranslate = {
    url: location.href,
    title,
    blocks,
    nodes: [...nodeOriginals.keys()],
    originals: [...nodeOriginals.values()],
    translated: false
  };
  return {
    url: location.href,
    lang: document.documentElement.getAttribute('lang') || '',
    title,
    segments,
    positions,
    inlineTexts,
    substitutions,
    viewTop: window.scrollY,
    viewBottom: window.scrollY + window.innerHeight
  };
}

/* Apply one finished chunk ([blockIndex, text] pairs) so
   translated blocks appear progressively, viewport first. */
function translateApplyInPage(title, pairs, distributeMarkedText) {
  const st = window.__pararelTranslate;
  if (!st || st.url !== location.href) return false;
  for (const [index, text] of pairs) {
    const block = st.blocks[index];
    if (!block) continue;
    const distributed = distributeMarkedText(text, block.slots);
    const byNode = new Map();
    block.slots.forEach((slot, k) => {
      const piece =
        distributed.results[k] == null
          ? slot.original
          : distributed.results[k];
      byNode.set(slot.node, (byNode.get(slot.node) || '') + piece);
    });
    for (const [textNode, value] of byNode) {
      if (textNode.isConnected) textNode.nodeValue = value;
    }
    /* Move the block's inline units into translated word order.
       A comment anchor marks where the block's content was, so
       restore can put the units back exactly. */
    if (block.units.length > 1 && block.element.isConnected) {
      if (!block.anchor) {
        block.anchor = document.createComment('pararel-translate');
        const first = block.units[0];
        if (first.parentNode)
          first.parentNode.insertBefore(block.anchor, first);
      }
      if (block.anchor.parentNode) {
        const ordered = [];
        for (const slotIndex of distributed.order) {
          const unit = block.slots[slotIndex].unit;
          if (unit && !ordered.includes(unit)) ordered.push(unit);
        }
        for (const unit of block.units) {
          if (!ordered.includes(unit)) ordered.push(unit);
        }
        for (const unit of ordered) {
          if (unit.parentNode === block.anchor.parentNode)
            block.anchor.parentNode.insertBefore(unit, block.anchor);
        }
      }
    }
  }
  if (title != null) document.title = title;
  st.translated = true;
  return true;
}

function translateRestoreInPage() {
  const st = window.__pararelTranslate;
  if (!st) return false;
  for (const block of st.blocks) {
    if (block.anchor && block.anchor.parentNode) {
      for (const unit of block.units) {
        if (unit.parentNode === block.anchor.parentNode)
          block.anchor.parentNode.insertBefore(unit, block.anchor);
      }
      block.anchor.remove();
      block.anchor = null;
    }
  }
  for (let i = 0; i < st.nodes.length; i++) {
    if (st.nodes[i].isConnected) st.nodes[i].nodeValue = st.originals[i];
  }
  document.title = st.title;
  st.translated = false;
  return true;
}

const TRANSLATE_EXTRACT_SCRIPT = (protectProper) =>
  '(' + translateExtractInPage.toString() + ')(' +
  (protectProper ? 'true' : 'false') + ')';
const TRANSLATE_APPLY_SCRIPT = (title, pairs) =>
  '(' + translateApplyInPage.toString() + ')(' +
  JSON.stringify(title) + ',' + JSON.stringify(pairs) + ',' +
  Translate.distributeMarkedTextSource() + ')';
const TRANSLATE_RESTORE_SCRIPT =
  '(' + translateRestoreInPage.toString() + ')()';

/* Running translation jobs, one per tab. Restoring (or starting
   a new job) cancels the previous one: its remaining chunks are
   dropped and results already in flight are not applied. */
const translateJobs = new Map(); // tabId -> jobId
let translateJobSeq = 0;

async function translatePageForTab(req) {
  const r = req || {};
  const view = views.get(r.tabId);
  if (!view || ParadoxApi.isTabDestroyed(view))
    return { ok: false, error: 'no-view' };
  const wc = view;
  if (!/^(https?:|data:text\/html)/i.test(ParadoxApi.tabUrl(wc)))
    return { ok: false, error: 'no-page' };
  const target = Translate.normalizeLang(r.target);
  if (!target) return { ok: false, error: 'unsupported-pair' };
  let extracted;
  try {
    extracted = await ParadoxApi.executeInTab(wc, 
      TRANSLATE_EXTRACT_SCRIPT(false), true);
  } catch (_e) {
    return { ok: false, error: 'extract-failed' };
  }
  if (!extracted || !extracted.segments.length)
    return { ok: false, error: 'no-text' };
  const sample = extracted.segments.join(' ').slice(0, 8000);
  const source = Translate.detectLanguage(sample, extracted.lang);
  if (!source) return { ok: false, error: 'unsupported-pair' };
  if (source === target) return { ok: false, error: 'same-language', source };
  if (source === 'en') {
    /* English pages get a second extraction pass that protects
       proper nouns and identifiers verbatim (capitalization is
       only a reliable signal there). Extraction is cheap next
       to translation, and the first pass already stashed the
       originals, so a failure here just keeps that pass. */
    try {
      const again = await ParadoxApi.executeInTab(wc, 
        TRANSLATE_EXTRACT_SCRIPT(true), true);
      if (again && again.segments.length &&
          again.url === extracted.url)
        extracted = again;
    } catch (_e) { /* keep the first extraction */ }
  }
  const engine = getTranslationEngine(r.tabId);
  const jobId = ++translateJobSeq;
  translateJobs.set(r.tabId, jobId);
  const isCurrent = () =>
    translateJobs.get(r.tabId) === jobId && !ParadoxApi.isTabDestroyed(wc);
  const total = extracted.segments.length;
  const remaining = new Set(extracted.segments.map((_, i) => i));
  let done = 0;
  let first = true;
  let pendingPairs = [];
  let pendingTitle = null;
  let flushTimer = null;
  const flush = async () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!pendingPairs.length && pendingTitle == null) return true;
    const pairs = pendingPairs;
    const title = pendingTitle;
    pendingPairs = [];
    pendingTitle = null;
    if (!isCurrent() || ParadoxApi.tabUrl(wc) !== extracted.url) return false;
    try {
      return await ParadoxApi.executeInTab(wc, 
        TRANSLATE_APPLY_SCRIPT(title, pairs), true);
    } catch (err) {
      /* An apply error is not a navigation: log it so a broken
         in-page script is diagnosable instead of surfacing as a
         generic "translation failed" toast. */
      logLine(
        'translation apply failed ' +
          ((err && err.message) || 'error'));
      return false;
    }
  };
  const scheduleFlush = () => {
    if (pendingPairs.length >= 12) { flush(); return; }
    if (!flushTimer)
      flushTimer = setTimeout(() => { flush(); }, 150);
  };
  try {
    /* Viewport first: translate what is on screen, show it, then
       work outwards in the background. Before each chunk the
       remaining segments are re-sorted against the current scroll
       position, so jumping to the bottom of a long page brings
       that part to the front of the queue. */
    while (remaining.size && isCurrent()) {
      let viewTop = extracted.viewTop;
      let viewBottom = extracted.viewBottom;
      if (!first) {
        try {
          const v = await ParadoxApi.executeInTab(wc, 
            '({top: window.scrollY,' +
            ' bottom: window.scrollY + window.innerHeight,' +
            ' url: location.href})', true);
          if (!v || v.url !== extracted.url)
            return { ok: false, error: 'navigated', partial: done };
          viewTop = v.top;
          viewBottom = v.bottom;
        } catch (_e) {
          return { ok: false, error: 'navigated', partial: done };
        }
      }
      const sorted = Translate.prioritizeIndices(
        [...remaining], extracted.positions, viewTop, viewBottom);
      const chunk = Translate.takeChunk(
        sorted, extracted.segments,
        first ? 1200 : 2200, first ? 20 : 40);
      for (const idx of chunk) remaining.delete(idx);
      /* Each block is translated sentence by sentence (fewer
         markers per segment, subjects survive), and its inline
         elements' texts separately so they can be wrapped back
         into the plain block translation afterwards. All of it
         rides in one batch per chunk; blocks apply when their
         parts are all in, still viewport first. */
      const jobs = [];
      if (first && extracted.title)
        jobs.push({ kind: 'title', text: extracted.title });
      first = false;
      const blockParts = new Map(); // idx -> {sentences, inline}
      for (const idx of chunk) {
        const sentences = Translate.splitSentences(extracted.segments[idx]);
        const inline = (extracted.inlineTexts || [])[idx] || [];
        blockParts.set(idx, {
          sentences: new Array(sentences.length),
          inline: inline.map((entry) => ({ ...entry, translated: '' }))
        });
        sentences.forEach((text, part) => {
          const renumbered = Translate.renumberMarkers(text);
          jobs.push({
            kind: 'part', idx, part,
            text: renumbered.text, map: renumbered.map
          });
        });
        inline.forEach((entry, inlineIdx) => {
          /* Footnote markers and the like have no letters to
             translate; wrap-back uses their original text. */
          if (/[\p{L}]/u.test(entry.segmentText)) {
            const renumbered = Translate.renumberMarkers(entry.segmentText);
            jobs.push({
              kind: 'inline', idx, inlineIdx,
              text: renumbered.text, map: renumbered.map
            });
          }
        });
      }
      const results = await engine.translateSegments(
        source, target, jobs.map((job) => job.text));
      if (!isCurrent())
        return { ok: false, error: 'cancelled', partial: done };
      jobs.forEach((job, i) => {
        const text = Translate.fixProperNounMistranslations(
          Translate.restoreMarkers(results[i], job.map), job.text);
        if (job.kind === 'title') {
          pendingTitle = text;
        } else if (job.kind === 'part') {
          blockParts.get(job.idx).sentences[job.part] = text;
        } else {
          blockParts.get(job.idx).inline[job.inlineIdx].translated = text;
        }
      });
      for (const idx of chunk) {
        const parts = blockParts.get(idx);
        let text = parts.sentences.join(' ');
        for (const sub of (extracted.substitutions || [])[idx] || []) {
          text = text.split(sub.from).join(sub.to);
          for (const entry of parts.inline)
            entry.translated =
              entry.translated.split(sub.from).join(sub.to);
        }
        text = Translate.wrapInlineTranslations(text, parts.inline);
        pendingPairs.push([idx, Translate.preserveWhitespace(
          extracted.segments[idx], text)]);
        done++;
        send('paradox:translate-progress', {
          phase: 'progress', tabId: r.tabId, done, total
        });
      }
      scheduleFlush();
      if (!(await flush()))
        return { ok: false, error: 'navigated', partial: done };
    }
    if (!isCurrent())
      return { ok: false, error: 'cancelled', partial: done };
    logLine(
      'translated page ' + source + '->' + target +
        ' segments=' + total);
    return { ok: true, source, target, segments: total };
  } catch (err) {
    logLine(
      'translation failed ' + source + '->' + target + ' ' +
        ((err && (err.code || err.message)) || 'error')
    );
    return {
      ok: false,
      error: err && err.code === 'unsupported-pair'
        ? 'unsupported-pair'
        : 'failed',
      source,
      partial: done
    };
  } finally {
    if (flushTimer) clearTimeout(flushTimer);
    if (translateJobs.get(r.tabId) === jobId)
      translateJobs.delete(r.tabId);
  }
}
ParadoxApi.ipcHandle('paradox:translate-page', (_e, req) =>
  translatePageForTab(req)
);

async function translateRestoreForTab(tabId) {
  /* Cancel any background chunks still running for this tab.
     For a PDF, restoring clears the translated blocks back
     to the original in the same Pararel-PDF-viewer; whether
     the viewer itself then closes (built-in-viewer setting)
     is the renderer's call. */
  translateJobs.delete(tabId);
  const pdfDoc = pdfDocuments.get(tabId);
  if (pdfDoc && pdfOverlay && pdfOverlay.tabId === tabId) {
    pdfOverlay.translated = false;
    sendPdfOverlay({ type: 'clear', jobId: pdfDoc.viewerJobId });
    return { ok: true, pdf: true };
  }
  const view = views.get(tabId);
  if (!view || ParadoxApi.isTabDestroyed(view)) return { ok: false };
  try {
    const ok = await ParadoxApi.executeInTab(view, 
      TRANSLATE_RESTORE_SCRIPT,
      true
    );
    return { ok: !!ok };
  } catch (_e) {
    return { ok: false };
  }
}
ParadoxApi.ipcHandle('paradox:translate-restore', (_e, tabId) =>
  translateRestoreForTab(tabId)
);

/* ---------- Pararel-PDF-viewer / PDF translation ----------
   PDFs open in Pararel-PDF-viewer (src/renderer/pdf-overlay.js)
   for the original and the translation alike, so the translate
   button switches text in the same view instead of swapping
   viewers. The file bytes are fetched again through the tab's
   own session (cookies apply, secret/temp partitions stay
   separate) and cached per tab with the server file name
   (Content-Disposition — what Chromium's viewer shows) and,
   once translated, the translated pages. PDF.js extracts the
   text with positions page by page (src/pdf-extract.js); each
   page is translated on-device and streamed to the viewer,
   first page first. Pressing the button again cancels via
   translate-restore and clears the blocks back to the
   original in the same viewer. Settings can hand PDFs back
   to Chromium's built-in plugin viewer, which stays enabled
   underneath either way. Scanned PDFs have no text layer and
   report 'pdf-no-text' when translation is asked for; they
   still open as the original. */
async function fetchPdfBytes(wc, url) {
  if (/^data:/i.test(url)) {
    const comma = url.indexOf(',');
    if (comma < 0) return null;
    const meta = url.slice(0, comma);
    return {
      buffer: /;base64/i.test(meta)
        ? Buffer.from(url.slice(comma + 1), 'base64')
        : Buffer.from(decodeURIComponent(url.slice(comma + 1)), 'latin1'),
      fileName: ''
    };
  }
  if (/^file:/i.test(url)) {
    const { fileURLToPath } = require('url');
    const filePath = fileURLToPath(url);
    const stat = fs.statSync(filePath);
    if (stat.size > PdfExtract.MAX_PDF_BYTES) return null;
    return {
      buffer: fs.readFileSync(filePath),
      fileName: path.basename(filePath)
    };
  }
  if (!/^https?:/i.test(url)) return null;
  const res = await ParadoxApi.fetchInSession(ParadoxApi.sessionOfTab(wc), url, {
    signal: AbortSignal.timeout(60000),
    headers: { accept: 'application/pdf' }
  });
  if (!res.ok) return null;
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > PdfExtract.MAX_PDF_BYTES) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > PdfExtract.MAX_PDF_BYTES) return null;
  return {
    buffer: buf,
    fileName: PdfExtract.contentDispositionFilename(
      res.headers.get('content-disposition')
    )
  };
}

/* The tab's PDF document, fetched once and cached. A different
   URL in the same tab replaces it (and drops the old
   translation with it). */
async function getPdfDocument(tabId, req) {
  const view = views.get(tabId);
  if (!view || ParadoxApi.isTabDestroyed(view)) return null;
  const wc = view;
  const url = pdfDocumentUrl(ParadoxApi.tabUrl(wc));
  const cached = pdfDocuments.get(tabId);
  if (cached && cached.url === url) {
    if (req && req.labels) cached.labels = req.labels;
    if (req && req.fileName && !cached.serverFileName)
      cached.fileName = String(req.fileName).slice(0, 200);
    return cached;
  }
  let fetched = null;
  try {
    fetched = await fetchPdfBytes(wc, ParadoxApi.tabUrl(wc));
  } catch (_e) {
    fetched = null;
  }
  if (!fetched || !PdfExtract.isPdfBytes(fetched.buffer)) return null;
  const doc = {
    url,
    buffer: fetched.buffer,
    serverFileName: fetched.fileName || '',
    fileName:
      fetched.fileName ||
      String((req && req.fileName) || 'PDF').slice(0, 200),
    labels: (req && req.labels) || {},
    translatedPages: null,
    translatedTarget: '',
    totalPages: 0,
    truncated: false,
    viewerJobId: 0
  };
  pdfDocuments.set(tabId, doc);
  return doc;
}

/* Open the tab's PDF in Pararel-PDF-viewer as the original
   (or replaying its translation). The renderer calls this
   whenever the active tab is on a PDF and settings keep
   Pararel-PDF-viewer; it is a no-op re-open when the same
   document is already up in the same form. */
ParadoxApi.ipcHandle('paradox:pdf-viewer-open', async (_e, req) => {
  const r = req || {};
  const doc = await getPdfDocument(r.tabId, r);
  if (!doc) return { ok: false, error: 'not-pdf' };
  const translated = !!(
    r.translated && doc.translatedPages && doc.translatedPages.size
  );
  if (
    pdfOverlay &&
    pdfOverlay.tabId === r.tabId &&
    pdfOverlay.url === doc.url &&
    !!pdfOverlay.translated === translated &&
    !r.force
  ) {
    pdfOverlay.visible = true;
    showPdfOverlay();
    return { ok: true, fileName: doc.fileName, already: true };
  }
  openPdfDocumentView(r.tabId, doc, { translated });
  if (pdfOverlay) pdfOverlay.translated = translated;
  return { ok: true, fileName: doc.fileName };
});

/* Back to the original text in the same viewer: cancel any
   running translation and clear the translated blocks. The
   cached translation stays, so toggling back is instant. */
ParadoxApi.ipcHandle('paradox:pdf-viewer-original', (_e, tabId) => {
  translateJobs.delete(tabId);
  const doc = pdfDocuments.get(tabId);
  if (pdfOverlay && pdfOverlay.tabId === tabId) {
    pdfOverlay.translated = false;
    sendPdfOverlay({
      type: 'clear',
      jobId: doc ? doc.viewerJobId : pdfOverlay.jobId
    });
  }
  return { ok: true };
});

ParadoxApi.ipcHandle('paradox:translate-pdf', async (_e, req) => {
  const r = req || {};
  const view = views.get(r.tabId);
  if (!view || ParadoxApi.isTabDestroyed(view))
    return { ok: false, error: 'no-view' };
  const wc = view;
  const url = ParadoxApi.tabUrl(wc);
  const target = Translate.normalizeLang(r.target);
  if (!target) return { ok: false, error: 'unsupported-pair' };
  const doc = await getPdfDocument(r.tabId, r);
  if (!doc) return { ok: false, error: 'not-pdf' };
  const buffer = doc.buffer;
  /* Already translated into this language: replay the cached
     pages in the same viewer instead of translating again. */
  if (
    doc.translatedPages &&
    doc.translatedPages.size &&
    doc.translatedTarget === target
  ) {
    openPdfDocumentView(r.tabId, doc, { translated: true });
    if (pdfOverlay) pdfOverlay.translated = true;
    return {
      ok: true,
      target,
      totalPages: doc.totalPages,
      pages: doc.translatedPages.size,
      truncated: doc.truncated,
      cached: true
    };
  }
  const engine = getTranslationEngine(r.tabId);
  const jobId = ++translateJobSeq;
  translateJobs.set(r.tabId, jobId);
  const isCurrent = () =>
    translateJobs.get(r.tabId) === jobId && !ParadoxApi.isTabDestroyed(wc);
  doc.translatedPages = new Map();
  doc.translatedTarget = target;
  /* The viewer is usually already up showing the original;
     keep that same view (same zoom, page and sidebar) and
     stream translated blocks into it. Only open it fresh
     when this document is not the one on screen — the
     built-in-viewer setting, where translation still uses
     Pararel-PDF-viewer and restoring returns underneath. */
  const alreadyUp =
    pdfOverlay && pdfOverlay.tabId === r.tabId && pdfOverlay.url === doc.url;
  if (!alreadyUp) openPdfDocumentView(r.tabId, doc, { translated: false });
  if (pdfOverlay) pdfOverlay.translated = true;
  const viewerJobId = doc.viewerJobId;
  sendPdfOverlay({ type: 'translating', jobId: viewerJobId });

  /* Pages are held back only until the language is known (a
     couple of pages of sample); after that each page is
     translated and sent as soon as it is extracted, so a long
     PDF shows page 1 first instead of waiting for the end. A
     document with no text at all never emits a page and ends
     as 'pdf-no-text' (scanned PDF). */
  let source = '';
  let sample = '';
  let buffered = [];
  let segments = 0;
  let emitted = 0;

  const translatePage = async (page, totalPages, paragraphs, pageSize) => {
    const jobs = [];
    const parts = paragraphs.map((para) => {
      const sentences = Translate.splitSentences(para.text);
      const out = new Array(sentences.length);
      sentences.forEach((text, i) => jobs.push({ out, i, text }));
      return out;
    });
    const results = await engine.translateSegments(
      source,
      target,
      jobs.map((job) => job.text)
    );
    jobs.forEach((job, i) => {
      job.out[job.i] = Translate.fixProperNounMistranslations(
        results[i],
        job.text
      );
    });
    segments += paragraphs.length;
    emitted++;
    if (isCurrent()) {
      const pageMsg = {
        type: 'page',
        jobId: viewerJobId,
        page,
        totalPages,
        pageWidth: pageSize ? pageSize.width : 612,
        pageHeight: pageSize ? pageSize.height : 792,
        blocks: paragraphs.map((para, i) => ({
          text: parts[i].join(' '),
          heading: !!para.heading,
          x: para.x,
          y: para.y,
          width: para.width,
          height: para.height,
          fontSize: para.fontSize,
          align: para.align
        }))
      };
      doc.translatedPages.set(page, pageMsg);
      doc.totalPages = totalPages;
      sendPdfOverlay(pageMsg);
    }
    send('paradox:translate-progress', {
      phase: 'pdf-page',
      tabId: r.tabId,
      page,
      totalPages
    });
  };

  try {
    const info = await PdfExtract.extractPdfPages(buffer, {
      isCancelled: () => !isCurrent(),
      onPage: async (page, totalPages, paragraphs, pageSize) => {
        if (!isCurrent()) return;
        if (!source) {
          buffered.push({ page, totalPages, paragraphs, pageSize });
          sample +=
            ' ' + paragraphs.map((p) => p.text).join(' ');
          /* No text yet (image cover, scanned opening pages):
             keep reading instead of deciding on an empty sample;
             a wholly scanned document ends as 'pdf-no-text'. */
          const enough =
            sample.trim().length >= 2000 ||
            (sample.trim().length > 0 &&
              (page >= 3 || page >= totalPages));
          if (!enough) return;
          source = Translate.detectLanguage(sample.slice(0, 8000), '');
          if (!source) {
            const err = new Error('unsupported pdf language');
            err.code = 'unsupported-pair';
            throw err;
          }
          if (source === target) {
            const err = new Error('pdf already in target language');
            err.code = 'same-language';
            throw err;
          }
          const held = buffered;
          buffered = [];
          for (const heldPage of held) {
            if (!isCurrent()) return;
            await translatePage(
              heldPage.page,
              heldPage.totalPages,
              heldPage.paragraphs,
              heldPage.pageSize
            );
          }
          return;
        }
        await translatePage(page, totalPages, paragraphs, pageSize);
      }
    });
    if (!isCurrent())
      return { ok: false, error: 'cancelled', partial: emitted };
    if (!source || !emitted) {
      /* Scanned PDF: it stays open as the original; only the
         translation is refused. */
      doc.translatedPages = null;
      if (pdfOverlay && pdfOverlay.tabId === r.tabId)
        pdfOverlay.translated = false;
      sendPdfOverlay({ type: 'clear', jobId: viewerJobId });
      return { ok: false, error: 'pdf-no-text' };
    }
    doc.totalPages = info.totalPages;
    doc.truncated = info.truncated;
    sendPdfOverlay({
      type: 'done',
      jobId: viewerJobId,
      totalPages: info.totalPages,
      pages: emitted,
      truncated: info.truncated
    });
    logLine(
      'translated pdf ' + source + '->' + target +
        ' pages=' + emitted + '/' + info.totalPages +
        ' segments=' + segments
    );
    return {
      ok: true,
      source,
      target,
      totalPages: info.totalPages,
      pages: emitted,
      segments,
      truncated: info.truncated
    };
  } catch (err) {
    /* Failure leaves the original up in the same viewer. */
    if (!emitted) doc.translatedPages = null;
    if (pdfOverlay && pdfOverlay.tabId === r.tabId)
      pdfOverlay.translated = emitted > 0;
    sendPdfOverlay({
      type: emitted > 0 ? 'done' : 'clear',
      jobId: viewerJobId,
      totalPages: doc.totalPages || 0
    });
    logLine(
      'pdf translation failed ' +
        ((err && (err.code || err.message)) || 'error')
    );
    return {
      ok: false,
      error:
        err && err.code === 'unsupported-pair'
          ? 'unsupported-pair'
          : err && err.code === 'same-language'
            ? 'same-language'
            : 'failed',
      source: source || undefined,
      partial: emitted
    };
  } finally {
    if (translateJobs.get(r.tabId) === jobId)
      translateJobs.delete(r.tabId);
  }
});


/* ---------- extractive summary ----------
   On-device sentence extraction (src/summary.js): no LLM, no
   API key, page text never leaves the device, and nothing is
   written to history or sync. Sentences are quoted verbatim,
   so a click can jump back to the exact source sentence —
   scroll + orange highlight on web pages, page jump +
   highlight in Pararel-PDF-viewer. The optional translation
   under each sentence reuses the Bergamot engine. Manual
   summary is allowed in secret/temp mode for the same reason
   manual translation is. The in-page functions below are
   serialized with Function#toString and must not reference
   anything from this scope. */
function summaryExtractInPage() {
  const skipClosest =
    'nav, header, footer, aside, form, button, script, style, ' +
    'noscript, svg, [role="navigation"], [role="banner"], ' +
    '[role="contentinfo"], [aria-hidden="true"]';
  const root =
    document.querySelector('article') ||
    document.querySelector('main, [role="main"]') ||
    document.body;
  if (!root) return { url: location.href, title: document.title, blocks: [] };
  const els = root.querySelectorAll(
    'h1, h2, h3, h4, h5, h6, p, li, blockquote, td, th, ' +
      'figcaption, dt, dd, summary'
  );
  const picked = [];
  const seenText = new Set();
  let totalChars = 0;
  for (const el of els) {
    if (picked.length >= 600 || totalChars > 120000) break;
    if (el.closest(skipClosest)) continue;
    const heading = /^H[1-6]$/.test(el.tagName);
    const text = (el.innerText || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    if (!heading && text.length < 30) continue;
    if (heading && text.length < 2) continue;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (!rect.width && !rect.height) continue;
    /* Link farms (menus, indexes) are not prose. */
    if (!heading) {
      let linkChars = 0;
      el.querySelectorAll('a').forEach((a) => {
        linkChars += (a.innerText || '').length;
      });
      if (linkChars > text.length * 0.6) continue;
    }
    /* A <p> inside an <li> (or vice versa) would double-count. */
    if (picked.some((p) => p.el.contains(el) || el.contains(p.el))) {
      continue;
    }
    const key = text.slice(0, 200);
    if (seenText.has(key)) continue;
    seenText.add(key);
    picked.push({ el, text, heading });
    totalChars += text.length;
  }
  window.__pararelSummary = {
    url: location.href,
    blocks: picked.map((p) => p.el)
  };
  return {
    url: location.href,
    title: document.title || '',
    lang: document.documentElement.lang || '',
    blocks: picked.map((p, i) => ({
      text: p.text,
      heading: p.heading,
      blockIndex: i
    }))
  };
}

function summaryHighlightInPage(blockIndex, sentence) {
  const store = window.__pararelSummary;
  const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const wanted = norm(sentence);
  if (!wanted) return false;
  let style = document.getElementById('pararel-summary-style');
  if (!style) {
    style = document.createElement('style');
    style.id = 'pararel-summary-style';
    style.textContent =
      '::highlight(pararel-summary) { background: rgba(249,171,0,.45); ' +
      'color: inherit; }';
    (document.head || document.documentElement).appendChild(style);
  }
  const clearOld = () => {
    if (window.CSS && CSS.highlights) {
      CSS.highlights.delete('pararel-summary');
    }
    document
      .querySelectorAll('[data-pararel-summary-outline]')
      .forEach((el) => {
        el.style.outline = el.dataset.pararelSummaryOutline || '';
        el.style.outlineOffset = '';
        el.style.backgroundColor =
          el.dataset.pararelSummaryBg || '';
        delete el.dataset.pararelSummaryOutline;
        delete el.dataset.pararelSummaryBg;
      });
  };
  clearOld();
  const blocks =
    store && store.url === location.href ? store.blocks : [];
  const ordered = [];
  if (blocks[blockIndex]) ordered.push(blocks[blockIndex]);
  for (const b of blocks) if (b !== blocks[blockIndex]) ordered.push(b);
  if (!ordered.length && document.body) ordered.push(document.body);
  for (const block of ordered) {
    /* Map normalised text back to (textNode, offset) so the
       exact sentence can be ranged even across inline tags. */
    const walker = document.createTreeWalker(
      block,
      NodeFilter.SHOW_TEXT
    );
    let normText = '';
    const map = [];
    let node;
    let pendingSpace = null;
    while ((node = walker.nextNode())) {
      const raw = node.nodeValue || '';
      for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (/\s/.test(ch)) {
          if (normText && !pendingSpace) {
            pendingSpace = [node, i];
          }
          continue;
        }
        if (pendingSpace) {
          normText += ' ';
          map.push(pendingSpace);
          pendingSpace = null;
        }
        normText += ch;
        map.push([node, i]);
      }
    }
    const at = normText.indexOf(wanted);
    if (at < 0) continue;
    const start = map[at];
    const end = map[at + wanted.length - 1];
    if (!start || !end) continue;
    const range = document.createRange();
    range.setStart(start[0], start[1]);
    range.setEnd(end[0], end[1] + 1);
    if (window.CSS && CSS.highlights && window.Highlight) {
      CSS.highlights.set('pararel-summary', new Highlight(range));
    }
    const host =
      block === document.body
        ? range.startContainer.parentElement
        : block;
    if (host && host.style) {
      host.dataset.pararelSummaryOutline = host.style.outline || '';
      host.dataset.pararelSummaryBg = host.style.backgroundColor || '';
      host.style.outline = '2px solid rgba(249,171,0,.95)';
      host.style.outlineOffset = '3px';
      host.style.backgroundColor = 'rgba(249,171,0,.16)';
    }
    const rect = range.getBoundingClientRect();
    const top =
      rect.top + window.scrollY - window.innerHeight * 0.35;
    window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    return true;
  }
  return false;
}

function summaryClearInPage() {
  if (window.CSS && CSS.highlights) {
    CSS.highlights.delete('pararel-summary');
  }
  document
    .querySelectorAll('[data-pararel-summary-outline]')
    .forEach((el) => {
      el.style.outline = el.dataset.pararelSummaryOutline || '';
      el.style.outlineOffset = '';
      el.style.backgroundColor = el.dataset.pararelSummaryBg || '';
      delete el.dataset.pararelSummaryOutline;
      delete el.dataset.pararelSummaryBg;
    });
  return true;
}

async function summaryTranslate(tabId, sentences, source, target) {
  if (!target || !source || source === target) {
    return { sentences, translated: false };
  }
  try {
    const out = await getTranslationEngine(tabId).translateSegments(
      source,
      target,
      sentences.map((s) => s.text)
    );
    return {
      sentences: sentences.map((s, i) => ({
        ...s,
        translation: out[i] || ''
      })),
      translated: true
    };
  } catch (_e) {
    return { sentences, translated: false, translationError: true };
  }
}

async function summarizeForTab(req) {
  const r = req || {};
  const view = views.get(r.tabId);
  if (!view || ParadoxApi.isTabDestroyed(view)) {
    return { ok: false, error: 'no-view' };
  }
  const wc = view;
  const url = ParadoxApi.tabUrl(wc);
  const count = Summary.normalizeSummaryCount(r.count);
  const target = Translate.normalizeLang(r.target);
  const wantPdf =
    !!r.isPdf || /\.pdf$/i.test(url.split('#')[0].split('?')[0]);

  const fromPdf = async () => {
    const doc = await getPdfDocument(r.tabId, r);
    if (!doc) return null;
    const blocks = [];
    const info = await PdfExtract.extractPdfPages(doc.buffer, {
      onPage: async (page, _total, paragraphs) => {
        for (const para of paragraphs) {
          blocks.push({
            text: para.text,
            heading: !!para.heading,
            page,
            x: para.x,
            y: para.y,
            width: para.width,
            height: para.height,
            blockIndex: blocks.length
          });
        }
      }
    });
    if (!blocks.some((b) => !b.heading && b.text.trim())) {
      return { ok: false, error: 'pdf-no-text', kind: 'pdf' };
    }
    const result = Summary.summarizeBlocks(blocks, {
      count,
      title: doc.fileName || ''
    });
    const source = Translate.detectLanguage(
      blocks.map((b) => b.text).join(' ').slice(0, 8000),
      ''
    );
    const withTr = r.translate
      ? await summaryTranslate(r.tabId, result.sentences, source, target)
      : { sentences: result.sentences, translated: false };
    return {
      ok: result.sentences.length > 0,
      error: result.sentences.length ? undefined : 'no-text',
      kind: 'pdf',
      url: doc.url,
      title: doc.fileName || '',
      source,
      target,
      sentences: withTr.sentences,
      translated: withTr.translated,
      translationError: !!withTr.translationError,
      totalSentences: result.totalSentences,
      totalPages: info.totalPages,
      truncated: !!info.truncated
    };
  };

  if (wantPdf) {
    const pdf = await fromPdf();
    if (pdf) return pdf;
    return { ok: false, error: 'not-pdf', kind: 'pdf' };
  }
  if (!/^(https?:|data:text\/html|file:)/i.test(url)) {
    return { ok: false, error: 'no-page' };
  }
  let extracted = null;
  try {
    extracted = await ParadoxApi.executeInTab(
      wc,
      '(' + summaryExtractInPage.toString() + ')()',
      true
    );
  } catch (_e) {
    extracted = null;
  }
  const usable =
    extracted &&
    extracted.blocks &&
    extracted.blocks.some((b) => !b.heading);
  if (!usable) {
    /* A PDF served without a .pdf suffix: try the PDF path
       once, like translation does. */
    if (/^https?:/i.test(url)) {
      const pdf = await fromPdf().catch(() => null);
      if (pdf && pdf.ok) return pdf;
    }
    return { ok: false, error: 'no-text', kind: 'web' };
  }
  const result = Summary.summarizeBlocks(extracted.blocks, {
    count,
    title: extracted.title || ''
  });
  if (!result.sentences.length) {
    return { ok: false, error: 'no-text', kind: 'web' };
  }
  const source = Translate.detectLanguage(
    extracted.blocks.map((b) => b.text).join(' ').slice(0, 8000),
    extracted.lang
  );
  const withTr = r.translate
    ? await summaryTranslate(r.tabId, result.sentences, source, target)
    : { sentences: result.sentences, translated: false };
  return {
    ok: true,
    kind: 'web',
    url: extracted.url,
    title: extracted.title || '',
    source,
    target,
    sentences: withTr.sentences,
    translated: withTr.translated,
    translationError: !!withTr.translationError,
    totalSentences: result.totalSentences
  };
}

async function summaryJumpForTab(req) {
  const r = req || {};
  const sentence = r.sentence || {};
  const text = String(sentence.text || '').slice(0, 2000);
  if (!text) return { ok: false, error: 'invalid' };
  if (sentence.page != null) {
    const doc = await getPdfDocument(r.tabId, r);
    if (!doc) return { ok: false, error: 'not-pdf' };
    if (
      !pdfOverlay ||
      pdfOverlay.tabId !== r.tabId ||
      pdfOverlay.url !== doc.url
    ) {
      openPdfDocumentView(r.tabId, doc, {
        translated: !!(
          doc.translatedPages && doc.translatedPages.size
        )
      });
    }
    sendPdfOverlay({
      type: 'summary-highlight',
      jobId: doc.viewerJobId,
      page: Number(sentence.page) || 1,
      text,
      x: sentence.x,
      y: sentence.y,
      width: sentence.width,
      height: sentence.height
    });
    showPdfOverlay();
    return { ok: true, kind: 'pdf', page: Number(sentence.page) || 1 };
  }
  const view = views.get(r.tabId);
  if (!view || ParadoxApi.isTabDestroyed(view)) {
    return { ok: false, error: 'no-view' };
  }
  try {
    const ok = await ParadoxApi.executeInTab(
      view,
      '(' +
        summaryHighlightInPage.toString() +
        ')(' +
        JSON.stringify(Number(sentence.blockIndex) || 0) +
        ',' +
        JSON.stringify(text) +
        ')',
      true
    );
    return { ok: !!ok, kind: 'web', error: ok ? undefined : 'not-found' };
  } catch (_e) {
    return { ok: false, error: 'not-found', kind: 'web' };
  }
}

ParadoxApi.ipcHandle('paradox:summary', (_e, req) =>
  summarizeForTab(req)
);
ParadoxApi.ipcHandle('paradox:summary-jump', (_e, req) =>
  summaryJumpForTab(req)
);
ParadoxApi.ipcHandle('paradox:summary-clear', async (_e, tabId) => {
  const view = views.get(tabId);
  if (view && !ParadoxApi.isTabDestroyed(view)) {
    await ParadoxApi.executeInTab(
      view,
      '(' + summaryClearInPage.toString() + ')()',
      true
    ).catch(() => {});
  }
  if (pdfOverlay && pdfOverlay.tabId === tabId) {
    sendPdfOverlay({
      type: 'summary-clear',
      jobId: pdfOverlay.jobId
    });
  }
  return { ok: true };
});

/* One AI chat round-trip. The renderer sends the conversation (and,
   only when the user pressed send with attachment on in normal mode,
   the page text). The API key is decrypted here and never leaves
   this process except in the provider request itself. */
ParadoxApi.ipcHandle('paradox:ai-chat', async (_e, req) => {
  const r = req || {};
  const provider = validProvider(r.provider) || 'openai';
  const data = readAiKeys();
  const apiKey = decryptApiKey(data.keys[provider]);
  if (!apiKey) return { ok: false, error: 'no-api-key' };
  const built = Ai.buildAiRequest({
    provider,
    apiKey,
    model: r.model,
    endpoint: r.endpoint,
    messages: r.messages,
    page: r.page || null
  });
  if (built.error) return { ok: false, error: built.error };
  try {
    const res = await fetch(built.url, {
      method: 'POST',
      headers: built.headers,
      body: JSON.stringify(built.body),
      signal: AbortSignal.timeout(90000)
    });
    let json = null;
    try {
      json = await res.json();
    } catch (_e) {
      /* non-JSON error */
    }
    if (!res.ok) {
      return {
        ok: false,
        error: Ai.aiErrorMessage(provider, res.status, json)
      };
    }
    const text = Ai.parseAiResponse(provider, json);
    if (!text) return { ok: false, error: tr('ui.couldnTReadTheAISResponse') };
    return { ok: true, text };
  } catch (err) {
    logLine(
      'ai chat failed provider=' +
        provider +
        ' ' +
        ((err && err.name) || 'error')
    );
    return { ok: false, error: tr('ui.failedToConnectToTheAINetwork') };
  }
});

/* ---------- extension IPC ----------
   Install is always an explicit user pick via the file dialog;
   nothing is fetched from the Web Store or anywhere else. */
ParadoxApi.ipcHandle('paradox:ext-list', () => extensionListForRenderer());

/* Pick -> stage -> confirmation screen (name / permissions /
   target sites) -> 追加する commits and loads, キャンセル
   discards the staged copy. Nothing is enabled before that. */
ParadoxApi.ipcHandle('paradox:ext-install', async (_e, kind) => {
  const isFolder = kind === 'folder';
  const res = await ParadoxApi.showOpenDialog(win, {
    title: isFolder
      ? tr('ui.chooseAnExtensionFolderTheFolderContainingManifest')
      : tr('ui.chooseAnExtensionZipCRXFile'),
    properties: isFolder ? ['openDirectory'] : ['openFile'],
    filters: isFolder ? [] : [{ name: tr('common.extensions'), extensions: ['zip', 'crx'] }]
  });
  if (res.canceled || !res.filePaths.length) {
    return { ok: false, canceled: true, list: extensionListForRenderer() };
  }
  try {
    discardPendingExtInstalls();
    const prepared = Ext.prepareInstall(userDataDir(), res.filePaths[0]);
    const token = crypto.randomBytes(12).toString('hex');
    pendingExtInstalls.set(token, prepared);
    logLine(
      'extension install pending id=' +
        prepared.id +
        ' source=' +
        prepared.source
    );
    return {
      ok: true,
      pending: {
        token,
        name: prepared.info.name,
        version: prepared.info.version,
        description: prepared.info.description,
        permissions: prepared.info.permissions,
        sites: prepared.info.sites,
        warnings: prepared.info.warnings,
        isUpdate: prepared.isUpdate,
        icon: extensionIconDataUrl(
          prepared.manifestRoot,
          prepared.info.iconPath
        )
      },
      list: extensionListForRenderer()
    };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    logLine('extension install failed error=' + message);
    return { ok: false, error: message, list: extensionListForRenderer() };
  }
});

ParadoxApi.ipcHandle('paradox:ext-install-confirm', async (_e, token) => {
  const prepared = pendingExtInstalls.get(String(token || ''));
  if (!prepared) {
    return {
      ok: false,
      error: tr('ui.theStagedFileHasExpiredPleaseSelectIt'),
      list: extensionListForRenderer()
    };
  }
  pendingExtInstalls.delete(String(token));
  try {
    /* If this is an update of a loaded extension, unload it
       before its files are swapped, then load the new copy. */
    const installed = Ext.commitPrepared(userDataDir(), prepared, {
      onBeforeSwap: (id) => unloadExtensionEverywhere(id)
    });
    logLine(
      'extension installed id=' + installed.id + ' source=' + installed.source
    );
    await ensureExtensionsLoadedEverywhere();
    return { ok: true, id: installed.id, list: extensionListForRenderer() };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    logLine('extension install failed error=' + message);
    return { ok: false, error: message, list: extensionListForRenderer() };
  }
});

ParadoxApi.ipcHandle('paradox:ext-install-cancel', (_e, token) => {
  const prepared = pendingExtInstalls.get(String(token || ''));
  if (prepared) {
    pendingExtInstalls.delete(String(token));
    Ext.discardPrepared(prepared);
    logLine('extension install canceled id=' + prepared.id);
  }
  return { ok: true, canceled: true, list: extensionListForRenderer() };
});

ParadoxApi.ipcHandle('paradox:ext-set-enabled', async (_e, id, enabled) => {
  try {
    Ext.setEnabled(userDataDir(), id, !!enabled);
    if (enabled) await ensureExtensionsLoadedEverywhere();
    else unloadExtensionEverywhere(id);
    return { ok: true, list: extensionListForRenderer() };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err),
      list: extensionListForRenderer()
    };
  }
});

ParadoxApi.ipcHandle('paradox:ext-remove', async (_e, id) => {
  try {
    unloadExtensionEverywhere(id);
    Ext.removeInstalled(userDataDir(), id);
    logLine('extension removed id=' + id);
    return { ok: true, list: extensionListForRenderer() };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err),
      list: extensionListForRenderer()
    };
  }
});


/* ---------- Pararel-PDF-viewer API for extensions ----------
   window.paradox.pdf.* — three independent manifest
   permissions, separate from paradoxRead / paradoxWrite:
     paradoxPdfRead    page count, outline, metadata, text
     paradoxPdfControl page move, zoom, search in the viewer
     paradoxPdfWrite   paragraph replacement, annotations
   None implies another: a control-only extension cannot read
   the text, a write-only one cannot either (it addresses
   paragraphs by the ids pdf.text returns, or blindly by
   page/index). Scope is the mode the extension page was
   opened from, like the rest of the API; temp mode only its
   own tab. Writes are viewer overlays (the same in-place
   blocks translation uses): the PDF bytes are never changed
   and nothing is persisted across a reload. */
async function extPdfDocument(ctx, args) {
  const tabId =
    args && typeof args.tabId === 'string' && args.tabId
      ? args.tabId
      : ctx.tabId;
  if (!tabId || viewModes.get(tabId) !== ctx.mode)
    throw new Error(tr('api.tabNotFound'));
  if (ctx.mode === 'temp' && tabId !== ctx.tabId)
    throw new Error(tr('api.tabNotFound'));
  const doc = await getPdfDocument(tabId, {});
  if (!doc) throw new Error(tr('api.pdfNotFound'));
  return { tabId, doc };
}

async function extPdfExtracted(doc) {
  if (doc.extExtracted) return doc.extExtracted;
  const pages = new Map();
  const info = await PdfExtract.extractPdfPages(doc.buffer, {
    onPage: (page, _total, paragraphs, pageSize) => {
      pages.set(page, {
        page,
        pageWidth: pageSize.width,
        pageHeight: pageSize.height,
        paragraphs: paragraphs.map((p, i) => ({
          id: 'p' + page + '-' + i,
          text: p.text,
          heading: !!p.heading,
          x: p.x,
          y: p.y,
          width: p.width,
          height: p.height,
          fontSize: p.fontSize,
          align: p.align || 'left'
        }))
      });
    }
  });
  doc.extExtracted = {
    totalPages: info.totalPages,
    truncated: !!info.truncated,
    pages
  };
  if (!doc.totalPages) doc.totalPages = info.totalPages;
  return doc.extExtracted;
}

async function extPdfInspect(doc) {
  if (!doc.extInspect)
    doc.extInspect = await PdfExtract.inspectPdf(doc.buffer);
  if (!doc.totalPages) doc.totalPages = doc.extInspect.numPages;
  return doc.extInspect;
}

function extPdfViewer(tabId) {
  if (!pdfOverlay || pdfOverlay.tabId !== tabId)
    throw new Error(tr('api.pdfViewerNotOpen'));
  return pdfOverlay;
}

function sendExtPdfWrite(tabId, doc) {
  if (pdfOverlay && pdfOverlay.tabId === tabId) {
    sendPdfOverlay({
      type: 'ext-write',
      jobId: doc.viewerJobId || pdfOverlay.jobId,
      replacements: [...(doc.extReplacements || new Map()).values()],
      annotations: doc.extAnnotations || []
    });
  }
}

let extAnnotationSeq = 0;
async function handleExtPdfApi(ctx, method, args) {
  const { tabId, doc } = await extPdfDocument(ctx, args);
  switch (method) {
    case 'pdf.info': {
      const inspect = await extPdfInspect(doc);
      const state =
        pdfOverlay && pdfOverlay.tabId === tabId ? pdfOverlay.state : null;
      return {
        tabId,
        fileName: doc.fileName || 'PDF',
        url: doc.url,
        numPages: inspect.numPages,
        viewerOpen: !!(pdfOverlay && pdfOverlay.tabId === tabId),
        translated: !!(
          pdfOverlay &&
          pdfOverlay.tabId === tabId &&
          pdfOverlay.translated
        ),
        currentPage: state ? state.currentPage : null,
        zoom: state ? state.zoom : null
      };
    }
    case 'pdf.metadata':
      return (await extPdfInspect(doc)).metadata;
    case 'pdf.outline':
      return (await extPdfInspect(doc)).outline;
    case 'pdf.text': {
      const extracted = await extPdfExtracted(doc);
      if (args.page != null) {
        const page = Math.round(Number(args.page));
        const entry = extracted.pages.get(page);
        if (!entry) throw new Error(tr('api.pdfInvalidArgument'));
        return entry;
      }
      return {
        totalPages: extracted.totalPages,
        truncated: extracted.truncated,
        pages: [...extracted.pages.values()]
      };
    }
    case 'pdf.goToPage': {
      extPdfViewer(tabId);
      const page = Math.max(1, Math.round(Number(args.page)) || 1);
      sendPdfOverlay({
        type: 'ext-command',
        jobId: doc.viewerJobId || pdfOverlay.jobId,
        action: 'goToPage',
        page
      });
      return { page };
    }
    case 'pdf.setZoom': {
      extPdfViewer(tabId);
      const zoom = args.zoom;
      if (
        zoom !== 'fit-width' &&
        zoom !== 'fit-page' &&
        !(Number(zoom) >= 10 && Number(zoom) <= 500)
      )
        throw new Error(tr('api.pdfInvalidArgument'));
      sendPdfOverlay({
        type: 'ext-command',
        jobId: doc.viewerJobId || pdfOverlay.jobId,
        action: 'setZoom',
        zoom
      });
      return { zoom };
    }
    case 'pdf.find': {
      extPdfViewer(tabId);
      const query = String(args.query || '').trim();
      if (!query) throw new Error(tr('api.pdfInvalidArgument'));
      const extracted = await extPdfExtracted(doc);
      const q = query.toLowerCase();
      const matches = [];
      for (const entry of extracted.pages.values()) {
        for (const p of entry.paragraphs) {
          if (p.text.toLowerCase().includes(q)) {
            matches.push({
              page: entry.page,
              paragraphId: p.id,
              x: p.x,
              y: p.y,
              width: p.width,
              height: p.height,
              pageWidth: entry.pageWidth,
              pageHeight: entry.pageHeight
            });
            if (matches.length >= 200) break;
          }
        }
        if (matches.length >= 200) break;
      }
      sendPdfOverlay({
        type: 'ext-command',
        jobId: doc.viewerJobId || pdfOverlay.jobId,
        action: 'find',
        rects: matches
      });
      /* No matched text in the reply: search is a control
         permission, reading the text needs paradoxPdfRead. */
      return {
        query,
        count: matches.length,
        matches: matches.map((m) => ({
          page: m.page,
          paragraphId: m.paragraphId
        }))
      };
    }
    case 'pdf.replaceParagraph': {
      const paragraphId = String(args.paragraphId || '');
      const text = String(args.text == null ? '' : args.text).slice(0, 20000);
      const extracted = await extPdfExtracted(doc);
      let found = null;
      for (const entry of extracted.pages.values()) {
        const p = entry.paragraphs.find((x) => x.id === paragraphId);
        if (p) {
          found = { entry, p };
          break;
        }
      }
      if (!found) throw new Error(tr('api.pdfParagraphNotFound'));
      if (!doc.extReplacements) doc.extReplacements = new Map();
      if (text) {
        doc.extReplacements.set(paragraphId, {
          id: paragraphId,
          page: found.entry.page,
          pageWidth: found.entry.pageWidth,
          pageHeight: found.entry.pageHeight,
          x: found.p.x,
          y: found.p.y,
          width: found.p.width,
          height: found.p.height,
          fontSize: found.p.fontSize,
          heading: found.p.heading,
          align: found.p.align,
          text
        });
      } else {
        doc.extReplacements.delete(paragraphId);
      }
      sendExtPdfWrite(tabId, doc);
      return { paragraphId, page: found.entry.page, replaced: !!text };
    }
    case 'pdf.addAnnotation': {
      const page = Math.round(Number(args.page));
      const num = (v) => Number(v);
      if (
        !(page >= 1) ||
        ![args.x, args.y, args.width, args.height].every(
          (v) => Number.isFinite(num(v))
        ) ||
        num(args.width) <= 0 ||
        num(args.height) <= 0
      )
        throw new Error(tr('api.pdfInvalidArgument'));
      const extracted = await extPdfExtracted(doc);
      const entry = extracted.pages.get(page);
      if (!entry) throw new Error(tr('api.pdfInvalidArgument'));
      if (!doc.extAnnotations) doc.extAnnotations = [];
      const annotation = {
        id: 'ann-' + ++extAnnotationSeq,
        page,
        pageWidth: entry.pageWidth,
        pageHeight: entry.pageHeight,
        x: num(args.x),
        y: num(args.y),
        width: num(args.width),
        height: num(args.height),
        text: String(args.text || '').slice(0, 2000),
        color: /^#[0-9a-f]{6}$/i.test(String(args.color || ''))
          ? String(args.color)
          : '#f9ab00'
      };
      doc.extAnnotations.push(annotation);
      sendExtPdfWrite(tabId, doc);
      return annotation;
    }
    case 'pdf.removeAnnotation': {
      const id = String(args.id || '');
      const before = (doc.extAnnotations || []).length;
      doc.extAnnotations = (doc.extAnnotations || []).filter(
        (a) => a.id !== id
      );
      sendExtPdfWrite(tabId, doc);
      return { removed: before - doc.extAnnotations.length };
    }
    case 'pdf.clearAnnotations': {
      doc.extAnnotations = [];
      if (args.replacements) doc.extReplacements = new Map();
      sendExtPdfWrite(tabId, doc);
      return { ok: true };
    }
    default:
      throw new Error(tr('api.unknownMethod', { method }));
  }
}

/* ---------- ParadoX API for extensions ----------
   Extension pages (popup / options) opened by ParadoX get
   window.paradox via preload-extension.js. Every call is
   checked here: the sender must be a window we opened for that
   extension, still showing that extension's page, and the
   manifest must declare paradoxRead (reads) or paradoxWrite
   (operations) in its required permissions — the same entries
   the pre-install confirmation screen shows. Data and
   operations are scoped to the mode the page was opened from
   (temp: only the originating tab), so secret / temp data
   never reaches a normal-mode extension and vice versa. The
   renderer owns tabs/tree state, so calls are forwarded there
   and answered asynchronously. */
const extApiContexts = new Map(); // webContentsId -> context
const extApiPending = new Map(); // requestId -> resolve
let extApiSeq = 0;
const EXT_API_METHODS = {
  version: null,
  'tabs.list': 'read',
  'tabs.current': 'read',
  'tree.get': 'read',
  'sections.list': 'read',
  'tabs.open': 'write',
  'tabs.activate': 'write',
  'tabs.close': 'write',
  'tree.jump': 'write',
  'sections.activate': 'write',
  /* x1.0-xp1.1 spec: library is its own read-only area;
     events.poll filters per type instead of failing. */
  'library.list': 'library',
  'events.poll': null,
  /* Pararel-PDF-viewer: three independent permissions,
     separate from paradoxRead / paradoxWrite and from each
     other (see src/PDF_VIEWER_API.md). */
  'pdf.info': 'pdfRead',
  'pdf.metadata': 'pdfRead',
  'pdf.outline': 'pdfRead',
  'pdf.text': 'pdfRead',
  'pdf.goToPage': 'pdfControl',
  'pdf.setZoom': 'pdfControl',
  'pdf.find': 'pdfControl',
  'pdf.replaceParagraph': 'pdfWrite',
  'pdf.addAnnotation': 'pdfWrite',
  'pdf.removeAnnotation': 'pdfWrite',
  'pdf.clearAnnotations': 'pdfWrite',
  /* Pararel API a1.2 (window.pararel): per-feature
     permissions from src/pararel-api.js. Values here are
     granted-object keys under ext.paradox.pararel. */
  ...PararelApi.METHODS
};

/* Pararel API methods handled in main (the rest are forwarded
   to the renderer, which owns tabs/settings state). Results
   are sanitised for extensions: no sync server URL, token or
   passphrase, no update server URL or filesystem paths, and
   page translation is scoped to the caller's mode (temp:
   only its own tab), like the rest of the extension API. */
function extPararelTabId(ctx, args) {
  const tabId =
    args && typeof args.tabId === 'string' && args.tabId
      ? args.tabId
      : ctx.tabId;
  if (!tabId || viewModes.get(tabId) !== ctx.mode) {
    throw new Error(tr('api.tabNotFound'));
  }
  if (ctx.mode === 'temp' && tabId !== ctx.tabId) {
    throw new Error(tr('api.tabNotFound'));
  }
  return tabId;
}
async function handlePararelApiDirect(ctx, method, args) {
  switch (method) {
    case 'pararel.sync.status': {
      const st = syncStatusOf(readSyncConfig());
      return {
        handled: true,
        result: {
          enabled: st.enabled,
          configured: !!(st.serverUrl && st.hasToken && st.hasPassphrase),
          lastSyncAt: st.lastSyncAt,
          lastVersion: st.lastVersion,
          lastError: st.lastError
        }
      };
    }
    case 'pararel.update.status': {
      const st = updateStatusInternal();
      return {
        handled: true,
        result: {
          version: st.version,
          fullVersion: st.fullVersion,
          channel: st.channel,
          platform: st.platform,
          configured: !!st.serverUrl,
          lastCheckAt: st.lastCheckAt,
          lastError: st.lastError,
          applySupported: st.applySupported,
          updateState: st.updateState,
          backupVersion: st.backupVersion
        }
      };
    }
    case 'pararel.update.check': {
      const res = await updateCheckInternal();
      if (!res.ok) throw new Error(res.error);
      return {
        handled: true,
        result: {
          update: res.update
            ? { version: res.update.version, notes: res.update.notes || '' }
            : null,
          latest: res.latest || null
        }
      };
    }
    case 'pararel.update.download': {
      const res = await updateDownloadInternal();
      if (!res.ok) throw new Error(res.error);
      return { handled: true, result: { version: res.version } };
    }
    case 'pararel.update.apply': {
      const res = await updateApplyInternal();
      if (!res.ok) throw new Error(res.error);
      return {
        handled: true,
        result: { version: res.version, restarting: !!res.restarting }
      };
    }
    case 'pararel.update.rollback': {
      const res = await updateRollbackInternal();
      if (!res.ok) throw new Error(res.error);
      return {
        handled: true,
        result: { version: res.version, restarting: !!res.restarting }
      };
    }
    case 'pararel.translation.translateText': {
      const text = PararelApi.cleanString(args.text, 20000);
      const target = Translate.normalizeLang(args.target);
      if (!text.trim()) {
        throw new Error(tr('pararelApi.invalidArgument', { field: 'text' }));
      }
      if (!target) {
        throw new Error(tr('pararelApi.invalidArgument', { field: 'target' }));
      }
      const source =
        Translate.normalizeLang(args.source) ||
        Translate.detectLanguage(text.slice(0, 8000), null);
      if (!source) throw new Error('unsupported-pair');
      if (source === target) {
        return { handled: true, result: { source, target, text } };
      }
      const sentences = Translate.splitSentences(text);
      const out = await getTranslationEngine(ctx.tabId).translateSegments(
        source,
        target,
        sentences
      );
      return {
        handled: true,
        result: { source, target, text: out.join(' ') }
      };
    }
    case 'pararel.translation.translatePage': {
      const tabId = extPararelTabId(ctx, args);
      const res = await translatePageForTab({
        tabId,
        target: args.target
      });
      if (!res.ok) throw new Error(res.error || 'failed');
      return {
        handled: true,
        result: {
          tabId,
          source: res.source,
          target: res.target,
          segments: res.segments
        }
      };
    }
    case 'pararel.translation.restorePage': {
      const tabId = extPararelTabId(ctx, args);
      const res = await translateRestoreForTab(tabId);
      return { handled: true, result: { tabId, restored: !!(res && res.ok) } };
    }
    case 'pararel.summary.summarizePage': {
      const tabId = extPararelTabId(ctx, args);
      const res = await summarizeForTab({
        tabId,
        count: args.count,
        translate: !!args.translate,
        target: args.target,
        isPdf: !!args.isPdf
      });
      if (!res.ok) throw new Error(res.error || 'failed');
      return { handled: true, result: { tabId, ...res } };
    }
    case 'pararel.summary.summarizeText': {
      const text = PararelApi.cleanString(args.text, 120000);
      if (!text.trim()) {
        throw new Error(
          tr('pararelApi.invalidArgument', { field: 'text' })
        );
      }
      const result = Summary.summarizeText(text, {
        count: args.count,
        title: PararelApi.cleanString(args.title, 300)
      });
      const target = Translate.normalizeLang(args.target);
      const source =
        Translate.normalizeLang(args.source) ||
        Translate.detectLanguage(text.slice(0, 8000), null);
      const withTr = args.translate
        ? await summaryTranslate(ctx.tabId, result.sentences, source, target)
        : { sentences: result.sentences, translated: false };
      return {
        handled: true,
        result: {
          kind: 'text',
          source,
          target,
          sentences: withTr.sentences,
          translated: withTr.translated,
          translationError: !!withTr.translationError,
          totalSentences: result.totalSentences
        }
      };
    }
    case 'pararel.summary.jump': {
      const tabId = extPararelTabId(ctx, args);
      const res = await summaryJumpForTab({
        tabId,
        sentence: args.sentence || args
      });
      if (!res.ok) throw new Error(res.error || 'not-found');
      return { handled: true, result: { tabId, ...res } };
    }
    default:
      return { handled: false };
  }
}

/* Extension event queue (events.poll): session-only ring
   buffer, newest 500, monotonic ids. Renderer state changes
   arrive over paradox:ext-event (main window only, after init
   so restore/seed/sync emit nothing); download.completed is
   emitted here. Payloads are minimal metadata only. */
const extEventQueue = [];
let extEventSeq = 0;
const EXT_EVENT_TYPES = new Set([
  'library.saved', 'library.updated', 'library.removed',
  'bookmark.added', 'bookmark.removed', 'download.completed',
  'tab.created', 'tab.closed', 'tree.nodeAdded', 'tree.jumped',
  'section.created', 'section.renamed', 'section.removed',
  'mode.switched'
]);
function emitExtEvent(type, mode, tabId, payload) {
  if (!EXT_EVENT_TYPES.has(type)) return;
  const ev = {
    id: ++extEventSeq,
    type,
    at: Date.now(),
    mode: mode || 'normal',
    payload: payload || {}
  };
  if (tabId) ev.tabId = tabId;
  extEventQueue.push(ev);
  if (extEventQueue.length > 500) extEventQueue.splice(0, extEventQueue.length - 500);
}
ParadoxApi.ipcOn('paradox:ext-event', (e, ev) => {
  if (!win || ParadoxApi.isWindowDestroyed(win)) return;
  if (ParadoxApi.tabId(e.sender) !== ParadoxApi.tabId(win)) return;
  if (!ev || typeof ev !== 'object') return;
  emitExtEvent(
    String(ev.type || ''),
    ['normal', 'secret', 'temp'].includes(ev.mode) ? ev.mode : 'normal',
    ev.tabId ? String(ev.tabId) : null,
    ev.payload && typeof ev.payload === 'object' ? ev.payload : {}
  );
});
function pollExtEvents(ctx, granted, args) {
  const since = Number(args && args.since) || 0;
  const types = Array.isArray(args && args.types) && args.types.length
    ? new Set(args.types.map(String)) : null;
  const limit = Math.max(1, Math.min(500, Number(args && args.limit) || 100));
  const allowed = (ev) => {
    if (ev.type.startsWith('library.')) return !!granted.library;
    if (ev.type.startsWith('bookmark.')) return !!granted.bookmarks;
    if (ev.type === 'download.completed') {
      return !!granted.downloads && ctx.mode !== 'temp' && ev.mode === ctx.mode;
    }
    if (!granted.read && !granted.write) return false;
    if (ev.mode !== ctx.mode) return false;
    if (ctx.mode === 'temp' && ev.tabId && ev.tabId !== ctx.tabId) return false;
    return true;
  };
  const events = extEventQueue
    .filter((ev) => ev.id > since && (!types || types.has(ev.type)) && allowed(ev))
    .slice(0, limit);
  return { events, cursor: events.length ? events[events.length - 1].id : since };
}

ParadoxApi.ipcOn('paradox:ext-api-response', (_e, payload) => {
  if (!payload || !extApiPending.has(payload.requestId)) return;
  const resolve = extApiPending.get(payload.requestId);
  extApiPending.delete(payload.requestId);
  resolve(payload);
});

ParadoxApi.ipcHandle('paradox:ext-api', async (e, method, args) => {
  const fail = (error) => ({ ok: false, error });
  const ctx = extApiContexts.get(ParadoxApi.tabId(e.sender));
  if (!ctx) return fail(tr('ui.theParadoXAPIIsOnlyAvailableFromExtension'));
  let senderHost = '';
  try {
    const u = new URL(ParadoxApi.tabUrl(e.sender));
    if (u.protocol === 'chrome-extension:') senderHost = u.hostname;
  } catch (_err) {
    /* not an extension page */
  }
  if (senderHost !== ctx.electronId) {
    return fail(tr('ui.theParadoXAPIIsOnlyAvailableFromExtension'));
  }
  if (!(method in EXT_API_METHODS))
    return fail(tr('ui.unknownMethod') + method);
  const ext = Ext.listInstalled(userDataDir()).find((x) => x.id === ctx.extId);
  if (!ext || !ext.enabled) return fail(tr('ui.theExtensionIsDisabled'));
  const need = EXT_API_METHODS[method];
  const granted = ext.paradox || { read: false, write: false };
  if (need === 'read' && !granted.read && !granted.write) {
    return fail(tr('ui.permissionDeniedParadoxRead'));
  }
  if (need === 'write' && !granted.write) {
    return fail(tr('ui.permissionDeniedParadoxWrite'));
  }
  if (need === 'library' && !granted.library) {
    return fail(tr('ui.permissionDeniedParadoxLibrary'));
  }
  if (need === 'pdfRead' && !granted.pdfRead) {
    return fail(tr('ui.permissionDeniedParadoxPdfRead'));
  }
  if (need === 'pdfControl' && !granted.pdfControl) {
    return fail(tr('ui.permissionDeniedParadoxPdfControl'));
  }
  if (need === 'pdfWrite' && !granted.pdfWrite) {
    return fail(tr('ui.permissionDeniedParadoxPdfWrite'));
  }
  if (method.startsWith('pararel.') && need) {
    const pararelGranted = granted.pararel || {};
    if (!pararelGranted[need]) {
      return fail(
        tr('pararelApi.permissionDenied', {
          permission: PararelApi.permissionNameForKey(need)
        })
      );
    }
  }
  if (method === 'version') {
    return {
      ok: true,
      result: {
        api: Version.PARADOX_API_MAJOR,
        apiVersion: Version.PARADOX_API_VERSION,
        pararelApi: Version.PARAREL_API_MAJOR,
        pararelApiVersion: Version.PARAREL_API_VERSION,
        app: Version.DISPLAY_VERSION,
        channel: Version.CHANNEL,
        mode: ctx.mode
      }
    };
  }
  if (method === 'pararel.version') {
    return {
      ok: true,
      result: {
        apiVersion: Version.PARAREL_API_VERSION,
        apiMajor: Version.PARAREL_API_MAJOR,
        apiMinor: Version.PARAREL_API_MINOR,
        app: Version.DISPLAY_VERSION,
        paradoxApiVersion: Version.PARADOX_API_VERSION,
        channel: Version.CHANNEL,
        mode: ctx.mode
      }
    };
  }
  if (method.startsWith('pararel.')) {
    try {
      const direct = await handlePararelApiDirect(
        ctx,
        method,
        args && typeof args === 'object' ? args : {}
      );
      if (direct.handled) return { ok: true, result: direct.result };
    } catch (err) {
      return fail(err && err.message ? err.message : String(err));
    }
  }
  if (method === 'events.poll') {
    return {
      ok: true,
      result: pollExtEvents(ctx, granted, args && typeof args === 'object' ? args : {})
    };
  }
  if (method.startsWith('pdf.')) {
    try {
      const result = await handleExtPdfApi(
        ctx,
        method,
        args && typeof args === 'object' ? args : {}
      );
      return { ok: true, result };
    } catch (err) {
      return fail(err && err.message ? err.message : String(err));
    }
  }
  if (!win || ParadoxApi.isWindowDestroyed(win)) return fail(tr('ui.thereIsNoParadoXWindow'));
  const requestId = 'extapi-' + ++extApiSeq;
  const reply = new Promise((resolve) => {
    extApiPending.set(requestId, resolve);
    setTimeout(
      () => {
        if (extApiPending.delete(requestId)) {
          resolve({ ok: false, error: tr('ui.theParadoXAPITimedOut') });
        }
      },
      method === 'pararel.sync.now' ? 30000 : 5000
    );
  });
  send('paradox:ext-api-request', {
    requestId,
    method,
    args: args && typeof args === 'object' ? args : {},
    mode: ctx.mode,
    tabId: ctx.tabId
  });
  const res = await reply;
  return res && res.ok
    ? { ok: true, result: res.result }
    : fail((res && res.error) || tr('ui.paradoxAPIError'));
});

ParadoxApi.ipcHandle('paradox:app-info', () => ({
  version: Version.DISPLAY_VERSION,
  fullVersion: Version.FULL_VERSION,
  publicVersion: Version.PUBLIC_VERSION,
  channel: Version.CHANNEL,
  segments: Version.SEGMENTS,
  paradoxApiVersion: Version.PARADOX_API_VERSION,
  pararelApiVersion: Version.PARAREL_API_VERSION,
  internalVersion: ParadoxApi.appVersion(),
  platform: process.platform,
  arch: process.arch,
  electron: ParadoxApi.engineVersions().electron,
  chrome: ParadoxApi.engineVersions().chrome
}));

/* Open an extension's popup / options page in a small window on
   the same session the tab uses (any mode), so it runs where
   the user clicked it. Only manifest-declared pages can be
   opened; the renderer supplies just the id and which of the
   two it wants. */
ParadoxApi.ipcHandle('paradox:ext-open', async (_e, id, kind, tab) => {
  const ext = Ext.listInstalled(userDataDir()).find((e) => e.id === id);
  if (!ext) return { ok: false, error: tr('ui.extensionNotFound') };
  if (!ext.enabled) return { ok: false, error: tr('ui.disabled') };
  const page = kind === 'options' ? ext.options : ext.popup;
  if (!page) {
    return {
      ok: false,
      error:
        kind === 'options'
          ? tr('ui.noOptionsPage')
          : tr('ui.noPopup')
    };
  }
  const partition =
    tab && tab.mode ? partitionFor(tab) : 'persist:paradox-normal';
  await ensureExtensionsLoaded(partition).catch(() => {});
  const loadError = extLoadErrors.get(id);
  if (loadError) return { ok: false, error: loadError };
  const isPopup = kind !== 'options';
  const electronId =
    (extElectronIds.has(partition)
      ? extElectronIds.get(partition).get(id)
      : null) || Ext.electronExtensionId(ext.dir);
  const callerMode = ['normal', 'secret', 'temp'].includes(tab && tab.mode)
    ? tab.mode
    : 'normal';
  const popupWin = ParadoxApi.createWindow({
    width: isPopup ? 380 : 900,
    height: isPopup ? 520 : 700,
    minWidth: 300,
    minHeight: 240,
    title: ext.name,
    parent: win && !ParadoxApi.isWindowDestroyed(win) ? win : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      session: ParadoxApi.getSession(partition),
      preload: path.join(__dirname, 'preload-extension.js'),
      additionalArguments: [
        '--paradox-ext-id=' + id,
        '--paradox-ext-electron-id=' + electronId
      ],
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });
  /* Who may call the ParadoX API from this window, and in which
     mode's scope. Checked again on every call. */
  extApiContexts.set(ParadoxApi.tabId(popupWin), {
    extId: id,
    electronId,
    mode: callerMode,
    tabId: tab && typeof tab.id === 'string' ? tab.id : null,
    partition
  });
  ParadoxApi.hideMenuBar(popupWin);
  ParadoxApi.setTabWindowOpenHandler(popupWin, ({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      send('paradox:open-tab', {
        fromTabId: tab ? tab.id : null,
        url
      });
    } else if (!/^chrome-extension:\/\//i.test(url)) {
      openExternalFromPage(url);
    }
    return { action: 'deny' };
  });
  ParadoxApi.onTabEvent(popupWin, 'will-navigate', (event, url) => {
    if (!/^(https?|about|data|chrome-extension):/i.test(url)) {
      event.preventDefault();
      openExternalFromPage(url);
    }
  });
  ParadoxApi.onWindowEvent(popupWin, 'closed', () => {
    extApiContexts.delete(ParadoxApi.tabId(popupWin));
    /* Settings changed in the popup/options page go back to
       the canonical store for the other modes. */
    try {
      Ext.harvestExtensionData(
        userDataDir(),
        partition,
        id,
        Ext.electronExtensionId(ext.dir)
      );
    } catch (_e) {
      /* best effort */
    }
  });
  try {
    await ParadoxApi.loadWindowUrl(popupWin, 
      'chrome-extension://' +
        (electronId || id) +
        '/' +
        page.split('/').map(encodeURIComponent).join('/')
    );
    logLine('extension page opened id=' + id + ' kind=' + kind);
    return { ok: true };
  } catch (err) {
    logLine(
      'extension page open failed id=' +
        id +
        ' kind=' +
        kind +
        ' error=' +
        ((err && err.message) || err)
    );
    try {
      ParadoxApi.closeWindow(popupWin);
    } catch (_e) {
      /* already gone */
    }
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/* ---------- background images (tab bar / home) ----------
   Picked images are copied into userData/backgrounds under a content
   hash name; state only keeps {id, name}. The renderer asks for a
   data URL when it actually displays one. Bundled presets live in
   src/renderer/backgrounds/ and are referenced as "preset:<file>";
   dropping an image file in that folder is all it takes to add one
   (see the README there). */
function bgDir() {
  return path.join(ParadoxApi.appPath('userData'), 'backgrounds');
}
function bgPresetDir() {
  return path.join(__dirname, 'renderer', 'backgrounds');
}
const BG_EXT = /\.(png|jpe?g|webp|gif|bmp|avif|svg)$/i;
function bgMime(file) {
  const ext = path.extname(file).toLowerCase();
  return ext === '.jpg' || ext === '.jpeg'
    ? 'image/jpeg'
    : ext === '.webp'
      ? 'image/webp'
      : ext === '.gif'
        ? 'image/gif'
        : ext === '.bmp'
          ? 'image/bmp'
          : ext === '.avif'
            ? 'image/avif'
            : ext === '.svg'
              ? 'image/svg+xml'
              : 'image/png';
}
ParadoxApi.ipcHandle('paradox:bg-presets', () => {
  try {
    return fs
      .readdirSync(bgPresetDir())
      .filter((f) => BG_EXT.test(f))
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 60)
      .map((f) => ({
        id: Ai.BG_PRESET_PREFIX + f,
        /* "my-photo.jpg" -> "My photo" */
        name: path
          .basename(f, path.extname(f))
          .replace(/[-_]+/g, ' ')
          .replace(/^\w/, (c) => c.toUpperCase())
      }));
  } catch (_e) {
    return [];
  }
});
ParadoxApi.ipcHandle('paradox:bg-pick', async () => {
  const res = await ParadoxApi.showOpenDialog(win, {
    title: tr('ui.chooseABackgroundImage'),
    properties: ['openFile', 'multiSelections'],
    filters: [
      {
        name: tr('ui.image'),
        extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif']
      }
    ]
  });
  if (res.canceled || !res.filePaths.length) return [];
  fs.mkdirSync(bgDir(), { recursive: true });
  const out = [];
  for (const file of res.filePaths.slice(0, 60)) {
    try {
      const buf = fs.readFileSync(file);
      if (!buf.length || buf.length > 24 * 1024 * 1024) continue;
      const ext = (path.extname(file).toLowerCase().match(BG_EXT) || [
        '.png'
      ])[0];
      const id =
        crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24) +
        ext;
      const dest = path.join(bgDir(), id);
      if (!fs.existsSync(dest)) fs.writeFileSync(dest, buf);
      out.push({ id, name: path.basename(file) });
    } catch (_e) {
      /* skip unreadable file */
    }
  }
  return out;
});
ParadoxApi.ipcHandle('paradox:bg-data', (_e, id) => {
  if (!Ai.isValidBgId(id)) return null;
  try {
    const file = Ai.isPresetBgId(id)
      ? path.join(bgPresetDir(), path.basename(id.slice(Ai.BG_PRESET_PREFIX.length)))
      : path.join(bgDir(), id);
    const buf = fs.readFileSync(file);
    if (buf.length > 24 * 1024 * 1024) return null;
    return 'data:' + bgMime(file) + ';base64,' + buf.toString('base64');
  } catch (_e) {
    return null;
  }
});
ParadoxApi.ipcHandle('paradox:bg-remove', (_e, id) => {
  /* Bundled presets are never deleted. */
  if (!Ai.isValidBgId(id) || Ai.isPresetBgId(id)) return false;
  try {
    fs.rmSync(path.join(bgDir(), id), { force: true });
  } catch (_e) {}
  return true;
});
/* User CSS file import: read one .css/.txt file and hand its text
   to the renderer, which stores it in settings. Size-capped to
   match Ai.USER_CSS_MAX; the file itself is not kept. */
ParadoxApi.ipcHandle('paradox:css-pick', async () => {
  const res = await ParadoxApi.showOpenDialog(win, {
    title: tr('ui.chooseAUserCSSFile'),
    properties: ['openFile'],
    filters: [{ name: 'CSS', extensions: ['css', 'txt'] }]
  });
  if (res.canceled || !res.filePaths.length) return null;
  try {
    const buf = fs.readFileSync(res.filePaths[0]);
    if (buf.length > Ai.USER_CSS_MAX) {
      return { error: tr('ui.fileIsTooLargeMax128KB') };
    }
    return {
      name: path.basename(res.filePaths[0]),
      css: buf.toString('utf8')
    };
  } catch (_e) {
    return { error: tr('ui.couldnTLoadTheFile') };
  }
});



/* ---------- user Language Packs ----------
   JSON files in userData/languages/ are offered in Settings
   next to the built-in packs. A pack whose code matches a
   built-in merges over it (its keys win, missing keys keep
   the built-in text, then English). Broken files are skipped
   and reported by name; they never stop startup. */
function languagesDir() {
  return path.join(ParadoxApi.appPath('userData'), 'languages');
}
function readUserLanguagePacks() {
  const dir = languagesDir();
  const packs = [];
  const errors = [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /\.json$/i.test(f)).sort();
  } catch (_e) {
    return { dir, packs, errors };
  }
  for (const file of files.slice(0, 100)) {
    try {
      const buf = fs.readFileSync(path.join(dir, file));
      if (!buf.length || buf.length > 2 * 1024 * 1024) {
        errors.push(file);
        continue;
      }
      const clean = I18n.sanitizePack(
        JSON.parse(buf.toString('utf8')),
        path.basename(file, path.extname(file))
      );
      if (!clean) {
        errors.push(file);
        continue;
      }
      I18n.registerPack(clean.code, clean.pack, { merge: true });
      packs.push(clean);
    } catch (_e) {
      errors.push(file);
    }
  }
  return { dir, packs, errors };
}
ParadoxApi.ipcHandle('paradox:languages-list', () => readUserLanguagePacks());
ParadoxApi.ipcHandle('paradox:languages-open-folder', async () => {
  const dir = languagesDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    await ParadoxApi.openPath(dir);
    return { ok: true, dir };
  } catch (_e) {
    return { ok: false, dir };
  }
});
ParadoxApi.ipcHandle('paradox:languages-import', async () => {
  const res = await ParadoxApi.showOpenDialog(win, {
    title: tr('settings.languageImport'),
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (res.canceled || !res.filePaths.length) return { canceled: true };
  try {
    const buf = fs.readFileSync(res.filePaths[0]);
    if (!buf.length || buf.length > 2 * 1024 * 1024) return { ok: false };
    const clean = I18n.sanitizePack(
      JSON.parse(buf.toString('utf8')),
      path.basename(res.filePaths[0], path.extname(res.filePaths[0]))
    );
    if (!clean) return { ok: false };
    fs.mkdirSync(languagesDir(), { recursive: true });
    fs.writeFileSync(
      path.join(languagesDir(), clean.code + '.json'),
      JSON.stringify(
        { meta: clean.pack.__meta, messages: clean.pack },
        null,
        2
      )
    );
    I18n.registerPack(clean.code, clean.pack, { merge: true });
    return {
      ok: true,
      code: clean.code,
      name: clean.pack.__meta.nativeLabel || clean.code
    };
  } catch (_e) {
    return { ok: false };
  }
});
ParadoxApi.ipcHandle('paradox:languages-create-sample', () => {
  try {
    const dir = languagesDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'sample.json');
    const sample = {
      meta: { code: 'sample', label: 'Sample', nativeLabel: 'Sample' },
      messages: {
        'common.cancel': 'Cancel (sample)',
        'common.home': 'Home (sample)',
        'common.settings': 'Settings (sample)',
        'settings.language': 'Language (sample)'
      }
    };
    fs.writeFileSync(file, JSON.stringify(sample, null, 2));
    readUserLanguagePacks();
    return { ok: true, path: file };
  } catch (_e) {
    return { ok: false };
  }
});

/* Single instance: repeated double-clicks while the first launch is
   still starting must not pile up extra processes. */
const gotLock = ParadoxApi.requestSingleInstanceLock();
if (!gotLock) {
  logLine('another instance is already running; quitting');
  ParadoxApi.quitApp();
} else {
  ParadoxApi.onAppEvent('second-instance', () => {
    logLine('second-instance; focusing existing window');
    if (win && !ParadoxApi.isWindowDestroyed(win)) {
      if (ParadoxApi.isWindowMinimized(win)) ParadoxApi.restoreWindow(win);
      ParadoxApi.showWindow(win);
      ParadoxApi.focusWindow(win);
    }
  });
  ParadoxApi.whenAppReady().then(async () => {
    logLine(
      'app ready; gpuFeatureStatus=' + JSON.stringify(ParadoxApi.gpuFeatureStatus())
    );
    /* Before any tab can load a page, so a restored Google
       sign-in tab does not race the one-time cookie cleanup. */
    await clearGoogleAccountsCookiesOnce();
    /* Secret partitions are persistent (extensions need that),
       so wipe any secret site data a crash left behind.
       Extension settings are preserved. */
    await clearSecretPartitions().catch(() => {});
    /* Staged-but-unconfirmed extension copies from a previous
       run never became installs; drop them. */
    try {
      Ext.cleanupStalePending(userDataDir());
    } catch (_e) {}
    readUserLanguagePacks();
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
      if (saved && saved.settings && saved.settings.language) {
        applyLanguageSetting(saved.settings.language);
      }
    } catch (_e) {
      /* first launch: default language */
    }
    createWindow();
  });
  ParadoxApi.onAppEvent('before-quit', () => {
    discardPendingExtInstalls();
    harvestAllExtensions();
  });
  ParadoxApi.onAppEvent('window-all-closed', () => {
    logLine('window-all-closed; quitting');
    ParadoxApi.quitApp();
  });
  ParadoxApi.onAppEvent('activate', () => {
    if (!win) createWindow();
  });
}

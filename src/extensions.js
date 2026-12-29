'use strict';
/* Chrome extension install/manage support (main-process side).
 *
 * Electron only implements part of the Chrome extensions API and
 * cannot load packed (.crx) extensions or install from the Chrome
 * Web Store, so ParadoX accepts what the user explicitly picks —
 * an unpacked folder (manifest.json at its root), a .zip, or a
 * .crx — copies it under userData/extensions/<id>/, and loads it
 * into every mode's sessions (normal sections, secret, temp)
 * from there. Nothing is ever fetched from the network here.
 *
 * Extension settings data (chrome.storage.local/sync and the
 * extension's own IndexedDB) is kept in a canonical store under
 * userData/extension-data/<id>/, seeded into each storage
 * partition before the extension loads there and harvested back
 * when a partition goes away (temp expiry, secret wipe, section
 * deletion, quit). That is what lets extensions stay installed
 * and keep their settings in secret / temp mode even though
 * those partitions' site data is wiped: the extension and its
 * settings are persistent, the browsing traces are not.
 *
 * The registry (paradox-extensions.json) only records the id,
 * enabled flag, install time and source kind — never the path the
 * user picked, and no secrets. The manifest inside each copied
 * folder is the source of truth for name/version/etc.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const I18n = require('./i18n');
const PararelApi = require('./pararel-api');
const tr = I18n.t;

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 10000;
const EXT_ID_RE = /^[a-p]{32}$/;

/* Permissions whose APIs Electron does not provide (or only in
   part), so an extension relying on them — ad blockers using
   declarativeNetRequest / webRequestBlocking are the classic
   case — will load but not actually work. Surfaced in the UI as
   a short warning instead of a silent failure. */
const UNSUPPORTED_PERMISSIONS = {
  declarativeNetRequest: 'ui.blockAndModifyNetworkTrafficDeclarativeNetRequest',
  declarativeNetRequestWithHostAccess:
    'ui.blockAndModifyNetworkTrafficDeclarativeNetRequest',
  declarativeNetRequestFeedback:
    'ui.blockAndModifyNetworkTrafficDeclarativeNetRequest',
  webRequestBlocking: 'ui.blockAndModifyNetworkTrafficWebRequestBlocking',
  debugger: 'ui.debuggerDebugger',
  nativeMessaging: 'ui.nativeMessagingNativeMessaging',
  proxy: 'ui.proxySettingsProxy',
  vpnProvider: 'VPN（vpnProvider）',
  pageCapture: 'ui.pageCapturePageCapture',
  tabCapture: 'ui.tabCaptureTabCapture',
  desktopCapture: 'ui.screenCaptureDesktopCapture',
  browsingData: 'ui.clearBrowsingDataBrowsingData',
  history: 'ui.historyHistory',
  bookmarks: 'ui.bookmarksBookmarks',
  downloads: 'ui.downloadsDownloads',
  notifications: 'ui.notificationsNotifications'
};

/* Plain-Japanese labels for the pre-install confirmation screen.
   The raw permission name stays in parentheses so it can be
   checked against the manifest; unknown permissions are shown
   as-is rather than hidden. */
const PERMISSION_LABELS = {
  activeTab: 'ui.accessToTheCurrentTab',
  alarms: 'ui.timersAlarms',
  audio: 'ui.audioDevicesAudio',
  background: 'ui.runInTheBackgroundBackground',
  bluetooth: 'Bluetooth（bluetooth）',
  bookmarks: 'ui.readAndModifyBookmarks',
  browsingData: 'ui.clearBrowsingData',
  clipboardRead: 'ui.readTheClipboard',
  clipboardWrite: 'ui.writeToTheClipboard',
  contentSettings: 'ui.changeSiteSettingsContentSettings',
  contextMenus: 'ui.contextMenusContextMenus',
  cookies: 'ui.readAndModifyCookies',
  debugger: 'ui.debuggerDebugger',
  declarativeContent: 'ui.displayBasedOnPageContentDeclarativeContent',
  declarativeNetRequest: 'ui.blockAndModifyNetworkTraffic',
  declarativeNetRequestWithHostAccess: 'ui.blockAndModifyNetworkTraffic',
  declarativeNetRequestFeedback: 'ui.blockAndModifyNetworkTraffic',
  desktopCapture: 'ui.screenCapture',
  documentScan: 'ui.scannerDocumentScan',
  downloads: 'ui.manageDownloads',
  fontSettings: 'ui.fontSettingsFontSettings',
  gcm: 'ui.receivePushNotificationsGcm',
  geolocation: 'ui.location',
  history: 'ui.readAndModifyBrowsingHistory',
  hid: 'ui.hidDevicesHid',
  identity: 'ui.accountInformationIdentity',
  idle: 'ui.detectIdleStateIdle',
  management: 'ui.manageOtherExtensions',
  nativeMessaging: 'ui.communicateWithOtherProgramsOnThisPC',
  notifications: 'ui.showNotifications',
  offscreen: 'ui.runOffscreenPagesOffscreen',
  pageCapture: 'ui.pageCapture',
  power: 'ui.powerManagementPower',
  printerProvider: 'ui.printerIntegrationPrinterProvider',
  privacy: 'ui.changePrivacySettings',
  processes: 'ui.processInformationProcesses',
  proxy: 'ui.changeProxySettings',
  readingList: 'ui.readingListReadingList',
  scripting: 'ui.injectScriptsIntoPages',
  search: 'ui.useTheSearchEngineSearch',
  serial: 'ui.serialDevicesSerial',
  sessions: 'ui.recentlyClosedTabsAndSessions',
  sidePanel: 'ui.sidePanelSidePanel',
  storage: 'ui.storeExtensionData',
  tabCapture: 'ui.tabCapture',
  tabGroups: 'ui.tabGroupsTabGroups',
  tabs: 'ui.readTheTabListAndURLs',
  topSites: 'ui.frequentlyVisitedSitesTopSites',
  tts: 'ui.textToSpeechTts',
  unlimitedStorage: 'ui.unlimitedDataStorage',
  usb: 'ui.usbDevicesUsb',
  userScripts: 'ui.userScriptsUserScripts',
  vpnProvider: 'VPN（vpnProvider）',
  wallpaper: 'ui.changeWallpaperWallpaper',
  webAuthenticationProxy: 'ui.authenticationProxyWebAuthenticationProxy',
  webNavigation: 'ui.monitorPageNavigation',
  webRequest: 'ui.monitorNetworkTraffic',
  paradoxRead: 'ui.readParadoXTreesTabsAndSections',
  paradoxWrite: 'ui.navigateParadoXTreesAndManageTabsAndSections',
  paradoxLibrary: 'ui.readParadoXLibrary',
  paradoxBookmarks: 'ui.readParadoXBookmarks',
  paradoxDownloads: 'ui.readParadoXDownloads',
  paradoxPdfRead: 'ui.readPdfPagesOutlineMetadataAndText',
  paradoxPdfControl: 'ui.controlPdfPageZoomAndSearch',
  paradoxPdfWrite: 'ui.modifyPdfParagraphsAndAnnotations',
  /* Pararel API (window.pararel, a1.2): one independent
     permission per feature area, read/write split. */
  pararelTeleporterRead: 'pararelApi.perm.teleporterRead',
  pararelTeleporterWrite: 'pararelApi.perm.teleporterWrite',
  pararelNavigationRead: 'pararelApi.perm.navigationRead',
  pararelNavigationWrite: 'pararelApi.perm.navigationWrite',
  pararelTranslationRead: 'pararelApi.perm.translationRead',
  pararelTranslationWrite: 'pararelApi.perm.translationWrite',
  pararelAppearanceRead: 'pararelApi.perm.appearanceRead',
  pararelAppearanceWrite: 'pararelApi.perm.appearanceWrite',
  pararelLanguageRead: 'pararelApi.perm.languageRead',
  pararelLanguageWrite: 'pararelApi.perm.languageWrite',
  pararelSyncRead: 'pararelApi.perm.syncRead',
  pararelSyncControl: 'pararelApi.perm.syncControl',
  pararelUpdateRead: 'pararelApi.perm.updateRead',
  pararelUpdateControl: 'pararelApi.perm.updateControl',
  pararelShortcutsRead: 'pararelApi.perm.shortcutsRead',
  pararelShortcutsWrite: 'pararelApi.perm.shortcutsWrite',
  pararelSummaryRead: 'pararelApi.perm.summaryRead',
  pararelSummaryWrite: 'pararelApi.perm.summaryWrite',
  pararelInheritanceRead: 'pararelApi.perm.inheritanceRead',
  pararelInheritanceWrite: 'pararelApi.perm.inheritanceWrite',
  pararelSectionTreeRead: 'pararelApi.perm.sectionTreeRead',
  pararelSectionTreeWrite: 'pararelApi.perm.sectionTreeWrite',
  pararelSectionSyncRead: 'pararelApi.perm.sectionSyncRead',
  pararelSectionSyncWrite: 'pararelApi.perm.sectionSyncWrite',
  webRequestBlocking: 'ui.blockAndModifyNetworkTraffic'
};

function permissionLabel(name) {
  const key = PERMISSION_LABELS[name];
  if (!key) return name;
  const label = tr(key);
  return label.includes('(') || label.includes('（')
    ? label
    : label +
      (I18n.getLanguage() === 'ja' ? '（' + name + '）' : ' (' + name + ')');
}

/* MV2 puts host match patterns in "permissions"; MV3 splits them
   into host_permissions. Both count as target sites, not as
   API permissions, on the confirmation screen. */
function isHostPattern(value) {
  return (
    typeof value === 'string' &&
    (value === '<all_urls>' || /^[a-z*][a-z0-9+.*-]*:\/\//i.test(value))
  );
}

function siteLabel(pattern) {
  if (pattern === '<all_urls>' || pattern === '*://*/*') {
    return tr('ui.allSites');
  }
  if (pattern === 'http://*/*') return tr('ui.allSitesHttpOnly');
  if (pattern === 'https://*/*') return tr('ui.allSitesHttpsOnly');
  if (pattern === 'file:///*' || pattern === 'file://*/*') {
    return tr('ui.allLocalFiles');
  }
  return pattern;
}

/* Confirmation-screen summary of a manifest: API permissions
   with plain labels, and every site the extension can touch
   (host_permissions + content_scripts matches + MV2 host
   patterns). Optional entries are flagged, not dropped. */
function permissionSummary(manifest) {
  const permissions = [];
  const sites = [];
  const addPermission = (name, optional) => {
    if (typeof name !== 'string' || !name) return;
    if (isHostPattern(name)) {
      addSite(name, optional);
      return;
    }
    const existing = permissions.find((p) => p.name === name);
    if (existing) {
      if (!optional) existing.optional = false;
      return;
    }
    permissions.push({ name, label: permissionLabel(name), optional });
  };
  const addSite = (pattern, optional) => {
    if (typeof pattern !== 'string' || !pattern) return;
    const label = siteLabel(pattern);
    const existing = sites.find((s) => s.label === label);
    if (existing) {
      if (!optional) existing.optional = false;
      return;
    }
    sites.push({ pattern, label, optional });
  };
  const list = (v) => (Array.isArray(v) ? v : []);
  for (const p of list(manifest.permissions)) addPermission(p, false);
  for (const p of list(manifest.optional_permissions)) {
    addPermission(p, true);
  }
  for (const p of list(manifest.host_permissions)) addSite(p, false);
  for (const p of list(manifest.optional_host_permissions)) {
    addSite(p, true);
  }
  for (const cs of list(manifest.content_scripts)) {
    if (!cs || typeof cs !== 'object') continue;
    for (const m of list(cs.matches)) addSite(m, false);
  }
  return { permissions, sites };
}

function fail(message) {
  const err = new Error(message);
  err.isExtensionError = true;
  return err;
}

/* Chrome extension id from the manifest "key" (base64 DER public
   key): first 16 bytes of its SHA-256, hex digits mapped to a-p.
   Without a key (typical for a folder/zip the user picked), the
   id is derived from the name + homepage so reinstalling or
   updating the same extension lands on the same id. */
function extensionIdForManifest(manifest, displayName) {
  let seed = null;
  if (manifest && typeof manifest.key === 'string' && manifest.key) {
    try {
      const der = Buffer.from(manifest.key, 'base64');
      if (der.length) seed = crypto.createHash('sha256').update(der).digest();
    } catch (_e) {
      /* fall through to the name seed */
    }
  }
  if (!seed) {
    const basis =
      'paradox-ext:' +
      String(displayName || '') +
      '\n' +
      String((manifest && manifest.homepage_url) || '');
    seed = crypto.createHash('sha256').update(basis, 'utf8').digest();
  }
  return [...seed.subarray(0, 16)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .replace(
      /[0-9a-f]/g,
      (c) => 'abcdefghijklmnop'['0123456789abcdef'.indexOf(c)]
    );
}

function isSafeRelPath(rel) {
  if (!rel || typeof rel !== 'string') return false;
  if (rel.includes('\0')) return false;
  const norm = rel.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) return false;
  return norm.split('/').every((part) => part !== '..');
}

function readManifest(dir) {
  const file = path.join(dir, 'manifest.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (_e) {
    throw fail(tr('ui.manifestJsonNotFound'));
  }
  let manifest;
  try {
    /* Chrome tolerates a BOM; JSON.parse does not. */
    manifest = JSON.parse(raw.replace(/^﻿/, ''));
  } catch (_e) {
    throw fail(tr('ui.couldnTReadManifestJsonInvalidJSON'));
  }
  return validateManifest(manifest);
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    throw fail(tr('ui.theContentsOfManifestJsonAreInvalid'));
  }
  const mv = manifest.manifest_version;
  if (mv !== 2 && mv !== 3) {
    throw fail(tr('ui.unsupportedManifestVersion') + String(mv));
  }
  if (typeof manifest.name !== 'string' || !manifest.name) {
    throw fail(tr('ui.manifestJsonIsMissingAName'));
  }
  if (typeof manifest.version !== 'string' || !manifest.version) {
    throw fail(tr('ui.manifestJsonIsMissingAVersion'));
  }
  return manifest;
}

/* "__MSG_appName__" -> _locales/<locale>/messages.json lookup,
   default_locale first, then ja / en. Unresolvable stays raw. */
function resolveMessage(dir, manifest, value) {
  if (typeof value !== 'string') return '';
  const m = /^__MSG_([A-Za-z0-9_@]+)__$/.exec(value);
  if (!m) return value;
  const locales = [manifest.default_locale, 'ja', 'en'].filter(
    (v, i, a) => v && a.indexOf(v) === i
  );
  for (const locale of locales) {
    try {
      const data = JSON.parse(
        fs.readFileSync(
          path.join(dir, '_locales', locale, 'messages.json'),
          'utf8'
        )
      );
      const entry = data[m[1]] || data[m[1].toLowerCase()];
      if (entry && typeof entry.message === 'string' && entry.message) {
        return entry.message;
      }
    } catch (_e) {
      /* try the next locale */
    }
  }
  return value;
}

function pickIconPath(manifest) {
  const action =
    manifest.action || manifest.browser_action || manifest.page_action || {};
  const candidates = [];
  const push = (v) => {
    if (typeof v === 'string') candidates.push(v);
    else if (v && typeof v === 'object') {
      const sizes = Object.keys(v).sort((a, b) => Number(a) - Number(b));
      /* Prefer 32-ish for the toolbar, else the largest. */
      const best =
        sizes.find((s) => Number(s) >= 32) || sizes[sizes.length - 1];
      if (best) candidates.push(v[best]);
    }
  };
  push(action.default_icon);
  push(manifest.icons);
  return candidates.find((c) => isSafeRelPath(c)) || null;
}

/* ParadoX API permissions an extension is granted: only the
   required "permissions" entries count. Optional permissions are
   shown on the confirmation screen but never granted (there is
   no runtime request flow), so they do not unlock the API. */
function paradoxPermissions(manifest) {
  const required = Array.isArray(manifest && manifest.permissions)
    ? manifest.permissions
    : [];
  return {
    read: required.includes('paradoxRead'),
    write: required.includes('paradoxWrite'),
    /* Pararel-PDF-viewer permissions are separate from the
       tree/tab ones and from each other: reading the document,
       driving the viewer, and modifying what it shows are
       three independent grants (none implies another). */
    /* Library / bookmarks / downloads are separate read-only
       areas (x1.0-xp1.1 spec): paradoxRead/Write do not imply
       them and they do not imply each other. */
    library: required.includes('paradoxLibrary'),
    bookmarks: required.includes('paradoxBookmarks'),
    downloads: required.includes('paradoxDownloads'),
    pdfRead: required.includes('paradoxPdfRead'),
    pdfControl: required.includes('paradoxPdfControl'),
    pdfWrite: required.includes('paradoxPdfWrite'),
    /* Pararel API permissions, nested so the ParadoX API
       grants above keep their exact shape. */
    pararel: PararelApi.grantedFromPermissions(required)
  };
}

function manifestInfo(dir, manifest) {
  const action =
    manifest.action || manifest.browser_action || manifest.page_action || {};
  const popup =
    typeof action.default_popup === 'string' &&
    isSafeRelPath(action.default_popup)
      ? action.default_popup
      : null;
  let options = null;
  if (
    typeof manifest.options_page === 'string' &&
    isSafeRelPath(manifest.options_page)
  ) {
    options = manifest.options_page;
  } else if (
    manifest.options_ui &&
    typeof manifest.options_ui.page === 'string' &&
    isSafeRelPath(manifest.options_ui.page)
  ) {
    options = manifest.options_ui.page;
  }
  const perms = [
    ...(Array.isArray(manifest.permissions) ? manifest.permissions : []),
    ...(Array.isArray(manifest.optional_permissions)
      ? manifest.optional_permissions
      : [])
  ];
  const warnings = [];
  for (const p of perms) {
    const labelKey = UNSUPPORTED_PERMISSIONS[p];
    const label = labelKey ? tr(labelKey) : null;
    if (label && !warnings.includes(label)) warnings.push(label);
  }
  const name = resolveMessage(dir, manifest, manifest.name);
  const summary = permissionSummary(manifest);
  const paradox = paradoxPermissions(manifest);
  return {
    name,
    version: manifest.version,
    description: resolveMessage(dir, manifest, manifest.description || ''),
    manifestVersion: manifest.manifest_version,
    popup,
    options,
    iconPath: pickIconPath(manifest),
    warnings,
    permissions: summary.permissions,
    sites: summary.sites,
    paradox
  };
}

/* ---------- zip / crx ---------- */

/* Minimal read-only zip extraction (store + deflate), enough for
   extension packages. Zip64 and encrypted entries are rejected
   with a reason instead of failing obscurely. Every entry name
   is checked so an archive cannot write outside the target. */
function extractZipBuffer(buf, destDir) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw fail(tr('ui.couldnTReadItAsAZipFile'));
  }
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 65536);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0)
    throw fail(tr('ui.couldnTReadItAsAZipFile.b2a519'));
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw fail(tr('ui.zip64FormatIsNotSupported'));
  }
  if (total > MAX_ENTRIES) throw fail(tr('ui.tooManyFiles'));
  let pos = cdOffset;
  let extracted = 0;
  fs.mkdirSync(destDir, { recursive: true });
  for (let n = 0; n < total; n++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw fail(tr('ui.theZipFileIsCorrupted'));
    }
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const rawSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/')) continue;
    if (!isSafeRelPath(name)) {
      throw fail(tr('ui.zipContainsAnInvalidPath') + name);
    }
    if (flags & 0x1) throw fail(tr('ui.encryptedZipFilesArenTSupported'));
    if (compSize === 0xffffffff || rawSize === 0xffffffff) {
      throw fail(tr('ui.zip64FormatIsNotSupported'));
    }
    extracted += rawSize;
    if (extracted > MAX_EXTRACTED_BYTES) {
      throw fail(tr('ui.theExtractedSizeIsTooLarge'));
    }
    if (
      localOffset + 30 > buf.length ||
      buf.readUInt32LE(localOffset) !== 0x04034b50
    ) {
      throw fail(tr('ui.theZipFileIsCorrupted'));
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) {
      try {
        data = zlib.inflateRawSync(comp);
      } catch (_e) {
        throw fail(tr('ui.failedToExtractTheZip') + name);
      }
    } else {
      throw fail(tr('ui.unsupportedZipCompressionMethodMethod') + method + tr('common.closeParen'));
    }
    if (data.length !== rawSize) {
      /* Some packers lie in the header; trust the actual bytes
         but keep the size cap honest. */
      if (data.length > MAX_EXTRACTED_BYTES) {
        throw fail(tr('ui.theExtractedSizeIsTooLarge'));
      }
    }
    const dest = path.join(destDir, ...name.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }
}

/* CRX2/CRX3 container -> the zip payload inside. Signatures are
   not verified (the user picked the file explicitly, same trust
   as an unpacked folder); the header is only skipped. */
function stripCrxHeader(buf) {
  if (
    !Buffer.isBuffer(buf) ||
    buf.length < 16 ||
    buf.subarray(0, 4).toString('latin1') !== 'Cr24'
  ) {
    throw fail(tr('ui.couldnTReadItAsACRXFile'));
  }
  const version = buf.readUInt32LE(4);
  if (version === 3) {
    const headerSize = buf.readUInt32LE(8);
    const start = 12 + headerSize;
    if (start >= buf.length) throw fail(tr('ui.theCRXFileIsCorrupted'));
    return buf.subarray(start);
  }
  if (version === 2) {
    const pubKeyLen = buf.readUInt32LE(8);
    const sigLen = buf.readUInt32LE(12);
    const start = 16 + pubKeyLen + sigLen;
    if (start >= buf.length) throw fail(tr('ui.theCRXFileIsCorrupted'));
    return buf.subarray(start);
  }
  throw fail(tr('ui.unsupportedCRXVersion') + version);
}

/* ---------- install / registry ---------- */

function copyFolder(srcDir, destDir) {
  let total = 0;
  let count = 0;
  const walk = (src, dest) => {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const s = path.join(src, entry.name);
      const d = path.join(dest, entry.name);
      /* Symlinks are skipped, never followed: a picked folder
         must not pull files in from outside itself. */
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(s, d);
      else if (entry.isFile()) {
        count++;
        if (count > MAX_ENTRIES) throw fail(tr('ui.tooManyFiles'));
        total += fs.statSync(s).size;
        if (total > MAX_EXTRACTED_BYTES) {
          throw fail(tr('ui.folderIsTooLarge'));
        }
        fs.copyFileSync(s, d);
      }
    }
  };
  walk(srcDir, destDir);
}

/* If the package wraps everything in one top folder, use that
   folder as the extension root. */
function findManifestRoot(dir) {
  if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== '__MACOSX');
  if (entries.length === 1) {
    const inner = path.join(dir, entries[0].name);
    if (fs.existsSync(path.join(inner, 'manifest.json'))) return inner;
  }
  throw fail(tr('ui.manifestJsonNotFound'));
}

function registryFile(userDataDir) {
  return path.join(userDataDir, 'paradox-extensions.json');
}

function readRegistry(userDataDir) {
  try {
    const data = JSON.parse(fs.readFileSync(registryFile(userDataDir), 'utf8'));
    if (data && Array.isArray(data.extensions)) return data;
  } catch (_e) {
    /* fresh registry */
  }
  return { extensions: [] };
}

function writeRegistry(userDataDir, registry) {
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(
    registryFile(userDataDir),
    JSON.stringify(registry, null, 2),
    { mode: 0o600 }
  );
}

function extensionsRoot(userDataDir) {
  return path.join(userDataDir, 'extensions');
}

/* Two-phase install so the user confirms name / permissions /
   target sites before anything is enabled:
     prepareInstall  stage + validate only. Nothing lands in
                     extensions/<id>/, the registry is untouched,
                     and listInstalled does not see the staging dir.
     commitPrepared  swap the staged copy in (the old install
                     flow) and record it in the registry.
     discardPrepared delete the staged copy; cancel leaves no
                     files behind, zip/CRX extraction included. */
function prepareInstall(userDataDir, srcPath) {
  const root = extensionsRoot(userDataDir);
  fs.mkdirSync(root, { recursive: true });
  const staging = path.join(
    root,
    '.pending-' + crypto.randomBytes(6).toString('hex')
  );
  let sourceKind = 'folder';
  try {
    const stat = fs.statSync(srcPath);
    if (stat.isDirectory()) {
      copyFolder(srcPath, staging);
    } else if (stat.isFile()) {
      if (stat.size > MAX_ARCHIVE_BYTES) {
        throw fail(tr('ui.fileIsTooLargeLimit128MB'));
      }
      const buf = fs.readFileSync(srcPath);
      const isCrx =
        buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'Cr24';
      sourceKind = isCrx ? 'crx' : 'zip';
      extractZipBuffer(isCrx ? stripCrxHeader(buf) : buf, staging);
    } else {
      throw fail(tr('ui.pleaseChooseAFolderOrAZipCRX'));
    }
    const manifestRoot = findManifestRoot(staging);
    const manifest = readManifest(manifestRoot);
    const info = manifestInfo(manifestRoot, manifest);
    const id = extensionIdForManifest(manifest, info.name);
    const registry = readRegistry(userDataDir);
    return {
      userDataDir,
      stagingDir: staging,
      manifestRoot,
      info,
      id,
      source: sourceKind,
      isUpdate:
        registry.extensions.some((e) => e.id === id) ||
        fs.existsSync(path.join(root, id))
    };
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

function discardPrepared(prepared) {
  if (prepared && prepared.stagingDir) {
    fs.rmSync(prepared.stagingDir, { recursive: true, force: true });
  }
}

/* Drop staged copies a crash/quit left behind. Only the dot
   staging dirs; installed extensions and swap backups stay. */
function cleanupStalePending(userDataDir) {
  const root = extensionsRoot(userDataDir);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (_e) {
    return;
  }
  for (const e of entries) {
    if (
      e.isDirectory() &&
      (e.name.startsWith('.pending-') || e.name.startsWith('.staging-'))
    ) {
      fs.rmSync(path.join(root, e.name), { recursive: true, force: true });
    }
  }
}

function commitPrepared(userDataDir, prepared, opts) {
  if (
    !prepared ||
    prepared.userDataDir !== userDataDir ||
    !prepared.manifestRoot ||
    !fs.existsSync(path.join(prepared.manifestRoot, 'manifest.json'))
  ) {
    discardPrepared(prepared);
    throw fail(tr('ui.theStagedFileHasExpiredPleaseSelectIt'));
  }
  const root = extensionsRoot(userDataDir);
  const { info, id, source: sourceKind } = prepared;
  try {
    const dest = path.join(root, id);
    /* Let the caller unload a running copy of this id before its
       files are swapped (loaded files can be locked on Windows). */
    if (opts && typeof opts.onBeforeSwap === 'function') {
      opts.onBeforeSwap(id);
    }
    const registry = readRegistry(userDataDir);
    const prev = registry.extensions.find((e) => e.id === id);
    /* Swap: move the old copy aside, move the new one in, then
       drop the old. If the move-in fails, put the old back. */
    const backup = path.join(
      root,
      '.backup-' + crypto.randomBytes(6).toString('hex')
    );
    const hadDest = fs.existsSync(dest);
    if (hadDest) fs.renameSync(dest, backup);
    try {
      fs.renameSync(prepared.manifestRoot, dest);
    } catch (err) {
      if (hadDest && !fs.existsSync(dest)) {
        try {
          fs.renameSync(backup, dest);
        } catch (_e) {
          /* keep backup */
        }
      }
      throw err;
    }
    if (hadDest) fs.rmSync(backup, { recursive: true, force: true });
    const entry = {
      id,
      enabled: prev ? prev.enabled !== false : true,
      installedAt:
        prev && prev.installedAt ? prev.installedAt : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      source: sourceKind
    };
    registry.extensions = registry.extensions.filter((e) => e.id !== id);
    registry.extensions.push(entry);
    writeRegistry(userDataDir, registry);
    return { ...info, ...entry, dir: dest };
  } finally {
    discardPrepared(prepared);
  }
}

/* Install from a user-picked folder / .zip / .crx in one step
   (prepare + commit). The UI goes through the two phases
   separately so it can show the confirmation screen between. */
function installFromPath(userDataDir, srcPath, opts) {
  return commitPrepared(
    userDataDir,
    prepareInstall(userDataDir, srcPath),
    opts
  );
}

function listInstalled(userDataDir) {
  const root = extensionsRoot(userDataDir);
  const registry = readRegistry(userDataDir);
  const byId = new Map(registry.extensions.map((e) => [e.id, e]));
  const out = [];
  let dirs = [];
  try {
    dirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && EXT_ID_RE.test(e.name));
  } catch (_e) {
    /* none installed yet */
  }
  for (const d of dirs) {
    const dir = path.join(root, d.name);
    const reg = byId.get(d.name) || { id: d.name, enabled: true };
    try {
      const manifest = readManifest(dir);
      const info = manifestInfo(dir, manifest);
      out.push({
        ...info,
        id: d.name,
        enabled: reg.enabled !== false,
        installedAt: reg.installedAt || null,
        source: reg.source || null,
        dir,
        error: null
      });
    } catch (err) {
      out.push({
        id: d.name,
        name: d.name,
        version: '',
        description: '',
        manifestVersion: null,
        popup: null,
        options: null,
        iconPath: null,
        warnings: [],
        permissions: [],
        sites: [],
        paradox: { read: false, write: false, pdfRead: false, pdfControl: false, pdfWrite: false },
        enabled: false,
        installedAt: reg.installedAt || null,
        source: reg.source || null,
        dir,
        error: err && err.message ? err.message : tr('ui.couldnTLoad')
      });
    }
  }
  out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return out;
}

function setEnabled(userDataDir, id, enabled) {
  if (!EXT_ID_RE.test(String(id || ''))) throw fail(tr('ui.invalidExtensionID'));
  const registry = readRegistry(userDataDir);
  let entry = registry.extensions.find((e) => e.id === id);
  if (!entry) {
    entry = { id, installedAt: new Date().toISOString(), source: null };
    registry.extensions.push(entry);
  }
  entry.enabled = !!enabled;
  writeRegistry(userDataDir, registry);
  return entry;
}

function removeInstalled(userDataDir, id) {
  if (!EXT_ID_RE.test(String(id || ''))) throw fail(tr('ui.invalidExtensionID'));
  const dir = path.join(extensionsRoot(userDataDir), id);
  fs.rmSync(dir, { recursive: true, force: true });
  removeExtensionData(userDataDir, id);
  const registry = readRegistry(userDataDir);
  registry.extensions = registry.extensions.filter((e) => e.id !== id);
  writeRegistry(userDataDir, registry);
}

/* ---------- extension settings data (canonical store) ----------
   Chromium keeps an extension's chrome.storage.local under
   <partition>/Local Extension Settings/<electronId>/ (sync under
   Sync Extension Settings/, its IndexedDB under
   IndexedDB/chrome-extension_<electronId>_0.indexeddb.*).
   Those live inside each mode/section partition, so without
   help a temp tab's expiry or a secret wipe would take the
   settings with it, and a fresh partition would start with
   empty settings. The canonical store mirrors those paths
   under userData/extension-data/<ourId>/; main seeds a
   partition from it before loading and harvests back when the
   partition is torn down. Live changes in several partitions
   at once are not merged — the last harvest wins. The
   extension origin's localStorage shares a LevelDB with site
   origins and cannot be split out, so it is not carried over. */
function electronExtensionId(dir) {
  /* The id Electron/Chromium assigns: from the manifest key
     when present (same derivation as extensionIdForManifest),
     otherwise from the extension's absolute path. */
  try {
    const manifest = readManifest(dir);
    if (manifest && typeof manifest.key === 'string' && manifest.key) {
      return extensionIdForManifest(manifest, '');
    }
  } catch (_e) {
    /* fall through to the path derivation */
  }
  const seed = crypto.createHash('sha256').update(String(dir), 'utf8').digest();
  return [...seed.subarray(0, 16)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .replace(
      /[0-9a-f]/g,
      (c) => 'abcdefghijklmnop'['0123456789abcdef'.indexOf(c)]
    );
}

function extensionDataRelPaths(electronId) {
  return [
    path.join('Local Extension Settings', electronId),
    path.join('Sync Extension Settings', electronId),
    path.join(
      'IndexedDB',
      'chrome-extension_' + electronId + '_0.indexeddb.leveldb'
    ),
    path.join(
      'IndexedDB',
      'chrome-extension_' + electronId + '_0.indexeddb.blob'
    )
  ];
}

function extensionDataRoot(userDataDir) {
  return path.join(userDataDir, 'extension-data');
}

function partitionDir(userDataDir, partition) {
  const name = String(partition || '').replace(/^persist:/, '');
  if (!/^[\w-]+$/.test(name)) return null;
  return path.join(userDataDir, 'Partitions', name);
}

function copyTree(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (s) => path.basename(s) !== 'LOCK'
  });
}

/* Before loading into a partition: seed any settings the
   partition does not have yet from the canonical store, or —
   when the store is still empty but the partition already has
   settings (installed before this store existed) — harvest
   them into the store so other modes can pick them up. */
function syncExtensionDataOnLoad(userDataDir, partition, id, electronId) {
  if (
    !EXT_ID_RE.test(String(id || '')) ||
    !EXT_ID_RE.test(String(electronId || ''))
  )
    return;
  const partDir = partitionDir(userDataDir, partition);
  if (!partDir) return;
  const canon = path.join(extensionDataRoot(userDataDir), id);
  const rels = extensionDataRelPaths(electronId);
  const canonHas = rels.some((rel) => fs.existsSync(path.join(canon, rel)));
  if (!canonHas) {
    harvestExtensionData(userDataDir, partition, id, electronId);
    return;
  }
  for (const rel of rels) {
    const src = path.join(canon, rel);
    const dst = path.join(partDir, rel);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try {
        copyTree(src, dst);
      } catch (_e) {
        /* best effort */
      }
    }
  }
}

/* Copy a partition's settings for one extension into the
   canonical store, replacing what was there. No-op when the
   partition holds nothing for the extension. */
function harvestExtensionData(userDataDir, partition, id, electronId) {
  if (
    !EXT_ID_RE.test(String(id || '')) ||
    !EXT_ID_RE.test(String(electronId || ''))
  )
    return false;
  const partDir = partitionDir(userDataDir, partition);
  if (!partDir) return false;
  const rels = extensionDataRelPaths(electronId).filter((rel) =>
    fs.existsSync(path.join(partDir, rel))
  );
  if (!rels.length) return false;
  const root = extensionDataRoot(userDataDir);
  const canon = path.join(root, id);
  const staging = path.join(root, '.harvest-' + id);
  try {
    fs.rmSync(staging, { recursive: true, force: true });
    for (const rel of rels) {
      copyTree(path.join(partDir, rel), path.join(staging, rel));
    }
    fs.rmSync(canon, { recursive: true, force: true });
    fs.renameSync(staging, canon);
    return true;
  } catch (_e) {
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch (_e2) {
      /* ignore */
    }
    return false;
  }
}

function removeExtensionData(userDataDir, id) {
  if (!EXT_ID_RE.test(String(id || ''))) return;
  fs.rmSync(path.join(extensionDataRoot(userDataDir), id), {
    recursive: true,
    force: true
  });
}

module.exports = {
  EXT_ID_RE,
  UNSUPPORTED_PERMISSIONS,
  extensionIdForManifest,
  isSafeRelPath,
  validateManifest,
  readManifest,
  manifestInfo,
  extractZipBuffer,
  stripCrxHeader,
  permissionSummary,
  paradoxPermissions,
  prepareInstall,
  commitPrepared,
  discardPrepared,
  cleanupStalePending,
  installFromPath,
  listInstalled,
  setEnabled,
  removeInstalled,
  extensionsRoot,
  readRegistry,
  electronExtensionId,
  extensionDataRelPaths,
  extensionDataRoot,
  syncExtensionDataOnLoad,
  harvestExtensionData,
  removeExtensionData
};

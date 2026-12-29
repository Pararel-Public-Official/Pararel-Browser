'use strict';
(function () {
/* Pararel API (window.pararel) — the public extension surface
   for Pararel-only features, separate from the ParadoX API
   (window.paradox). This module is pure: it defines the shape
   (method -> permission), the a1.2 version, and argument
   validation shared by main / renderer / tests. It never
   touches Electron.

   Version a1.2 (a1.1 + inheritance / section tree / per-section
   sync): the shape
   (namespaces, method names, argument
   and result fields, permission names) is fixed for the whole
   a1.x line; only the insides may change (minor bump a1.1,
   a1.2, ...). Changing the shape — removing or renaming a
   method/field/permission, or changing a field's meaning —
   is a major bump (a2.0). Adding a new method or a new
   optional field is a minor bump. Extensions check
   pararel.apiVersion / pararel.version() before calling.

   Permissions are per feature and independent: none implies
   another, and reading does not imply writing (or the
   reverse). Only required manifest "permissions" entries
   count, exactly like the ParadoX API permissions. */

const API_VERSION = 'a1.2';
const API_MAJOR = 1;
const API_MINOR = 2;

/* Manifest permission name -> granted-object key. */
const PERMISSIONS = {
  pararelTeleporterRead: 'teleporterRead',
  pararelTeleporterWrite: 'teleporterWrite',
  pararelNavigationRead: 'navigationRead',
  pararelNavigationWrite: 'navigationWrite',
  pararelTranslationRead: 'translationRead',
  pararelTranslationWrite: 'translationWrite',
  pararelAppearanceRead: 'appearanceRead',
  pararelAppearanceWrite: 'appearanceWrite',
  pararelLanguageRead: 'languageRead',
  pararelLanguageWrite: 'languageWrite',
  pararelSyncRead: 'syncRead',
  pararelSyncControl: 'syncControl',
  pararelUpdateRead: 'updateRead',
  pararelUpdateControl: 'updateControl',
  pararelShortcutsRead: 'shortcutsRead',
  pararelShortcutsWrite: 'shortcutsWrite',
  pararelSummaryRead: 'summaryRead',
  pararelSummaryWrite: 'summaryWrite',
  /* a1.2: inheritance / section tree / per-section sync. */
  pararelInheritanceRead: 'inheritanceRead',
  pararelInheritanceWrite: 'inheritanceWrite',
  pararelSectionTreeRead: 'sectionTreeRead',
  pararelSectionTreeWrite: 'sectionTreeWrite',
  pararelSectionSyncRead: 'sectionSyncRead',
  pararelSectionSyncWrite: 'sectionSyncWrite'
};

/* Method -> granted-object key, or null for no permission.
   Method names are internal routing names; the public shape
   is window.pararel.<namespace>.<method> (see
   src/PARAREL_API.md and src/preload-extension.js). */
const METHODS = {
  'pararel.version': null,
  'pararel.teleporter.list': 'teleporterRead',
  'pararel.teleporter.get': 'teleporterRead',
  'pararel.teleporter.create': 'teleporterWrite',
  'pararel.teleporter.update': 'teleporterWrite',
  'pararel.teleporter.remove': 'teleporterWrite',
  'pararel.teleporter.jump': 'teleporterWrite',
  'pararel.navigation.listModes': 'navigationRead',
  'pararel.navigation.get': 'navigationRead',
  'pararel.navigation.set': 'navigationWrite',
  'pararel.translation.getSettings': 'translationRead',
  'pararel.translation.setSettings': 'translationWrite',
  'pararel.translation.translateText': 'translationWrite',
  'pararel.translation.translatePage': 'translationWrite',
  'pararel.translation.restorePage': 'translationWrite',
  'pararel.appearance.get': 'appearanceRead',
  'pararel.appearance.listBackgrounds': 'appearanceRead',
  'pararel.appearance.set': 'appearanceWrite',
  'pararel.language.current': 'languageRead',
  'pararel.language.list': 'languageRead',
  'pararel.language.set': 'languageWrite',
  'pararel.language.reload': 'languageWrite',
  'pararel.sync.status': 'syncRead',
  'pararel.sync.now': 'syncControl',
  'pararel.update.status': 'updateRead',
  'pararel.update.check': 'updateControl',
  'pararel.update.download': 'updateControl',
  'pararel.update.apply': 'updateControl',
  'pararel.update.rollback': 'updateControl',
  'pararel.shortcuts.list': 'shortcutsRead',
  'pararel.shortcuts.set': 'shortcutsWrite',
  'pararel.shortcuts.reset': 'shortcutsWrite',
  /* a1.1: extractive summary. Reading a summary reads page
     content, so it is the read grant; opening the panel,
     jumping to a source sentence and changing summary
     settings are the write (control) grant. Neither implies
     the other. */
  'pararel.summary.getSettings': 'summaryRead',
  'pararel.summary.summarizePage': 'summaryRead',
  'pararel.summary.summarizeText': 'summaryRead',
  'pararel.summary.setSettings': 'summaryWrite',
  'pararel.summary.open': 'summaryWrite',
  'pararel.summary.jump': 'summaryWrite',
  'pararel.summary.close': 'summaryWrite',
  /* a1.2: enclose-and-detach inheritance, section/tab trees,
     per-section sync. Reading the tree does not imply changing
     it; detaching does not imply reparenting. */
  'pararel.inheritance.get': 'inheritanceRead',
  'pararel.inheritance.detach': 'inheritanceWrite',
  'pararel.inheritance.createChildSection': 'inheritanceWrite',
  'pararel.sectionTree.list': 'sectionTreeRead',
  'pararel.sectionTree.setParent': 'sectionTreeWrite',
  'pararel.tabTree.list': 'sectionTreeRead',
  'pararel.tabTree.setParent': 'sectionTreeWrite',
  'pararel.sectionSync.list': 'sectionSyncRead',
  'pararel.sectionSync.set': 'sectionSyncWrite'
};

/* History exploration modes (settings.navHoverMode values).
   The public ids are the settings values themselves so an
   extension can round-trip navigation.get() -> set(). */
const NAVIGATION_MODES = [
  'cascade',
  'hoverclick',
  'hoverclick-vertical',
  'hoverclick-cascade-layout',
  'hoverclick-tree-view',
  'gravity'
];

const UI_STYLES = ['pararel', 'rainbow'];
const THEMES = ['light', 'dark'];
const COLOR_THEMES = ['violet', 'ocean', 'forest', 'sunset', 'mono'];
const BACKGROUND_TARGETS = ['chrome', 'home'];
const ANCESTOR_COUNTS = [0, 1, 2, 3, 4, 5];
const SUMMARY_COUNTS = [3, 4, 5, 8];

function permissionForMethod(method) {
  return Object.prototype.hasOwnProperty.call(METHODS, method)
    ? METHODS[method]
    : undefined;
}

function grantedFromPermissions(permissions) {
  const required = Array.isArray(permissions) ? permissions : [];
  const granted = {};
  for (const [name, key] of Object.entries(PERMISSIONS)) {
    granted[key] = required.includes(name);
  }
  return granted;
}

/* Manifest name for a granted-object key (for error text). */
function permissionNameForKey(key) {
  for (const [name, k] of Object.entries(PERMISSIONS)) {
    if (k === key) return name;
  }
  return key;
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function cleanString(v, max) {
  return typeof v === 'string' ? v.slice(0, max || 500) : '';
}

function cleanColor(v) {
  return /^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v) : null;
}

/* Validate an appearance.set patch. Returns {patch} with only
   known, valid fields, or {error: '<field>'} for the first
   invalid known field. Unknown fields are ignored (a1.x
   forward compatibility), never applied. */
function validateAppearancePatch(args) {
  if (!isPlainObject(args)) return { error: 'patch' };
  const patch = {};
  if ('uiStyle' in args) {
    if (!UI_STYLES.includes(args.uiStyle)) return { error: 'uiStyle' };
    patch.uiStyle = args.uiStyle;
  }
  if ('theme' in args) {
    if (!THEMES.includes(args.theme)) return { error: 'theme' };
    patch.theme = args.theme;
  }
  if ('colorTheme' in args) {
    if (!COLOR_THEMES.includes(args.colorTheme)) {
      return { error: 'colorTheme' };
    }
    patch.colorTheme = args.colorTheme;
  }
  if ('backgroundBlur' in args) {
    if (typeof args.backgroundBlur !== 'boolean') {
      return { error: 'backgroundBlur' };
    }
    patch.backgroundBlur = args.backgroundBlur;
  }
  if ('background' in args) {
    const bg = args.background;
    if (!isPlainObject(bg) || !BACKGROUND_TARGETS.includes(bg.target)) {
      return { error: 'background.target' };
    }
    if (bg.presetId !== null && typeof bg.presetId !== 'string') {
      return { error: 'background.presetId' };
    }
    patch.background = {
      target: bg.target,
      presetId: bg.presetId ? cleanString(bg.presetId, 200) : null
    };
  }
  return { patch };
}

function validateNavigationPatch(args) {
  if (!isPlainObject(args)) return { error: 'patch' };
  const patch = {};
  if ('mode' in args) {
    if (!NAVIGATION_MODES.includes(args.mode)) return { error: 'mode' };
    patch.mode = args.mode;
  }
  if ('ancestorCount' in args) {
    if (!ANCESTOR_COUNTS.includes(args.ancestorCount)) {
      return { error: 'ancestorCount' };
    }
    patch.ancestorCount = args.ancestorCount;
  }
  return { patch };
}

function validateTranslationPatch(args) {
  if (!isPlainObject(args)) return { error: 'patch' };
  const patch = {};
  if ('auto' in args) {
    if (typeof args.auto !== 'boolean') return { error: 'auto' };
    patch.auto = args.auto;
  }
  if ('target' in args) {
    if (
      typeof args.target !== 'string' ||
      (args.target !== '' &&
        !/^[A-Za-z]{2,3}(-[A-Za-z0-9]+)*$/.test(args.target))
    ) {
      return { error: 'target' };
    }
    patch.target = args.target;
  }
  if ('pdfViewer' in args) {
    if (!['pararel', 'builtin'].includes(args.pdfViewer)) {
      return { error: 'pdfViewer' };
    }
    patch.pdfViewer = args.pdfViewer;
  }
  if ('excludedSites' in args) {
    if (!Array.isArray(args.excludedSites)) {
      return { error: 'excludedSites' };
    }
    patch.excludedSites = args.excludedSites
      .filter((h) => typeof h === 'string')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 100);
  }
  return { patch };
}

function validateSummaryPatch(args) {
  if (!isPlainObject(args)) return { error: 'patch' };
  const patch = {};
  if ('count' in args) {
    if (!SUMMARY_COUNTS.includes(args.count)) return { error: 'count' };
    patch.count = args.count;
  }
  if ('showTranslation' in args) {
    if (typeof args.showTranslation !== 'boolean') {
      return { error: 'showTranslation' };
    }
    patch.showTranslation = args.showTranslation;
  }
  return { patch };
}

/* A shortcut combo in the stored form ("ctrl+shift+t", "tab",
   "alt+t"); '' unbinds. Mirrors logic.effectiveShortcuts. */
function isValidCombo(combo) {
  return (
    typeof combo === 'string' &&
    combo.length <= 40 &&
    (combo === '' || /^[a-z0-9+=.,\/\\[\];'` -]+$/.test(combo))
  );
}

function parseApiVersion(value) {
  const m = /^a(\d+)\.(\d+)$/.exec(String(value || '').trim());
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/* True when an extension written for `wanted` (e.g. "a1.0")
   can run against this API: same major, minor at least the
   wanted one. */
function apiCompatible(wanted) {
  const w = parseApiVersion(wanted);
  if (!w) return false;
  return w.major === API_MAJOR && API_MINOR >= w.minor;
}

const PararelApiShape = {
  API_VERSION,
  API_MAJOR,
  API_MINOR,
  PERMISSIONS,
  METHODS,
  NAVIGATION_MODES,
  UI_STYLES,
  THEMES,
  COLOR_THEMES,
  BACKGROUND_TARGETS,
  ANCESTOR_COUNTS,
  SUMMARY_COUNTS,
  permissionForMethod,
  grantedFromPermissions,
  permissionNameForKey,
  isPlainObject,
  cleanString,
  cleanColor,
  validateAppearancePatch,
  validateNavigationPatch,
  validateTranslationPatch,
  validateSummaryPatch,
  isValidCombo,
  parseApiVersion,
  apiCompatible
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = PararelApiShape;
}
if (typeof window !== 'undefined') {
  window.PararelApiShape = PararelApiShape;
}
})();

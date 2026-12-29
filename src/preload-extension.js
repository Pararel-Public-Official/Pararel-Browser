'use strict';
/* Preload for extension pages (popup / options) opened by
   ParadoX. Exposes window.paradox — the ParadoX API for
   extensions — only on the page of the extension this window
   was opened for. The main process re-checks the caller and the
   manifest permissions (paradoxRead / paradoxWrite) on every
   call, and scopes data to the mode the page was opened from,
   so this bridge alone grants nothing. window.pararel is the
   Pararel API (a1.2) for Pararel-only features, with its own
   per-feature permissions; see src/PARAREL_API.md. */
const { contextBridge, ipcRenderer } = require('electron');

const argValue = (name) => {
  const arg = process.argv.find((a) => a.startsWith(name + '='));
  return arg ? arg.slice(name.length + 1) : '';
};
const electronId = argValue('--paradox-ext-electron-id');

const isOwnPage = (() => {
  try {
    return (
      location.protocol === 'chrome-extension:' &&
      electronId &&
      location.hostname === electronId
    );
  } catch (_e) {
    return false;
  }
})();

if (isOwnPage) {
  const call = async (method, args) => {
    const res = await ipcRenderer.invoke('paradox:ext-api', method, args || {});
    if (!res || !res.ok) {
      throw new Error((res && res.error) || 'ParadoX API error');
    }
    return res.result;
  };
  contextBridge.exposeInMainWorld('paradox', {
    version: () => call('version'),
    tabs: {
      list: () => call('tabs.list'),
      current: () => call('tabs.current'),
      open: (url, opts) => call('tabs.open', { url, ...(opts || {}) }),
      activate: (tabId) => call('tabs.activate', { tabId }),
      close: (tabId) => call('tabs.close', { tabId })
    },
    tree: {
      get: (tabId) => call('tree.get', { tabId }),
      jump: (tabId, nodeId) => call('tree.jump', { tabId, nodeId })
    },
    sections: {
      list: () => call('sections.list'),
      activate: (sectionId) => call('sections.activate', { sectionId })
    },
    /* x1.0-xp1.1: library (paradoxLibrary) and the event queue
       (per-type permissions: paradoxLibrary / paradoxBookmarks /
       paradoxDownloads / paradoxRead). */
    library: {
      list: (opts) => call('library.list', { ...(opts || {}) })
    },
    events: {
      poll: (opts) => call('events.poll', { ...(opts || {}) })
    },
    /* Pararel-PDF-viewer. Three independent permissions:
       paradoxPdfRead / paradoxPdfControl / paradoxPdfWrite.
       tabId may be omitted for the tab the page opened from. */
    pdf: {
      info: (tabId) => call('pdf.info', { tabId }),
      metadata: (tabId) => call('pdf.metadata', { tabId }),
      outline: (tabId) => call('pdf.outline', { tabId }),
      text: (tabId, opts) => call('pdf.text', { tabId, ...(opts || {}) }),
      goToPage: (tabId, page) => call('pdf.goToPage', { tabId, page }),
      setZoom: (tabId, zoom) => call('pdf.setZoom', { tabId, zoom }),
      find: (tabId, query) => call('pdf.find', { tabId, query }),
      replaceParagraph: (tabId, paragraphId, text) =>
        call('pdf.replaceParagraph', { tabId, paragraphId, text }),
      addAnnotation: (tabId, annotation) =>
        call('pdf.addAnnotation', { tabId, ...(annotation || {}) }),
      removeAnnotation: (tabId, id) =>
        call('pdf.removeAnnotation', { tabId, id }),
      clearAnnotations: (tabId, opts) =>
        call('pdf.clearAnnotations', { tabId, ...(opts || {}) })
    }
  });
  /* Pararel API a1.2. apiVersion is a plain value so an
     extension can branch synchronously; version() also
     returns the app / ParadoX API versions and the mode.
     Every other call is permission-checked in main. */
  contextBridge.exposeInMainWorld('pararel', {
    apiVersion: 'a1.2',
    version: () => call('pararel.version'),
    teleporter: {
      list: () => call('pararel.teleporter.list'),
      get: (id) => call('pararel.teleporter.get', { id }),
      create: (opts) => call('pararel.teleporter.create', { ...(opts || {}) }),
      update: (id, patch) =>
        call('pararel.teleporter.update', { id, ...(patch || {}) }),
      remove: (id) => call('pararel.teleporter.remove', { id }),
      jump: (id, opts) =>
        call('pararel.teleporter.jump', { id, ...(opts || {}) })
    },
    navigation: {
      listModes: () => call('pararel.navigation.listModes'),
      get: () => call('pararel.navigation.get'),
      set: (patch) => call('pararel.navigation.set', { ...(patch || {}) })
    },
    translation: {
      getSettings: () => call('pararel.translation.getSettings'),
      setSettings: (patch) =>
        call('pararel.translation.setSettings', { ...(patch || {}) }),
      translateText: (text, opts) =>
        call('pararel.translation.translateText', { text, ...(opts || {}) }),
      translatePage: (opts) =>
        call('pararel.translation.translatePage', { ...(opts || {}) }),
      restorePage: (opts) =>
        call('pararel.translation.restorePage', { ...(opts || {}) })
    },
    appearance: {
      get: () => call('pararel.appearance.get'),
      listBackgrounds: () => call('pararel.appearance.listBackgrounds'),
      set: (patch) => call('pararel.appearance.set', { ...(patch || {}) })
    },
    language: {
      current: () => call('pararel.language.current'),
      list: () => call('pararel.language.list'),
      set: (code) => call('pararel.language.set', { code }),
      reload: () => call('pararel.language.reload')
    },
    sync: {
      status: () => call('pararel.sync.status'),
      now: () => call('pararel.sync.now')
    },
    update: {
      status: () => call('pararel.update.status'),
      check: () => call('pararel.update.check'),
      download: () => call('pararel.update.download'),
      apply: () => call('pararel.update.apply'),
      rollback: () => call('pararel.update.rollback')
    },
    shortcuts: {
      list: () => call('pararel.shortcuts.list'),
      set: (action, combo) => call('pararel.shortcuts.set', { action, combo }),
      reset: (action) => call('pararel.shortcuts.reset', { action })
    },
    /* a1.1: extractive summary (on-device, no LLM). */
    summary: {
      getSettings: () => call('pararel.summary.getSettings'),
      setSettings: (patch) =>
        call('pararel.summary.setSettings', { ...(patch || {}) }),
      summarizePage: (opts) =>
        call('pararel.summary.summarizePage', { ...(opts || {}) }),
      summarizeText: (text, opts) =>
        call('pararel.summary.summarizeText', { text, ...(opts || {}) }),
      open: (opts) => call('pararel.summary.open', { ...(opts || {}) }),
      jump: (sentence, opts) =>
        call('pararel.summary.jump', { sentence, ...(opts || {}) }),
      close: () => call('pararel.summary.close')
    },
    /* a1.2: inheritance, section/tab trees, per-section sync. */
    inheritance: {
      get: (opts) => call('pararel.inheritance.get', { ...(opts || {}) }),
      detach: (opts) =>
        call('pararel.inheritance.detach', { ...(opts || {}) }),
      createChildSection: (opts) =>
        call('pararel.inheritance.createChildSection', { ...(opts || {}) })
    },
    sectionTree: {
      list: () => call('pararel.sectionTree.list'),
      setParent: (sectionId, parentId) =>
        call('pararel.sectionTree.setParent', { sectionId, parentId })
    },
    tabTree: {
      list: () => call('pararel.tabTree.list'),
      setParent: (tabId, parentTabId) =>
        call('pararel.tabTree.setParent', { tabId, parentTabId })
    },
    sectionSync: {
      list: () => call('pararel.sectionSync.list'),
      set: (sectionId, enabled) =>
        call('pararel.sectionSync.set', { sectionId, enabled })
    }
  });
}

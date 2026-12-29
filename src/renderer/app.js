'use strict';
/* ParadoX renderer: owns app state (tabs, worldlines, sections, bookmarks,
   library). The main process owns the actual WebContentsViews. */
const L = window.ParadoxLogic;
const Ai = window.ParadoxAi;
const I18n = window.PararelI18n;
const PApi = window.PararelApiShape;
const tr = (key, params) => I18n.t(key, params);
const api = window.paradox;
/* Windows renders in software (GPU hang workaround in main.js), so the
   stylesheet lightens the frosted-glass blur there. */
document.documentElement.classList.add(
  'platform-' + (api.platform || 'unknown')
);
const HOME = 'paradox://home';
/* Frosted-glass tiles: a thin tint film over the blurred wallpaper.
   The tint is the site's icon colour (sampled from its favicon when the
   bookmark is saved); well-known sites and a violet/blue palette are
   the fallbacks for bookmarks saved before colours were recorded. */
const TILE_TINTS = [
  [139, 92, 246],
  [59, 130, 246],
  [168, 85, 247],
  [99, 102, 241],
  [14, 165, 233],
  [167, 139, 250],
  [96, 165, 250],
  [217, 70, 239]
];
const SITE_COLORS = [
  [/archlinux/, [23, 147, 209]],
  [/wikipedia|wikimedia/, [120, 128, 145]],
  [/github/, [110, 118, 160]],
  [/youtube|youtu\.be/, [230, 60, 60]],
  [/pixiv/, [0, 150, 250]],
  [/(^|[/.])x\.com|twitter/, [90, 100, 130]],
  [/google/, [66, 133, 244]],
  [/amazon/, [255, 153, 0]],
  [/nicovideo|niconico/, [80, 90, 120]],
  [/steam/, [42, 110, 180]],
  [/line\.me/, [6, 199, 85]],
  [/discord\.com/, [88, 101, 242]],
  [/slack\.com/, [97, 31, 105]],
  [/telegram\.org/, [42, 171, 238]],
  [/whatsapp\.com/, [37, 211, 102]],
  [/instagram\.com/, [214, 41, 118]]
];

const $ = (sel) => document.querySelector(sel);

let state = null;
let searchMode = 'AND';
let heldDigits = ''; // digits currently held down (for temp-tab retention)
const heldKeys = new Set();
let suppressNav = new Map(); // tabId -> expected url of our own load
let chainUntil = new Map(); // tabId -> time until redirects continue this chain
const PANEL_IDS = [
  'worldline-panel',
  'menu-panel',
  'dialog',
  'search-panel',
  'section-panel',
  'tab-menu-panel',
  'widget-menu-panel',
  'settings-panel',
  'ai-panel',
  'summary-panel'
];
/* The widget gallery is a dedicated screen over the home area. */
let widgetGalleryOpen = false;
let splashOpen = false; // startup motion overlay (first launch of the day)
let onboardingOpen = false; // setup wizard overlay (full-screen, modal)
let widgetMenuTarget = null; // {kind: 'widget'|'bookmark', id}
/* Context each open panel was rendered for. render() compares these
   against the current state and refreshes (or closes) a panel whose
   contents would otherwise go stale — e.g. the section list must
   follow a mode switch made while it is open. */
let panelContext = {};
let tabMenuContext = null;
const closedTabs = []; // Ctrl+Shift+T restore stack (secret excluded)
/* Collapsed tree branches, per tab, for this session only. */
const collapsedByTab = new Map(); // tabId -> Set<nodeId>
/* Favicons: normal mode keeps a persistent per-origin cache in
   state.favicons ({origin: {data, updatedAt, lastUsedAt}}, data
   null = site has no usable icon). Secret / temp icons live only
   in this in-memory map, keyed mode|origin, and are never saved.
   faviconPending dedupes fetches so one origin is fetched once. */
const sessionFavicons = new Map();
const faviconPending = new Set();
/* Installed Chrome extensions (metadata from the main process).
   They load in every mode, so their toolbar buttons always
   show. */
let extensionsCache = [];
/* Token of a staged extension install waiting on the
   confirmation screen; closing the dialog any other way
   cancels it (the staged copy is discarded in main). */
let pendingExtToken = null;

function cancelPendingExtInstall() {
  if (!pendingExtToken) return;
  const token = pendingExtToken;
  pendingExtToken = null;
  api.extInstallCancel(token).catch(() => {});
}

async function refreshExtensions() {
  try {
    extensionsCache = await api.extList();
  } catch (_e) {
    extensionsCache = [];
  }
  renderExtActions();
  return extensionsCache;
}

function renderExtActions() {
  const box = $('#ext-actions');
  if (!box) return;
  box.innerHTML = '';
  const tab = state ? activeTab() : null;
  box.hidden = !tab;
  if (box.hidden) return;
  for (const ext of extensionsCache) {
    if (!ext.enabled || ext.error || (!ext.popup && !ext.options)) {
      continue;
    }
    const b = el('button', 'icon-btn ext-action-btn');
    b.title = ext.name;
    if (ext.icon) {
      const img = document.createElement('img');
      img.src = ext.icon;
      img.alt = '';
      b.appendChild(img);
    } else {
      b.appendChild(icon('puzzle'));
    }
    b.onclick = async () => {
      const cur = activeTab();
      const res = await api.extOpen(
        ext.id,
        ext.popup ? 'popup' : 'options',
        cur ? viewTab(cur) : null
      );
      if (!res.ok) showToast(ext.name + '：' + res.error);
    };
    box.appendChild(b);
  }
}

function faviconFor(tab, url) {
  const origin = L.originOfUrl(url);
  if (!origin || !tab) return null;
  if (tab.mode === 'normal') {
    const entry = state.favicons && state.favicons[origin];
    return entry ? entry.data : null;
  }
  return sessionFavicons.get(tab.mode + '|' + origin) || null;
}

/* Ask the main process for this tab's current site icon, unless we
   already have a fresh one. Declared icon URLs come from
   page-favicon-updated; with none, main tries /favicon.ico. */
function ensureFavicon(tab, declaredUrls, isFallback) {
  if (!tab) return;
  const node = currentNode(tab);
  const origin = L.originOfUrl(node && node.url);
  if (!origin) return;
  /* No declared icons yet: page-favicon-updated usually follows
     navigation, so give it a moment before falling back to
     /favicon.ico — otherwise the fallback would win the cache
     slot over the icon the site actually declared. */
  if (!declaredUrls || !declaredUrls.length) {
    if (!isFallback) {
      setTimeout(() => {
        const t = tabById(tab.id);
        const n = t && currentNode(t);
        if (t && L.originOfUrl(n && n.url) === origin) {
          ensureFavicon(t, [], true);
        }
      }, 1500);
      return;
    }
  }
  requestFavicon(tab, origin, declaredUrls || [], null);
}

/* True when we already know this origin's icon (or that it has
   none) and it is still fresh, so no fetch is needed. */
function faviconKnown(tab, origin) {
  if (!tab || !origin) return true;
  if (tab.mode === 'normal') {
    const entry = state.favicons && state.favicons[origin];
    if (!entry) return false;
    if (Date.now() - (entry.updatedAt || 0) >= L.FAVICON_REFRESH_MS) {
      return false;
    }
    if (Date.now() - (entry.lastUsedAt || 0) > L.DAY_MS) {
      entry.lastUsedAt = Date.now();
      save();
    }
    return true;
  }
  return sessionFavicons.has(tab.mode + '|' + origin);
}

function requestFavicon(tab, origin, declaredUrls, targetUrl) {
  const mode = tab.mode;
  const key = mode + '|' + origin;
  if (faviconPending.has(key) || faviconKnown(tab, origin)) {
    return Promise.resolve();
  }
  faviconPending.add(key);
  return api
    .faviconFetch(tab.id, declaredUrls || [], targetUrl || undefined, viewTab(tab))
    .then((data) => {
      faviconPending.delete(key);
      /* Keep the icon under the mode it was fetched in, even if the
       tab moved modes meanwhile: a secret/temp fetch must never
       land in the persistent cache. */
      if (mode === 'normal') {
        if (!state.favicons) state.favicons = {};
        state.favicons[origin] = {
          data: data || null,
          updatedAt: Date.now(),
          lastUsedAt: Date.now()
        };
        L.pruneFaviconCache(state.favicons);
        save();
      } else {
        sessionFavicons.set(key, data || null);
      }
      renderTabs();
      if (!$('#worldline-panel').hidden) renderWorldline();
      /* Home shortcut discs pick the icon up as it arrives,
         unless a tile drag is in progress. */
      if (
        !$('#home').hidden &&
        !document.querySelector('#tiles .tile-dragging')
      ) {
        renderHome();
      }
    })
    .catch(() => {
      faviconPending.delete(key);
    });
}

/* Home shortcut tiles: show the site's real favicon even when the
   site has never been visited (seeded web apps, fresh bookmarks).
   Fetches are queued a few at a time so a home full of shortcuts
   does not fire dozens of page fetches at once; main resolves the
   declared icons from the page head, then /favicon.ico. */
const bookmarkFaviconQueue = [];
const bookmarkFaviconQueued = new Set();
let bookmarkFaviconActive = 0;
function ensureBookmarkFavicon(tab, url) {
  const origin = L.originOfUrl(url);
  if (!tab || !origin || faviconKnown(tab, origin)) return;
  const key = tab.mode + '|' + origin;
  if (faviconPending.has(key) || bookmarkFaviconQueued.has(key)) return;
  bookmarkFaviconQueued.add(key);
  bookmarkFaviconQueue.push({ tabId: tab.id, mode: tab.mode, origin, url });
  pumpBookmarkFavicons();
}
function pumpBookmarkFavicons() {
  while (bookmarkFaviconActive < 4 && bookmarkFaviconQueue.length) {
    const job = bookmarkFaviconQueue.shift();
    bookmarkFaviconQueued.delete(job.mode + '|' + job.origin);
    const tab = tabById(job.tabId);
    if (!tab || tab.mode !== job.mode) continue;
    bookmarkFaviconActive++;
    requestFavicon(tab, job.origin, [], job.url).finally(() => {
      bookmarkFaviconActive--;
      pumpBookmarkFavicons();
    });
  }
}

/* Site icon element: the cached favicon when there is one, else a
   letter tile in the site's tint (home gets the home mark). */
function siteIcon(tab, url, cls) {
  const wrap = el('span', cls || 'site-icon');
  wrap.setAttribute('aria-hidden', 'true');
  if (!url || url === HOME) {
    wrap.classList.add('site-icon-home');
    wrap.appendChild(icon('home'));
    return wrap;
  }
  const data = faviconFor(tab, url);
  if (data) {
    const img = document.createElement('img');
    img.src = data;
    img.alt = '';
    img.draggable = false;
    wrap.appendChild(img);
    return wrap;
  }
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch (_e) {}
  wrap.classList.add('site-icon-letter');
  const tint = tileTint({ url }, 0);
  wrap.style.background =
    'rgba(' + tint[0] + ',' + tint[1] + ',' + tint[2] + ',.55)';
  wrap.textContent = (host[0] || '?').toUpperCase();
  return wrap;
}

/* Official web versions of common messaging / social services,
   seeded once as ordinary bookmark tiles: deletable and
   reorderable like any other tile, and never re-added after the
   user removes them (state.seededWebApps). */
const WEB_APP_BOOKMARKS = [
  { title: 'Discord', url: 'https://discord.com/app' },
  { title: 'Slack', url: 'https://app.slack.com/' },
  { title: 'Telegram', url: 'https://web.telegram.org/' },
  { title: 'WhatsApp', url: 'https://web.whatsapp.com/' },
  { title: 'X', url: 'https://x.com/' },
  { title: 'Instagram', url: 'https://www.instagram.com/' }
];
function webAppBookmarks() {
  return WEB_APP_BOOKMARKS.map((b) => ({
    id: L.uid('bm'),
    title: b.title,
    url: b.url,
    wide: false
  }));
}

function defaultState() {
  const tab = makeTab('normal', 'main');
  return {
    version: 1,
    mode: 'normal',
    activeTabId: tab.id,
    /* Last active tab per mode. Switching modes only changes which
       mode's tab set is shown; a tab itself never moves modes. */
    activeTabByMode: { normal: tab.id, secret: null, temp: null },
    sections: {
      normal: [{ id: 'main', name: 'メイン', parentId: null, syncEnabled: true }],
      secret: [{ id: 'main', name: 'メイン' }],
      temp: [{ id: 'main', name: 'メイン' }]
    },
    activeSection: { normal: 'main', secret: 'main', temp: 'main' },
    tabs: [tab],
    ui: { worldlinePanel: null, splashDate: null },
    tileOrder: [], // shared bookmark+widget order (tile ids)
    bookmarks: [
      {
        id: L.uid('bm'),
        title: 'ArchWiki',
        url: 'https://wiki.archlinux.jp/',
        wide: true
      },
      {
        id: L.uid('bm'),
        title: 'Wikipedia',
        url: 'https://ja.wikipedia.org/',
        wide: false
      },
      ...webAppBookmarks()
    ],
    seededWebApps: true,
    favicons: {}, // origin -> {data, updatedAt, lastUsedAt} (normal only)
    searchHistory: [], // [{q, at}] internal suggest data only, not shown
    pageHistory: [], // [{url, title, at}] opened pages, normal mode only
    shortcuts: {}, // action -> combo overrides (see logic.js)
    library: [],
    teleporters: [], // Teleporter links between history nodes
    widgets: [], // home tiles: {id, type: clock|calendar|memo, text}
    settings: Ai.defaultSettings()
  };
}

function makeTab(mode, sectionId, opts) {
  opts = opts || {};
  const root = L.createNode(HOME, tr('common.home'), null);
  const nodes = {};
  nodes[root.id] = root;
  return {
    id: L.uid('tab'),
    mode,
    sectionId: sectionId || 'main',
    nodes,
    rootId: root.id,
    currentNodeId: root.id,
    expiresAt:
      mode === 'temp'
        ? L.expiryForDays(opts.days == null ? 3 : opts.days)
        : null,
    createdAt: Date.now()
  };
}

function tabById(id) {
  return state.tabs.find((t) => t.id === id) || null;
}
function activeTab() {
  return tabById(state.activeTabId);
}

function rememberActive(tab) {
  if (!tab) return;
  if (!state.activeTabByMode) {
    state.activeTabByMode = { normal: null, secret: null, temp: null };
  }
  state.activeTabByMode[tab.mode] = tab.id;
}

/* Switch the displayed mode. Each mode keeps its own tab set and its
   own active tab; the open tab stays in its mode and is shown again
   when switching back. A mode with no tabs yet gets a fresh home tab
   in that mode. Tab mode changes only via the explicit menu action. */
/* Extension events (events.poll): emitted only after init, so
   restore / seed / sync-merge never produce events. */
let extEventsReady = false;
function extEvent(type, mode, tabId, payload) {
  if (!extEventsReady || !api.extEvent) return;
  try { api.extEvent({ type, mode, tabId: tabId || null, payload }); } catch (_e) {}
}
function extLibraryItem(item) {
  return {
    id: item.id, title: item.title || '', url: item.url,
    description: item.description || '',
    sectionPath: item.sectionPath || '', memo: item.memo || '',
    savedAt: item.savedAt || null
  };
}

function switchMode(mode) {
  if (!state.sections[mode]) return;
  const fromMode = state.mode;
  const current = activeTab();
  if (current) rememberActive(current);
  if (mode === state.mode && current && current.mode === mode) {
    render();
    return;
  }
  state.mode = mode;
  document.body.classList.remove('mode-anim');
  void document.body.offsetWidth;
  document.body.classList.add('mode-anim');
  const remembered = state.activeTabByMode ? state.activeTabByMode[mode] : null;
  const target = L.pickModeTab(
    state.tabs,
    mode,
    state.activeSection[mode],
    remembered
  );
  if (target) activateTab(target.id);
  else newTab(mode, state.activeSection[mode]);
  if (fromMode !== mode) {
    extEvent('mode.switched', mode, null, { from: fromMode, to: mode });
  }
}
function currentNode(tab) {
  return tab ? tab.nodes[tab.currentNodeId] : null;
}
function isHome(tab) {
  const n = currentNode(tab);
  return !n || n.url === HOME;
}

let saveTimer = null;
function save() {
  if (state && state.sections) {
    captureSectionSettings(state.mode, state.activeSection[state.mode]);
  }
  scheduleAutoSync();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const persist = JSON.parse(JSON.stringify(state));
    persist.tabs = persist.tabs.filter((t) => t.mode !== 'secret');
    if (persist.activeTabByMode) persist.activeTabByMode.secret = null;
    if (!persist.tabs.some((t) => t.id === persist.activeTabId)) {
      persist.activeTabId = persist.tabs.length ? persist.tabs[0].id : null;
      persist.mode = persist.tabs.length ? persist.tabs[0].mode : 'normal';
    }
    api.saveState(persist);
  }, 250);
}

/* The built-in main section and home node keep their original
   Japanese names in saved state (so existing data and sync stay
   compatible); only their display follows the UI language.
   User-renamed sections / real page titles are shown as-is. */
function sectionDisplayName(sec) {
  if (!sec) return tr('common.main');
  return sec.id === 'main' && sec.name === 'メイン'
    ? tr('common.main')
    : sec.name;
}
function nodeDisplayTitle(node) {
  if (!node) return tr('common.home');
  if (node.url === HOME && (!node.title || node.title === 'ホーム')) {
    return tr('common.home');
  }
  return node.title || '';
}

function sectionOf(tab) {
  return (
    (state.sections[tab.mode] || []).find((s) => s.id === tab.sectionId) || null
  );
}

function viewTab(tab) {
  return {
    id: tab.id,
    mode: tab.mode,
    sectionId: tab.sectionId,
    cookieGroup: L.cookieGroupOf(sectionOf(tab))
  };
}

async function ensureView(tab) {
  if (!isHome(tab)) await api.viewCreate(viewTab(tab));
}

function overlayOpen() {
  return PANEL_IDS.some((id) => !document.getElementById(id).hidden);
}

/* Panels float over the open page. A WebContentsView always paints
   above this HTML, so a DOM panel cannot overlap the page.
   Neither UI shrinks the page: the panel
   is cloned into a transparent overlay view above the page
   (same approach as Hover & Click) and user events are forwarded
   back to the real DOM by element path. */
let panelMirrorEl = null;
let panelMirrorSignature = '';
let panelMirrorObserver = null;
let panelMirrorTimer = null;

function panelElementPath(root, el) {
  const path = [];
  let node = el;
  while (node && node !== root) {
    const parent = node.parentElement;
    if (!parent) return null;
    path.unshift([...parent.children].indexOf(node));
    node = parent;
  }
  return node === root ? path : null;
}
function panelElementByPath(root, path) {
  let node = root;
  for (const i of path || []) {
    if (!node) return null;
    node = node.children[i];
  }
  return node || null;
}

function showPanelMirror(el, focusable) {
  const r = el.getBoundingClientRect();
  const values = [];
  el.querySelectorAll('input, textarea, select').forEach((input) => {
    values.push({
      path: panelElementPath(el, input),
      value: input.value,
      checked: !!input.checked
    });
  });
  const active = document.activeElement;
  const focusPath =
    active && el.contains(active) ? panelElementPath(el, active) : null;
  const userCssEl = document.getElementById('paradox-user-css');
  const payload = {
    html: el.outerHTML,
    values,
    focusPath,
    focusable: !!focusable,
    rect: { x: r.x, y: r.y, width: r.width, height: r.height },
    ui: document.documentElement.dataset.ui || 'pararel',
    theme: document.documentElement.dataset.theme || 'light',
    color: document.documentElement.dataset.color || 'violet',
    lang: I18n.getLanguage(),
    bodyClass: document.body.className,
    userCss: userCssEl ? userCssEl.textContent : ''
  };
  const signature = JSON.stringify([
    el.id,
    payload.html,
    payload.rect,
    payload.ui,
    payload.theme,
    payload.color,
    payload.lang,
    payload.focusable,
    payload.focusPath
  ]);
  if (panelMirrorEl !== el) {
    if (panelMirrorEl) panelMirrorEl.classList.remove('panel-mirrored');
    panelMirrorEl = el;
    el.classList.add('panel-mirrored');
    if (panelMirrorObserver) panelMirrorObserver.disconnect();
    panelMirrorObserver = new MutationObserver(() => {
      if (panelMirrorTimer) return;
      panelMirrorTimer = setTimeout(() => {
        panelMirrorTimer = null;
        if (panelMirrorEl && !panelMirrorEl.hidden) {
          showPanelMirror(panelMirrorEl, panelMirrorFocusable);
        }
      }, 30);
    });
    panelMirrorObserver.observe(el, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true
    });
    panelMirrorSignature = '';
  }
  panelMirrorFocusable = !!focusable;
  if (signature === panelMirrorSignature) return;
  panelMirrorSignature = signature;
  api.panelOverlayShow(payload);
}
let panelMirrorFocusable = false;

function hidePanelMirror() {
  if (!panelMirrorEl) return;
  panelMirrorEl.classList.remove('panel-mirrored');
  panelMirrorEl = null;
  panelMirrorSignature = '';
  if (panelMirrorObserver) panelMirrorObserver.disconnect();
  panelMirrorObserver = null;
  api.panelOverlayHide();
}

/* Events from the mirrored panel, applied to the real DOM. */
function handlePanelMirrorEvent(ev) {
  if (!ev || !panelMirrorEl) return;
  if (
    ev.type === 'dragstart' ||
    ev.type === 'drop' ||
    ev.type === 'dragend'
  ) {
    const target = panelElementByPath(panelMirrorEl, ev.path);
    const row =
      target && target.closest ? target.closest('.wl-node') : null;
    if (ev.type === 'dragstart') {
      const badge =
        target && target.closest ? target.closest('[data-tp-badge]') : null;
      if (badge) teleporterDragStartBadge(badge.dataset.tpBadge);
      else if (row) {
        const tab = tabById(row.dataset.tabId);
        const node = tab && tab.nodes[row.dataset.nodeId];
        if (tab && node) teleporterDragStartNode(tab, node);
      }
    } else if (ev.type === 'drop') {
      if (row && teleporterDrag && teleporterDrag.kind === 'node') {
        const tab = tabById(row.dataset.tabId);
        const node = tab && tab.nodes[row.dataset.nodeId];
        if (tab && node) teleporterDropOnNode(tab, node);
      } else {
        teleporterDropOutside();
      }
    } else if (ev.type === 'dragend') {
      /* A badge drag that ended without a drop on a row was
         already handled by drop; clear any stale state. */
      setTimeout(() => {
        teleporterDrag = null;
      }, 0);
    }
    return;
  }
  if (ev.type === 'tree-select') {
    const tab = activeTab();
    if (tab && Array.isArray(ev.nodeIds) && ev.nodeIds.length) {
      openDetachDialog(tab, ev.nodeIds);
    }
    return;
  }
  if (ev.type === 'contextmenu') {
    const ctxTarget = panelElementByPath(panelMirrorEl, ev.path);
    const badge =
      ctxTarget && ctxTarget.closest
        ? ctxTarget.closest('[data-tp-badge]')
        : null;
    const row =
      ctxTarget && ctxTarget.closest
        ? ctxTarget.closest('.wl-node')
        : null;
    if (badge || row) {
      const anchor = { x: ev.anchorX || ev.clientX || 0, y: ev.anchorY || ev.clientY || 0 };
      if (badge) {
        const link = (state.teleporters || []).find(
          (l) => l.id === badge.dataset.tpBadge
        );
        if (link) {
          openContextMenu(
            [
              {
                label: tr('teleporter.edit'),
                icon: 'pencil',
                fn: () => openTeleporterEditDialog(link)
              },
              {
                label: tr('teleporter.delete'),
                icon: 'trash',
                fn: () => deleteTeleporter(link.id)
              }
            ],
            anchor
          );
          return;
        }
      }
      if (row) {
        const tab = tabById(row.dataset.tabId);
        const node = tab && tab.nodes[row.dataset.nodeId];
        if (tab && node) {
          openTeleporterNodeMenu(tab, node, anchor);
          return;
        }
      }
    }
    const path = ev.path;
    const run = (command) => () =>
      api.panelOverlayCommand({ path, command });
    openContextMenu(
      [
        { label: tr('context.cut'), icon: 'scissors', disabled: !ev.hasSelection || ev.readOnly, fn: run('cut') },
        { label: tr('ui.copy'), icon: 'copy', disabled: !ev.hasSelection, fn: run('copy') },
        { label: tr('context.paste'), icon: 'clipboard', disabled: ev.readOnly, fn: run('paste') },
        { separator: true },
        { label: tr('context.selectAll'), icon: 'check', fn: run('selectAll') }
      ],
      { x: ev.anchorX || 0, y: ev.anchorY || 0 }
    );
    return;
  }
  if (ev.type === 'overlay-enter' || ev.type === 'overlay-leave') {
    /* The cursor entered/left the mirror window: replay it as
       entering/leaving the real popup, so hover popups
       (cascade, mini-tree) cancel/schedule their close. */
    panelMirrorEl.dispatchEvent(
      new MouseEvent(
        ev.type === 'overlay-enter' ? 'mouseenter' : 'mouseleave',
        { bubbles: false }
      )
    );
    return;
  }
  const el = panelElementByPath(panelMirrorEl, ev.path);
  if (!el) return;
  if (ev.type === 'click') {
    el.click();
  } else if (ev.type === 'input' || ev.type === 'change') {
    if ('value' in el && ev.value !== undefined) el.value = ev.value;
    if ('checked' in el && ev.checked !== undefined) el.checked = ev.checked;
    el.dispatchEvent(new Event(ev.type, { bubbles: true }));
  } else if (ev.type === 'keydown') {
    el.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: ev.key,
        code: ev.code,
        ctrlKey: ev.ctrlKey,
        metaKey: ev.metaKey,
        altKey: ev.altKey,
        shiftKey: ev.shiftKey,
        bubbles: true,
        cancelable: true
      })
    );
  } else if (ev.type === 'mouseover') {
    /* Hovering any part of the clone also means the cursor is
       inside the popup; the box's own mouseenter cancels the
       hover-close timer the anchor button scheduled. */
    panelMirrorEl.dispatchEvent(
      new MouseEvent('mouseenter', { bubbles: false })
    );
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
  }
}

function syncVisibility() {
  const tab = activeTab();
  const panel = PANEL_IDS.map((id) => document.getElementById(id)).find(
    (p) => p && !p.hidden && !p.classList.contains('panel-closing')
  );
  const suggest = document.getElementById('suggest');
  /* The popup that currently needs to float over the page, in
     priority order. focusable popups (panels, dialogs, find bar)
     take keyboard focus in the overlay; hover/click popups
     (mini-tree, cascade, suggestions, toast) must not steal it
     from the address bar. */
  let popup = null;
  let popupFocusable = false;
  let shrink = null;
  if (panel) {
    /* A panel takes over; the Hover & Click overlay closes. */
    if (crossHover) closeCrossHover({ restoreFocus: false });
    popup = panel;
    popupFocusable = true;
    const r = panel.getBoundingClientRect();
    shrink = { x: r.x, y: r.y, width: r.width, height: r.height };
  } else if (miniTree && !$('#mini-tree').hidden) {
    popup = $('#mini-tree');
    const r = popup.getBoundingClientRect();
    shrink = { x: r.x, y: r.y, width: r.width, height: r.height, below: true };
  } else if (branchMenu && !branchBox(branchMenu.dir).hidden) {
    popup = branchBox(branchMenu.dir);
    const r = popup.getBoundingClientRect();
    shrink = { x: r.x, y: r.y, width: r.width, height: r.height, below: true };
  } else if (suggest && !suggest.hidden) {
    popup = suggest;
    const r = suggest.getBoundingClientRect();
    shrink = { x: r.x, y: r.y, width: r.width, height: r.height, below: true };
  } else if (!document.getElementById('findbar').hidden) {
    popup = document.getElementById('findbar');
    popupFocusable = true;
    const r = popup.getBoundingClientRect();
    shrink = { x: r.x, y: r.y, width: r.width, height: r.height, below: true };
  } else if (!document.getElementById('toast').hidden) {
    popup = document.getElementById('toast');
    const r = popup.getBoundingClientRect();
    shrink = { x: r.x, y: r.y, width: r.width, height: r.height, above: true };
  }
  /* Both UIs: the page view NEVER shrinks. Every popup is
     mirrored into the overlay view above the page. */
  api.viewOverlay(null);
  if (popup) showPanelMirror(popup, popupFocusable);
  else hidePanelMirror();
  const showWeb =
    tab && !isHome(tab) && !widgetGalleryOpen && !splashOpen && !onboardingOpen;
  api.viewShow(showWeb ? tab.id : null);
  /* Pararel-PDF-viewer covers the page area (original and
     translation alike), so it is only up while its own PDF
     tab is the one on screen. schedulePdfViewerSync opens,
     closes and re-shows it as tabs and settings change. */
  if (typeof schedulePdfViewerSync === 'function')
    schedulePdfViewerSync(!!showWeb);
  $('#home').style.display =
    tab && (isHome(tab) || widgetGalleryOpen) ? '' : 'none';
}

function navigateTab(tab, url, opts) {
  opts = opts || {};
  widgetGalleryOpen = false;
  const cur = currentNode(tab);
  if (opts.newNode !== false && cur && cur.url !== url) {
    const node = L.addChild(tab.nodes, cur.id, url, '');
    tab.currentNodeId = node.id;
  } else if (cur) {
    cur.url = url;
    cur.lastOpenedAt = Date.now();
  }
  if (url === HOME) {
    suppressNav.delete(tab.id);
    /* Unload the page: a hidden-but-live page keeps firing navigation
       events, which used to multiply worldline nodes after going back
       to the first (home) node. */
    api.viewClose(tab.id);
    api.viewShow(null);
  } else {
    suppressNav.set(tab.id, url);
    api.viewLoad(viewTab(tab), url);
  }
  render();
}

function jumpToNode(tab, nodeId) {
  const node = tab.nodes[nodeId];
  if (!node) return;
  widgetGalleryOpen = false;
  const from = currentNode(tab);
  if (from && node.parentId === from.id) from.lastChildId = node.id;
  /* Whatever route we took, this node is now its parent's last opened
     child, so the main line (forward path) runs through it. */
  const parent = node.parentId ? tab.nodes[node.parentId] : null;
  if (parent) parent.lastChildId = node.id;
  tab.currentNodeId = nodeId;
  node.lastOpenedAt = Date.now();
  recordPageHistory(tab, node.url, node.title);
  if (node.url === HOME) {
    suppressNav.delete(tab.id);
    api.viewClose(tab.id); // stop the background page (see navigateTab)
    api.viewShow(null);
  } else {
    suppressNav.set(tab.id, node.url);
    api.viewLoad(viewTab(tab), node.url);
  }
  render();
  extEvent('tree.jumped', tab.mode, tab.id, {
    tabId: tab.id, nodeId: node.id, parentId: node.parentId,
    title: node.title || '', url: node.url
  });
}

function goBack() {
  closeBranchMenu();
  closeCrossHover({ restoreFocus: false });
  const tab = activeTab();
  if (!tab) return;
  const target = L.backTarget(tab.nodes, tab.currentNodeId);
  if (target) jumpToNode(tab, target); // at the root: no-op
}

function goForward() {
  closeBranchMenu();
  closeCrossHover({ restoreFocus: false });
  const tab = activeTab();
  const cur = currentNode(tab);
  if (!cur) return;
  const target = L.forwardTarget(tab.nodes, cur.id);
  if (target) jumpToNode(tab, target);
}


/* ---------- Teleporter ----------
   Links between history nodes in different trees (tabs),
   sections or modes. One node can carry several; each has
   a name and colour. Jumping moves to the other tree /
   section and keeps browsing there, leaving a record node
   in the destination tree with a return portal. A link
   whose far node is gone goes dormant (faded, no jump)
   and reconnects when the node reappears — same node id
   first, otherwise the newest node with the same URL
   (see logic.teleportersForNode). Links sync only when
   both ends are normal mode. */
let teleporterMark = null; // entry marked by the shortcut
let teleporterDrag = null; // {kind:'node'|'badge', tabId, nodeId, linkId}

function teleporterEntries() {
  const out = [];
  for (const tab of state.tabs) {
    for (const node of Object.values(tab.nodes)) {
      out.push({
        tabId: tab.id,
        mode: tab.mode,
        sectionId: tab.sectionId,
        nodeId: node.id,
        url: node.url,
        title: node.title || '',
        createdAt: node.createdAt || 0,
        lastOpenedAt: node.lastOpenedAt || node.createdAt || 0
      });
    }
  }
  return out;
}
function teleporterEntryFor(tab, node) {
  return {
    tabId: tab.id,
    mode: tab.mode,
    sectionId: tab.sectionId,
    nodeId: node.id,
    url: node.url,
    title: node.title || '',
    createdAt: node.createdAt || 0,
    lastOpenedAt: node.lastOpenedAt || node.createdAt || 0
  };
}
function teleporterSectionName(mode, sectionId) {
  const sec = (state.sections[mode] || []).find((s) => s.id === sectionId);
  return sec ? sectionDisplayName(sec) : sectionId || '';
}
function teleporterNodeLabel(entry) {
  if (!entry) return '';
  return (
    entry.title ||
    (entry.url === HOME ? tr('common.home') : L.shortUrlLabel(entry.url, 30))
  );
}
/* Portals from one node, far ends resolved. Stored ends are
   refreshed to the live node when a reconnect landed
   somewhere new (tab restored, URL match), so the next
   resolve is exact again. */
function portalsFor(tab, nodeId) {
  if (!tab || !nodeId) return [];
  const entries = teleporterEntries();
  const portals = L.teleportersForNode(
    state.teleporters || [],
    tab.id,
    nodeId,
    entries
  );
  const node = tab.nodes[nodeId];
  if (node && node.teleporterJump && node.teleporterJump.linkId) {
    const link = (state.teleporters || []).find(
      (l) => l.id === node.teleporterJump.linkId
    );
    if (link && !portals.some((p) => p.link.id === link.id)) {
      const fromSide = node.teleporterJump.fromSide === 'b' ? 'b' : 'a';
      const other = link[fromSide];
      const resolved = L.resolveTeleporterEnd(other, entries, nodeId);
      portals.unshift({
        link,
        side: fromSide === 'a' ? 'b' : 'a',
        otherSide: fromSide,
        other,
        resolved: resolved ? resolved.entry : null,
        via: resolved ? resolved.via : null,
        dormant: !resolved,
        isReturn: true
      });
    }
  }
  let changed = false;
  for (const p of portals) {
    if (!p.resolved) continue;
    const end = p.link[p.otherSide];
    const r = p.resolved;
    if (
      end.tabId !== r.tabId ||
      end.nodeId !== r.nodeId ||
      end.mode !== r.mode ||
      end.sectionId !== r.sectionId ||
      end.url !== r.url ||
      end.title !== r.title
    ) {
      p.link[p.otherSide] = {
        tabId: r.tabId,
        mode: r.mode,
        sectionId: r.sectionId,
        nodeId: r.nodeId,
        url: r.url,
        title: r.title
      };
      p.other = p.link[p.otherSide];
      changed = true;
    }
  }
  if (changed) save();
  return portals;
}
function teleporterColorRgb(color) {
  const m = /^#([0-9a-f]{6})$/i.exec(color || '');
  if (!m) return [139, 92, 246];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function createTeleporterLink(aEntry, bEntry, name, color) {
  if (!aEntry || !bEntry) return null;
  if (aEntry.tabId === bEntry.tabId && aEntry.nodeId === bEntry.nodeId) {
    showToast(tr('teleporter.sameNode'));
    return null;
  }
  const dup = (state.teleporters || []).some(
    (l) =>
      (l.a.nodeId === aEntry.nodeId && l.b.nodeId === bEntry.nodeId) ||
      (l.a.nodeId === bEntry.nodeId && l.b.nodeId === aEntry.nodeId)
  );
  if (dup) {
    showToast(tr('teleporter.alreadyLinked'));
    return null;
  }
  const link = L.createTeleporter(aEntry, bEntry, name, color);
  if (!Array.isArray(state.teleporters)) state.teleporters = [];
  state.teleporters.push(link);
  save();
  render();
  showToast(tr('teleporter.created'));
  return link;
}
function deleteTeleporter(linkId) {
  const before = (state.teleporters || []).length;
  state.teleporters = (state.teleporters || []).filter(
    (l) => l.id !== linkId
  );
  if (state.teleporters.length !== before) {
    save();
    render();
    showToast(tr('teleporter.deleted'));
  }
}
/* Jump through a portal: move to the other tree / section /
   mode and keep browsing there. A record node is left as a
   child of the destination node, carrying the return
   portal; continuing to browse branches from the record. */
function jumpThroughTeleporter(portal) {
  if (!portal || portal.dormant || !portal.resolved) {
    showToast(tr('teleporter.dormant'));
    return false;
  }
  const targetTab = tabById(portal.resolved.tabId);
  const targetNode =
    targetTab && targetTab.nodes[portal.resolved.nodeId];
  if (!targetTab || !targetNode) {
    showToast(tr('teleporter.dormant'));
    return false;
  }
  closeCrossHover({ restoreFocus: false });
  closeBranchMenu();
  closeMiniTree();
  hidePanel('worldline-panel');
  hidePanel('dialog');
  const name = portal.link.name || tr('teleporter.unnamed');
  const record = L.addChild(
    targetTab.nodes,
    targetNode.id,
    targetNode.url,
    tr('teleporter.jumpRecord', { name })
  );
  record.teleporterJump = {
    linkId: portal.link.id,
    fromSide: portal.side,
    at: Date.now()
  };
  record.permanent = true;
  targetTab.currentNodeId = record.id;
  record.lastOpenedAt = Date.now();
  recordPageHistory(targetTab, targetNode.url, targetNode.title);
  state.mode = targetTab.mode;
  state.activeSection[targetTab.mode] = targetTab.sectionId;
  state.activeTabId = targetTab.id;
  rememberActive(targetTab);
  widgetGalleryOpen = false;
  if (targetNode.url === HOME) {
    suppressNav.delete(targetTab.id);
    api.viewClose(targetTab.id);
    api.viewShow(null);
  } else {
    suppressNav.set(targetTab.id, targetNode.url);
    ensureView(targetTab).then(() => {
      api.viewLoad(viewTab(targetTab), targetNode.url);
      render();
    });
  }
  render();
  return true;
}
/* Shortcut: first press marks the current node, second
   press on another node (any tab / section) opens the
   create dialog for the pair. */
function teleporterShortcut() {
  const tab = activeTab();
  const node = currentNode(tab);
  if (!tab || !node) return;
  const entry = teleporterEntryFor(tab, node);
  if (
    !teleporterMark ||
    (teleporterMark.tabId === entry.tabId &&
      teleporterMark.nodeId === entry.nodeId)
  ) {
    teleporterMark = entry;
    showToast(
      tr('teleporter.marked', { title: teleporterNodeLabel(entry) })
    );
    return;
  }
  const source = teleporterMark;
  teleporterMark = null;
  const sourceTab = tabById(source.tabId);
  const sourceNode = sourceTab && sourceTab.nodes[source.nodeId];
  if (!sourceTab || !sourceNode) {
    teleporterMark = entry;
    showToast(
      tr('teleporter.marked', { title: teleporterNodeLabel(entry) })
    );
    return;
  }
  openTeleporterCreateDialog(sourceTab, sourceNode, entry);
}
function teleporterColorPicker(body, initial, onPick) {
  let color = initial || L.TELEPORTER_COLORS[0];
  const row = el('div', 'tp-colors');
  row.appendChild(el('span', 'tp-field-label', tr('teleporter.color')));
  for (const c of L.TELEPORTER_COLORS) {
    const b = el('button', 'tp-swatch' + (c === color ? ' on' : ''));
    b.type = 'button';
    b.style.background = c;
    b.title = c;
    b.onclick = () => {
      color = c;
      for (const x of row.querySelectorAll('.tp-swatch')) {
        x.classList.toggle('on', x === b);
      }
      onPick(color);
    };
    row.appendChild(b);
  }
  body.appendChild(row);
  return () => color;
}
function openTeleporterCreateDialog(sourceTab, sourceNode, presetTarget) {
  const source = teleporterEntryFor(sourceTab, sourceNode);
  let target = presetTarget || null;
  let color = L.TELEPORTER_COLORS[
    (state.teleporters || []).length % L.TELEPORTER_COLORS.length
  ];
  openDialog(tr('teleporter.create'), (body) => {
    body.appendChild(
      el(
        'div',
        'tp-source',
        teleporterNodeLabel(source) +
          ' · ' +
          teleporterSectionName(source.mode, source.sectionId)
      )
    );
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'tp-name-input';
    nameInput.placeholder = tr('teleporter.name');
    nameInput.maxLength = 60;
    body.appendChild(nameInput);
    teleporterColorPicker(body, color, (c) => {
      color = c;
    });
    body.appendChild(el('div', 'tp-field-label', tr('teleporter.target')));
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'tp-search-input';
    search.placeholder = tr('teleporter.searchTarget');
    body.appendChild(search);
    const list = el('div', 'tp-target-list');
    body.appendChild(list);
    const drawList = () => {
      const q = search.value.trim().toLowerCase();
      list.innerHTML = '';
      const entries = teleporterEntries()
        .filter(
          (e) =>
            !(e.tabId === source.tabId && e.nodeId === source.nodeId) &&
            !e.url.startsWith('paradox://')
        )
        .filter(
          (e) =>
            !q ||
            (e.title + ' ' + e.url).toLowerCase().includes(q)
        )
        .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
        .slice(0, 80);
      for (const e of entries) {
        const row = el(
          'button',
          'tp-target' +
            (target && target.tabId === e.tabId && target.nodeId === e.nodeId
              ? ' on'
              : '')
        );
        row.type = 'button';
        row.appendChild(el('span', 'tp-target-title', teleporterNodeLabel(e)));
        row.appendChild(
          el(
            'span',
            'tp-target-sub',
            modeLabel(e.mode) +
              ' · ' +
              teleporterSectionName(e.mode, e.sectionId) +
              ' · ' +
              L.shortUrlLabel(e.url, 34)
          )
        );
        row.onclick = () => {
          target = e;
          drawList();
        };
        list.appendChild(row);
      }
      if (!entries.length) {
        list.appendChild(el('div', 'tp-empty', tr('common.none')));
      }
    };
    search.oninput = drawList;
    drawList();
    const row = el('div', 'dialog-actions');
    const cancel = el('button', '', tr('common.cancel'));
    cancel.onclick = () => hidePanel('dialog');
    row.appendChild(cancel);
    const ok = el('button', 'primary', tr('teleporter.createBtn'));
    ok.onclick = () => {
      if (!target) {
        showToast(tr('teleporter.sameNode'));
        return;
      }
      if (createTeleporterLink(source, target, nameInput.value.trim(), color)) {
        hidePanel('dialog');
      }
    };
    row.appendChild(ok);
    body.appendChild(row);
    setTimeout(() => nameInput.focus(), 0);
  });
}
function openTeleporterEditDialog(link, backToList) {
  let color = link.color;
  openDialog(tr('teleporter.edit'), (body) => {
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'tp-name-input';
    nameInput.placeholder = tr('teleporter.name');
    nameInput.maxLength = 60;
    nameInput.value = link.name || '';
    body.appendChild(nameInput);
    teleporterColorPicker(body, color, (c) => {
      color = c;
    });
    const row = el('div', 'dialog-actions');
    const cancel = el('button', '', tr('common.cancel'));
    cancel.onclick = () =>
      backToList ? openTeleporterListDialog() : hidePanel('dialog');
    row.appendChild(cancel);
    const del = el('button', '', tr('teleporter.delete'));
    del.onclick = () => {
      deleteTeleporter(link.id);
      if (backToList) openTeleporterListDialog();
      else hidePanel('dialog');
    };
    row.appendChild(del);
    const ok = el('button', 'primary', tr('common.save'));
    ok.onclick = () => {
      link.name = nameInput.value.trim().slice(0, 60);
      link.color = color;
      link.updatedAt = Date.now();
      save();
      render();
      showToast(tr('teleporter.saved'));
      if (backToList) openTeleporterListDialog();
      else hidePanel('dialog');
    };
    row.appendChild(ok);
    body.appendChild(row);
    setTimeout(() => nameInput.focus(), 0);
  });
}
function openTeleporterListDialog() {
  openDialog(tr('teleporter.list'), (body) => {
    const links = L.normalizeTeleporters(state.teleporters || []);
    state.teleporters = links;
    if (!links.length) {
      body.appendChild(el('div', 'tp-empty', tr('teleporter.empty')));
    }
    const entries = teleporterEntries();
    for (const link of links) {
      const row = el('div', 'tp-list-row');
      const dot = el('span', 'tp-dot');
      dot.style.background = link.color;
      row.appendChild(dot);
      const main = el('span', 'tp-list-main');
      const aRes = L.resolveTeleporterEnd(link.a, entries, link.b.nodeId);
      const bRes = L.resolveTeleporterEnd(link.b, entries, link.a.nodeId);
      const dormant = !aRes || !bRes;
      main.appendChild(
        el(
          'span',
          'tp-list-name',
          (link.name || tr('teleporter.unnamed')) +
            (dormant ? ' · ' + tr('teleporter.dormantShort') : '')
        )
      );
      const endLabel = (end, res) =>
        teleporterNodeLabel(res ? res.entry : end) +
        ' · ' +
        teleporterSectionName(end.mode, end.sectionId);
      main.appendChild(
        el(
          'span',
          'tp-list-sub',
          endLabel(link.a, aRes) + ' ⇄ ' + endLabel(link.b, bRes)
        )
      );
      row.appendChild(main);
      const jump = el('button', 'tp-list-btn', tr('teleporter.jump'));
      jump.disabled = dormant;
      jump.onclick = () => {
        /* Jump from whichever end is not the current node. */
        const tab = activeTab();
        const cur = currentNode(tab);
        const fromA =
          cur && tab && link.a.tabId === tab.id && link.a.nodeId === cur.id;
        const portal = {
          link,
          side: fromA ? 'a' : 'b',
          otherSide: fromA ? 'b' : 'a',
          other: fromA ? link.b : link.a,
          resolved: (fromA ? bRes : aRes).entry,
          dormant: false
        };
        jumpThroughTeleporter(portal);
      };
      row.appendChild(jump);
      const edit = el('button', 'tp-list-btn', tr('teleporter.edit'));
      edit.onclick = () => openTeleporterEditDialog(link, true);
      row.appendChild(edit);
      const del = el('button', 'tp-list-btn', tr('teleporter.delete'));
      del.onclick = () => {
        deleteTeleporter(link.id);
        openTeleporterListDialog();
      };
      row.appendChild(del);
      body.appendChild(row);
    }
    const row = el('div', 'dialog-actions');
    const create = el('button', '', tr('teleporter.create'));
    create.onclick = () => {
      const tab = activeTab();
      const node = currentNode(tab);
      if (tab && node) openTeleporterCreateDialog(tab, node);
    };
    row.appendChild(create);
    const close = el('button', 'primary', tr('common.close'));
    close.onclick = () => hidePanel('dialog');
    row.appendChild(close);
    body.appendChild(row);
  });
}
/* Right-click menu for a tree node / portal. */
function openTeleporterNodeMenu(tab, node, anchor) {
  const items = [
    {
      label: tr('inheritance.detachSubtree'),
      icon: 'tree',
      fn: () =>
        openDetachDialog(
          tab,
          L.subtreeIds(tab.nodes, node.id).filter(
            (id) => id !== tab.rootId
          )
        )
    },
    {
      label: tr('teleporter.create'),
      icon: 'swap',
      fn: () => openTeleporterCreateDialog(tab, node)
    },
    {
      label: tr('teleporter.list'),
      icon: 'layers',
      fn: () => openTeleporterListDialog()
    }
  ];
  for (const portal of portalsFor(tab, node.id)) {
    items.push({ separator: true });
    items.push({
      label:
        (portal.link.name || tr('teleporter.unnamed')) +
        ' → ' +
        teleporterNodeLabel(portal.resolved || portal.other) +
        (portal.dormant ? ' · ' + tr('teleporter.dormantShort') : ''),
      icon: 'swap',
      disabled: portal.dormant,
      fn: () => jumpThroughTeleporter(portal)
    });
    items.push({
      label: tr('teleporter.edit'),
      icon: 'pencil',
      fn: () => openTeleporterEditDialog(portal.link)
    });
    items.push({
      label: tr('teleporter.delete'),
      icon: 'trash',
      fn: () => deleteTeleporter(portal.link.id)
    });
  }
  openContextMenu(items, anchor);
}
/* ---------- section / tab inheritance ----------
   Enclose part of a tree (drag rectangle in the tree panel, or
   right-click -> whole subtree) and detach it into a new tab or
   a child section. The moved nodes leave the source tree; a
   Teleporter link is created back to the anchor node so the two
   places stay reachable from each other. Inheritance is a
   snapshot: settings are deep-copied, a child section clones
   every parent-section tab, and cookies are copied on this
   device within the same mode (main process). Later parent
   changes never propagate to the child. */
function cloneJsonValue(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}
function sectionById(mode, sectionId) {
  return (
    (state.sections[mode] || []).find((s) => s.id === sectionId) || null
  );
}
function captureSectionSettings(mode, sectionId) {
  const sec = sectionById(mode, sectionId);
  if (!sec) return;
  if (sec.settingsSnapshot || sec.inheritedSettings || sec.parentId) {
    sec.settingsSnapshot = cloneJsonValue(settings());
  }
}
function applySectionSettings(mode, sectionId) {
  const sec = sectionById(mode, sectionId);
  const snapshot = sec && (sec.settingsSnapshot || sec.inheritedSettings);
  if (!snapshot) return false;
  state.settings = Ai.normalizeSettings(cloneJsonValue(snapshot));
  applySettings();
  return true;
}
function transitionSectionSettings(fromMode, fromId, toMode, toId) {
  if (fromMode === toMode && fromId === toId) return;
  /* Capture the outgoing section's settings even if it has no
     snapshot yet, so returning to it restores its own state
     instead of the child's. */
  const from = sectionById(fromMode, fromId);
  if (from && !from.settingsSnapshot) {
    from.settingsSnapshot = cloneJsonValue(settings());
  } else {
    captureSectionSettings(fromMode, fromId);
  }
  applySectionSettings(toMode, toId);
}
function setSectionSyncEnabled(mode, sec, enabled) {
  if (!sec) return;
  sec.syncEnabled = !!enabled;
  sec.syncUpdatedAt = Date.now();
  sec.updatedAt = sec.syncUpdatedAt;
  if (!enabled) {
    if (!Array.isArray(state.syncSectionDisabled)) {
      state.syncSectionDisabled = [];
    }
    state.syncSectionDisabled = state.syncSectionDisabled.filter(
      (r) => !(r.mode === mode && r.id === sec.id)
    );
    state.syncSectionDisabled.push({
      mode,
      id: sec.id,
      updatedAt: sec.syncUpdatedAt
    });
  }
  save();
  render();
}
async function copyCookiesForInheritance(fromTab, toTab) {
  if (!api.copyCookies || !fromTab || !toTab) {
    return { ok: false, copied: 0, failed: 0 };
  }
  try {
    return await api.copyCookies(viewTab(fromTab), viewTab(toTab));
  } catch (_e) {
    return { ok: false, copied: 0, failed: 0 };
  }
}
/* Create a child section inheriting a snapshot of the parent:
   settings, every tab in the parent section (cloned), and
   cookies copied within the same mode. Returns
   {section, clones, cookieResults}. */
async function createInheritedChildSection(parentSec, name, opts) {
  const o = opts || {};
  const mode = o.mode || state.mode;
  const now = Date.now();
  const sec = {
    id: L.uid('sec'),
    name: name || L.autoSectionName(state.sections[mode]),
    parentId: parentSec ? parentSec.id : null,
    inheritedFromSectionId: parentSec ? parentSec.id : null,
    inheritedAt: now,
    inheritedSettings: cloneJsonValue(settings()),
    settingsSnapshot: cloneJsonValue(settings()),
    syncEnabled:
      o.syncEnabled != null
        ? !!o.syncEnabled
        : parentSec
          ? L.sectionSyncEnabled(parentSec)
          : true,
    syncUpdatedAt: now,
    updatedAt: now
  };
  sec.cookieGroup = sec.id;
  state.sections[mode].push(sec);
  const parentTabs = parentSec
    ? state.tabs.filter(
        (t) => t.mode === mode && t.sectionId === parentSec.id
      )
    : [];
  const clones = [];
  for (const parentTab of parentTabs) {
    const copy = L.cloneTabForInheritance(parentTab, {
      sectionId: sec.id,
      settings: settings(),
      now
    });
    if (copy) {
      state.tabs.push(copy);
      clones.push({ from: parentTab, tab: copy });
    }
  }
  const cookieResults = [];
  if (parentSec && parentTabs.length) {
    if (mode === 'temp') {
      for (const { from, tab } of clones) {
        cookieResults.push(await copyCookiesForInheritance(from, tab));
      }
    } else if (clones.length) {
      cookieResults.push(
        await copyCookiesForInheritance(parentTabs[0], clones[0].tab)
      );
    }
  }
  extEvent('section.created', mode, null, {
    sectionId: sec.id,
    name: sec.name,
    mode,
    parentId: sec.parentId
  });
  return { section: sec, clones, cookieResults };
}
function updateTeleporterEndsForMoved(movedIds, fromTab, toTab) {
  const moved = new Set(movedIds);
  for (const link of state.teleporters || []) {
    for (const side of ['a', 'b']) {
      const end = link[side];
      if (end && end.tabId === fromTab.id && moved.has(end.nodeId)) {
        end.tabId = toTab.id;
        end.mode = toTab.mode;
        end.sectionId = toTab.sectionId;
      }
    }
  }
}
/* Detach selected nodes into a new tab (same section) or a new
   child section. Returns a result object or throws. */
async function detachSelection(tab, selectedIds, destination, opts) {
  const o = opts || {};
  if (!tab || !selectedIds || !selectedIds.length) {
    throw new Error(tr('inheritance.noSelection'));
  }
  const parentSec = sectionOf(tab);
  const settingsSnapshot = cloneJsonValue(settings());
  let childSection = null;
  let clones = [];
  let cookieResults = [];
  if (destination === 'section') {
    const created = await createInheritedChildSection(
      parentSec,
      o.name,
      { mode: tab.mode, syncEnabled: o.syncEnabled }
    );
    childSection = created.section;
    clones = created.clones;
    cookieResults = created.cookieResults;
  }
  const detached = L.detachTreeSelection(tab, selectedIds, {
    homeTitle: tr('common.home'),
    currentNodeId: tab.currentNodeId
  });
  if (!detached) {
    throw new Error(tr('inheritance.noSelection'));
  }
  const now = Date.now();
  const destTab = makeTab(
    tab.mode,
    childSection ? childSection.id : tab.sectionId,
    { days: tab.mode === 'temp' ? 3 : undefined }
  );
  destTab.nodes = detached.nodes;
  destTab.rootId = detached.rootId;
  destTab.currentNodeId = detached.currentNodeId;
  destTab.parentTabId = tab.id;
  destTab.inheritedFromTabId = tab.id;
  destTab.inheritedAt = now;
  destTab.inheritedSettings = settingsSnapshot;
  if (tab.mode === 'temp' && tab.expiresAt) {
    destTab.expiresAt = tab.expiresAt;
  }
  state.tabs.push(destTab);
  L.normalizeTabs(state.tabs);
  updateTeleporterEndsForMoved(detached.movedIds, tab, destTab);
  /* Teleporter back to the anchor node in the source tree. */
  const anchorNode = tab.nodes[detached.anchorId];
  const destNode = destTab.nodes[detached.currentNodeId];
  let link = null;
  if (anchorNode && destNode) {
    link = L.createTeleporter(
      teleporterEntryFor(tab, anchorNode),
      teleporterEntryFor(destTab, destNode),
      o.linkName || tr('inheritance.linkName'),
      undefined
    );
    if (!Array.isArray(state.teleporters)) state.teleporters = [];
    state.teleporters.push(link);
  }
  if (tab.mode === 'temp') {
    cookieResults.push(await copyCookiesForInheritance(tab, destTab));
  }
  extEvent('tab.created', destTab.mode, destTab.id, {
    tabId: destTab.id,
    mode: destTab.mode,
    sectionId: destTab.sectionId,
    parentTabId: tab.id
  });
  hidePanel('worldline-panel');
  hidePanel('dialog');
  activateTab(destTab.id);
  save();
  render();
  showToast(
    tr(
      destination === 'section'
        ? 'inheritance.detachedSection'
        : 'inheritance.detachedTab',
      { count: detached.movedIds.length }
    )
  );
  return {
    tab: destTab,
    section: childSection,
    clones: clones.map((c) => c.tab),
    movedIds: detached.movedIds,
    link,
    cookieResults
  };
}
function openDetachDialog(tab, selectedIds) {
  const ids = [...new Set(selectedIds || [])].filter(
    (id) => id && id !== tab.rootId && tab.nodes[id]
  );
  if (!ids.length) {
    showToast(tr('inheritance.noSelection'));
    return;
  }
  const first = tab.nodes[ids[0]];
  openDialog(tr('inheritance.title'), (body) => {
    body.appendChild(
      el(
        'div',
        'setting-note',
        tr('inheritance.note', { count: ids.length })
      )
    );
    const destWrap = el('div', 'inheritance-dest');
    const radioTab = document.createElement('input');
    radioTab.type = 'radio';
    radioTab.name = 'inheritance-dest';
    radioTab.checked = true;
    const labelTab = el('label', 'inheritance-choice');
    labelTab.appendChild(radioTab);
    labelTab.appendChild(el('span', '', tr('inheritance.toTab')));
    const radioSec = document.createElement('input');
    radioSec.type = 'radio';
    radioSec.name = 'inheritance-dest';
    const labelSec = el('label', 'inheritance-choice');
    labelSec.appendChild(radioSec);
    labelSec.appendChild(el('span', '', tr('inheritance.toSection')));
    destWrap.appendChild(labelTab);
    destWrap.appendChild(labelSec);
    body.appendChild(destWrap);
    const name = document.createElement('input');
    name.type = 'text';
    name.value =
      (first && (first.title || L.shortUrlLabel(first.url, 24))) || '';
    name.placeholder = tr('inheritance.sectionName');
    body.appendChild(settingRow(tr('inheritance.sectionName'), name));
    const syncCheck = document.createElement('input');
    syncCheck.type = 'checkbox';
    syncCheck.checked = L.sectionSyncEnabled(sectionOf(tab));
    body.appendChild(
      settingRow(tr('inheritance.syncSection'), syncCheck)
    );
    body.appendChild(
      el('div', 'setting-note', tr('inheritance.snapshotNote'))
    );
    const row = el('div', 'dialog-actions');
    const cancel = el('button', '', tr('common.cancel'));
    cancel.onclick = () => hidePanel('dialog');
    row.appendChild(cancel);
    const create = el('button', 'primary', tr('inheritance.create'));
    create.onclick = async () => {
      create.disabled = true;
      try {
        await detachSelection(
          tab,
          ids,
          radioSec.checked ? 'section' : 'tab',
          {
            name: name.value.trim() || undefined,
            syncEnabled: syncCheck.checked
          }
        );
      } catch (err) {
        create.disabled = false;
        showToast(
          tr('inheritance.failed') +
            (err && err.message ? err.message : '')
        );
      }
    };
    row.appendChild(create);
    body.appendChild(row);
  });
}
function portalChipData(portal, dx, dy, w, h, cls) {
  const target = portal.resolved || portal.other;
  const name = portal.link.name || tr('teleporter.unnamed');
  return {
    key: 'portal-' + portal.link.id,
    nodeId: 'portal:' + portal.link.id,
    cls:
      'teleporter' +
      (cls ? ' ' + cls : '') +
      (portal.dormant ? ' dormant' : '') +
      (crossHover && crossHover.portalId === portal.link.id
        ? ' portal-focus'
        : ''),
    label: name + ' → ' + teleporterNodeLabel(target),
    relation:
      teleporterSectionName(target.mode, target.sectionId) +
      (portal.dormant ? ' · ' + tr('teleporter.dormantShort') : ''),
    title:
      name +
      '\n' +
      teleporterNodeLabel(target) +
      '\n' +
      (target.url || '') +
      (portal.dormant ? '\n' + tr('teleporter.dormant') : ''),
    icon: null,
    letter: '◎',
    tint: teleporterColorRgb(portal.link.color),
    color: portal.link.color,
    dx,
    dy,
    w,
    h
  };
}
/* Portal chips for the exploration popup, in each mode's
   dedicated direction. Children and parents keep priority:
   portals sit in their own zone and never displace them.
   Returns {chips, lines}. At most three show; the rest
   live in the Teleporter list. */
function buildPortalChips(tab, orientation, existingChips) {
  const portals = portalsFor(tab, crossHover.focusId).slice(0, 3);
  const chips = [];
  const lines = [];
  if (!portals.length) return { chips, lines };
  const overlaps = (dx, dy, w, h) =>
    (existingChips || []).some(
      (c) =>
        Math.abs(c.dx - dx) < ((c.w || CROSS_CHIP_W) + w) / 2 &&
        Math.abs(c.dy - dy) < ((c.h || CROSS_CHIP_H) + h) / 2
    );
  portals.forEach((portal, i) => {
    let dx, dy, w, h, cls = '';
    if (orientation === 'tree-view') {
      /* South-east zone: a portal row under the tree. */
      w = CROSS_TV_CHIP_W;
      h = CROSS_TV_CHIP_H;
      cls = 'treeview';
      dx = (i - 1) * CROSS_TV_COL_DX;
      dy = 2 * CROSS_TV_ROW_DY;
    } else if (orientation === 'gravity') {
      w = CROSS_GRAVITY_CHIP_W;
      h = CROSS_GRAVITY_CHIP_H;
      cls = 'gravity';
      dy = 198;
      const slots = [-320, 0, 320, -480, 480, -160, 160];
      dx = slots.find((x) => !overlaps(x, dy, w, h) &&
        !chips.some((c) => Math.abs(c.dx - x) < w));
      if (dx == null) return;
    } else if (orientation === 'vertical') {
      /* East of the sibling column. */
      w = CROSS_CHIP_W;
      h = CROSS_CHIP_H;
      dx = 2 * CROSS_COL_DX;
      dy = (i - 1) * CROSS_ROW_DY;
    } else if (orientation === 'cascade-layout') {
      /* East column beyond the branch rows. */
      w = CROSS_CHIP_W;
      h = CROSS_CHIP_H;
      dx = 4 * CROSS_COL_DX;
      dy = i * CROSS_ROW_DY;
    } else {
      /* H&C: south-east, east of the children column. */
      w = CROSS_CHIP_W;
      h = CROSS_CHIP_H;
      dx = 2 * CROSS_COL_DX;
      dy = (i - 1) * CROSS_ROW_DY;
    }
    chips.push(portalChipData(portal, dx, dy, w, h, cls));
    if (orientation === 'tree-view' || orientation === 'gravity') {
      lines.push({
        key: 'portal-line-' + portal.link.id,
        curve: orientation === 'gravity',
        color: portal.link.color,
        dash: true,
        x1: 0,
        y1: orientation === 'tree-view' ? CROSS_TV_CHIP_H / 2 : 26,
        x2: dx,
        y2: dy - h / 2
      });
    }
  });
  return { chips, lines };
}
/* Reserve portal-zone room in the fixed cards when any
   node of this tab carries a portal, so the card size is
   fixed for the whole session. */
function crossPortalReserve(tab) {
  if (!tab) return false;
  const ids = new Set(Object.keys(tab.nodes));
  return (state.teleporters || []).some(
    (l) =>
      (l.a.tabId === tab.id && ids.has(l.a.nodeId)) ||
      (l.b.tabId === tab.id && ids.has(l.b.nodeId)) ||
      Object.values(tab.nodes).some(
        (n) => n.teleporterJump && n.teleporterJump.linkId === l.id
      )
  );
}

/* Tree-panel drag: drag a node's disc onto another node to
   link them; drag a portal badge onto the panel background
   to unlink. The panel is mirrored into an overlay view, so
   panel-overlay.html forwards drag events by element path
   and handlePanelMirrorEvent routes them here. */
function teleporterDragStartNode(tab, node) {
  teleporterDrag = { kind: 'node', tabId: tab.id, nodeId: node.id };
}
function teleporterDragStartBadge(linkId) {
  teleporterDrag = { kind: 'badge', linkId };
}
function teleporterDropOnNode(tab, node) {
  const drag = teleporterDrag;
  teleporterDrag = null;
  if (!drag || drag.kind !== 'node') return;
  const sourceTab = tabById(drag.tabId);
  const sourceNode = sourceTab && sourceTab.nodes[drag.nodeId];
  if (!sourceTab || !sourceNode) return;
  if (sourceTab.id === tab.id && sourceNode.id === node.id) return;
  openTeleporterCreateDialog(
    sourceTab,
    sourceNode,
    teleporterEntryFor(tab, node)
  );
}
function teleporterDropOutside() {
  const drag = teleporterDrag;
  teleporterDrag = null;
  if (drag && drag.kind === 'badge') deleteTeleporter(drag.linkId);
}

/* Hover & Click: hovering ← or → opens a cascade of columns.
   Forward lists the current node's children (main line first,
   badged 進む先); back lists the ancestors (parent first, badged
   戻る先). Hovering an item cascades its own children into a
   new column on the right, so a sibling branch further up (or a
   deeper fork) can be reached and clicked straight to. Clicking
   ← / → itself is still the plain back / forward. Columns
   shrink (264px down to 156px, denser rows) and then scroll
   sideways, the whole menu slides left, and each column scrolls
   vertically, so the menu never runs off screen. Keyboard:
   ↓ opens and focuses the first item, ↑↓ move in a column,
   → cascades deeper, ← returns to the previous column,
   Enter jumps, Esc closes. */
const BRANCH_OPEN_DELAY_MS = 260;
const BRANCH_CLOSE_DELAY_MS = 240;
const BRANCH_CASCADE_DELAY_MS = 90;
let branchMenu = null;
/* {dir, tabId, nodeId (origin), columns: [{sourceId, items}]} —
   the first column's sourceId is the origin; each deeper column
   is the children of the hovered item in the previous column. */
let branchOpenTimer = null;
let branchCloseTimer = null;
let branchCascadeTimer = null;

function branchButton(dir) {
  return dir === 'back' ? $('#btn-back') : $('#btn-forward');
}

function branchBox(dir) {
  return dir === 'back' ? $('#back-branches') : $('#forward-branches');
}

function branchFirstItems(dir, tab) {
  if (dir === 'back') return L.backAncestors(tab.nodes, tab.currentNodeId);
  return L.branchChildren(tab.nodes, tab.currentNodeId);
}

function branchMenuAvailable(dir) {
  const tab = activeTab();
  const cur = currentNode(tab);
  if (!tab || !cur || overlayOpen() || crossHover) return false;
  if (widgetGalleryOpen || splashOpen || onboardingOpen) return false;
  return (
    branchFirstItems(dir, tab).length > 0 ||
    portalsFor(tab, tab.currentNodeId).length > 0
  );
}

function scheduleBranchMenu(dir) {
  clearTimeout(branchCloseTimer);
  branchCloseTimer = null;
  if (branchMenu && branchMenu.dir === dir) return;
  if (branchOpenTimer) return;
  if (!branchMenuAvailable(dir)) return;
  branchOpenTimer = setTimeout(() => {
    branchOpenTimer = null;
    openBranchMenu(dir);
  }, BRANCH_OPEN_DELAY_MS);
}

function scheduleCloseBranchMenu() {
  clearTimeout(branchOpenTimer);
  branchOpenTimer = null;
  if (!branchMenu) return;
  clearTimeout(branchCloseTimer);
  branchCloseTimer = setTimeout(() => {
    branchCloseTimer = null;
    closeBranchMenu();
  }, BRANCH_CLOSE_DELAY_MS);
}

function openBranchMenu(dir) {
  if (!branchMenuAvailable(dir)) return;
  closeMiniTree();
  if (branchMenu && branchMenu.dir !== dir) closeBranchMenu();
  const tab = activeTab();
  branchMenu = {
    dir,
    tabId: tab.id,
    nodeId: tab.currentNodeId,
    focusColumn: 0,
    focusNodeId: null,
    columns: [
      { sourceId: tab.currentNodeId, items: branchFirstItems(dir, tab) }
    ]
  };
  branchMenu.focusNodeId = branchMenu.columns[0].items[0] || null;
  renderBranchMenu();
  /* Mirror open state to the main process so page-focus
     arrow/Enter/Esc/Tab are routed here while the cascade
     is up (it never takes keyboard focus itself). */
  if (branchMenu && api.setBranchMenu) api.setBranchMenu(true);
}

function closeBranchMenu() {
  clearTimeout(branchOpenTimer);
  clearTimeout(branchCloseTimer);
  clearTimeout(branchCascadeTimer);
  branchOpenTimer = branchCloseTimer = branchCascadeTimer = null;
  if (!branchMenu) return;
  const dir = branchMenu.dir;
  branchMenu = null;
  if (api.setBranchMenu) api.setBranchMenu(false);
  const box = branchBox(dir);
  box.hidden = true;
  box.innerHTML = '';
  branchButton(dir).setAttribute('aria-expanded', 'false');
  syncVisibility();
}

/* Cascade from the item at (columnIndex, nodeId): deeper columns
   are replaced by that node's children (or dropped when it is a
   leaf). No-op when the cascade already shows exactly that, so
   re-rendering under a stationary cursor cannot loop. Returns
   true when the columns changed. */
function branchCascade(columnIndex, nodeId) {
  if (!branchMenu) return false;
  const tab = tabById(branchMenu.tabId);
  if (!tab || !tab.nodes[nodeId]) return false;
  const kids = L.branchChildren(tab.nodes, nodeId);
  const next = branchMenu.columns[columnIndex + 1];
  if (kids.length && next && next.sourceId === nodeId) return false;
  if (!kids.length && branchMenu.columns.length === columnIndex + 1) {
    return false;
  }
  branchMenu.columns = branchMenu.columns.slice(0, columnIndex + 1);
  if (kids.length) {
    branchMenu.columns.push({ sourceId: nodeId, items: kids });
  }
  renderBranchMenu();
  return true;
}

function scheduleBranchCascade(columnIndex, nodeId) {
  clearTimeout(branchCascadeTimer);
  branchCascadeTimer = setTimeout(() => {
    branchCascadeTimer = null;
    branchCascade(columnIndex, nodeId);
  }, BRANCH_CASCADE_DELAY_MS);
}

/* One row in a cascade column. Badges mark the plain back /
   forward destinations and the current node when it turns up in
   a cascaded column (back-hover sibling branches). */
function branchItem(tab, nodeId, columnIndex, column) {
  const node = tab.nodes[nodeId];
  const onPath =
    branchMenu.columns[columnIndex + 1] &&
    branchMenu.columns[columnIndex + 1].sourceId === nodeId;
  const item = el(
    'button',
    'branch-item' +
      (onPath ? ' path' : '') +
      (nodeId === branchMenu.nodeId ? ' origin' : '')
  );
  item.type = 'button';
  item.setAttribute('role', 'menuitem');
  item.dataset.nodeId = nodeId;
  item.dataset.column = String(columnIndex);
  item.appendChild(siteIcon(tab, node.url, 'site-icon fwd-icon'));
  const main = el('span', 'branch-main');
  const label =
    node.title ||
    (node.url === HOME ? tr('common.home') : L.shortUrlLabel(node.url, 30));
  const titleEl = el('span', 'branch-title', label);
  titleEl.title = (node.title ? node.title + '\n' : '') + node.url;
  main.appendChild(titleEl);
  const sub = el('span', 'branch-sub');
  if (node.url !== HOME) {
    sub.appendChild(el('span', 'branch-url', L.shortUrlLabel(node.url, 30)));
  }
  const opened = L.formatOpenedTime(
    node.lastOpenedAt || node.createdAt,
    Date.now()
  );
  if (opened) sub.appendChild(el('span', 'branch-time', opened));
  const isMainChild =
    columnIndex > 0 || branchMenu.dir === 'forward'
      ? L.forwardTarget(tab.nodes, column.sourceId) === nodeId &&
        !(branchMenu.dir === 'back' && columnIndex === 0)
      : false;
  if (
    branchMenu.dir === 'back' &&
    columnIndex === 0 &&
    nodeId === column.items[0]
  ) {
    sub.appendChild(el('span', 'branch-badge', tr('ui.back')));
  } else if (isMainChild) {
    sub.appendChild(el('span', 'branch-badge', tr('ui.forward')));
  }
  if (nodeId === branchMenu.nodeId && columnIndex > 0) {
    sub.appendChild(el('span', 'branch-badge', tr('ui.current')));
  }
  main.appendChild(sub);
  item.appendChild(main);
  const kids = L.branchChildren(tab.nodes, nodeId);
  if (kids.length) {
    item.appendChild(el('span', 'branch-count', String(kids.length)));
    item.appendChild(el('span', 'branch-arrow', '▸'));
  }
  item.addEventListener('mouseenter', () => {
    scheduleBranchCascade(columnIndex, nodeId);
  });
  item.addEventListener('click', () => {
    closeBranchMenu();
    jumpToNode(tab, nodeId);
  });
  return item;
}

function renderBranchMenu() {
  const tab = branchMenu ? tabById(branchMenu.tabId) : null;
  const box = branchMenu ? branchBox(branchMenu.dir) : null;
  if (!tab || tab.currentNodeId !== branchMenu.nodeId) {
    closeBranchMenu();
    return;
  }
  /* Preserve each column's scroll position across re-renders. */
  const scrolls = [...box.querySelectorAll('.branch-col')].map(
    (c) => c.scrollTop
  );
  const boxScrollLeft = box.scrollLeft;
  box.innerHTML = '';
  const count = branchMenu.columns.length;
  /* Shrink columns to fit, then let the box scroll sideways. */
  const avail = window.innerWidth - 16;
  const gap = 8;
  let colW = 264;
  if (count * colW + (count - 1) * gap > avail) {
    colW = Math.max(156, Math.floor((avail - (count - 1) * gap) / count));
  }
  box.style.setProperty('--branch-col-w', colW + 'px');
  box.classList.toggle('dense', colW < 216);
  branchMenu.columns.forEach((column, columnIndex) => {
    if (!column.items.length) return;
    const col = el('div', 'branch-col');
    col.dataset.column = String(columnIndex);
    for (const nodeId of column.items) {
      if (tab.nodes[nodeId]) {
        col.appendChild(branchItem(tab, nodeId, columnIndex, column));
      }
    }
    box.appendChild(col);
    if (scrolls[columnIndex]) col.scrollTop = scrolls[columnIndex];
  });
  /* Teleporter portal column: the cascade's dedicated
     direction, east of the history columns. */
  const cascadePortals = portalsFor(tab, branchMenu.nodeId);
  if (cascadePortals.length) {
    const col = el('div', 'branch-col tp-branch-col');
    col.appendChild(el('div', 'tp-branch-head', tr('teleporter.title')));
    for (const portal of cascadePortals) {
      const target = portal.resolved || portal.other;
      const item = el(
        'button',
        'branch-item tp-branch' + (portal.dormant ? ' dormant' : '')
      );
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.dataset.portal = portal.link.id;
      item.style.borderColor = portal.link.color;
      const dot = el('span', 'tp-dot');
      dot.style.background = portal.link.color;
      item.appendChild(dot);
      const main = el('span', 'branch-main');
      main.appendChild(
        el(
          'span',
          'branch-title',
          (portal.link.name || tr('teleporter.unnamed')) +
            ' → ' +
            teleporterNodeLabel(target)
        )
      );
      main.appendChild(
        el(
          'span',
          'branch-sub',
          teleporterSectionName(target.mode, target.sectionId) +
            (portal.dormant
              ? ' · ' + tr('teleporter.dormantShort')
              : '')
        )
      );
      item.appendChild(main);
      item.addEventListener('click', () => {
        if (portal.dormant) {
          showToast(tr('teleporter.dormant'));
          return;
        }
        closeBranchMenu();
        jumpThroughTeleporter(portal);
      });
      item.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openContextMenu(
          [
            {
              label: tr('teleporter.edit'),
              icon: 'pencil',
              fn: () => openTeleporterEditDialog(portal.link)
            },
            {
              label: tr('teleporter.delete'),
              icon: 'trash',
              fn: () => deleteTeleporter(portal.link.id)
            }
          ],
          { x: e.clientX, y: e.clientY }
        );
      });
      col.appendChild(item);
    }
    box.appendChild(col);
  }
  box.hidden = false;
  /* Hang under the button, sliding left so nothing runs off the
     right edge; the box itself is capped to the window. */
  const btn = branchButton(branchMenu.dir).getBoundingClientRect();
  const width = box.getBoundingClientRect().width;
  const left = Math.max(8, Math.min(btn.left, window.innerWidth - width - 8));
  box.style.left = left + 'px';
  box.style.top = btn.bottom + 6 + 'px';
  box.scrollLeft = boxScrollLeft;
  branchButton(branchMenu.dir).setAttribute('aria-expanded', 'true');
  syncVisibility();
}

function branchFocusItem(columnIndex, nodeId) {
  if (!branchMenu) return false;
  branchMenu.focusColumn = columnIndex;
  branchMenu.focusNodeId = nodeId;
  const box = branchBox(branchMenu.dir);
  const item = box.querySelector(
    `.branch-item[data-column="${columnIndex}"][data-node-id="${nodeId}"]`
  );
  if (item) item.focus();
  /* Re-mirror so the visible clone shows the focus ring on
     the same item (the real DOM is hidden behind the page). */
  syncVisibility();
  return !!item;
}

/* Cascade keyboard operation, shared by every focus route:
   chrome focus (box/document keydown), page focus (main
   process routes cross-* shortcuts here), and overlay focus
   (panel mirror forwards keydown). The tracked focus item is
   authoritative because real DOM focus may sit in the page
   view while the cascade is up. */
function branchMenuKey(key) {
  if (!branchMenu) return false;
  const tab = tabById(branchMenu.tabId);
  if (!tab) return false;
  const box = branchBox(branchMenu.dir);
  if (key === 'Escape') {
    closeBranchMenu();
    return true;
  }
  /* Portal column focus is tracked by DOM focus only. */
  const active = document.activeElement;
  const portalItem =
    active && box.contains(active) && active.dataset && active.dataset.portal
      ? active
      : null;
  if (portalItem) {
    const portalItems = [...box.querySelectorAll('.tp-branch')];
    const at = portalItems.indexOf(portalItem);
    if (key === 'Enter') {
      portalItem.click();
      return true;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const next = portalItems[at + (key === 'ArrowDown' ? 1 : -1)];
      if (next) next.focus();
      return true;
    }
    if (key === 'ArrowLeft') {
      const cols = branchMenu.columns;
      if (cols.length && cols[cols.length - 1].items.length) {
        branchFocusItem(cols.length - 1, cols[cols.length - 1].items[0]);
      }
      return true;
    }
    return false;
  }
  let columnIndex = branchMenu.focusColumn || 0;
  let nodeId = branchMenu.focusNodeId;
  if (
    !branchMenu.columns[columnIndex] ||
    !branchMenu.columns[columnIndex].items.includes(nodeId)
  ) {
    columnIndex = 0;
    nodeId = branchMenu.columns[0] && branchMenu.columns[0].items[0];
  }
  if (!nodeId) {
    /* Portal-only cascade: first arrow lands on a portal. */
    const firstPortal = box.querySelector('.tp-branch');
    if (firstPortal && key.startsWith('Arrow')) {
      firstPortal.focus();
      syncVisibility();
      return true;
    }
    return false;
  }
  const column = branchMenu.columns[columnIndex];
  if (key === 'Enter') {
    closeBranchMenu();
    jumpToNode(tab, nodeId);
    return true;
  }
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    const at = column.items.indexOf(nodeId);
    const next = column.items[at + (key === 'ArrowDown' ? 1 : -1)];
    if (next) branchFocusItem(columnIndex, next);
    else branchFocusItem(columnIndex, nodeId);
    return true;
  }
  if (key === 'ArrowRight') {
    const kids = L.branchChildren(tab.nodes, nodeId);
    if (!kids.length) {
      const firstPortal = box.querySelector('.tp-branch');
      if (firstPortal) {
        firstPortal.focus();
        syncVisibility();
      }
      return true;
    }
    branchCascade(columnIndex, nodeId);
    if (branchMenu) branchFocusItem(columnIndex + 1, kids[0]);
    return true;
  }
  if (key === 'ArrowLeft') {
    if (columnIndex === 0) return true;
    const sourceId = column.sourceId;
    branchMenu.columns = branchMenu.columns.slice(0, columnIndex);
    renderBranchMenu();
    if (branchMenu) branchFocusItem(columnIndex - 1, sourceId);
    return true;
  }
  return false;
}

function bindBranchMenu(dir) {
  const btn = branchButton(dir);
  const box = branchBox(dir);
  btn.addEventListener('mouseenter', () => {
    if (hoverClickMode()) scheduleCrossHoverFromNav(dir);
    else scheduleBranchMenu(dir);
  });
  btn.addEventListener('mouseleave', () => {
    if (hoverClickMode()) scheduleCloseCrossHover();
    else scheduleCloseBranchMenu();
  });
  box.addEventListener('mouseenter', () => {
    clearTimeout(branchCloseTimer);
    branchCloseTimer = null;
  });
  box.addEventListener('mouseleave', scheduleCloseBranchMenu);

  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && hoverClickMode()) {
      const target = crossNavTarget(dir);
      if (target && crossHoverAvailable()) {
        e.preventDefault();
        openCrossHover({ focusId: target });
      }
    } else if (e.key === 'ArrowDown' && branchMenuAvailable(dir)) {
      e.preventDefault();
      clearTimeout(branchOpenTimer);
      branchOpenTimer = null;
      openBranchMenu(dir);
      if (branchMenu) {
        branchFocusItem(0, branchMenu.columns[0].items[0]);
      }
    } else if (e.key === 'Escape' && branchMenu) {
      closeBranchMenu();
    }
  });
  box.addEventListener('keydown', (e) => {
    if (!branchMenu || branchMenu.dir !== dir) return;
    if (branchMenuKey(e.key)) {
      e.preventDefault();
      if (e.key === 'Escape') btn.focus();
    }
  });
}

/* Mini tree: hovering ・ shows the neighbourhood of the current
   node (grandparent / parent and its siblings / current and its
   siblings / children / grandchildren) as depth columns, so the
   surroundings can be taken in at a glance and clicked through.
   Clicking ・ still opens the full tree panel; the hover menus
   on ← / → is Hover & Click. */
let miniTree = null; // {tabId, nodeId}
let miniOpenTimer = null;
let miniCloseTimer = null;

function miniTreeAvailable() {
  if (hoverClickMode()) return false;
  const tab = activeTab();
  const cur = currentNode(tab);
  if (!tab || !cur || overlayOpen() || crossHover) return false;
  if (widgetGalleryOpen || splashOpen || onboardingOpen) return false;
  return true;
}

function scheduleMiniTree() {
  clearTimeout(miniCloseTimer);
  miniCloseTimer = null;
  if (miniTree || miniOpenTimer) return;
  if (!miniTreeAvailable()) return;
  miniOpenTimer = setTimeout(() => {
    miniOpenTimer = null;
    openMiniTree();
  }, BRANCH_OPEN_DELAY_MS);
}

function scheduleCloseMiniTree() {
  clearTimeout(miniOpenTimer);
  miniOpenTimer = null;
  if (!miniTree) return;
  clearTimeout(miniCloseTimer);
  miniCloseTimer = setTimeout(() => {
    miniCloseTimer = null;
    closeMiniTree();
  }, BRANCH_CLOSE_DELAY_MS);
}

function openMiniTree() {
  if (!miniTreeAvailable()) return;
  closeBranchMenu();
  const tab = activeTab();
  miniTree = { tabId: tab.id, nodeId: tab.currentNodeId };
  renderMiniTree();
}

function closeMiniTree() {
  clearTimeout(miniOpenTimer);
  clearTimeout(miniCloseTimer);
  miniOpenTimer = miniCloseTimer = null;
  if (!miniTree) return;
  miniTree = null;
  const box = $('#mini-tree');
  box.hidden = true;
  box.innerHTML = '';
  $('#btn-worldline').setAttribute('aria-expanded', 'false');
  syncVisibility();
}

function renderMiniTree() {
  const tab = miniTree ? tabById(miniTree.tabId) : null;
  const box = $('#mini-tree');
  if (!tab || tab.currentNodeId !== miniTree.nodeId) {
    closeMiniTree();
    return;
  }
  const columns = L.miniTreeColumns(tab.nodes, miniTree.nodeId, 7);
  box.innerHTML = '';
  for (const column of columns) {
    const col = el('div', 'mini-col');
    col.dataset.depth = String(column.depth);
    for (const nodeId of column.items) {
      const node = tab.nodes[nodeId];
      if (!node) continue;
      const chip = el(
        'button',
        'mini-node' + (nodeId === miniTree.nodeId ? ' current' : '')
      );
      chip.type = 'button';
      chip.setAttribute('role', 'menuitem');
      chip.dataset.nodeId = nodeId;
      chip.appendChild(siteIcon(tab, node.url, 'site-icon fwd-icon'));
      const label =
        node.title ||
        (node.url === HOME ? tr('common.home') : L.shortUrlLabel(node.url, 24));
      const titleEl = el('span', 'mini-title', label);
      titleEl.title = (node.title ? node.title + '\n' : '') + node.url;
      chip.appendChild(titleEl);
      chip.addEventListener('click', () => {
        closeMiniTree();
        jumpToNode(tab, nodeId);
      });
      col.appendChild(chip);
    }
    if (column.more > 0) {
      col.appendChild(el('div', 'mini-more', '+' + column.more));
    }
    box.appendChild(col);
  }
  const miniPortals = portalsFor(tab, miniTree.nodeId);
  if (miniPortals.length) {
    const row = el('div', 'mini-portals');
    for (const portal of miniPortals) {
      const target = portal.resolved || portal.other;
      const chip = el(
        'button',
        'mini-node tp-mini' + (portal.dormant ? ' dormant' : ''),
        '◎ ' +
          (portal.link.name || tr('teleporter.unnamed')) +
          ' → ' +
          teleporterNodeLabel(target)
      );
      chip.type = 'button';
      chip.style.borderColor = portal.link.color;
      chip.title = portal.dormant ? tr('teleporter.dormant') : target.url;
      chip.addEventListener('click', () => {
        if (portal.dormant) {
          showToast(tr('teleporter.dormant'));
          return;
        }
        closeMiniTree();
        jumpThroughTeleporter(portal);
      });
      chip.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openContextMenu(
          [
            {
              label: tr('teleporter.edit'),
              icon: 'pencil',
              fn: () => openTeleporterEditDialog(portal.link)
            },
            {
              label: tr('teleporter.delete'),
              icon: 'trash',
              fn: () => deleteTeleporter(portal.link.id)
            }
          ],
          { x: e.clientX, y: e.clientY }
        );
      });
      row.appendChild(chip);
    }
    box.appendChild(row);
  }
  /* Hang under the ・ button, centred on it where possible, and
     always inside the window: columns shrink first, then the
     box scrolls sideways; columns scroll vertically. */
  const btn = $('#btn-worldline').getBoundingClientRect();
  const top = btn.bottom + 6;
  const colCount = Math.max(1, columns.length);
  const availW = window.innerWidth - 16;
  const colW = Math.max(
    116,
    Math.min(168, Math.floor((availW - 20 - (colCount - 1) * 14) / colCount))
  );
  box.style.setProperty('--mini-col-w', colW + 'px');
  box.style.setProperty(
    '--mini-col-maxh',
    Math.max(140, window.innerHeight - top - 32) + 'px'
  );
  box.hidden = false;
  const width = box.getBoundingClientRect().width;
  const centred = btn.left + btn.width / 2 - width / 2;
  box.style.left =
    Math.max(8, Math.min(centred, window.innerWidth - width - 8)) + 'px';
  box.style.top = top + 'px';
  $('#btn-worldline').setAttribute('aria-expanded', 'true');
  syncVisibility();
}

function bindMiniTree() {
  const btn = $('#btn-worldline');
  const box = $('#mini-tree');
  btn.addEventListener('mouseenter', () => {
    if (hoverClickMode()) scheduleCrossHoverFromCentre();
    else scheduleMiniTree();
  });
  btn.addEventListener('mouseleave', () => {
    if (hoverClickMode()) scheduleCloseCrossHover();
    else scheduleCloseMiniTree();
  });
  box.addEventListener('mouseenter', () => {
    clearTimeout(miniCloseTimer);
    miniCloseTimer = null;
  });
  box.addEventListener('mouseleave', scheduleCloseMiniTree);
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && miniTreeAvailable()) {
      e.preventDefault();
      clearTimeout(miniOpenTimer);
      miniOpenTimer = null;
      openMiniTree();
      const current = box.querySelector('.mini-node.current');
      if (current) current.focus();
    } else if (e.key === 'Escape' && miniTree) {
      closeMiniTree();
    }
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMiniTree();
      btn.focus();
    }
  });
}

/* Hover & Click (cross popup). Two ways in, chosen by the
   navHoverMode setting:
   - 'cascade': ← / → hover opens the cascade columns above;
     this popup is the keyboard-only Tab variant.
   - 'hoverclick': ← / → hover opens this popup instead (back
     focuses the parent, forward focuses the forward child),
     and hovering the centre ・ button opens it on the current
     node (clicking ・ still opens the full tree panel).
   - 'hoverclick-vertical' (experimental): same entry points,
     but the cross is rotated 90° — ancestors stack upward
     from the focus (parent immediately above), children
     stack downward, and the previous / next siblings sit
     left / right of the focus. The popup stays three chips
     wide however deep the tree gets, at the cost of height.
   - 'hoverclick-cascade-layout' (C-LH&C): H&C operation on a
     cascade layout. The current node sits at the top of a
     spine, its children in the row above it, and ancestors
     extend downward (parent immediately below, then
     grandparent…); each ancestor's other branches extend
     sideways to the right from that ancestor's own row, like
     cascade columns laid on their side — but only while that
     ancestor is hovered (or keyboard-focused), so normally
     just the spine (children / current / ancestors) shows.
     Chip positions are
     fixed for the session (cached per node), so hovering
     only moves the focus highlight — existing chips never
     move, and spatial memory keeps working. Newly revealed
     nodes take free slots without displacing old ones.
   - 'hoverclick-tree-view' (T-VH&C): a mini tree in a
     fixed card that always sits under the ・ (H&C) button —
     its shape, size, position and orientation never change,
     whatever the focus, hover or content. This is NOT the
     normal H&C: the popup itself never shifts to keep a
     hovered chip under the cursor; only the tree inside the
     card slides with an animation so the new focus lands in
     the centre. Focus node in the centre, recent ancestors
     to its left, children to its right, previous / next
     siblings above / below, parent-child connector lines
     between them, big chips packed tight. Uncles (the
     parent's siblings, above / below the parent) and
     nephews (a sibling's child, in the children column on
     the sibling's row) join only where a cell is left free
     after children and ancestors — they never displace
     either. Arrow keys are
     the main operation (← parent, → child, ↑↓ siblings,
     Enter jumps, Esc/Tab closes); hovering a chip moves the
     focus to it (the tree slides inside the fixed card),
     click jumps, and there is no dragging.
   - 'gravity' (Gravity): a gravity well in a fixed card
     under the ・ button. The focus is the centre and
     relatives orbit at a distance matching how close the
     relation is (parent / children near, siblings a little
     further, grandparent / uncles / nephews / older
     ancestors on the far ring), each chip labelled with its
     relation, dashed rings marking near / far, curved
     parent-child connectors. Arrow keys move focus to the
     nearest node in that direction, hover focuses, click
     jumps; the focused node becomes the new centre and the
     rest glide to their new orbits. Card fixed, no drag.
   Layout is a small transparent cross under the ・ button:
   ancestors in a row to the left of the focus (parent
   immediately left, then grandparent, great-grandparent…
   youngest first, receding leftward), focus centre,
   children right, siblings in the centre column above/below
   the focus (previous above, next below). Only the most
   recent ancestors show (hcAncestorCount, default 3); older
   ones collapse into an ellipsis chip (clicking it jumps
   to the next hidden ancestor), so the popup stays small
   on deep trees. No connector
   lines — compact chips floating over the page on a
   transparent overlay, the page showing through between them.
   Mouse: hovering a chip re-centres the popup on that node
   WITHOUT moving the chip on screen — the popup origin shifts
   by exactly the offset between the old centre and the hovered
   chip, so the cursor stays on the node that just became the
   centre and exploration can continue without moving the
   mouse. Repeated hovering drifts the popup across the screen;
   right-drag repositions it (context menu suppressed).
   Keyboard: while the mouse is not touching the popup, arrow
   keys move the focus inside a popup fixed under the ・ button
   (no shifting — there is no hover position to preserve).
   Mouse touching the popup switches back to hover-follow.
   Tab opens it in both modes; Enter jumps, Esc/Tab closes. */
let crossHover = null;
/* {tabId, originId, focusId, returnFocus, anchor:{x,y},
    mouseInside, hoverOpened}
   anchor is the position (main-window content coordinates)
   the centre chip's centre must occupy. The chips themselves
   are painted by a transparent overlay view above the page
   (see main.js); this renderer owns the state and sends chip
   payloads, the overlay forwards pointer events back. */
let crossChips = []; // last payload chips, with dx/dy from anchor
let crossOpenTimer = null;
let crossCloseTimer = null;
let crossFocusTimer = null;
let crossBranchHideTimer = null;
let crossSessionSeq = 0;
/* Short enough that re-centring feels like it follows the
   cursor, long enough that passing over a chip on the way to
   another one does not re-centre twice. The open delay is
   shorter than the cascade's: hovering the centre button is
   a deliberate gesture, and 260ms read as a stutter. */
const CROSS_HOVER_FOCUS_DELAY_MS = 65;
const CROSS_OPEN_DELAY_MS = 160;
const CROSS_CLOSE_DELAY_MS = 320;

function hoverClickMode() {
  return !!(
    state &&
    state.settings &&
    (state.settings.navHoverMode === 'hoverclick' ||
      state.settings.navHoverMode === 'hoverclick-vertical' ||
      state.settings.navHoverMode === 'hoverclick-cascade-layout' ||
      state.settings.navHoverMode === 'hoverclick-tree-view' ||
      state.settings.navHoverMode === 'gravity')
  );
}
function verticalHoverClickMode() {
  return !!(
    state &&
    state.settings &&
    state.settings.navHoverMode === 'hoverclick-vertical'
  );
}
function cascadeLayoutHoverClickMode() {
  return !!(
    state &&
    state.settings &&
    state.settings.navHoverMode === 'hoverclick-cascade-layout'
  );
}
function treeViewHoverClickMode() {
  return !!(
    state &&
    state.settings &&
    state.settings.navHoverMode === 'hoverclick-tree-view'
  );
}
function gravityMode() {
  return !!(
    state && state.settings && state.settings.navHoverMode === 'gravity'
  );
}
/* Fixed-card orientations (T-VH&C, Gravity): the card sits
   under the H&C button and never moves; only the inside
   rearranges when focus moves. */
function fixedCardOrientation(orientation) {
  return orientation === 'tree-view' || orientation === 'gravity';
}
/* Layouts whose chip positions are fixed for the session
   (C-LH&C): the anchor never shifts to the hovered chip,
   only the focus highlight moves. T-VH&C is not one: its
   focus stays in the card centre and the tree slides. */
function fixedLayoutOrientation(orientation) {
  return orientation === 'cascade-layout';
}
/* Orientation of the open popup (fixed per session, so a
   settings change cannot rotate a popup mid-hover), or of
   the next one to open when none is open. */
function crossOrientation() {
  if (crossHover && crossHover.orientation) return crossHover.orientation;
  if (cascadeLayoutHoverClickMode()) return 'cascade-layout';
  if (treeViewHoverClickMode()) return 'tree-view';
  if (gravityMode()) return 'gravity';
  return verticalHoverClickMode() ? 'vertical' : 'horizontal';
}

/* Recent-ancestor cap for the cross popup. 0 means all. */
function crossAncestorLimit() {
  const v = state && state.settings ? state.settings.hcAncestorCount : 3;
  return [1, 2, 3, 4, 5].includes(v) ? v : v === 0 ? Infinity : 3;
}
function crossAncestorSlots(tab, focusId) {
  const ancestors = L.backAncestors(tab.nodes, focusId).length;
  const limit = crossAncestorLimit();
  return Math.min(ancestors, limit) + (ancestors > limit ? 1 : 0);
}
/* Keep the whole cross on screen when hover re-centres it.
   Without this, exploring leftwards eventually pushed the
   ancestor row off the left edge and the old code slid the
   row right over the focus chip, so chips overlapped and a
   click landed on a different node than the one hovered.
   Clamping the anchor instead slides the whole popup: the
   hovered chip may move a little from the cursor at the
   screen edge, but chips never overlap. */
function clampCrossAnchor(anchor, tab, focusId, preserveCursor, orientation) {
  const hood = L.crossNeighbourhood(tab.nodes, focusId);
  const slots = crossAncestorSlots(tab, focusId);
  /* Ancestors themselves must fit; the ellipsis chip may
     fall off the far edge instead (rendering drops it
     then), which keeps the nearest ancestors visible. */
  const ancestors = L.backAncestors(tab.nodes, focusId).length;
  const hidden = ancestors > crossAncestorLimit();
  const sibs = hood ? hood.siblings : [focusId];
  const at = sibs.indexOf(focusId);
  let minX, maxX, minY, maxY;
  if (fixedCardOrientation(orientation || crossOrientation())) {
    /* T-VH&C / Gravity: the popup is a fixed card under the ・ button.
       Its position never changes — not for hover, not for
       keyboard focus, not to fit the window — so any anchor
       a caller proposes is replaced by the fixed one. Only
       the tree inside the card slides. */
    const fixedOrientation = orientation || crossOrientation();
    return crossHover && crossHover.orientation === fixedOrientation
      ? { ...crossHover.anchor }
      : crossInitialAnchor(focusId, fixedOrientation);
  } else if ((orientation || crossOrientation()) === 'cascade-layout') {
    /* Spine at the anchor column, branches/children extending
       right (up to four columns over), children one row above
       the anchor and ancestors (plus ellipsis) below it. */
    minX = CROSS_CHIP_W / 2 + 8;
    maxX =
      window.innerWidth - 4 * CROSS_COL_DX - CROSS_CHIP_W / 2 - 8;
    minY = CROSS_ROW_DY + CROSS_CHIP_H / 2 + 8;
    maxY =
      window.innerHeight - slots * CROSS_ROW_DY - CROSS_CHIP_H / 2 - 8;
  } else if ((orientation || crossOrientation()) === 'vertical') {
    /* Ancestors stack upward, children downward, previous /
       next sibling left / right of the focus. */
    minY =
      (preserveCursor && hidden ? slots - 1 : slots) * CROSS_ROW_DY +
      CROSS_CHIP_H / 2 +
      8;
    const kidRows = hood ? Math.min(hood.children.length, CROSS_MAX_CHILDREN) : 0;
    maxY =
      window.innerHeight - kidRows * CROSS_ROW_DY - CROSS_CHIP_H / 2 - 8;
    minX = (at > 0 ? CROSS_COL_DX : 0) + CROSS_CHIP_W / 2 + 8;
    maxX =
      window.innerWidth -
      (at < sibs.length - 1 ? CROSS_COL_DX : 0) -
      CROSS_CHIP_W / 2 -
      8;
  } else {
    minX =
      (preserveCursor && hidden ? slots - 1 : slots) * CROSS_COL_DX +
      CROSS_CHIP_W / 2 +
      8;
    const hasKids = !!(hood && hood.children.length);
    maxX =
      window.innerWidth - (hasKids ? CROSS_COL_DX : 0) - CROSS_CHIP_W / 2 - 8;
    const up = Math.min(2, Math.max(0, at));
    const down = Math.min(2, Math.max(0, sibs.length - 1 - at));
    minY = up * CROSS_ROW_DY + CROSS_CHIP_H / 2 + 8;
    maxY =
      window.innerHeight - down * CROSS_ROW_DY - CROSS_CHIP_H / 2 - 8;
  }
  let x = Math.min(Math.max(anchor.x, minX), Math.max(minX, maxX));
  let y = Math.min(Math.max(anchor.y, minY), Math.max(minY, maxY));
  if (preserveCursor) {
    /* Never slide the popup so far that a different chip
       lands under the stationary cursor: that chip would
       hover itself and exploration would run away on its
       own. Half a column/row of slide leaves the cursor in
       the gap between chips, and rendering truncates
       whatever no longer fits. */
    const halfCol =
      (orientation || crossOrientation()) === 'tree-view'
        ? CROSS_TV_COL_DX / 2
        : CROSS_COL_DX / 2;
    const halfRow =
      (orientation || crossOrientation()) === 'tree-view'
        ? CROSS_TV_ROW_DY / 2
        : CROSS_ROW_DY / 2;
    x = Math.min(Math.max(x, anchor.x - halfCol), anchor.x + halfCol);
    y = Math.min(Math.max(y, anchor.y - halfRow), anchor.y + halfRow);
  }
  return { x: Math.round(x), y: Math.round(y) };
}

function editableFocus() {
  const a = document.activeElement;
  if (!a || a === document.body) return false;
  if (a.isContentEditable) return true;
  if (/INPUT|TEXTAREA|SELECT/.test(a.tagName || '')) return true;
  const role = a.getAttribute && a.getAttribute('role');
  return ['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton'].includes(
    role
  );
}

function crossHoverAvailable() {
  const tab = state ? activeTab() : null;
  if (!tab || !currentNode(tab) || overlayOpen()) return false;
  if (widgetGalleryOpen || splashOpen || onboardingOpen) return false;
  if (!$('#findbar').hidden) return false;
  return true;
}

/* Fixed home position: popup hangs just under the ・ button,
   the ancestor row extending left from the centre chip. With
   a deep ancestor chain the anchor moves right just enough
   for the whole row to fit inside the window's left edge,
   so the oldest ancestor stays visible instead of the row
   sliding right over the focus. */
function crossInitialAnchor(focusId, orientation) {
  const btn = $('#btn-worldline').getBoundingClientRect();
  const tab = activeTab();
  if ((orientation || crossOrientation()) === 'gravity') {
    /* Gravity fixed card: under the ・ button, left edge
       aligned with the button, top edge 8px below it (same
       anti-flicker gap as T-VH&C). The anchor is the card
       centre, where the focus chip sits. */
    const reserve =
      tab && crossPortalReserve(tab) ? CROSS_GRAVITY_PORTAL_H : 0;
    return {
      x: Math.round(btn.left + CROSS_GRAVITY_CARD_W / 2),
      y: Math.round(btn.bottom + 8 + (CROSS_GRAVITY_CARD_H + reserve) / 2)
    };
  }
  if ((orientation || crossOrientation()) === 'tree-view') {
    /* T-VH&C fixed card: always under the ・ (H&C) button,
       left edge aligned with the button's left edge and top
       edge 8px below the button. The card width follows the
       ancestors-shown setting (see crossTvAncestorCols), so
       reducing that count shrinks the card instead of leaving
       empty space on its left, and raising it widens the
       card; within one open session the width is captured
       and never changes. The anchor is the focus chip's
       centre inside that card. Nothing about the focus, the
       hover or the tree's shape moves
       it — unlike normal H&C, where the popup shifts so the
       hovered chip stays under the cursor. The 8px gap (and
       the overlay view top 2px below the button, see
       renderCrossHover) keeps the transparent overlay from
       covering the button and flickering the popup
       open/closed on hover, as in v37. */
    return {
      x: Math.round(
        btn.left + crossTvFocusX(crossTvAncestorColsForSetting())
      ),
      y: Math.round(btn.bottom + 8 + CROSS_TV_FOCUS_Y)
    };
  }
  if ((orientation || crossOrientation()) === 'cascade-layout') {
    /* The spine hangs below the ・ button: children one row
       above the anchor must clear the toolbar (and the
       overlay's slack row), ancestors extend downward from
       there. The anchor column sits under the button; branch
       rows extend right from it. */
    const y = Math.round(btn.bottom + 129);
    const x = Math.round(btn.left + btn.width / 2);
    if (tab && focusId && tab.nodes[focusId]) {
      return clampCrossAnchor({ x, y }, tab, focusId, false, 'cascade-layout');
    }
    return { x, y };
  }
  if ((orientation || crossOrientation()) === 'vertical') {
    /* The ancestor stack hangs upward from the focus, so the
       focus sits far enough below the toolbar for the whole
       stack (plus the overlay view's top slack row) to
       clear it — a transparent overlay over the toolbar
       would eat its hover and clicks. */
    const slots =
      tab && focusId && tab.nodes[focusId]
        ? crossAncestorSlots(tab, focusId)
        : 0;
    const y = Math.round(btn.bottom + 57 + slots * CROSS_ROW_DY);
    const x = Math.max(216, Math.round(btn.left + btn.width / 2 + CROSS_COL_DX));
    if (tab && focusId && tab.nodes[focusId]) {
      return clampCrossAnchor({ x, y }, tab, focusId, false, 'vertical');
    }
    return { x, y };
  }
  /* Integer anchor: a fractional .5 here used to survive into
     the overlay view position and round differently from
     render to render, which read as a 1px tremor. The +129
     (was +93) leaves room for the overlay view's top slack
     row above the chips without the transparent window
     covering the toolbar and eating its clicks. */
  const y = Math.round(btn.bottom + 129);
  const x = Math.max(216, Math.round(btn.left + btn.width / 2 + CROSS_COL_DX));
  if (tab && focusId && tab.nodes[focusId]) {
    return clampCrossAnchor({ x, y }, tab, focusId, false, 'horizontal');
  }
  return { x, y };
}

function openCrossHover(opts) {
  opts = opts || {};
  /* The cross popup belongs to the H&C family only; in cascade
     mode the shortcut opens the cascade instead (see
     toggleExplorePopup), never this popup. */
  if (!hoverClickMode()) return false;
  if (!crossHoverAvailable()) return false;
  const suggest = document.getElementById('suggest');
  const needsSync = !!(
    branchMenu ||
    miniTree ||
    (suggest && !suggest.hidden)
  );
  closeBranchMenu();
  closeMiniTree();
  hideSuggest();
  const tab = activeTab();
  const focusId =
    opts.focusId && tab.nodes[opts.focusId]
      ? opts.focusId
      : tab.currentNodeId;
  const orientation = cascadeLayoutHoverClickMode()
    ? 'cascade-layout'
    : gravityMode()
      ? 'gravity'
      : treeViewHoverClickMode()
        ? 'tree-view'
        : verticalHoverClickMode()
          ? 'vertical'
          : 'horizontal';
  if (crossHover && crossHover.tabId === tab.id) {
    if (crossHover.orientation !== orientation) {
      /* Mode switched while open: rotate by starting a fresh
         session geometry instead of reusing the old extent. */
      crossHover.orientation = orientation;
      crossHover.session = ++crossSessionSeq;
      crossHover.winW = 0;
      crossHover.winH = 0;
      crossHover.offsetX = 0;
      crossHover.offsetY = 0;
      crossHover.lastAnchor = null;
      crossHover.layoutPositions = null;
      crossHover.hoverNodeId = null;
      crossHover.tvAncestorCols =
        orientation === 'tree-view'
          ? crossTvAncestorColsForSetting()
          : null;
      crossHover.portalReserve = crossPortalReserve(tab);
      crossHover.portalId = null;
      crossHover.lastArrow = null;
      if (fixedCardOrientation(orientation)) {
        crossHover.anchor = crossInitialAnchor(focusId, orientation);
      }
    }
    crossHover.focusId = focusId;
    /* C-LH&C positions are fixed per session: re-opening on a
       new focus must not shift the anchor (and with it every
       chip) — only the focus highlight moves. */
    if (!fixedLayoutOrientation(orientation) && !fixedCardOrientation(orientation)) {
      crossHover.anchor = crossInitialAnchor(focusId, orientation);
    }
    crossHover.hoverOpened = !!opts.hoverOpened;
    crossHover.hoverNodeId = null;
    crossHover.branchHoverSuppressed = false;
    renderCrossHover();
    if (needsSync) syncVisibility();
    return true;
  }
  crossHover = {
    tabId: tab.id,
    originId: tab.currentNodeId,
    focusId,
    returnFocus: document.activeElement,
    anchor: crossInitialAnchor(focusId, orientation),
    orientation,
    /* C-LH&C: node id -> {col, row} grid slot, assigned once
       per session so chips never move (see
       buildCascadeLayoutChips). */
    layoutPositions: null,
    /* C-LH&C: chip currently under the mouse, if any. Its
       ancestor's branch row is the one shown (see
       buildCascadeLayoutChips); null while keyboard-driven. */
    hoverNodeId: null,
    /* Set when the mouse leaves and the branch row hides, so
       the keyboard-focus fallback does not immediately bring
       it back; cleared by the next chip hover / arrow key. */
    branchHoverSuppressed: false,
    mouseInside: false,
    hoverOpened: !!opts.hoverOpened,
    /* T-VH&C ancestor columns captured at open from the
       ancestors-shown setting; the card width stays fixed
       for the whole session even if the setting changes
       while it is open. */
    tvAncestorCols:
      orientation === 'tree-view'
        ? crossTvAncestorColsForSetting()
        : null,
    /* Teleporter portal zone room, captured at open so the
       fixed card never resizes mid-session. */
    portalReserve: crossPortalReserve(tab),
    portalId: null,
    lastArrow: null,
    /* A fresh session per open: the overlay clears its chip
       pool when the session changes, so chips fade in instead
       of morphing from the previous popup's layout. The
       overlay view geometry (winW/winH/offset) is also
       per-session — see renderCrossHover. */
    session: ++crossSessionSeq,
    winW: 0,
    winH: 0,
    offsetX: 0,
    offsetY: 0,
    lastAnchor: null,
    vars: null
  };
  if (api.setCrossHover) api.setCrossHover(true);
  $('#btn-worldline').setAttribute('aria-expanded', 'true');
  renderCrossHover();
  /* Once per open, not per render: syncVisibility sends
     view-overlay/view-show IPC and the main process answers
     with a page-view setBounds, which on X11 software
     rendering repainted the page under the popup on every
     hover. */
  syncVisibility();
  return true;
}

function closeCrossHover(opts) {
  clearTimeout(crossOpenTimer);
  clearTimeout(crossCloseTimer);
  clearTimeout(crossFocusTimer);
  clearTimeout(crossBranchHideTimer);
  crossOpenTimer = crossCloseTimer = crossFocusTimer = null;
  crossBranchHideTimer = null;
  if (!crossHover) return;
  const { tabId, returnFocus } = crossHover;
  crossHover = null;
  crossChips = [];
  crossDrag = null;
  if (api.crossOverlayHide) api.crossOverlayHide();
  $('#btn-worldline').setAttribute('aria-expanded', 'false');
  if (api.setCrossHover) api.setCrossHover(false);
  syncVisibility();
  if (opts && opts.restoreFocus === false) return;
  if (
    returnFocus &&
    returnFocus !== document.body &&
    returnFocus.isConnected &&
    returnFocus.focus
  ) {
    returnFocus.focus({ preventScroll: true });
  } else {
    /* Opened from the page (or nowhere in the chrome): hand
       keyboard focus back to the page view. */
    const tab = tabById(tabId);
    if (tab && !isHome(tab) && api.viewFocus) api.viewFocus(tab.id);
  }
}

/* The exploration shortcut (plain Tab by default) opens the
   popup of the selected mode: H&C family -> cross popup,
   cascade -> cascade columns with the first item focused so
   arrow keys / Enter / Esc work straight away. */
function toggleExplorePopup(fromPage) {
  if (crossHover) {
    closeCrossHover();
    return true;
  }
  if (branchMenu) {
    closeBranchMenu();
    return true;
  }
  if (editableFocus()) return false;
  if (hoverClickMode()) return openCrossHover();
  const dir = branchMenuAvailable('back')
    ? 'back'
    : branchMenuAvailable('forward')
      ? 'forward'
      : null;
  if (!dir) return false;
  openBranchMenu(dir);
  if (!branchMenu) return false;
  branchFocusItem(0, branchMenu.columns[0].items[0]);
  return true;
}

function toggleCrossHover(fromPage) {
  if (!toggleExplorePopup(fromPage)) {
    /* The main process already swallowed this key in the
       page; give a plain key back so focus / typing still
       happens there (it decides from the claimed key). */
    if (fromPage && api.replayTab) api.replayTab();
  }
}

/* Hovering ← / → in hoverclick mode: open with the parent /
   forward child focused, after a short delay so a passing
   cursor does not flash the popup. */
function crossNavTarget(dir) {
  const tab = activeTab();
  const cur = currentNode(tab);
  if (!tab || !cur) return null;
  return dir === 'back'
    ? L.backTarget(tab.nodes, cur.id)
    : L.forwardTarget(tab.nodes, cur.id);
}

function scheduleCrossHoverFromNav(dir) {
  clearTimeout(crossCloseTimer);
  crossCloseTimer = null;
  const target = crossNavTarget(dir);
  if (!target || !crossHoverAvailable()) return;
  if (crossHover) {
    crossHover.focusId = target;
    crossHover.hoverNodeId = null;
    crossHover.branchHoverSuppressed = false;
    if (
      !fixedLayoutOrientation(crossHover.orientation) &&
      !fixedCardOrientation(crossHover.orientation)
    ) {
      crossHover.anchor = crossInitialAnchor(target);
    }
    crossHover.hoverOpened = true;
    renderCrossHover();
    return;
  }
  if (crossOpenTimer) return;
  crossOpenTimer = setTimeout(() => {
    crossOpenTimer = null;
    const t = crossNavTarget(dir);
    if (t) openCrossHover({ focusId: t, hoverOpened: true });
  }, CROSS_OPEN_DELAY_MS);
}

/* Hovering the centre ・ button in hoverclick mode: open on
   the current node. Clicking ・ opens the tree panel instead,
   so this is hover-only, after the same short open delay. */
function scheduleCrossHoverFromCentre() {
  cancelCloseCrossHover();
  if (!crossHoverAvailable()) return;
  const tab = activeTab();
  if (crossHover) {
    crossHover.focusId = tab.currentNodeId;
    crossHover.hoverNodeId = null;
    crossHover.branchHoverSuppressed = false;
    if (
      !fixedLayoutOrientation(crossHover.orientation) &&
      !fixedCardOrientation(crossHover.orientation)
    ) {
      crossHover.anchor = crossInitialAnchor(tab.currentNodeId);
    }
    crossHover.hoverOpened = true;
    renderCrossHover();
    return;
  }
  if (crossOpenTimer) return;
  crossOpenTimer = setTimeout(() => {
    crossOpenTimer = null;
    openCrossHover({ hoverOpened: true });
  }, CROSS_OPEN_DELAY_MS);
}

function scheduleCloseCrossHover() {
  clearTimeout(crossOpenTimer);
  crossOpenTimer = null;
  if (!crossHover || !crossHover.hoverOpened) return;
  clearTimeout(crossCloseTimer);
  crossCloseTimer = setTimeout(() => {
    crossCloseTimer = null;
    closeCrossHover({ restoreFocus: false });
  }, CROSS_CLOSE_DELAY_MS);
}

function cancelCloseCrossHover() {
  clearTimeout(crossCloseTimer);
  crossCloseTimer = null;
}

/* Chip payload for the overlay view. Chips are 132x30 in
   columns 142px apart, rows 36px apart; dx/dy are the chip
   centre's offset from the anchor (the centre chip's centre),
   which is what hover re-centring shifts the anchor by.

   The overlay view is NOT resized to the chips' extent on
   each render any more. It used to be, and on X11 the move+
   resize landed a frame before the new chips painted, so the
   old layout showed displaced and then snapped back — the
   occasional shake on hover. Instead the window is sized
   once per open session (initial extent plus slack columns
   to the right and a slack row top/bottom, the directions
   exploration grows in) and then stays put: hover
   re-centring only shifts the chips inside it via their
   transform. The window moves again only when the chips
   would overflow the slack, and then by whole columns/rows
   so it happens every few hovers, not every hover. */
const CROSS_CHIP_W = 132;
const CROSS_CHIP_H = 30;
const CROSS_COL_DX = 142;
const CROSS_ROW_DY = 36;
const CROSS_MAX_CHILDREN = 5;
/* T-VH&C mini tree: bigger chips and text, packed tight
   (12px column gap for the connector lines, 6px row gap),
   per the approved mock. */
const CROSS_TV_CHIP_W = 184;
const CROSS_TV_CHIP_H = 42;
const CROSS_TV_COL_DX = 196;
const CROSS_TV_ROW_DY = 48;
const CROSS_TV_MAX_CHILDREN = 3;
/* T-VH&C card geometry: the popup's position (under the
   ・ button, left edge aligned with the button, top edge
   8px below it) and orientation never change, and within
   one open session neither does its size. The card width
   follows the ancestors-shown setting (hcAncestorCount):
   one ancestor column per shown ancestor, plus the focus
   column and one children column, three chip rows plus
   header/footer tall. Reducing the setting therefore
   shrinks the card instead of leaving empty space on its
   left (the v38 card was always three ancestor columns
   wide), and raising it widens the card so 4 / 5 ancestors
   really show. "All" uses five columns — the widest card
   that still fits a typical window from the button — and
   ancestors beyond the columns collapse into the ellipsis
   chip. Only the tree inside slides. */
const CROSS_TV_CARD_H = 42 + 34 + 2 * CROSS_TV_ROW_DY + CROSS_TV_CHIP_H; // 214
const CROSS_TV_FOCUS_Y = 42 + CROSS_TV_ROW_DY + CROSS_TV_CHIP_H / 2; // 111
function crossTvAncestorColsForSetting() {
  const limit = crossAncestorLimit();
  return limit === Infinity ? 5 : limit;
}
/* Ancestor columns for the open session (captured at open),
   or for the current setting when no session is open. */
function crossTvAncestorCols() {
  return crossHover &&
    crossHover.orientation === 'tree-view' &&
    crossHover.tvAncestorCols
    ? crossHover.tvAncestorCols
    : crossTvAncestorColsForSetting();
}
function crossTvCardW(cols) {
  return 28 + cols * CROSS_TV_COL_DX + CROSS_TV_CHIP_W + CROSS_TV_COL_DX;
}
/* Focus chip centre measured from the card's top-left. */
function crossTvFocusX(cols) {
  return 14 + cols * CROSS_TV_COL_DX + CROSS_TV_CHIP_W / 2;
}
/* Gravity card geometry: fixed size, fixed under the ・
   button. Wide enough for the far ring (slots at dx ±480
   with 184px chips) and tall enough for header, far ring
   (dy ±188 with 52px chips) and footer. */
const CROSS_GRAVITY_CARD_W = 1180;
const CROSS_GRAVITY_CARD_H = 460;
const CROSS_GRAVITY_CHIP_W = 184;
const CROSS_GRAVITY_CHIP_H = 52;
const CROSS_GRAVITY_PORTAL_H = 64;
const CROSS_TV_PORTAL_H = 56;

function crossChipData(tab, nodeId, cls, dx, dy) {
  const node = tab.nodes[nodeId];
  const label =
    node.title ||
    (node.url === HOME ? tr('common.home') : L.shortUrlLabel(node.url, 24));
  let icon = null;
  let letter = '?';
  let tint = null;
  if (!node.url || node.url === HOME) {
    letter = '⌂';
  } else {
    icon = faviconFor(tab, node.url);
    if (!icon) {
      let host = '';
      try {
        host = new URL(node.url).hostname.replace(/^www\./, '');
      } catch (_e) {}
      letter = (host[0] || '?').toUpperCase();
      tint = tileTint({ url: node.url }, 0);
    }
  }
  return {
    nodeId,
    cls: (cls + (nodeId === crossHover.originId ? ' origin' : '')).trim(),
    label,
    title: (node.title ? node.title + '\n' : '') + node.url,
    icon,
    letter,
    tint,
    dx,
    dy
  };
}

/* Experimental vertical layout: ancestors stack upward
   from the focus (parent immediately above, then
   grandparent…), capped at hcAncestorCount with an
   ellipsis chip at the top; children stack downward
   (main line first, capped like the horizontal column);
   previous / next siblings sit left / right of the focus.
   Three chips wide at most, however deep the tree is. If
   the stack would run off the top (right-dragged popup),
   show fewer ancestors rather than overlapping the focus. */
function buildVerticalCrossChips(tab, hood) {
  const chips = [];
  const ancestors = L.backAncestors(tab.nodes, crossHover.focusId);
  const limit = crossAncestorLimit();
  let shownCount = Math.min(ancestors.length, limit);
  let hiddenAncestors = ancestors.length - shownCount;
  const fitSlots = Math.floor(
    (crossHover.anchor.y - 8 - CROSS_CHIP_H / 2) / CROSS_ROW_DY
  );
  if (shownCount > fitSlots) {
    shownCount = Math.max(0, fitSlots);
    hiddenAncestors = ancestors.length - shownCount;
  }
  ancestors.slice(0, shownCount).forEach((id, i) => {
    if (!tab.nodes[id]) return;
    chips.push(
      crossChipData(tab, id, 'ancestor', 0, -(i + 1) * CROSS_ROW_DY)
    );
  });
  if (hiddenAncestors > 0 && shownCount + 1 <= fitSlots) {
    chips.push({
      key: 'ellipsis-ancestors',
      nodeId: ancestors[shownCount],
      cls: 'ellipsis more',
      label: tr('history.moreCount', { count: hiddenAncestors }),
      title: tr('history.moreAncestors', { count: hiddenAncestors }),
      icon: null,
      letter: '…',
      tint: null,
      dx: 0,
      dy: -(shownCount + 1) * CROSS_ROW_DY
    });
  }
  const sibs = hood.siblings;
  const at = sibs.indexOf(hood.focus);
  if (at > 0 && tab.nodes[sibs[at - 1]]) {
    chips.push(crossChipData(tab, sibs[at - 1], 'sibling', -CROSS_COL_DX, 0));
  }
  chips.push(crossChipData(tab, hood.focus, 'focus', 0, 0));
  if (at < sibs.length - 1 && tab.nodes[sibs[at + 1]]) {
    chips.push(crossChipData(tab, sibs[at + 1], 'sibling', CROSS_COL_DX, 0));
  }
  const allKids = hood.children.filter((id) => tab.nodes[id]);
  const hiddenKids =
    allKids.length > CROSS_MAX_CHILDREN
      ? allKids.length - (CROSS_MAX_CHILDREN - 1)
      : 0;
  const kids = allKids.slice(
    0,
    hiddenKids ? CROSS_MAX_CHILDREN - 1 : CROSS_MAX_CHILDREN
  );
  kids.forEach((id, i) => {
    chips.push(crossChipData(tab, id, '', 0, (i + 1) * CROSS_ROW_DY));
  });
  if (hiddenKids) {
    chips.push({
      key: 'ellipsis-children',
      nodeId: null,
      cls: 'ellipsis',
      label: tr('history.moreCount', { count: hiddenKids }),
      title: tr('history.moreChildren', { count: hiddenKids }),
      icon: null,
      letter: '…',
      tint: null,
      dx: 0,
      dy: (kids.length + 1) * CROSS_ROW_DY
    });
  }
  return chips;
}


/* Cascade-Layout H&C (C-LH&C): H&C operation on a cascade
   layout. The current node (origin) sits at the top of a
   spine; its children form the row above it (main line
   first, capped like the other layouts); ancestors extend
   downward from it — parent immediately below, then
   grandparent… — capped at hcAncestorCount with an ellipsis
   chip at the bottom. Each ancestor's other branches (its
   children off the lineage) extend sideways to the right
   from that ancestor's own row, capped at three plus an
   ellipsis chip, like cascade columns laid on their side —
   but a branch row shows only while its ancestor is hovered
   or keyboard-focused (or the mouse is on a branch chip), so
   normally just the spine is visible. Siblings of the
   current node are therefore the branch row beside the
   parent, revealed by hovering the parent.
   Positions are cached per session in layoutPositions: a
   chip's grid slot is assigned once and never changes, so
   hover/keyboard focus moves only the highlight and newly
   revealed nodes (a focused node's children, siblings or
   further ancestors) take free slots without displacing
   anything already shown. That fixed layout is the point:
   spatial memory keeps working, unlike the cross layouts
   where re-centring rearranges the neighbourhood. */
const CROSS_MAX_BRANCHES = 3;
function buildCascadeLayoutChips(tab, hood) {
  if (!crossHover.layoutPositions) crossHover.layoutPositions = new Map();
  const pos = crossHover.layoutPositions;
  const occupied = new Map();
  for (const [id, slot] of pos) occupied.set(slot.col + ',' + slot.row, id);
  /* Assign a free slot at or right of (col, row), wrapping to
     the next row only after a wide scan. Existing slots are
     never touched. */
  const place = (id, col, row) => {
    if (!id || !tab.nodes[id]) return null;
    if (pos.has(id)) return pos.get(id);
    let c = col;
    let r = row;
    while (occupied.has(c + ',' + r)) {
      c++;
      if (c > col + 8) {
        c = col;
        r++;
      }
    }
    const slot = { col: c, row: r };
    pos.set(id, slot);
    occupied.set(c + ',' + r, id);
    return slot;
  };
  /* Same, but scanning downward (for ancestors extending the
     spine below the ellipsis slot). */
  const placeDown = (id, col, row) => {
    if (!id || !tab.nodes[id]) return null;
    if (pos.has(id)) return pos.get(id);
    let r = row;
    while (occupied.has(col + ',' + r)) r++;
    const slot = { col, row: r };
    pos.set(id, slot);
    occupied.set(col + ',' + r, id);
    return slot;
  };

  const originId = crossHover.originId;
  place(originId, 0, 0);

  /* Children of the current node: the row above it. */
  const originKids = L.branchChildren(tab.nodes, originId).filter(
    (id) => tab.nodes[id]
  );
  const hiddenKids =
    originKids.length > CROSS_MAX_CHILDREN
      ? originKids.length - (CROSS_MAX_CHILDREN - 1)
      : 0;
  const shownKids = originKids.slice(
    0,
    hiddenKids ? CROSS_MAX_CHILDREN - 1 : CROSS_MAX_CHILDREN
  );
  shownKids.forEach((id, i) => place(id, i, -1));

  /* Ancestor spine downward, each ancestor's other branches
     extending right from its row. */
  const ancestors = L.backAncestors(tab.nodes, originId);
  const limit = crossAncestorLimit();
  const shownAncestors = Math.min(ancestors.length, limit);
  const hiddenAncestors = ancestors.length - shownAncestors;
  const branchRows = [];
  ancestors.slice(0, shownAncestors).forEach((id, i) => {
    const row = i + 1;
    place(id, 0, row);
    const lineage = i === 0 ? originId : ancestors[i - 1];
    const branches = L.branchChildren(tab.nodes, id).filter(
      (b) => b !== lineage && tab.nodes[b]
    );
    branchRows.push({ ancestorId: id, row, branches });
    branches
      .slice(0, CROSS_MAX_BRANCHES)
      .forEach((b, j) => place(b, j + 1, row));
  });

  /* Expansion around the focus (and around the hovered chip,
     so its branch row is placed the moment it is hovered,
     before the focus timer fires): reveal further ancestors
     (extending the spine downward), siblings (extending
     right from the parent) and children (extending right
     from the node itself) in free slots. Nothing already
     placed moves. Placement is not visibility — which of
     the placed chips actually show is decided below. */
  const focusId = crossHover.focusId;
  const expandAround = (nodeId) => {
    if (!nodeId || nodeId === originId || !tab.nodes[nodeId]) return;
    if (!pos.has(nodeId)) {
      const parentId = tab.nodes[nodeId].parentId;
      const parentSlot = parentId ? pos.get(parentId) : null;
      if (parentSlot) place(nodeId, parentSlot.col + 1, parentSlot.row);
      else place(nodeId, 1, 0);
    }
    const slot = pos.get(nodeId);
    L.backAncestors(tab.nodes, nodeId)
      .slice(0, shownAncestors + 1)
      .forEach((id) => {
        if (!pos.has(id)) placeDown(id, 0, slot.row + 1);
      });
    const parentId = tab.nodes[nodeId].parentId;
    const parentSlot = parentId ? pos.get(parentId) : null;
    if (parentSlot) {
      L.branchChildren(tab.nodes, parentId)
        .filter((id) => tab.nodes[id] && !pos.has(id))
        .slice(0, CROSS_MAX_BRANCHES)
        .forEach((id) => place(id, parentSlot.col + 1, parentSlot.row));
    }
    L.branchChildren(tab.nodes, nodeId)
      .filter((id) => tab.nodes[id] && !pos.has(id))
      .slice(0, CROSS_MAX_CHILDREN)
      .forEach((id) => place(id, slot.col + 1, slot.row));
  };
  expandAround(focusId);
  if (crossHover.hoverNodeId !== focusId) {
    expandAround(crossHover.hoverNodeId);
  }

  /* Visibility: normally only the spine shows — the current
     node's children, the current node, and the recent
     ancestors. An ancestor's other branches (sideways from
     its row) appear only while that ancestor is hovered or
     keyboard-focused, and stay while the mouse is on one of
     the branch chips themselves; hovering away (after a
     short grace for crossing the gap between chips) hides
     them again. The active node is the hovered chip when
     the mouse is on one, else the keyboard focus when the
     mouse is not inside the popup at all. */
  const lineageSet = new Set([originId, ...ancestors]);
  const spineSet = new Set([
    originId,
    ...ancestors.slice(0, shownAncestors),
    ...shownKids
  ]);
  const activeId =
    crossHover.hoverNodeId ||
    (!crossHover.mouseInside && !crossHover.branchHoverSuppressed
      ? focusId
      : null);
  let branchOwnerId = null;
  if (activeId && tab.nodes[activeId]) {
    if (lineageSet.has(activeId)) {
      if (activeId !== originId) branchOwnerId = activeId;
    } else {
      const parentId = tab.nodes[activeId].parentId;
      if (parentId && parentId !== originId) branchOwnerId = parentId;
    }
  }
  const isVisible = (id) => {
    if (spineSet.has(id)) return true;
    if (id === focusId || id === crossHover.hoverNodeId) return true;
    const node = tab.nodes[id];
    if (!node) return false;
    if (branchOwnerId && node.parentId === branchOwnerId) {
      /* The owner's lineage child is spine, not a branch;
         it is handled by spineSet / the lineage rule below. */
      if (!lineageSet.has(id)) return true;
    }
    /* Children of a hovered/focused branch node, so exploring
       down a branch keeps working one level at a time. */
    if (
      activeId &&
      activeId !== originId &&
      !lineageSet.has(activeId) &&
      node.parentId === activeId
    ) {
      return true;
    }
    /* Lineage ancestors beyond the recent cap show only as
       far as exploration has actually reached (the active /
       focused ancestor), keeping the spine continuous to
       there; hovering a recent ancestor does not unfold the
       whole chain below the ellipsis chip. */
    const lineageIndex = ancestors.indexOf(id);
    if (lineageIndex >= shownAncestors) {
      const reached = Math.max(
        ancestors.indexOf(activeId),
        ancestors.indexOf(focusId)
      );
      if (lineageIndex <= reached) return true;
    }
    return false;
  };

  const chips = [];
  const ancestorSet = new Set(ancestors);
  const siblingSet = new Set(hood ? hood.siblings : []);
  const placed = [...pos.entries()]
    .filter(([id]) => tab.nodes[id] && isVisible(id))
    .sort((a, b) => a[1].row - b[1].row || a[1].col - b[1].col);
  const visibleIds = new Set(placed.map(([id]) => id));
  const visibleSlots = new Set(
    placed.map(([, slot]) => slot.col + ',' + slot.row)
  );
  for (const [id, slot] of placed) {
    const cls =
      id === focusId
        ? 'focus'
        : ancestorSet.has(id)
          ? 'ancestor'
          : siblingSet.has(id)
            ? 'sibling'
            : '';
    chips.push(
      crossChipData(
        tab,
        id,
        cls,
        slot.col * CROSS_COL_DX,
        slot.row * CROSS_ROW_DY
      )
    );
  }

  /* Ellipsis chips, only while their slot is not taken by a
     visible chip and their jump target is not currently
     shown. Clicking one jumps to the next hidden node, as
     in the other layouts; hovering never re-centres on
     them. A branch ellipsis shows only with its branch row. */
  const ellipsisChip = (key, nodeId, count, titleKey, col, row) => {
    if (visibleSlots.has(col + ',' + row)) return;
    if (nodeId && visibleIds.has(nodeId)) return;
    chips.push({
      key: key + '-' + (nodeId || 'none'),
      nodeId: nodeId || null,
      cls: nodeId ? 'ellipsis more' : 'ellipsis',
      label: tr('history.moreCount', { count }),
      title: tr(titleKey, { count }),
      icon: null,
      letter: '…',
      tint: null,
      dx: col * CROSS_COL_DX,
      dy: row * CROSS_ROW_DY
    });
  };
  if (hiddenKids) {
    ellipsisChip(
      'ellipsis-children',
      originKids[shownKids.length],
      hiddenKids,
      'history.moreChildren',
      shownKids.length,
      -1
    );
  }
  if (hiddenAncestors > 0) {
    ellipsisChip(
      'ellipsis-ancestors',
      ancestors[shownAncestors],
      hiddenAncestors,
      'history.moreAncestors',
      0,
      shownAncestors + 1
    );
  }
  for (const { ancestorId, row, branches } of branchRows) {
    if (ancestorId !== branchOwnerId) continue;
    if (branches.length > CROSS_MAX_BRANCHES) {
      ellipsisChip(
        'ellipsis-branch-' + ancestorId,
        branches[CROSS_MAX_BRANCHES],
        branches.length - CROSS_MAX_BRANCHES,
        'history.moreChildren',
        CROSS_MAX_BRANCHES + 1,
        row
      );
    }
  }
  return chips;
}

/* Tree-view H&C (T-VH&C): a mini tree in the card under
   the ・ button (see crossTvCardW). The focus node
   sits in the centre, recent ancestors (hcAncestorCount,
   default 3; the card has exactly that many ancestor
   columns, five for "all") in
   columns to its left — parent immediately left, then
   grandparent… — with older ancestors collapsed into an
   ellipsis chip above the farthest shown ancestor
   (clicking it jumps to the next hidden ancestor),
   children in a column to the right (three rows at most,
   ellipsis chip included), and the previous / next
   siblings above / below the focus. Uncles and nephews
   fill cells left free after children and ancestors (see
   below). Parent-child connector
   lines join them: a vertical bus in the column gap from
   the parent to the sibling column, and one from the focus
   to its children. Chips are bigger than the other layouts
   and packed tight (see CROSS_TV_*). Focus moves animate
   the tree inside the card only: the card itself never
   moves or resizes, and hovering a chip does not shift the
   popup to keep that chip under the cursor (that is normal
   H&C, not this). */
function buildTreeViewChips(tab, hood) {
  const chips = [];
  const lines = [];
  const focusId = crossHover.focusId;
  const addChip = (id, cls, dx, dy) => {
    if (!id || !tab.nodes[id]) return;
    const chip = crossChipData(tab, id, 'treeview ' + cls, dx, dy);
    chip.w = CROSS_TV_CHIP_W;
    chip.h = CROSS_TV_CHIP_H;
    chips.push(chip);
  };
  const seg = (key, x1, y1, x2, y2) =>
    lines.push({ key, x1, y1, x2, y2 });
  const halfW = CROSS_TV_CHIP_W / 2;
  const halfH = CROSS_TV_CHIP_H / 2;

  /* Ancestors to the left, youngest first. */
  const ancestors = L.backAncestors(tab.nodes, focusId);
  /* Exactly the session's ancestor columns (captured from
     hcAncestorCount at open, five for "all"); the rest
     collapse into the ellipsis chip so nothing paints
     outside the card and no empty column is left inside. */
  const shown = Math.min(ancestors.length, crossTvAncestorCols());
  const hidden = ancestors.length - shown;
  ancestors.slice(0, shown).forEach((id, i) => {
    addChip(id, 'ancestor', -(i + 1) * CROSS_TV_COL_DX, 0);
    if (i > 0) {
      /* Straight parent-child segment between ancestor
         columns, level with the focus. */
      seg(
        'anc-' + id,
        -(i + 1) * CROSS_TV_COL_DX + halfW,
        0,
        -i * CROSS_TV_COL_DX - halfW,
        0
      );
    }
  });
  if (hidden > 0 && shown > 0) {
    chips.push({
      key: 'ellipsis-ancestors',
      nodeId: ancestors[shown],
      cls: 'treeview ellipsis more',
      label: tr('history.moreCount', { count: hidden }),
      title: tr('history.moreAncestors', { count: hidden }),
      icon: null,
      letter: '…',
      tint: null,
      dx: -shown * CROSS_TV_COL_DX,
      dy: -CROSS_TV_ROW_DY,
      w: CROSS_TV_CHIP_W,
      h: CROSS_TV_CHIP_H
    });
    seg(
      'ellipsis-ancestors',
      -shown * CROSS_TV_COL_DX,
      -CROSS_TV_ROW_DY + halfH,
      -shown * CROSS_TV_COL_DX,
      -halfH
    );
  }

  /* Centre column: previous sibling above, focus, next
     sibling below. */
  const sibs = hood.siblings;
  const at = sibs.indexOf(hood.focus);
  const siblingRows = [];
  for (let off = -1; off <= 1; off++) {
    const id = sibs[at + off];
    if (id && tab.nodes[id]) {
      addChip(
        id,
        off === 0 ? 'focus' : 'sibling',
        0,
        off * CROSS_TV_ROW_DY
      );
      siblingRows.push(off * CROSS_TV_ROW_DY);
    }
  }
  if (shown > 0 && siblingRows.length) {
    /* Parent -> sibling column bus in the gap between the
       parent column and the centre column. */
    const busX = -CROSS_TV_COL_DX + halfW + 6;
    seg('parent-bus-in', -CROSS_TV_COL_DX + halfW, 0, busX, 0);
    seg(
      'parent-bus',
      busX,
      Math.min(...siblingRows),
      busX,
      Math.max(...siblingRows)
    );
    siblingRows.forEach((dy, i) =>
      seg('parent-sib-' + i, busX, dy, -halfW, dy)
    );
  }

  /* Children to the right, main line first, three rows at
     most including the ellipsis chip. */
  const allKids = hood.children.filter((id) => tab.nodes[id]);
  const hiddenKids =
    allKids.length > CROSS_TV_MAX_CHILDREN
      ? allKids.length - (CROSS_TV_MAX_CHILDREN - 1)
      : 0;
  const kids = allKids.slice(
    0,
    hiddenKids ? CROSS_TV_MAX_CHILDREN - 1 : CROSS_TV_MAX_CHILDREN
  );
  const kidRows = kids.length + (hiddenKids ? 1 : 0);
  const kidDys = [];
  kids.forEach((id, i) => {
    const dy = (i - (kidRows - 1) / 2) * CROSS_TV_ROW_DY;
    addChip(id, 'child', CROSS_TV_COL_DX, dy);
    kidDys.push(dy);
  });
  if (hiddenKids) {
    const dy = (kids.length - (kidRows - 1) / 2) * CROSS_TV_ROW_DY;
    chips.push({
      key: 'ellipsis-children',
      nodeId: allKids[kids.length],
      cls: 'treeview ellipsis more',
      label: tr('history.moreCount', { count: hiddenKids }),
      title: tr('history.moreChildren', { count: hiddenKids }),
      icon: null,
      letter: '…',
      tint: null,
      dx: CROSS_TV_COL_DX,
      dy,
      w: CROSS_TV_CHIP_W,
      h: CROSS_TV_CHIP_H
    });
    kidDys.push(dy);
  }
  if (kidDys.length) {
    const busX = halfW + 6;
    seg('focus-bus-in', halfW, 0, busX, 0);
    seg('focus-bus', busX, Math.min(...kidDys), busX, Math.max(...kidDys));
    kidDys.forEach((dy, i) =>
      seg('focus-kid-' + i, busX, dy, CROSS_TV_COL_DX - halfW, dy)
    );
  }

  /* Uncles and nephews, only where the card has room left.
     Children and ancestors (the parent first of all) are
     placed above and keep priority: an uncle / nephew is
     added only into a cell no existing chip overlaps, so it
     never pushes a child or an ancestor out, never widens
     the fixed card and never overlaps another chip. An
     uncle (the parent's previous / next sibling) sits in
     the parent's column above / below the parent, joined
     from the grandparent by a bus in that column gap — so
     it needs the grandparent column on the card too (two
     ancestor columns shown); with the ancestors-shown
     setting at 1 there is no room for it and it stays
     hidden. A nephew (a shown sibling's main-line child)
     sits in the children column on its sibling's row,
     joined straight from that sibling; two children sit on
     half rows and three fill every row, so nephews appear
     only when the children column leaves their row free
     (no children, or one child on the middle row). */
  const cellFree = (dx, dy) =>
    !chips.some(
      (c) =>
        Math.abs(c.dx - dx) < CROSS_TV_CHIP_W &&
        Math.abs(c.dy - dy) < CROSS_TV_CHIP_H
    );
  const shownIds = new Set(chips.map((c) => c.nodeId).filter(Boolean));
  const relatives = L.treeViewRelatives(tab.nodes, focusId);
  const uncleDys = [];
  if (shown >= 2) {
    for (const [uncleId, off] of [
      [relatives.unclePrev, -1],
      [relatives.uncleNext, 1]
    ]) {
      if (!uncleId || shownIds.has(uncleId)) continue;
      const dx = -CROSS_TV_COL_DX;
      const dy = off * CROSS_TV_ROW_DY;
      if (!cellFree(dx, dy)) continue;
      addChip(uncleId, 'uncle', dx, dy);
      shownIds.add(uncleId);
      uncleDys.push(dy);
      const busX = -2 * CROSS_TV_COL_DX + halfW + 6;
      seg('uncle-' + uncleId, busX, dy, dx - halfW, dy);
    }
    if (uncleDys.length) {
      const busX = -2 * CROSS_TV_COL_DX + halfW + 6;
      seg(
        'uncle-bus',
        busX,
        Math.min(0, ...uncleDys),
        busX,
        Math.max(0, ...uncleDys)
      );
    }
  }
  for (const [nephew, off] of [
    [relatives.nephewPrev, -1],
    [relatives.nephewNext, 1]
  ]) {
    if (!nephew || shownIds.has(nephew.child)) continue;
    const dx = CROSS_TV_COL_DX;
    const dy = off * CROSS_TV_ROW_DY;
    if (!cellFree(dx, dy)) continue;
    addChip(nephew.child, 'nephew', dx, dy);
    shownIds.add(nephew.child);
    /* Straight parent-child segment from the sibling chip
       (centre column, same row) to the nephew. */
    seg('nephew-' + nephew.child, halfW, dy, dx - halfW, dy);
  }
  crossHover.tvLines = lines;
  return chips;
}

/* Gravity: focus in the centre, relatives orbiting at a
   distance matching the relation (see L.gravityLayout for
   slots and drop priority — children and parent first, far
   relations dropped when slots collide). Chips carry a
   relation label; curved connectors join parent-child
   pairs. The card, rings and glow are painted by the
   overlay from the card payload. */
function buildGravityChips(tab) {
  const chips = [];
  const lines = [];
  const layout = L.gravityLayout(tab.nodes, crossHover.focusId);
  const byId = new Map(layout.map((e) => [e.id, e]));
  for (const e of layout) {
    const isFocus = e.relation === 'focus';
    const chip = crossChipData(
      tab,
      e.id,
      'gravity ' + e.relation + (isFocus ? ' focus' : ''),
      e.dx,
      e.dy
    );
    chip.w = CROSS_GRAVITY_CHIP_W;
    chip.h = CROSS_GRAVITY_CHIP_H;
    const relationKeys = {
      focus: 'gravity.rel.focus',
      parent: 'gravity.rel.parent',
      child: 'gravity.rel.child',
      sibling: 'gravity.rel.sibling',
      grandparent: 'gravity.rel.grandparent',
      uncle: 'gravity.rel.uncle',
      nephew: 'gravity.rel.nephew',
      ancestor: 'gravity.rel.ancestor',
      grandchild: 'gravity.rel.grandchild'
    };
    chip.relation =
      e.id === crossHover.originId
        ? tr('gravity.rel.current')
        : tr(relationKeys[e.relation] || 'gravity.rel.focus');
    chips.push(chip);
    if (e.lineFrom && byId.has(e.lineFrom)) {
      const from = byId.get(e.lineFrom);
      lines.push({
        key: 'grav-' + e.id,
        curve: true,
        x1: from.dx,
        y1: from.dy,
        x2: e.dx,
        y2: e.dy
      });
    }
  }
  crossHover.gravityLines = lines;
  return chips;
}

function renderCrossHover() {
  const tab = crossHover ? tabById(crossHover.tabId) : null;
  if (
    !tab ||
    tab.currentNodeId !== crossHover.originId ||
    !tab.nodes[crossHover.focusId]
  ) {
    closeCrossHover({ restoreFocus: false });
    return;
  }
  const hood = L.crossNeighbourhood(tab.nodes, crossHover.focusId);
  const chips = [];
  const ancestorTotal = L.backAncestors(tab.nodes, crossHover.focusId).length;

  if (crossHover.orientation === 'cascade-layout') {
    chips.push(...buildCascadeLayoutChips(tab, hood));
  } else if (crossHover.orientation === 'gravity') {
    chips.push(...buildGravityChips(tab));
  } else if (crossHover.orientation === 'tree-view') {
    chips.push(...buildTreeViewChips(tab, hood));
  } else if (crossHover.orientation === 'vertical') {
    chips.push(...buildVerticalCrossChips(tab, hood));
  } else {
    /* Left row: the most recent ancestors, youngest first —
       the parent immediately left of the focus, then
       grandparent, great-grandparent… receding leftward, all
       level with the focus. Capped at hcAncestorCount
       (default 3); anything older collapses into a
       "… あとN件" chip at the far left whose node is the next
       hidden ancestor, so clicking it jumps there. Hovering
       it does not re-centre (it sits at the screen edge, and
       re-centring would put another chip under the cursor).
       If the
       popup was right-dragged so the row would run off the
       left edge, show fewer ancestors (nearest first) rather
       than sliding the row over the focus chip. */
    const ancestors = L.backAncestors(tab.nodes, crossHover.focusId);
    const limit = crossAncestorLimit();
    let shownCount = Math.min(ancestors.length, limit);
    let hiddenAncestors = ancestors.length - shownCount;
    const fitSlots = Math.floor(
      (crossHover.anchor.x - 8 - CROSS_CHIP_W / 2) / CROSS_COL_DX
    );
    if (shownCount > fitSlots) {
      shownCount = Math.max(0, fitSlots);
      hiddenAncestors = ancestors.length - shownCount;
    }
    const shownAncestors = ancestors.slice(0, shownCount);
    const showEllipsis = hiddenAncestors > 0 && shownCount + 1 <= fitSlots;
    shownAncestors.forEach((id, i) => {
      if (!tab.nodes[id]) return;
      chips.push(
        crossChipData(tab, id, 'ancestor', -(i + 1) * CROSS_COL_DX, 0)
      );
    });
    if (showEllipsis) {
      chips.push({
        key: 'ellipsis-ancestors',
        nodeId: ancestors[shownCount],
        cls: 'ellipsis more',
        label: tr('history.moreCount', { count: hiddenAncestors }),
        title: tr('history.moreAncestors', { count: hiddenAncestors }),
        icon: null,
        letter: '…',
        tint: null,
        dx: -(shownCount + 1) * CROSS_COL_DX,
        dy: 0
      });
    }

    /* Centre column: siblings with the focus in the middle —
       previous siblings above, next below, two slots each way. */
    const sibs = hood.siblings;
    const at = sibs.indexOf(hood.focus);
    for (let off = -2; off <= 2; off++) {
      const id = sibs[at + off];
      if (id && tab.nodes[id]) {
        chips.push(
          crossChipData(
            tab,
            id,
            off === 0 ? 'focus' : 'sibling',
            0,
            off * CROSS_ROW_DY
          )
        );
      }
    }

    /* Right: children, main line first, capped at five rows
       (four children plus an ellipsis chip when there are
       more), vertically centred as a column. Siblings above
       are likewise capped at two each way, so the popup
       height is bounded however wide the tree gets. */
    const allKids = hood.children.filter((id) => tab.nodes[id]);
    const hiddenKids =
      allKids.length > CROSS_MAX_CHILDREN
        ? allKids.length - (CROSS_MAX_CHILDREN - 1)
        : 0;
    const kids = allKids.slice(
      0,
      hiddenKids ? CROSS_MAX_CHILDREN - 1 : CROSS_MAX_CHILDREN
    );
    const kidRows = kids.length + (hiddenKids ? 1 : 0);
    kids.forEach((id, i) => {
      chips.push(
        crossChipData(
          tab,
          id,
          '',
          CROSS_COL_DX,
          (i - (kidRows - 1) / 2) * CROSS_ROW_DY
        )
      );
    });
    if (hiddenKids) {
      chips.push({
        key: 'ellipsis-children',
        nodeId: null,
        cls: 'ellipsis',
        label: tr('history.moreCount', { count: hiddenKids }),
        title: tr('history.moreChildren', { count: hiddenKids }),
        icon: null,
        letter: '…',
        tint: null,
        dx: CROSS_COL_DX,
        dy: (kids.length - (kidRows - 1) / 2) * CROSS_ROW_DY
      });
    }

  }

  /* Teleporter portals in the mode's dedicated direction;
     they never displace children or parents. */
  const portalBuilt = buildPortalChips(tab, crossHover.orientation, chips);
  chips.push(...portalBuilt.chips);
  crossHover.portalLines = portalBuilt.lines;
  crossHover.portalIds = portalBuilt.chips.map((c) =>
    c.nodeId.slice('portal:'.length)
  );
  if (
    crossHover.portalId &&
    !crossHover.portalIds.includes(crossHover.portalId)
  ) {
    crossHover.portalId = null;
  }

  /* Chips' extent relative to the anchor, plus a small pad
     for shadows. */
  const pad = 6; // breathing room around the chips
  let minDx = Math.min(
    ...chips.map((c) => c.dx - (c.w || CROSS_CHIP_W) / 2)
  );
  let maxDx = Math.max(
    ...chips.map((c) => c.dx + (c.w || CROSS_CHIP_W) / 2)
  );
  let minDy = Math.min(
    ...chips.map((c) => c.dy - (c.h || CROSS_CHIP_H) / 2)
  );
  let maxDy = Math.max(
    ...chips.map((c) => c.dy + (c.h || CROSS_CHIP_H) / 2)
  );
  /* T-VH&C card around the mini tree: same shape, size
     and position (under the ・ button) on every render of
     the session, whatever the chips' extent — a shallow
     tree leaves empty space in the card rather than
     shrinking it, while the ancestors-shown setting sets
     the width at open. Header above the chips, key hint
     footer below. */
  let tvCard = null;
  if (crossHover.orientation === 'gravity') {
    tvCard = {
      x: -CROSS_GRAVITY_CARD_W / 2,
      y:
        -(CROSS_GRAVITY_CARD_H +
          (crossHover.portalReserve ? CROSS_GRAVITY_PORTAL_H : 0)) /
        2,
      w: CROSS_GRAVITY_CARD_W,
      h:
        CROSS_GRAVITY_CARD_H +
        (crossHover.portalReserve ? CROSS_GRAVITY_PORTAL_H : 0),
      title: 'Gravity',
      drag: tr('settings.gravityHint'),
      hint: tr('settings.gravityFoot'),
      gravity: true,
      nearLabel: tr('gravity.near'),
      farLabel: tr('gravity.far'),
      prevLabel: tr('gravity.prev')
    };
    minDx = tvCard.x;
    maxDx = tvCard.x + tvCard.w;
    minDy = tvCard.y;
    maxDy = tvCard.y + tvCard.h;
  } else if (crossHover.orientation === 'tree-view') {
    const tvCols = crossTvAncestorCols();
    tvCard = {
      x: -crossTvFocusX(tvCols),
      y: -CROSS_TV_FOCUS_Y,
      w: crossTvCardW(tvCols),
      h:
        CROSS_TV_CARD_H +
        (crossHover.portalReserve ? CROSS_TV_PORTAL_H : 0),
      title: tr('ui.miniTree'),
      hint: tr('settings.tvHcHint')
    };
    minDx = tvCard.x;
    maxDx = tvCard.x + tvCard.w;
    minDy = tvCard.y;
    maxDy = tvCard.y + tvCard.h;
  }
  const extentW = Math.ceil(maxDx - minDx) + pad * 2;
  const extentH = Math.ceil(maxDy - minDy) + pad * 2;

  /* Session-fixed overlay view (see the geometry note
     above). offsetX/offsetY is where the anchor (centre
     chip's centre) sits inside the window; the window's
     top-left in content coordinates is anchor - offset.
     When the anchor moves and the window does not, the
     offset absorbs the move, so the chips shift inside the
     window and common chips keep their exact screen
     position. Only when the extent would overflow the
     window does the offset step back by whole columns/rows
     (plus fresh slack), which is what moves the window. */
  const vertical = crossHover.orientation === 'vertical';
  const cascadeLayout = crossHover.orientation === 'cascade-layout';
  const treeView = crossHover.orientation === 'tree-view';
  const gravity = crossHover.orientation === 'gravity';
  const SLACK_COLS = vertical || cascadeLayout || treeView ? 2 : 3;
  const SLACK_ROWS = 2;
  if (gravity) {
    /* Fixed overlay view: exactly the card plus shadow pad,
       card top 8px below the ・ button so it never covers
       the button and flickers. */
    const gravH =
      CROSS_GRAVITY_CARD_H +
      (crossHover.portalReserve ? CROSS_GRAVITY_PORTAL_H : 0);
    crossHover.winW = CROSS_GRAVITY_CARD_W + pad * 2;
    crossHover.winH = gravH + pad * 2;
    crossHover.offsetX = pad + CROSS_GRAVITY_CARD_W / 2;
    crossHover.offsetY = pad + gravH / 2;
  } else if (treeView) {
    /* Fixed overlay view too: exactly the card plus the
       shadow pad, at a fixed offset from the fixed anchor,
       on every render. The window top sits 2px below the
       ・ button (card top 8px below, pad 6), so it never
       covers the button and flickers. */
    const tvCols = crossTvAncestorCols();
    crossHover.winW = crossTvCardW(tvCols) + pad * 2;
    crossHover.winH =
      CROSS_TV_CARD_H +
      (crossHover.portalReserve ? CROSS_TV_PORTAL_H : 0) +
      pad * 2;
    crossHover.offsetX = pad + crossTvFocusX(tvCols);
    crossHover.offsetY = pad + CROSS_TV_FOCUS_Y;
  } else if (!crossHover.winW) {
    /* Fixed size for every session: the largest extent the
       layout can produce (recent-ancestor cap + ellipsis on
       the left, children on the right, two sibling rows each
       way) plus slack. Sizing from the initial extent was
       not enough — exploring from a shallow node grows the
       extent a column per hover until the cap, which kept
       overflowing a window sized for where the session
       started. The transparent slack is not dead area for
       the mouse: the overlay judges inside/outside by the
       chips' bounding box, and a click in the slack closes
       the popup. One slack column sits on the left because
       hovering an ancestor past the ellipsis cap extends
       the row one column further left each time. */
    const limitNow = crossAncestorLimit();
    const ancestorSlots =
      limitNow === Infinity
        ? Math.max(ancestorTotal, 3)
        : limitNow + 1;
    /* Vertical: at most three chips wide (sibling / focus /
       sibling); height is the ancestor stack plus the focus
       plus the capped children stack. */
    /* C-LH&C: spine column plus branch/children columns to
       the right (four columns over at most initially), one
       children row above the anchor and the ancestor spine
       (plus ellipsis) below it. Expansion past that grows
       the window rightward/downward via the extent check
       below, without moving existing chips. */
    /* T-VH&C: ancestor columns (cap, ellipsis sits above the
       farthest) + focus + children column, card padding
       included; three chip rows plus header/footer tall. */
    const maxExtentW = treeView
      ? ancestorSlots * CROSS_TV_COL_DX + CROSS_TV_CHIP_W + 28 + pad * 2
      : cascadeLayout
        ? 4 * CROSS_COL_DX + CROSS_CHIP_W + pad * 2
        : vertical
        ? 2 * CROSS_COL_DX + CROSS_CHIP_W + pad * 2
        : ancestorSlots * CROSS_COL_DX + CROSS_CHIP_W + pad * 2;
    const maxExtentH = treeView
      ? 2 * CROSS_TV_ROW_DY + CROSS_TV_CHIP_H + 76 + pad * 2
      : cascadeLayout
        ? (ancestorSlots + 1) * CROSS_ROW_DY + CROSS_CHIP_H + pad * 2
        : vertical
        ? (ancestorSlots + CROSS_MAX_CHILDREN) * CROSS_ROW_DY +
          CROSS_CHIP_H +
          pad * 2
        : 4 * CROSS_ROW_DY + CROSS_CHIP_H + pad * 2;
    crossHover.winW = maxExtentW + SLACK_COLS * CROSS_COL_DX;
    crossHover.winH = maxExtentH + SLACK_ROWS * CROSS_ROW_DY;
    crossHover.offsetX = -minDx + pad + CROSS_COL_DX;
    /* T-VH&C gets no slack row above the card: the card
       already sits just below the toolbar (see
       crossInitialAnchor), and a transparent slack row on
       top would cover the ・ button and flicker the popup
       open/closed on hover. The slack rows in winH then
       all sit below the card, where exploration grows. */
    crossHover.offsetY =
      -minDy + pad + (treeView ? 0 : CROSS_ROW_DY);
  } else {
    if (crossHover.lastAnchor) {
      crossHover.offsetX += crossHover.anchor.x - crossHover.lastAnchor.x;
      crossHover.offsetY += crossHover.anchor.y - crossHover.lastAnchor.y;
    }
    if (extentW > crossHover.winW) {
      /* Should not happen with the fixed maximum size, but
         grow rightward/downward only if it ever does: the
         window's top-left does not move, so existing chips
         do not shift while the new area is exposed. */
      crossHover.winW = extentW + SLACK_COLS * CROSS_COL_DX;
    }
    if (extentH > crossHover.winH) {
      crossHover.winH = extentH + SLACK_ROWS * CROSS_ROW_DY;
    }
    const minOffX = -minDx + pad;
    const maxOffX = crossHover.winW - (maxDx + pad);
    if (crossHover.offsetX > maxOffX) {
      crossHover.offsetX -=
        Math.ceil((crossHover.offsetX - maxOffX) / CROSS_COL_DX) *
          CROSS_COL_DX +
        (SLACK_COLS - 1) * CROSS_COL_DX;
      if (crossHover.offsetX < minOffX) crossHover.offsetX = minOffX;
    } else if (crossHover.offsetX < minOffX) {
      crossHover.offsetX +=
        Math.ceil((minOffX - crossHover.offsetX) / CROSS_COL_DX) *
          CROSS_COL_DX +
        (SLACK_COLS - 1) * CROSS_COL_DX;
      if (crossHover.offsetX > maxOffX) crossHover.offsetX = maxOffX;
    }
    const minOffY = -minDy + pad;
    const maxOffY = crossHover.winH - (maxDy + pad);
    if (crossHover.offsetY > maxOffY) {
      crossHover.offsetY -=
        Math.ceil((crossHover.offsetY - maxOffY) / CROSS_ROW_DY) *
          CROSS_ROW_DY +
        CROSS_ROW_DY;
      if (crossHover.offsetY < minOffY) crossHover.offsetY = minOffY;
    } else if (crossHover.offsetY < minOffY) {
      crossHover.offsetY +=
        Math.ceil((minOffY - crossHover.offsetY) / CROSS_ROW_DY) *
          CROSS_ROW_DY +
        CROSS_ROW_DY;
      if (crossHover.offsetY > maxOffY) crossHover.offsetY = maxOffY;
    }
    /* Vertical steps regain only one row of slack: the
       window height is extent + 2 rows, so regaining more
       would push the opposite edge out. Sibling-column
       exploration therefore still moves the window every
       couple of steps, but by 72px with the chips diffed
       and unanimated, not a resize+rebuild. */
  }
  crossHover.lastAnchor = { ...crossHover.anchor };

  crossChips = chips;
  /* Theme vars are read once per session: getComputedStyle
     forces a style recalc, and the theme cannot change while
     the popup is open (settings are a panel, panels close
     the popup). */
  if (!crossHover.vars) {
    const style = getComputedStyle(document.documentElement);
    const vars = {};
    for (const name of [
      '--accent-rgb',
      '--pale-rgb',
      '--panel-rgb',
      '--ink-soft'
    ]) {
      vars[name] = style.getPropertyValue(name).trim();
    }
    crossHover.vars = vars;
  }
  if (api.crossOverlayShow) {
    api.crossOverlayShow({
      session: crossHover.session,
      anchor: crossHover.anchor,
      width: crossHover.winW,
      height: crossHover.winH,
      offsetX: crossHover.offsetX,
      offsetY: crossHover.offsetY,
      theme: document.documentElement.dataset.theme || 'dark',
      ui: document.documentElement.dataset.ui || 'pararel',
      lang: I18n.getLanguage(),
      vars: crossHover.vars,
      orientation: crossHover.orientation,
      lines: [
        ...(crossHover.orientation === 'tree-view'
          ? crossHover.tvLines || []
          : crossHover.orientation === 'gravity'
            ? crossHover.gravityLines || []
            : []),
        ...(crossHover.portalLines || [])
      ],
      card: tvCard,
      chips
    });
  }
  /* No syncVisibility() here: it is an open/close concern,
     and per-hover it made the main process re-setBounds the
     page view under the popup (see openCrossHover). */
}

/* C-LH&C branch rows hide a beat after the mouse leaves a
   chip, not instantly: crossing the 10px gap from an
   ancestor to its branch chips (or between branch chips)
   fires chip-leave before the next chip-enter, and hiding
   on the leave would pull the branch row out from under
   the cursor on its way there. */
const CROSS_BRANCH_HIDE_DELAY_MS = 300;
function scheduleCrossBranchHide() {
  if (!crossHover || crossHover.orientation !== 'cascade-layout') return;
  clearTimeout(crossBranchHideTimer);
  crossBranchHideTimer = setTimeout(() => {
    crossBranchHideTimer = null;
    if (!crossHover || crossHover.orientation !== 'cascade-layout') return;
    if (crossHover.hoverNodeId || !crossHover.mouseInside) {
      crossHover.hoverNodeId = null;
      if (!crossHover.mouseInside) {
        crossHover.branchHoverSuppressed = true;
      }
      /* If exploration had moved the focus onto a branch
         chip, hiding the row would leave that chip floating
         alone (and Enter would jump to an invisible node):
         return the focus to the nearest spine ancestor. */
      const tab = tabById(crossHover.tabId);
      if (tab && tab.nodes[crossHover.focusId]) {
        const lineage = new Set([
          crossHover.originId,
          ...L.backAncestors(tab.nodes, crossHover.originId)
        ]);
        let id = crossHover.focusId;
        if (
          !lineage.has(id) &&
          tab.nodes[id].parentId !== crossHover.originId
        ) {
          while (id && tab.nodes[id] && !lineage.has(id)) {
            id = tab.nodes[id].parentId;
          }
          if (id) crossHover.focusId = id;
        }
      }
      renderCrossHover();
    }
  }, CROSS_BRANCH_HIDE_DELAY_MS);
}
function cancelCrossBranchHide() {
  clearTimeout(crossBranchHideTimer);
  crossBranchHideTimer = null;
}

/* Pointer events forwarded from the overlay view. */
let crossDrag = null; // {screenX, screenY, anchor}
function handleCrossEvent(ev) {
  if (!ev) return;
  if (!crossHover) {
    /* Focus can be left in the hidden overlay view after the
       popup closes; its keydown handler forwards Tab here.
       Treat that as the cross-toggle it is, instead of
       dropping it and leaving Tab dead until a click. */
    if (ev.type === 'key' && ev.key === 'Tab') toggleCrossHover(false);
    return;
  }
  const tab = tabById(crossHover.tabId);
  if (ev.type === 'enter') {
    crossHover.mouseInside = true;
    cancelCloseCrossHover();
  } else if (ev.type === 'leave') {
    crossHover.mouseInside = false;
    scheduleCrossBranchHide();
    if (!crossDrag) scheduleCloseCrossHover();
  } else if (ev.type === 'background-click') {
    /* Click on the transparent area around the chips (the
       overlay view is larger than the chip extent now):
       close, like clicking outside a menu. The page click
       itself is eaten by the overlay, as it was by the old
       extent-sized rectangle. */
    closeCrossHover({ restoreFocus: false });
  } else if (ev.type === 'chip-contextmenu') {
    const chip = crossChips.find((c) => c.nodeId === ev.nodeId);
    if (!chip || !tab) return;
    const anchor = {
      x: crossHover.anchor.x - crossHover.offsetX + (ev.clientX || 0),
      y: crossHover.anchor.y - crossHover.offsetY + (ev.clientY || 0)
    };
    if (String(ev.nodeId).startsWith('portal:')) {
      const portal = portalsFor(tab, crossHover.focusId).find(
        (x) => x.link.id === String(ev.nodeId).slice(7)
      );
      if (!portal) return;
      openContextMenu(
        [
          {
            label: tr('teleporter.jump'),
            icon: 'swap',
            disabled: portal.dormant,
            fn: () => jumpThroughTeleporter(portal)
          },
          {
            label: tr('teleporter.edit'),
            icon: 'pencil',
            fn: () => openTeleporterEditDialog(portal.link)
          },
          {
            label: tr('teleporter.delete'),
            icon: 'trash',
            fn: () => deleteTeleporter(portal.link.id)
          }
        ],
        anchor
      );
    } else if (tab.nodes[ev.nodeId]) {
      openTeleporterNodeMenu(tab, tab.nodes[ev.nodeId], anchor);
    }
  } else if (ev.type === 'chip-enter') {
    if (crossDrag) return; // no re-centring mid-drag
    crossHover.mouseInside = true;
    cancelCloseCrossHover();
    if (String(ev.nodeId).startsWith('portal:')) {
      crossHover.portalId = String(ev.nodeId).slice(7);
      renderCrossHover();
      return;
    }
    if (crossHover.portalId) {
      crossHover.portalId = null;
    }
    const nodeId = ev.nodeId;
    if (!tab || !tab.nodes[nodeId]) return;
    const chip = crossChips.find((c) => c.nodeId === nodeId);
    if (!chip) return;
    if (chip.cls && chip.cls.includes('ellipsis')) {
      scheduleCrossBranchHide();
      return;
    }
    /* C-LH&C: show this chip's branch row right away, before
       the focus timer fires; hovering a branch chip keeps
       its parent's row up (see buildCascadeLayoutChips). */
    cancelCrossBranchHide();
    crossHover.branchHoverSuppressed = false;
    if (crossHover.orientation === 'cascade-layout') {
      if (crossHover.hoverNodeId !== nodeId) {
        crossHover.hoverNodeId = nodeId;
        renderCrossHover();
      }
    }
    if (nodeId === crossHover.focusId) return;
    /* The hovered chip's centre in content coordinates; after
       re-render the overlay shifts so the new centre chip
       lands on exactly this point, under the stationary
       cursor. */
    /* C-LH&C: the layout is fixed, so the anchor does not
       shift to the hovered chip — only the focus highlight
       moves, and every chip keeps its screen position.
       T-VH&C: the card is fixed under the ・ button, so the
       anchor does not shift either — the focus moves and
       the tree slides inside the card. Shifting the popup
       so the hovered chip stays under the cursor is normal
       H&C, not T-VH&C. */
    const fixedAnchor =
      fixedLayoutOrientation(crossHover.orientation) ||
      fixedCardOrientation(crossHover.orientation);
    const centre = fixedAnchor
        ? { ...crossHover.anchor }
        : {
            x: crossHover.anchor.x + chip.dx,
            y: crossHover.anchor.y + chip.dy
          };
    clearTimeout(crossFocusTimer);
    crossFocusTimer = setTimeout(() => {
      crossFocusTimer = null;
      if (!crossHover || crossHover.focusId === nodeId) return;
      crossHover.focusId = nodeId;
      if (!fixedAnchor) {
        crossHover.anchor = clampCrossAnchor(centre, tab, nodeId, true);
      }
      renderCrossHover();
    }, CROSS_HOVER_FOCUS_DELAY_MS);
  } else if (ev.type === 'chip-leave') {
    clearTimeout(crossFocusTimer);
    crossFocusTimer = null;
    scheduleCrossBranchHide();
  } else if (ev.type === 'chip-click') {
    if (String(ev.nodeId).startsWith('portal:')) {
      const portal = portalsFor(tab, crossHover.focusId).find(
        (x) => x.link.id === String(ev.nodeId).slice(7)
      );
      if (portal && !portal.dormant) jumpThroughTeleporter(portal);
      else showToast(tr('teleporter.dormant'));
      return;
    }
    if (!tab || !tab.nodes[ev.nodeId]) return;
    const origin = crossHover.originId;
    closeCrossHover({ restoreFocus: false });
    if (ev.nodeId !== origin) jumpToNode(tab, ev.nodeId);
  } else if (ev.type === 'drag-start') {
    /* T-VH&C's card never moves, so it cannot be dragged
       (the overlay does not start a drag for it either). */
    if (fixedCardOrientation(crossHover.orientation)) return;
    clearTimeout(crossFocusTimer);
    crossFocusTimer = null;
    cancelCrossBranchHide();
    cancelCloseCrossHover();
    crossDrag = {
      screenX: ev.screenX,
      screenY: ev.screenY,
      anchor: { ...crossHover.anchor }
    };
  } else if (ev.type === 'drag-move') {
    /* The main process moves the overlay view itself
       during the drag (position only, content untouched),
       so there is nothing to re-render here. This used to
       run a full render + IPC + window resize + DOM rebuild
       per mousemove, which is what made dragging feel like
       it was catching on every step. */
    if (crossDrag) {
      crossDrag.lastX = ev.screenX;
      crossDrag.lastY = ev.screenY;
    }
  } else if (ev.type === 'drag-end') {
    if (crossDrag) {
      const endX =
        typeof ev.screenX === 'number' ? ev.screenX : crossDrag.lastX;
      const endY =
        typeof ev.screenY === 'number' ? ev.screenY : crossDrag.lastY;
      if (typeof endX === 'number' && typeof endY === 'number') {
        crossHover.anchor = {
          x: crossDrag.anchor.x + (endX - crossDrag.screenX),
          y: crossDrag.anchor.y + (endY - crossDrag.screenY)
        };
        /* The window already sits at anchor - offset (the
           main process dragged it there), so keep the offset
           and mark the anchor as already accounted for; the
           next render then leaves the window exactly where
           the drag left it instead of snapping it back. */
        crossHover.lastAnchor = { ...crossHover.anchor };
      }
    }
    crossDrag = null;
  } else if (ev.type === 'key') {
    crossHoverKey(ev.key);
  }
}

function crossHoverKey(key) {
  if (!crossHover) return false;
  const tab = tabById(crossHover.tabId);
  if (!tab) {
    closeCrossHover({ restoreFocus: false });
    return true;
  }
  const dirs = {
    ArrowLeft: 'left',
    ArrowRight: 'right',
    ArrowUp: 'up',
    ArrowDown: 'down'
  };
  if (dirs[key]) {
    cancelCrossBranchHide();
    crossHover.hoverNodeId = null;
    crossHover.branchHoverSuppressed = false;
    crossHover.mouseInside = false;
    const portalIds = crossHover.portalIds || [];
    /* Portal focus: → / ↓ next portal, ← / ↑ previous or
       back to the node. */
    if (crossHover.portalId) {
      /* The second half of the south-east diagonal that
         entered the portal zone (via fall-through) is not
         a "next portal" press. */
      const entry = crossHover.lastArrow;
      if (
        entry &&
        entry.portalEntry &&
        Date.now() - entry.at < 350 &&
        ((entry.key === 'ArrowDown' && key === 'ArrowRight') ||
          (entry.key === 'ArrowRight' && key === 'ArrowDown'))
      ) {
        crossHover.lastArrow = null;
        return true;
      }
      const at = portalIds.indexOf(crossHover.portalId);
      if (key === 'ArrowRight' || key === 'ArrowDown') {
        if (at >= 0 && at < portalIds.length - 1) {
          crossHover.portalId = portalIds[at + 1];
        }
      } else if (at > 0) {
        crossHover.portalId = portalIds[at - 1];
      } else {
        crossHover.portalId = null;
      }
      crossHover.lastArrow = null;
      renderCrossHover();
      return true;
    }
    /* South-east diagonal (↓ then →, or → then ↓, quickly)
       focuses the portal zone — the dedicated direction
       portals sit in. The first arrow's move is undone. */
    const last = crossHover.lastArrow;
    const diagonal =
      last &&
      Date.now() - last.at < 350 &&
      ((last.key === 'ArrowDown' && key === 'ArrowRight') ||
        (last.key === 'ArrowRight' && key === 'ArrowDown'));
    const diagonalPortals = diagonal
      ? portalsFor(tab, last.prevFocusId)
      : [];
    if (diagonal && diagonalPortals.length) {
      crossHover.focusId = last.prevFocusId;
      crossHover.portalId = diagonalPortals[0].link.id;
      crossHover.lastArrow = null;
      renderCrossHover();
      return true;
    }
    const prevFocusId = crossHover.focusId;
    const nextFocusId =
      crossHover.orientation === 'cascade-layout'
        ? L.crossMoveCascadeLayout(tab.nodes, crossHover.focusId, dirs[key])
        : crossHover.orientation === 'gravity'
          ? L.crossMoveGravity(tab.nodes, crossHover.focusId, dirs[key])
          : crossHover.orientation === 'tree-view'
            ? L.crossMoveTreeView(tab.nodes, crossHover.focusId, dirs[key])
            : crossHover.orientation === 'vertical'
              ? L.crossMoveVertical(tab.nodes, crossHover.focusId, dirs[key])
              : L.crossMove(tab.nodes, crossHover.focusId, dirs[key]);
    /* Nowhere to go that way and portals sit south-east:
       ↓ / → falls through into the portal zone. */
    if (
      nextFocusId === prevFocusId &&
      portalIds.length &&
      (key === 'ArrowDown' || key === 'ArrowRight')
    ) {
      crossHover.portalId = portalIds[0];
      crossHover.lastArrow = { key, at: Date.now(), portalEntry: true };
      renderCrossHover();
      return true;
    }
    crossHover.focusId = nextFocusId;
    crossHover.lastArrow = { key, at: Date.now(), prevFocusId };
    if (
      !crossHover.mouseInside &&
      !fixedLayoutOrientation(crossHover.orientation) &&
      !fixedCardOrientation(crossHover.orientation)
    ) {
      crossHover.anchor = crossInitialAnchor(crossHover.focusId);
    }
    renderCrossHover();
    return true;
  }
  if (key === 'Enter') {
    if (crossHover.portalId) {
      const portal = portalsFor(tab, crossHover.focusId).find(
        (x) => x.link.id === crossHover.portalId
      );
      if (portal && !portal.dormant) jumpThroughTeleporter(portal);
      else showToast(tr('teleporter.dormant'));
      return true;
    }
    const target = crossHover.focusId;
    const origin = crossHover.originId;
    closeCrossHover({ restoreFocus: false });
    if (target !== origin) jumpToNode(tab, target);
    return true;
  }
  if (key === 'Escape' || key === 'Tab') {
    closeCrossHover();
    return true;
  }
  return false;
}

function bindCrossHover() {
  /* Pointer events come from the overlay view via the main
     process; keyboard stays here (chrome focus) and in the
     main process (page focus), as before. */
  if (api.onCrossEvent) api.onCrossEvent(handleCrossEvent);
  if (api.onMenuEvent) api.onMenuEvent(handleMenuOverlayEvent);
  /* The user switched to another app: the main process has
     already hidden every overlay view (a child overlay can
     otherwise stay stacked above the other app on X11), so
     close the transient popups' state here too, or they would
     still be "open" — and re-shown — on return. Panels,
     dialogs and the find bar keep their state; the main
     process re-shows their mirror on focus. */
  if (api.onAppBlur) {
    api.onAppBlur(() => {
      closeCrossHover({ restoreFocus: false });
      closeBranchMenu();
      closeMiniTree();
      hideSuggest();
      closeMenuOverlay();
      syncVisibility();
    });
  }
  if (api.onContextMenu) api.onContextMenu(handlePageContextMenu);
  if (api.onPanelEvent) api.onPanelEvent(handlePanelMirrorEvent);
  document.addEventListener('contextmenu', handleChromeContextMenu);
  document.addEventListener(
    'keydown',
    (e) => {
      /* The H&C shortcut (cross-toggle, plain Tab by
         default) is customisable / unbindable in the
         shortcut settings. With chrome focus it is handled
         here rather than in the main process, so a plain
         key in a chrome input (address bar, find bar, …)
         keeps its normal job — Tab moves focus, letters
         type — and only opens H&C outside editable fields.
         Ctrl/Alt combos open it even while typing, like
         other browser shortcuts. Page focus is routed by
         the main process (see main.js). */
      const combo = L.comboFromInput({
        key: e.key,
        code: e.code,
        control: e.ctrlKey,
        meta: e.metaKey,
        alt: e.altKey,
        shift: e.shiftKey
      });
      const crossCombo = L.effectiveShortcuts(
        state && state.shortcuts
      )['cross-toggle'];
      const isCrossToggle = !!combo && !!crossCombo && combo === crossCombo;
      if (crossHover) {
        if (
          isCrossToggle &&
          !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
            'Enter', 'Escape', 'Tab'].includes(e.key)
        ) {
          e.preventDefault();
          e.stopPropagation();
          closeCrossHover();
          return;
        }
        if (crossHoverKey(e.key)) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (
        branchMenu &&
        ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
          'Enter', 'Escape'].includes(e.key) &&
        !editableFocus()
      ) {
        /* Cascade open, chrome focus anywhere (e.g. just
           closed settings, focus on body/button): the popup
           is modal for arrows/Enter/Esc. When a branch item
           itself has focus the box handler would also fire,
           so stop propagation here to run it exactly once. */
        if (branchMenuKey(e.key)) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (!isCrossToggle) return;
      if (editableFocus() && L.isPlainShortcutCombo(combo)) return;
      e.preventDefault();
      e.stopPropagation();
      toggleExplorePopup(false);
    },
    true
  );
}

async function closeTab(tabId, opts) {
  opts = opts || {};
  const tab = tabById(tabId);
  if (!tab) return;
  if (!opts.noRestore && tab.mode !== 'secret') {
    closedTabs.push(JSON.parse(JSON.stringify(tab)));
    if (closedTabs.length > 25) closedTabs.shift();
  }
  state.tabs = state.tabs.filter((t) => t.id !== tabId);
  extEvent('tab.closed', tab.mode, tab.id, {
    tabId: tab.id, mode: tab.mode, sectionId: tab.sectionId
  });
  if (tab.mode === 'temp') await api.clearTemp(tabId);
  else await api.viewClose(tabId);
  if (tab.mode === 'secret' && !state.tabs.some((t) => t.mode === 'secret')) {
    await api.clearSecret();
  }
  if (state.activeTabByMode && state.activeTabByMode[tab.mode] === tabId) {
    state.activeTabByMode[tab.mode] = null;
  }
  const sectionEmpty =
    !state.tabs.some(
      (t) => t.mode === tab.mode && t.sectionId === tab.sectionId
    ) &&
    (state.activeTabId === tabId ||
      (state.mode === tab.mode &&
        state.activeSection[tab.mode] === tab.sectionId));
  if (sectionEmpty) {
    /* The section lost its last tab: add a home tab in the same
       section and show it. Never jump to another section/mode. */
    const fresh = makeTab(tab.mode, tab.sectionId);
    state.tabs.push(fresh);
    state.mode = tab.mode;
    state.activeSection[tab.mode] = tab.sectionId;
    state.activeTabId = fresh.id;
    rememberActive(fresh);
  } else if (state.activeTabId === tabId) {
    /* Stay in the closed tab's mode: show its next tab, or a fresh
       home tab in that mode when none is left. Never jump modes. */
    const next = L.pickModeTab(
      state.tabs,
      tab.mode,
      state.activeSection[tab.mode],
      null
    );
    if (next) {
      state.activeTabId = next.id;
      state.mode = next.mode;
      state.activeSection[next.mode] = next.sectionId;
      rememberActive(next);
    } else {
      const fresh = makeTab(tab.mode, tab.sectionId);
      state.tabs.push(fresh);
      state.mode = tab.mode;
      state.activeTabId = fresh.id;
      state.activeSection[tab.mode] = fresh.sectionId;
      rememberActive(fresh);
    }
  }
  transitionSectionSettings(
    tab.mode,
    tab.sectionId,
    state.mode,
    state.activeSection[state.mode]
  );
  if (!opts.skipRender) render();
}

function newTab(mode, sectionId, url, days) {
  const tab = makeTab(mode, sectionId || state.activeSection[mode], { days });
  transitionSectionSettings(
    state.mode,
    state.activeSection[state.mode],
    mode,
    tab.sectionId
  );
  state.tabs.push(tab);
  state.mode = mode;
  state.activeTabId = tab.id;
  state.activeSection[mode] = tab.sectionId;
  rememberActive(tab);
  extEvent('tab.created', tab.mode, tab.id, {
    tabId: tab.id, mode: tab.mode, sectionId: tab.sectionId
  });
  if (url) navigateTab(tab, url);
  else render();
  return tab;
}

function activateTab(tabId) {
  const tab = tabById(tabId);
  if (!tab) return;
  transitionSectionSettings(
    state.mode,
    state.activeSection[state.mode],
    tab.mode,
    tab.sectionId
  );
  state.activeTabId = tabId;
  state.mode = tab.mode;
  state.activeSection[tab.mode] = tab.sectionId;
  rememberActive(tab);
  ensureView(tab).then(() => {
    const node = currentNode(tab);
    if (node && node.url !== HOME) {
      suppressNav.set(tab.id, node.url);
      api.viewLoad(viewTab(tab), node.url);
    }
    render();
  });
  render();
}

async function checkExpiry() {
  const now = Date.now();
  let changed = false;
  for (const tab of [...state.tabs]) {
    L.pruneWorldline(tab.nodes, tab.currentNodeId, now);
    if (tab.mode === 'temp' && tab.expiresAt && tab.expiresAt <= now) {
      await closeTab(tab.id, { skipRender: true, noRestore: true });
      changed = true;
    }
  }
  if (changed) render();
  else renderTabs();
}

/* ---------- rendering ---------- */

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/* Simple stroke icons (same family as the book mark) so buttons and
   menus read as icon + short label instead of explanatory text.
   The full wording lives in each button's tooltip. */
const ICON_PATHS = {
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V4a1 1 0 0 0-1-1H6.5A2.5 2.5 0 0 0 4 5.5v14z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
  books:
    '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V4a1 1 0 0 0-1-1H6.5A2.5 2.5 0 0 0 4 5.5v14z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/><path d="M9 7h6"/>',
  star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.8-3.8"/>',
  home: '<path d="M4 11l8-7 8 7"/><path d="M6 9.5V20h12V9.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  key: '<circle cx="8" cy="15" r="4.5"/><path d="M11.2 11.8L20 3"/><path d="M16 7l3 3"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
  swap: '<path d="M7 4L3.5 7.5 7 11"/><path d="M3.5 7.5H20"/><path d="M17 13l3.5 3.5L17 20"/><path d="M20.5 16.5H4"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  trash:
    '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/><path d="M10 11v6M14 11v6"/>',
  pin: '<path d="M9 4h6l-1 7 3 3H7l3-3z"/><path d="M12 14v7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="M4.5 12.5l5 5L19.5 7"/>',
  pencil:
    '<path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19z"/><path d="M14.5 6.5l3 3"/>',
  tree: '<circle cx="6" cy="5" r="2.2"/><circle cx="6" cy="19" r="2.2"/><circle cx="18" cy="19" r="2.2"/><path d="M6 7.2V17M6 12c4 0 6 1.5 8.5 4.6"/>',
  tab: '<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M3.5 9.5h17"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/>',
  sparkle:
    '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 15.5l.8 2.2 2.2.8-2.2.8L19 21.5l-.8-2.2-2.2-.8 2.2-.8z"/>',
  external:
    '<path d="M14 4h6v6"/><path d="M20 4L11 13"/><path d="M19 13.5V20H4V5h6.5"/>',
  globe:
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18"/>',
  download:
    '<path d="M12 4v11"/><path d="M6.5 10.5L12 16l5.5-5.5"/><path d="M4 20h16"/>',
  folder:
    '<path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.3A2.6 2.6 0 1 1 12 12.2V14"/><path d="M12 17.2h.01"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3.5 7l8.5 6 8.5-6"/>',
  puzzle:
    '<path d="M10 3.5h4v2.6a2.4 2.4 0 1 0 2.9 2.3h3.6v4h-2.6a2.4 2.4 0 1 0-2.3 2.9v5.2h-4v-2.6a2.4 2.4 0 1 0-2.9-2.3H3.5v-4h2.6a2.4 2.4 0 1 0 2.3-2.9z"/>',
  cookie:
    '<circle cx="12" cy="12" r="8.5"/><circle cx="9" cy="9.5" r="1" fill="currentColor" stroke="none"/><circle cx="14.5" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="10" cy="15" r="1" fill="currentColor" stroke="none"/><circle cx="15.5" cy="14" r="1" fill="currentColor" stroke="none"/>',
  'arrow-left': '<path d="M19 12H5"/><path d="M11 6l-6 6 6 6"/>',
  'arrow-right': '<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>',
  reload: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 3v5h-5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
  scissors:
    '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M8.5 8L20 19M8.5 16L20 5"/>',
  clipboard:
    '<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4a3 3 0 0 1 6 0"/>',
  image:
    '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M21 16l-5-5-9 9"/>',
  code: '<path d="M8 6l-6 6 6 6M16 6l6 6-6 6"/>'
};
function icon(name) {
  const span = el('span', 'ui-icon');
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" ' +
    'stroke-linejoin="round">' +
    (ICON_PATHS[name] || '') +
    '</svg>';
  return span;
}
/* Fill a button/heading with icon + short label. */
function setIconLabel(elm, name, label) {
  elm.textContent = '';
  elm.appendChild(icon(name));
  if (label) elm.appendChild(el('span', 'icon-label-text', label));
  return elm;
}
function iconButton(cls, name, label, title) {
  const b = el('button', cls);
  setIconLabel(b, name, label);
  if (title) b.title = title;
  return b;
}

function render() {
  renderChrome();
  renderTabs();
  renderHome();
  refreshOpenPanels();
  syncVisibility();
  save();
}

/* Keep open popups in sync with the state they display. The tree
   panel is rebuilt outright; the section list and the menu are
   rebuilt when the mode / active tab they were rendered for has
   changed; the tab context menu is closed when its tab is no longer
   in the displayed mode/section; search results are rebuilt so tab
   changes show up. Dialogs carry their own captured target (a tab,
   node or section) and stay valid across a mode switch. */
function refreshOpenPanels() {
  /* The hover branch menu belongs to one tab at one node; any
     move away from that spot closes it. */
  if (branchMenu) {
    const tab = activeTab();
    if (
      !tab ||
      tab.id !== branchMenu.tabId ||
      tab.currentNodeId !== branchMenu.nodeId
    ) {
      closeBranchMenu();
    }
  }
  if (miniTree) {
    const tab = activeTab();
    if (
      !tab ||
      tab.id !== miniTree.tabId ||
      tab.currentNodeId !== miniTree.nodeId
    ) {
      closeMiniTree();
    }
  }
  if (crossHover) {
    const tab = activeTab();
    if (
      !tab ||
      tab.id !== crossHover.tabId ||
      tab.currentNodeId !== crossHover.originId ||
      !tab.nodes[crossHover.focusId]
    ) {
      closeCrossHover({ restoreFocus: false });
    }
  }
  if (!$('#worldline-panel').hidden) renderWorldline();
  if (
    !$('#section-panel').hidden &&
    panelContext['section-panel'] !== sectionPanelSignature()
  ) {
    renderSectionPanel(true);
  }
  if (
    !$('#menu-panel').hidden &&
    panelContext['menu-panel'] !== menuPanelSignature()
  ) {
    renderMenu();
  }
  if (!$('#tab-menu-panel').hidden && tabMenuStale()) {
    hidePanel('tab-menu-panel');
  }
  if (!$('#search-panel').hidden) renderSearch();
  if (!$('#widget-menu-panel').hidden && widgetMenuStale()) {
    hidePanel('widget-menu-panel');
  }
}

function widgetMenuStale() {
  if (!widgetMenuTarget) return true;
  if (widgetMenuTarget.kind === 'widget') {
    return !(state.widgets || []).some((w) => w.id === widgetMenuTarget.id);
  }
  return !state.bookmarks.some((b) => b.id === widgetMenuTarget.id);
}

function sectionPanelSignature() {
  const secs = state.sections[state.mode] || [];
  return [
    state.mode,
    state.activeSection[state.mode],
    secs
      .map(
        (s) =>
          s.id +
          ':' +
          s.name +
          ':' +
          (s.parentId || '') +
          ':' +
          (s.syncEnabled === false ? 'off' : 'on') +
          ':' +
          state.tabs.filter(
            (t) => t.mode === state.mode && t.sectionId === s.id
          ).length
      )
      .join(',')
  ].join('|');
}

function menuPanelSignature() {
  const tab = activeTab();
  const cur = currentNode(tab);
  return tab ? tab.id + '|' + tab.mode + '|' + (cur ? cur.url : '') : 'none';
}

function tabMenuStale() {
  if (!tabMenuContext) return true;
  const tab = tabById(tabMenuContext.tabId);
  if (!tab) return true;
  if (tabMenuContext.mode !== state.mode) return true;
  if (tab.mode !== tabMenuContext.mode) return true;
  if (tab.sectionId !== tabMenuContext.sectionId) return true;
  const secs = (state.sections[tab.mode] || [])
    .map((s) => s.id + ':' + s.name)
    .join(',');
  return secs !== tabMenuContext.sections;
}

function renderChrome() {
  updateTranslateButton();
  updateSummaryButton();
  const tab = activeTab();
  const cur = currentNode(tab);
  document.querySelectorAll('#modes button').forEach((b) => {
    b.classList.toggle('on', b.dataset.mode === state.mode);
  });
  const currentSection = (state.sections[state.mode] || []).find(
    (s) => s.id === state.activeSection[state.mode]
  );
  setIconLabel(
    $('#btn-sections'),
    'layers',
    sectionDisplayName(currentSection) + ' ▾'
  );
  const back = cur ? L.backTarget(tab.nodes, cur.id) : null;
  $('#btn-back').disabled = !back;
  $('#btn-back').title = back
    ? hoverClickMode()
      ? tr('ui.backHoverForHoverClick')
      : tr('ui.backHoverForHistoryCascade')
    : tr('common.back');
  const fwd = cur ? L.forwardTarget(tab.nodes, cur.id) : null;
  $('#btn-forward').disabled = !fwd;
  $('#btn-forward').title = fwd
    ? hoverClickMode()
      ? tr('ui.forwardHoverForHoverClick')
      : tr('ui.forwardHoverForHistoryCascade')
    : tr('common.forward');
  const branchCount = cur ? cur.children.length : 0;
  $('#btn-worldline').textContent = branchCount > 1 ? tr('common.branchDot') + branchCount : tr('common.branchDot');
  $('#btn-worldline').classList.toggle('has-branch', branchCount > 1);
  $('#btn-worldline').title = hoverClickMode()
    ? tr('ui.openTreeHoverForHoverClick')
    : tr('ui.openTreeHoverForMiniTree');
  const addr = $('#address');
  if (document.activeElement !== addr) {
    let shown = cur && cur.url !== HOME ? cur.url : '';
    try {
      shown = decodeURI(shown);
    } catch (_e) {
      /* keep raw */
    }
    addr.value = shown;
  }
  const star = $('#btn-bookmark');
  const bookmarked = !!(
    cur &&
    cur.url !== HOME &&
    state.bookmarks.some((b) => b.url === cur.url)
  );
  star.textContent = bookmarked ? '★' : '☆';
  star.classList.toggle('on', bookmarked);
  star.title = bookmarked
    ? tr('ui.bookmarkedClickToRemove')
    : tr('ui.addToBookmarks');
  star.disabled = !cur || cur.url === HOME;
  /* The book button mirrors the star's brightness in every state:
     dimmed (disabled) on the home page, highlighted when the
     current page is already saved in the library. */
  const book = $('#btn-library-save');
  const inLibrary = !!(
    cur &&
    cur.url !== HOME &&
    state.library.some((x) => x.url === cur.url)
  );
  book.classList.toggle('on', inLibrary);
  book.title = inLibrary ? tr('ui.savedToArchiveClickToEdit') : tr('ui.saveToArchive');
  book.disabled = !cur || cur.url === HOME;
  renderExtActions();
}

const knownTabIds = new Set();
let tabsRenderedOnce = false;
function renderTabs() {
  const box = $('#tabs');
  box.innerHTML = '';
  const sectionTabs = state.tabs.filter(
    (t) =>
      t.mode === state.mode && t.sectionId === state.activeSection[state.mode]
  );
  /* Tabs form a tree too: children follow their parent. */
  const tabRows = L.tabTreeRows(sectionTabs);
  const tabs = tabRows.map((r) => r.tab);
  const tabDepth = new Map(tabRows.map((r) => [r.tab.id, r.depth]));
  for (const tab of tabs) {
    const node = currentNode(tab);
    const chip = el('div', 'tab' + (tab.id === state.activeTabId ? ' on' : ''));
    if (tabsRenderedOnce && !knownTabIds.has(tab.id)) {
      chip.classList.add('tab-in');
    }
    knownTabIds.add(tab.id);
    chip.title = nodeDisplayTitle(node);
    const depth = tabDepth.get(tab.id) || 0;
    if (depth) {
      chip.classList.add('tab-child');
      chip.style.marginLeft = Math.min(depth, 4) * 10 + 'px';
      chip.appendChild(el('span', 't-parent-mark', '↳'));
    }
    chip.appendChild(siteIcon(tab, node && node.url, 'site-icon t-icon'));
    chip.appendChild(el('span', 't-title', nodeDisplayTitle(node)));
    if (tab.mode === 'temp' && tab.expiresAt) {
      chip.appendChild(el('span', 't-badge', L.formatRemaining(tab.expiresAt)));
    }
    const close = el('button', 't-close', '×');
    close.title = tr('ui.closeTab');
    close.onclick = (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    };
    chip.appendChild(close);
    chip.onclick = () => activateTab(tab.id);
    chip.onmousedown = (e) => {
      if (e.button === 1) {
        e.preventDefault();
        closeTab(tab.id);
      }
    };
    chip.oncontextmenu = (e) => {
      e.preventDefault();
      openTabMenu(tab, chip);
    };
    box.appendChild(chip);
  }
  tabsRenderedOnce = true;
  box.dataset.density =
    tabs.length > 20 ? 'dense' : tabs.length > 10 ? 'compact' : '';
  /* Keep the active tab reachable when the bar overflows. */
  const active = box.querySelector('.tab.on');
  if (active) {
    active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

/* Right-click menu for a tab chip: move to another section, move to
   another mode, and (temp tabs only) change the retention period.
   Shown with the same overlay-panel mechanism as the other popups,
   so it floats over the page. */
const MODE_LABEL_KEYS = { normal: 'mode.normal', temp: 'mode.temp', secret: 'mode.secret' };
const modeLabel = (mode) => tr(MODE_LABEL_KEYS[mode] || 'mode.normal');

function openTabMenu(tab, chip) {
  tabMenuContext = {
    tabId: tab.id,
    mode: tab.mode,
    sectionId: tab.sectionId,
    sections: (state.sections[tab.mode] || [])
      .map((s) => s.id + ':' + s.name)
      .join(',')
  };
  const panel = $('#tab-menu-panel');
  const body = $('#tab-menu-body');
  body.innerHTML = '';
  const node = currentNode(tab);
  body.appendChild(
    el('div', 'tab-menu-title', nodeDisplayTitle(node))
  );

  const secHead = el('div', 'tab-menu-head');
  setIconLabel(secHead, 'layers', tr('common.section'));
  body.appendChild(secHead);
  for (const sec of state.sections[tab.mode] || []) {
    const b = el(
      'button',
      'section-item' + (sec.id === tab.sectionId ? ' on' : ''),
      (sec.id === tab.sectionId ? '✓ ' : '') + sectionDisplayName(sec)
    );
    b.disabled = sec.id === tab.sectionId;
    b.onclick = () => moveTabToSection(tab, sec);
    body.appendChild(b);
  }

  const modeHead = el('div', 'tab-menu-head');
  setIconLabel(modeHead, 'swap', tr('ui.mode'));
  body.appendChild(modeHead);
  for (const mode of ['normal', 'temp', 'secret']) {
    const b = el(
      'button',
      'section-item' + (mode === tab.mode ? ' on' : ''),
      (mode === tab.mode ? '✓ ' : '') + modeLabel(mode)
    );
    b.disabled = mode === tab.mode;
    b.onclick = () => moveTabToMode(tab, mode);
    body.appendChild(b);
  }

  if (tab.mode === 'temp') {
    const keepHead = el('div', 'tab-menu-head');
    setIconLabel(
      keepHead,
      'clock',
      tr('common.keepRemaining', { remaining: tab.expiresAt ? L.formatRemaining(tab.expiresAt) : '' })
    );
    body.appendChild(keepHead);
    const wrap = el('div', 'retention');
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '30';
    slider.step = '1';
    const number = document.createElement('input');
    number.type = 'number';
    number.min = '0';
    number.max = '365';
    const currentDays = tab.expiresAt
      ? Math.max(0, Math.round((tab.expiresAt - Date.now()) / L.DAY_MS))
      : 3;
    slider.value = String(Math.min(30, currentDays));
    number.value = String(currentDays);
    const apply = (days) => {
      tab.expiresAt = L.expiryForDays(days);
      slider.value = String(Math.min(30, days));
      number.value = String(days);
      renderTabs();
      save();
    };
    slider.oninput = () => apply(Number(slider.value));
    number.onchange = () => apply(Math.max(0, Number(number.value) || 0));
    wrap.appendChild(el('span', '', tr('ui.today')));
    wrap.appendChild(slider);
    wrap.appendChild(el('span', '', tr('ui.30Days')));
    wrap.appendChild(number);
    wrap.appendChild(el('span', '', tr('date.day')));
    body.appendChild(wrap);
  }

  showPanel('tab-menu-panel');
  if (chip) {
    const r = chip.getBoundingClientRect();
    panel.style.left =
      Math.max(8, Math.min(r.left, window.innerWidth - panel.offsetWidth - 8)) +
      'px';
    panel.style.top = r.bottom + 6 + 'px';
    syncVisibility();
  }
}

/* Explicit tab section move (context menu). Sections have
   separate storage (cookies / login state), so the page reloads
   in the destination section's partition: the login state seen
   after the move is that section's, and the origin section's
   login stays behind untouched. Temp tabs already have a
   per-tab partition that does not change with the section, so
   they move without reloading. */
async function moveTabToSection(tab, sec) {
  if (!tab || !sec || tab.sectionId === sec.id) return;
  const node = currentNode(tab);
  const url = node ? node.url : HOME;
  const wasActive = tab.id === state.activeTabId;
  hidePanel('tab-menu-panel');
  if (tab.mode !== 'temp') await api.viewClose(tab.id);
  tab.sectionId = sec.id;
  if (wasActive) {
    state.activeSection[tab.mode] = sec.id;
    if (url !== HOME && tab.mode !== 'temp') {
      suppressNav.set(tab.id, url);
      await api.viewLoad(viewTab(tab), url);
    }
  }
  showToast(tr('section.switchedTo', { name: sectionDisplayName(sec) }));
  render();
}

/* Explicit tab mode move (context menu / menu action). Storage is
   not carried over, matching the existing temp -> normal move: the
   old partition is cleared/closed and the page reloads in the new
   mode's partition, so login state does not follow. Moving into
   secret also drops the recorded tree history (only the current
   page is kept) and the tab stops being persisted, so no history
   remains on disk. */
async function moveTabToMode(tab, newMode) {
  if (!tab || tab.mode === newMode) return;
  const oldMode = tab.mode;
  const node = currentNode(tab);
  const url = node ? node.url : HOME;
  const title = node ? node.title : '';
  const wasActive = tab.id === state.activeTabId;
  hidePanel('tab-menu-panel');
  hidePanel('menu-panel');
  if (oldMode === 'temp') await api.clearTemp(tab.id);
  else await api.viewClose(tab.id);
  if (state.activeTabByMode && state.activeTabByMode[oldMode] === tab.id) {
    state.activeTabByMode[oldMode] = null;
  }
  tab.mode = newMode;
  if (!state.sections[newMode] || !state.sections[newMode].length) {
    state.sections[newMode] = [{ id: 'main', name: 'メイン' }];
  }
  tab.sectionId = state.activeSection[newMode] || 'main';
  tab.expiresAt = newMode === 'temp' ? L.expiryForDays(3) : null;
  if (newMode === 'secret') {
    const root = L.createNode(HOME, tr('common.home'), null);
    tab.nodes = {};
    tab.nodes[root.id] = root;
    tab.rootId = root.id;
    tab.currentNodeId = root.id;
    if (url !== HOME) {
      const cur = L.addChild(tab.nodes, root.id, url, title);
      tab.currentNodeId = cur.id;
    }
  }
  if (oldMode === 'secret' && !state.tabs.some((t) => t.mode === 'secret')) {
    await api.clearSecret();
  }
  if (wasActive) {
    state.mode = newMode;
    state.activeSection[newMode] = tab.sectionId;
    rememberActive(tab);
    if (url !== HOME) {
      suppressNav.set(tab.id, url);
      await api.viewLoad(viewTab(tab), url);
    }
  }
  showToast(tr('mode.switchedTo', { mode: modeLabel(newMode) }));
  render();
}

function tileTint(bm, index) {
  if (Array.isArray(bm.color) && bm.color.length === 3) return bm.color;
  for (const [re, rgb] of SITE_COLORS) if (re.test(bm.url)) return rgb;
  let hash = index;
  for (const ch of bm.url) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return TILE_TINTS[hash % TILE_TINTS.length];
}

function tileBackground(bm, index) {
  const [r, g, b] = tileTint(bm, index);
  const dark = [r, g, b].map((v) => Math.round(v * 0.62));
  const rgba = (c, a) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`;
  /* thin frost film + icon-colour tint; the wallpaper stays visible,
     clouded by the tile's backdrop blur */
  return (
    'linear-gradient(165deg, rgba(255,255,255,.30), rgba(255,255,255,.05) 46%, rgba(255,255,255,0) 62%),' +
    `linear-gradient(150deg, ${rgba([r, g, b], 0.42)}, ${rgba(dark, 0.34)} 78%)`
  );
}

/* ---------- home tiles: bookmarks + widgets ---------- */

/* Tile sizes on the home grid (columns x rows). Widgets and bookmark
   tiles share the same size mechanism; the choice is persisted. */
const TILE_SIZES = ['1x1', '2x1', '1x2', '2x2'];
function tileSizeClass(size) {
  return TILE_SIZES.includes(size) ? ' size-' + size : ' size-1x1';
}
function bookmarkSize(bm) {
  if (TILE_SIZES.includes(bm.size)) return bm.size;
  return bm.wide ? '2x1' : '1x1'; // pre-0.3.10 bookmarks
}

const WIDGET_TYPES = [
  {
    type: 'clock',
    labelKey: 'ui.clock',
    glyph: '◷',
    descKey: 'ui.timeAndDateChooseARegionAndAnalog',
    size: '1x1'
  },
  {
    type: 'calendar',
    labelKey: 'ui.calendar',
    glyph: '▦',
    descKey: 'ui.thisMonthSCalendar',
    size: '1x1'
  },
  {
    type: 'memo',
    labelKey: 'common.notes',
    glyph: '✎',
    descKey: 'ui.freeFormNotes',
    size: '1x1'
  },
  {
    type: 'todo',
    labelKey: 'ui.todaySSchedule',
    glyph: '☑',
    descKey: 'ui.checklistStyleSchedule',
    size: '2x2'
  },
  {
    type: 'stopwatch',
    labelKey: 'ui.stopwatch',
    glyph: '◔',
    descKey: 'ui.startStopAndReset',
    size: '1x1'
  },
  {
    type: 'timer',
    labelKey: 'ui.timer',
    glyph: '◑',
    descKey: 'ui.setTheMinutesAndCountDown',
    size: '1x1'
  },
  {
    type: 'calculator',
    labelKey: 'ui.calculator',
    glyph: '＋−',
    descKey: 'ui.arithmeticAndParentheses',
    size: '1x2'
  },
  {
    type: 'links',
    labelKey: 'ui.links',
    glyph: '↗',
    descKey: 'ui.linksToFrequentlyUsedSites',
    size: '2x1'
  },
  {
    type: 'search',
    labelKey: 'ui.searchBox',
    glyph: '⌕',
    descKey: 'ui.searchOrGoToASite',
    size: '2x1'
  }
];
const widgetLabel = (type) => {
  const def = WIDGET_TYPES.find((w) => w.type === type);
  return def ? tr(def.labelKey) : '';
};

const CLOCK_TIMEZONES = [
  ['local', 'ui.thisDeviceSRegion'],
  ['Asia/Tokyo', 'ui.tokyo'],
  ['Asia/Seoul', 'ui.seoul'],
  ['Asia/Shanghai', 'ui.shanghai'],
  ['Asia/Kolkata', 'ui.india'],
  ['Europe/London', 'ui.london'],
  ['Europe/Paris', 'ui.paris'],
  ['America/New_York', 'ui.newYork'],
  ['America/Chicago', 'ui.chicago'],
  ['America/Denver', 'ui.denver'],
  ['America/Los_Angeles', 'ui.losAngeles'],
  ['Pacific/Auckland', 'ui.auckland'],
  ['UTC', 'UTC']
];

function makeWidget(type) {
  const def = WIDGET_TYPES.find((w) => w.type === type) || WIDGET_TYPES[0];
  const base = { id: L.uid('widget'), type: def.type, size: def.size };
  if (type === 'clock') {
    return {
      ...base,
      tz: 'local',
      analog: false,
      seconds: false,
      hour12: false,
      dial: 'ticks',
      secondHand: true,
      showDate: true
    };
  }
  if (type === 'calendar') return { ...base, weekStart: 0 };
  if (type === 'memo') return { ...base, text: '' };
  if (type === 'todo') return { ...base, items: [], date: todayKey() };
  if (type === 'stopwatch') return { ...base, elapsed: 0, runningSince: null };
  if (type === 'timer')
    return { ...base, minutes: 5, endsAt: null, remaining: null, done: false };
  if (type === 'calculator') return { ...base, expr: '' };
  if (type === 'links') {
    return {
      ...base,
      links: [
        { title: 'Wikipedia', url: 'https://ja.wikipedia.org/' },
        { title: 'YouTube', url: 'https://www.youtube.com/' }
      ]
    };
  }
  if (type === 'search') return { ...base, engine: 'default' };
  return base;
}

function todayKey() {
  const d = new Date();
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

/* Bookmarks and widgets share one home grid and one persisted order
   (state.tileOrder). The "+" add tile stays first; every other tile
   can be grabbed and dragged to reorder. */
function orderedTiles() {
  const widgets = state.widgets || [];
  const byId = new Map();
  for (const w of widgets) byId.set(w.id, { kind: 'widget', item: w });
  state.bookmarks.forEach((bm, i) =>
    byId.set(bm.id, { kind: 'bookmark', item: bm, index: i })
  );
  const migration = [
    ...widgets.map((w) => w.id),
    ...state.bookmarks.map((b) => b.id)
  ];
  const order = L.normalizeTileOrder(state.tileOrder, migration);
  if (JSON.stringify(order) !== JSON.stringify(state.tileOrder || [])) {
    state.tileOrder = order;
  }
  return order.map((id) => byId.get(id)).filter(Boolean);
}

function renderHome() {
  const gallery = $('#widget-gallery');
  $('#home-inner').hidden = widgetGalleryOpen;
  gallery.hidden = !widgetGalleryOpen;
  if (widgetGalleryOpen) {
    renderWidgetGallery();
    return;
  }
  const tiles = $('#tiles');
  tiles.innerHTML = '';
  const addTile = el('button', 'tile tile-add');
  addTile.title = tr('ui.addBookmark');
  addTile.appendChild(el('span', 'tile-glyph', '＋'));
  addTile.onclick = openBookmarkDialog;
  tiles.appendChild(addTile);
  for (const entry of orderedTiles()) {
    if (entry.kind === 'widget') {
      tiles.appendChild(renderWidget(entry.item));
    } else {
      const bm = entry.item;
      const tile = el('button', 'tile' + tileSizeClass(bookmarkSize(bm)));
      tile.dataset.tileId = bm.id;
      tile.dataset.tileKind = 'bookmark';
      tile.title = tr('ui.dragToReorderRightClickToEdit');
      tile.style.background = tileBackground(bm, entry.index);
      const glyph = el('span', 'tile-glyph');
      const tab = activeTab();
      const favicon = tab ? faviconFor(tab, bm.url) : null;
      if (favicon) {
        const img = document.createElement('img');
        img.className = 'tile-favicon';
        img.src = favicon;
        img.alt = '';
        img.draggable = false;
        /* A stale/broken cached icon falls back to the letter. */
        img.onerror = () => {
          glyph.textContent = (bm.title || '?').slice(0, 1);
        };
        glyph.appendChild(img);
      } else {
        glyph.textContent = (bm.title || '?').slice(0, 1);
        if (tab) ensureBookmarkFavicon(tab, bm.url);
      }
      tile.appendChild(glyph);
      tile.appendChild(el('span', 'tile-label', bm.title));
      tile.onclick = () => {
        if (tileDragJustEnded) return;
        const tab = activeTab();
        if (tab) navigateTab(tab, bm.url);
      };
      tile.oncontextmenu = (e) => {
        e.preventDefault();
        openBookmarkMenu(bm, e.clientX, e.clientY);
      };
      attachTileDrag(tile);
      tiles.appendChild(tile);
    }
  }
  renderSearch();
}

/* Grab-and-drag reordering for home tiles (pointer events, so mouse
   and touch share one path). A short press is still a click; past a
   small threshold the tile lifts into a ghost that follows the
   pointer while the grid reflows live underneath. Interactive
   controls inside a widget (inputs, buttons, checkboxes) keep their
   own behaviour and never start a drag. The order is committed to
   state.tileOrder on release and persisted by save(). */
let tileDragJustEnded = false;
function attachTileDrag(tile) {
  tile.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || tileDragJustEnded) return;
    if (e.target.closest('input, textarea, select, label')) return;
    if (tile.classList.contains('widget') && e.target.closest('button, a'))
      return;
    const startX = e.clientX;
    const startY = e.clientY;
    const rect = tile.getBoundingClientRect();
    let ghost = null;
    let dragging = false;
    const move = (ev) => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 7) return;
        dragging = true;
        ghost = tile.cloneNode(true);
        ghost.classList.add('tile-ghost');
        ghost.style.width = rect.width + 'px';
        ghost.style.height = rect.height + 'px';
        document.body.appendChild(ghost);
        tile.classList.add('tile-dragging');
      }
      ghost.style.left = ev.clientX - (startX - rect.left) + 'px';
      ghost.style.top = ev.clientY - (startY - rect.top) + 'px';
      const under = document.elementFromPoint(ev.clientX, ev.clientY);
      const target =
        under && under.closest
          ? under.closest('#tiles .tile[data-tile-id]')
          : null;
      if (target && target !== tile) {
        const tr = target.getBoundingClientRect();
        const after =
          ev.clientX > tr.left + tr.width / 2 ||
          ev.clientY > tr.top + tr.height * 0.75;
        /* FLIP: record positions, reorder, then glide each tile
           from its old spot to the new one (transform only). */
        const tilesNow = [
          ...document.querySelectorAll('#tiles .tile[data-tile-id]')
        ];
        const before = new Map(
          tilesNow.map((t) => [t, t.getBoundingClientRect()])
        );
        target.parentNode.insertBefore(
          tile,
          after ? target.nextSibling : target
        );
        for (const t of tilesNow) {
          if (t === tile) continue;
          const b = before.get(t);
          const a = t.getBoundingClientRect();
          const dx = b.left - a.left;
          const dy = b.top - a.top;
          if (!dx && !dy) continue;
          t.animate(
            [
              { transform: 'translate(' + dx + 'px,' + dy + 'px)' },
              { transform: 'translate(0,0)' }
            ],
            { duration: 220, easing: 'cubic-bezier(.22,1,.36,1)' }
          );
        }
      }
    };
    const up = (ev) => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      if (!dragging) return;
      if (ghost) ghost.remove();
      tile.classList.remove('tile-dragging');
      if (ev.type !== 'pointercancel') {
        const ids = [
          ...document.querySelectorAll('#tiles .tile[data-tile-id]')
        ].map((t) => t.dataset.tileId);
        state.tileOrder = L.normalizeTileOrder(
          ids,
          orderedTiles().map((t) => t.item.id)
        );
        save();
        showToast(tr('ui.reordered'));
      } else {
        renderHome();
      }
      /* Swallow the click that follows a drag (bookmark navigation,
         widget buttons) without eating the next real click. */
      tileDragJustEnded = true;
      setTimeout(() => {
        tileDragJustEnded = false;
      }, 120);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  });
}

/* Dedicated widget-picker screen: a catalogue of widget kinds over
   the home area, instead of a small menu choice. */
function renderWidgetGallery() {
  const grid = $('#widget-gallery-grid');
  grid.innerHTML = '';
  for (const def of WIDGET_TYPES) {
    const count = (state.widgets || []).filter(
      (w) => w.type === def.type
    ).length;
    const card = el('button', 'widget-card');
    card.appendChild(el('span', 'widget-card-glyph', def.glyph));
    card.title = tr(def.descKey);
    card.appendChild(el('span', 'widget-card-name', tr(def.labelKey)));
    const add = el('span', 'widget-card-add');
    setIconLabel(add, 'plus', count ? tr('ui.add') + count + tr('common.closeParen') : tr('common.add'));
    card.appendChild(add);
    card.onclick = () => {
      if (!state.widgets) state.widgets = [];
      state.widgets.push(makeWidget(def.type));
      showToast(tr('widget.added', { name: tr(def.labelKey) }));
      render();
    };
    grid.appendChild(card);
  }
}

function openWidgetGallery() {
  hidePanel('menu-panel');
  widgetGalleryOpen = true;
  render();
}

function formatClockParts(widget, now) {
  const tz = widget.tz && widget.tz !== 'local' ? widget.tz : undefined;
  const parts = {};
  try {
    for (const p of new Intl.DateTimeFormat(I18n.getLanguage(), {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit'
    }).formatToParts(now))
      parts[p.type] = p.value;
  } catch (_e) {
    return formatClockParts({ ...widget, tz: 'local' }, now);
  }
  return parts;
}

function clockText(widget, now) {
  const p = formatClockParts(widget, now);
  let hour = Number(p.hour) % 24;
  let suffix = '';
  if (widget.hour12) {
    suffix = hour < 12 ? tr('ui.am') : tr('ui.pm');
    hour = hour % 12 || 12;
  }
  const hh = widget.hour12 ? String(hour) : String(hour).padStart(2, '0');
  return hh + ':' + p.minute + (widget.seconds ? ':' + p.second : '') + suffix;
}

/* Analog face. widget.dial picks the dial furniture:
   'ticks' (marks only), 'numerals' (12/3/6/9), 'both', or 'none'
   (bare hands, no ring). Older widgets have no dial field and keep
   the original ticked face. */
function analogClockSvg(widget) {
  const dial = (widget && widget.dial) || 'ticks';
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('class', 'widget-analog');
  if (dial !== 'none') {
    const face = document.createElementNS(NS, 'circle');
    face.setAttribute('cx', '50');
    face.setAttribute('cy', '50');
    face.setAttribute('r', '46');
    face.setAttribute('class', 'analog-face');
    svg.appendChild(face);
  }
  if (dial === 'ticks' || dial === 'both') {
    for (let i = 0; i < 12; i++) {
      const a = (i * Math.PI) / 6;
      const tick = document.createElementNS(NS, 'line');
      const r1 = i % 3 === 0 ? 38 : 41;
      tick.setAttribute('x1', 50 + r1 * Math.sin(a));
      tick.setAttribute('y1', 50 - r1 * Math.cos(a));
      tick.setAttribute('x2', 50 + 44 * Math.sin(a));
      tick.setAttribute('y2', 50 - 44 * Math.cos(a));
      tick.setAttribute('class', 'analog-tick');
      svg.appendChild(tick);
    }
  }
  if (dial === 'numerals' || dial === 'both') {
    const spots = [
      [12, 50, 18],
      [3, 82, 50],
      [6, 50, 82],
      [9, 18, 50]
    ];
    for (const [num, x, y] of spots) {
      const text = document.createElementNS(NS, 'text');
      text.setAttribute('x', x);
      text.setAttribute('y', y);
      text.setAttribute('class', 'analog-numeral');
      text.textContent = String(num);
      svg.appendChild(text);
    }
  }
  const hands = ['analog-hour', 'analog-minute'];
  if (!widget || widget.secondHand !== false) hands.push('analog-second');
  for (const cls of hands) {
    const hand = document.createElementNS(NS, 'line');
    hand.setAttribute('x1', '50');
    hand.setAttribute('y1', '50');
    hand.setAttribute('x2', '50');
    hand.setAttribute('y2', '50');
    hand.setAttribute('class', cls);
    svg.appendChild(hand);
  }
  const pin = document.createElementNS(NS, 'circle');
  pin.setAttribute('cx', '50');
  pin.setAttribute('cy', '50');
  pin.setAttribute('r', '3');
  pin.setAttribute('class', 'analog-pin');
  svg.appendChild(pin);
  return svg;
}

function setAnalogHands(svg, widget, now) {
  const p = formatClockParts(widget, now);
  const h = Number(p.hour) % 24;
  const m = Number(p.minute);
  const s = Number(p.second);
  const set = (cls, angle, len) => {
    const hand = svg.querySelector('.' + cls);
    if (!hand) return;
    hand.setAttribute('x2', 50 + len * Math.sin(angle));
    hand.setAttribute('y2', 50 - len * Math.cos(angle));
  };
  set('analog-hour', (((h % 12) + m / 60) * Math.PI) / 6, 24);
  set('analog-minute', ((m + s / 60) * Math.PI) / 30, 34);
  set('analog-second', (s * Math.PI) / 30, 38);
}

function stopwatchElapsed(widget, now) {
  return (
    (widget.elapsed || 0) +
    (widget.runningSince ? now - widget.runningSince : 0)
  );
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
}

function timerRemaining(widget, now) {
  if (widget.endsAt) return widget.endsAt - now;
  if (widget.remaining != null) return widget.remaining;
  return (widget.minutes || 5) * 60 * 1000;
}

function renderWidget(widget) {
  const tile = el(
    'div',
    'tile widget widget-' + widget.type + tileSizeClass(widget.size)
  );
  tile.dataset.widgetId = widget.id;
  tile.dataset.tileId = widget.id;
  tile.dataset.tileKind = 'widget';
  tile.title = tr('ui.dragToReorderRightClickToEdit');
  tile.oncontextmenu = (e) => {
    e.preventDefault();
    openWidgetMenu(widget, e.clientX, e.clientY);
  };
  attachTileDrag(tile);
  const label = () =>
    tile.appendChild(
      el('span', 'tile-label widget-label', widgetLabel(widget.type))
    );

  if (widget.type === 'clock') {
    const p = formatClockParts(widget, new Date());
    const dateText = tr('date.clockDate', { month: p.month, day: p.day, weekday: p.weekday });
    if (widget.analog) {
      const svg = analogClockSvg(widget);
      setAnalogHands(svg, widget, new Date());
      tile.appendChild(svg);
      if (widget.showDate !== false) {
        tile.appendChild(el('div', 'widget-date', dateText));
      }
    } else {
      const time = el('div', 'widget-time', clockText(widget, new Date()));
      tile.appendChild(time);
      if (widget.showDate !== false) {
        tile.appendChild(el('div', 'widget-date', dateText));
      }
    }
    const tzKey = (CLOCK_TIMEZONES.find(([v]) => v === widget.tz) || [])[1];
    const tzLabel = tzKey ? tr(tzKey) : '';
    if (widget.tz && widget.tz !== 'local' && tzLabel) {
      tile.appendChild(el('span', 'widget-tz', tzLabel));
    }
  } else if (widget.type === 'calendar') {
    const now = new Date();
    tile.appendChild(
      el(
        'div',
        'widget-cal-title',
        tr('date.calendarTitle', { year: now.getFullYear(), month: now.getMonth() + 1 })
      )
    );
    const grid = el('div', 'widget-cal');
    const heads = ['date.day', 'date.month', 'date.tue', 'date.wed', 'date.thu', 'date.fri', 'date.sat'].map((k) => tr(k));
    const start = widget.weekStart === 1 ? 1 : 0;
    for (let i = 0; i < 7; i++) {
      grid.appendChild(el('span', 'widget-cal-head', heads[(start + i) % 7]));
    }
    const first = new Date(now.getFullYear(), now.getMonth(), 1).getDay();
    const lead = (first - start + 7) % 7;
    const days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    for (let i = 0; i < lead; i++) grid.appendChild(el('span', '', ''));
    for (let d = 1; d <= days; d++) {
      grid.appendChild(
        el('span', d === now.getDate() ? 'widget-cal-today' : '', String(d))
      );
    }
    tile.appendChild(grid);
  } else if (widget.type === 'memo') {
    const area = document.createElement('textarea');
    area.className = 'widget-memo';
    area.setAttribute('aria-label', tr('common.notes'));
    area.value = widget.text || '';
    area.addEventListener('input', () => {
      widget.text = area.value;
      save();
    });
    tile.appendChild(area);
    label();
  } else if (widget.type === 'todo') {
    if (widget.date !== todayKey()) {
      /* New day: finished items drop off, unfinished carry over. */
      widget.items = (widget.items || []).filter((it) => !it.done);
      widget.date = todayKey();
    }
    const list = el('div', 'widget-todo-list');
    for (const item of widget.items || []) {
      const row = el('label', 'widget-todo-item' + (item.done ? ' done' : ''));
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = !!item.done;
      box.onchange = () => {
        item.done = box.checked;
        render();
      };
      row.append(box, el('span', '', item.text));
      list.appendChild(row);
    }
    if (!(widget.items || []).length) {
      list.appendChild(el('div', 'widget-empty', tr('ui.noEvents')));
    }
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'widget-input';
    input.placeholder = tr('ui.event');
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !input.value.trim()) return;
      widget.items = widget.items || [];
      widget.items.push({
        id: L.uid('todo'),
        text: input.value.trim(),
        done: false
      });
      render();
    });
    tile.append(list, input);
    label();
  } else if (widget.type === 'stopwatch') {
    const disp = el(
      'div',
      'widget-time widget-sw-display',
      formatDuration(stopwatchElapsed(widget, Date.now()))
    );
    const row = el('div', 'widget-btn-row');
    const toggle = el('button', 'widget-btn', widget.runningSince ? '❚❚' : '▶');
    toggle.title = widget.runningSince ? tr('ui.stop') : tr('ui.start');
    toggle.onclick = () => {
      if (widget.runningSince) {
        widget.elapsed = stopwatchElapsed(widget, Date.now());
        widget.runningSince = null;
      } else {
        widget.runningSince = Date.now();
      }
      render();
    };
    const reset = el('button', 'widget-btn', '↺');
    reset.title = tr('ui.reset');
    reset.onclick = () => {
      widget.elapsed = 0;
      widget.runningSince = null;
      render();
    };
    row.append(toggle, reset);
    tile.append(disp, row);
    label();
  } else if (widget.type === 'timer') {
    const remain = timerRemaining(widget, Date.now());
    const disp = el(
      'div',
      'widget-time widget-timer-display' +
        (widget.done ? ' widget-timer-done' : ''),
      widget.done ? tr('ui.done') : formatDuration(remain)
    );
    const row = el('div', 'widget-btn-row');
    const toggle = el('button', 'widget-btn', widget.endsAt ? '❚❚' : '▶');
    toggle.title = widget.endsAt ? tr('ui.pause') : tr('ui.start');
    toggle.onclick = () => {
      if (widget.endsAt) {
        widget.remaining = Math.max(0, widget.endsAt - Date.now());
        widget.endsAt = null;
      } else {
        const ms =
          widget.done || timerRemaining(widget, Date.now()) <= 0
            ? (widget.minutes || 5) * 60 * 1000
            : timerRemaining(widget, Date.now());
        widget.endsAt = Date.now() + ms;
        widget.remaining = null;
        widget.done = false;
      }
      render();
    };
    const reset = el('button', 'widget-btn', '↺');
    reset.title = tr('ui.reset');
    reset.onclick = () => {
      widget.endsAt = null;
      widget.remaining = null;
      widget.done = false;
      render();
    };
    row.append(toggle, reset);
    tile.append(disp, row);
    label();
  } else if (widget.type === 'calculator') {
    const disp = el('div', 'widget-calc-display', widget.expr || '0');
    const keys = el('div', 'widget-calc-keys');
    const press = (key) => {
      if (key === 'C') widget.expr = '';
      else if (key === '⌫') widget.expr = (widget.expr || '').slice(0, -1);
      else if (key === '=') {
        const v = L.evalExpression(widget.expr || '');
        widget.expr = v == null ? '' : String(v);
        if (v == null) showToast(tr('ui.cannotCalculate'));
      } else widget.expr = (widget.expr || '') + key;
      render();
    };
    for (const key of [
      '7',
      '8',
      '9',
      '÷',
      '4',
      '5',
      '6',
      '×',
      '1',
      '2',
      '3',
      '−',
      '0',
      '.',
      '=',
      '＋',
      'C',
      '⌫',
      '(',
      ')'
    ]) {
      const b = el('button', 'widget-calc-key', key);
      b.onclick = () => press(key === '＋' ? '+' : key);
      keys.appendChild(b);
    }
    tile.append(disp, keys);
    label();
  } else if (widget.type === 'links') {
    const list = el('div', 'widget-links');
    for (const link of widget.links || []) {
      const b = el('button', 'widget-link', link.title || link.url);
      b.title = link.url;
      b.onclick = () => {
        const tab = activeTab();
        if (tab) navigateTab(tab, normalizeAddress(link.url) || link.url);
      };
      list.appendChild(b);
    }
    if (!(widget.links || []).length) {
      list.appendChild(el('div', 'widget-empty', tr('ui.noLink')));
    }
    tile.appendChild(list);
    label();
  } else if (widget.type === 'search') {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'widget-input widget-search-input';
    input.setAttribute('aria-label', tr('common.search'));
    const go = () => {
      const q = input.value.trim();
      if (!q) return;
      const tab = activeTab();
      if (!tab) return;
      let url = normalizeAddress(q);
      if (
        url &&
        !L.looksLikeUrl(q) &&
        widget.engine &&
        widget.engine !== 'default'
      ) {
        url = L.searchUrl(widget.engine, settings().searchCustomUrl, q);
      }
      navigateTab(tab, url);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') go();
    });
    const row = el('div', 'widget-btn-row');
    const btn = iconButton('widget-btn', 'search', '', tr('common.search'));
    btn.onclick = go;
    row.appendChild(btn);
    tile.append(input, row);
    label();
  }
  return tile;
}

/* Per-second refresh of time-based widgets without a full re-render
   (which would drop input focus). */
function tickWidgets() {
  const now = new Date();
  for (const widget of state.widgets || []) {
    if (
      widget.type === 'timer' &&
      widget.endsAt &&
      widget.endsAt <= now.getTime() &&
      !widget.done
    ) {
      widget.done = true;
      widget.endsAt = null;
      widget.remaining = 0;
      showToast(tr('ui.timerDone'));
      if (activeTab() && isHome(activeTab()) && !widgetGalleryOpen) {
        renderHome();
      } else {
        save();
      }
      continue;
    }
    const tile = document.querySelector(
      '.tile.widget[data-widget-id="' + widget.id + '"]'
    );
    if (!tile) continue;
    if (widget.type === 'clock') {
      if (widget.analog) {
        const svg = tile.querySelector('.widget-analog');
        if (svg) setAnalogHands(svg, widget, now);
      } else {
        const time = tile.querySelector('.widget-time');
        if (time) time.textContent = clockText(widget, now);
      }
      const date = tile.querySelector('.widget-date');
      if (date) {
        const p = formatClockParts(widget, now);
        date.textContent = tr('date.clockDate', { month: p.month, day: p.day, weekday: p.weekday });
      }
    } else if (widget.type === 'stopwatch' && widget.runningSince) {
      const disp = tile.querySelector('.widget-sw-display');
      if (disp) {
        disp.textContent = formatDuration(
          stopwatchElapsed(widget, now.getTime())
        );
      }
    } else if (widget.type === 'timer' && widget.endsAt) {
      const disp = tile.querySelector('.widget-timer-display');
      if (disp) {
        disp.textContent = formatDuration(
          timerRemaining(widget, now.getTime())
        );
      }
    }
  }
}

/* ---------- widget / bookmark right-click editing ---------- */

function sizeSelector(current, onPick) {
  const wrap = el('div', 'widget-size-row');
  for (const size of TILE_SIZES) {
    const b = el(
      'button',
      'widget-size-btn' + (size === current ? ' on' : ''),
      size.replace('x', '×')
    );
    b.title = tr('ui.tileSize') + size.replace('x', '×');
    b.onclick = () => onPick(size);
    wrap.appendChild(b);
  }
  return wrap;
}

function editRow(labelText, control) {
  const row = el('div', 'widget-edit-row');
  row.appendChild(el('label', '', labelText));
  row.appendChild(control);
  return row;
}

function editSelect(options, value, onChange) {
  const sel = document.createElement('select');
  for (const [v, text] of options) {
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = text;
    if (String(v) === String(value)) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.onchange = () => onChange(sel.value);
  return sel;
}

function editCheck(checked, onChange) {
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = !!checked;
  box.onchange = () => onChange(box.checked);
  return box;
}

/* Two-or-more-way segmented switch (clearer than a lone checkbox
   for e.g. digital/analog, and impossible to misread). */
function editSegment(options, value, onChange) {
  const wrap = el('div', 'widget-segment');
  for (const [v, text] of options) {
    const b = el(
      'button',
      'widget-segment-btn' + (String(v) === String(value) ? ' on' : ''),
      text
    );
    b.type = 'button';
    b.onclick = () => {
      if (String(v) !== String(value)) onChange(v);
    };
    wrap.appendChild(b);
  }
  return wrap;
}

function positionWidgetMenu(x, y) {
  const panel = $('#widget-menu-panel');
  showPanel('widget-menu-panel');
  panel.style.left =
    Math.max(8, Math.min(x, window.innerWidth - panel.offsetWidth - 8)) + 'px';
  panel.style.right = 'auto';
  panel.style.top =
    Math.max(8, Math.min(y, window.innerHeight - panel.offsetHeight - 8)) +
    'px';
  syncVisibility();
}

function openWidgetMenu(widget, x, y) {
  widgetMenuTarget = { kind: 'widget', id: widget.id };
  setIconLabel(
    $('#widget-menu-title'),
    'grid',
    widgetLabel(widget.type) || tr('html.widgets')
  );
  const body = $('#widget-menu-body');
  body.innerHTML = '';
  const refresh = () => {
    render();
    openWidgetMenu(widget, x, y);
  };

  body.appendChild(
    editRow(
      tr('ui.size'),
      sizeSelector(widget.size || '1x1', (size) => {
        widget.size = size;
        refresh();
      })
    )
  );

  if (widget.type === 'clock') {
    body.appendChild(
      editRow(
        tr('ui.display'),
        editSegment(
          [
            ['digital', tr('ui.digital')],
            ['analog', tr('ui.analog')]
          ],
          widget.analog ? 'analog' : 'digital',
          (v) => {
            widget.analog = v === 'analog';
            refresh();
          }
        )
      )
    );
    body.appendChild(
      editRow(
        tr('ui.region'),
        editSelect(CLOCK_TIMEZONES.map(([v, k]) => [v, tr(k)]), widget.tz || 'local', (v) => {
          widget.tz = v;
          refresh();
        })
      )
    );
    if (widget.analog) {
      body.appendChild(
        editRow(
          tr('ui.dial'),
          editSelect(
            [
              ['ticks', tr('ui.tickMarks')],
              ['numerals', tr('ui.numbers')],
              ['both', tr('ui.tickMarksNumbers')],
              ['none', tr('common.none')]
            ],
            widget.dial || 'ticks',
            (v) => {
              widget.dial = v;
              refresh();
            }
          )
        )
      );
      body.appendChild(
        editRow(
          tr('ui.secondHand'),
          editCheck(widget.secondHand !== false, (v) => {
            widget.secondHand = v;
            refresh();
          })
        )
      );
    } else {
      body.appendChild(
        editRow(
          tr('ui.sec'),
          editCheck(widget.seconds, (v) => {
            widget.seconds = v;
            refresh();
          })
        )
      );
      body.appendChild(
        editRow(
          tr('ui.12HourFormat'),
          editCheck(widget.hour12, (v) => {
            widget.hour12 = v;
            refresh();
          })
        )
      );
    }
    body.appendChild(
      editRow(
        tr('ui.date'),
        editCheck(widget.showDate !== false, (v) => {
          widget.showDate = v;
          refresh();
        })
      )
    );
  } else if (widget.type === 'calendar') {
    body.appendChild(
      editRow(
        tr('ui.weekStartsOn'),
        editSelect(
          [
            ['0', tr('ui.sunday')],
            ['1', tr('ui.monday')]
          ],
          String(widget.weekStart || 0),
          (v) => {
            widget.weekStart = Number(v);
            refresh();
          }
        )
      )
    );
  } else if (widget.type === 'memo') {
    const area = document.createElement('textarea');
    area.className = 'widget-edit-text';
    area.rows = 5;
    area.value = widget.text || '';
    area.addEventListener('input', () => {
      widget.text = area.value;
      save();
      renderHome();
    });
    body.appendChild(editRow(tr('common.notes'), area));
  } else if (widget.type === 'todo') {
    const list = el('div', 'widget-edit-list');
    for (const item of widget.items || []) {
      const row = el('div', 'widget-edit-item');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = !!item.done;
      box.onchange = () => {
        item.done = box.checked;
        refresh();
      };
      const text = document.createElement('input');
      text.type = 'text';
      text.value = item.text;
      text.onchange = () => {
        item.text = text.value;
        save();
        renderHome();
      };
      const del = el('button', 'section-delete', '×');
      del.title = tr('ui.deleteThisEvent');
      del.onclick = () => {
        widget.items = widget.items.filter((it) => it.id !== item.id);
        refresh();
      };
      row.append(box, text, del);
      list.appendChild(row);
    }
    body.appendChild(list);
    const add = iconButton('primary-wide', 'plus', tr('ui.events'), tr('ui.addEvent'));
    add.onclick = () => {
      widget.items = widget.items || [];
      widget.items.push({ id: L.uid('todo'), text: '', done: false });
      refresh();
    };
    body.appendChild(add);
    const clearDone = iconButton(
      'primary-wide',
      'check',
      tr('ui.clearCompleted'),
      tr('ui.clearCompletedEvents')
    );
    clearDone.onclick = () => {
      widget.items = (widget.items || []).filter((it) => !it.done);
      refresh();
    };
    body.appendChild(clearDone);
  } else if (widget.type === 'stopwatch') {
    const reset = iconButton('primary-wide', 'clock', tr('ui.reset'));
    reset.onclick = () => {
      widget.elapsed = 0;
      widget.runningSince = null;
      refresh();
    };
    body.appendChild(reset);
  } else if (widget.type === 'timer') {
    const mins = document.createElement('input');
    mins.type = 'number';
    mins.min = '1';
    mins.max = '999';
    mins.value = String(widget.minutes || 5);
    mins.onchange = () => {
      widget.minutes = Math.max(1, Number(mins.value) || 5);
      widget.endsAt = null;
      widget.remaining = null;
      widget.done = false;
      refresh();
    };
    body.appendChild(editRow(tr('ui.fraction'), mins));
  } else if (widget.type === 'calculator') {
    const clear = iconButton('primary-wide', 'x', tr('ui.clearExpression'));
    clear.onclick = () => {
      widget.expr = '';
      refresh();
    };
    body.appendChild(clear);
  } else if (widget.type === 'links') {
    const list = el('div', 'widget-edit-list');
    (widget.links || []).forEach((link, idx) => {
      const row = el('div', 'widget-edit-item widget-edit-link');
      const title = document.createElement('input');
      title.type = 'text';
      title.placeholder = tr('common.name');
      title.value = link.title || '';
      title.onchange = () => {
        link.title = title.value;
        save();
        renderHome();
      };
      const url = document.createElement('input');
      url.type = 'text';
      url.placeholder = 'URL';
      url.value = link.url || '';
      url.onchange = () => {
        link.url = url.value;
        save();
        renderHome();
      };
      const del = el('button', 'section-delete', '×');
      del.title = tr('ui.deleteThisLink');
      del.onclick = () => {
        widget.links.splice(idx, 1);
        refresh();
      };
      row.append(title, url, del);
      list.appendChild(row);
    });
    body.appendChild(list);
    const add = iconButton('primary-wide', 'plus', tr('ui.links.8fe750'), tr('ui.addLink'));
    add.onclick = () => {
      widget.links = widget.links || [];
      widget.links.push({ title: '', url: '' });
      refresh();
    };
    body.appendChild(add);
  } else if (widget.type === 'search') {
    body.appendChild(
      editRow(
        tr('ui.searchEngine'),
        editSelect(
          [
            ['default', tr('ui.followSettings')],
            ...L.SEARCH_ENGINES.map((e) => [e.id, e.nameKey ? tr(e.nameKey) : e.name])
          ],
          widget.engine || 'default',
          (v) => {
            widget.engine = v;
            refresh();
          }
        )
      )
    );
  }

  const del = iconButton(
    'primary-wide widget-delete',
    'trash',
    tr('common.delete'),
    tr('ui.deleteThisWidget')
  );
  del.onclick = () => {
    state.widgets = state.widgets.filter((w) => w.id !== widget.id);
    hidePanel('widget-menu-panel');
    render();
  };
  body.appendChild(del);
  positionWidgetMenu(x, y);
}

function openBookmarkMenu(bm, x, y) {
  widgetMenuTarget = { kind: 'bookmark', id: bm.id };
  setIconLabel($('#widget-menu-title'), 'star', tr('common.bookmarks'));
  const body = $('#widget-menu-body');
  body.innerHTML = '';
  const refresh = () => {
    render();
    openBookmarkMenu(bm, x, y);
  };
  body.appendChild(
    editRow(
      tr('ui.size'),
      sizeSelector(bookmarkSize(bm), (size) => {
        bm.size = size;
        bm.wide = size.startsWith('2x');
        refresh();
      })
    )
  );
  const title = document.createElement('input');
  title.type = 'text';
  title.value = bm.title || '';
  title.onchange = () => {
    bm.title = title.value;
    save();
    renderHome();
  };
  body.appendChild(editRow(tr('common.name'), title));
  const url = document.createElement('input');
  url.type = 'text';
  url.value = bm.url || '';
  url.onchange = () => {
    bm.url = url.value;
    save();
    renderHome();
  };
  body.appendChild(editRow('URL', url));
  const del = iconButton(
    'primary-wide widget-delete',
    'trash',
    tr('common.delete'),
    tr('ui.deleteThisBookmark')
  );
  del.onclick = () => {
    state.bookmarks = state.bookmarks.filter((b) => b.id !== bm.id);
    extEvent('bookmark.removed', state.mode, null, {
      id: bm.id, title: bm.title || '', url: bm.url
    });
    hidePanel('widget-menu-panel');
    render();
  };
  body.appendChild(del);
  positionWidgetMenu(x, y);
}

let toastTimer = null;
function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.hidden = false;
  toast.classList.remove('show');
  void toast.offsetWidth; // restart the animation
  toast.classList.add('show');
  syncVisibility();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
    syncVisibility();
  }, 2600);
}


/* ---------- on-device page translation ----------
   Firefox-style: Bergamot engine + Mozilla's Firefox Translations
   models, downloaded per language pair on first use, then fully
   offline. The button in the address field translates the page;
   pressing it again restores the original text. Auto-translate
   (settings, off by default) runs after a page settles, only in
   normal mode and never on excluded sites. Manual translation
   is allowed in secret/temp mode too: page text never leaves
   the device, only the model download touches the network. */
const translateState = new Map(); // tabId -> {status, url, notified}

function translateTargetLang() {
  return settings().translateTarget || I18n.getLanguage();
}

function updateTranslateButton() {
  const btn = $('#btn-translate');
  if (!btn || !state) return;
  const tab = activeTab();
  const st = tab ? translateState.get(tab.id) : null;
  const status = st ? st.status : 'idle';
  btn.classList.toggle('busy', status === 'busy');
  btn.classList.toggle('translated', status === 'translated');
  btn.setAttribute('aria-pressed', status === 'translated' ? 'true' : 'false');
  btn.title =
    status === 'translated'
      ? tr('translate.showOriginal')
      : status === 'busy'
        ? tr('translate.translating')
        : tr('translate.button');
}

function isTranslateExcluded(url) {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch (_e) {
    return false;
  }
  return (settings().translateExcludedSites || []).some((raw) => {
    const entry = String(raw || '').trim().toLowerCase().replace(/^\*\./, '');
    return entry && (host === entry || host.endsWith('.' + entry));
  });
}

/* PDFs open in Pararel-PDF-viewer for the original and the
   translation alike (settings can hand them back to
   Chromium's built-in plugin viewer, which stays enabled).
   The main process fetches the bytes through the tab's own
   session and caches the document per tab; translated blocks
   replace the original text in place, first page first, and
   pressing the button again clears them back to the original
   in the same view. The page view underneath never shrinks
   and keeps its URL/history. */
function isPdfUrl(url) {
  if (!url) return false;
  if (/^data:application\/pdf[;,]/i.test(url)) return true;
  try {
    return /\.pdf$/i.test(new URL(url).pathname);
  } catch (_e) {
    return false;
  }
}

/* The PDF viewer rewrites the fragment as you scroll (#page=3);
   that is the same document, not a navigation away. */
function sameDocumentUrl(a, b) {
  return String(a || '').split('#')[0] === String(b || '').split('#')[0];
}

let pdfView = null; // { tabId, url, translated } while the viewer is up
let pdfViewOpening = ''; // key of the open in flight, if any
const knownPdfUrls = new Map(); // tabId -> { url, fileName } (no .pdf suffix)

function pdfViewerIsPararel() {
  return !settings() || settings().pdfViewer !== 'builtin';
}

function isPdfTab(tab, url) {
  if (isPdfUrl(url)) return true;
  const known = tab ? knownPdfUrls.get(tab.id) : null;
  return !!(known && sameDocumentUrl(known.url, url));
}

function pdfFileName(url, tab) {
  const known = tab ? knownPdfUrls.get(tab.id) : null;
  if (known && known.fileName && sameDocumentUrl(known.url, url))
    return known.fileName;
  if (/^data:/i.test(url || '')) return 'PDF';
  try {
    const name = decodeURIComponent(
      new URL(url).pathname.split('/').filter(Boolean).pop() || ''
    );
    if (name) return /\.pdf$/i.test(name) ? name : name + '.pdf';
  } catch (_e) { /* data: and friends */ }
  return 'PDF';
}

function pdfViewerLabels() {
  return {
    translating: tr('translate.translating'),
    progress: tr('translate.progress'),
    translated: tr('translate.translated'),
    truncated: tr('translate.pdfTruncated'),
    failed: tr('translate.failed'),
    previousPage: tr('translate.pdfPreviousPage'),
    nextPage: tr('translate.pdfNextPage'),
    zoomIn: tr('ui.zoomIn'),
    zoomOut: tr('ui.zoomOut'),
    thumbnails: tr('translate.pdfThumbnails'),
    fitWidth: tr('translate.pdfFitWidth'),
    rotate: tr('translate.pdfRotate'),
    download: tr('translate.pdfDownload'),
    print: tr('translate.pdfPrint'),
    outline: tr('translate.pdfOutline'),
    noOutline: tr('translate.pdfNoOutline'),
    more: tr('translate.pdfMore'),
    properties: tr('translate.pdfProperties'),
    fitPage: tr('translate.pdfFitPage'),
    find: tr('translate.pdfFind'),
    findNoResults: tr('translate.pdfFindNoResults'),
    undo: tr('translate.pdfUndo'),
    redo: tr('translate.pdfRedo'),
    annotate: tr('translate.pdfAnnotate'),
    propFileName: tr('translate.pdfPropFileName'),
    propTitle: tr('translate.pdfPropTitle'),
    propAuthor: tr('translate.pdfPropAuthor'),
    propPages: tr('translate.pdfPropPages'),
    propPageSize: tr('translate.pdfPropPageSize'),
    close: tr('translate.pdfClose'),
    pageTitle: tr('translate.pdfTitle')
  };
}

function closePdfView() {
  pdfView = null;
  pdfViewOpening = '';
  if (api.pdfOverlayClose) api.pdfOverlayClose();
}

/* Keep Pararel-PDF-viewer in step with the screen: up (as the
   original, or replaying the translation) while the active
   tab is on a PDF, down otherwise. Called from
   syncVisibility on every render; the key check makes repeat
   calls free. */
function schedulePdfViewerSync(showWeb) {
  if (!state || !api.pdfViewerOpen) return;
  const tab = activeTab();
  const cur = tab && !isHome(tab) ? currentNode(tab) : null;
  const want =
    showWeb && cur && pdfViewerIsPararel() && isPdfTab(tab, cur.url)
      ? tab
      : null;
  if (!want) {
    if (pdfView) closePdfView();
    else if (api.pdfOverlayVisible) api.pdfOverlayVisible(false);
    return;
  }
  const tst = translateState.get(tab.id);
  const translated = !!(
    tst && tst.kind === 'pdf' && sameDocumentUrl(tst.url, cur.url)
  );
  const key = tab.id + '|' + cur.url.split('#')[0] + '|' + translated;
  if (
    pdfView &&
    pdfView.tabId === tab.id &&
    sameDocumentUrl(pdfView.url, cur.url) &&
    pdfView.translated === translated
  ) {
    if (api.pdfOverlayVisible) api.pdfOverlayVisible(true);
    return;
  }
  if (pdfViewOpening === key) return;
  pdfViewOpening = key;
  api
    .pdfViewerOpen({
      tabId: tab.id,
      fileName: pdfFileName(cur.url, tab),
      labels: pdfViewerLabels(),
      translated
    })
    .then((res) => {
      if (pdfViewOpening === key) pdfViewOpening = '';
      if (res && res.ok) {
        pdfView = { tabId: tab.id, url: cur.url, translated };
        if (api.pdfOverlayVisible) api.pdfOverlayVisible(true);
      } else if (pdfView && pdfView.tabId === tab.id) {
        closePdfView();
      }
    })
    .catch(() => {
      if (pdfViewOpening === key) pdfViewOpening = '';
    });
}

async function translatePdfFlow(tab, url) {
  if (!api.translatePdf) {
    showToast(tr('translate.noPage'));
    return;
  }
  const myState = {
    status: 'busy',
    url,
    kind: 'pdf',
    notified: false,
    shown: 0
  };
  translateState.set(tab.id, myState);
  updateTranslateButton();
  pdfView = { tabId: tab.id, url, translated: true };
  syncVisibility();
  let res = null;
  try {
    res = await api.translatePdf({
      tabId: tab.id,
      target: translateTargetLang(),
      fileName: pdfFileName(url, tab),
      labels: pdfViewerLabels()
    });
  } catch (_e) {
    res = null;
  }
  if (translateState.get(tab.id) !== myState) return;
  const now = currentNode(tab);
  if (!now || !sameDocumentUrl(now.url, url)) {
    translateState.delete(tab.id);
    updateTranslateButton();
    syncVisibility();
    return;
  }
  if (res && res.ok) {
    translateState.set(tab.id, {
      status: 'translated',
      url,
      kind: 'pdf'
    });
    showToast(tr('translate.translated'));
  } else {
    translateState.delete(tab.id);
    /* Failure (scanned PDF, same language, ...) leaves the
       original up in the same viewer; only the built-in
       setting takes the viewer down again. */
    if (pdfViewerIsPararel()) {
      pdfView = { tabId: tab.id, url, translated: false };
    } else {
      closePdfView();
    }
    const key =
      res && res.error === 'pdf-no-text'
        ? 'translate.pdfNoText'
        : res && res.error === 'same-language'
          ? 'translate.sameLanguage'
          : res && res.error === 'unsupported-pair'
            ? 'translate.unsupported'
            : res && res.error === 'not-pdf'
              ? 'translate.noPage'
              : 'translate.failed';
    showToast(tr(key));
  }
  updateTranslateButton();
}

async function translatePage(tab, opts) {
  const auto = !!(opts && opts.auto);
  if (!tab || isHome(tab) || !api.translatePage) return;
  const cur = currentNode(tab);
  if (!auto && cur && isPdfTab(tab, cur.url)) {
    await translatePdfFlow(tab, cur.url);
    return;
  }
  if (!cur || !/^(https?:|data:text\/html)/i.test(cur.url)) {
    if (!auto) showToast(tr('translate.noPage'));
    return;
  }
  const prev = translateState.get(tab.id);
  if (prev && prev.status === 'busy') return;
  const myState = { status: 'busy', url: cur.url, notified: false, shown: 0 };
  translateState.set(tab.id, myState);
  updateTranslateButton();
  if (!auto) showToast(tr('translate.translating'));
  let res = null;
  try {
    res = await api.translatePage({
      tabId: tab.id,
      target: translateTargetLang()
    });
  } catch (_e) {
    res = null;
  }
  /* Cancelled by pressing the button again: the restore path
     already reset the state, so don't report a failure. */
  if (translateState.get(tab.id) !== myState) return;
  /* The tab may have moved on while the model downloaded. */
  const now = currentNode(tab);
  if (!now || now.url !== cur.url) {
    translateState.delete(tab.id);
    updateTranslateButton();
    return;
  }
  if (res && res.ok) {
    translateState.set(tab.id, { status: 'translated', url: cur.url });
    if (!auto) showToast(tr('translate.translated'));
  } else {
    translateState.delete(tab.id);
    /* A PDF served without a .pdf suffix looks like a page with
       no text; the main process checks the fetched bytes, so
       try the PDF path once before giving up. */
    if (!auto && res && res.error === 'no-text' && /^https?:/i.test(cur.url)) {
      await translatePdfFlow(tab, cur.url);
      return;
    }
    if (!auto) {
      const key =
        res && res.error === 'same-language'
          ? 'translate.sameLanguage'
          : res && res.error === 'unsupported-pair'
            ? 'translate.unsupported'
            : res && res.error === 'no-text'
              ? 'translate.noText'
              : res && res.error === 'no-page'
                ? 'translate.noPage'
                : 'translate.failed';
      showToast(tr(key));
    }
  }
  updateTranslateButton();
}

async function toggleTranslatePage() {
  const tab = activeTab();
  if (!tab) return;
  const st = translateState.get(tab.id);
  /* Pressing again while translation is still running in the
     background cancels the rest and restores the original. */
  if (st && (st.status === 'translated' || st.status === 'busy')) {
    translateState.delete(tab.id);
    updateTranslateButton();
    if (api.translateRestore) await api.translateRestore(tab.id).catch(() => {});
    if (st.kind === 'pdf') {
      /* Same viewer, back to the original text. Only the
         built-in-viewer setting closes Pararel-PDF-viewer
         and reveals Chromium's plugin viewer underneath. */
      if (pdfViewerIsPararel()) {
        pdfView = { tabId: tab.id, url: st.url, translated: false };
      } else {
        closePdfView();
      }
    }
    showToast(tr('translate.restored'));
    return;
  }
  await translatePage(tab, { auto: false });
}

function maybeAutoTranslate(tabId) {
  if (!state || !settings().translateAuto) return;
  const tab = tabById(tabId);
  if (!tab || tab.mode !== 'normal' || isHome(tab)) return;
  const cur = currentNode(tab);
  if (!cur || !/^(https?:|data:text\/html)/i.test(cur.url)) return;
  if (isPdfTab(tab, cur.url)) return;
  if (isTranslateExcluded(cur.url)) return;
  const st = translateState.get(tabId);
  if (st && st.url === cur.url) return; // already done / in flight
  translatePage(tab, { auto: true });
}


/* ---------- extractive summary ----------
   On-device sentence extraction (no LLM, no API key): the
   blue 要約 pill right of the address field opens a right-side
   overlay panel of numbered sentence cards; clicking a card
   jumps to that exact sentence in the page (scroll + orange
   highlight) or in the PDF (page jump + highlight). Each card
   can carry its Bergamot translation underneath. The panel is
   a normal mirrored panel, so the page never shrinks, and
   nothing about the summary is saved to history or sync. */
let summaryState = null; // {tabId,url,kind,status,sentences,selected,...}

function summaryCountSetting() {
  const v = settings() ? settings().summaryCount : 4;
  return [3, 4, 5, 8].includes(v) ? v : 4;
}
function summaryShowTranslationSetting() {
  return !settings() || settings().summaryShowTranslation !== false;
}
function updateSummaryButton() {
  const btn = $('#btn-summary');
  if (!btn) return;
  const open = !$('#summary-panel').hidden;
  btn.setAttribute('aria-pressed', open ? 'true' : 'false');
  btn.classList.toggle(
    'busy',
    !!(summaryState && summaryState.status === 'busy')
  );
  btn.title = tr('summary.title');
}

function renderSummaryPanel() {
  const body = $('#summary-body');
  if (!body) return;
  body.innerHTML = '';
  body.appendChild(el('div', 'summary-hint', tr('summary.hint')));
  const controls = el('div', 'summary-controls');
  const showTr = summaryShowTranslationSetting();
  const trChip = el(
    'button',
    'summary-chip' + (showTr ? ' on' : ''),
    tr('summary.translationToggle') + (showTr ? ' ON' : ' OFF')
  );
  trChip.type = 'button';
  trChip.onclick = async () => {
    settings().summaryShowTranslation = !showTr;
    save();
    if (!showTr && summaryState && summaryState.status === 'done' &&
        !summaryState.translated) {
      await runSummary(summaryState.tabId);
    } else {
      renderSummaryPanel();
    }
  };
  controls.appendChild(trChip);
  const countChip = el(
    'button',
    'summary-chip',
    tr('summary.count', { count: summaryCountSetting() })
  );
  countChip.type = 'button';
  countChip.onclick = async () => {
    const counts = [3, 4, 5, 8];
    const next =
      counts[(counts.indexOf(summaryCountSetting()) + 1) % counts.length];
    settings().summaryCount = next;
    save();
    if (summaryState && summaryState.tabId) {
      await runSummary(summaryState.tabId);
    } else {
      renderSummaryPanel();
    }
  };
  controls.appendChild(countChip);
  body.appendChild(controls);

  const st = summaryState;
  if (!st || st.status === 'busy') {
    body.appendChild(el('div', 'summary-status', tr('summary.loading')));
  } else if (st.status === 'error') {
    const key =
      st.error === 'no-text' || st.error === 'pdf-no-text'
        ? 'summary.noText'
        : st.error === 'no-page' || st.error === 'not-pdf'
          ? 'summary.noPage'
          : 'summary.failed';
    body.appendChild(el('div', 'summary-status', tr(key)));
  } else {
    const cards = el('div', 'summary-cards');
    st.sentences.forEach((sentence, i) => {
      const card = el(
        'button',
        'summary-card' + (st.selected === i ? ' selected' : '')
      );
      card.type = 'button';
      card.appendChild(el('span', 'summary-num', String(i + 1)));
      const main = el('span', 'summary-card-main');
      main.appendChild(el('span', 'summary-text', sentence.text));
      if (showTr && sentence.translation) {
        main.appendChild(
          el('span', 'summary-translation', sentence.translation)
        );
      }
      const foot = el('span', 'summary-card-foot');
      foot.appendChild(
        el(
          'span',
          '',
          sentence.page != null
            ? tr('summary.pageJump', { page: sentence.page })
            : ''
        )
      );
      if (st.selected === i) {
        foot.appendChild(
          el('span', 'summary-showing', tr('summary.showingInPage'))
        );
      }
      main.appendChild(foot);
      card.appendChild(main);
      card.onclick = () => jumpSummarySentence(i);
      cards.appendChild(card);
    });
    body.appendChild(cards);
    if (showTr && st.translationError) {
      body.appendChild(
        el('div', 'summary-status', tr('summary.translationFailed'))
      );
    }
  }
  body.appendChild(el('div', 'summary-foot', tr('summary.noShrink')));
  updateSummaryButton();
}

async function runSummary(tabId) {
  const tab = tabById(tabId) || activeTab();
  if (!tab || isHome(tab) || !api.summary) {
    summaryState = {
      tabId: tab ? tab.id : null,
      status: 'error',
      error: 'no-page',
      sentences: [],
      selected: -1
    };
    renderSummaryPanel();
    return summaryState;
  }
  const cur = currentNode(tab);
  const myState = {
    tabId: tab.id,
    url: cur ? cur.url : '',
    status: 'busy',
    sentences: [],
    selected: -1
  };
  summaryState = myState;
  renderSummaryPanel();
  let res = null;
  try {
    res = await api.summary({
      tabId: tab.id,
      count: summaryCountSetting(),
      translate: summaryShowTranslationSetting(),
      target: translateTargetLang(),
      isPdf: !!(cur && isPdfTab(tab, cur.url)),
      fileName: cur ? pdfFileName(cur.url, tab) : undefined,
      labels: pdfViewerLabels()
    });
  } catch (_e) {
    res = null;
  }
  if (summaryState !== myState) return summaryState;
  if (res && res.ok) {
    summaryState = {
      ...myState,
      status: 'done',
      kind: res.kind,
      url: res.url || myState.url,
      title: res.title || '',
      source: res.source || '',
      target: res.target || '',
      sentences: res.sentences || [],
      translated: !!res.translated,
      translationError: !!res.translationError,
      totalSentences: res.totalSentences || 0,
      selected: -1
    };
  } else {
    summaryState = {
      ...myState,
      status: 'error',
      error: (res && res.error) || 'failed'
    };
  }
  renderSummaryPanel();
  return summaryState;
}

async function jumpSummarySentence(index) {
  const st = summaryState;
  if (!st || st.status !== 'done' || !st.sentences[index]) return false;
  const sentence = st.sentences[index];
  st.selected = index;
  renderSummaryPanel();
  let res = null;
  try {
    res = await api.summaryJump({ tabId: st.tabId, sentence });
  } catch (_e) {
    res = null;
  }
  if (!res || !res.ok) {
    showToast(tr('summary.jumpFailed'));
    return false;
  }
  /* The PDF viewer re-raises itself on jump; keep the summary
     panel mirrored above it. */
  syncVisibility();
  return true;
}

async function openSummaryPanel(tab) {
  const target = tab || activeTab();
  showPanel('summary-panel');
  updateSummaryButton();
  await runSummary(target ? target.id : null);
  return summaryState;
}

/* Drop the in-page / PDF highlight when the summary panel goes
   away by any route (close button, Esc, switching panels). */
function clearSummaryHighlight() {
  if (summaryState && api.summaryClear) {
    api.summaryClear(summaryState.tabId).catch(() => {});
    summaryState.selected = -1;
  }
}

function closeSummaryPanel() {
  const tabId = summaryState ? summaryState.tabId : null;
  hidePanel('summary-panel');
  if (tabId && api.summaryClear) {
    api.summaryClear(tabId).catch(() => {});
  }
  if (summaryState) summaryState.selected = -1;
  updateSummaryButton();
}

async function toggleSummaryPanel() {
  if (!$('#summary-panel').hidden) {
    closeSummaryPanel();
    return;
  }
  await openSummaryPanel(activeTab());
}

/* The library is not shown on the home screen; it is browsed from
   the menu (書庫を開く) and searched from タブ・書庫を検索. */
function renderLibrary(box, onChange) {
  box.innerHTML = '';
  if (!state.library.length) {
    box.appendChild(el('div', 'lib-memo', tr('ui.empty')));
    return;
  }
  const groups = new Map();
  for (const item of state.library) {
    const key = item.sectionPath || tr('ui.uncategorized');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  for (const [pathName, items] of [...groups.entries()].sort()) {
    box.appendChild(el('div', 'lib-section', pathName));
    for (const item of items) {
      const row = el('div', 'lib-item');
      const link = el('a', '', item.title || item.url);
      link.href = '#';
      link.onclick = (e) => {
        e.preventDefault();
        hidePanel('dialog');
        const tab = activeTab();
        if (tab) navigateTab(tab, item.url);
      };
      row.appendChild(link);
      row.appendChild(el('span', 'lib-url', item.url));
      if (item.memo) row.appendChild(el('span', 'lib-memo', item.memo));
      const del = iconButton('', 'trash', '', tr('ui.removeFromArchive'));
      del.onclick = () => {
        state.library = state.library.filter((x) => x.id !== item.id);
        extEvent('library.removed', state.mode, null, extLibraryItem(item));
        if (onChange) onChange();
        render();
      };
      row.appendChild(del);
      box.appendChild(row);
    }
  }
}

function openLibraryDialog() {
  openDialog(tr('common.archive'), (body) => {
    const box = el('div', 'library-list');
    body.appendChild(box);
    renderLibrary(box, openLibraryDialog);
  });
}

function searchFields(kind, obj) {
  const fields = [];
  if ($('#field-content').checked) fields.push(obj.content);
  if ($('#field-link').checked) fields.push(obj.link);
  if ($('#field-memo').checked) fields.push(obj.memo);
  return fields;
}

function renderSearch() {
  const q = $('#search-input').value;
  const box = $('#search-results');
  box.innerHTML = '';
  if (!q.trim()) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const scope = $('#search-scope').value;
  const results = [];
  if (scope === 'both' || scope === 'tabs') {
    for (const tab of state.tabs) {
      for (const node of Object.values(tab.nodes)) {
        if (node.url === HOME) continue;
        const obj = { content: node.title, link: node.url, memo: '' };
        if (L.searchMatch(q, searchFields('tab', obj), searchMode)) {
          results.push({
            kindKey: 'common.tabs',
            tab,
            node,
            title: node.title || node.url,
            sub: node.url
          });
        }
      }
    }
  }
  if (scope === 'both' || scope === 'library') {
    for (const item of state.library) {
      const obj = {
        content: (item.title || '') + ' ' + (item.description || ''),
        link: item.url,
        memo: item.memo || ''
      };
      if (L.searchMatch(q, searchFields('library', obj), searchMode)) {
        results.push({
          kindKey: 'common.archive',
          item,
          title: item.title || item.url,
          sub: (item.sectionPath || '') + ' ' + item.url
        });
      }
    }
  }
  if (!results.length) {
    box.appendChild(el('div', 'result', tr('common.none')));
    return;
  }
  for (const r of results.slice(0, 50)) {
    const row = el('div', 'result');
    row.appendChild(el('span', 'r-kind', tr(r.kindKey)));
    row.appendChild(el('span', '', r.title));
    row.appendChild(el('div', 'r-sub', r.sub));
    row.onclick = () => {
      hidePanel('search-panel');
      if (r.kindKey === 'common.tabs') {
        activateTab(r.tab.id);
        jumpToNode(r.tab, r.node.id);
      } else {
        const tab = activeTab();
        if (tab) navigateTab(tab, r.item.url);
      }
    };
    box.appendChild(row);
  }
}

/* Tree panel: one 54px row per visible node — collapse toggle, a
   round node disc holding the favicon, title over host + opened
   time, retention badge, and pin/delete actions that appear on
   hover or keyboard focus. Connector lines are drawn in an SVG
   behind the rows: rounded elbows for every parent->child edge
   ending at the child's node disc, and the path from the root to
   the current node overdrawn as a thick rainbow line, so the main
   line and the current node read at a glance against branches. */
const WL_ROW_H = 54;
const WL_INDENT = 22;
function wlIconCenterX(depth) {
  /* row padding 8 + toggle 20 + gap 6 + half the 30px node disc */
  return 8 + depth * WL_INDENT + 20 + 6 + 15;
}

function renderWorldline() {
  const tab = activeTab();
  const box = $('#worldline-tree');
  box.innerHTML = '';
  if (!tab) return;
  const protectedSet = L.protectedIds(tab.nodes, tab.currentNodeId);
  const currentPath = new Set(L.pathTo(tab.nodes, tab.currentNodeId));
  if (!collapsedByTab.has(tab.id)) collapsedByTab.set(tab.id, new Set());
  const collapsed = collapsedByTab.get(tab.id);
  const rows = L.flattenTree(tab.nodes, tab.rootId, collapsed);
  const rowIndex = new Map(rows.map((r, i) => [r.id, i]));

  /* Section tree strip: ancestors -> current section -> child
     sections, plus this tab's parent tab. Sections show in the
     tree panel as well as in the section list. */
  const strip = el('div', 'wl-section-strip');
  const curSec = sectionOf(tab);
  const chain = [
    ...L.sectionAncestors(state.sections[tab.mode] || [], tab.sectionId),
    ...(curSec ? [curSec] : [])
  ];
  chain.forEach((sec, i) => {
    if (i) strip.appendChild(el('span', 'wl-section-sep', '›'));
    const btn = el(
      'button',
      'wl-section-chip' + (sec.id === tab.sectionId ? ' on' : ''),
      sectionDisplayName(sec)
    );
    btn.onclick = () => {
      hidePanel('worldline-panel');
      if (state.mode !== tab.mode) switchMode(tab.mode);
      selectSection(sec.id);
    };
    strip.appendChild(btn);
  });
  const childSecs = (state.sections[tab.mode] || []).filter(
    (sec) => sec.parentId === tab.sectionId
  );
  for (const sec of childSecs) {
    const btn = el(
      'button',
      'wl-section-chip child',
      '↳ ' + sectionDisplayName(sec)
    );
    btn.title = tr('inheritance.childSection');
    btn.onclick = () => {
      hidePanel('worldline-panel');
      if (state.mode !== tab.mode) switchMode(tab.mode);
      selectSection(sec.id);
    };
    strip.appendChild(btn);
  }
  if (tab.parentTabId && tabById(tab.parentTabId)) {
    const parentTab = tabById(tab.parentTabId);
    const btn = el(
      'button',
      'wl-section-chip parent-tab',
      '↰ ' + nodeDisplayTitle(currentNode(parentTab))
    );
    btn.title = tr('inheritance.parentTab');
    btn.onclick = () => {
      hidePanel('worldline-panel');
      activateTab(parentTab.id);
    };
    strip.appendChild(btn);
  }
  box.appendChild(strip);
  box.appendChild(el('div', 'wl-select-hint', tr('inheritance.dragHint')));
  const inner = el('div', 'wl-inner');
  inner.style.height = rows.length * WL_ROW_H + 'px';

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'wl-lines');
  svg.setAttribute('aria-hidden', 'true');
  /* Rainbow gradient for the current path. */
  const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
  const grad = document.createElementNS(
    'http://www.w3.org/2000/svg',
    'linearGradient'
  );
  grad.setAttribute('id', 'wl-rainbow');
  grad.setAttribute('x1', '0');
  grad.setAttribute('y1', '0');
  grad.setAttribute('x2', '0');
  grad.setAttribute('y2', '1');
  for (const [offset, color] of [
    ['0%', '#ff5f57'],
    ['22%', '#ffb340'],
    ['42%', '#3ddc84'],
    ['68%', '#38bdf8'],
    ['100%', '#c084fc']
  ]) {
    const stop = document.createElementNS(
      'http://www.w3.org/2000/svg',
      'stop'
    );
    stop.setAttribute('offset', offset);
    stop.setAttribute('stop-color', color);
    grad.appendChild(stop);
  }
  defs.appendChild(grad);
  svg.appendChild(defs);
  const edge = (r, cls) => {
    const pi = rowIndex.get(r.parentId);
    if (pi == null) return;
    const px = wlIconCenterX(rows[pi].depth);
    const py = pi * WL_ROW_H + WL_ROW_H / 2;
    const cx = wlIconCenterX(r.depth);
    const cy = rowIndex.get(r.id) * WL_ROW_H + WL_ROW_H / 2;
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    /* Rounded elbow into the child's node disc. */
    const elbowR = Math.min(12, Math.max(0, cy - py - 2), Math.max(0, cx - px));
    line.setAttribute(
      'd',
      'M' + px + ' ' + py +
        ' V' + (cy - elbowR) +
        ' Q' + px + ' ' + cy + ' ' + (px + elbowR) + ' ' + cy +
        ' H' + cx
    );
    line.setAttribute('class', cls);
    svg.appendChild(line);
  };
  for (const r of rows) if (r.parentId) edge(r, 'wl-edge');
  for (const r of rows) {
    if (r.parentId && currentPath.has(r.id) && currentPath.has(r.parentId)) {
      edge(r, 'wl-edge wl-edge-current');
    }
  }
  inner.appendChild(svg);

  for (const r of rows) {
    const node = tab.nodes[r.id];
    const isCurrent = r.id === tab.currentNodeId;
    const onPath = currentPath.has(r.id);
    const row = el(
      'div',
      'wl-node' +
        (isCurrent ? ' current' : '') +
        (onPath ? ' on-path' : '') +
        (r.hasChildren ? ' has-children' : ' leaf')
    );
    row.style.paddingLeft = 8 + r.depth * WL_INDENT + 'px';
    row.dataset.tabId = tab.id;
    row.dataset.nodeId = r.id;
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    if (isCurrent) row.setAttribute('aria-current', 'true');

    if (r.hasChildren) {
      const toggle = el('button', 'wl-toggle', r.collapsed ? '▸' : '▾');
      toggle.title = r.collapsed ? tr('ui.expandBranch') : tr('ui.collapseBranch');
      toggle.setAttribute('aria-expanded', String(!r.collapsed));
      toggle.setAttribute('aria-label', toggle.title);
      toggle.onclick = (e) => {
        e.stopPropagation();
        if (collapsed.has(r.id)) collapsed.delete(r.id);
        else collapsed.add(r.id);
        renderWorldline();
      };
      row.appendChild(toggle);
    } else {
      row.appendChild(el('span', 'wl-toggle-spacer'));
    }

    /* The node itself: a round disc on the connector, favicon
       inside. Current node gets the rainbow ring (CSS). */
    const dot = el('span', 'wl-dot');
    dot.appendChild(siteIcon(tab, node.url, 'site-icon wl-icon'));
    dot.draggable = true;
    dot.dataset.tpDragNode = r.id;
    dot.title = tr('teleporter.dragHint');
    dot.addEventListener('dragstart', (e) => {
      teleporterDragStartNode(tab, node);
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'link';
        e.dataTransfer.setData('text/plain', 'teleporter:' + r.id);
      }
    });
    row.appendChild(dot);

    const main = el('span', 'wl-main');
    const label =
      node.title ||
      (node.url === HOME ? tr('common.home') : L.shortUrlLabel(node.url, 30));
    const titleEl = el('span', 'wl-title', label);
    titleEl.title = (node.title ? node.title + '\n' : '') + node.url;
    main.appendChild(titleEl);
    const sub = el('span', 'wl-sub');
    if (node.url !== HOME) {
      sub.appendChild(el('span', 'wl-url', L.shortUrlLabel(node.url, 30)));
    }
    const opened = L.formatOpenedTime(
      node.lastOpenedAt || node.createdAt,
      Date.now()
    );
    if (opened) sub.appendChild(el('span', 'wl-time', opened));
    if (r.hasChildren && !r.collapsed) {
      const kids = (node.children || []).filter((c) => tab.nodes[c]).length;
      if (kids) sub.appendChild(el('span', 'wl-child-count', '↳ ' + kids));
    }
    if (r.collapsed && r.hiddenCount) {
      const holdsCurrent = onPath && !isCurrent;
      sub.appendChild(
        el(
          'span',
          'wl-hidden-count',
          '+' + r.hiddenCount + (holdsCurrent ? tr('ui.currentLocation') : '')
        )
      );
    }
    /* Remaining-days badge only on temporary leaves: nodes with
       children, the last opened node, the main line, the current
       path and pinned nodes are not temporary and show no badge.
       Permanent nodes show a 永久 badge instead. Clicking either
       badge opens the retention editor. It sits in the sub line
       so it never squeezes the title. */
    if (node.permanent || !protectedSet.has(r.id)) {
      const badge = el(
        'button',
        'wl-exp',
        node.permanent ? tr('ui.forever') : L.formatRemaining(L.nodeExpiry(node))
      );
      badge.title = tr('ui.changeRetentionPeriod');
      badge.onclick = (e) => {
        e.stopPropagation();
        openRetentionDialog(tab, node);
      };
      sub.appendChild(badge);
    }
    /* Teleporter badges: colour dot + name; click jumps,
       drag off the row unlinks, right-click manages. */
    for (const portal of portalsFor(tab, r.id)) {
      const badge = el(
        'button',
        'tp-badge' + (portal.dormant ? ' dormant' : ''),
        '◎ ' + (portal.link.name || tr('teleporter.unnamed'))
      );
      badge.type = 'button';
      badge.draggable = true;
      badge.dataset.tpBadge = portal.link.id;
      badge.style.borderColor = portal.link.color;
      badge.style.color = portal.link.color;
      badge.title = portal.dormant
        ? tr('teleporter.dormant')
        : tr('teleporter.jump') +
          ': ' +
          teleporterNodeLabel(portal.resolved || portal.other);
      badge.onclick = (e) => {
        e.stopPropagation();
        if (portal.dormant) showToast(tr('teleporter.dormant'));
        else jumpThroughTeleporter(portal);
      };
      badge.addEventListener('dragstart', (e) => {
        e.stopPropagation();
        teleporterDragStartBadge(portal.link.id);
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', 'teleporter-badge:' + portal.link.id);
        }
      });
      badge.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openContextMenu(
          [
            {
              label: tr('teleporter.edit'),
              icon: 'pencil',
              fn: () => openTeleporterEditDialog(portal.link)
            },
            {
              label: tr('teleporter.delete'),
              icon: 'trash',
              fn: () => deleteTeleporter(portal.link.id)
            }
          ],
          { x: e.clientX, y: e.clientY }
        );
      });
      sub.appendChild(badge);
    }
    if (node.teleporterJump) {
      sub.appendChild(el('span', 'tp-record', '◎'));
    }
    main.appendChild(sub);
    row.appendChild(main);

    /* Pin / delete stay out of the way until the row is hovered or
       reached by keyboard (focus-within reveals them). A pinned
       node's pin stays visible in gold so the state still reads. */
    /* Delete first, pin last: the pin sits at the row's right edge
       whether or not the actions are revealed, so a pinned node's
       gold pin does not jump when hovered. */
    const actions = el('span', 'wl-actions');
    if (r.id !== tab.rootId) {
      const del = iconButton('wl-icon-btn', 'trash', '', tr('ui.deleteHistory'));
      del.setAttribute('aria-label', tr('ui.deleteHistory'));
      del.onclick = (e) => {
        e.stopPropagation();
        confirmDeleteNode(tab, node);
      };
      actions.appendChild(del);
    }
    const pin = iconButton(
      'wl-icon-btn' + (node.pinned ? ' on' : ''),
      'pin',
      '',
      node.pinned ? tr('ui.pinnedClickToUnpin') : tr('ui.pin')
    );
    pin.setAttribute('aria-label', pin.title);
    pin.onclick = (e) => {
      e.stopPropagation();
      node.pinned = !node.pinned;
      render();
    };
    actions.appendChild(pin);
    row.appendChild(actions);

    row.onclick = () => {
      hidePanel('worldline-panel');
      jumpToNode(tab, r.id);
    };
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openTeleporterNodeMenu(tab, node, { x: e.clientX, y: e.clientY });
    });
    row.addEventListener('dragover', (e) => {
      if (teleporterDrag && teleporterDrag.kind === 'node') {
        e.preventDefault();
        row.classList.add('tp-drop');
      }
    });
    row.addEventListener('dragleave', () => row.classList.remove('tp-drop'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('tp-drop');
      teleporterDropOnNode(tab, node);
    });
    row.onkeydown = (e) => {
      if (e.target !== row) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        hidePanel('worldline-panel');
        jumpToNode(tab, r.id);
      } else if (e.key === 'ArrowRight' && r.collapsed) {
        collapsed.delete(r.id);
        renderWorldline();
      } else if (e.key === 'ArrowLeft' && r.hasChildren && !r.collapsed) {
        collapsed.add(r.id);
        renderWorldline();
      }
    };
    inner.appendChild(row);
  }
  box.appendChild(inner);
  /* Drag a rectangle over rows to enclose a range and detach
     it. In the mirrored overlay, panel-overlay.html does the
     same and forwards a tree-select event. */
  inner.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const rowEl = e.target.closest ? e.target.closest('.wl-node') : null;
    if (!rowEl || e.target.closest('button, .wl-dot, .tp-badge')) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const rectEl = el('div', 'wl-select-rect');
    let active = false;
    const move = (ev) => {
      if (!active && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) {
        return;
      }
      if (!active) {
        active = true;
        inner.appendChild(rectEl);
      }
      const boxRect = inner.getBoundingClientRect();
      const x1 = Math.min(startX, ev.clientX) - boxRect.left;
      const y1 = Math.min(startY, ev.clientY) - boxRect.top;
      const x2 = Math.max(startX, ev.clientX) - boxRect.left;
      const y2 = Math.max(startY, ev.clientY) - boxRect.top;
      rectEl.style.left = x1 + 'px';
      rectEl.style.top = y1 + 'px';
      rectEl.style.width = x2 - x1 + 'px';
      rectEl.style.height = y2 - y1 + 'px';
      inner.querySelectorAll('.wl-node').forEach((r, i) => {
        const top = i * WL_ROW_H;
        r.classList.toggle(
          'wl-selected',
          top + WL_ROW_H > y1 && top < y2
        );
      });
    };
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      if (!active) return;
      const ids = [...inner.querySelectorAll('.wl-node.wl-selected')].map(
        (r) => r.dataset.nodeId
      );
      rectEl.remove();
      inner
        .querySelectorAll('.wl-selected')
        .forEach((r) => r.classList.remove('wl-selected'));
      if (ids.length) openDetachDialog(tab, ids);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  });
  box.ondragover = (e) => {
    if (teleporterDrag) e.preventDefault();
  };
  box.ondrop = (e) => {
    if (e.target === box || e.target === inner) {
      e.preventDefault();
      teleporterDropOutside();
    }
  };
}

/* Delete one tree history entry.  This history only: children are
   re-parented to the deleted node's parent.  Whole branch: the
   subtree goes too.  If the current node is deleted, the parent
   becomes current. */
function confirmDeleteNode(tab, node) {
  const hasKids = (node.children || []).some((c) => tab.nodes[c]);
  const label = L.truncateText(node.title || L.shortUrlLabel(node.url, 26), 28);
  openDialog(tr('common.delete'), (body) => {
    body.appendChild(el('div', '', label));
    const row = el('div', 'dialog-actions');
    const cancel = el('button', '', tr('common.cancel'));
    cancel.onclick = () => showPanel('worldline-panel');
    row.appendChild(cancel);
    const finish = (removedCurrent) => {
      hidePanel('dialog');
      if (removedCurrent) {
        const parent = tab.nodes[node.parentId] || tab.nodes[tab.rootId];
        if (parent) jumpToNode(tab, parent.id);
        else render();
      } else {
        render();
      }
      showPanel('worldline-panel');
      showToast(tr('ui.deleted'));
    };
    const one = iconButton('', 'trash', tr('ui.thisHistoryEntryOnly'), tr('ui.childrenWillBeReattachedToTheParent'));
    one.onclick = () => {
      const wasCurrent = tab.currentNodeId === node.id;
      if (L.deleteNodeOnly(tab.nodes, node.id)) finish(wasCurrent);
    };
    row.appendChild(one);
    if (hasKids) {
      const branch = iconButton(
        'primary',
        'tree',
        tr('ui.entireBranch'),
        tr('ui.deleteAllDescendantsToo')
      );
      branch.onclick = () => {
        const gone = L.subtreeIds(tab.nodes, node.id).includes(
          tab.currentNodeId
        );
        if (L.deleteSubtree(tab.nodes, node.id)) finish(gone);
      };
      row.appendChild(branch);
    }
    body.appendChild(row);
  });
}

/* ---------- panels, menu, dialogs ---------- */

function showPanel(id) {
  if (id !== 'summary-panel' && !$('#summary-panel').hidden) {
    clearSummaryHighlight();
  }
  closeBranchMenu();
  closeMenuOverlay();
  if (id !== 'dialog') cancelPendingExtInstall();
  for (const p of PANEL_IDS) {
    const elm = document.getElementById(p);
    clearTimeout(elm._closeTimer);
    elm.classList.remove('panel-closing');
    elm.hidden = p !== id;
  }
  if (id === 'worldline-panel') renderWorldline();
  if (id === 'section-panel') renderSectionPanel();
  syncVisibility();
}

/* Sections are chosen/created from the セクション button popup next
   to the mode switch; the button itself shows the current section. */
function selectSection(secId) {
  state.activeSection[state.mode] = secId;
  hidePanel('section-panel');
  const cur = activeTab();
  if (cur && cur.mode === state.mode && cur.sectionId === secId) {
    render();
    return;
  }
  const first = state.tabs.find(
    (t) => t.mode === state.mode && t.sectionId === secId
  );
  if (first) activateTab(first.id);
  else newTab(state.mode, secId);
}

function renderSectionPanel(preserveInput) {
  const box = $('#section-list');
  box.innerHTML = '';
  /* Sections form a tree: children are indented under their
     parent, each row carries its sync toggle and a button to
     create an inheriting child section. */
  for (const { section: sec, depth, childCount } of L.sectionTreeRows(
    state.sections[state.mode] || []
  )) {
    const count = state.tabs.filter(
      (t) => t.mode === state.mode && t.sectionId === sec.id
    ).length;
    const current = sec.id === state.activeSection[state.mode];
    const row = el('div', 'section-row');
    row.style.marginLeft = depth * 18 + 'px';
    row.dataset.sectionId = sec.id;
    row.dataset.depth = String(depth);
    const b = el('button', 'section-item' + (current ? ' on' : ''));
    b.appendChild(
      el(
        'span',
        '',
        (current ? '✓ ' : depth ? '↳ ' : '') + sectionDisplayName(sec)
      )
    );
    if (childCount) b.title = tr('inheritance.childSection') + ' ' + childCount;
    b.appendChild(el('span', 'section-count', tr('section.tabCount', { count })));
    b.onclick = () => selectSection(sec.id);
    row.appendChild(b);
    if (state.mode !== 'secret') {
      const syncLabel = el('label', 'section-sync');
      syncLabel.title = tr('inheritance.syncSection');
      const syncCheck = document.createElement('input');
      syncCheck.type = 'checkbox';
      syncCheck.checked = L.sectionSyncEnabled(sec);
      syncCheck.setAttribute('aria-label', tr('inheritance.syncSection'));
      syncCheck.onchange = () =>
        setSectionSyncEnabled(state.mode, sec, syncCheck.checked);
      syncLabel.appendChild(syncCheck);
      syncLabel.appendChild(el('span', '', tr('inheritance.syncShort')));
      row.appendChild(syncLabel);
    }
    const childBtn = el('button', 'section-child', '＋');
    childBtn.title = tr('inheritance.createChildSection');
    childBtn.setAttribute('aria-label', childBtn.title);
    childBtn.onclick = () => createSection(sec);
    row.appendChild(childBtn);
    if (sec.id !== 'main') {
      const del = el('button', 'section-delete', '×');
      del.title = tr('section.deleteTitle', { name: sectionDisplayName(sec) });
      del.onclick = () => deleteSectionNow(sec);
      row.appendChild(del);
    }
    box.appendChild(row);
  }
  if (!preserveInput) $('#section-new-name').value = '';
  panelContext['section-panel'] = sectionPanelSignature();
}

/* Section deletion is immediate: no confirmation dialog. The tabs
   inside the section are deleted with it (temporary partitions are
   cleared, views closed; nothing moves to main and nothing is put
   on the closed-tab restore stack). Only the toast reports the
   deletion. If the deleted section was active, main becomes active
   and a home tab is added there when it has none. The section
   popup stays open with the updated list. */
async function deleteSectionNow(sec) {
  const mode = state.mode;
  const wasActive = state.activeSection[mode] === sec.id;
  const removed = L.deleteSection(
    state.sections,
    state.tabs,
    state.activeSection,
    mode,
    sec.id
  );
  if (!removed) return;
  for (const removedTab of removed) {
    extEvent('tab.closed', removedTab.mode, removedTab.id, {
      tabId: removedTab.id, mode: removedTab.mode,
      sectionId: removedTab.sectionId
    });
  }
  extEvent('section.removed', mode, null, {
    sectionId: sec.id, name: sec.name, mode
  });
  for (let i = closedTabs.length - 1; i >= 0; i--) {
    if (closedTabs[i].mode === mode && closedTabs[i].sectionId === sec.id) {
      closedTabs.splice(i, 1);
    }
  }
  if (
    state.activeTabByMode &&
    removed.some((t) => t.id === state.activeTabByMode[mode])
  ) {
    state.activeTabByMode[mode] = null;
  }
  save();
  showToast(tr('section.deleted', { name: sectionDisplayName(sec) }));
  for (const tab of removed) {
    if (tab.mode === 'temp') await api.clearTemp(tab.id);
    else await api.viewClose(tab.id);
  }
  /* The section's storage (cookies / login state) goes with it,
     unless another section still shares that cookie group — then
     the storage stays for them. Temp sections have none beyond
     the per-tab partitions cleared above. */
  const groupId = L.cookieGroupOf(sec);
  const stillShared = (state.sections[mode] || []).some(
    (s) => L.cookieGroupOf(s) === groupId
  );
  if (!stillShared) await api.clearSection(mode, sec.id, groupId);
  if (mode === 'secret' && !state.tabs.some((t) => t.mode === 'secret')) {
    await api.clearSecret();
  }
  if (wasActive && mode === state.mode) {
    const first = state.tabs.find(
      (t) => t.mode === mode && t.sectionId === 'main'
    );
    if (first) activateTab(first.id);
    else newTab(mode, 'main');
    if (!$('#section-panel').hidden) renderSectionPanel(true);
  } else {
    render();
  }
}
function createSection(parentSec) {
  const input = $('#section-new-name');
  /* A name is optional: blank gets an automatic セクションN.
     With a parent, the new section is a child section inheriting
     a snapshot (settings, all parent tabs, cookies). */
  const name =
    input.value.trim() || L.autoSectionName(state.sections[state.mode]);
  if (parentSec) {
    createInheritedChildSection(parentSec, name, { mode: state.mode }).then(
      ({ section }) => selectSection(section.id)
    );
    return;
  }
  const sec = {
    id: L.uid('sec'),
    name,
    parentId: null,
    syncEnabled: true,
    syncUpdatedAt: Date.now(),
    updatedAt: Date.now()
  };
  state.sections[state.mode].push(sec);
  extEvent('section.created', state.mode, null, {
    sectionId: sec.id, name: sec.name, mode: state.mode
  });
  selectSection(sec.id);
}
function hidePanel(id) {
  if (id === 'dialog') cancelPendingExtInstall();
  if (id === 'summary-panel') clearSummaryHighlight();
  const panel = document.getElementById(id);
  if (panel.hidden) {
    syncVisibility();
    return;
  }
  /* Smooth close: fade/slide out (transform+opacity only, cheap on
     Windows software rendering), then actually hide. The page view
     is restored immediately so it does not lag behind. */
  panel.classList.add('panel-closing');
  syncVisibility();
  clearTimeout(panel._closeTimer);
  panel._closeTimer = setTimeout(() => {
    panel.hidden = true;
    panel.classList.remove('panel-closing');
    syncVisibility();
  }, 170);
}
function togglePanel(id) {
  const p = document.getElementById(id);
  if (p.hidden) showPanel(id);
  else hidePanel(id);
}

function renderMenu() {
  const tab = activeTab();
  panelContext['menu-panel'] = menuPanelSignature();
  const body = $('#menu-body');
  body.innerHTML = '';
  if (!tab) return;
  if (tab.mode === 'temp') {
    const row = el('div', 'menu-row');
    const keepLabel = el('label', 'menu-keep-label');
    setIconLabel(
      keepLabel,
      'clock',
      tr('common.keepRemaining', { remaining: tab.expiresAt ? L.formatRemaining(tab.expiresAt) : '' })
    );
    row.appendChild(keepLabel);
    const wrap = el('div', 'retention');
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '30';
    slider.step = '1';
    const number = document.createElement('input');
    number.type = 'number';
    number.min = '0';
    number.max = '365';
    const currentDays = tab.expiresAt
      ? Math.max(0, Math.round((tab.expiresAt - Date.now()) / L.DAY_MS))
      : 3;
    slider.value = String(Math.min(30, currentDays));
    number.value = String(currentDays);
    const apply = (days) => {
      tab.expiresAt = L.expiryForDays(days);
      slider.value = String(Math.min(30, days));
      number.value = String(days);
      renderTabs();
      save();
      setIconLabel(
        row.querySelector('label'),
        'clock',
        tr('common.keepRemaining', { remaining: L.formatRemaining(tab.expiresAt) })
      );
    };
    slider.oninput = () => apply(Number(slider.value));
    number.onchange = () => apply(Math.max(0, Number(number.value) || 0));
    wrap.appendChild(el('span', '', tr('ui.today')));
    wrap.appendChild(slider);
    wrap.appendChild(el('span', '', tr('ui.30Days')));
    wrap.appendChild(number);
    wrap.appendChild(el('span', '', tr('date.day')));
    row.appendChild(wrap);
    body.appendChild(row);
  }
  const actions = el('div', 'menu-actions');
  const addAction = (iconName, label, title, fn) => {
    const b = iconButton('menu-action', iconName, label, title);
    b.onclick = fn;
    actions.appendChild(b);
  };
  if (tab.mode === 'temp') {
    addAction('swap', tr('ui.moveToNormal'), tr('ui.moveOnlyThisTabToNormalTabs'), async () => {
      const node = currentNode(tab);
      const url = node ? node.url : HOME;
      await api.clearTemp(tab.id);
      /* The one explicit mode move: this tab only, temp -> normal. */
      if (state.activeTabByMode && state.activeTabByMode.temp === tab.id) {
        state.activeTabByMode.temp = null;
      }
      tab.mode = 'normal';
      tab.sectionId = state.activeSection.normal;
      tab.expiresAt = null;
      state.mode = 'normal';
      rememberActive(tab);
      hidePanel('menu-panel');
      if (url !== HOME) {
        suppressNav.set(tab.id, url);
        await api.viewLoad(viewTab(tab), url);
      }
      render();
    });
  }
  addAction('grid', tr('ui.widget'), tr('ui.addWidget'), () => {
    openWidgetGallery();
  });
  if (tab.mode === 'normal') {
    /* One entry only: autofill for the current site lives at the
       top of the password dialog. Two menu items both started with
       the same vault unlock/setup dialog and looked identical. */
    addAction('lock', tr('common.passwords'), tr('ui.autofillSavedPasswords'), () => {
      hidePanel('menu-panel');
      openPasswordManager(null, tab);
    });
  }
  addAction('search', tr('common.search'), tr('ui.searchTabsArchive'), () => {
    showPanel('search-panel');
    renderSearch();
    setTimeout(() => $('#search-input').focus(), 0);
  });
  addAction('clock', tr('common.history'), tr('ui.historyOfPagesYouVeOpened'), () => {
    hidePanel('menu-panel');
    openPageHistoryDialog(tab);
  });
  addAction('star', tr('common.bookmarks'), tr('ui.addToBookmarks'), async () => {
    hidePanel('menu-panel');
    /* Feedback either way: on the home page or when already
       bookmarked this used to do nothing silently. */
    if (await addBookmark()) showToast(tr('ui.addedToBookmarks'));
    else showToast(tr('ui.canBeUsedOnPages'));
  });
  addAction('book', tr('ui.moveToArchive'), tr('ui.saveToArchive'), () => {
    hidePanel('menu-panel');
    const node = currentNode(tab);
    if (!node || node.url === HOME) {
      showToast(tr('ui.canBeUsedOnPages'));
      return;
    }
    saveToLibrary();
  });
  addAction('books', tr('common.archive'), tr('ui.openArchive'), () => {
    hidePanel('menu-panel');
    openLibraryDialog();
  });
  addAction('swap', tr('teleporter.list'), tr('teleporter.list'), () => {
    hidePanel('menu-panel');
    openTeleporterListDialog();
  });
  addAction('cookie', 'Cookie', tr('ui.cookieSharingBetweenSections'), () => {
    hidePanel('menu-panel');
    openCookieGroupsDialog();
  });
  addAction('puzzle', tr('common.extensions'), tr('ui.addManageChromeExtensions'), () => {
    hidePanel('menu-panel');
    openExtensionsDialog();
  });
  addAction('download', tr('common.downloads'), tr('ui.downloadProgressHistory'), () => {
    hidePanel('menu-panel');
    openDownloadsDialog(tab.mode);
  });
  addAction('trash', tr('ui.clearHistory'), tr('ui.deleteHistoryCacheCookies'), () => {
    hidePanel('menu-panel');
    openClearHistoryDialog();
  });
  addAction('tab', tr('ui.shortcuts'), tr('ui.keyboardShortcuts'), () => {
    hidePanel('menu-panel');
    openShortcutsDialog();
  });
  addAction('gear', tr('common.settings'), tr('ui.openSettings'), () => {
    hidePanel('menu-panel');
    openSettings();
  });
  addAction('help', tr('ui.help'), tr('ui.keyFeatures'), () => {
    hidePanel('menu-panel');
    openHelpDialog();
  });
  addAction('mail', tr('ui.contact'), tr('ui.versionInfoContact'), () => {
    hidePanel('menu-panel');
    openContactDialog();
  });
  body.appendChild(actions);
}

/* Pararel UI main menu: painted in a child overlay view above
   the page (menu-overlay.html), so opening it never shrinks the
   page view. The DOM menu panel above stays the source of truth
   for items/handlers — the overlay payload is read from it and
   a click in the overlay clicks the matching DOM button.
   Both UIs use this overlay; the page never shrinks. */
let menuOverlayOpen = false;
let menuOverlayClosedAt = 0;
let menuOverlayActions = [];

function openMenuOverlay() {
  renderMenu();
  const tab = activeTab();
  if (!tab) return;
  const btn = $('#btn-menu').getBoundingClientRect();
  const items = [...document.querySelectorAll('#menu-body .menu-action')].map(
    (b) => ({
      label: b.textContent.trim(),
      title: b.title || '',
      iconSvg: b.querySelector('.ui-icon')
        ? b.querySelector('.ui-icon').outerHTML
        : ''
    })
  );
  let retention = null;
  const keepLabel = document.querySelector('#menu-body .menu-keep-label');
  if (keepLabel && tab.mode === 'temp') {
    const days = tab.expiresAt
      ? Math.max(0, Math.round((tab.expiresAt - Date.now()) / L.DAY_MS))
      : 3;
    retention = {
      label: keepLabel.textContent.trim(),
      iconSvg: keepLabel.querySelector('.ui-icon')
        ? keepLabel.querySelector('.ui-icon').outerHTML
        : '',
      days,
      todayLabel: tr('ui.today'),
      maxLabel: tr('ui.30Days'),
      dayLabel: tr('date.day')
    };
  }
  const width = 364; // 340 card + 24 transparent slack
  const height = Math.min(
    window.innerHeight - btn.bottom - 8,
    24 + 16 + items.length * 36 + (retention ? 96 : 0)
  );
  menuOverlayOpen = true;
  menuOverlayActions = items.map((_item, index) => () => {
    const b = document.querySelectorAll('#menu-body .menu-action')[index];
    if (b) b.click();
  });
  api.menuOverlayShow({
    items,
    retention,
    ui: settings().uiStyle === 'rainbow' ? 'rainbow' : 'pararel',
    theme: settings().theme === 'dark' ? 'dark' : 'light',
    lang: I18n.getLanguage(),
    anchor: { x: Math.round(btn.right), y: Math.round(btn.bottom) },
    width,
    height: Math.max(120, Math.round(height)) + 8
  });
}

/* Context menu in the same overlay view (both UIs; the card
   follows the UI style). Items: {label, icon, disabled, fn} or
   {separator:true}. Anchor is a point in content coordinates.
   The page view never shrinks. */
function openContextMenu(items, anchor) {
  menuOverlayOpen = true;
  menuOverlayActions = items.map((item) => item.fn || null);
  const width = 344; // 320 card + 24 slack
  const contentH =
    16 +
    items.reduce((sum, item) => sum + (item.separator ? 13 : 36), 0);
  const height = Math.min(window.innerHeight - 16, contentH + 24);
  api.menuOverlayShow({
    items: items.map((item) =>
      item.separator
        ? { separator: true }
        : {
            label: item.label,
            title: item.title || '',
            disabled: !!item.disabled,
            iconSvg: item.icon ? icon(item.icon).outerHTML : ''
          }
    ),
    retention: null,
    ui: settings().uiStyle === 'rainbow' ? 'rainbow' : 'pararel',
    theme: settings().theme === 'dark' ? 'dark' : 'light',
    lang: I18n.getLanguage(),
    anchorMode: 'point',
    anchor: { x: Math.round(anchor.x), y: Math.round(anchor.y) },
    width,
    height: Math.max(80, Math.round(height))
  });
}

/* Page right-click (reported by the main process): link / image /
   selection / editable items first, then navigation, then
   source/inspect — the usual browser set. */
function handlePageContextMenu(p) {
  const tab = tabById(p.tabId) || activeTab();
  if (!tab) return;
  const items = [];
  const sep = () => {
    if (items.length && !items[items.length - 1].separator) {
      items.push({ separator: true });
    }
  };
  const selection = (p.selectionText || '').trim();
  if (p.linkURL) {
    items.push({
      label: tr('context.openLink'),
      icon: 'external',
      title: p.linkURL,
      fn: () => navigateTab(tab, p.linkURL)
    });
    items.push({
      label: tr('context.openLinkNewTab'),
      icon: 'tab',
      title: p.linkURL,
      fn: () => newTab(tab.mode, tab.sectionId, p.linkURL)
    });
    items.push({
      label: tr('context.copyLink'),
      icon: 'copy',
      fn: () => api.contextAction({ action: 'copy-text', text: p.linkURL })
    });
    sep();
  }
  if (p.mediaType === 'image' && p.srcURL) {
    items.push({
      label: tr('context.saveImage'),
      icon: 'download',
      fn: () =>
        api.contextAction({ tabId: tab.id, action: 'save-image', url: p.srcURL })
    });
    items.push({
      label: tr('context.copyImage'),
      icon: 'image',
      fn: () =>
        api.contextAction({ tabId: tab.id, action: 'copy-image', x: p.x, y: p.y })
    });
    sep();
  }
  if (p.isEditable) {
    const flags = p.editFlags || {};
    items.push({
      label: tr('context.cut'),
      icon: 'scissors',
      disabled: !flags.canCut,
      fn: () => api.contextAction({ tabId: tab.id, action: 'edit', command: 'cut' })
    });
    items.push({
      label: tr('ui.copy'),
      icon: 'copy',
      disabled: !flags.canCopy,
      fn: () => api.contextAction({ tabId: tab.id, action: 'edit', command: 'copy' })
    });
    items.push({
      label: tr('context.paste'),
      icon: 'clipboard',
      disabled: !flags.canPaste,
      fn: () => api.contextAction({ tabId: tab.id, action: 'edit', command: 'paste' })
    });
    items.push({
      label: tr('context.selectAll'),
      icon: 'check',
      disabled: !flags.canSelectAll,
      fn: () =>
        api.contextAction({ tabId: tab.id, action: 'edit', command: 'selectAll' })
    });
    sep();
  } else if (selection) {
    items.push({
      label: tr('ui.copy'),
      icon: 'copy',
      fn: () => api.contextAction({ action: 'copy-text', text: selection })
    });
    const shown =
      selection.length > 24 ? selection.slice(0, 24) + '…' : selection;
    items.push({
      label: tr('context.searchFor', { text: shown }),
      icon: 'search',
      fn: () =>
        newTab(
          tab.mode,
          tab.sectionId,
          L.searchUrl(settings().searchEngine, settings().searchCustomUrl, selection)
        )
    });
    sep();
  }
  const node = currentNode(tab);
  items.push({
    label: tr('common.back'),
    icon: 'arrow-left',
    disabled: !L.backTarget(tab.nodes, tab.currentNodeId),
    fn: () => goBack()
  });
  items.push({
    label: tr('common.forward'),
    icon: 'arrow-right',
    disabled: !node || !L.forwardTarget(tab.nodes, node.id),
    fn: () => goForward()
  });
  items.push({
    label: tr('ui.reload'),
    icon: 'reload',
    fn: () => api.viewReload(tab.id)
  });
  sep();
  if (node) {
    items.push({
      label: tr('teleporter.create'),
      icon: 'swap',
      fn: () => openTeleporterCreateDialog(tab, node)
    });
    items.push({
      label: tr('teleporter.list'),
      icon: 'layers',
      fn: () => openTeleporterListDialog()
    });
    sep();
  }
  items.push({
    label: tr('context.viewSource'),
    icon: 'code',
    fn: () => newTab(tab.mode, tab.sectionId, 'view-source:' + (p.pageURL || ''))
  });
  items.push({
    label: tr('context.inspect'),
    icon: 'search',
    fn: () =>
      api.contextAction({ tabId: tab.id, action: 'inspect', x: p.x, y: p.y })
  });
  openContextMenu(items, { x: p.anchorX, y: p.anchorY });
}

/* Chrome-side right-click: text fields get cut/copy/paste/select
   all. Tabs and home tiles keep their own menus (they stop the
   event before it reaches here). H&C chips live in their own
   overlay view, so right-drag there is untouched. */
function handleChromeContextMenu(e) {
  const target = e.target;
  const editable =
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.isContentEditable);
  if (!editable) return;
  e.preventDefault();
  const hasSelection =
    typeof target.selectionStart === 'number' &&
    target.selectionEnd > target.selectionStart;
  const readOnly = !!target.readOnly || !!target.disabled;
  const run = (command) => () => {
    target.focus();
    document.execCommand(command);
  };
  openContextMenu(
    [
      { label: tr('context.cut'), icon: 'scissors', disabled: !hasSelection || readOnly, fn: run('cut') },
      { label: tr('ui.copy'), icon: 'copy', disabled: !hasSelection, fn: run('copy') },
      { label: tr('context.paste'), icon: 'clipboard', disabled: readOnly, fn: run('paste') },
      { separator: true },
      { label: tr('context.selectAll'), icon: 'check', fn: run('selectAll') }
    ],
    { x: e.clientX, y: e.clientY }
  );
}

function closeMenuOverlay() {
  if (!menuOverlayOpen) return;
  menuOverlayOpen = false;
  menuOverlayClosedAt = Date.now();
  api.menuOverlayHide();
}

function handleMenuOverlayEvent(ev) {
  if (!ev) return;
  if (ev.type === 'closed' || ev.type === 'close') {
    menuOverlayOpen = false;
    menuOverlayClosedAt = Date.now();
    return;
  }
  if (ev.type === 'retention') {
    const slider = document.querySelector(
      '#menu-body .retention input[type="range"]'
    );
    const number = document.querySelector(
      '#menu-body .retention input[type="number"]'
    );
    if (number) {
      number.value = String(ev.days);
      number.dispatchEvent(new Event('change'));
    } else if (slider) {
      slider.value = String(Math.min(30, ev.days));
      slider.dispatchEvent(new Event('input'));
    }
    return;
  }
  if (ev.type === 'action') {
    const fn = menuOverlayActions[ev.index];
    closeMenuOverlay();
    if (fn) fn();
  }
}

/* Help: icon + short label + one line each. The full manual
   lives in the README; this is the in-app cheat sheet. */
function openHelpDialog() {
  openDialog(tr('ui.help'), (body) => {
    const tutorial = iconButton(
      'primary-wide',
      'tree',
      tr('tutorial.title'),
      tr('tutorial.title')
    );
    tutorial.onclick = () => openHistoryTutorialDialog();
    body.appendChild(tutorial);
    const items = [
      ['tree', tr('common.tree'), tr('ui.goingBackDoesnTEraseBranchesShowsThe')],
      [
        'swap',
        tr('ui.hoverClick'),
        tr('ui.isWhereYouLlGoBackToLists')
      ],
      [
        'swap',
        tr('ui.crossHoverClick'),
        tr('ui.aSmallCrossShapedViewOpenedWithTab')
      ],
      [
        'grid',
        tr('ui.miniTree'),
        tr('ui.hoverOverToShowOnlyWhatSAround')
      ],
      ['layers', tr('ui.mode'), tr('ui.incognitoNormalTemporaryTemporaryTabsExpireAndDisappear')],
      [
        'cookie',
        tr('common.section'),
        tr('ui.cookiesAndSignInStateAreKeptSeparate')
      ],
      ['books', tr('common.archive'), tr('ui.onlyMetadataAndNotesAreSavedSearchableAlongside')],
      ['puzzle', tr('common.extensions'), tr('ui.addFoldersZipCRXTheParadoXAPIIs')],
      [
        'gear',
        tr('ui.colorTheme'),
        tr('ui.settingsThemePurpleBlueBlueCyanGreenBlue')
      ],
      ['swap', tr('common.sync'), tr('ui.settingsAdvancedSyncEncryptedSyncViaYourOwn')],
      [
        'download',
        tr('common.update'),
        tr('ui.settingsAdvancedUpdatesCheckForAndDownloadUpdates')
      ],
      ['search', tr('ui.searchEngine.33ff25'), tr('ui.settingsSearchCustomURLsSCanAlsoBe')],
      [
        'pencil',
        tr('ui.userCSS'),
        tr('ui.settingsAdvancedOverridesOnlyParadoXSOwnUI')
      ]
    ];
    for (const [iconName, label, desc] of items) {
      const row = el('div', 'help-row');
      const head = el('span', 'help-head');
      setIconLabel(head, iconName, label);
      row.appendChild(head);
      row.appendChild(el('span', 'help-desc', desc));
      body.appendChild(row);
    }
    const shortcuts = iconButton(
      'primary-wide',
      'tab',
      tr('ui.keyboardShortcuts.c69f93'),
      tr('ui.keyboardShortcuts')
    );
    shortcuts.onclick = () => openShortcutsDialog();
    body.appendChild(shortcuts);
  });
}

/* History exploration tutorial: one tab per mode (cascade,
   Hover & Click, C-LH&C, T-VH&C), each with an animated
   layout diagram and short open / layout / controls /
   best-for sections. Reachable from Help and from
   Settings → History; the "use" button switches the mode. */
const HISTORY_TUTORIAL_MODES = [
  { id: 'cascade', labelKey: 'ui.cascade', prefix: 'tutorial.cascade' },
  { id: 'hoverclick', label: 'Hover & Click', prefix: 'tutorial.hc' },
  {
    id: 'hoverclick-cascade-layout',
    label: 'C-LH&C',
    prefix: 'tutorial.clhc'
  },
  {
    id: 'hoverclick-tree-view',
    label: 'T-VH&C',
    prefix: 'tutorial.tvhc'
  },
  { id: 'gravity', label: 'Gravity', prefix: 'tutorial.gravity' },
  {
    id: 'teleporter',
    labelKey: 'teleporter.tutorialTab',
    prefix: 'tutorial.teleporter'
  }
];

function historyTutorialDiagram(modeId) {
  const diagram = el('div', 'tutorial-diagram tutorial-diagram-' + modeId);
  diagram.setAttribute('aria-hidden', 'true');
  const line = (x, y, w, h) => {
    const seg = el('span', 'tutorial-line');
    seg.style.left = x + '%';
    seg.style.top = y + '%';
    seg.style.width = w + '%';
    seg.style.height = h + '%';
    diagram.appendChild(seg);
  };
  const chip = (labelKey, cls, x, y, delay) => {
    const node = el(
      'span',
      'tutorial-chip' + (cls ? ' ' + cls : ''),
      tr(labelKey)
    );
    node.style.left = x + '%';
    node.style.top = y + '%';
    node.style.animationDelay = delay + 'ms';
    diagram.appendChild(node);
  };
  if (modeId === 'cascade') {
    line(31, 24, 4, 0.8);
    line(63, 24, 4, 0.8);
    chip('tutorial.node.ancestor', '', 1, 6, 0);
    chip('tutorial.node.parent', 'focus', 1, 39, 60);
    chip('tutorial.node.sibling', '', 1, 72, 120);
    chip('tutorial.node.child', '', 35, 6, 180);
    chip('tutorial.node.branch', '', 35, 39, 240);
    chip('tutorial.node.child', '', 69, 6, 300);
  } else if (modeId === 'teleporter') {
    line(29, 50, 42, 0.8);
    chip('tutorial.node.current', 'focus', 0, 39, 0);
    chip('tutorial.node.branch', '', 38, 6, 120);
    chip('tutorial.node.child', '', 38, 72, 240);
    chip('tutorial.node.child', '', 72, 39, 360);
  } else if (modeId === 'gravity') {
    /* Orbit diagram: focus centre, near relations close,
       far relations at the rim. */
    chip('tutorial.node.ancestor', '', 0, 4, 0);
    chip('tutorial.node.parent', '', 22, 22, 60);
    chip('tutorial.node.child', '', 74, 10, 120);
    chip('tutorial.node.current', 'focus', 42, 42, 180);
    chip('tutorial.node.child', '', 76, 58, 240);
    chip('tutorial.node.sibling', '', 16, 74, 300);
    chip('tutorial.node.branch', '', 48, 82, 360);
  } else if (modeId === 'hoverclick-cascade-layout') {
    line(14, 27, 0.8, 58);
    line(29, 52, 14, 0.8);
    line(29, 80, 14, 0.8);
    chip('tutorial.node.child', '', 3, 4, 0);
    chip('tutorial.node.child', '', 34, 4, 60);
    chip('tutorial.node.current', 'focus', 3, 32, 120);
    chip('tutorial.node.parent', '', 3, 59, 180);
    chip('tutorial.node.branch', '', 43, 59, 240);
    chip('tutorial.node.ancestor', '', 3, 86, 300);
    chip('tutorial.node.branch', '', 43, 86, 360);
  } else {
    /* Hover & Click and T-VH&C share the cross / mini-tree
       neighbourhood; T-VH&C adds the parent-child lines. */
    if (modeId === 'hoverclick-tree-view') {
      line(23, 50, 54, 0.8);
      line(61, 18, 0.8, 64);
    }
    chip('tutorial.node.ancestor', '', 0, 39, 0);
    chip('tutorial.node.parent', '', 25, 39, 60);
    chip('tutorial.node.sibling', '', 50, 4, 120);
    chip('tutorial.node.current', 'focus', 50, 39, 180);
    chip('tutorial.node.sibling', '', 50, 74, 240);
    chip('tutorial.node.child', '', 75, 39, 300);
  }
  return diagram;
}

function openHistoryTutorialDialog(initialMode) {
  const current = settings().navHoverMode || 'cascade';
  let selected =
    HISTORY_TUTORIAL_MODES.find((m) => m.id === initialMode) ||
    HISTORY_TUTORIAL_MODES.find((m) => m.id === current) ||
    HISTORY_TUTORIAL_MODES[1];
  openDialog(tr('tutorial.title'), (body) => {
    body.appendChild(el('p', 'tutorial-intro', tr('tutorial.intro')));
    const tabs = el('div', 'tutorial-tabs');
    tabs.setAttribute('role', 'tablist');
    const content = el('div', 'tutorial-content');
    const draw = () => {
      for (const btn of tabs.children) {
        const on = btn.dataset.mode === selected.id;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      }
      content.innerHTML = '';
      content.appendChild(historyTutorialDiagram(selected.id));
      for (const [part, headingKey] of [
        ['open', 'tutorial.open'],
        ['layout', 'tutorial.layout'],
        ['controls', 'tutorial.controls'],
        ['best', 'tutorial.bestFor']
      ]) {
        const section = el('div', 'tutorial-section');
        section.appendChild(el('strong', '', tr(headingKey)));
        section.appendChild(
          el('p', '', tr(selected.prefix + '.' + part))
        );
        content.appendChild(section);
      }
      const label = selected.labelKey
        ? tr(selected.labelKey)
        : selected.label;
      if (selected.id === 'teleporter') {
        const list = iconButton(
          'primary-wide tutorial-use',
          'swap',
          tr('teleporter.list'),
          tr('teleporter.list')
        );
        list.onclick = () => openTeleporterListDialog();
        content.appendChild(list);
        return;
      }
      const isCurrent = settings().navHoverMode === selected.id;
      const use = iconButton(
        'primary-wide tutorial-use',
        isCurrent ? 'check' : 'swap',
        isCurrent
          ? tr('tutorial.currentMode') + ': ' + label
          : tr('tutorial.useMode', { mode: label }),
        label
      );
      use.disabled = isCurrent;
      use.onclick = () => {
        settings().navHoverMode = selected.id;
        closeBranchMenu();
        closeMiniTree();
        closeCrossHover({ restoreFocus: false });
        save();
        renderChrome();
        hidePanel('dialog');
        showToast(tr('tutorial.useMode', { mode: label }));
      };
      content.appendChild(use);
    };
    for (const mode of HISTORY_TUTORIAL_MODES) {
      const btn = el(
        'button',
        'tutorial-tab',
        mode.labelKey ? tr(mode.labelKey) : mode.label
      );
      btn.type = 'button';
      btn.dataset.mode = mode.id;
      btn.setAttribute('role', 'tab');
      btn.onclick = () => {
        selected = mode;
        draw();
      };
      tabs.appendChild(btn);
    }
    body.appendChild(tabs);
    body.appendChild(content);
    draw();
  });
}

/* Contact: no address is baked in. The link target is a setting
   (empty until the GitHub repo exists, then its Issues URL goes
   there); version/environment info can be copied for a report. */
async function openContactDialog() {
  const info = api.appInfo ? await api.appInfo().catch(() => null) : null;
  openDialog(tr('ui.contact'), (body) => {
    const s = settings();
    const envText = info
      ? [
          'Pararel ' + info.version,
          tr('ui.paradoxApiVersion') + ' ' + (info.paradoxApiVersion || ''),
          tr('pararelApi.versionLabel') +
            ' ' +
            (info.pararelApiVersion || ''),
          'OS: ' + info.platform + ' ' + info.arch,
          'Electron: ' + info.electron,
          'Chromium: ' + info.chrome
        ].join('\n')
      : 'Pararel';
    body.appendChild(el('div', 'setting-head', tr('ui.versionInformation')));
    const pre = el('pre', 'contact-env', envText);
    body.appendChild(pre);
    if (info && info.segments && info.channel !== 'public') {
      body.appendChild(
        el(
          'div',
          'setting-note',
          tr('ui.versionFormatNote', {
            app: info.segments.app,
            appDev: info.segments.appDev,
            api: info.segments.api,
            apiDev: info.segments.apiDev
          })
        )
      );
    }
    const copy = iconButton(
      'primary-wide',
      'check',
      tr('ui.copy'),
      tr('ui.copyEnvironmentInfo')
    );
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(envText);
        showToast(tr('ui.copied'));
      } catch (_e) {
        const range = document.createRange();
        range.selectNodeContents(pre);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        showToast(tr('ui.selectedPressCtrlCToCopy'));
      }
    };
    body.appendChild(copy);
    body.appendChild(el('div', 'setting-head', tr('ui.contact.a258e3')));
    if (!/^https:\/\//i.test(s.contactUrl || '')) {
      body.appendChild(
        el(
          'div',
          'setting-note',
          tr('ui.noContactURLIsSetYouCanAdd')
        )
      );
    }
    if (/^https:\/\//i.test(s.contactUrl || '')) {
      const open = iconButton(
        'primary-wide',
        'external',
        tr('ui.openContactPage'),
        s.contactUrl
      );
      open.onclick = () => {
        const tab = activeTab();
        hidePanel('dialog');
        if (tab) navigateTab(tab, s.contactUrl);
      };
      body.appendChild(open);
    }
  });
}

function openDialog(title, buildBody) {
  setIconLabel($('#dialog-title'), 'pencil', title);
  const body = $('#dialog-body');
  body.innerHTML = '';
  buildBody(body);
  showPanel('dialog');
}

/* Cookie sharing groups, from the … menu's Cookie item.
   Sections in the same frame share cookies / login state;
   different frames are isolated. Drag a section chip between
   frames, or click a chip to select it and then click the
   destination frame (dragging is not the only way). Dropping
   on ＋新しいグループ makes it independent again. The main
   section itself never moves: its frame is the legacy storage
   existing logins live in, other sections join it.
   Temporary mode is not grouped: temp tabs already have a
   per-tab partition that expires with the tab. */
function openCookieGroupsDialog() {
  let mode = state.mode === 'secret' ? 'secret' : 'normal';
  let selectedId = null;
  openDialog('Cookie', (body) => {
    const note = el(
      'div',
      'clear-note',
      tr('ui.onlySectionsInTheSameFrameShareCookies')
    );
    body.appendChild(note);
    const seg = el('div', 'cookie-mode-seg');
    body.appendChild(seg);
    const groupsBox = el('div', 'cookie-groups');
    body.appendChild(groupsBox);
    body.appendChild(
      el(
        'div',
        'clear-note',
        tr('ui.temporaryModeIsIndependentPerTabAndExpires')
      )
    );
    const closeRow = el('div', 'dialog-actions');
    const close = el('button', 'primary', tr('common.close'));
    close.onclick = () => hidePanel('dialog');
    closeRow.appendChild(close);
    body.appendChild(closeRow);

    const moveSection = async (sec, groupId) => {
      if (!sec || sec.id === 'main') return;
      if (L.cookieGroupOf(sec) === groupId) return;
      /* Joining a group switches this section's tabs to that
         group's storage; leaving to a new group returns to its
         own. The previous storage is never deleted, so moving
         back restores the old cookies. Open tabs reload in the
         new storage (active tab immediately, others on next
         activation). */
      if (groupId === sec.id) delete sec.cookieGroup;
      else sec.cookieGroup = groupId;
      selectedId = null;
      save();
      for (const tab of state.tabs) {
        if (tab.mode !== mode || tab.sectionId !== sec.id) continue;
        await api.viewClose(tab.id);
        if (tab.id === state.activeTabId) {
          const node = currentNode(tab);
          if (node && node.url !== HOME) {
            suppressNav.set(tab.id, node.url);
            await api.viewLoad(viewTab(tab), node.url);
          }
        }
      }
      render();
      draw();
    };

    const draw = () => {
      seg.innerHTML = '';
      for (const m of ['normal', 'secret']) {
        const b = el(
          'button',
          'cookie-mode-btn' + (m === mode ? ' on' : ''),
          modeLabel(m)
        );
        b.onclick = () => {
          mode = m;
          selectedId = null;
          draw();
        };
        seg.appendChild(b);
      }
      groupsBox.innerHTML = '';
      const sections = state.sections[mode] || [];
      const groups = new Map();
      for (const sec of sections) {
        const g = L.cookieGroupOf(sec);
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(sec);
      }
      const ordered = [...groups.entries()].sort((a, b) =>
        a[0] === 'main' ? -1 : b[0] === 'main' ? 1 : 0
      );
      for (const [groupId, secs] of ordered) {
        const box = el('div', 'cookie-group');
        box.appendChild(
          el(
            'div',
            'cookie-group-head',
            groupId === 'main'
              ? tr('ui.sharedWithMain')
              : secs.length > 1
                ? tr('ui.shared')
                : tr('ui.independent')
          )
        );
        const chips = el('div', 'cookie-chips');
        for (const sec of secs) {
          const chip = el(
            'button',
            'cookie-chip' +
              (sec.id === selectedId ? ' selected' : '') +
              (sec.id === 'main' ? ' fixed' : ''),
            sectionDisplayName(sec)
          );
          chip.draggable = sec.id !== 'main';
          chip.title =
            sec.id === 'main'
              ? tr('ui.mainCannotBeMoved')
              : tr('ui.dragOrSelectAndClickTheDestinationFrame');
          chip.ondragstart = (e) => {
            e.dataTransfer.setData('text/plain', sec.id);
            e.dataTransfer.effectAllowed = 'move';
          };
          chip.onclick = (e) => {
            e.stopPropagation();
            if (sec.id === 'main') return;
            selectedId = selectedId === sec.id ? null : sec.id;
            draw();
          };
          chips.appendChild(chip);
        }
        box.appendChild(chips);
        box.ondragover = (e) => {
          e.preventDefault();
          box.classList.add('drop');
        };
        box.ondragleave = () => box.classList.remove('drop');
        box.ondrop = (e) => {
          e.preventDefault();
          box.classList.remove('drop');
          const id = e.dataTransfer.getData('text/plain');
          const sec = sections.find((s) => s.id === id);
          moveSection(sec, groupId);
        };
        box.onclick = () => {
          if (!selectedId) return;
          const sec = sections.find((s) => s.id === selectedId);
          moveSection(sec, groupId);
        };
        groupsBox.appendChild(box);
      }
      const fresh = el(
        'div',
        'cookie-group cookie-group-new',
        tr('ui.newGroup')
      );
      fresh.ondragover = (e) => {
        e.preventDefault();
        fresh.classList.add('drop');
      };
      fresh.ondragleave = () => fresh.classList.remove('drop');
      fresh.ondrop = (e) => {
        e.preventDefault();
        fresh.classList.remove('drop');
        const id = e.dataTransfer.getData('text/plain');
        const sec = sections.find((s) => s.id === id);
        if (sec) moveSection(sec, sec.id);
      };
      fresh.onclick = () => {
        if (!selectedId) return;
        const sec = sections.find((s) => s.id === selectedId);
        if (sec) moveSection(sec, sec.id);
      };
      groupsBox.appendChild(fresh);
    };
    draw();
  });
}

/* ---------- downloads ----------
   The main process owns the actual downloads and pushes every
   state change here. The list dialog shows the current mode's
   downloads only: normal mode has a persistent history, secret /
   temp downloads exist in memory for this session and are never
   written to disk (the dialog says so). */
let downloadsCache = []; // entries for downloadsDialogMode
let downloadsDialogMode = null; // mode while the dialog is open
const downloadStatesSeen = new Map(); // id -> last state (toasts)

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  return (x >= 100 ? Math.round(x) : x.toFixed(1)) + ' ' + units[i];
}

function downloadStateLabel(entry) {
  switch (entry.state) {
    case 'choosing':
      return tr('ui.selectingSaveDestination');
    case 'progressing': {
      if (entry.total > 0) {
        const pct = Math.min(
          100,
          Math.floor((entry.received * 100) / entry.total)
        );
        return (
          pct +
          '%（' +
          formatBytes(entry.received) +
          ' / ' +
          formatBytes(entry.total) +
          tr('common.closeParen')
        );
      }
      return formatBytes(entry.received);
    }
    case 'completed':
      return tr('ui.done.8842ea') + formatBytes(entry.received || entry.total) + tr('common.closeParen');
    case 'cancelled':
      return tr('common.cancel');
    case 'interrupted':
      return tr('ui.failed');
    default:
      return entry.state;
  }
}

function openDownloadsDialog(mode) {
  downloadsDialogMode = mode;
  openDialog(tr('common.downloads'), (body) => {
    if (mode !== 'normal') {
      body.appendChild(
        el(
          'div',
          'clear-note',
          tr('ui.downloadsInThisModeArenTKeptIn') +
            tr('ui.shownOnlyDuringThisSession')
        )
      );
    }
    const listBox = el('div', 'dl-list');
    listBox.id = 'dl-list';
    body.appendChild(listBox);
    const row = el('div', 'dialog-actions');
    const clear = iconButton(
      '',
      'trash',
      tr('ui.clearHistory.f2164d'),
      tr('ui.removeCompletedAndFailedDownloadsFromTheList')
    );
    clear.onclick = async () => {
      downloadsCache = await api.downloadsClear(mode);
      drawDownloadsList();
    };
    const close = el('button', 'primary', tr('common.close'));
    close.onclick = () => hidePanel('dialog');
    row.appendChild(clear);
    row.appendChild(close);
    body.appendChild(row);
    drawDownloadsList();
    api
      .downloadsList(mode)
      .then((list) => {
        if (downloadsDialogMode !== mode) return;
        downloadsCache = list;
        drawDownloadsList();
      })
      .catch(() => {});
  });
}

function drawDownloadsList() {
  const listBox = $('#dl-list');
  if (!listBox || $('#dialog').hidden) return;
  listBox.innerHTML = '';
  if (!downloadsCache.length) {
    listBox.appendChild(
      el('div', 'clear-note', tr('ui.noDownloadsYet'))
    );
    return;
  }
  for (const entry of downloadsCache) {
    const row = el('div', 'dl-row');
    const main = el('div', 'dl-main');
    const name = el('div', 'dl-name', entry.filename);
    name.title = entry.path || entry.url || entry.filename;
    main.appendChild(name);
    const meta = el(
      'div',
      'dl-meta',
      downloadStateLabel(entry) +
        (entry.startedAt ? '　' + L.formatOpenedTime(entry.startedAt) : '')
    );
    main.appendChild(meta);
    if (entry.state === 'progressing' || entry.state === 'choosing') {
      const bar = el('div', 'dl-bar');
      const fill = el('div', 'dl-bar-fill');
      fill.style.width =
        entry.total > 0
          ? Math.min(100, (entry.received * 100) / entry.total) + '%'
          : '15%';
      bar.appendChild(fill);
      main.appendChild(bar);
    }
    row.appendChild(main);
    const actions = el('div', 'dl-actions');
    if (entry.state === 'progressing' || entry.state === 'choosing') {
      const cancel = iconButton(
        '',
        'x',
        tr('common.cancel'),
        tr('ui.cancelThisDownload')
      );
      cancel.onclick = () => api.downloadCancel(entry.id);
      actions.appendChild(cancel);
    } else {
      if (entry.state === 'completed' && entry.path) {
        const open = iconButton(
          '',
          'external',
          tr('ui.open'),
          tr('ui.openDownloadedFile')
        );
        open.onclick = async () => {
          if (!(await api.downloadOpen(entry.id))) {
            showToast(tr('ui.fileNotFound'));
          }
        };
        const show = iconButton('', 'folder', tr('ui.folder'), tr('ui.showInFolder'));
        show.onclick = async () => {
          if (!(await api.downloadShow(entry.id))) {
            showToast(tr('ui.fileNotFound'));
          }
        };
        actions.appendChild(open);
        actions.appendChild(show);
      }
      const del = iconButton('', 'trash', '', tr('ui.deleteThisHistoryEntry'));
      del.onclick = async () => {
        await api.downloadRemove(entry.id);
        downloadsCache = downloadsCache.filter((d) => d.id !== entry.id);
        drawDownloadsList();
      };
      actions.appendChild(del);
    }
    row.appendChild(actions);
    listBox.appendChild(row);
  }
}

/* Push updates from main: keep the open dialog current and toast
   the outcome. Secret / temp entries toast the same way but are
   never persisted (main-process side). */
function onDownloadUpdate(entry) {
  const prev = downloadStatesSeen.get(entry.id);
  downloadStatesSeen.set(entry.id, entry.state);
  if (entry.state === 'completed' && prev !== 'completed') {
    showToast(tr('ui.downloadComplete') + entry.filename);
  } else if (entry.state === 'interrupted' && prev !== 'interrupted') {
    showToast(tr('ui.downloadFailed') + entry.filename);
  }
  if (
    downloadsDialogMode === entry.mode &&
    !$('#dialog').hidden &&
    $('#dl-list')
  ) {
    const at = downloadsCache.findIndex((d) => d.id === entry.id);
    if (at >= 0) downloadsCache[at] = entry;
    else downloadsCache.unshift(entry);
    drawDownloadsList();
  }
}

/* Chrome extensions, from the … menu. The user picks a
   folder / zip / CRX explicitly; extensions load in every
   mode and keep their settings across all of them. */
function openExtensionsDialog() {
  openDialog(tr('common.extensions'), (body) => {
    const errorBox = el('div', 'ext-error');
    errorBox.hidden = true;
    body.appendChild(errorBox);
    const listBox = el('div', 'ext-list');
    body.appendChild(listBox);
    const addRow = el('div', 'dialog-actions ext-add-row');
    const addFolder = iconButton(
      '',
      'plus',
      tr('ui.addFromFolder'),
      tr('ui.chooseTheFolderContainingManifestJson')
    );
    const addFile = iconButton(
      '',
      'plus',
      tr('ui.addFromZipCRX'),
      tr('ui.chooseAZipOrCRXFile')
    );
    addRow.appendChild(addFolder);
    addRow.appendChild(addFile);
    body.appendChild(addRow);
    const closeRow = el('div', 'dialog-actions');
    const close = el('button', 'primary', tr('common.close'));
    close.onclick = () => hidePanel('dialog');
    closeRow.appendChild(close);
    body.appendChild(closeRow);

    const showError = (message) => {
      errorBox.textContent = message || '';
      errorBox.hidden = !message;
    };

    const draw = (list) => {
      extensionsCache = list;
      renderExtActions();
      listBox.innerHTML = '';
      if (!list.length) {
        listBox.appendChild(
          el('div', 'clear-note', tr('ui.noExtensionsYet'))
        );
        return;
      }
      for (const ext of list) {
        const row = el('div', 'ext-row' + (ext.enabled ? '' : ' off'));
        if (ext.icon) {
          const img = document.createElement('img');
          img.className = 'ext-icon';
          img.src = ext.icon;
          img.alt = '';
          row.appendChild(img);
        } else {
          const span = icon('puzzle');
          span.classList.add('ext-icon');
          row.appendChild(span);
        }
        const main = el('div', 'ext-main');
        main.appendChild(
          el(
            'div',
            'ext-name',
            ext.name + (ext.version ? '  v' + ext.version : '')
          )
        );
        if (ext.description) {
          main.appendChild(el('div', 'ext-desc', ext.description));
        }
        if (ext.warnings && ext.warnings.length) {
          main.appendChild(
            el(
              'div',
              'ext-warn',
              tr('ui.unsupportedAPIs') +
                ext.warnings.join('、') +
                tr('ui.mayNotWork')
            )
          );
        }
        if (ext.error) {
          main.appendChild(
            el('div', 'ext-warn', tr('ui.loadError') + ext.error)
          );
        }
        row.appendChild(main);
        const controls = el('div', 'ext-controls');
        const toggleLabel = el('label', 'ext-toggle');
        const toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.checked = !!ext.enabled;
        toggle.onchange = async () => {
          toggle.disabled = true;
          const res = await api.extSetEnabled(ext.id, toggle.checked);
          if (!res.ok) showError(res.error);
          draw(res.list);
        };
        toggleLabel.appendChild(toggle);
        toggleLabel.appendChild(el('span', '', tr('ui.enabled')));
        controls.appendChild(toggleLabel);
        if (ext.popup) {
          const b = el('button', '', tr('ui.popup'));
          b.disabled = !ext.enabled;
          b.onclick = async () => {
            const tab = activeTab();
            const res = await api.extOpen(
              ext.id,
              'popup',
              tab ? viewTab(tab) : null
            );
            if (!res.ok) showError(res.error);
          };
          controls.appendChild(b);
        }
        if (ext.options) {
          const b = el('button', '', tr('ui.options'));
          b.disabled = !ext.enabled;
          b.onclick = async () => {
            const tab = activeTab();
            const res = await api.extOpen(
              ext.id,
              'options',
              tab ? viewTab(tab) : null
            );
            if (!res.ok) showError(res.error);
          };
          controls.appendChild(b);
        }
        const del = iconButton('', 'trash', tr('common.delete'), tr('ui.removeThisExtension'));
        del.onclick = async () => {
          const res = await api.extRemove(ext.id);
          if (!res.ok) showError(res.error);
          else showError('');
          draw(res.list);
        };
        controls.appendChild(del);
        row.appendChild(controls);
        listBox.appendChild(row);
      }
    };

    const install = async (kind) => {
      showError('');
      addFolder.disabled = true;
      addFile.disabled = true;
      try {
        const res = await api.extInstall(kind);
        if (res.ok && res.pending) {
          /* Staged only; nothing is enabled until 追加する. */
          openExtensionConfirm(res.pending);
          return;
        }
        if (!res.ok && !res.canceled) {
          showError(tr('ui.couldnTAdd') + res.error);
        }
        draw(res.list);
      } finally {
        addFolder.disabled = false;
        addFile.disabled = false;
      }
    };
    addFolder.onclick = () => install('folder');
    addFile.onclick = () => install('file');

    listBox.appendChild(el('div', 'clear-note', tr('ui.loading')));
    refreshExtensions()
      .then(draw)
      .catch(() => draw([]));
  });
}

/* Pre-install confirmation: name, permissions (plain labels),
   target sites. Short labels only. 追加する commits in main and
   loads the extension; キャンセル discards the staged copy. */
function openExtensionConfirm(pending) {
  pendingExtToken = pending.token;
  openDialog(tr('ui.addExtension'), (body) => {
    const row = el('div', 'ext-row');
    if (pending.icon) {
      const img = document.createElement('img');
      img.className = 'ext-icon';
      img.src = pending.icon;
      img.alt = '';
      row.appendChild(img);
    } else {
      const span = icon('puzzle');
      span.classList.add('ext-icon');
      row.appendChild(span);
    }
    const main = el('div', 'ext-main');
    main.appendChild(
      el(
        'div',
        'ext-name',
        pending.name +
          (pending.version ? '  v' + pending.version : '') +
          (pending.isUpdate ? tr('ui.update') : '')
      )
    );
    if (pending.description) {
      main.appendChild(el('div', 'ext-desc', pending.description));
    }
    if (pending.warnings && pending.warnings.length) {
      main.appendChild(
        el(
          'div',
          'ext-warn',
          tr('ui.unsupportedAPIs') +
            pending.warnings.join('、') +
            tr('ui.mayNotWork')
        )
      );
    }
    row.appendChild(main);
    body.appendChild(row);

    const section = (iconName, title, items, allLabel) => {
      const head = el('div', 'ext-confirm-head');
      setIconLabel(head, iconName, title);
      body.appendChild(head);
      const list = el('ul', 'ext-confirm-list');
      if (!items.length) {
        list.appendChild(el('li', 'ext-confirm-none', tr('common.none')));
      }
      for (const item of items) {
        const li = el(
          'li',
          item.label === allLabel ? 'ext-confirm-all' : '',
          item.label + (item.optional ? tr('ui.optional') : '')
        );
        list.appendChild(li);
      }
      body.appendChild(list);
    };
    section('lock', tr('ui.permissions'), pending.permissions || [], null);
    section('globe', tr('ui.targetSites'), pending.sites || [], tr('ui.allSites'));

    const errorBox = el('div', 'ext-error');
    errorBox.hidden = true;
    body.appendChild(errorBox);
    const actions = el('div', 'dialog-actions');
    const cancel = el('button', '', tr('common.cancel'));
    const ok = el('button', 'primary', tr('ui.add.6d5cd7'));
    cancel.onclick = async () => {
      cancel.disabled = true;
      ok.disabled = true;
      const token = pendingExtToken;
      pendingExtToken = null;
      try {
        await api.extInstallCancel(token);
      } catch (_e) {}
      openExtensionsDialog();
    };
    ok.onclick = async () => {
      cancel.disabled = true;
      ok.disabled = true;
      const token = pendingExtToken;
      pendingExtToken = null;
      let res;
      try {
        res = await api.extInstallConfirm(token);
      } catch (_e) {
        res = { ok: false, error: tr('ui.couldnTAddIt') };
      }
      if (res.ok) {
        extensionsCache = res.list;
        renderExtActions();
        openExtensionsDialog();
      } else {
        errorBox.textContent = tr('ui.couldnTAdd') + res.error;
        errorBox.hidden = false;
        cancel.disabled = false;
        cancel.textContent = tr('common.close');
        cancel.onclick = () => openExtensionsDialog();
      }
    };
    actions.appendChild(cancel);
    actions.appendChild(ok);
    body.appendChild(actions);
  });
}

function dialogActions(body, okLabel, onOk) {
  const row = el('div', 'dialog-actions');
  const cancel = el('button', '', tr('common.cancel'));
  cancel.onclick = () => hidePanel('dialog');
  const ok = el('button', 'primary', okLabel);
  ok.onclick = () => {
    onOk();
    hidePanel('dialog');
  };
  row.appendChild(cancel);
  row.appendChild(ok);
  body.appendChild(row);
}

/* Retention editor for one worldline node, opened from its
   残り○日 / 永久 badge. Days count from now; 永久 means no expiry.
   Returning goes back to the worldline panel. */
function openRetentionDialog(tab, node) {
  openDialog(tr('ui.retentionPeriod'), (body) => {
    body.appendChild(
      el(
        'div',
        '',
        L.truncateText(node.title || L.shortUrlLabel(node.url, 26), 28)
      )
    );
    const wrap = el('div', 'retention');
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '30';
    slider.step = '1';
    const number = document.createElement('input');
    number.type = 'number';
    number.min = '0';
    number.max = '365';
    const expiry = L.nodeExpiry(node);
    const currentDays =
      node.retentionDays != null
        ? node.retentionDays
        : expiry
          ? Math.max(0, Math.round((expiry - Date.now()) / L.DAY_MS))
          : 3;
    slider.value = String(Math.min(30, currentDays));
    number.value = String(currentDays);
    slider.oninput = () => {
      number.value = slider.value;
    };
    number.onchange = () => {
      const days = Math.max(0, Number(number.value) || 0);
      number.value = String(days);
      slider.value = String(Math.min(30, days));
    };
    wrap.appendChild(el('span', '', tr('ui.today')));
    wrap.appendChild(slider);
    wrap.appendChild(el('span', '', tr('ui.30Days')));
    wrap.appendChild(number);
    wrap.appendChild(el('span', '', tr('date.day')));
    body.appendChild(wrap);
    const permLabel = el('label', 'retention-permanent');
    const perm = document.createElement('input');
    perm.type = 'checkbox';
    perm.checked = !!node.permanent;
    const syncPerm = () => {
      slider.disabled = perm.checked;
      number.disabled = perm.checked;
    };
    perm.onchange = syncPerm;
    syncPerm();
    permLabel.appendChild(perm);
    permLabel.appendChild(el('span', '', tr('ui.forever')));
    body.appendChild(permLabel);
    const row = el('div', 'dialog-actions');
    const cancel = el('button', '', tr('common.cancel'));
    cancel.onclick = () => showPanel('worldline-panel');
    const ok = el('button', 'primary', tr('common.save'));
    ok.onclick = () => {
      if (perm.checked) {
        node.permanent = true;
        node.retentionDays = null;
        node.retentionSetAt = null;
      } else {
        node.permanent = false;
        node.retentionDays = Math.max(0, Number(number.value) || 0);
        node.retentionSetAt = Date.now();
      }
      render();
      showPanel('worldline-panel');
    };
    row.appendChild(cancel);
    row.appendChild(ok);
    body.appendChild(row);
  });
}

function openBookmarkDialog() {
  const tab = activeTab();
  const node = currentNode(tab);
  const onWebPage = tab && node && node.url !== HOME;
  openDialog(tr('common.bookmarks'), (body) => {
    if (onWebPage) {
      const cur = iconButton(
        'primary-wide',
        'plus',
        L.truncateText(node.title || node.url, 28),
        tr('ui.addCurrentPage')
      );
      cur.onclick = async () => {
        hidePanel('dialog');
        await addBookmark();
      };
      body.appendChild(cur);
    }
    body.appendChild(el('label', '', 'URL'));
    const urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.placeholder = 'https://example.com/';
    body.appendChild(urlInput);
    body.appendChild(el('label', '', tr('common.name')));
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    body.appendChild(titleInput);
    dialogActions(body, tr('common.add'), () => {
      const url = normalizeAddress(urlInput.value);
      if (!url) return;
      if (state.bookmarks.some((b) => b.url === url)) return;
      let title = titleInput.value.trim();
      if (!title) {
        try {
          title = new URL(url).host;
        } catch (_e) {
          title = url;
        }
      }
      state.bookmarks.push({
        id: L.uid('bm'),
        title,
        url,
        color: null,
        wide: state.bookmarks.length % 3 === 0
      });
      const addedBm = state.bookmarks[state.bookmarks.length - 1];
      extEvent('bookmark.added', state.mode, null, {
        id: addedBm.id, title: addedBm.title, url: addedBm.url
      });
      render();
    });
    setTimeout(() => urlInput.focus(), 0);
  });
}

async function addBookmark() {
  const tab = activeTab();
  const node = currentNode(tab);
  if (!tab || !node || node.url === HOME) return false;
  if (state.bookmarks.some((b) => b.url === node.url)) return false;
  const meta = await api.pageMeta(tab.id);
  const title = (meta && meta.title) || node.title || node.url;
  state.bookmarks.push({
    id: L.uid('bm'),
    title,
    url: node.url,
    color: meta && Array.isArray(meta.iconColor) ? meta.iconColor : null,
    wide: state.bookmarks.length % 3 === 0
  });
  const addedBm2 = state.bookmarks[state.bookmarks.length - 1];
  extEvent('bookmark.added', tab.mode, tab.id, {
    id: addedBm2.id, title: addedBm2.title, url: addedBm2.url
  });
  render();
  return true;
}

/* Star button: toggles the bookmark, with the filled star, colour,
   a pop animation and a toast so the state is obvious. */
async function toggleBookmark() {
  const tab = activeTab();
  const node = currentNode(tab);
  if (!tab || !node || node.url === HOME) return;
  const star = $('#btn-bookmark');
  star.classList.remove('pop');
  void star.offsetWidth;
  star.classList.add('pop');
  const existing = state.bookmarks.find((b) => b.url === node.url);
  if (existing) {
    state.bookmarks = state.bookmarks.filter((b) => b.id !== existing.id);
    extEvent('bookmark.removed', tab.mode, tab.id, {
      id: existing.id, title: existing.title || '', url: existing.url
    });
    render();
    showToast(tr('ui.removeBookmark'));
  } else if (await addBookmark()) {
    showToast(tr('ui.addedToBookmarks'));
  }
}

async function saveToLibrary() {
  const tab = activeTab();
  const node = currentNode(tab);
  if (!tab || !node || node.url === HOME) return;
  const meta = await api.pageMeta(tab.id);
  const existing = state.library.find((x) => x.url === node.url);
  openDialog(tr('common.archive'), (body) => {
    body.appendChild(
      el('div', '', (meta && meta.title) || node.title || node.url)
    );
    body.appendChild(el('div', 'lib-url', node.url));
    const secLabel = el('label', '', tr('common.section'));
    const secInput = document.createElement('input');
    secInput.title = tr('ui.separateWithEGDevelopmentBrowser');
    secInput.type = 'text';
    secInput.value = existing ? existing.sectionPath || '' : '';
    const memoLabel = el('label', '', tr('common.notes'));
    const memoInput = document.createElement('textarea');
    memoInput.rows = 3;
    memoInput.value = existing ? existing.memo || '' : '';
    body.append(secLabel, secInput, memoLabel, memoInput);
    dialogActions(body, tr('common.save'), () => {
      const item = existing || { id: L.uid('lib'), savedAt: Date.now() };
      item.title = (meta && meta.title) || node.title || node.url;
      item.url = node.url;
      item.description = (meta && meta.description) || '';
      item.sectionPath = secInput.value.trim();
      item.memo = memoInput.value;
      if (!existing) state.library.push(item);
      extEvent(
        existing ? 'library.updated' : 'library.saved',
        tab.mode, tab.id,
        Object.assign(extLibraryItem(item), { mode: tab.mode })
      );
      render();
    });
  });
}

/* ---------- passwords (Hello / PIN vault, normal mode only) ---------- */

function pinDialog(title, hint, onPin) {
  openDialog(title, (body) => {
    body.appendChild(el('div', '', hint));
    const input = document.createElement('input');
    input.type = 'password';
    input.inputMode = 'numeric';
    input.autocomplete = 'off';
    input.placeholder = 'PIN';
    body.appendChild(input);
    const row = el('div', 'dialog-actions');
    const cancel = el('button', '', tr('common.cancel'));
    cancel.onclick = () => hidePanel('dialog');
    const ok = el('button', 'primary', 'OK');
    const submit = async () => {
      const pin = input.value.trim();
      input.value = '';
      await onPin(pin);
    };
    ok.onclick = submit;
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit();
    });
    row.append(cancel, ok);
    body.appendChild(row);
    setTimeout(() => input.focus(), 0);
  });
}

/* Offer Windows Hello on Windows unconditionally: gating the
   button (or the attempt) on CheckAvailability meant the prompt
   was never even requested when availability reported anything
   else. Failures show their reason in the dialog instead. */
function helloAvailable(_status) {
  return api.platform === 'win32';
}

/* Reportable failure detail (result / availability / debug lines /
   exit code / stderr), shown inside the Hello dialog so the user
   can relay it without opening paradox.log. */
function helloErrorDetail(body, res) {
  if (!res) return;
  const lines = [tr('ui.result') + (res.result || res.error || tr('common.unknown'))];
  if (res.availability) lines.push('availability: ' + res.availability);
  for (const line of res.debug || []) lines.push(line);
  if (res.exitCode != null) lines.push('exit: ' + res.exitCode);
  if (res.stderr) lines.push('stderr: ' + res.stderr);
  const box = el('div', 'hello-error-detail', lines.join('\n'));
  body.appendChild(box);
}

function helloErrorToast(res) {
  if (res && res.result === 'Canceled') {
    showToast(tr('ui.canceled'));
  } else if (
    res &&
    (res.error === 'hello-unavailable' ||
      res.result === 'NotConfiguredForUser' ||
      res.result === 'DeviceNotPresent')
  ) {
    showToast(tr('ui.windowsHelloUnavailable'));
  } else {
    showToast(tr('ui.couldnTUnlock'));
  }
}

/* First-time setup on Windows: Windows Hello (Windows PIN /
   biometrics) is the primary unlock; the app PIN is the fallback
   for environments where Hello is unavailable. */
function helloSetupDialog(onReady, errorRes) {
  openDialog('Windows Hello', (body) => {
    body.appendChild(el('div', '', tr('ui.unlockWithWindowsPINBiometrics')));
    helloErrorDetail(body, errorRes);
    const row = el('div', 'dialog-actions');
    const cancel = el('button', '', tr('common.cancel'));
    cancel.onclick = () => hidePanel('dialog');
    const pinBtn = iconButton('', 'lock', tr('ui.appPIN'), tr('ui.setUpWithAnAppOnlyPIN'));
    pinBtn.onclick = () => pinSetupDialog(onReady);
    const helloBtn = iconButton(
      'primary',
      'key',
      tr('ui.setUpWithHello'),
      tr('ui.setUpWithWindowsHello')
    );
    helloBtn.onclick = async () => {
      helloBtn.disabled = true;
      setIconLabel(helloBtn, 'key', tr('ui.verifying'));
      showToast(tr('ui.verifyingWithWindowsHello'));
      const res = await api.pwSetupHello();
      if (res.ok) {
        hidePanel('dialog');
        showToast(tr('ui.setUpHelloUnlock'));
        onReady();
      } else {
        helloErrorToast(res);
        helloSetupDialog(onReady, res);
      }
    };
    row.append(cancel, pinBtn, helloBtn);
    body.appendChild(row);
  });
}

function pinSetupDialog(onReady) {
  pinDialog(
    tr('ui.appPINSetup'),
    tr('ui.onePINForAllSitesSeparateFromYour'),
    async (pin) => {
      if (!/^\d{4,12}$/.test(pin)) {
        showToast(tr('ui.pinMustBe412Digits'));
        return;
      }
      const res = await api.pwSetup(pin);
      if (res.ok) {
        hidePanel('dialog');
        onReady();
      } else showToast(tr('ui.couldnTSetPIN'));
    }
  );
}

function helloUnlockDialog(status, onReady, errorRes) {
  openDialog('Windows Hello', (body) => {
    body.appendChild(el('div', '', tr('ui.unlockWithWindowsPINBiometrics')));
    helloErrorDetail(body, errorRes);
    const row = el('div', 'dialog-actions');
    const cancel = el('button', '', tr('common.cancel'));
    cancel.onclick = () => hidePanel('dialog');
    row.appendChild(cancel);
    if (status.hasPin) {
      const pinBtn = iconButton('', 'lock', tr('ui.appPIN'), tr('ui.unlockWithAppOnlyPIN'));
      pinBtn.onclick = () => pinUnlockDialog(status, onReady);
      row.appendChild(pinBtn);
    }
    const helloBtn = iconButton(
      'primary',
      'key',
      tr('ui.unlockWithHello'),
      tr('ui.unlockWithWindowsHello')
    );
    helloBtn.onclick = async () => {
      helloBtn.disabled = true;
      setIconLabel(helloBtn, 'key', tr('ui.verifying'));
      showToast(tr('ui.verifyingWithWindowsHello'));
      const res = await api.pwUnlockHello();
      if (res.ok) {
        hidePanel('dialog');
        onReady();
      } else {
        helloErrorToast(res);
        helloUnlockDialog(status, onReady, res);
      }
    };
    row.appendChild(helloBtn);
    body.appendChild(row);
  });
}

function pinUnlockDialog(status, onReady) {
  pinDialog(
    tr('ui.appPIN'),
    tr('ui.onePINForAllSitesNoNeedTo'),
    async (pin) => {
      const res = await api.pwUnlock(pin);
      if (res.ok) {
        hidePanel('dialog');
        /* One-time hint: an existing PIN vault on Windows can be
           migrated to Hello unlock from the password manager. */
        if (
          helloAvailable(status) &&
          !status.hasHello &&
          !localStorage.getItem('paradox-hello-hint')
        ) {
          localStorage.setItem('paradox-hello-hint', '1');
          showToast(tr('ui.helloUnlockCanBeEnabledInMenuPasswords'));
        }
        onReady();
      } else if (res.error === 'rate-limited') {
        showToast(tr('ui.tooManyAttemptsPleaseWaitABit'));
      } else showToast(tr('ui.incorrectPIN'));
    }
  );
}

/* Ensure the vault exists and is unlocked, prompting for Windows
   Hello or PIN setup/entry as needed. Calls onReady only when
   unlocked. */
async function ensureVaultUnlocked(onReady) {
  const status = await api.pwStatus();
  if (status.unlocked) {
    onReady();
    return;
  }
  if (!status.configured) {
    if (helloAvailable(status)) helloSetupDialog(onReady);
    else pinSetupDialog(onReady);
    return;
  }
  if (api.platform === 'win32' && status.hasHello) {
    helloUnlockDialog(status, onReady);
  } else {
    pinUnlockDialog(status, onReady);
  }
}

async function autofillLogin(tab) {
  const node = currentNode(tab);
  if (!tab || tab.mode !== 'normal' || !node || node.url === HOME) {
    showToast(tr('ui.normalModeOnly'));
    return;
  }
  let origin = null;
  try {
    origin = new URL(node.url).origin;
  } catch (_e) {
    /* ignore */
  }
  if (!origin) return;
  ensureVaultUnlocked(async () => {
    const matches = await api.pwMatching(origin);
    if (!matches || !matches.length) {
      showToast(tr('ui.noSavedPasswords'));
      return;
    }
    const fill = async (entryId) => {
      const res = await api.pwFill(tab.id, entryId);
      showToast(res.ok ? tr('ui.autofill') : tr('ui.noInputFields'));
    };
    if (matches.length === 1) {
      fill(matches[0].id);
      return;
    }
    openDialog(tr('ui.account'), (body) => {
      for (const m of matches) {
        const b = el(
          'button',
          'primary-wide',
          m.username || tr('ui.noUsername')
        );
        b.onclick = () => {
          hidePanel('dialog');
          fill(m.id);
        };
        body.appendChild(b);
      }
    });
  });
}

function openPasswordManager(errorRes, tab) {
  ensureVaultUnlocked(async () => {
    const entries = await api.pwList();
    const status = await api.pwStatus();
    openDialog(tr('common.passwords'), (body) => {
      helloErrorDetail(body, errorRes);
      const node = tab ? currentNode(tab) : null;
      if (tab && tab.mode === 'normal' && node && node.url !== HOME) {
        let origin = null;
        try {
          origin = new URL(node.url).origin;
        } catch (_e) {
          /* ignore */
        }
        if (origin) {
          const fillBtn = iconButton(
            'primary-wide',
            'key',
            tr('ui.autofillOnThisSite'),
            origin + tr('ui.autofillSignInInfo')
          );
          fillBtn.onclick = () => {
            hidePanel('dialog');
            autofillLogin(tab);
          };
          body.appendChild(fillBtn);
        }
      }
      if (
        api.platform === 'win32' &&
        !status.hasHello &&
        helloAvailable(status)
      ) {
        const b = iconButton(
          'primary-wide',
          'key',
          tr('ui.enableHelloUnlock'),
          tr('ui.allowUnlockingWithWindowsHello')
        );
        b.onclick = async () => {
          b.disabled = true;
          setIconLabel(b, 'key', tr('ui.verifying'));
          showToast(tr('ui.verifyingWithWindowsHello'));
          const res = await api.pwEnableHello();
          if (res.ok) {
            showToast(tr('ui.enableHelloUnlock'));
            openPasswordManager(null, tab);
          } else {
            helloErrorToast(res);
            openPasswordManager(res, tab);
          }
        };
        body.appendChild(b);
      }
      if (!status.hasPin) {
        const b = iconButton(
          'primary-wide',
          'lock',
          tr('ui.backupPIN'),
          tr('ui.setABackupAppOnlyPIN')
        );
        b.onclick = () => {
          pinDialog(
            tr('ui.backupPIN'),
            tr('ui.backupForWhenHelloIsUnavailableSeparateFrom'),
            async (pin) => {
              if (!/^\d{4,12}$/.test(pin)) {
                showToast(tr('ui.pinMustBe412Digits'));
                return;
              }
              const res = await api.pwAddPin(pin);
              if (res.ok) {
                showToast(tr('ui.setBackupPIN'));
                openPasswordManager(null, tab);
              } else showToast(tr('ui.couldnTSetPIN'));
            }
          );
        };
        body.appendChild(b);
      }
      if (!entries || !entries.length) {
        body.appendChild(el('div', '', tr('ui.noSavedPasswords')));
      }
      for (const entry of entries || []) {
        const row = el('div', 'pw-row');
        row.appendChild(el('span', '', entry.origin));
        row.appendChild(el('span', 'lib-url', entry.username));
        const del = iconButton('', 'trash', '', tr('common.delete'));
        del.onclick = async () => {
          await api.pwDelete(entry.id);
          openPasswordManager(null, tab);
        };
        row.appendChild(del);
        body.appendChild(row);
      }
      body.appendChild(el('label', '', 'URL'));
      const urlInput = document.createElement('input');
      urlInput.type = 'text';
      urlInput.placeholder = 'https://example.com/';
      body.appendChild(urlInput);
      body.appendChild(el('label', '', tr('ui.address')));
      const userInput = document.createElement('input');
      userInput.type = 'text';
      body.appendChild(userInput);
      body.appendChild(el('label', '', tr('common.passwords')));
      const pwInput = document.createElement('input');
      pwInput.type = 'password';
      body.appendChild(pwInput);
      const row = el('div', 'dialog-actions');
      const lock = iconButton('', 'lock', tr('ui.lock'), tr('ui.lockNow'));
      lock.onclick = async () => {
        await api.pwLock();
        hidePanel('dialog');
        showToast(tr('ui.lock'));
      };
      const add = iconButton('primary', 'plus', tr('common.add'), tr('ui.addManually'));
      add.onclick = async () => {
        let origin = null;
        try {
          origin = new URL(normalizeAddress(urlInput.value)).origin;
        } catch (_e) {
          /* ignore */
        }
        if (!origin || !pwInput.value) {
          showToast(tr('ui.urlAndPasswordRequired'));
          return;
        }
        await api.pwSave(origin, userInput.value.trim(), pwInput.value);
        pwInput.value = '';
        showToast(tr('common.save'));
        openPasswordManager(null, tab);
      };
      row.append(lock, add);
      body.appendChild(row);
    });
  });
}

/* A login form was submitted in a normal-mode tab: offer to save. */
function offerSaveCredential(offer) {
  const tab = tabById(offer.tabId);
  if (!tab || tab.mode !== 'normal') return;
  openDialog(tr('ui.saveLogin'), (body) => {
    body.appendChild(el('div', '', offer.origin));
    body.appendChild(el('div', 'lib-url', offer.username || ''));
    const row = el('div', 'dialog-actions');
    const no = iconButton('', 'x', tr('ui.donTSave'));
    no.onclick = () => hidePanel('dialog');
    const yes = iconButton('primary', 'check', tr('common.save'));
    yes.onclick = () => {
      hidePanel('dialog');
      ensureVaultUnlocked(async () => {
        const res = await api.pwSave(
          offer.origin,
          offer.username,
          offer.password
        );
        showToast(res.ok ? tr('ui.saveLogin.507e65') : tr('ui.canTSave'));
      });
    };
    row.append(no, yes);
    body.appendChild(row);
  });
}

function normalizeAddress(text) {
  const t = text.trim();
  if (!t) return null;
  if (/^https?:\/\//i.test(t)) return t;
  if (/^[^\s]+\.[^\s]{2,}(\/\S*)?$/.test(t)) return 'https://' + t;
  const s = state && state.settings ? state.settings : {};
  return L.searchUrl(s.searchEngine, s.searchCustomUrl, t);
}

/* ---------- address-bar / home-search suggestions ----------
   Local candidates (bookmarks, library, history) appear instantly;
   The chosen engine's search suggestions merge in after a short
   debounce (engines without a suggestion endpoint get local
   candidates only).
   Secret mode gets neither history-derived candidates nor remote
   suggestions (typed text never leaves the app there). The home
   search field shares this exact machinery and rules; only the
   input element and dropdown box differ (suggestInput/suggestBox). */

let suggestItems = [];
let suggestIndex = -1;
let suggestTimer = null;
let suggestSeq = 0;
let suggestTyped = '';
let suggestInput = null; // input the dropdown is attached to
let suggestBox = null; // its dropdown element

const SUGGEST_KIND_LABEL_KEYS = {
  bookmark: 'common.bookmarks',
  library: 'common.archive',
  history: 'common.history',
  search: 'common.search'
};

function localSuggestions(query) {
  const items = [];
  for (const bm of state.bookmarks) {
    items.push({ kind: 'bookmark', title: bm.title, url: bm.url });
  }
  for (const item of state.library) {
    items.push({
      kind: 'library',
      title: item.title || item.url,
      url: item.url,
      sub: [item.sectionPath, item.memo].filter(Boolean).join(' ')
    });
  }
  for (const tab of state.tabs) {
    if (tab.mode === 'secret') continue;
    for (const node of Object.values(tab.nodes)) {
      if (node.url === HOME) continue;
      items.push({
        kind: 'history',
        title: node.title || node.url,
        url: node.url
      });
    }
  }
  return L.suggestMatches(query, items, {
    includeHistory: state.mode !== 'secret',
    limit: 6
  });
}

function renderSuggest() {
  const box = suggestBox || $('#suggest');
  box.innerHTML = '';
  if (!suggestItems.length) {
    box.hidden = true;
    syncVisibility();
    return;
  }
  suggestItems.forEach((item, i) => {
    const row = el('div', 'suggest-item' + (i === suggestIndex ? ' on' : ''));
    const kind = el('span', 'suggest-kind');
    kind.title = SUGGEST_KIND_LABEL_KEYS[item.kind] ? tr(SUGGEST_KIND_LABEL_KEYS[item.kind]) : '';
    kind.appendChild(
      icon(
        {
          bookmark: 'star',
          library: 'book',
          history: 'clock',
          search: 'search'
        }[item.kind] || 'search'
      )
    );
    row.appendChild(kind);
    row.appendChild(el('span', 'suggest-title', item.title));
    if (item.url) {
      let shown = item.url;
      try {
        shown = decodeURI(shown);
      } catch (_e) {
        /* keep raw */
      }
      row.appendChild(el('span', 'suggest-url', shown));
    }
    row.addEventListener('mousedown', (e) => {
      e.preventDefault();
      pickSuggest(i);
    });
    row.addEventListener('mousemove', () => {
      if (suggestIndex !== i) {
        suggestIndex = i;
        renderSuggest();
      }
    });
    box.appendChild(row);
  });
  box.hidden = false;
  syncVisibility();
}

function hideSuggest() {
  suggestItems = [];
  suggestIndex = -1;
  clearTimeout(suggestTimer);
  for (const box of [$('#suggest'), $('#home-suggest')]) {
    if (box) box.hidden = true;
  }
}

function pickSuggest(index) {
  const item = suggestItems[index];
  const tab = activeTab();
  hideSuggest();
  if (!item || !tab) {
    syncVisibility();
    return;
  }
  const url = item.url || normalizeAddress(item.title);
  if (url) {
    if (item.kind === 'search') recordSearch(tab, item.title);
    navigateTab(tab, url);
    if (suggestInput) {
      if (suggestInput.id === 'home-search-input') suggestInput.value = '';
      suggestInput.blur();
    }
  }
  syncVisibility();
}

function updateSuggest(input, box) {
  const addr = input || $('#address');
  suggestInput = addr;
  suggestBox = box || $('#suggest');
  const query = addr.value.trim();
  suggestTyped = addr.value;
  suggestIndex = -1;
  clearTimeout(suggestTimer);
  if (!query) {
    hideSuggest();
    syncVisibility();
    return;
  }
  const local = localSuggestions(query);
  suggestItems = local;
  renderSuggest();
  if (state.mode === 'secret' || L.looksLikeUrl(query)) return;
  const engine = L.searchEngineById(settings().searchEngine);
  if (!engine.suggest) return; // local candidates only
  const seq = ++suggestSeq;
  suggestTimer = setTimeout(async () => {
    const remote = await api.suggest(query, engine.id).catch(() => []);
    if (seq !== suggestSeq) return;
    if (!suggestInput || suggestInput.value.trim() !== query) return;
    const searchItems = (remote || [])
      .filter((s) => s.toLowerCase() !== query.toLowerCase())
      .map((s) => ({ kind: 'search', title: s }));
    suggestItems = local.concat(searchItems).slice(0, 9);
    suggestIndex = -1;
    renderSuggest();
  }, 200);
}

function moveSuggest(delta) {
  if (!suggestItems.length) return;
  const addr = suggestInput || $('#address');
  suggestIndex += delta;
  if (suggestIndex >= suggestItems.length) suggestIndex = -1;
  if (suggestIndex < -1) suggestIndex = suggestItems.length - 1;
  addr.value =
    suggestIndex >= 0 ? suggestItems[suggestIndex].title : suggestTyped;
  renderSuggest();
}

/* ---------- history clearing ---------- */

function openClearHistoryDialog() {
  openDialog(tr('ui.clearHistory'), (body) => {
    const periods = [
      ['hour', tr('ui.lastHour')],
      ['today', tr('ui.today.574cd4')],
      ['all', tr('ui.allTime')]
    ];
    let period = 'hour';
    const periodRow = el('div', 'clear-periods');
    const periodBtns = periods.map(([value, label]) => {
      const b = el(
        'button',
        'clear-period' + (value === period ? ' on' : ''),
        label
      );
      b.onclick = () => {
        period = value;
        periodBtns.forEach((x) => x.classList.toggle('on', x === b));
      };
      periodRow.appendChild(b);
      return b;
    });
    body.appendChild(periodRow);
    const targets = [
      ['tree', 'tree', tr('common.tree'), true],
      ['history', 'clock', tr('ui.browsingHistory'), true],
      ['cache', 'grid', tr('ui.cache'), false],
      ['cookies', 'key', 'Cookie', false]
    ];
    const checks = {};
    for (const [key, iconName, label, on] of targets) {
      const row = el('label', 'clear-target');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = on;
      checks[key] = box;
      const lab = el('span', 'clear-target-label');
      setIconLabel(lab, iconName, label);
      row.append(box, lab);
      body.appendChild(row);
    }
    body.appendChild(el('div', 'clear-note', tr('ui.cacheAndCookiesAllTime')));
    const row = el('div', 'dialog-actions');
    const cancel = el('button', '', tr('common.cancel'));
    cancel.onclick = () => hidePanel('dialog');
    const del = iconButton('primary', 'trash', tr('common.delete'));
    del.onclick = async () => {
      const now = Date.now();
      const since =
        period === 'hour'
          ? now - 60 * 60 * 1000
          : period === 'today'
            ? new Date().setHours(0, 0, 0, 0)
            : 0;
      if (checks.tree.checked) {
        for (const tab of state.tabs) {
          L.clearTreeHistory(tab.nodes, tab.rootId, tab.currentNodeId, since);
        }
      }
      /* Every section's storage, plus each temp tab's. */
      const partitions = [];
      for (const mode of ['normal', 'secret']) {
        for (const sec of state.sections[mode] || []) {
          partitions.push(
            L.sectionPartition(mode, sec.id, L.cookieGroupOf(sec))
          );
        }
      }
      for (const tab of state.tabs) {
        if (tab.mode === 'temp') {
          partitions.push(L.partitionForTab(tab));
        }
      }
      await api.clearBrowsingData({
        partitions,
        cache: checks.cache.checked,
        cookies: checks.cookies.checked,
        history: checks.history.checked
      });
      /* Favicons are browsing-derived cache: they go with the
         history / cache deletion, persistent and session alike. */
      if (checks.history.checked || checks.cache.checked) {
        state.favicons = {};
        sessionFavicons.clear();
      }
      if (checks.history.checked) state.pageHistory = [];
      hidePanel('dialog');
      render();
      showToast(tr('ui.deleted'));
    };
    row.append(cancel, del);
    body.appendChild(row);
  });
}

/* Internal search-term data for suggestions, normal mode only.
   Not shown as a history list (that is page history above).
   Secret and temp searches are never recorded. */
function recordSearch(tab, rawText) {
  if (!tab || tab.mode !== 'normal') return;
  const q = String(rawText || '').trim();
  if (!q) return;
  if (L.looksLikeUrl(q)) return;
  if (!Array.isArray(state.searchHistory)) state.searchHistory = [];
  state.searchHistory = state.searchHistory.filter((h) => h.q !== q);
  state.searchHistory.unshift({ q, at: Date.now() });
  state.searchHistory = state.searchHistory.slice(0, 100);
  save();
}

/* Page history: pages opened in normal mode only (secret/temp
   never recorded). This is the only user-visible history list;
   search terms are kept separately as internal suggest data
   (state.searchHistory) and are not shown anywhere. */
function recordPageHistory(tab, url, title) {
  if (!tab || tab.mode !== 'normal') return;
  if (!url || url === HOME || !/^https?:\/\//i.test(url)) return;
  if (!Array.isArray(state.pageHistory)) state.pageHistory = [];
  state.pageHistory = state.pageHistory.filter((h) => h.url !== url);
  state.pageHistory.unshift({
    url,
    title: title || '',
    at: Date.now()
  });
  state.pageHistory = state.pageHistory.slice(0, 500);
}

function openPageHistoryDialog(tab) {
  openDialog(tr('common.history'), (body) => {
    const list = Array.isArray(state.pageHistory) ? state.pageHistory : [];
    if (!list.length) {
      body.appendChild(el('div', '', tr('ui.noHistory')));
      return;
    }
    for (const item of list) {
      const row = el('div', 'pw-row');
      const run = el('button', 'search-history-q', item.title || item.url);
      run.title = item.url;
      run.onclick = () => {
        hidePanel('dialog');
        const target =
          tab && tabById(tab.id) && tab.mode === 'normal' ? tab : activeTab();
        if (target) navigateTab(target, item.url);
      };
      row.appendChild(run);
      row.appendChild(el('span', 'lib-url', item.url));
      row.appendChild(el('span', 'lib-url', L.formatOpenedTime(item.at)));
      const del = iconButton('', 'trash', '', tr('ui.deleteThisHistoryEntry'));
      del.onclick = () => {
        state.pageHistory = state.pageHistory.filter((h) => h !== item);
        save();
        openPageHistoryDialog(tab);
      };
      row.appendChild(del);
      body.appendChild(row);
    }
    const row = el('div', 'dialog-actions');
    const clear = iconButton('', 'trash', tr('ui.deleteAll'), tr('ui.deleteAllHistory'));
    clear.onclick = () => {
      state.pageHistory = [];
      save();
      openPageHistoryDialog(tab);
    };
    row.appendChild(clear);
    body.appendChild(row);
  });
}

/* Shortcut settings: one primary combo per action, changeable
   here. While capturing, main-process dispatch is paused
   (api.setShortcuts capture flag) so the pressed combo reaches
   this dialog. A combo already used by another action is
   rejected with the conflicting action named. Fixed aliases
   (F5, Ctrl+K, Ctrl+N, Ctrl+1〜9 等) keep working. */
function openShortcutsDialog() {
  if (!state.shortcuts || typeof state.shortcuts !== 'object') {
    state.shortcuts = {};
  }
  const applyShortcuts = () => {
    if (api.setShortcuts) api.setShortcuts(state.shortcuts, false);
    save();
  };
  openDialog(tr('ui.shortcuts'), (body) => {
    body.appendChild(
      el(
        'div',
        'lib-url',
        tr('ui.clickChangeAndPressAKeyEscTo') +
          tr('ui.ctrl19SelectTabF5AndTab')
      )
    );
    const table = el('div', 'shortcut-list');
    const eff = L.effectiveShortcuts(state.shortcuts);
    const labels = {};
    for (const [action, labelKey] of L.SHORTCUT_ACTIONS) {
      labels[action] = tr(labelKey);
    }
    for (const [action, labelKey, defaultCombo] of L.SHORTCUT_ACTIONS) {
      const row = el('div', 'shortcut-row');
      const kbd = el('kbd', '', L.shortcutLabel(eff[action]));
      if (eff[action] !== defaultCombo) kbd.classList.add('changed');
      row.appendChild(kbd);
      row.appendChild(el('span', 'shortcut-label', tr(labelKey)));
      const change = el('button', 'shortcut-btn', tr('ui.change'));
      change.onclick = () => {
        change.textContent = tr('ui.pressAKey');
        change.disabled = true;
        if (api.setShortcuts) api.setShortcuts(state.shortcuts, true);
        const onKey = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (['Control', 'Meta', 'Alt', 'Shift'].includes(e.key)) return;
          document.removeEventListener('keydown', onKey, true);
          if (api.setShortcuts) {
            api.setShortcuts(state.shortcuts, false);
          }
          if (e.key === 'Escape') {
            openShortcutsDialog();
            return;
          }
          const combo = L.comboFromInput({
            key: e.key,
            code: e.code,
            control: e.ctrlKey,
            meta: e.metaKey,
            alt: e.altKey,
            shift: e.shiftKey
          });
          if (!combo) {
            openShortcutsDialog();
            return;
          }
          const conflict = L.shortcutConflict(state.shortcuts, action, combo);
          if (conflict) {
            showToast(
              L.shortcutLabel(combo) + tr('ui.conflictsWith') + labels[conflict] + tr('ui.text.2040d8')
            );
            openShortcutsDialog();
            return;
          }
          if (combo === defaultCombo) delete state.shortcuts[action];
          else state.shortcuts[action] = combo;
          applyShortcuts();
          openShortcutsDialog();
        };
        document.addEventListener('keydown', onKey, true);
      };
      row.appendChild(change);
      if (eff[action]) {
        /* Unbind entirely ('' override): e.g. giving plain
           Tab back to page / chrome focus traversal. The
           reset button then restores the default. */
        const disable = el(
          'button',
          'shortcut-btn',
          tr('ui.disableShortcut')
        );
        disable.onclick = () => {
          state.shortcuts[action] = '';
          applyShortcuts();
          openShortcutsDialog();
        };
        row.appendChild(disable);
      }
      if (eff[action] !== defaultCombo) {
        const reset = el('button', 'shortcut-btn', tr('ui.reset.d1dc42'));
        reset.title = tr('ui.resetToDefault') + L.shortcutLabel(defaultCombo) + tr('ui.text.dea5c0');
        reset.onclick = () => {
          delete state.shortcuts[action];
          applyShortcuts();
          openShortcutsDialog();
        };
        row.appendChild(reset);
      }
      table.appendChild(row);
    }
    body.appendChild(table);
    const row = el('div', 'dialog-actions');
    const allReset = el('button', '', tr('ui.resetAllToDefaults'));
    allReset.onclick = () => {
      state.shortcuts = {};
      applyShortcuts();
      openShortcutsDialog();
    };
    row.appendChild(allReset);
    body.appendChild(row);
  });
}

/* ---------- find in page / zoom / shortcut dispatch ---------- */

let findTabId = null;
function openFindBar() {
  const tab = activeTab();
  if (!tab || isHome(tab)) {
    showToast(tr('ui.canBeUsedOnPages'));
    return;
  }
  findTabId = tab.id;
  const bar = $('#findbar');
  bar.hidden = false;
  const input = $('#find-input');
  input.focus();
  input.select();
  if (input.value) runFind(true, false);
  syncVisibility();
}
function closeFindBar() {
  $('#findbar').hidden = true;
  $('#find-count').textContent = '';
  if (findTabId) api.viewFindStop(findTabId);
  findTabId = null;
  syncVisibility();
}
function runFind(forward, findNext) {
  const tab = activeTab();
  if (!tab || isHome(tab)) return;
  findTabId = tab.id;
  api.viewFind(tab.id, $('#find-input').value, { forward, findNext });
}

const ZOOM_STEPS = [
  0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3
];
const zoomByTab = new Map();
async function applyZoom(action) {
  const tab = activeTab();
  const key = tab ? tab.id : 'chrome';
  let factor = zoomByTab.get(key) || 1;
  if (action === 'zoom-reset') factor = 1;
  else if (action === 'zoom-in') {
    factor = ZOOM_STEPS.find((z) => z > factor + 0.001) || factor;
  } else {
    factor =
      [...ZOOM_STEPS].reverse().find((z) => z < factor - 0.001) || factor;
  }
  zoomByTab.set(key, factor);
  const pct = await api.viewZoom(tab && !isHome(tab) ? tab.id : null, factor);
  showToast(pct + '%');
}

function visibleTabs() {
  return state.tabs.filter(
    (t) =>
      t.mode === state.mode && t.sectionId === state.activeSection[state.mode]
  );
}

function handleShortcut(action) {
  const tab = activeTab();
  if (action === 'cross-toggle') toggleCrossHover(true);
  else if (action === 'teleporter-link') teleporterShortcut();
  else if (action.startsWith('cross-')) {
    const keys = {
      'cross-left': 'ArrowLeft',
      'cross-right': 'ArrowRight',
      'cross-up': 'ArrowUp',
      'cross-down': 'ArrowDown',
      'cross-enter': 'Enter',
      'cross-escape': 'Escape'
    };
    if (keys[action]) {
      /* Page-focus keys while a popup is open: cascade gets
         them when it is the open popup, else H&C family. */
      if (branchMenu) branchMenuKey(keys[action]);
      else crossHoverKey(keys[action]);
    }
  }
  else if (action === 'back') goBack();
  else if (action === 'forward') goForward();
  else if (action === 'new-tab') {
    let days = 3;
    if (state.mode === 'temp' && heldDigits !== '') {
      days = Number(heldDigits);
    }
    newTab(state.mode, state.activeSection[state.mode], null, days);
  } else if (action === 'user-css-toggle') {
    const s = settings();
    s.userCssEnabled = !s.userCssEnabled;
    applySettings();
    save();
    showToast(
      tr('ui.userCSSIsNow') + (s.userCssEnabled ? tr('ui.on') : tr('ui.off')) + tr('ui.text.0b962a')
    );
  } else if (action === 'secret-tab') {
    newTab('secret', state.activeSection.secret);
  } else if (action === 'close-tab') {
    if (tab) closeTab(tab.id);
  } else if (action === 'restore-tab') {
    const snap = closedTabs.pop();
    if (!snap) {
      showToast(tr('ui.nothingToRestore'));
      return;
    }
    if (
      !state.sections[snap.mode] ||
      !state.sections[snap.mode].some((x) => x.id === snap.sectionId)
    ) {
      snap.sectionId = 'main';
    }
    if (state.tabs.some((t) => t.id === snap.id)) snap.id = L.uid('tab');
    state.tabs.push(snap);
    extEvent('tab.created', snap.mode, snap.id, {
      tabId: snap.id, mode: snap.mode, sectionId: snap.sectionId
    });
    activateTab(snap.id);
  } else if (action === 'next-tab' || action === 'prev-tab') {
    const tabs = visibleTabs();
    if (tabs.length < 2) return;
    const i = tabs.findIndex((t) => t.id === state.activeTabId);
    const next =
      tabs[(i + (action === 'next-tab' ? 1 : -1) + tabs.length) % tabs.length];
    activateTab(next.id);
  } else if (/^tab-[1-9]$/.test(action)) {
    const tabs = visibleTabs();
    const n = Number(action.slice(4));
    const target = n === 9 ? tabs[tabs.length - 1] : tabs[n - 1];
    if (target) activateTab(target.id);
  } else if (action === 'address') {
    const addr = $('#address');
    addr.focus();
    addr.select();
  } else if (action === 'reload' || action === 'reload-hard') {
    if (tab && !isHome(tab)) {
      api.viewReload(tab.id, action === 'reload-hard');
    }
  } else if (action === 'bookmark') {
    if (tab && !isHome(tab)) toggleBookmark();
  } else if (action === 'find') {
    openFindBar();
  } else if (action === 'find-next' || action === 'find-prev') {
    if ($('#findbar').hidden) openFindBar();
    else runFind(action === 'find-next', true);
  } else if (action.startsWith('zoom-')) {
    applyZoom(action);
  }
}

/* ---------- events ---------- */

/* ---------- settings, AI feature, backgrounds (1.0.1) ---------- */

function settings() {
  if (!state.settings) state.settings = Ai.defaultSettings();
  return state.settings;
}

/* User CSS: a <style> element appended after the built-in
   stylesheet, so its rules win at equal specificity. It applies
   to ParadoX's own UI (this renderer) only, never to web pages.
   Broken CSS is simply ignored by the CSS parser, so it cannot
   stop the app from starting; Ctrl+Shift+U toggles it off even
   if it hides the settings UI, and --no-user-css skips it at
   launch (see main.js). */
function applyUserCss() {
  const s = settings();
  let styleEl = document.getElementById('paradox-user-css');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'paradox-user-css';
    document.head.appendChild(styleEl);
  }
  const css =
    s.userCssEnabled && !(api && api.noUserCss) ? s.userCss || '' : '';
  if (styleEl.textContent !== css) styleEl.textContent = css;
}

/* Apply theme + colour theme + user CSS + AI button visibility +
   backgrounds. Called on init and whenever a setting changes;
   cheap enough to run often. */
let userLanguagePackInfo = { dir: '', errors: [] };

/* Static index.html strings carry data-i18n* key attributes;
   dynamic UI calls tr() at render time. */
function applyStaticI18n() {
  document.querySelectorAll('[data-i18n]').forEach((elm) => {
    elm.textContent = tr(elm.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-title]').forEach((elm) => {
    elm.title = tr(elm.dataset.i18nTitle);
  });
  document.querySelectorAll('[data-i18n-aria-label]').forEach((elm) => {
    elm.setAttribute('aria-label', tr(elm.dataset.i18nAriaLabel));
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((elm) => {
    elm.placeholder = tr(elm.dataset.i18nPlaceholder);
  });
}

/* Register user Language Packs handed over by the main process
   (userData/languages/*.json). A pack whose code matches a
   built-in merges over it; invalid packs were already skipped
   in main and are only reported in settings. */
async function loadUserLanguagePacks() {
  if (!api.languagesList) return;
  try {
    const res = await api.languagesList();
    if (!res) return;
    userLanguagePackInfo = { dir: res.dir || '', errors: res.errors || [] };
    for (const entry of res.packs || []) {
      const clean = I18n.sanitizePack(entry.pack, entry.code);
      if (clean) I18n.registerPack(clean.code, clean.pack, { merge: true });
    }
  } catch (_e) {
    /* built-in packs still work */
  }
}

function applySettings() {
  const s = settings();
  /* 'auto' follows the OS locale (navigator.language mirrors
     it in Electron); the settings value itself stays 'auto'. */
  I18n.setSystemLocale(navigator.language);
  I18n.setLanguage(s.language || 'ja');
  document.documentElement.lang = I18n.getLanguage();
  applyStaticI18n();
  document.documentElement.dataset.theme = s.theme;
  document.documentElement.dataset.color = s.colorTheme || 'violet';
  /* UI style: 'pararel' enables the Chrome-like override layer
     in styles.css (scoped to html[data-ui="pararel"]); 'rainbow'
     enables the Rainbow Glass layer (html[data-ui="rainbow"]).
     The logo/wordmark is Pararel's in both UIs; only the surface
     styling differs. */
  const ui = s.uiStyle === 'rainbow' ? 'rainbow' : 'pararel';
  document.documentElement.dataset.ui = ui;
  document.documentElement.dataset.bgBlur =
    s.backgroundBlur === false ? 'off' : 'on';
  const homeMark = $('#home-logo-mark');
  if (homeMark) {
    if (!homeMark.src.endsWith('pararel-logo.png')) {
      homeMark.src = 'pararel-logo.png';
    }
    homeMark.alt = 'Pararel';
  }
  const homeLogo = $('#home-logo');
  if (homeLogo) homeLogo.textContent = 'Pararel';
  applyUserCss();
  const aiBtn = $('#btn-ai');
  if (aiBtn) aiBtn.hidden = !s.aiEnabled;
  const avatar = $('#ai-avatar');
  if (avatar) avatar.hidden = !s.aiAvatar;
  applyBackgrounds();
  /* UI switch re-routes open popups (overlay mirror vs shrink). */
  if (state) syncVisibility();
}

/* --- background images: tab bar (#chrome) and home (#home) ---
   Each target has two stacked layers that crossfade (opacity only).
   Slideshow advances on a timer with the configured interval. */
const bgRuntime = {
  chrome: { index: -1, timer: null, layer: 0, signature: '' },
  home: { index: -1, timer: null, layer: 0, signature: '' }
};
const bgDataCache = new Map(); // image id -> data URL

async function bgDataUrl(id) {
  if (bgDataCache.has(id)) return bgDataCache.get(id);
  const url = await api.bgData(id);
  if (url) bgDataCache.set(id, url);
  return url;
}

async function showBgImage(target, index) {
  const cfg = settings().backgrounds[target];
  const rt = bgRuntime[target];
  const host = document.getElementById(
    target === 'chrome' ? 'chrome-bg' : 'home-bg'
  );
  if (!host || !cfg.images.length) return;
  const img = cfg.images[index % cfg.images.length];
  const url = await bgDataUrl(img.id);
  if (!url) return;
  const layers = host.querySelectorAll('.bg-layer');
  const next = layers[1 - rt.layer];
  const prev = layers[rt.layer];
  next.style.backgroundImage = 'url("' + url + '")';
  next.classList.add('on');
  prev.classList.remove('on');
  rt.layer = 1 - rt.layer;
  rt.index = index % cfg.images.length;
}

function applyBackgrounds() {
  for (const target of Ai.BG_TARGETS) {
    const cfg = settings().backgrounds[target];
    const rt = bgRuntime[target];
    const signature = JSON.stringify(cfg);
    if (signature === rt.signature) continue;
    rt.signature = signature;
    clearInterval(rt.timer);
    rt.timer = null;
    rt.index = -1;
    const host = document.getElementById(
      target === 'chrome' ? 'chrome-bg' : 'home-bg'
    );
    if (host) {
      host.classList.toggle('active', cfg.mode !== 'default');
      if (cfg.mode === 'default') {
        host.querySelectorAll('.bg-layer').forEach((l) => {
          l.classList.remove('on');
          l.style.backgroundImage = '';
        });
      }
    }
    document.body.classList.toggle(
      'has-home-bg',
      settings().backgrounds.home.mode !== 'default'
    );
    if (cfg.mode === 'default' || !cfg.images.length) continue;
    showBgImage(target, 0);
    if (cfg.mode === 'slideshow' && cfg.images.length > 1) {
      rt.timer = setInterval(() => {
        showBgImage(target, Ai.nextSlideIndex(rt.index, cfg.images.length));
      }, cfg.intervalSec * 1000);
    }
  }
}

/* --- small building blocks shared by settings + onboarding --- */

function segmentControl(options, value, onPick) {
  const wrap = el('div', 'seg-control');
  for (const [val, label] of options) {
    const b = el('button', 'seg-btn' + (val === value ? ' on' : ''), label);
    b.type = 'button';
    b.onclick = () => {
      wrap
        .querySelectorAll('.seg-btn')
        .forEach((x) => x.classList.toggle('on', x === b));
      onPick(val);
    };
    wrap.appendChild(b);
  }
  return wrap;
}

function settingRow(labelText, control) {
  const row = el('div', 'setting-row');
  row.appendChild(el('span', 'setting-label', labelText));
  row.appendChild(control);
  return row;
}

function providerSelect(value, onChange) {
  const sel = document.createElement('select');
  for (const [id, meta] of Object.entries(Ai.AI_PROVIDERS)) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = tr(meta.labelKey);
    if (id === value) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.onchange = () => onChange(sel.value);
  return sel;
}

/* API key entry for one provider. The key itself is only ever sent
   to the main process (encrypted there); the field starts empty and
   shows whether a key is already saved. */
function apiKeyRow(provider, status, onSaved) {
  const wrap = el('div', 'api-key-row');
  const input = document.createElement('input');
  input.type = 'password';
  input.autocomplete = 'off';
  input.placeholder =
    status && status.keys[provider]
      ? tr('ui.savedEnterOnlyToChange')
      : tr('ui.apiKey');
  const saveBtn = el('button', 'primary', tr('common.save'));
  saveBtn.type = 'button';
  saveBtn.onclick = async () => {
    const key = input.value.trim();
    if (!key) return;
    const res = await api.aiSetKey(provider, key);
    input.value = '';
    if (res && res.ok) {
      showToast(tr('ui.apiKeySaved'));
      if (onSaved) onSaved();
    } else {
      showToast(tr('ui.couldnTSaveTheAPIKey'));
    }
  };
  wrap.append(input, saveBtn);
  if (status && status.keys[provider]) {
    const del = el('button', '', tr('common.delete'));
    del.type = 'button';
    del.onclick = async () => {
      await api.aiClearKey(provider);
      showToast(tr('ui.apiKeyDeleted'));
      if (onSaved) onSaved();
    };
    wrap.appendChild(del);
  }
  return wrap;
}

function aiSettingsFields(body, status, rerender) {
  const s = settings();
  const enableCheck = document.createElement('input');
  enableCheck.type = 'checkbox';
  enableCheck.checked = s.aiEnabled;
  enableCheck.onchange = () => {
    s.aiEnabled = enableCheck.checked;
    applySettings();
    save();
    rerender();
  };
  body.appendChild(settingRow(tr('ui.useAIFeatures'), enableCheck));
  if (!s.aiEnabled) return;
  body.appendChild(
    settingRow(
      tr('ui.service'),
      providerSelect(s.aiProvider, (v) => {
        s.aiProvider = v;
        save();
        rerender();
      })
    )
  );
  const model = document.createElement('input');
  model.type = 'text';
  model.value = s.aiModel;
  model.placeholder = Ai.AI_PROVIDERS[s.aiProvider].defaultModel || tr('ui.modelName');
  model.onchange = () => {
    s.aiModel = model.value.trim();
    save();
  };
  body.appendChild(settingRow(tr('ui.model'), model));
  if (s.aiProvider === 'muse') {
    const endpoint = document.createElement('input');
    endpoint.type = 'text';
    endpoint.value = s.aiEndpoint;
    endpoint.placeholder = 'https://…/v1/chat/completions';
    endpoint.onchange = () => {
      s.aiEndpoint = endpoint.value.trim();
      save();
    };
    body.appendChild(settingRow(tr('ui.endpoint'), endpoint));
    body.appendChild(
      el(
        'div',
        'setting-note',
        tr('ui.museConnectsUsingAnOpenAICompatibleEndpointURL')
      )
    );
  }
  body.appendChild(
    settingRow(tr('ui.apiKey'), apiKeyRow(s.aiProvider, status, rerender))
  );
  const avatarCheck = document.createElement('input');
  avatarCheck.type = 'checkbox';
  avatarCheck.checked = s.aiAvatar;
  avatarCheck.onchange = () => {
    s.aiAvatar = avatarCheck.checked;
    applySettings();
    save();
  };
  body.appendChild(settingRow(tr('ui.avatarForAIFeatures'), avatarCheck));
}

let bgPresetsCache = null;
async function bgPresets() {
  if (bgPresetsCache) return bgPresetsCache;
  try {
    bgPresetsCache = (await api.bgPresets()) || [];
  } catch (_e) {
    bgPresetsCache = [];
  }
  return bgPresetsCache;
}

/* Preset picker: bundled images from src/renderer/backgrounds/
   (scanned by the main process) as a thumbnail grid, plus a
   "no background" tile. Picking a preset in image mode replaces
   the current image; in slideshow mode it toggles the preset in
   and out of the rotation. */
function backgroundPresetGrid(body, target, rerender) {
  const cfg = settings().backgrounds[target];
  const wrap = el('div', 'bg-presets');
  wrap.appendChild(el('div', 'setting-subhead', tr('ui.presetBackgrounds')));
  const grid = el('div', 'bg-preset-grid');
  const none = el(
    'button',
    'bg-preset bg-preset-none' + (cfg.mode === 'default' ? ' on' : '')
  );
  none.type = 'button';
  none.appendChild(el('span', 'bg-preset-none-mark', '∅'));
  none.appendChild(el('span', 'bg-preset-name', tr('ui.noBackground')));
  none.onclick = () => {
    cfg.mode = 'default';
    applySettings();
    save();
    rerender();
  };
  grid.appendChild(none);
  wrap.appendChild(grid);
  body.appendChild(wrap);
  bgPresets().then((presets) => {
    for (const preset of presets) {
      const selected =
        cfg.mode !== 'default' &&
        cfg.images.some((i) => i.id === preset.id);
      const tile = el('button', 'bg-preset' + (selected ? ' on' : ''));
      tile.type = 'button';
      tile.title = preset.name;
      const thumb = document.createElement('img');
      thumb.alt = '';
      bgDataUrl(preset.id).then((url) => {
        if (url) thumb.src = url;
      });
      tile.appendChild(thumb);
      tile.appendChild(el('span', 'bg-preset-name', preset.name));
      tile.onclick = () => {
        if (cfg.mode === 'slideshow') {
          const at = cfg.images.findIndex((i) => i.id === preset.id);
          if (at >= 0) cfg.images.splice(at, 1);
          else cfg.images.push({ id: preset.id, name: preset.name });
          if (!cfg.images.length) cfg.mode = 'default';
          else if (cfg.images.length === 1) cfg.mode = 'image';
        } else {
          cfg.images = [{ id: preset.id, name: preset.name }];
          cfg.mode = 'image';
        }
        applySettings();
        save();
        rerender();
      };
      grid.appendChild(tile);
    }
  });
}

function backgroundFields(body, target, label, rerender) {
  const cfg = settings().backgrounds[target];
  body.appendChild(el('div', 'setting-head', label));
  body.appendChild(
    settingRow(
      tr('ui.display'),
      segmentControl(
        [
          ['default', tr('ui.default')],
          ['image', tr('ui.image')],
          ['slideshow', tr('ui.slideshow')]
        ],
        cfg.mode,
        (v) => {
          cfg.mode = v;
          applySettings();
          save();
          rerender();
        }
      )
    )
  );
  backgroundPresetGrid(body, target, rerender);
  const addOwn = el('button', 'bg-add-own', tr('ui.addYourOwnImage'));
  addOwn.onclick = () => pickBackgroundImages(target, rerender);
  body.appendChild(addOwn);
  if (cfg.mode === 'default' || !cfg.images.length) return;
  const list = el('div', 'bg-list');
  cfg.images.forEach((img, i) => {
    const row = el('div', 'bg-item');
    const thumb = document.createElement('img');
    thumb.alt = '';
    bgDataUrl(img.id).then((url) => {
      if (url) thumb.src = url;
    });
    row.appendChild(thumb);
    row.appendChild(el('span', 'bg-name', img.name));
    const del = el('button', '', '×');
    del.title = tr('ui.removeThisImage');
    del.onclick = () => {
      cfg.images.splice(i, 1);
      if (!cfg.images.length) cfg.mode = 'default';
      else if (cfg.mode === 'slideshow' && cfg.images.length === 1) {
        cfg.mode = 'image';
      }
      applySettings();
      save();
      rerender();
    };
    row.appendChild(del);
    list.appendChild(row);
  });
  body.appendChild(list);
  if (cfg.mode === 'slideshow') {
    const interval = document.createElement('input');
    interval.type = 'number';
    interval.min = '3';
    interval.max = '3600';
    interval.value = String(cfg.intervalSec);
    interval.onchange = () => {
      cfg.intervalSec = Math.max(
        3,
        Math.min(3600, Number(interval.value) || 30)
      );
      interval.value = String(cfg.intervalSec);
      applySettings();
      save();
    };
    const wrap = el('span', 'interval-wrap');
    wrap.append(interval, el('span', '', tr('ui.sec')));
    body.appendChild(settingRow(tr('ui.switchingInterval'), wrap));
  }
}

async function pickBackgroundImages(target, rerender) {
  const picked = await api.bgPick();
  if (!picked || !picked.length) return;
  const cfg = settings().backgrounds[target];
  if (cfg.mode === 'slideshow') {
    for (const img of picked) {
      if (!cfg.images.some((i) => i.id === img.id)) cfg.images.push(img);
    }
  } else {
    /* Single-image (or default): the picked image(s) replace
       whatever was there, preset included. */
    cfg.images = picked.slice();
    cfg.mode = cfg.images.length > 1 ? 'slideshow' : 'image';
  }
  applySettings();
  save();
  rerender();
}

/* ---------- ParadoX-to-ParadoX sync ----------
   Self-hosted sync server; payload is encrypted in the main
   process with the user's passphrase, so the server only ever
   holds ciphertext. Bookmarks / library / settings / sections
   (normal+temp) / widgets / tile order / shortcuts / normal
   search history sync; password vault, cookies and
   secret/temp data never do (logic.extractSyncData). */
let syncStatusCache = null;
let syncTimer = null;
let lastSyncedHash = null;
let syncRunning = false;

function syncDataHash(data) {
  const copy = Object.assign({}, data);
  delete copy.updatedAt;
  return JSON.stringify(copy);
}

async function refreshSyncStatus() {
  try {
    syncStatusCache = await api.syncStatus();
  } catch (_e) {
    syncStatusCache = null;
  }
  return syncStatusCache;
}

function scheduleAutoSync() {
  if (!syncStatusCache || !syncStatusCache.enabled) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    runSync(false);
  }, 5000);
}

async function runSync(manual) {
  if (syncRunning) return null;
  const status = syncStatusCache || (await refreshSyncStatus());
  if (!status || !status.enabled) return null;
  const data = L.extractSyncData(state);
  const hash = syncDataHash(data);
  if (!manual && hash === lastSyncedHash) return null;
  syncRunning = true;
  try {
    const res = await api.syncNow(data);
    if (res && res.status) syncStatusCache = res.status;
    if (!res || !res.ok) {
      if (manual) {
        showToast(tr('ui.syncFailed') + ((res && res.error) || tr('ui.unknownError')));
      }
      return res;
    }
    if (res.merged) {
      L.applySyncData(state, res.merged);
      state.settings = Ai.normalizeSettings(state.settings);
      if (api.setShortcuts) api.setShortcuts(state.shortcuts, false);
      applySettings();
      lastSyncedHash = syncDataHash(L.extractSyncData(state));
      save();
      render();
    }
    if (manual) showToast(tr('ui.synced'));
    return res;
  } catch (_e) {
    if (manual) showToast(tr('ui.syncFailed.252481'));
    return null;
  } finally {
    syncRunning = false;
  }
}

function syncSettingsFields(body, rerender) {
  const status = syncStatusCache || {};
  const url = document.createElement('input');
  url.type = 'text';
  url.value = status.serverUrl || '';
  url.placeholder = 'https://example.com/paradox-sync';
  body.appendChild(settingRow(tr('ui.serverURL'), url));
  const token = document.createElement('input');
  token.type = 'password';
  token.placeholder = status.hasToken
    ? tr('ui.alreadySetEnterOnlyToChange')
    : tr('ui.token');
  body.appendChild(settingRow(tr('ui.token'), token));
  const pass = document.createElement('input');
  pass.type = 'password';
  pass.placeholder = status.hasPassphrase
    ? tr('ui.alreadySetEnterOnlyToChange')
    : tr('ui.passphrase');
  body.appendChild(settingRow(tr('ui.syncPassphrase'), pass));
  body.appendChild(
    el(
      'div',
      'setting-note',
      tr('ui.bookmarksArchiveSettingsSectionsAndWidgetsAre') +
        tr('ui.encryptedWithYourSyncPassphraseAndSyncedThrough') +
        tr('ui.thisIsSeparateFromYourPasswordVaultPIN') +
        tr('ui.passwordVaultCookieAndIncognitoTemporaryMode') +
        tr('ui.dataIsNotSynced')
    )
  );
  const enableCheck = document.createElement('input');
  enableCheck.type = 'checkbox';
  enableCheck.checked = status.enabled === true;
  body.appendChild(settingRow(tr('ui.useSync'), enableCheck));
  const statusLine = el(
    'div',
    'setting-note',
    status.lastError
      ? tr('ui.error') + status.lastError
      : status.lastSyncAt
        ? tr('ui.lastSynced') + new Date(status.lastSyncAt).toLocaleString(I18n.getLanguage())
        : tr('ui.notSyncedYet')
  );
  body.appendChild(statusLine);
  /* Per-section sync: only ON sections enter sync data.
     Cookies, login state and secrets never sync. */
  body.appendChild(el('h4', '', tr('inheritance.syncSections')));
  body.appendChild(
    el('div', 'setting-note', tr('inheritance.syncSecretsNote'))
  );
  for (const mode of ['normal', 'temp']) {
    for (const { section: sec, depth } of L.sectionTreeRows(
      state.sections[mode] || []
    )) {
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = L.sectionSyncEnabled(sec);
      check.onchange = () => {
        setSectionSyncEnabled(mode, sec, check.checked);
        rerender();
      };
      const label =
        (mode === 'temp' ? tr('mode.temp') + ' · ' : '') +
        '　'.repeat(depth) +
        sectionDisplayName(sec);
      body.appendChild(settingRow(label, check));
    }
  }
  const actions = el('div', 'dialog-actions');
  const saveBtn = el('button', 'primary', tr('common.save'));
  saveBtn.onclick = async () => {
    const res = await api
      .syncConfigure({
        serverUrl: url.value,
        token: token.value,
        passphrase: pass.value,
        enabled: enableCheck.checked
      })
      .catch(() => null);
    if (!res || !res.ok) {
      showToast(
        tr('ui.couldnTSaveSyncSettings') + ((res && res.error) || tr('ui.unknownError'))
      );
      return;
    }
    syncStatusCache = res.status;
    showToast(tr('ui.syncSettingsSaved'));
    rerender();
    if (syncStatusCache.enabled) runSync(false);
  };
  const nowBtn = el('button', '', tr('ui.syncNow'));
  nowBtn.disabled = status.enabled !== true;
  nowBtn.onclick = async () => {
    nowBtn.disabled = true;
    await runSync(true);
    await refreshSyncStatus();
    await refreshUpdateStatus();
    rerender();
  };
  actions.appendChild(saveBtn);
  actions.appendChild(nowBtn);
  body.appendChild(actions);
}

/* ---------- update check (separate from sync) ---------- */
let updateStatusCache = null;
async function refreshUpdateStatus() {
  try {
    updateStatusCache = await api.updateStatus();
  } catch (_e) {
    updateStatusCache = null;
  }
  return updateStatusCache;
}
async function checkUpdate(manual) {
  const status = updateStatusCache || (await refreshUpdateStatus());
  if (!status || !status.serverUrl) {
    if (manual) showToast(tr('ui.updateServerNotSet'));
    return null;
  }
  const res = await api.updateCheck().catch(() => null);
  if (!res || !res.ok) {
    if (manual) showToast(tr('ui.updateCheckFailed') + ((res && res.error) || tr('common.unknown')));
    return res;
  }
  if (res.update) {
    showToast(tr('ui.newVersion') + res.update.version + tr('ui.isAvailableSettingsAdvancedUpdates'));
  } else if (manual) {
    showToast(tr('ui.youReUpToDate') + status.version + tr('common.closeParen'));
  }
  return res;
}
function updateSettingsFields(body, rerender) {
  const status = updateStatusCache || {};
  const url = document.createElement('input');
  url.type = 'text';
  url.value = status.serverUrl || '';
  url.placeholder = 'https://example.com/paradox-sync';
  body.appendChild(settingRow(tr('ui.updateServerURL'), url));
  body.appendChild(
    el(
      'div',
      'setting-note',
      tr('ui.youCanUseUpdateChecksEvenWithoutSetting') +
        tr('ui.downloadedFilesAreVerifiedWithSHA256Before') +
        tr('ui.currentVersion') +
        (status.version || '')
    )
  );
  const actions = el('div', 'dialog-actions');
  const saveBtn = el('button', 'primary', tr('common.save'));
  saveBtn.onclick = async () => {
    const res = await api
      .updateConfigure({ serverUrl: url.value })
      .catch(() => null);
    if (!res || !res.ok) {
      showToast(tr('ui.couldnTSave') + ((res && res.error) || tr('common.unknown')));
      return;
    }
    await refreshUpdateStatus();
    showToast(tr('ui.updateServerSaved'));
    rerender();
  };
  const checkBtn = el('button', '', tr('ui.checkForUpdates'));
  checkBtn.onclick = async () => {
    checkBtn.disabled = true;
    const res = await checkUpdate(true);
    await refreshUpdateStatus();
    if (res && res.ok && res.update && res.update.file) {
      const dl = el(
        'button',
        'primary',
        res.update.version + tr('ui.download')
      );
      dl.onclick = async () => {
        dl.disabled = true;
        const r = await api.updateDownload().catch(() => null);
        showToast(
          r && r.ok
            ? tr('ui.downloadComplete.8401d8') + r.guide
            : tr('ui.failed.920103') + ((r && r.error) || tr('common.unknown'))
        );
      };
      actions.appendChild(dl);
      if (status.applySupported) {
        const apply = el(
          'button',
          'primary',
          tr('ui.updateApplyRestart')
        );
        apply.onclick = async () => {
          apply.disabled = true;
          showToast(tr('ui.updateApplying'));
          const r = await api.updateApply().catch(() => null);
          if (!r || !r.ok) {
            apply.disabled = false;
            showToast(
              tr('ui.failed.920103') +
                ((r && r.error) || tr('common.unknown'))
            );
          }
        };
        actions.appendChild(apply);
      }
    }
    checkBtn.disabled = false;
  };
  actions.appendChild(saveBtn);
  actions.appendChild(checkBtn);
  if (status.backupVersion) {
    const rollback = el(
      'button',
      '',
      tr('ui.updateRollbackTo') + status.backupVersion
    );
    rollback.onclick = async () => {
      rollback.disabled = true;
      const r = await api.updateRollback().catch(() => null);
      if (!r || !r.ok) {
        rollback.disabled = false;
        showToast(
          tr('ui.failed.920103') + ((r && r.error) || tr('common.unknown'))
        );
      }
    };
    actions.appendChild(rollback);
  }
  body.appendChild(actions);
  if (status.applySupported) {
    body.appendChild(
      el('div', 'setting-note', tr('ui.updateRollbackNote'))
    );
  }
  if (status.lastError) {
    body.appendChild(el('div', 'setting-note', tr('ui.error') + status.lastError));
  }
}

async function openSettings() {
  const body = $('#settings-body');
  body.innerHTML = '';
  body.appendChild(el('div', 'setting-note', tr('ui.loading')));
  showPanel('settings-panel');
  const status = await api.aiStatus().catch(() => null);
  await refreshSyncStatus();
  const rerender = () => {
    openSettingsBody(status);
  };
  openSettingsBody(status, rerender);
}

/* Colour theme picker: swatch cards, applied the moment one is
   picked. Independent of the light/dark choice above it. */
function colorThemePicker() {
  const s = settings();
  const grid = el('div', 'color-theme-grid');
  for (const theme of Ai.COLOR_THEMES) {
    const btn = el(
      'button',
      'color-theme-btn' + (s.colorTheme === theme.id ? ' on' : '')
    );
    btn.type = 'button';
    btn.setAttribute(
      'aria-pressed',
      s.colorTheme === theme.id ? 'true' : 'false'
    );
    btn.appendChild(el('span', 'color-swatch color-swatch-' + theme.id));
    btn.appendChild(el('span', '', tr(theme.labelKey)));
    btn.onclick = () => {
      s.colorTheme = theme.id;
      grid
        .querySelectorAll('.color-theme-btn')
        .forEach((x) => x.classList.toggle('on', x === btn));
      applySettings();
      save();
    };
    grid.appendChild(btn);
  }
  return grid;
}

function userCssSample() {
  return [
  tr('ui.appliesOnlyToParadoXSOwnUINot'),
  '#chrome { border-radius: 0 0 18px 18px; }',
  '.tab { border-radius: 10px 10px 0 0; }',
  '#home-logo { letter-spacing: .04em; }',
  tr('ui.overridingTheColorVariablesChangesTheOverallColor'),
    '/* :root { --accent-rgb: 16,185,129; } */'
  ].join('\n');
}

/* User CSS editor (advanced settings). Typing applies live and
   saves; a file can be imported instead. Broken CSS is ignored
   by the parser, and Ctrl+Shift+U / --no-user-css turn it off
   even if it hides this panel. */
function userCssFields(body, rerender) {
  const s = settings();
  const enableCheck = document.createElement('input');
  enableCheck.type = 'checkbox';
  enableCheck.checked = s.userCssEnabled === true;
  enableCheck.onchange = () => {
    s.userCssEnabled = enableCheck.checked;
    applySettings();
    save();
  };
  body.appendChild(settingRow(tr('ui.useUserCSS'), enableCheck));
  body.appendChild(
    el(
      'div',
      'setting-note',
      tr('ui.overridesOnlyParadoXSOwnUIToolbarTiles') +
        tr('ui.itDoesnTApplyToWebPagesInvalid') +
        tr('ui.ifTheUIBecomesInvisibleTurnItOff')
    )
  );
  if (api && api.noUserCss) {
    body.appendChild(
      el(
        'div',
        'setting-note',
        tr('ui.userCSSIsnTAppliedRightNowBecause')
      )
    );
  }
  const area = document.createElement('textarea');
  area.className = 'user-css-input';
  area.spellcheck = false;
  area.placeholder = userCssSample();
  area.value = s.userCss || '';
  let saveTimer = null;
  area.oninput = () => {
    s.userCss = area.value.slice(0, Ai.USER_CSS_MAX);
    if (area.value.length > Ai.USER_CSS_MAX) area.value = s.userCss;
    applySettings();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 400);
  };
  body.appendChild(area);
  const actions = el('div', 'user-css-actions');
  const fileBtn = el('button', '', tr('ui.chooseACSSFile'));
  fileBtn.type = 'button';
  fileBtn.onclick = async () => {
    if (!api.cssPick) return;
    const picked = await api.cssPick().catch(() => null);
    if (!picked) return;
    if (picked.error) {
      showToast(picked.error);
      return;
    }
    s.userCss = String(picked.css || '').slice(0, Ai.USER_CSS_MAX);
    s.userCssEnabled = true;
    applySettings();
    save();
    showToast(tr('ui.loadedUserCSS') + picked.name + tr('common.closeParen'));
    rerender();
  };
  const sampleBtn = el('button', '', tr('ui.insertSample'));
  sampleBtn.type = 'button';
  sampleBtn.onclick = () => {
    s.userCss = userCssSample();
    s.userCssEnabled = true;
    applySettings();
    save();
    rerender();
  };
  const clearBtn = el('button', '', tr('common.delete'));
  clearBtn.type = 'button';
  clearBtn.onclick = () => {
    s.userCss = '';
    s.userCssEnabled = false;
    applySettings();
    save();
    showToast(tr('ui.userCSSDeleted'));
    rerender();
  };
  actions.append(fileBtn, sampleBtn, clearBtn);
  body.appendChild(actions);
}

/* Advanced settings stay folded away so the everyday settings
   screen stays short; the open/closed choice lasts the session. */
let advancedSettingsOpen = false;

function openSettingsBody(status, rerender) {
  rerender = rerender || (() => openSettingsBody(status));
  const body = $('#settings-body');
  body.innerHTML = '';
  const s = settings();
  const watchSplash = el(
    'button',
    'primary-wide watch-splash-btn',
    tr('ui.watchStartupAnimation')
  );
  watchSplash.type = 'button';
  watchSplash.onclick = () => {
    hidePanel('settings-panel');
    playSplash(() => showPanel('settings-panel'));
  };
  body.appendChild(watchSplash);
  const watchTutorial = el(
    'button',
    'primary-wide watch-splash-btn',
    tr('firstTutorial.watch')
  );
  watchTutorial.type = 'button';
  watchTutorial.onclick = () => {
    hidePanel('settings-panel');
    openFirstTutorial(() => showPanel('settings-panel'));
  };
  body.appendChild(watchTutorial);

  body.appendChild(el('div', 'setting-head', tr('settings.language')));
  body.appendChild(
    settingRow(
      tr('settings.language'),
      editSelect(
        [
          ['auto', tr('settings.languageAuto')],
          ...I18n.availableLanguages().map((l) => [l.code, l.nativeLabel])
        ],
        s.language || 'ja',
        (v) => {
          s.language = v;
          applySettings();
          save();
          closeBranchMenu();
          closeMiniTree();
          closeCrossHover({ restoreFocus: false });
          render();
          if (!$('#menu-panel').hidden) renderMenu();
          if (!$('#section-panel').hidden) renderSectionPanel(true);
          rerender();
        }
      )
    )
  );
  body.appendChild(el('div', 'setting-note', tr('settings.languageNote')));
  body.appendChild(
    el('div', 'setting-note', tr('settings.languageUserPacks'))
  );
  body.appendChild(
    el(
      'div',
      'setting-note',
      tr('settings.languageUserPacksNote', {
        path: userLanguagePackInfo.dir || 'languages'
      })
    )
  );
  if (userLanguagePackInfo.errors.length) {
    body.appendChild(
      el(
        'div',
        'setting-note',
        tr('settings.languageInvalidPacks', {
          files: userLanguagePackInfo.errors.join(', ')
        })
      )
    );
  }
  const langActions = el('div', 'user-css-actions');
  const langBtn = (labelKey, fn) => {
    const b = el('button', '', tr(labelKey));
    b.type = 'button';
    b.onclick = fn;
    langActions.appendChild(b);
    return b;
  };
  langBtn('settings.languageOpenFolder', async () => {
    if (api.languagesOpenFolder) await api.languagesOpenFolder().catch(() => {});
  });
  langBtn('settings.languageImport', async () => {
    if (!api.languagesImport) return;
    const res = await api.languagesImport().catch(() => null);
    if (!res || res.canceled) return;
    if (!res.ok) {
      showToast(tr('settings.languageImportFailed'));
      return;
    }
    await loadUserLanguagePacks();
    applySettings();
    showToast(tr('settings.languageImported', { name: res.name || res.code }));
    rerender();
  });
  langBtn('settings.languageCreateSample', async () => {
    if (!api.languagesCreateSample) return;
    const res = await api.languagesCreateSample().catch(() => null);
    if (res && res.ok) {
      await loadUserLanguagePacks();
      showToast(
        tr('settings.languageSampleCreated', { path: res.path || '' })
      );
      rerender();
    }
  });
  langBtn('settings.languageReload', async () => {
    await loadUserLanguagePacks();
    applySettings();
    render();
    rerender();
  });
  body.appendChild(langActions);
  body.appendChild(el('div', 'setting-head', tr('common.theme')));
  body.appendChild(
    settingRow(
      'UI',
      segmentControl(
        [
          ['pararel', 'Pararel UI'],
          ['rainbow', 'Rainbow Glass']
        ],
        s.uiStyle || 'pararel',
        (v) => {
          s.uiStyle = v;
          applySettings();
          save();
          renderChrome();
        }
      )
    )
  );
  body.appendChild(
    el(
      'div',
      'setting-note',
      tr('ui.pararelUIHasAChromeLikeLookWhile')
    )
  );
  body.appendChild(
    settingRow(
      tr('ui.lightDark'),
      segmentControl(
        [
          ['light', tr('ui.light')],
          ['dark', tr('ui.dark')]
        ],
        s.theme,
        (v) => {
          s.theme = v;
          applySettings();
          save();
        }
      )
    )
  );
  body.appendChild(el('div', 'setting-note', tr('ui.coloring')));
  body.appendChild(colorThemePicker());
  body.appendChild(el('div', 'setting-head', tr('common.history')));
  body.appendChild(
    settingRow(
      tr('ui.historyExplorationMode'),
      segmentControl(
        [
          ['cascade', tr('ui.cascade')],
          ['hoverclick', 'Hover & Click'],
          ['hoverclick-vertical', tr('settings.hcVertical')],
          ['hoverclick-cascade-layout', tr('settings.hcCascadeLayout')],
          ['hoverclick-tree-view', tr('settings.hcTreeView')],
          ['gravity', 'Gravity']
        ],
        s.navHoverMode || 'cascade',
        (v) => {
          s.navHoverMode = v;
          closeBranchMenu();
          closeMiniTree();
          closeCrossHover({ restoreFocus: false });
          save();
          renderChrome();
        }
      )
    )
  );
  body.appendChild(
    el(
      'div',
      'setting-note',
      tr('ui.howHistoryIsShownWhenYouHoverOver')
    )
  );
  body.appendChild(el('div', 'setting-note', tr('settings.hcVerticalNote')));
  body.appendChild(
    el('div', 'setting-note', tr('settings.hcCascadeLayoutNote'))
  );
  body.appendChild(el('div', 'setting-note', tr('settings.hcTreeViewNote')));
  body.appendChild(el('div', 'setting-note', tr('settings.gravityNote')));
  body.appendChild(
    settingRow(
      tr('settings.hcAncestorCount'),
      segmentControl(
        [
          [1, '1'],
          [2, '2'],
          [3, '3'],
          [4, '4'],
          [5, '5'],
          [0, tr('settings.hcAncestorAll')]
        ],
        [1, 2, 3, 4, 5, 0].includes(s.hcAncestorCount)
          ? s.hcAncestorCount
          : 3,
        (v) => {
          s.hcAncestorCount = v;
          closeCrossHover({ restoreFocus: false });
          save();
        }
      )
    )
  );
  body.appendChild(
    el('div', 'setting-note', tr('settings.hcAncestorCountNote'))
  );
  const tutorialBtn = iconButton(
    'primary-wide',
    'tree',
    tr('tutorial.title'),
    tr('tutorial.title')
  );
  tutorialBtn.onclick = () => {
    hidePanel('settings-panel');
    openHistoryTutorialDialog(s.navHoverMode);
  };
  body.appendChild(tutorialBtn);
  body.appendChild(el('div', 'setting-head', tr('translate.settingsTitle')));
  const autoCheck = document.createElement('input');
  autoCheck.type = 'checkbox';
  autoCheck.checked = s.translateAuto === true;
  autoCheck.onchange = () => {
    s.translateAuto = autoCheck.checked;
    save();
    if (autoCheck.checked) {
      const tab = activeTab();
      if (tab) maybeAutoTranslate(tab.id);
    }
  };
  body.appendChild(settingRow(tr('translate.auto'), autoCheck));
  body.appendChild(el('div', 'setting-note', tr('translate.autoNote')));
  body.appendChild(
    settingRow(
      tr('translate.pdfViewer'),
      segmentControl(
        [
          ['pararel', tr('translate.pdfViewerPararel')],
          ['builtin', tr('translate.pdfViewerBuiltin')]
        ],
        s.pdfViewer === 'builtin' ? 'builtin' : 'pararel',
        (v) => {
          s.pdfViewer = v;
          save();
          syncVisibility();
        }
      )
    )
  );
  body.appendChild(el('div', 'setting-note', tr('translate.pdfViewerNote')));
  body.appendChild(
    settingRow(
      tr('translate.target'),
      editSelect(
        [
          ['', tr('translate.targetAuto')],
          ...I18n.availableLanguages().map((l) => [l.code, l.nativeLabel])
        ],
        s.translateTarget || '',
        (v) => {
          s.translateTarget = v;
          save();
        }
      )
    )
  );
  const excludedInput = document.createElement('textarea');
  excludedInput.className = 'setting-input translate-excluded-input';
  excludedInput.placeholder = 'example.com';
  excludedInput.value = (s.translateExcludedSites || []).join('\n');
  excludedInput.onchange = () => {
    s.translateExcludedSites = excludedInput.value
      .split(/\s+/)
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 100);
    save();
  };
  body.appendChild(settingRow(tr('translate.excluded'), excludedInput));
  body.appendChild(el('div', 'setting-note', tr('translate.excludedNote')));
  body.appendChild(el('div', 'setting-note', tr('translate.licenseNote')));
  body.appendChild(el('div', 'setting-head', tr('summary.settingsTitle')));
  body.appendChild(
    settingRow(
      tr('summary.countLabel'),
      segmentControl(
        [
          [3, '3'],
          [4, '4'],
          [5, '5'],
          [8, '8']
        ],
        summaryCountSetting(),
        (v) => {
          s.summaryCount = v;
          save();
          if (!$('#summary-panel').hidden && summaryState) {
            runSummary(summaryState.tabId);
          }
        }
      )
    )
  );
  const summaryTrCheck = document.createElement('input');
  summaryTrCheck.type = 'checkbox';
  summaryTrCheck.checked = summaryShowTranslationSetting();
  summaryTrCheck.onchange = () => {
    s.summaryShowTranslation = summaryTrCheck.checked;
    save();
    if (!$('#summary-panel').hidden) renderSummaryPanel();
  };
  body.appendChild(
    settingRow(tr('summary.showTranslationSetting'), summaryTrCheck)
  );
  body.appendChild(el('div', 'setting-note', tr('summary.settingsNote')));
  body.appendChild(el('div', 'setting-head', tr('common.search')));
  body.appendChild(
    settingRow(
      tr('ui.searchEngine.33ff25'),
      editSelect(
        L.SEARCH_ENGINES.map((e) => [e.id, e.nameKey ? tr(e.nameKey) : e.name]),
        s.searchEngine || 'duckduckgo',
        (v) => {
          s.searchEngine = v;
          save();
          rerender();
        }
      )
    )
  );
  if (s.searchEngine === 'custom') {
    const customInput = document.createElement('input');
    customInput.type = 'text';
    customInput.className = 'setting-input';
    customInput.placeholder = 'https://example.com/search?q=%s';
    customInput.value = s.searchCustomUrl || '';
    customInput.onchange = () => {
      s.searchCustomUrl = customInput.value.trim();
      save();
    };
    body.appendChild(settingRow(tr('ui.customSearchURLS'), customInput));
  }
  body.appendChild(el('div', 'setting-head', 'AI'));
  aiSettingsFields(body, status, rerender);
  const bgHead = el('div', 'setting-head', tr('ui.background'));
  bgHead.id = 'settings-background-head';
  body.appendChild(bgHead);
  const blurCheck = document.createElement('input');
  blurCheck.type = 'checkbox';
  blurCheck.checked = s.backgroundBlur !== false;
  blurCheck.onchange = () => {
    s.backgroundBlur = blurCheck.checked;
    applySettings();
    save();
  };
  body.appendChild(settingRow(tr('settings.backgroundBlur'), blurCheck));
  body.appendChild(
    el('div', 'setting-note', tr('settings.backgroundBlurNote'))
  );
  backgroundFields(body, 'chrome', tr('ui.tabBar'), rerender);
  backgroundFields(body, 'home', tr('ui.homeScreen'), rerender);
  const again = el('button', 'primary-wide', tr('ui.redoInitialSetup'));
  again.onclick = () => {
    hidePanel('settings-panel');
    openOnboarding();
  };
  body.appendChild(again);
  /* --- advanced settings --- */
  const toggle = el(
    'button',
    'advanced-toggle',
    tr('ui.advancedSettings') + (advancedSettingsOpen ? '▾' : '▸')
  );
  toggle.type = 'button';
  toggle.setAttribute(
    'aria-expanded',
    advancedSettingsOpen ? 'true' : 'false'
  );
  const advanced = el('div', '');
  advanced.id = 'advanced-settings';
  advanced.hidden = !advancedSettingsOpen;
  toggle.onclick = () => {
    advancedSettingsOpen = !advancedSettingsOpen;
    advanced.hidden = !advancedSettingsOpen;
    toggle.textContent = tr('ui.advancedSettings') + (advancedSettingsOpen ? '▾' : '▸');
    toggle.setAttribute(
      'aria-expanded',
      advancedSettingsOpen ? 'true' : 'false'
    );
  };
  body.appendChild(toggle);
  advanced.appendChild(el('div', 'setting-head', tr('ui.userCSS')));
  userCssFields(advanced, rerender);
  advanced.appendChild(el('div', 'setting-head', tr('common.sync')));
  syncSettingsFields(advanced, rerender);
  advanced.appendChild(el('div', 'setting-head', tr('common.update')));
  updateSettingsFields(advanced, rerender);
  advanced.appendChild(el('div', 'setting-head', tr('ui.contact')));
  const contactInput = document.createElement('input');
  contactInput.type = 'text';
  contactInput.placeholder = 'https://github.com/…/issues';
  contactInput.value = s.contactUrl || '';
  contactInput.onchange = () => {
    s.contactUrl = contactInput.value.trim();
    save();
  };
  advanced.appendChild(settingRow(tr('ui.contactURL'), contactInput));
  advanced.appendChild(
    el(
      'div',
      'setting-note',
      tr('ui.afterPublishingOnGitHubSetTheIssuesURL') +
        tr('ui.youLlThenBeAbleToOpenIt')
    )
  );
  body.appendChild(advanced);
}

/* --- first-launch setup wizard ---
   Step by step from 「はじめまして」 instead of one big form:
   welcome → theme → AI on/off → provider + API key → done.
   Pictures do the talking (logo, branch art, theme previews);
   wording stays short. Back / next / skip, with a slide
   transition whose direction follows the navigation.
   Re-running from settings opens the same wizard. */

const obWizard = {
  step: 0, // index into obSteps()
  dir: 1, // 1 = forward, -1 = back (transition direction)
  status: null, // aiStatus() result (which keys are saved)
  keyDraft: '', // typed-but-unsaved API key, kept across steps
  busy: false
};

function obSteps() {
  const steps = ['welcome', 'theme', 'ai'];
  if (settings().aiEnabled) steps.push('provider');
  steps.push('done');
  return steps;
}

async function openOnboarding(startStep) {
  /* The wizard is a full-screen overlay in this renderer, but a
     WebContentsView always paints above the HTML: without hiding the
     page view, the wizard card is covered by the page and only its
     dark dim layer shows over the toolbar (toolbar looks black and
     unreadable while the page stays normal). Hide the view for the
     whole time the wizard is open, like the splash motion does. */
  onboardingOpen = true;
  syncVisibility();
  obWizard.status = await api.aiStatus().catch(() => null);
  obWizard.keyDraft = '';
  obWizard.dir = 1;
  const steps = obSteps();
  const at = steps.indexOf(startStep);
  obWizard.step = at >= 0 ? at : 0;
  renderOnboardingStep();
  const ob = $('#onboarding');
  ob.hidden = false;
  requestAnimationFrame(() => ob.classList.add('show'));
}

function closeOnboarding() {
  const s = settings();
  s.onboarded = true;
  applySettings();
  save();
  const ob = $('#onboarding');
  ob.classList.remove('show');
  setTimeout(() => {
    ob.hidden = true;
  }, 260);
  onboardingOpen = false;
  syncVisibility();
  if (!s.tutorialSeen) openFirstTutorial(maybeShowSplash);
  else maybeShowSplash();
}

function obGo(delta) {
  const steps = obSteps();
  const next = Math.max(0, Math.min(steps.length - 1, obWizard.step + delta));
  if (next === obWizard.step) return;
  obWizard.dir = delta > 0 ? 1 : -1;
  obWizard.step = next;
  renderOnboardingStep();
}

/* Save a typed API key (if any) before leaving the provider step.
   Returns false when the step should stay put (bad input). */
async function obSaveKeyDraft() {
  const s = settings();
  const key = obWizard.keyDraft.trim();
  if (!key) return true;
  if (s.aiProvider === 'muse' && !/^https:\/\//i.test(s.aiEndpoint || '')) {
    showToast(tr('ui.enterAnEndpointURL'));
    return false;
  }
  const res = await api.aiSetKey(s.aiProvider, key).catch(() => null);
  if (!res || !res.ok) {
    showToast(tr('ui.couldnTSaveTheAPIKey'));
    return false;
  }
  obWizard.keyDraft = '';
  if (obWizard.status) obWizard.status.keys[s.aiProvider] = true;
  return true;
}

async function obNext() {
  if (obWizard.busy) return;
  const steps = obSteps();
  const here = steps[obWizard.step];
  if (here === 'done') {
    closeOnboarding();
    return;
  }
  if (here === 'provider') {
    obWizard.busy = true;
    const ok = await obSaveKeyDraft();
    obWizard.busy = false;
    if (!ok) return;
  }
  obGo(1);
}

function obChoiceCard(cls, on, build, onPick) {
  const card = el('button', 'ob-choice ' + cls + (on ? ' on' : ''));
  card.type = 'button';
  card.setAttribute('aria-pressed', on ? 'true' : 'false');
  build(card);
  const check = el('span', 'ob-check');
  check.appendChild(icon('check'));
  card.appendChild(check);
  card.onclick = () => {
    card.parentElement.querySelectorAll('.ob-choice').forEach((c) => {
      c.classList.toggle('on', c === card);
      c.setAttribute('aria-pressed', c === card ? 'true' : 'false');
    });
    onPick();
  };
  return card;
}

/* Setup illustrations: simple thin-line, isometric-flavoured
   diagrams with plenty of whitespace, in ParadoX purple/blue.
   One small picture per step (browser window, sun/moon, speech
   bubbles, key, check). No character artwork here. */
const OB_ILLUS = {
  /* isometric browser window with a branching tree on its face */
  welcome:
    '<ellipse cx="160" cy="272" rx="108" ry="17" fill="rgba(99,102,241,.10)"/>' +
    '<polygon points="85,98 160,62 235,98 160,134" fill="rgba(255,255,255,.75)"/>' +
    '<polygon points="85,98 160,134 160,240 85,204" fill="rgba(167,139,250,.20)"/>' +
    '<polygon points="160,134 235,98 235,204 160,240" fill="rgba(96,165,250,.20)"/>' +
    '<g fill="none" stroke="#6d5bd0" stroke-width="2.5" stroke-linejoin="round">' +
    '<polygon points="85,98 160,62 235,98 160,134"/>' +
    '<path d="M85 98 V204 L160 240 V134 M235 98 V204 L160 240"/>' +
    '</g>' +
    '<g stroke="#8b7fe0" stroke-width="2.5" stroke-linecap="round">' +
    '<path d="M100 122 L145 144" fill="none"/>' +
    '<path d="M100 142 L132 157" fill="none"/>' +
    '<path d="M100 162 L145 184" fill="none"/>' +
    '</g>' +
    '<g fill="none" stroke="#4f7fe0" stroke-width="2.5" stroke-linecap="round">' +
    '<path d="M188 226 V188 L214 172"/>' +
    '<path d="M188 188 L176 168"/>' +
    '<path d="M214 172 L214 140"/>' +
    '</g>' +
    '<g fill="#fff" stroke="#4f7fe0" stroke-width="2.5">' +
    '<circle cx="188" cy="226" r="5"/><circle cx="188" cy="188" r="4.5"/>' +
    '<circle cx="214" cy="140" r="4.5"/><circle cx="176" cy="168" r="4"/>' +
    '</g>' +
    '<g fill="none" stroke="#a78bfa" stroke-width="2.5" stroke-linecap="round">' +
    '<path d="M62 70 v14 M55 77 h14"/>' +
    '<path d="M258 150 v12 M252 156 h12"/>' +
    '</g>' +
    '<circle cx="252" cy="66" r="4" fill="none" stroke="#60a5fa" stroke-width="2.5"/>',
  /* sun over a window plane */
  light:
    '<ellipse cx="110" cy="128" rx="78" ry="12" fill="rgba(99,102,241,.10)"/>' +
    '<polygon points="48,92 110,62 172,92 110,122" fill="rgba(255,255,255,.8)"/>' +
    '<polygon points="48,92 110,122 110,132 48,102" fill="rgba(167,139,250,.25)"/>' +
    '<polygon points="110,122 172,92 172,102 110,132" fill="rgba(96,165,250,.25)"/>' +
    '<g fill="none" stroke="#6d5bd0" stroke-width="2.5" stroke-linejoin="round">' +
    '<polygon points="48,92 110,62 172,92 110,122"/>' +
    '<path d="M48 92 V102 L110 132 V122 M172 92 V102 L110 132"/>' +
    '</g>' +
    '<circle cx="110" cy="44" r="17" fill="rgba(253,224,71,.35)" ' +
    'stroke="#d9a441" stroke-width="2.5"/>' +
    '<g stroke="#d9a441" stroke-width="2.5" stroke-linecap="round">' +
    '<path d="M110 14 V20 M82 24 L87 29 M138 24 L133 29 ' +
    'M76 44 H82 M138 44 H144"/>' +
    '</g>',
  /* moon and stars over a window plane */
  dark:
    '<ellipse cx="110" cy="128" rx="78" ry="12" fill="rgba(99,102,241,.14)"/>' +
    '<polygon points="48,92 110,62 172,92 110,122" fill="rgba(99,102,241,.28)"/>' +
    '<polygon points="48,92 110,122 110,132 48,102" fill="rgba(76,29,149,.35)"/>' +
    '<polygon points="110,122 172,92 172,102 110,132" fill="rgba(30,64,175,.35)"/>' +
    '<g fill="none" stroke="#6d5bd0" stroke-width="2.5" stroke-linejoin="round">' +
    '<polygon points="48,92 110,62 172,92 110,122"/>' +
    '<path d="M48 92 V102 L110 132 V122 M172 92 V102 L110 132"/>' +
    '</g>' +
    '<path d="M124 22 a20 20 0 1 0 12 30 a16 16 0 1 1 -12 -30z" ' +
    'fill="rgba(196,181,253,.4)" stroke="#7c6bd9" stroke-width="2.5" ' +
    'stroke-linejoin="round"/>' +
    '<g fill="none" stroke="#60a5fa" stroke-width="2.5" stroke-linecap="round">' +
    '<path d="M76 30 v10 M71 35 h10"/>' +
    '<path d="M150 44 v8 M146 48 h8"/>' +
    '</g>',
  /* two speech-bubble planes */
  ai:
    '<ellipse cx="160" cy="272" rx="104" ry="16" fill="rgba(99,102,241,.10)"/>' +
    '<polygon points="128,66 248,96 248,168 128,138" fill="rgba(96,165,250,.16)"/>' +
    '<g fill="none" stroke="#7aa5e8" stroke-width="2.5" stroke-linejoin="round">' +
    '<polygon points="128,66 248,96 248,168 128,138"/>' +
    '</g>' +
    '<g stroke="#9db9ec" stroke-width="2.5" stroke-linecap="round">' +
    '<path d="M150 104 L226 123"/><path d="M150 122 L206 136"/>' +
    '</g>' +
    '<polygon points="66,118 206,88 206,196 66,226" fill="rgba(255,255,255,.8)"/>' +
    '<polygon points="104,218 88,254 140,208" fill="rgba(255,255,255,.8)"/>' +
    '<g fill="none" stroke="#6d5bd0" stroke-width="2.5" stroke-linejoin="round">' +
    '<polygon points="66,118 206,88 206,196 66,226"/>' +
    '<path d="M104 218 L88 254 L140 208"/>' +
    '</g>' +
    '<g stroke="#8b7fe0" stroke-width="2.5" stroke-linecap="round">' +
    '<path d="M90 140 L182 120"/><path d="M90 162 L182 142"/>' +
    '<path d="M90 184 L146 172"/>' +
    '</g>' +
    '<path d="M238 52 l3.5 9.5 L251 65 l-9.5 3.5 L238 78 l-3.5 -9.5 ' +
    'L225 65 l9.5 -3.5z" fill="rgba(167,139,250,.3)" stroke="#7c6bd9" ' +
    'stroke-width="2.5" stroke-linejoin="round"/>',
  /* a key, lying flat */
  provider:
    '<ellipse cx="160" cy="104" rx="104" ry="13" fill="rgba(99,102,241,.10)"/>' +
    '<circle cx="104" cy="58" r="30" fill="rgba(255,255,255,.65)" ' +
    'stroke="#6d5bd0" stroke-width="2.5"/>' +
    '<circle cx="104" cy="58" r="13" fill="none" stroke="#8b7fe0" ' +
    'stroke-width="2.5"/>' +
    '<g fill="none" stroke="#6d5bd0" stroke-width="2.5" stroke-linecap="round">' +
    '<path d="M130 72 L226 96"/>' +
    '<path d="M196 88 L196 112"/>' +
    '<path d="M222 95 L222 124"/>' +
    '</g>' +
    '<g fill="none" stroke="#a78bfa" stroke-width="2.5" stroke-linecap="round">' +
    '<path d="M60 24 v12 M54 30 h12"/>' +
    '</g>' +
    '<circle cx="256" cy="40" r="4" fill="none" stroke="#60a5fa" stroke-width="2.5"/>',
  /* check over a window plane */
  done:
    '<ellipse cx="160" cy="238" rx="100" ry="15" fill="rgba(99,102,241,.10)"/>' +
    '<polygon points="72,176 160,134 248,176 160,218" fill="rgba(255,255,255,.75)"/>' +
    '<polygon points="72,176 160,218 160,230 72,188" fill="rgba(167,139,250,.25)"/>' +
    '<polygon points="160,218 248,176 248,188 160,230" fill="rgba(96,165,250,.25)"/>' +
    '<g fill="none" stroke="#6d5bd0" stroke-width="2.5" stroke-linejoin="round">' +
    '<polygon points="72,176 160,134 248,176 160,218"/>' +
    '<path d="M72 176 V188 L160 230 V218 M248 176 V188 L160 230"/>' +
    '</g>' +
    '<circle cx="160" cy="92" r="44" fill="rgba(167,139,250,.18)" ' +
    'stroke="#6d5bd0" stroke-width="2.5"/>' +
    '<path d="M138 92 L154 108 L184 74" fill="none" stroke="#4f7fe0" ' +
    'stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<g fill="none" stroke="#a78bfa" stroke-width="2.5" stroke-linecap="round">' +
    '<path d="M84 64 v12 M78 70 h12"/>' +
    '<path d="M238 84 v10 M233 89 h10"/>' +
    '</g>'
};
const OB_ILLUS_BOX = {
  welcome: '0 0 320 320',
  ai: '0 0 320 320',
  light: '0 0 220 150',
  dark: '0 0 220 150',
  provider: '0 0 320 140',
  done: '0 0 320 270'
};
function obIllus(kind, cls) {
  const art = el('div', 'ob-illus ' + (cls || ''));
  art.innerHTML =
    '<svg viewBox="' +
    (OB_ILLUS_BOX[kind] || '0 0 320 320') +
    '" aria-hidden="true">' +
    (OB_ILLUS[kind] || '') +
    '</svg>';
  return art;
}

function obLogoMark(cls) {
  const img = document.createElement('img');
  img.className = cls;
  img.src = 'logo.png';
  img.alt = '';
  return img;
}

function obWordmark() {
  const h = el('div', 'ob-wordmark');
  h.append(
    document.createTextNode('Pararel')
  );
  return h;
}

function renderOnboardingStep() {
  const s = settings();
  const steps = obSteps();
  obWizard.step = Math.max(0, Math.min(steps.length - 1, obWizard.step));
  const here = steps[obWizard.step];
  const body = $('#onboarding-body');
  body.innerHTML = '';

  /* progress dots + skip */
  const top = el('div', 'ob-top');
  const dots = el('div', 'ob-dots');
  steps.forEach((_, i) => {
    dots.appendChild(
      el(
        'span',
        'ob-dot' +
          (i === obWizard.step ? ' on' : i < obWizard.step ? ' done' : '')
      )
    );
  });
  top.appendChild(dots);
  if (here !== 'done') {
    const skip = el('button', 'ob-skip', tr('ui.skip'));
    skip.type = 'button';
    skip.title = tr('ui.youCanChangeThisLaterInSettings');
    skip.onclick = closeOnboarding;
    top.appendChild(skip);
  }
  body.appendChild(top);

  const stage = el(
    'div',
    'ob-stage ' + (obWizard.dir < 0 ? 'from-back' : 'from-next')
  );

  if (here === 'welcome') {
    const hero = el('div', 'ob-hero');
    const left = el('div', 'ob-hero-text');
    left.appendChild(obLogoMark('ob-hero-logo'));
    left.appendChild(el('div', 'ob-title', tr('ui.welcome')));
    left.appendChild(obWordmark());
    left.appendChild(el('div', 'ob-sub', tr('ui.theBrowserWhereHistoryBranches')));
    hero.append(left, obIllus('welcome', 'ob-art'));
    stage.appendChild(hero);
  } else if (here === 'theme') {
    stage.appendChild(el('div', 'ob-title', tr('ui.chooseATheme')));
    const row = el('div', 'ob-choices');
    for (const [val, label] of [
      ['light', tr('ui.light')],
      ['dark', tr('ui.dark')]
    ]) {
      row.appendChild(
        obChoiceCard(
          'ob-choice-theme',
          s.theme === val,
          (card) => {
            card.appendChild(obIllus(val, 'ob-illus-theme'));
            card.appendChild(el('span', 'ob-choice-label', label));
          },
          () => {
            s.theme = val;
            applySettings();
            save();
          }
        )
      );
    }
    stage.appendChild(row);
  } else if (here === 'ai') {
    const hero = el('div', 'ob-hero ob-hero-ai');
    hero.appendChild(obIllus('ai', 'ob-art'));
    const right = el('div', 'ob-hero-text');
    right.appendChild(el('div', 'ob-title', tr('ui.useAIFeatures.55b0ea')));
    right.appendChild(el('div', 'ob-sub', tr('ui.summarizePagesChatAndMore')));
    const row = el('div', 'ob-choices ob-choices-col');
    row.appendChild(
      obChoiceCard(
        '',
        s.aiEnabled,
        (card) => {
          card.append(icon('sparkle'), el('span', 'ob-choice-label', tr('ui.use')));
        },
        () => {
          s.aiEnabled = true;
          applySettings();
          save();
        }
      )
    );
    row.appendChild(
      obChoiceCard(
        '',
        !s.aiEnabled,
        (card) => {
          card.append(icon('x'), el('span', 'ob-choice-label', tr('ui.donTUse')));
        },
        () => {
          s.aiEnabled = false;
          applySettings();
          save();
        }
      )
    );
    right.appendChild(row);
    hero.appendChild(right);
    stage.appendChild(hero);
  } else if (here === 'provider') {
    stage.appendChild(el('div', 'ob-title', tr('ui.chooseWhichAIToUse')));
    stage.appendChild(obIllus('provider', 'ob-illus-provider'));
    const row = el('div', 'ob-choices ob-choices-provider');
    const marks = { openai: 'G', anthropic: 'C', muse: 'M' };
    for (const [id, meta] of Object.entries(Ai.AI_PROVIDERS)) {
      row.appendChild(
        obChoiceCard(
          'ob-choice-provider',
          s.aiProvider === id,
          (card) => {
            card.appendChild(
              el('span', 'ob-provider-mark ob-mark-' + id, marks[id] || '?')
            );
            card.appendChild(
              el('span', 'ob-choice-label', tr(meta.labelKey).replace(/\s*[(（].*[)）]/, ''))
            );
          },
          () => {
            s.aiProvider = id;
            save();
            /* endpoint/model fields depend on the provider */
            obWizard.dir = 1;
            renderOnboardingStep();
          }
        )
      );
    }
    stage.appendChild(row);
    const fields = el('div', 'ob-fields');
    if (s.aiProvider === 'muse') {
      const endpoint = document.createElement('input');
      endpoint.type = 'text';
      endpoint.value = s.aiEndpoint;
      endpoint.placeholder = tr('ui.endpointURLHttps');
      endpoint.oninput = () => {
        s.aiEndpoint = endpoint.value.trim();
        save();
      };
      fields.appendChild(endpoint);
    }
    const key = document.createElement('input');
    key.type = 'password';
    key.autocomplete = 'off';
    key.value = obWizard.keyDraft;
    key.placeholder =
      obWizard.status && obWizard.status.keys[s.aiProvider]
        ? tr('ui.apiKeySaved.3d5118')
        : tr('ui.apiKey');
    key.oninput = () => {
      obWizard.keyDraft = key.value;
    };
    key.onkeydown = (e) => {
      if (e.key === 'Enter') obNext();
    };
    fields.appendChild(key);
    const model = document.createElement('input');
    model.type = 'text';
    model.value = s.aiModel;
    model.placeholder = tr('ui.modelLeaveBlankForDefault');
    model.oninput = () => {
      s.aiModel = model.value.trim();
      save();
    };
    fields.appendChild(model);
    stage.appendChild(fields);
    stage.appendChild(
      el(
        'div',
        'ob-note',
        tr('ui.yourKeyIsStoredEncryptedYouCanAlso')
      )
    );
  } else if (here === 'done') {
    const hero = el('div', 'ob-done');
    hero.appendChild(obIllus('done', 'ob-illus-done'));
    hero.appendChild(el('div', 'ob-title', tr('ui.youReAllSet')));
    const chips = el('div', 'ob-chips');
    chips.appendChild(
      el('span', 'ob-chip', s.theme === 'light' ? tr('ui.light') : tr('ui.dark'))
    );
    if (s.aiEnabled) {
      const meta = Ai.AI_PROVIDERS[s.aiProvider];
      chips.appendChild(
        el('span', 'ob-chip', 'AI: ' + tr(meta.labelKey).replace(/\s*[(（].*[)）]/, ''))
      );
      chips.appendChild(
        el(
          'span',
          'ob-chip',
          obWizard.status && obWizard.status.keys[s.aiProvider]
            ? tr('ui.keySaved')
            : tr('ui.noKeyEntered')
        )
      );
    } else {
      chips.appendChild(el('span', 'ob-chip', tr('ui.aiOff')));
    }
    hero.appendChild(chips);
    stage.appendChild(hero);
  }
  body.appendChild(stage);

  /* back / next */
  const nav = el('div', 'ob-nav');
  if (obWizard.step > 0) {
    const back = el('button', 'ob-back', tr('common.back'));
    back.type = 'button';
    back.onclick = () => obGo(-1);
    nav.appendChild(back);
  } else {
    nav.appendChild(el('span', 'ob-nav-spacer'));
  }
  const next = el(
    'button',
    'primary ob-next',
    here === 'done' ? tr('ui.getStarted') : tr('ui.next')
  );
  next.type = 'button';
  next.onclick = obNext;
  nav.appendChild(next);
  body.appendChild(nav);
}


/* --- getting-started tutorial: six short pages, shown once
   after setup, replayable from Settings --- */
const FT_PAGES = [
  { id: 'tree', title: 'firstTutorial.tree.title', body: 'firstTutorial.tree.body' },
  { id: 'basics', title: 'firstTutorial.basics.title', body: 'firstTutorial.basics.body' },
  { id: 'explore', title: 'firstTutorial.explore.title', body: 'firstTutorial.explore.body' },
  { id: 'modes', title: 'firstTutorial.modes.title', body: 'firstTutorial.modes.body' },
  { id: 'sections', title: 'firstTutorial.sections.title', body: 'firstTutorial.sections.body' },
  { id: 'tools', title: 'firstTutorial.tools.title', body: 'firstTutorial.tools.body' },
  { id: 'done', title: 'firstTutorial.done.title', body: 'firstTutorial.done.body' }
];
let ftPage = 0;
let ftOnDone = null;

function openFirstTutorial(onDone, startPage) {
  ftOnDone = typeof onDone === 'function' ? onDone : null;
  ftPage = Math.max(0, Math.min(FT_PAGES.length - 1, startPage || 0));
  onboardingOpen = true;
  syncVisibility();
  renderFirstTutorial();
  const ft = $('#first-tutorial');
  ft.hidden = false;
  requestAnimationFrame(() => ft.classList.add('show'));
}

function closeFirstTutorial() {
  const s = settings();
  s.tutorialSeen = true;
  save();
  const ft = $('#first-tutorial');
  ft.classList.remove('show');
  setTimeout(() => { ft.hidden = true; }, 260);
  onboardingOpen = false;
  syncVisibility();
  const done = ftOnDone;
  ftOnDone = null;
  if (done) done();
}

function ftDemo() {
  /* Tappable mini tree: tapping a branch moves the highlight,
     the other branch stays right where it was. */
  const demo = el('div', 'ft-demo');
  const nodes = [
    ['A', 12, 50], ['B', 38, 50], ['C', 66, 22],
    ['D', 66, 78], ['E', 90, 22]
  ];
  const lines = [[0,1],[1,2],[1,3],[2,4]];
  for (const [a,b] of lines) {
    const [x1,y1] = [nodes[a][1], nodes[a][2]];
    const [x2,y2] = [nodes[b][1], nodes[b][2]];
    const line = el('span', 'ft-line');
    const dx = (x2-x1) * 4.8, dy = (y2-y1) * 1.5;
    line.style.left = x1 + '%'; line.style.top = y1 + '%';
    line.style.width = Math.hypot(dx, dy) + 'px';
    line.style.transform = 'rotate(' + Math.atan2(dy, dx) + 'rad)';
    demo.appendChild(line);
  }
  nodes.forEach(([label, x, y], i) => {
    const node = el('button', 'ft-node' + (i === 4 ? ' on' : ''), label);
    node.type = 'button';
    node.style.left = x + '%'; node.style.top = y + '%';
    node.onclick = () => {
      demo.querySelectorAll('.ft-node').forEach((n) =>
        n.classList.toggle('on', n === node));
    };
    demo.appendChild(node);
  });
  return demo;
}

function renderFirstTutorial() {
  const page = FT_PAGES[ftPage];
  const here = page.id;
  const body = $('#first-tutorial-body');
  body.innerHTML = '';
  const top = el('div', 'ob-top');
  const dots = el('div', 'ob-dots');
  FT_PAGES.forEach((_, i) => {
    dots.appendChild(el('span',
      'ob-dot' + (i === ftPage ? ' on' : i < ftPage ? ' done' : '')));
  });
  top.appendChild(dots);
  top.appendChild(el('span', 'ft-progress',
    tr('firstTutorial.progress')
      .replace('{current}', String(ftPage + 1))
      .replace('{total}', String(FT_PAGES.length))));
  if (here !== 'done') {
    const skip = el('button', 'ob-skip', tr('ui.skip'));
    skip.type = 'button';
    skip.onclick = closeFirstTutorial;
    top.appendChild(skip);
  }
  body.appendChild(top);

  const stage = el('div', 'ob-stage from-next');
  stage.appendChild(el('div', 'ob-title', tr(page.title)));
  stage.appendChild(el('div', 'ft-body', tr(page.body)));
  if (here === 'tree') stage.appendChild(ftDemo());
  if (here === 'explore') {
    const keys = el('div', 'ft-keys');
    for (const k of ['Tab', '↑ ↓ ← →', 'Enter', 'Esc']) {
      keys.appendChild(el('span', 'ft-key', k));
    }
    stage.appendChild(keys);
  }
  if (here === 'modes') {
    const list = el('div', 'ft-modes');
    const modes = [
      ['firstTutorial.mode.cascade.name', 'firstTutorial.mode.cascade.body'],
      ['Hover & Click', 'firstTutorial.mode.hc.body'],
      ['firstTutorial.mode.vhc.name', 'firstTutorial.mode.vhc.body'],
      ['C-LH&C', 'firstTutorial.mode.clhc.body'],
      ['T-VH&C', 'firstTutorial.mode.tvhc.body'],
      ['Gravity', 'firstTutorial.mode.gravity.body']
    ];
    for (const [name, bodyKey] of modes) {
      const row = el('div', 'ft-mode');
      row.appendChild(el('span', 'ft-mode-name',
        name.startsWith('firstTutorial.') ? tr(name) : name));
      row.appendChild(el('span', 'ft-mode-body', tr(bodyKey)));
      list.appendChild(row);
    }
    stage.appendChild(list);
  }
  body.appendChild(stage);

  const nav = el('div', 'ob-nav');
  if (ftPage > 0) {
    const back = el('button', 'ob-back', tr('firstTutorial.back'));
    back.type = 'button';
    back.onclick = () => { ftPage--; renderFirstTutorial(); };
    nav.appendChild(back);
  } else {
    nav.appendChild(el('span', 'ob-nav-spacer'));
  }
  const next = el('button', 'primary ob-next',
    here === 'done' ? tr('firstTutorial.finish')
                    : tr('firstTutorial.next'));
  next.type = 'button';
  next.onclick = () => {
    if (here === 'done') closeFirstTutorial();
    else { ftPage++; renderFirstTutorial(); }
  };
  nav.appendChild(next);
  body.appendChild(nav);
  next.focus({ preventScroll: true });
}

/* --- AI panel (a feature, not a mode) --- */

const aiHistory = []; // in-memory only; never persisted
let aiBusy = false;

function aiAddMessage(role, text) {
  const box = $('#ai-messages');
  const msg = el('div', 'ai-msg ai-msg-' + role, text);
  box.appendChild(msg);
  box.scrollTop = box.scrollHeight;
  return msg;
}

function openAiPanel() {
  const s = settings();
  if (!s.aiEnabled) {
    openSettings();
    showToast(tr('ui.enableAIFeaturesInSettings'));
    return;
  }
  $('#ai-avatar').hidden = !s.aiAvatar;
  const tab = activeTab();
  const attach = $('#ai-attach');
  const canAttach = !!(tab && tab.mode === 'normal' && !isHome(tab));
  attach.disabled = !canAttach;
  if (!canAttach) attach.checked = false;
  $('#ai-attach-label').textContent =
    tab && tab.mode !== 'normal'
      ? tr('ui.attachPageContentNormalModeOnly')
      : tr('ui.attachPageContent');
  if (!aiHistory.length && !$('#ai-messages').children.length) {
    aiAddMessage(
      'assistant',
      tr('ui.hiAskMeToSummarizeAPageOr')
    );
  }
  showPanel('ai-panel');
  setTimeout(() => $('#ai-input').focus(), 60);
}

async function sendAiMessage(textOverride) {
  if (aiBusy) return;
  const input = $('#ai-input');
  const text = String(textOverride != null ? textOverride : input.value).trim();
  if (!text) return;
  input.value = '';
  const s = settings();
  aiAddMessage('user', text);
  aiHistory.push({ role: 'user', content: text });
  const pending = aiAddMessage('assistant', tr('ui.thinking'));
  pending.classList.add('ai-pending');
  aiBusy = true;
  $('#ai-send').disabled = true;
  /* Page content is attached only now, on explicit send, and only
     from a normal-mode tab (the main process enforces this too). */
  let page = null;
  const tab = activeTab();
  if ($('#ai-attach').checked && tab && tab.mode === 'normal' && !isHome(tab)) {
    page = await api.aiPageText(tab.id).catch(() => null);
  }
  const res = await api
    .aiChat({
      provider: s.aiProvider,
      model: s.aiModel,
      endpoint: s.aiEndpoint,
      messages: aiHistory,
      page
    })
    .catch(() => null);
  aiBusy = false;
  $('#ai-send').disabled = false;
  pending.classList.remove('ai-pending');
  if (res && res.ok) {
    pending.textContent = res.text;
    aiHistory.push({ role: 'assistant', content: res.text });
  } else {
    const err = res && res.error;
    pending.textContent =
      err === 'no-api-key'
        ? tr('ui.noAPIKeySetEnterOneInSettings')
        : err === 'no-endpoint'
          ? tr('ui.noMuseEndpointURLSetEnterOneIn')
          : err === 'no-model'
            ? tr('ui.noModelNameSetEnterOneInSettings')
            : err || tr('ui.couldnTConnectToTheAI');
    pending.classList.add('ai-error');
    aiHistory.pop(); // let the user retry the same question
  }
  const box = $('#ai-messages');
  box.scrollTop = box.scrollHeight;
}

function bindEvents() {
  const headIcons = {
    'section-panel': 'layers',
    'tab-menu-panel': 'tab',
    'widget-menu-panel': 'grid',
    'search-panel': 'search',
    'worldline-panel': 'tree',
    'menu-panel': 'tab',
    dialog: 'pencil',
    'settings-panel': 'gear',
    'ai-panel': 'sparkle',
    'summary-panel': 'book'
  };
  for (const [id, name] of Object.entries(headIcons)) {
    const strong = document.querySelector('#' + id + ' .panel-head strong');
    if (strong && !strong.querySelector('.ui-icon')) {
      strong.prepend(icon(name));
      strong.classList.add('panel-title');
    }
  }
  $('#btn-back').onclick = goBack;
  $('#btn-forward').onclick = goForward;
  bindBranchMenu('back');
  bindBranchMenu('forward');
  bindMiniTree();
  bindCrossHover();
  $('#btn-worldline').onclick = () => {
    closeMiniTree();
    closeCrossHover({ restoreFocus: false });
    togglePanel('worldline-panel');
  };
  $('#btn-reload').onclick = () => {
    const tab = activeTab();
    if (tab && !isHome(tab)) api.viewReload(tab.id);
  };
  $('#btn-bookmark').onclick = toggleBookmark;
  $('#btn-library-save').onclick = saveToLibrary;
  $('#btn-menu').onclick = () => {
    /* Both UIs: overlay view above the page, no shrink.
       A blur-close just before this click means the click was
       the "close" click on the button itself — swallow it. */
    if (menuOverlayOpen) closeMenuOverlay();
    else if (Date.now() - menuOverlayClosedAt > 250) openMenuOverlay();
  };
  $('#btn-translate').onclick = () => toggleTranslatePage();
  $('#btn-summary').onclick = () => toggleSummaryPanel();
  if (api.onTranslateProgress) {
    api.onTranslateProgress((p) => {
      const { phase, pair, tabId, done, total } = p;
      if (phase === 'pdf-page') {
        /* Progress shows in the PDF viewer toolbar; the
           translated blocks go straight to that window. */
        return;
      }
      if (phase === 'progress') {
        /* Viewport text appears first; the rest follows in the
           background. Show coarse progress (every ~10%) so the
           wait is visible without spamming toasts. */
        const st = translateState.get(tabId);
        if (!st || st.status !== 'busy' || !total) return;
        const pct = Math.floor((done / total) * 10);
        if (pct > (st.shown || 0) && done < total) {
          st.shown = pct;
          showToast(tr('translate.progress', { done, total }));
        }
        return;
      }
      if (phase !== 'downloading') return;
      for (const st of translateState.values()) {
        if (st.status === 'busy' && !st.notified) {
          st.notified = true;
          showToast(tr('translate.downloadingModel', { pair }));
        }
      }
    });
  }
  $('#btn-ai').onclick = () => {
    if ($('#ai-panel').hidden) openAiPanel();
    else hidePanel('ai-panel');
  };
  $('#ai-send').onclick = () => sendAiMessage();
  $('#ai-input').addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      sendAiMessage();
    }
  });
  document.querySelectorAll('[data-ai-quick-key]').forEach((b) => {
    b.onclick = () => sendAiMessage(tr(b.dataset.aiQuickKey));
  });
  $('#btn-sections').onclick = () => togglePanel('section-panel');
  $('#btn-gallery-back').onclick = () => {
    widgetGalleryOpen = false;
    render();
  };
  /* Home search under the logo: same behaviour as the address bar
     (a URL goes there, anything else is a DuckDuckGo search),
     including the same suggestions dropdown and rules. */
  const homeSearchInput = $('#home-search-input');
  const homeSuggestBox = $('#home-suggest');
  $('#home-search').addEventListener('submit', (e) => {
    e.preventDefault();
    if (
      suggestIndex >= 0 &&
      suggestItems[suggestIndex] &&
      suggestInput === homeSearchInput
    ) {
      pickSuggest(suggestIndex);
      return;
    }
    hideSuggest();
    const url = normalizeAddress(homeSearchInput.value);
    const tab = activeTab();
    if (url && tab) {
      recordSearch(tab, homeSearchInput.value);
      homeSearchInput.value = '';
      homeSearchInput.blur();
      navigateTab(tab, url);
    }
  });
  homeSearchInput.addEventListener('input', () =>
    updateSuggest(homeSearchInput, homeSuggestBox)
  );
  homeSearchInput.addEventListener('focus', () => {
    if (homeSearchInput.value.trim()) {
      updateSuggest(homeSearchInput, homeSuggestBox);
    }
  });
  homeSearchInput.addEventListener('blur', () => {
    setTimeout(() => {
      hideSuggest();
      syncVisibility();
    }, 120);
  });
  homeSearchInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown' && suggestItems.length) {
      e.preventDefault();
      moveSuggest(1);
    } else if (e.key === 'ArrowUp' && suggestItems.length) {
      e.preventDefault();
      moveSuggest(-1);
    } else if (e.key === 'Escape' && suggestItems.length) {
      e.preventDefault();
      homeSearchInput.value = suggestTyped;
      hideSuggest();
      syncVisibility();
    } else if (e.key === 'Escape') {
      e.target.value = '';
      e.target.blur();
    }
  });
  $('#btn-section-create').onclick = createSection;
  $('#section-new-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') createSection();
    e.stopPropagation();
  });
  document.querySelectorAll('.panel-close').forEach((b) => {
    b.onclick = () => hidePanel(b.dataset.close);
  });
  document.querySelectorAll('#modes button').forEach((b) => {
    b.onclick = () => switchMode(b.dataset.mode);
  });
  $('#btn-new-tab').onclick = () => {
    let days = 3;
    if (state.mode === 'temp' && heldDigits !== '') days = Number(heldDigits);
    newTab(state.mode, state.activeSection[state.mode], null, days);
  };
  const addressInput = $('#address');
  addressInput.addEventListener('input', () => updateSuggest());
  addressInput.addEventListener('focus', () => {
    if (addressInput.value.trim()) updateSuggest();
  });
  addressInput.addEventListener('blur', () => {
    setTimeout(() => {
      hideSuggest();
      syncVisibility();
    }, 120);
  });
  addressInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && suggestItems.length) {
      e.preventDefault();
      e.stopPropagation();
      moveSuggest(1);
    } else if (e.key === 'ArrowUp' && suggestItems.length) {
      e.preventDefault();
      e.stopPropagation();
      moveSuggest(-1);
    } else if (e.key === 'Escape' && suggestItems.length) {
      e.preventDefault();
      e.stopPropagation();
      addressInput.value = suggestTyped;
      hideSuggest();
      syncVisibility();
    } else if (e.key === 'Enter') {
      e.stopPropagation();
      if (suggestIndex >= 0 && suggestItems[suggestIndex]) {
        pickSuggest(suggestIndex);
        return;
      }
      hideSuggest();
      const url = normalizeAddress(e.target.value);
      const tab = activeTab();
      if (url && tab) {
        recordSearch(tab, e.target.value);
        navigateTab(tab, url);
        e.target.blur();
      }
      syncVisibility();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (
      /^[0-9]$/.test(e.key) &&
      !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)
    ) {
      if (!heldKeys.has(e.key)) {
        heldKeys.add(e.key);
        heldDigits += e.key;
      }
    }
    if (e.key === 'Escape') {
      if (menuOverlayOpen) {
        closeMenuOverlay();
        return;
      }
      if (!$('#findbar').hidden) {
        closeFindBar();
        return;
      }
      if (!$('#summary-panel').hidden) clearSummaryHighlight();
      for (const id of PANEL_IDS) {
        document.getElementById(id).hidden = true;
      }
      hideSuggest();
      if (widgetGalleryOpen) {
        widgetGalleryOpen = false;
        render();
      } else {
        syncVisibility();
      }
    }
  });
  document.addEventListener('keyup', (e) => {
    if (/^[0-9]$/.test(e.key)) {
      heldKeys.delete(e.key);
      if (!heldKeys.size) heldDigits = '';
    }
  });
  $('#search-input').addEventListener('input', renderSearch);
  $('#search-scope').addEventListener('change', renderSearch);
  for (const id of ['field-content', 'field-link', 'field-memo']) {
    document.getElementById(id).addEventListener('change', renderSearch);
  }
  document.querySelectorAll('#search-mode button').forEach((b) => {
    b.onclick = () => {
      searchMode = b.dataset.searchMode;
      document
        .querySelectorAll('#search-mode button')
        .forEach((x) => x.classList.toggle('on', x === b));
      renderSearch();
    };
  });

  api.onNav(({ tabId, url, title, redirect, inPage }) => {
    const tab = tabById(tabId);
    if (!tab) return;
    const tst = translateState.get(tabId);
    if (
      tst &&
      (tst.kind === 'pdf'
        ? !sameDocumentUrl(tst.url, url)
        : tst.url !== url)
    ) {
      translateState.delete(tabId);
      updateTranslateButton();
      /* schedulePdfViewerSync (via render) moves the viewer
         to the new document or takes it down. */
    }
    const cur = currentNode(tab);
    const expectedUrl = suppressNav.get(tabId) || null;
    const decision = L.navDecision({
      currentUrl: cur ? cur.url : null,
      url,
      redirect: !!redirect,
      inPage: !!inPage,
      expectedUrl,
      chainFresh: (chainUntil.get(tabId) || 0) > Date.now()
    });
    if (decision === 'ignore') return;
    if (decision === 'update') {
      /* Same tab, same node: our own load arriving, its redirect
         chain, a reload, a hash change, or a redirect continuing the
         chain just recorded. The expected-load token is consumed by
         the main navigation it was waiting for; a token that never
         matches must not swallow a later real navigation. */
      if (!inPage) suppressNav.delete(tabId);
      if (redirect || expectedUrl) {
        chainUntil.set(tabId, Date.now() + 15000);
      }
      cur.url = url;
      if (title) cur.title = title;
      cur.lastOpenedAt = Date.now();
      recordPageHistory(tab, url, cur.title);
      render();
      ensureFavicon(tab, []);
      return;
    }
    /* Every other page move is recorded as a new worldline node in
       the same tab: link clicks, form submits, redirect chains that
       start from a settled page (login flows), and SPA moves that
       change the path/query. The previous page stays as the parent,
       so back always has somewhere to go. */
    suppressNav.delete(tabId);
    const node = L.addChild(tab.nodes, cur.id, url, title || '');
    tab.currentNodeId = node.id;
    extEvent('tree.nodeAdded', tab.mode, tab.id, {
      tabId: tab.id, nodeId: node.id, parentId: node.parentId,
      title: node.title || '', url: node.url
    });
    recordPageHistory(tab, url, title || '');
    chainUntil.set(tabId, Date.now() + 15000);
    render();
    ensureFavicon(tab, []);
  });
  if (api.onPdfDetected) {
    api.onPdfDetected(({ tabId, url, fileName }) => {
      knownPdfUrls.set(tabId, { url, fileName: fileName || '' });
      syncVisibility();
    });
  }
  api.onLoading(({ tabId, loading }) => {
    if (!loading) {
      maybeAutoTranslate(tabId);
      /* Page settled: only a short grace period for late redirects,
         after which a redirect is a new move worth recording. */
      const until = chainUntil.get(tabId) || 0;
      chainUntil.set(tabId, Math.min(until, Date.now() + 2000));
    }
  });
  api.onCredOffer((offer) => offerSaveCredential(offer));
  api.onLoginForm(({ tabId, origin }) => {
    const tab = tabById(tabId);
    if (!tab || tab.mode !== 'normal' || tabId !== state.activeTabId) return;
    api
      .pwStatus()
      .then((status) => {
        if (status.configured) {
          showToast(tr('ui.menuPasswordsAutofill'));
        }
      })
      .catch(() => {});
    void origin;
  });
  api.onFavicon(({ tabId, url, favicons }) => {
    const tab = tabById(tabId);
    if (!tab) return;
    const cur = currentNode(tab);
    /* Only for the page the tab is actually on now. */
    if (!cur || L.originOfUrl(cur.url) !== L.originOfUrl(url)) return;
    ensureFavicon(tab, favicons);
  });
  api.onTitle(({ tabId, title, url }) => {
    const tab = tabById(tabId);
    if (!tab) return;
    const cur = currentNode(tab);
    if (cur && (cur.url === url || !url)) {
      cur.title = title;
      renderChrome();
      renderTabs();
      save();
    }
  });
  api.onShortcut(handleShortcut);
  api.onDownload(onDownloadUpdate);
  api.onFindResult(({ tabId, active, total }) => {
    if (tabId !== findTabId) return;
    $('#find-count').textContent = total ? active + '/' + total : '0/0';
  });
  const findInput = $('#find-input');
  findInput.addEventListener('input', () => runFind(true, false));
  findInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') runFind(!e.shiftKey, true);
    else if (e.key === 'Escape') closeFindBar();
  });
  $('#find-next').onclick = () => runFind(true, true);
  $('#find-prev').onclick = () => runFind(false, true);
  $('#find-close').onclick = closeFindBar;
  api.onOpenTab(({ fromTabId, url }) => {
    const from = tabById(fromTabId);
    const mode = from ? from.mode : state.mode;
    const sectionId = from ? from.sectionId : state.activeSection[mode];
    const days =
      mode === 'temp' && from && from.expiresAt
        ? Math.max(0, Math.round((from.expiresAt - Date.now()) / L.DAY_MS))
        : 3;
    newTab(mode, sectionId, url, days);
  });
  if (api.onExtApiRequest) api.onExtApiRequest(handleExtApiRequest);

  const wlPanel = $('#worldline-panel');
  const applyWlSize = () => {
    const size = state.ui && state.ui.worldlinePanel;
    if (size && size.w && size.h) {
      wlPanel.style.width = size.w + 'px';
      wlPanel.style.height = size.h + 'px';
    }
  };
  applyWlSize();
  $('#worldline-resize').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const startX = e.clientX,
      startY = e.clientY;
    const startW = wlPanel.offsetWidth,
      startH = wlPanel.offsetHeight;
    const move = (ev) => {
      /* Leave at least ~200px of live page beside the panel. */
      const w = Math.max(
        280,
        Math.min(window.innerWidth - 248, startW + ev.clientX - startX)
      );
      const h = Math.max(
        180,
        Math.min(window.innerHeight - 144, startH + ev.clientY - startY)
      );
      wlPanel.style.width = w + 'px';
      wlPanel.style.height = h + 'px';
      syncVisibility();
    };
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      if (!state.ui) state.ui = {};
      state.ui.worldlinePanel = {
        w: wlPanel.offsetWidth,
        h: wlPanel.offsetHeight
      };
      save();
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  });

  $('#splash').addEventListener('pointerdown', dismissSplash);
  document.addEventListener(
    'keydown',
    () => {
      if (splashOpen) dismissSplash();
    },
    true
  );
  window.addEventListener('resize', syncVisibility);
  const reportChromeHeight = () => {
    api.chromeHeight($('#chrome').getBoundingClientRect().height);
  };
  new ResizeObserver(reportChromeHeight).observe($('#chrome'));
  reportChromeHeight();
}

/* ---------- startup motion ---------- */

/* Adopted 2026-12-28: the P alone in the centre, its ring drawn
   around it from the centre (about 1.6s), then the P moves left
   and "ararel" moves right to form the Pararel wordmark (the P
   is about 1.25x the ararel font size, close but not touching).
   Plays on every launch; any click or key skips it. The page
   view stays hidden underneath while it plays (see
   syncVisibility) and never shrinks. Artwork lives in
   renderer/splash/ (transparent PNGs; the ground follows the
   theme: white in light, dark navy in dark, in both UIs). */
let splashTimer = null;
let splashRaf = null;
let splashOnDone = null;
function dismissSplash() {
  if (!splashOpen) return;
  splashOpen = false;
  const onDone = splashOnDone;
  splashOnDone = null;
  clearTimeout(splashTimer);
  if (splashRaf) cancelAnimationFrame(splashRaf);
  splashRaf = null;
  const splash = $('#splash');
  splash.classList.add('splash-out');
  setTimeout(() => {
    splash.hidden = true;
    splash.classList.remove('play', 'splash-out');
  }, 260);
  syncVisibility();
  if (onDone) onDone();
}

function maybeShowSplash() {
  if (
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return;
  }
  playSplash();
}

/* Explicit replay from settings: plays even under
   prefers-reduced-motion (the user asked to see it), then
   onDone returns to the screen it was launched from. */
function playSplash(onDone) {
  const splash = $('#splash');
  const canvas = $('#splash-canvas');
  if (!splash || !canvas) {
    if (onDone) onDone();
    return;
  }
  splashOnDone = typeof onDone === 'function' ? onDone : null;
  /* Ground follows the current theme, so the settings replay
     matches too. Read once at play time. */
  const ground =
    document.documentElement.dataset.theme === 'dark'
      ? '#10141e'
      : '#fff';
  /* Clear the previous run's final frame (which contains
     "ararel") and paint the ground BEFORE unhiding, so the
     first visible frame is the P alone, never a flash of the
     finished wordmark while the images load. */
  const ctx = canvas.getContext('2d');
  const dpr0 = window.devicePixelRatio || 1;
  canvas.width = Math.round(window.innerWidth * dpr0);
  canvas.height = Math.round(window.innerHeight * dpr0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = ground;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  splashOpen = true;
  splash.hidden = false;
  splash.classList.remove('play', 'splash-out');
  void splash.offsetWidth; // restart from a clean state
  splash.classList.add('play');
  syncVisibility();

  const images = {};
  let loaded = 0;
  let t0 = null;
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  const frame = (now) => {
    if (!splashOpen) return;
    if (t0 === null) t0 = now;
    const t = (now - t0) / 1000;
    const dpr = window.devicePixelRatio || 1;
    const w = splash.clientWidth;
    const h = splash.clientHeight;
    if (canvas.width !== Math.round(w * dpr) ||
        canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    /* Adopted geometry is in an 1800x900 stage; scale it to fit
       the window without changing the shapes or proportions. */
    const scale = Math.min(w / 1800, h / 900);
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale,
      dpr * (w - 1800 * scale) / 2, dpr * (h - 900 * scale) / 2);
    ctx.fillStyle = ground;
    ctx.fillRect(-w / scale, -h / scale, w / scale * 3, h / scale * 3);
    const ringT = Math.min(1, t / 1.6);
    const splitT = ease(Math.max(0, Math.min(1, (t - 1.8) / 1.0)));
    const pSize = 340;
    const pX = 900 - pSize / 2 - splitT * 225;
    const pY = 280;
    const tw = 640;
    const th = tw * images.text.height / images.text.width;
    const tx = 900 - tw / 2 + splitT * 225;
    const ty = 450 - th / 2;
    if (splitT > 0) {
      ctx.save();
      ctx.globalAlpha = splitT;
      ctx.drawImage(images.text, tx, ty, tw, th);
      /* Two thin parallel rainbow lines under "ararel" (a nod
         to "parallel", like the lines in the wide logo). They
         grow left-to-right as the wordmark splits apart and
         sit clear below the letters. */
      const lineGrad = ctx.createLinearGradient(tx, 0, tx + tw, 0);
      lineGrad.addColorStop(0, '#35e065');
      lineGrad.addColorStop(0.3, '#00d5e8');
      lineGrad.addColorStop(0.55, '#2478ff');
      lineGrad.addColorStop(0.8, '#7b3ff2');
      lineGrad.addColorStop(1, '#ff2fb3');
      ctx.strokeStyle = lineGrad;
      ctx.lineCap = 'round';
      const lineX0 = tx + 12;
      const lineX1 = tx + 12 + (tw - 24) * splitT;
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(lineX0, ty + th + 22);
      ctx.lineTo(lineX1, ty + th + 22);
      ctx.stroke();
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(lineX0, ty + th + 36);
      ctx.lineTo(lineX1, ty + th + 36);
      ctx.stroke();
      ctx.restore();
    }
    ctx.drawImage(images.base, pX, pY, pSize, pSize);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pX + pSize / 2, pY + pSize * 0.51);
    ctx.arc(pX + pSize / 2, pY + pSize * 0.51, 700,
      -Math.PI * 0.75, -Math.PI * 0.75 + ringT * Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    ctx.drawImage(images.ring, pX, pY, pSize, pSize);
    ctx.restore();
    if (t < 3.0) {
      splashRaf = requestAnimationFrame(frame);
    } else {
      dismissSplash();
    }
  };
  const onLoad = () => {
    if (++loaded === 3 && splashOpen) {
      splashRaf = requestAnimationFrame(frame);
    }
  };
  for (const [key, src] of [
    ['base', 'splash/p-base.png'],
    ['ring', 'splash/ring.png'],
    ['text', 'splash/ararel.png']
  ]) {
    const img = new Image();
    img.onload = onLoad;
    img.onerror = dismissSplash;
    img.src = src;
    images[key] = img;
  }
  /* Never hold startup hostage: out by 3.2s whatever happens. */
  splashTimer = setTimeout(dismissSplash, 3200);
}

/* Screenshot fixture (--screenshot-state=tree): a branched tree with
   local example nodes and inline SVG icons, no network. */
function setupTreeScreenshot() {
  const tab = activeTab();
  if (!tab) return;
  const now = Date.now();
  const mk = (parent, url, title, minsAgo) => {
    const n = L.addChild(
      tab.nodes,
      parent.id,
      url,
      title,
      now - minsAgo * 60000
    );
    n.lastOpenedAt = now - minsAgo * 60000;
    return n;
  };
  const root = tab.nodes[tab.rootId];
  root.lastOpenedAt = now - 95 * 60000;
  const wiki = mk(root, 'https://ja.wikipedia.org/', 'Wikipedia', 90);
  const osaka = mk(
    wiki,
    'https://ja.wikipedia.org/wiki/osaka',
    '大坂の陣 - Wikipedia',
    80
  );
  const toyotomi = mk(
    osaka,
    'https://ja.wikipedia.org/wiki/toyotomi',
    '豊臣政権 - Wikipedia',
    70
  );
  const ieyasu = mk(
    osaka,
    'https://ja.wikipedia.org/wiki/ieyasu',
    '徳川家康 - Wikipedia',
    60
  );
  ieyasu.pinned = true;
  const edo = mk(
    osaka,
    'https://ja.wikipedia.org/wiki/edo',
    '江戸幕府 - Wikipedia',
    50
  );
  edo.permanent = true;
  const video = mk(root, 'https://www.youtube.com/', 'YouTube', 40);
  mk(
    video,
    'https://www.youtube.com/watch?v=example',
    '作業用BGM - YouTube',
    35
  );
  const arch = mk(wiki, 'https://wiki.archlinux.jp/', 'ArchWiki', 25);
  const install = mk(
    arch,
    'https://wiki.archlinux.jp/install',
    'インストールガイド - ArchWiki',
    12
  );
  tab.currentNodeId = install.id;
  arch.lastChildId = install.id;
  wiki.lastChildId = arch.id;
  root.lastChildId = wiki.id;
  const iconSvg = (letter, color) =>
    'data:image/svg+xml;base64,' +
    btoa(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
        '<rect width="32" height="32" rx="7" fill="' +
        color +
        '"/>' +
        '<text x="16" y="22" font-size="17" text-anchor="middle" ' +
        'fill="#fff" font-family="sans-serif">' +
        letter +
        '</text></svg>'
    );
  state.favicons = {
    'https://ja.wikipedia.org': {
      data: iconSvg('W', '#5b6472'),
      updatedAt: now,
      lastUsedAt: now
    },
    'https://www.youtube.com': {
      data: iconSvg('Y', '#c4302b'),
      updatedAt: now,
      lastUsedAt: now
    },
    'https://wiki.archlinux.jp': {
      data: iconSvg('A', '#1793d1'),
      updatedAt: now,
      lastUsedAt: now
    }
  };
  void toyotomi;
  state.settings.onboarded = true;
  render();
  showPanel('worldline-panel');
}

/* Screenshot fixture (--screenshot-state=teleporter):
   two other trees/sections linked from the current node,
   plus one dormant portal. */
function setupInheritanceScreenshot(kind) {
  setupTreeScreenshot();
  state.settings.uiStyle = 'pararel';
  state.settings.theme = 'light';
  state.settings.onboarded = true;
  applySettings();
  const tab = activeTab();
  const now = Date.now();
  const ensure = (sec) => {
    if (!state.sections.normal.some((x) => x.id === sec.id)) {
      state.sections.normal.push(sec);
    }
  };
  ensure({ id: 'research', name: '研究', parentId: 'main', syncEnabled: true });
  ensure({ id: 'paper-a', name: '論文A調査', parentId: 'research', syncEnabled: true });
  ensure({ id: 'private-notes', name: '個人メモ', parentId: 'main', syncEnabled: false });
  L.normalizeSections(state.sections);
  const childTab = makeTab('normal', 'paper-a');
  childTab.parentTabId = tab.id;
  const cRoot = childTab.nodes[childTab.rootId];
  const paper = L.addChild(
    childTab.nodes, cRoot.id,
    'https://arxiv.org/abs/1907.11692', 'RoBERTa論文', now - 3600000
  );
  childTab.currentNodeId = paper.id;
  state.tabs.push(childTab);
  L.normalizeTabs(state.tabs);
  render();
  if (kind === 'treesections') {
    showPanel('worldline-panel');
    renderWorldline();
  } else if (kind === 'sectiontree') {
    showPanel('section-panel');
    renderSectionPanel();
  } else if (kind === 'syncsettings') {
    openDialog(tr('inheritance.syncSections'), (body) => {
      syncSettingsFields(body, () => {});
    });
  } else {
    /* Detach dialog over the tree panel, subtree pre-selected. */
    showPanel('worldline-panel');
    renderWorldline();
    const cur = currentNode(tab);
    const ids = L.subtreeIds(tab.nodes, cur.parentId || cur.id).filter(
      (id) => id !== tab.rootId
    );
    openDetachDialog(tab, ids.length ? ids : [cur.id]);
  }
}
function setupTeleporterScreenshot(kind) {
  setupTreeScreenshot();
  $('#worldline-panel').hidden = true;
  const tab = activeTab();
  const now = Date.now();
  if (!state.sections.normal.some((x) => x.id === 'research')) {
    state.sections.normal.push({ id: 'research', name: '研究' });
  }
  if (!state.sections.normal.some((x) => x.id === 'personal')) {
    state.sections.normal.push({ id: 'personal', name: '個人' });
  }
  const researchTab = makeTab('normal', 'research');
  const rRoot = researchTab.nodes[researchTab.rootId];
  const roberta = L.addChild(
    researchTab.nodes, rRoot.id,
    'https://arxiv.org/abs/1907.11692', 'RoBERTa論文', now - 3600000
  );
  researchTab.currentNodeId = roberta.id;
  const personalTab = makeTab('normal', 'personal');
  const pRoot = personalTab.nodes[personalTab.rootId];
  const note = L.addChild(
    personalTab.nodes, pRoot.id,
    'https://example.com/notes', '実験ノート', now - 7200000
  );
  personalTab.currentNodeId = note.id;
  state.tabs.push(researchTab, personalTab);
  const cur = currentNode(tab);
  state.teleporters = [
    L.createTeleporter(
      teleporterEntryFor(tab, cur),
      teleporterEntryFor(researchTab, roberta),
      '引用つながり', '#8b5cf6', now
    ),
    L.createTeleporter(
      teleporterEntryFor(tab, cur),
      teleporterEntryFor(personalTab, note),
      '実験メモ', '#22c55e', now
    ),
    L.createTeleporter(
      teleporterEntryFor(tab, cur),
      {
        tabId: 'tab-gone', mode: 'normal', sectionId: 'main',
        nodeId: 'node-gone', url: 'https://example.invalid/old',
        title: '消えたページ'
      },
      '旧リンク', '#ef4444', now
    )
  ];
  state.settings.onboarded = true;
  state.settings.theme = 'light';
  state.settings.navHoverMode =
    kind === 'gravity'
      ? 'gravity'
      : kind === 'cascade'
        ? 'cascade'
        : kind === 'hc'
          ? 'hoverclick'
          : kind === 'vertical'
            ? 'hoverclick-vertical'
            : kind === 'clhc'
              ? 'hoverclick-cascade-layout'
              : 'hoverclick-tree-view';
  applySettings();
  const page =
    'data:text/html;charset=utf-8,' +
    encodeURIComponent(
      '<title>インストールガイド - ArchWiki</title>' +
        '<body style="margin:0;font-family:sans-serif;background:linear-gradient(135deg,#0ea5e9,#8b5cf6 55%,#ec4899)">' +
        '<h1 style="color:#fff;padding:48px;font-size:52px">インストールガイド</h1>' +
        '<p style="color:#fff;padding:0 48px;font-size:24px;max-width:640px">' +
        'Teleporterのポータルが右下に出ます。ページは縮みません。</p></body>'
    );
  render();
  suppressNav.set(tab.id, page);
  api.viewLoad(viewTab(tab), page);
  setTimeout(() => {
    tab.currentNodeId = cur.id;
    render();
    if (kind === 'list') {
      openTeleporterListDialog();
    } else if (kind === 'cascade') {
      openBranchMenu('forward');
    } else {
      openCrossHover();
      if (crossHover && state.teleporters.length) {
        crossHover.portalId = state.teleporters[0].id;
        renderCrossHover();
      }
    }
  }, 700);
}

/* ---------- init ---------- */

/* ParadoX API for extensions (renderer side). The main process
   has already verified the caller extension and its
   paradoxRead / paradoxWrite manifest permissions; here the
   mode scope is enforced again: an extension only ever sees
   tabs/sections of the mode its page was opened from, and a
   temp-mode caller only its own tab. Secret / temp data never
   reaches a normal-mode extension, and vice versa. */
function extApiScopedTabs(ctx) {
  return state.tabs.filter(
    (t) => t.mode === ctx.mode && (ctx.mode !== 'temp' || t.id === ctx.tabId)
  );
}

function extApiTabInfo(tab) {
  const node = currentNode(tab);
  return {
    id: tab.id,
    mode: tab.mode,
    sectionId: tab.sectionId,
    active: tab.id === state.activeTabId,
    currentNodeId: tab.currentNodeId,
    title: node ? node.title || '' : '',
    url: node ? node.url : ''
  };
}

/* Pararel API (window.pararel, a1.2) renderer side. Main has
   already checked the per-feature permission; here the mode
   scope is enforced again. Teleporter links are only visible
   when both ends are in the caller's mode (temp: both ends in
   its own tab), so a normal-mode extension never learns a
   secret/temp node URL through a cross-mode link, and API
   jumps stay inside the caller's mode even though the UI can
   jump across modes. Settings-shaped surfaces (navigation,
   appearance, language, translation settings, shortcuts) are
   global app settings, gated by their own permissions. */
function extPararelScopedEntries(req) {
  return teleporterEntries().filter(
    (e) =>
      e.mode === req.mode && (req.mode !== 'temp' || e.tabId === req.tabId)
  );
}
function extPararelLinkVisible(req, link) {
  const endOk = (end) =>
    end &&
    end.mode === req.mode &&
    (req.mode !== 'temp' || end.tabId === req.tabId);
  return endOk(link.a) && endOk(link.b);
}
function extPararelLinkInfo(req, link) {
  const entries = extPararelScopedEntries(req);
  const endInfo = (end) => ({
    tabId: end.tabId,
    mode: end.mode,
    sectionId: end.sectionId,
    nodeId: end.nodeId,
    url: end.url,
    title: end.title || ''
  });
  const dormant =
    !L.resolveTeleporterEnd(link.a, entries, null) ||
    !L.resolveTeleporterEnd(link.b, entries, null);
  return {
    id: link.id,
    name: link.name || '',
    color: link.color || '',
    createdAt: link.createdAt || null,
    dormant,
    a: endInfo(link.a),
    b: endInfo(link.b)
  };
}
function extPararelFindLink(req, id) {
  const link = (state.teleporters || []).find((l) => l.id === id);
  if (!link || !extPararelLinkVisible(req, link)) {
    throw new Error(tr('pararelApi.notFound', { id: String(id || '') }));
  }
  return link;
}
function extPararelEndEntry(req, scoped, spec, fallbackTab) {
  const tabId = spec && spec.tabId ? spec.tabId : fallbackTab && fallbackTab.id;
  const tab = scoped.find((t) => t.id === tabId) || null;
  if (!tab) throw new Error(tr('api.tabNotFound'));
  const nodeId = spec && spec.nodeId ? spec.nodeId : tab.currentNodeId;
  const node = tab.nodes[nodeId];
  if (!node) throw new Error(tr('api.nodeNotFound'));
  if (node.url === HOME) {
    throw new Error(tr('pararelApi.invalidArgument', { field: 'nodeId' }));
  }
  return teleporterEntryFor(tab, node);
}
function extPararelAppearance() {
  const s = settings();
  const bg = (target) => {
    const cfg = s.backgrounds[target] || {};
    return {
      mode: cfg.mode || 'default',
      intervalSec: cfg.intervalSec || null,
      images: (cfg.images || []).map((i) => ({
        id: i.id,
        name: i.name || ''
      }))
    };
  };
  return {
    uiStyle: s.uiStyle === 'rainbow' ? 'rainbow' : 'pararel',
    theme: s.theme,
    colorTheme: s.colorTheme,
    backgroundBlur: s.backgroundBlur !== false,
    backgrounds: { chrome: bg('chrome'), home: bg('home') }
  };
}
function extPararelShortcuts() {
  const eff = L.effectiveShortcuts(state.shortcuts || {});
  return L.SHORTCUT_ACTIONS.map(([action, labelKey, combo]) => ({
    action,
    label: tr(labelKey),
    combo: eff[action],
    defaultCombo: combo,
    custom: Object.prototype.hasOwnProperty.call(
      state.shortcuts || {},
      action
    )
  }));
}
async function handlePararelApiRequest(req, args, scoped, needTab) {
  const s = settings();
  switch (req.method) {
    case 'pararel.teleporter.list':
      return (state.teleporters || [])
        .filter((l) => extPararelLinkVisible(req, l))
        .map((l) => extPararelLinkInfo(req, l));
    case 'pararel.teleporter.get':
      return extPararelLinkInfo(req, extPararelFindLink(req, args.id));
    case 'pararel.teleporter.create': {
      const fallback = needTab(null);
      const a = extPararelEndEntry(req, scoped, args.a, fallback);
      const b = extPararelEndEntry(req, scoped, args.b, null);
      if (a.tabId === b.tabId && a.nodeId === b.nodeId) {
        throw new Error(tr('teleporter.sameNode'));
      }
      const dup = (state.teleporters || []).some(
        (l) =>
          (l.a.nodeId === a.nodeId && l.b.nodeId === b.nodeId) ||
          (l.a.nodeId === b.nodeId && l.b.nodeId === a.nodeId)
      );
      if (dup) throw new Error(tr('teleporter.alreadyLinked'));
      const color =
        args.color == null ? undefined : PApi.cleanColor(args.color);
      if (
        args.color != null &&
        (!color || !L.TELEPORTER_COLORS.includes(color))
      ) {
        throw new Error(tr('pararelApi.invalidArgument', { field: 'color' }));
      }
      const link = L.createTeleporter(
        a,
        b,
        PApi.cleanString(args.name, 200),
        color
      );
      if (!Array.isArray(state.teleporters)) state.teleporters = [];
      state.teleporters.push(link);
      save();
      render();
      return extPararelLinkInfo(req, link);
    }
    case 'pararel.teleporter.update': {
      const link = extPararelFindLink(req, args.id);
      if ('name' in args) link.name = PApi.cleanString(args.name, 200);
      if ('color' in args) {
        const color = PApi.cleanColor(args.color);
        if (!color || !L.TELEPORTER_COLORS.includes(color)) {
          throw new Error(
            tr('pararelApi.invalidArgument', { field: 'color' })
          );
        }
        link.color = color;
      }
      save();
      render();
      return extPararelLinkInfo(req, link);
    }
    case 'pararel.teleporter.remove': {
      const link = extPararelFindLink(req, args.id);
      state.teleporters = (state.teleporters || []).filter(
        (l) => l.id !== link.id
      );
      save();
      render();
      return { removed: link.id };
    }
    case 'pararel.teleporter.jump': {
      const link = extPararelFindLink(req, args.id);
      const fromTab = args.fromTabId
        ? needTab(args.fromTabId)
        : needTab(null);
      const fromNodeId = args.fromNodeId || fromTab.currentNodeId;
      let portal = portalsFor(fromTab, fromNodeId).find(
        (p) => p.link.id === link.id
      );
      if (!portal) {
        /* No explicit origin on this link: jump from side a
           to side b, resolved inside the caller's scope. */
        const entries = extPararelScopedEntries(req);
        const resolved = L.resolveTeleporterEnd(link.b, entries, null);
        portal = {
          link,
          side: 'a',
          otherSide: 'b',
          other: link.b,
          resolved: resolved ? resolved.entry : null,
          dormant: !resolved
        };
      }
      if (portal.dormant || !portal.resolved) {
        throw new Error(tr('teleporter.dormant'));
      }
      if (!jumpThroughTeleporter(portal)) {
        throw new Error(tr('teleporter.dormant'));
      }
      const tab = activeTab();
      return {
        linkId: link.id,
        tabId: tab ? tab.id : null,
        nodeId: tab ? tab.currentNodeId : null,
        sectionId: tab ? tab.sectionId : null,
        mode: tab ? tab.mode : null
      };
    }
    case 'pararel.navigation.listModes':
      return PApi.NAVIGATION_MODES.map((id) => ({
        id,
        current: (s.navHoverMode || 'cascade') === id
      }));
    case 'pararel.navigation.get':
      return {
        mode: s.navHoverMode || 'cascade',
        ancestorCount: [0, 1, 2, 3, 4, 5].includes(s.hcAncestorCount)
          ? s.hcAncestorCount
          : 3,
        modes: [...PApi.NAVIGATION_MODES]
      };
    case 'pararel.navigation.set': {
      const { patch, error } = PApi.validateNavigationPatch(args);
      if (error) {
        throw new Error(tr('pararelApi.invalidArgument', { field: error }));
      }
      if ('mode' in patch) s.navHoverMode = patch.mode;
      if ('ancestorCount' in patch) s.hcAncestorCount = patch.ancestorCount;
      closeBranchMenu();
      closeMiniTree();
      closeCrossHover({ restoreFocus: false });
      save();
      renderChrome();
      return handlePararelApiRequest(
        { ...req, method: 'pararel.navigation.get' },
        {},
        scoped,
        needTab
      );
    }
    case 'pararel.translation.getSettings':
      return {
        auto: s.translateAuto === true,
        target: s.translateTarget || '',
        pdfViewer: s.pdfViewer === 'builtin' ? 'builtin' : 'pararel',
        excludedSites: [...(s.translateExcludedSites || [])]
      };
    case 'pararel.translation.setSettings': {
      const { patch, error } = PApi.validateTranslationPatch(args);
      if (error) {
        throw new Error(tr('pararelApi.invalidArgument', { field: error }));
      }
      if ('auto' in patch) s.translateAuto = patch.auto;
      if ('target' in patch) s.translateTarget = patch.target;
      if ('pdfViewer' in patch) {
        s.pdfViewer = patch.pdfViewer;
        syncVisibility();
      }
      if ('excludedSites' in patch) {
        s.translateExcludedSites = patch.excludedSites;
      }
      save();
      return handlePararelApiRequest(
        { ...req, method: 'pararel.translation.getSettings' },
        {},
        scoped,
        needTab
      );
    }
    case 'pararel.appearance.get':
      return extPararelAppearance();
    case 'pararel.appearance.listBackgrounds': {
      const presets = await bgPresets();
      return presets.map((p) => ({ id: p.id, name: p.name || '' }));
    }
    case 'pararel.appearance.set': {
      const { patch, error } = PApi.validateAppearancePatch(args);
      if (error) {
        throw new Error(tr('pararelApi.invalidArgument', { field: error }));
      }
      if ('uiStyle' in patch) s.uiStyle = patch.uiStyle;
      if ('theme' in patch) s.theme = patch.theme;
      if ('colorTheme' in patch) s.colorTheme = patch.colorTheme;
      if ('backgroundBlur' in patch) {
        s.backgroundBlur = patch.backgroundBlur;
      }
      if (patch.background) {
        const { target, presetId } = patch.background;
        const cfg = s.backgrounds[target];
        if (presetId === null) {
          cfg.mode = 'default';
          cfg.images = [];
        } else {
          const presets = await bgPresets();
          const preset = presets.find((p) => p.id === presetId);
          if (!preset) {
            throw new Error(
              tr('pararelApi.invalidArgument', {
                field: 'background.presetId'
              })
            );
          }
          cfg.mode = 'image';
          cfg.images = [{ id: preset.id, name: preset.name || '' }];
        }
      }
      applySettings();
      save();
      renderChrome();
      return extPararelAppearance();
    }
    case 'pararel.language.current':
      return {
        code: s.language || 'ja',
        effective: I18n.getLanguage()
      };
    case 'pararel.language.list':
      return {
        current: s.language || 'ja',
        effective: I18n.getLanguage(),
        languages: I18n.availableLanguages().map((l) => ({
          code: l.code,
          label: l.label,
          nativeLabel: l.nativeLabel
        })),
        invalidPackFiles: [...(userLanguagePackInfo.errors || [])]
      };
    case 'pararel.language.set': {
      const code = String(args.code || '');
      const known =
        code === 'auto' ||
        I18n.availableLanguages().some((l) => l.code === code);
      if (!known) {
        throw new Error(tr('pararelApi.invalidArgument', { field: 'code' }));
      }
      s.language = code;
      applySettings();
      save();
      closeBranchMenu();
      closeMiniTree();
      closeCrossHover({ restoreFocus: false });
      render();
      return { code: s.language, effective: I18n.getLanguage() };
    }
    case 'pararel.language.reload':
      await loadUserLanguagePacks();
      applySettings();
      render();
      return handlePararelApiRequest(
        { ...req, method: 'pararel.language.list' },
        {},
        scoped,
        needTab
      );
    case 'pararel.sync.now': {
      /* Sync itself is normal-mode data; a secret/temp caller
         must not trigger it or learn its result. */
      if (req.mode !== 'normal') {
        throw new Error(
          tr('pararelApi.permissionDenied', {
            permission: 'pararelSyncControl'
          })
        );
      }
      const res = await runSync(true);
      const status = await refreshSyncStatus();
      if (!res || !res.ok) {
        throw new Error(
          (res && res.error) || tr('ui.syncIsDisabled')
        );
      }
      return {
        synced: true,
        lastSyncAt: status ? status.lastSyncAt : null,
        lastVersion: status ? status.lastVersion : null
      };
    }
    case 'pararel.summary.getSettings':
      return {
        count: summaryCountSetting(),
        showTranslation: summaryShowTranslationSetting(),
        target: translateTargetLang()
      };
    case 'pararel.summary.setSettings': {
      const { patch, error } = PApi.validateSummaryPatch(args);
      if (error) {
        throw new Error(tr('pararelApi.invalidArgument', { field: error }));
      }
      if ('count' in patch) s.summaryCount = patch.count;
      if ('showTranslation' in patch) {
        s.summaryShowTranslation = patch.showTranslation;
      }
      save();
      if (!$('#summary-panel').hidden) renderSummaryPanel();
      return handlePararelApiRequest(
        { ...req, method: 'pararel.summary.getSettings' },
        {},
        scoped,
        needTab
      );
    }
    case 'pararel.summary.open': {
      const tab = needTab(args.tabId || null);
      if (tab.id !== state.activeTabId) activateTab(tab.id);
      showPanel('summary-panel');
      updateSummaryButton();
      /* Do not hold the API reply for a possible model
         download; the panel shows its busy state. */
      runSummary(tab.id);
      return { opened: true, tabId: tab.id };
    }
    case 'pararel.summary.close':
      closeSummaryPanel();
      return { closed: true };
    case 'pararel.shortcuts.list':
      return extPararelShortcuts();
    case 'pararel.shortcuts.set': {
      const action = String(args.action || '');
      if (!L.SHORTCUT_ACTIONS.some(([a]) => a === action)) {
        throw new Error(
          tr('pararelApi.invalidArgument', { field: 'action' })
        );
      }
      if (!PApi.isValidCombo(args.combo)) {
        throw new Error(tr('pararelApi.invalidArgument', { field: 'combo' }));
      }
      if (!state.shortcuts || typeof state.shortcuts !== 'object') {
        state.shortcuts = {};
      }
      state.shortcuts[action] = args.combo;
      if (api.setShortcuts) api.setShortcuts(state.shortcuts, false);
      save();
      return extPararelShortcuts().find((x) => x.action === action);
    }
    case 'pararel.shortcuts.reset': {
      if (!state.shortcuts || typeof state.shortcuts !== 'object') {
        state.shortcuts = {};
      }
      if (args.action) {
        const action = String(args.action);
        if (!L.SHORTCUT_ACTIONS.some(([a]) => a === action)) {
          throw new Error(
            tr('pararelApi.invalidArgument', { field: 'action' })
          );
        }
        delete state.shortcuts[action];
      } else {
        state.shortcuts = {};
      }
      if (api.setShortcuts) api.setShortcuts(state.shortcuts, false);
      save();
      return extPararelShortcuts();
    }
    /* a1.2: inheritance / section tree / per-section sync.
       Everything stays inside the caller's mode; temp callers
       only see their own tab and its section. */
    case 'pararel.inheritance.get': {
      const tab = needTab(args.tabId || null);
      const sec = sectionOf(tab);
      return {
        tab: {
          id: tab.id,
          parentTabId: tab.parentTabId || null,
          inheritedFromTabId: tab.inheritedFromTabId || null,
          inheritedAt: tab.inheritedAt || null
        },
        section: sec
          ? {
              id: sec.id,
              name: sec.name,
              parentId: sec.parentId || null,
              inheritedFromSectionId: sec.inheritedFromSectionId || null,
              inheritedAt: sec.inheritedAt || null,
              syncEnabled: L.sectionSyncEnabled(sec)
            }
          : null,
        snapshot: true
      };
    }
    case 'pararel.inheritance.detach': {
      const tab = needTab(args.tabId || null);
      let ids = Array.isArray(args.nodeIds)
        ? args.nodeIds.filter((id) => typeof id === 'string')
        : [];
      if (!ids.length && args.nodeId) {
        ids = L.subtreeIds(tab.nodes, args.nodeId);
      }
      ids = ids.filter((id) => id !== tab.rootId && tab.nodes[id]);
      if (!ids.length) {
        throw new Error(
          tr('pararelApi.invalidArgument', { field: 'nodeIds' })
        );
      }
      const destination =
        args.destination === 'section' ? 'section' : 'tab';
      const result = await detachSelection(tab, ids, destination, {
        name: PApi.cleanString(args.name, 200) || undefined,
        syncEnabled:
          typeof args.syncEnabled === 'boolean'
            ? args.syncEnabled
            : undefined
      });
      return {
        tabId: result.tab.id,
        sectionId: result.tab.sectionId,
        parentTabId: result.tab.parentTabId || null,
        movedNodeIds: result.movedIds,
        teleporterId: result.link ? result.link.id : null,
        childSectionId: result.section ? result.section.id : null,
        clonedTabIds: result.clones.map((t) => t.id)
      };
    }
    case 'pararel.inheritance.createChildSection': {
      const tab = needTab(args.tabId || null);
      const parentSec = args.sectionId
        ? sectionById(req.mode, args.sectionId)
        : sectionOf(tab);
      if (
        !parentSec ||
        (req.mode === 'temp' && parentSec.id !== tab.sectionId)
      ) {
        throw new Error(tr('api.sectionNotFound'));
      }
      const created = await createInheritedChildSection(
        parentSec,
        PApi.cleanString(args.name, 200) || undefined,
        {
          mode: req.mode,
          syncEnabled:
            typeof args.syncEnabled === 'boolean'
              ? args.syncEnabled
              : undefined
        }
      );
      save();
      render();
      return {
        sectionId: created.section.id,
        parentId: created.section.parentId,
        syncEnabled: L.sectionSyncEnabled(created.section),
        clonedTabIds: created.clones.map((c) => c.tab.id)
      };
    }
    case 'pararel.sectionTree.list': {
      const ownTab = scoped[0] || null;
      const rows = L.sectionTreeRows(state.sections[req.mode] || []);
      return rows
        .filter(
          ({ section }) =>
            req.mode !== 'temp' ||
            (ownTab && section.id === ownTab.sectionId)
        )
        .map(({ section, depth, childCount }) => ({
          id: section.id,
          name: section.name,
          parentId: section.parentId || null,
          depth,
          childCount,
          syncEnabled: L.sectionSyncEnabled(section),
          tabCount: state.tabs.filter(
            (t) => t.mode === req.mode && t.sectionId === section.id
          ).length
        }));
    }
    case 'pararel.sectionTree.setParent': {
      if (req.mode === 'temp') {
        throw new Error(tr('api.sectionNotFound'));
      }
      const ok = L.setSectionParent(
        state.sections[req.mode] || [],
        args.sectionId,
        args.parentId || null
      );
      if (!ok) {
        throw new Error(
          tr('pararelApi.invalidArgument', { field: 'parentId' })
        );
      }
      save();
      render();
      return { sectionId: args.sectionId, parentId: args.parentId || null };
    }
    case 'pararel.tabTree.list': {
      return L.tabTreeRows(scoped).map(({ tab, depth, childCount }) => ({
        id: tab.id,
        sectionId: tab.sectionId,
        parentTabId: tab.parentTabId || null,
        depth,
        childCount,
        title: nodeDisplayTitle(currentNode(tab)),
        url: currentNode(tab) ? currentNode(tab).url : ''
      }));
    }
    case 'pararel.tabTree.setParent': {
      const tab = needTab(args.tabId || null);
      const parent = args.parentTabId
        ? scoped.find((t) => t.id === args.parentTabId)
        : null;
      if (args.parentTabId && !parent) {
        throw new Error(tr('api.tabNotFound'));
      }
      const ok = L.setTabParent(state.tabs, tab.id, args.parentTabId || null);
      if (!ok) {
        throw new Error(
          tr('pararelApi.invalidArgument', { field: 'parentTabId' })
        );
      }
      save();
      render();
      return { tabId: tab.id, parentTabId: tab.parentTabId || null };
    }
    case 'pararel.sectionSync.list': {
      if (req.mode === 'secret') return [];
      const ownTab = scoped[0] || null;
      return L.sectionTreeRows(state.sections[req.mode] || [])
        .filter(
          ({ section }) =>
            req.mode !== 'temp' ||
            (ownTab && section.id === ownTab.sectionId)
        )
        .map(({ section, depth }) => ({
          sectionId: section.id,
          name: section.name,
          parentId: section.parentId || null,
          depth,
          syncEnabled: L.sectionSyncEnabled(section)
        }));
    }
    case 'pararel.sectionSync.set': {
      if (req.mode === 'secret') {
        throw new Error(
          tr('pararelApi.invalidArgument', { field: 'sectionId' })
        );
      }
      const sec = sectionById(req.mode, args.sectionId);
      const ownTab = scoped[0] || null;
      if (
        !sec ||
        typeof args.enabled !== 'boolean' ||
        (req.mode === 'temp' && (!ownTab || sec.id !== ownTab.sectionId))
      ) {
        throw new Error(
          tr('pararelApi.invalidArgument', { field: 'sectionId' })
        );
      }
      setSectionSyncEnabled(req.mode, sec, args.enabled);
      return { sectionId: sec.id, syncEnabled: L.sectionSyncEnabled(sec) };
    }
    default:
      throw new Error(tr('api.unknownMethod', { method: req.method }));
  }
}

async function handleExtApiRequest(req) {
  const reply = (payload) => api.extApiRespond(req.requestId, payload);
  try {
    const args = req.args || {};
    const scoped = extApiScopedTabs(req);
    const scopedTab = (tabId) => scoped.find((t) => t.id === tabId) || null;
    const needTab = (tabId) => {
      const tab = tabId ? scopedTab(tabId) : scopedTab(req.tabId) || scoped[0];
      if (!tab) throw new Error(tr('api.tabNotFound'));
      return tab;
    };
    let result;
    if (req.method.startsWith('pararel.')) {
      result = await handlePararelApiRequest(req, args, scoped, needTab);
      reply({ ok: true, result });
      return;
    }
    switch (req.method) {
      case 'tabs.list':
        result = scoped.map(extApiTabInfo);
        break;
      case 'tabs.current': {
        const tab =
          scopedTab(req.tabId) ||
          scoped.find((t) => t.id === state.activeTabId) ||
          scoped[0];
        result = tab ? extApiTabInfo(tab) : null;
        break;
      }
      case 'tree.get': {
        const tab = needTab(args.tabId);
        result = {
          tabId: tab.id,
          rootId: tab.rootId,
          currentNodeId: tab.currentNodeId,
          nodes: Object.values(tab.nodes).map((n) => ({
            id: n.id,
            parentId: n.parentId,
            children: [...(n.children || [])],
            title: n.title || '',
            url: n.url,
            createdAt: n.createdAt || null,
            lastOpenedAt: n.lastOpenedAt || null,
            pinned: !!n.pinned,
            permanent: !!n.permanent
          }))
        };
        break;
      }
      case 'library.list': {
        const limit = Math.max(
          1, Math.min(500, Number(args.limit) || 100)
        );
        result = [...state.library]
          .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))
          .slice(0, limit)
          .map(extLibraryItem);
        break;
      }
      case 'sections.list':
        result = (state.sections[req.mode] || []).map((sec) => ({
          id: sec.id,
          name: sec.name,
          active: state.activeSection[req.mode] === sec.id,
          tabCount: scoped.filter((t) => t.sectionId === sec.id).length
        }));
        break;
      case 'tree.jump': {
        const tab = needTab(args.tabId);
        if (!tab.nodes[args.nodeId]) throw new Error(tr('api.nodeNotFound'));
        if (tab.id !== state.activeTabId) activateTab(tab.id);
        jumpToNode(tab, args.nodeId);
        result = extApiTabInfo(tab);
        break;
      }
      case 'tabs.open': {
        const url = normalizeAddress(String(args.url || ''));
        if (!url) throw new Error(tr('api.invalidUrl'));
        const sections = state.sections[req.mode] || [];
        const sectionId = sections.some((s) => s.id === args.sectionId)
          ? args.sectionId
          : state.activeSection[req.mode];
        const tab = newTab(req.mode, sectionId, url);
        result = extApiTabInfo(tab);
        break;
      }
      case 'tabs.activate': {
        const tab = needTab(args.tabId);
        activateTab(tab.id);
        result = extApiTabInfo(tab);
        break;
      }
      case 'tabs.close': {
        const tab = needTab(args.tabId);
        closeTab(tab.id);
        result = { closed: tab.id };
        break;
      }
      case 'sections.activate': {
        const sections = state.sections[req.mode] || [];
        if (!sections.some((s) => s.id === args.sectionId)) {
          throw new Error(tr('api.sectionNotFound'));
        }
        if (state.mode !== req.mode) switchMode(req.mode);
        selectSection(args.sectionId);
        result = { sectionId: args.sectionId };
        break;
      }
      default:
        throw new Error(tr('api.unknownMethod', { method: req.method }));
    }
    reply({ ok: true, result });
  } catch (err) {
    reply({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

async function init() {
  const loaded = await api.loadState();
  state =
    loaded && Array.isArray(loaded.tabs) && loaded.tabs.length
      ? loaded
      : defaultState();
  if (!state.sections || typeof state.sections !== 'object') {
    state.sections = {};
  }
  if (!state.activeSection || typeof state.activeSection !== 'object') {
    state.activeSection = {};
  }
  for (const mode of ['normal', 'secret', 'temp']) {
    if (!state.sections[mode] || !state.sections[mode].length) {
      state.sections[mode] = [{ id: 'main', name: 'メイン' }];
    }
    if (!state.activeSection[mode]) state.activeSection[mode] = 'main';
  }
  if (!tabById(state.activeTabId)) {
    state.activeTabId = state.tabs[0].id;
    state.mode = state.tabs[0].mode;
  }
  /* Per-mode active tab memory (added in 0.3.6): validate each entry
     really belongs to its mode, then seed from the active tab. */
  if (!state.activeTabByMode) {
    state.activeTabByMode = { normal: null, secret: null, temp: null };
  }
  for (const mode of ['normal', 'secret', 'temp']) {
    const remembered = tabById(state.activeTabByMode[mode]);
    if (!remembered || remembered.mode !== mode) {
      state.activeTabByMode[mode] = null;
    }
  }
  rememberActive(activeTab());
  if (activeTab()) state.mode = activeTab().mode;
  if (!Array.isArray(state.widgets)) state.widgets = [];
  L.normalizeSections(state.sections);
  L.normalizeTabs(state.tabs);
  if (!Array.isArray(state.syncSectionDisabled)) {
    state.syncSectionDisabled = [];
  }
  state.teleporters = L.normalizeTeleporters(state.teleporters);
  if (!Array.isArray(state.bookmarks)) state.bookmarks = [];
  /* Persistent favicon cache (normal mode only): validate + trim
     whatever a previous version left behind. */
  state.favicons = L.pruneFaviconCache(
    state.favicons && typeof state.favicons === 'object' ? state.favicons : {}
  );
  /* Remove the retired LINE seed even for users who already received
     it, and prune its id from the persisted tile order. */
  const bookmarkCount = state.bookmarks.length;
  state.bookmarks = L.removeSeededLineBookmarks(state.bookmarks);
  let bookmarksChanged = state.bookmarks.length !== bookmarkCount;
  if (bookmarksChanged && Array.isArray(state.tileOrder)) {
    const liveTileIds = new Set([
      ...state.widgets.map((w) => w.id),
      ...state.bookmarks.map((b) => b.id)
    ]);
    state.tileOrder = state.tileOrder.filter((id) => liveTileIds.has(id));
  }
  if (!state.seededWebApps) {
    /* One-time seed for existing users; the flag keeps deleted
       tiles deleted. */
    const have = new Set(state.bookmarks.map((b) => b.url));
    for (const bm of webAppBookmarks()) {
      if (!have.has(bm.url)) state.bookmarks.push(bm);
    }
    state.seededWebApps = true;
    bookmarksChanged = true;
  }
  if (bookmarksChanged) save();
  if (!Array.isArray(state.pageHistory)) {
    /* Seed once from existing normal-mode worldline nodes so
       the history list is not empty for existing users. */
    const seen = new Map();
    for (const tab of state.tabs) {
      if (tab.mode !== 'normal') continue;
      for (const node of Object.values(tab.nodes)) {
        if (!node.url || node.url === HOME) continue;
        const at = node.lastOpenedAt || node.createdAt || 0;
        if (!seen.has(node.url) || seen.get(node.url).at < at) {
          seen.set(node.url, { url: node.url, title: node.title || '', at });
        }
      }
    }
    state.pageHistory = [...seen.values()]
      .sort((a, b) => b.at - a.at)
      .slice(0, 500);
  }
  state.pageHistory = state.pageHistory
    .filter((h) => h && typeof h.url === 'string' && h.url)
    .slice(0, 500);
  if (!Array.isArray(state.searchHistory)) state.searchHistory = [];
  state.searchHistory = state.searchHistory
    .filter((h) => h && typeof h.q === 'string' && h.q)
    .slice(0, 100);
  if (!state.shortcuts || typeof state.shortcuts !== 'object') {
    state.shortcuts = {};
  }
  if (api.setShortcuts) api.setShortcuts(state.shortcuts, false);
  state.settings = Ai.normalizeSettings(state.settings);
  applySectionSettings(state.mode, state.activeSection[state.mode]);
  await loadUserLanguagePacks();
  bindEvents();
  applySettings();
  refreshExtensions();
  refreshSyncStatus().then(() => {
    if (syncStatusCache && syncStatusCache.enabled) runSync(false);
  });
  refreshUpdateStatus().then(() => {
    checkUpdate(false);
  });
  await checkExpiry();
  const tab = activeTab();
  if (tab && !isHome(tab)) {
    suppressNav.set(tab.id, currentNode(tab).url);
    await api.viewLoad(viewTab(tab), currentNode(tab).url);
  }
  render();
  extEventsReady = true;
  const shot = /[?&]screenshot=(onboarding[a-z-]*|firsttutorial[1-6]?|splashreplay|splashplaying(?:rainbowdark|dark|light)?|settings|ai|light|tree|hoverclickvertical|hoverclick|clhchover|clhc|tvhc|gravity|teleporter(?:gravity|cascade|list|hc|vertical|clhc)?|inheritance|sectiontree|syncsettings|treesections|uipolareldark|uipararel|uirainbowdark|uirainbow|rainbowphotodark|rainbowphoto|i18n-[a-z]{2}|bgsettings|bghome|menulight|menudark|menuaudit|menushow\d+|menushowdark\d+|tabmenu|widgetmenu|sectionpanel|contextmenurainbow|contextmenu|suggestpage|calmsettingsdark|calmsettings|calmtreedark|calmtree|cascaderainbow|tutorial(?:cascade|hc|clhc|tvhc|gravity|teleporter)?|key(?:cascade|hc|vertical|clhc|tvhc|gravity)|realcascade|version|translate(?:pdfrestore|pdf|restore|auto|http)?)/.exec(
    window.location.search
  );
  const shotColor = /[?&]color=([a-z]+)/.exec(window.location.search);
  if (
    shot &&
    shotColor &&
    Ai.COLOR_THEMES.some((t) => t.id === shotColor[1])
  ) {
    state.settings.colorTheme = shotColor[1];
    if (/[?&]theme=light/.test(window.location.search)) {
      state.settings.theme = 'light';
    }
    if (/[?&]advanced=1/.test(window.location.search)) {
      advancedSettingsOpen = true;
    }
    applySettings();
  }
  if (shot && shot[1] === 'cascaderainbow') {
    /* Rainbow Glass branched-tree fixture for cascade hover
       checks (close the tree panel, hover ← / →). */
    state.settings.uiStyle = 'rainbow';
    state.settings.theme = 'light';
    state.settings.onboarded = true;
    applySettings();
    setupTreeScreenshot();
  } else if (shot && (shot[1] === 'calmtree' || shot[1] === 'calmtreedark')) {
    /* Calm Pararel UI tree fixture (light / dark). */
    state.settings.uiStyle = 'pararel';
    state.settings.theme = shot[1] === 'calmtreedark' ? 'dark' : 'light';
    state.settings.onboarded = true;
    applySettings();
    setupTreeScreenshot();
  } else if (
    shot &&
    (shot[1] === 'calmsettings' || shot[1] === 'calmsettingsdark')
  ) {
    /* Calm Pararel UI settings fixture (light / dark). */
    state.settings.uiStyle = 'pararel';
    state.settings.theme =
      shot[1] === 'calmsettingsdark' ? 'dark' : 'light';
    state.settings.onboarded = true;
    applySettings();
    render();
    openSettings();
  } else if (shot && shot[1].startsWith('teleporter')) {
    setupTeleporterScreenshot(
      shot[1] === 'teleportergravity'
        ? 'gravity'
        : shot[1] === 'teleportercascade'
          ? 'cascade'
          : shot[1] === 'teleporterlist'
            ? 'list'
            : shot[1] === 'teleporterhc'
              ? 'hc'
              : shot[1] === 'teleportervertical'
                ? 'vertical'
                : shot[1] === 'teleporterclhc'
                  ? 'clhc'
                  : 'tvhc'
    );
  } else if (
    shot &&
    (shot[1] === 'inheritance' ||
      shot[1] === 'sectiontree' ||
      shot[1] === 'syncsettings' ||
      shot[1] === 'treesections')
  ) {
    setupInheritanceScreenshot(shot[1]);
  } else if (shot && shot[1] === 'realcascade') {
    /* Real-input cascade check: set up history + cascade mode
       and focus the PAGE view, then let genuine keyboard
       input (CDP Input.dispatchKeyEvent / real keys) drive
       Tab -> arrows -> Enter -> Esc. No injected DOM keys:
       this proves the page-focus routing in main.js. The
       toast reports branch focus / current node for checks. */
    setupTreeScreenshot();
    $('#worldline-panel').hidden = true;
    state.settings.onboarded = true;
    state.shortcuts = {};
    state.settings.navHoverMode = 'cascade';
    applySettings();
    render();
    const tab3 = activeTab();
    setTimeout(() => {
      if (tab3) jumpToNode(tab3, tab3.currentNodeId);
    }, 800);
    setTimeout(() => {
      if (tab3 && api.viewFocus) api.viewFocus(tab3.id);
    }, 2500);
    setInterval(() => {
      const focusNode =
        branchMenu && branchMenu.focusNodeId
          ? tab3.nodes[branchMenu.focusNodeId]
          : null;
      showToast(
        'realcascade branch=' + !!branchMenu +
          ' focus=' + (focusNode ? focusNode.title : '-') +
          ' col=' + (branchMenu ? branchMenu.focusColumn : '-') +
          ' node=' + (currentNode(tab3) || {}).title
      );
    }, 700);
  } else if (shot && shot[1].startsWith('key')) {
    /* Entry-path fixture: pick the mode in settings, close the
       panel, then Tab -> ArrowDown -> Enter -> Tab -> Esc.
       Screenshot early for the popup, late for the result. */
    setupTreeScreenshot();
    $('#worldline-panel').hidden = true;
    state.settings.onboarded = true;
    state.shortcuts = {};
    state.settings.theme = 'light';
    state.settings.navHoverMode =
      shot[1] === 'keycascade'
        ? 'cascade'
        : shot[1] === 'keyvertical'
          ? 'hoverclick-vertical'
          : shot[1] === 'keyclhc'
            ? 'hoverclick-cascade-layout'
            : shot[1] === 'keytvhc'
              ? 'hoverclick-tree-view'
              : shot[1] === 'keygravity'
                ? 'gravity'
                : 'hoverclick';
    applySettings();
    render();
    const key = (k) =>
      (document.activeElement || document).dispatchEvent(
        new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })
      );
    setTimeout(() => showPanel('settings-panel'), 900);
    setTimeout(() => { hidePanel('settings-panel'); if (document.activeElement) document.activeElement.blur(); }, 1300);
    setTimeout(() => key('Tab'), 1700);
    setTimeout(() => key('ArrowDown'), 2100);
    setTimeout(() => key('Enter'), 3400);
    setTimeout(() => key('Tab'), 3900);
    setTimeout(() => key('Escape'), 4400);
    setTimeout(() => {
      showToast(
        'keypath ' + shot[1] + ' cross=' + !!crossHover +
          ' branch=' + !!branchMenu +
          ' node=' + (currentNode(activeTab()) || {}).title
      );
    }, 4800);
  } else if (shot && shot[1] === 'tree') {
    setupTreeScreenshot();
  } else if (
    shot &&
    (shot[1] === 'hoverclick' ||
      shot[1] === 'hoverclickvertical' ||
      shot[1] === 'clhc' ||
      shot[1] === 'clhchover' ||
      shot[1] === 'tvhc' ||
      shot[1] === 'gravity')
  ) {
    setupTreeScreenshot();
    $('#worldline-panel').hidden = true;
    if (shot[1] === 'tvhc' || shot[1] === 'gravity')
      state.settings.onboarded = true;
    state.settings.theme = 'light';
    state.settings.navHoverMode =
      shot[1] === 'hoverclickvertical'
        ? 'hoverclick-vertical'
        : shot[1] === 'clhc' || shot[1] === 'clhchover'
          ? 'hoverclick-cascade-layout'
          : shot[1] === 'tvhc'
            ? 'hoverclick-tree-view'
            : shot[1] === 'gravity'
              ? 'gravity'
              : 'hoverclick';
    applySettings();
    const tab2 = activeTab();
    /* Deep ancestor chain so the screenshot shows only the
       most recent ancestors receding left from the focus,
       youngest first, with the ellipsis chip at the far left. */
    const now2 = Date.now();
    const mk2 = (parent, slug, title, minsAgo) => {
      const n = L.addChild(
        tab2.nodes,
        parent.id,
        'https://ja.wikipedia.org/wiki/' + slug,
        title,
        now2 - minsAgo * 60000
      );
      n.lastOpenedAt = now2 - minsAgo * 60000;
      return n;
    };
    let chainParent = tab2.nodes[tab2.rootId];
    const chainNodes = [];
    const chain = [
      ['nihonshi', '日本史'],
      ['sengoku', '戦国時代'],
      ['azuchi', '安土桃山時代'],
      ['hideyoshi', '豊臣秀吉'],
      ['toyotomi', '豊臣政権'],
      ['osaka', '大坂の陣'],
      ['fuyu', '大坂冬の陣'],
      ['tokugawa', '徳川家康'],
      ['edo', '江戸幕府'],
      ['bakumatsu', '幕末']
    ];
    chain.forEach(([slug, title], i) => {
      chainParent = mk2(chainParent, slug, title + ' - Wikipedia', 90 - i * 10);
      chainNodes.push(chainParent);
    });
    const focusNode = chainParent;
    const siblingNode = mk2(focusNode.parentId ? tab2.nodes[focusNode.parentId] : focusNode, 'natsu', '大坂夏の陣 - Wikipedia', 15);
    if (shot[1] === 'gravity') {
      /* Nephew: the sibling's child. */
      mk2(siblingNode, 'sanadamaru', '真田丸 - Wikipedia', 12);
    }
    if (shot[1] === 'clhc' || shot[1] === 'clhchover' || shot[1] === 'tvhc' || shot[1] === 'gravity') {
      /* Side branches off the recent ancestors, so the
         screenshot shows each ancestor's other branches
         extending sideways from its own row. */
      mk2(chainNodes[7], 'sekigahara', '関ヶ原の戦い - Wikipedia', 20);
      mk2(chainNodes[7], 'honnoji', '本能寺の変 - Wikipedia', 22);
      mk2(chainNodes[6], 'nagashino', '長篠の戦い - Wikipedia', 24);
      mk2(chainNodes[5], 'okehazama', '桶狭間の戦い - Wikipedia', 26);
    }
    mk2(focusNode, 'sanada', '真田信繁 - Wikipedia', 10);
    mk2(focusNode, 'ieyasu', '徳川家康 - Wikipedia', 8);
    mk2(focusNode, 'yodo', '淀殿 - Wikipedia', 6);
    tab2.currentNodeId = focusNode.id;
    /* Colourful local page so the screenshot proves the chips
       float over a full-size page view (not a shrunken one). */
    const page =
      'data:text/html;charset=utf-8,' +
      encodeURIComponent(
        '<title>大坂冬の陣 - Wikipedia</title>' +
          '<body style="margin:0;font-family:sans-serif;background:linear-gradient(135deg,#f59e0b,#ef4444 45%,#8b5cf6)">' +
          '<h1 style="color:#fff;padding:48px;font-size:56px">大坂冬の陣</h1>' +
          '<p style="color:#fff;padding:0 48px;font-size:24px;max-width:640px">' +
          'ページは縮まず、チップがこの上に重なって表示されます。' +
          '透明な部分からはページが見えます。</p></body>'
      );
    render();
    api.viewLoad(viewTab(tab2), page);
    if (shot[1] === 'tvhc' || shot[1] === 'gravity') {
      /* Startup splash/panel sync closes a popup opened
         immediately; open after it settles so the fixture
         screenshot shows the partial tree. */
      setTimeout(() => {
        if (shot[1] === 'gravity') {
          /* The data: page load may have moved the current
             node onto a fresh child; pin it back to the
             fixture focus so children / sibling / nephew /
             uncles all show around it. */
          tab2.currentNodeId = focusNode.id;
          focusNode.title = '幕末 - Wikipedia';
          render();
        }
        openCrossHover();
      }, 700);
    } else {
      openCrossHover();
    }
    if (shot[1] === 'clhchover' && crossHover) {
      /* Simulate hovering the 徳川家康 ancestor chip so its
         branch row （関ヶ原の戦い / 本能寺の変） shows; the
         plain clhc fixture shows the spine alone. */
      crossHover.hoverNodeId = chainNodes[7].id;
      crossHover.mouseInside = true;
      renderCrossHover();
    }
  } else if (
    shot &&
    (shot[1] === 'uipararel' ||
      shot[1] === 'uipolareldark' ||
      shot[1] === 'uirainbow' ||
      shot[1] === 'uirainbowdark' ||
      shot[1] === 'rainbowphoto' ||
      shot[1] === 'rainbowphotodark')
  ) {
    /* UI style fixtures: Pararel UI in its default light (or
       dark via uipolareldark), Rainbow Glass light/dark, and
       Rainbow Glass over a photo background (blur on unless
       &blur=off; &color=<theme> also applies). */
    const rainbow = shot[1].startsWith('uirainbow') ||
      shot[1].startsWith('rainbowphoto');
    state.settings.uiStyle = rainbow ? 'rainbow' : 'pararel';
    state.settings.theme =
      shot[1] === 'uipolareldark' || shot[1] === 'uirainbowdark' ||
        shot[1] === 'rainbowphotodark'
        ? 'dark'
        : 'light';
    if (shot[1].startsWith('rainbowphoto')) {
      const bg = {
        mode: 'image',
        images: [{ id: 'preset:momiji-sky.jpg', name: 'Momiji sky' }],
        intervalSec: 30
      };
      state.settings.backgrounds.home = bg;
      state.settings.backgrounds.chrome = JSON.parse(JSON.stringify(bg));
      state.settings.backgroundBlur =
        !/[?&]blur=off/.test(window.location.search);
    }
    state.settings.onboarded = true;
    applySettings();
    render();
  } else if (shot && shot[1].startsWith('translate')) {
    /* On-device translation fixture: an English page translated
       into Japanese with the Bergamot engine (model downloads on
       first run, then offline). Screenshot delay must cover it. */
    state.settings.uiStyle = 'pararel';
    state.settings.theme = 'light';
    state.settings.language = 'ja';
    state.settings.translateTarget = 'ja';
    if (shot[1] === 'translateauto') state.settings.translateAuto = true;
    state.settings.onboarded = true;
    applySettings();
    const tab3 = activeTab();
    if (shot[1].startsWith('translatepdf')) {
      /* PDF translation fixture: a small English PDF with a text
         layer, opened in the built-in viewer and translated in
         place in the Pararel-PDF-viewer overlay (model downloads
         on first run, then offline). */
      const escPdf = (t) =>
        t.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
      const pdfPages = [
        [
          {
            text: 'Please read this notice before citing the paper.',
            size: 13,
            y: 752,
            color: '1 0 0'
          },
          { text: 'The branching history browser', size: 26, y: 716 },
          { text: 'Most browsers remember your history as a straight', y: 668 },
          { text: 'line. Pararel keeps every branch of your browsing', y: 650 },
          { text: 'as a tree, so you can jump back to an earlier page', y: 632 },
          { text: 'and explore a different direction without losing', y: 614 },
          { text: 'where you came from.', y: 596 },
          {
            text: 'Why translate on the device?',
            size: 19,
            y: 548,
            color: '0 0.25 0.7'
          },
          {
            text: 'This document is being translated entirely on this',
            y: 516,
            bg: '1 0.95 0.8',
            bgRect: [50, 466, 512, 64]
          },
          { text: 'device. The translation model was downloaded once,', y: 498 },
          { text: 'and no text from this document is sent to a server.', y: 480 }
        ],
        [
          { text: 'Reading papers', size: 26, y: 716 },
          { text: 'Papers and manuals often arrive as PDF files. Press', y: 668 },
          { text: 'the translation button and each page is translated', y: 650 },
          { text: 'in order, starting with the first page, while the', y: 632 },
          { text: 'original stays open underneath.', y: 614 }
        ]
      ];
      const objs = [];
      const pageIds = pdfPages.map((_, i) => 4 + i * 2);
      objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
      objs[2] =
        '<< /Type /Pages /Kids [' +
        pageIds.map((id) => id + ' 0 R').join(' ') +
        '] /Count ' + pdfPages.length + ' >>';
      objs[3] =
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica ' +
        '/Encoding /WinAnsiEncoding >>';
      pdfPages.forEach((lines, i) => {
        const pid = 4 + i * 2;
        const cid = pid + 1;
        objs[pid] =
          '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
          '/Contents ' + cid + ' 0 R ' +
          '/Resources << /Font << /F1 3 0 R >> >> >>';
        let content = '';
        for (const ln of lines) {
          if (ln.bgRect) {
            content +=
              (ln.bg || '1 1 1') + ' rg ' + ln.bgRect.join(' ') +
              ' re f\n';
          }
          content +=
            (ln.color || '0 0 0') + ' rg BT /F1 ' +
            (ln.size || 13) + ' Tf 56 ' + ln.y +
            ' Td (' + escPdf(ln.text) + ') Tj ET\n';
        }
        objs[cid] =
          '<< /Length ' + content.length + ' >>\nstream\n' +
          content + 'endstream';
      });
      let pdf = '%PDF-1.4\n';
      const offsets = [0];
      for (let i = 1; i < objs.length; i++) {
        offsets[i] = pdf.length;
        pdf += i + ' 0 obj\n' + objs[i] + '\nendobj\n';
      }
      const xrefPos = pdf.length;
      pdf += 'xref\n0 ' + objs.length + '\n0000000000 65535 f \n';
      for (let i = 1; i < objs.length; i++)
        pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
      pdf +=
        'trailer\n<< /Size ' + objs.length +
        ' /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
      const page =
        'data:application/pdf;base64,' + btoa(pdf);
      const node3 = L.addChild(
        tab3.nodes, tab3.currentNodeId, page,
        'The branching history browser (PDF)'
      );
      tab3.currentNodeId = node3.id;
      render();
      api.viewLoad(viewTab(tab3), page).then(() => {
        setTimeout(async () => {
          await toggleTranslatePage();
          if (shot[1] === 'translatepdfrestore')
            await toggleTranslatePage();
        }, 600);
      });
    } else {
    const page = shot[1] === 'translatehttp'
      ? 'http://127.0.0.1:8931/en.html'
      : 'data:text/html;charset=utf-8,' +
      encodeURIComponent(
        '<html lang="en"><head><title>The branching history browser</title></head>' +
          '<body style="margin:0;font-family:sans-serif;background:#f7f5ef;color:#222">' +
          '<div style="max-width:720px;margin:0 auto;padding:56px 40px">' +
          '<h1 style="font-size:40px;line-height:1.2">The branching history browser</h1>' +
          '<p style="font-size:19px;line-height:1.7">Most browsers remember your history as a straight line. ' +
          'Pararel keeps every branch of your browsing as a tree, so you can jump back to an earlier ' +
          'page and explore a different direction without losing where you came from.</p>' +
          '<p style="font-size:19px;line-height:1.7">This page is being translated entirely on this ' +
          'device. The translation model was downloaded once, and no text from this page is sent to a server.</p>' +
          '<h2 style="font-size:26px">Why translate on the device?</h2>' +
          '<p style="font-size:19px;line-height:1.7">On-device translation works offline, keeps your ' +
          'reading private, and costs nothing per page. Press the translation button again to see the original text.</p>' +
          '</div></body></html>'
      );
    const node3 = L.addChild(tab3.nodes, tab3.currentNodeId, page, 'The branching history browser');
    tab3.currentNodeId = node3.id;
    render();
    api.viewLoad(viewTab(tab3), page).then(() => {
      if (shot[1] === 'translateauto') return; // auto-translate does it
      setTimeout(async () => {
        await translatePage(tab3, { auto: false });
        if (shot[1] === 'translaterestore') await toggleTranslatePage();
      }, 600);
    });
    }
  } else if (shot && shot[1].startsWith('i18n-')) {
    state.settings.language = shot[1].slice('i18n-'.length);
    state.settings.theme = 'light';
    state.settings.onboarded = true;
    applySettings();
    render();
    openSettings();
  } else if (shot && (shot[1] === 'bgsettings' || shot[1] === 'bghome')) {
    /* Preset background fixtures: a bundled preset applied to the
       home screen; bgsettings also opens Settings scrolled to the
       background section so the preset grid is visible. */
    state.settings.onboarded = true;
    state.settings.theme = 'light';
    state.settings.backgrounds.home = {
      mode: 'image',
      images: [{ id: 'preset:momiji-sky.jpg', name: 'Momiji sky' }],
      intervalSec: 30
    };
    applySettings();
    render();
    if (shot[1] === 'bgsettings') {
      openSettings();
      setTimeout(() => {
        const head = document.getElementById('settings-background-head');
        if (head) head.scrollIntoView();
      }, 450);
    }
  } else if (shot && (shot[1] === 'menulight' || shot[1] === 'menudark')) {
    /* Main menu fixture: Pararel UI with the ⋮ menu open. */
    state.settings.uiStyle = 'pararel';
    state.settings.theme = shot[1] === 'menudark' ? 'dark' : 'light';
    state.settings.onboarded = true;
    applySettings();
    render();
    openMenuOverlay();
  } else if (shot && shot[1] === 'menuaudit') {
    /* Menu audit fixture: click every main-menu item in turn and
       report what opened (or the error) as an on-screen list, so a
       screenshot proves each entry is wired. */
    state.settings.uiStyle = 'pararel';
    state.settings.theme = 'light';
    state.settings.onboarded = true;
    applySettings();
    render();
    const errors = [];
    window.addEventListener('error', (e) => errors.push(String(e.message)));
    window.addEventListener('unhandledrejection', (e) =>
      errors.push('rejection: ' + String(e.reason && e.reason.message || e.reason))
    );
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const panelIds = [
      'section-panel', 'tab-menu-panel', 'widget-menu-panel',
      'search-panel', 'worldline-panel', 'menu-panel', 'dialog',
      'settings-panel', 'ai-panel'
    ];
    const visible = () =>
      panelIds.filter((id) => !document.getElementById(id).hidden);
    const closeAll = () => {
      for (const id of panelIds) {
        const p = document.getElementById(id);
        p.hidden = true;
        p.classList.remove('panel-closing');
      }
      $('#widget-gallery').hidden = true;
      $('#home-inner').hidden = false;
      syncVisibility();
    };
    (async () => {
      renderMenu();
      const labels = [...document.querySelectorAll('#menu-body .menu-action')]
        .map((b) => b.textContent.trim());
      const lines = [];
      for (let i = 0; i < labels.length; i++) {
        closeAll();
        renderMenu();
        showPanel('menu-panel');
        const btn = document.querySelectorAll('#menu-body .menu-action')[i];
        const before = errors.length;
        try { btn.click(); } catch (err) { errors.push(String(err && err.message)); }
        await sleep(700);
        const title = $('#dialog').hidden ? '' : $('#dialog-title').textContent.trim();
        const toast = $('#toast').hidden ? '' : $('#toast').textContent.trim();
        const gallery = !$('#widget-gallery').hidden;
        lines.push(
          labels[i] + ' => panels=[' + visible().join(',') + ']' +
          (title ? ' dialog="' + title + '"' : '') +
          (gallery ? ' gallery' : '') +
          (toast ? ' toast="' + toast + '"' : '') +
          (errors.length > before ? ' ERRORS=' + errors.slice(before).join(' | ') : '')
        );
      }
      closeAll();
      const pre = document.createElement('pre');
      pre.id = 'menu-audit-report';
      pre.style.cssText =
        'position:fixed;inset:90px 16px auto 16px;z-index:999;background:#fff;' +
        'color:#111;padding:16px;font-size:15px;line-height:1.7;white-space:pre-wrap;' +
        'border:2px solid #111;max-height:calc(100vh - 110px);overflow:auto';
      pre.textContent = 'MENU AUDIT\n' + lines.join('\n');
      document.body.appendChild(pre);
    })();
  } else if (shot && /^menushow(dark)?\d+$/.test(shot[1])) {
    /* Open the Nth main-menu item (0-based) for screenshots. */
    state.settings.uiStyle = 'pararel';
    state.settings.theme = shot[1].startsWith('menushowdark') ? 'dark' : 'light';
    state.settings.onboarded = true;
    applySettings();
    render();
    renderMenu();
    const idx = Number(shot[1].replace(/\D/g, ''));
    const btn = document.querySelectorAll('#menu-body .menu-action')[idx];
    if (btn) btn.click();
  } else if (shot && (shot[1] === 'tabmenu' || shot[1] === 'widgetmenu' || shot[1] === 'sectionpanel')) {
    state.settings.uiStyle = 'pararel';
    state.settings.theme = 'light';
    state.settings.onboarded = true;
    applySettings();
    render();
    if (shot[1] === 'tabmenu') openTabMenu(activeTab(), document.querySelector('.tab'));
    else if (shot[1] === 'sectionpanel') showPanel('section-panel');
    else if (state.widgets.length) openWidgetMenu(state.widgets[0]);
    else openBookmarkMenu(state.bookmarks[0]);
  } else if (shot && shot[1].startsWith('contextmenu')) {
    /* Context menu fixture: link + image + selection items. */
    state.settings.uiStyle =
      shot[1] === 'contextmenurainbow' ? 'rainbow' : 'pararel';
    state.settings.theme =
      shot[1] === 'contextmenurainbow' ? 'dark' : 'light';
    state.settings.onboarded = true;
    applySettings();
    render();
    const tab = activeTab();
    handlePageContextMenu({
      tabId: tab && tab.id,
      x: 420,
      y: 300,
      anchorX: 420,
      anchorY: 300,
      linkURL: 'https://ja.wikipedia.org/wiki/Pararel',
      srcURL: 'https://example.com/momiji.jpg',
      mediaType: 'image',
      selectionText: '紅葉',
      isEditable: false,
      editFlags: {},
      pageURL: 'https://ja.wikipedia.org/'
    });
  } else if (shot && shot[1] === 'suggestpage') {
    /* Suggestions over a real page view: the page must not move. */
    state.settings.uiStyle = 'pararel';
    state.settings.theme = 'light';
    state.settings.onboarded = true;
    applySettings();
    const tab = activeTab();
    navigateTab(
      tab,
      'data:text/html,<title>page</title><body style="margin:0;font-family:sans-serif"><div style="height:2000px;background:linear-gradient(#dbeafe,#fef3c7)"><h1 style="margin:0;padding:24px">Page top</h1></div></body>'
    );
    setTimeout(() => {
      const input = $('#address');
      input.focus();
      input.value = 'wiki';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, 600);
  } else if (shot && shot[1] === 'light') {
    state.settings.theme = 'light';
    state.settings.onboarded = true;
    applySettings();
  } else if (shot && shot[1].startsWith('tutorial')) {
    state.settings.onboarded = true;
    state.settings.theme = 'light';
    applySettings();
    render();
    openHistoryTutorialDialog(
      shot[1] === 'tutorialcascade'
        ? 'cascade'
        : shot[1] === 'tutorialclhc'
          ? 'hoverclick-cascade-layout'
          : shot[1] === 'tutorialtvhc'
            ? 'hoverclick-tree-view'
            : shot[1] === 'tutorialgravity'
              ? 'gravity'
              : shot[1] === 'tutorialteleporter'
                ? 'teleporter'
                : 'hoverclick'
    );
  } else if (shot && shot[1] === 'version') {
    /* Version dialog fixture: shows the display version
       (development form in the source tree, public form when
       PARAREL_RELEASE_CHANNEL=public). */
    state.settings.uiStyle = 'pararel';
    state.settings.theme = 'light';
    state.settings.onboarded = true;
    applySettings();
    render();
    openContactDialog();
  } else if (shot && shot[1].startsWith('splash')) {
    /* Splash replay fixture: settings with the watch button
       scrolled into view, or the replay itself playing. */
    state.settings.onboarded = true;
    if (shot[1].endsWith('dark')) state.settings.theme = 'dark';
    if (shot[1].endsWith('light')) state.settings.theme = 'light';
    if (shot[1].includes('rainbow')) {
      state.settings.uiStyle = 'rainbow';
    }
    applySettings();
    render();
    openSettings();
    setTimeout(() => {
      const btn = document.querySelector('.watch-splash-btn');
      if (!btn) return;
      btn.scrollIntoView({ block: 'center' });
      const sb = $('#settings-body');
      if (sb) sb.scrollTop = Math.max(0, btn.offsetTop - 300);
      if (shot[1].startsWith('splashplaying')) btn.click();
    }, 700);
  } else if (shot && shot[1] === 'settings') {
    state.settings.onboarded = true;
    if (/[?&]ui=rainbow/.test(window.location.search)) {
      state.settings.uiStyle = 'rainbow';
      applySettings();
      render();
    }
    openSettings();
    if (advancedSettingsOpen) {
      setTimeout(() => {
        const adv = document.getElementById('advanced-settings');
        if (adv) adv.scrollIntoView();
      }, 350);
    }
  } else if (shot && shot[1] === 'ai') {
    state.settings.onboarded = true;
    state.settings.aiEnabled = true;
    state.settings.aiAvatar = true;
    applySettings();
    openAiPanel();
  } else if (shot && shot[1].startsWith('firsttutorial')) {
    state.settings.onboarded = true;
    const page = parseInt(shot[1].slice('firsttutorial'.length), 10);
    openFirstTutorial(null, Number.isNaN(page) ? 0 : page - 1);
  } else if (
    !state.settings.onboarded ||
    (shot && shot[1].startsWith('onboarding'))
  ) {
    /* First launch (or first launch after this update): the setup
       wizard runs before the splash motion. Screenshot states
       onboarding-theme/-ai/-provider/-done jump to that step. */
    const step =
      shot && shot[1].startsWith('onboarding-')
        ? shot[1].slice('onboarding-'.length)
        : null;
    if (step === 'provider' || step === 'done') {
      state.settings.aiEnabled = true;
      applySettings();
    }
    openOnboarding(step);
  } else if (!shot && !state.settings.tutorialSeen) {
    /* Existing users who never saw it get it once too. */
    openFirstTutorial(maybeShowSplash);
  } else {
    maybeShowSplash();
  }
  setInterval(checkExpiry, 60 * 1000);
  /* Keep time-based widgets current without a full re-render. */
  setInterval(tickWidgets, 500);
}

init();

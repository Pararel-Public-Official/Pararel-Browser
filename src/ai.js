'use strict';
/* AI feature + settings logic (pure, shared by main process and tests).
   The renderer owns settings in state.settings; API keys never live
   there — they are stored encrypted by the main process and only
   used here to build provider requests. */

const aiI18n =
  typeof window !== 'undefined' && window.PararelI18n
    ? window.PararelI18n
    : require('./i18n');
const aiTr = (key, params) => aiI18n.t(key, params);

const AI_PROVIDERS = {
  openai: {
    labelKey: 'ai.providerOpenAi',
    defaultModel: 'gpt-4o-mini',
    endpoint: 'https://api.openai.com/v1/chat/completions'
  },
  anthropic: {
    labelKey: 'ai.providerClaude',
    defaultModel: 'claude-3-5-haiku-latest',
    endpoint: 'https://api.anthropic.com/v1/messages'
  },
  /* Muse has no public chat API endpoint we can hard-code, so this
     provider talks to a user-supplied OpenAI-compatible endpoint
     (chat completions format) with the key the user enters. */
  muse: {
    labelKey: 'ai.providerMuse',
    defaultModel: '',
    endpoint: ''
  }
};

const BG_TARGETS = ['chrome', 'home'];

/* Colour themes, independent of the light/dark choice. The
   renderer maps each id to a palette in styles.css
   (html[data-color=...]); "violet" is the original look. */
const COLOR_THEMES = [
  { id: 'violet', labelKey: 'ui.purpleBlueDefault' },
  { id: 'ocean', labelKey: 'ui.blueLightBlue' },
  { id: 'forest', labelKey: 'ui.greenBlue' },
  { id: 'sunset', labelKey: 'ui.warmColorsOrangeRed' },
  { id: 'mono', labelKey: 'ui.monochrome' }
];
const USER_CSS_MAX = 128 * 1024;

function defaultBg() {
  return { mode: 'default', images: [], intervalSec: 30 };
}

/* Bundled preset backgrounds (src/renderer/backgrounds/) are
   referenced as "preset:<file name>"; user-picked images are
   content-hash file names under userData/backgrounds/. */
const BG_PRESET_PREFIX = 'preset:';
function isPresetBgId(id) {
  return typeof id === 'string' && id.startsWith(BG_PRESET_PREFIX);
}
function isValidBgId(id) {
  return (
    typeof id === 'string' &&
    /^(preset:)?[A-Za-z0-9._-]+$/.test(id) &&
    !id.includes('..')
  );
}

function normalizeBg(raw) {
  const bg = defaultBg();
  if (!raw || typeof raw !== 'object') return bg;
  if (['default', 'image', 'slideshow'].includes(raw.mode)) bg.mode = raw.mode;
  if (Array.isArray(raw.images)) {
    bg.images = raw.images
      .filter((i) => i && isValidBgId(i.id))
      .slice(0, 60)
      .map((i) => ({ id: i.id, name: String(i.name || i.id).slice(0, 120) }));
  }
  const sec = Number(raw.intervalSec);
  if (Number.isFinite(sec)) {
    bg.intervalSec = Math.max(3, Math.min(3600, Math.round(sec)));
  }
  if (bg.mode !== 'default' && !bg.images.length) bg.mode = 'default';
  if (bg.mode === 'slideshow' && bg.images.length === 1) bg.mode = 'image';
  return bg;
}

function defaultSettings() {
  return {
    onboarded: false,
    /* Getting-started tutorial shown once after setup. */
    tutorialSeen: false,
    /* UI style: 'pararel' (Chrome-like override layer) or
       'rainbow' (Rainbow Glass, Pararel's own frosted-glass UI;
       it replaces the old ParadoX UI). */
    uiStyle: 'pararel',
    /* Rainbow Glass: blur the background (rainbow gradient or
       photo) behind the glass. On by default, matching the
       mock; turning it off also saves GPU work. */
    backgroundBlur: true,
    /* UI language: a Language Pack code (see src/i18n.js), or
       'auto' to follow the OS locale (same value ParadoX uses,
       so the setting survives sync between the two). English
       is the base pack; Japanese ships as an override pack and
       stays the default so existing users see no change until
       they pick another language. */
    language: 'ja',
    theme: 'light',
    colorTheme: 'violet',
    /* History exploration on the back/forward buttons:
       'cascade' (columns), 'hoverclick' (cross popup,
       ancestors to the left), 'hoverclick-vertical'
       (experimental cross popup, ancestors stacked upward) or
       'hoverclick-cascade-layout' (C-LH&C: cascade layout,
       ancestors extending downward with their other branches
       extending sideways from each ancestor) or
       'hoverclick-tree-view' (T-VH&C: part of the tree as
       indented rows, explored with H&C operation) or
       'gravity' (Gravity: relatives orbit the focus at a
       distance matching how close the relation is). */
    navHoverMode: 'cascade',
    /* Hover & Click: how many recent ancestors the cross
       popup shows before collapsing the rest into an
       ellipsis chip (1, 2, 3, 4, 5, or 0 for all). The full chain
       made the popup span the window on deep trees. */
    hcAncestorCount: 3,
    /* User CSS for ParadoX's own UI (renderer only, never web
       pages). Stored in settings; capped so a huge paste cannot
       bloat the state file or sync payload. */
    userCss: '',
    userCssEnabled: false,
    aiEnabled: false,
    aiProvider: 'openai',
    aiModel: '',
    aiEndpoint: '',
    /* Avatar in the AI panel: off until the user turns on
       「AI機能におけるアバターの使用」 in settings. */
    aiAvatar: false,
    /* On-device page translation (Bergamot / Firefox
       Translations models, downloaded per language pair on
       first use). Auto-translate is off by default and never
       runs in secret/temp mode. translateTarget '' follows
       the UI language. translateExcludedSites holds hostnames
       auto-translate must skip. */
    translateAuto: false,
    /* Extractive summary (on-device, no LLM): how many
       sentences the panel shows, and whether each sentence
       carries its on-device translation underneath. */
    summaryCount: 4,
    summaryShowTranslation: true,
    /* PDF viewer: 'pararel' opens PDFs (original and translated
       alike) in Pararel-PDF-viewer; 'builtin' is the escape
       hatch back to Chromium's built-in PDF plugin viewer.
       The plugin itself stays enabled either way. */
    pdfViewer: 'pararel',
    translateTarget: '',
    translateExcludedSites: [],
    searchEngine: 'duckduckgo',
    searchCustomUrl: '',
    contactUrl: '',
    backgrounds: { chrome: defaultBg(), home: defaultBg() }
  };
}

function normalizeSettings(raw) {
  const s = defaultSettings();
  if (!raw || typeof raw !== 'object') return s;
  s.onboarded = raw.onboarded === true;
  s.tutorialSeen = raw.tutorialSeen === true;
  if (raw.uiStyle === 'pararel' || raw.uiStyle === 'rainbow') {
    s.uiStyle = raw.uiStyle;
  } else if (raw.uiStyle === 'paradox') {
    /* Migration: the ParadoX UI was removed and replaced by
       Rainbow Glass, so old settings land on the new glass UI
       instead of silently resetting to Pararel UI. */
    s.uiStyle = 'rainbow';
  }
  s.backgroundBlur = raw.backgroundBlur !== false;
  if (raw.theme === 'light' || raw.theme === 'dark') s.theme = raw.theme;
  if (
    raw.language === 'auto' ||
    (typeof raw.language === 'string' &&
      /^[A-Za-z]{2,3}(-[A-Za-z0-9]+)*$/.test(raw.language))
  ) {
    s.language = raw.language;
  }
  if (COLOR_THEMES.some((t) => t.id === raw.colorTheme)) {
    s.colorTheme = raw.colorTheme;
  }
  if (
    raw.navHoverMode === 'cascade' ||
    raw.navHoverMode === 'hoverclick' ||
    raw.navHoverMode === 'hoverclick-vertical' ||
    raw.navHoverMode === 'hoverclick-cascade-layout' ||
    raw.navHoverMode === 'hoverclick-tree-view' ||
    raw.navHoverMode === 'gravity'
  ) {
    s.navHoverMode = raw.navHoverMode;
  }
  if ([1, 2, 3, 4, 5, 0].includes(raw.hcAncestorCount)) {
    s.hcAncestorCount = raw.hcAncestorCount;
  }
  s.userCss =
    typeof raw.userCss === 'string' ? raw.userCss.slice(0, USER_CSS_MAX) : '';
  s.userCssEnabled = raw.userCssEnabled === true;
  s.aiEnabled = raw.aiEnabled === true;
  if (AI_PROVIDERS[raw.aiProvider]) s.aiProvider = raw.aiProvider;
  s.aiModel = String(raw.aiModel || '').slice(0, 120);
  s.aiEndpoint = String(raw.aiEndpoint || '').slice(0, 500);
  s.aiAvatar = raw.aiAvatar === true;
  if (
    ['duckduckgo', 'google', 'bing', 'brave', 'yahoo-jp', 'custom'].includes(
      raw.searchEngine
    )
  ) {
    s.searchEngine = raw.searchEngine;
  }
  s.translateAuto = raw.translateAuto === true;
  if ([3, 4, 5, 8].includes(raw.summaryCount)) {
    s.summaryCount = raw.summaryCount;
  }
  s.summaryShowTranslation = raw.summaryShowTranslation !== false;
  if (raw.pdfViewer === 'pararel' || raw.pdfViewer === 'builtin')
    s.pdfViewer = raw.pdfViewer;
  if (
    typeof raw.translateTarget === 'string' &&
    (/^$/.test(raw.translateTarget) ||
      /^[A-Za-z]{2,3}(-[A-Za-z0-9]+)*$/.test(raw.translateTarget))
  ) {
    s.translateTarget = raw.translateTarget;
  }
  s.translateExcludedSites = Array.isArray(raw.translateExcludedSites)
    ? raw.translateExcludedSites
        .filter((h) => typeof h === 'string' && /^[a-z0-9.*-]+$/i.test(h.trim()))
        .map((h) => h.trim().toLowerCase().slice(0, 253))
        .slice(0, 100)
    : [];
  s.searchCustomUrl = String(raw.searchCustomUrl || '').slice(0, 500);
  s.contactUrl = String(raw.contactUrl || '').slice(0, 500);
  const bgs = raw.backgrounds || {};
  for (const target of BG_TARGETS)
    s.backgrounds[target] = normalizeBg(bgs[target]);
  /* Preserve unknown non-secret keys (e.g. settings written by
     a newer Pararel or received through sync) instead of
     silently dropping them on the next save. Secret-looking
     keys are never carried. */
  for (const [key, value] of Object.entries(raw)) {
    if (key in s) continue;
    if (
      /api[-_]?key|token|password|passphrase|secret|otp|one[-_]?time/i.test(
        key
      )
    ) {
      continue;
    }
    try {
      s[key] = JSON.parse(JSON.stringify(value));
    } catch (_e) {
      /* non-JSON value: drop */
    }
  }
  return s;
}

/* Next slideshow image index (wraps; -1 when there are no images). */
function nextSlideIndex(current, count) {
  if (!count || count < 1) return -1;
  if (current == null || current < 0 || current >= count) return 0;
  return (current + 1) % count;
}

function systemPrompt() {
  return (
  aiTr('ui.youAreAnAIAssistantLivingInThe') +
  aiTr('ui.beSmartAndALittleCrazyButKind') +
  aiTr('ui.ifPageContentIsAttachedBaseYourAnswer')
  );
}

/* Build one chat request for a provider.
   messages: [{role:'user'|'assistant', content}] (system added here).
   page: optional {title, url, text} attached to the last user turn —
   the caller must only pass it when the user explicitly sent the
   message and the tab is in normal mode.
   Returns {url, headers, body} or {error}. */
function buildAiRequest(opts) {
  const o = opts || {};
  const provider = AI_PROVIDERS[o.provider] ? o.provider : 'openai';
  const meta = AI_PROVIDERS[provider];
  const apiKey = String(o.apiKey || '');
  if (!apiKey) return { error: 'no-api-key' };
  const model = String(o.model || '').trim() || meta.defaultModel;
  if (!model) return { error: 'no-model' };
  let endpoint = meta.endpoint;
  if (provider === 'muse') {
    endpoint = String(o.endpoint || '').trim();
    if (!/^https:\/\//i.test(endpoint)) return { error: 'no-endpoint' };
  }
  const history = (Array.isArray(o.messages) ? o.messages : [])
    .filter(
      (m) =>
        m &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string' &&
        m.content.trim()
    )
    .slice(-20)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 20000) }));
  if (!history.length) return { error: 'no-messages' };
  if (o.page && (o.page.text || o.page.title)) {
    const last = history[history.length - 1];
    if (last.role === 'user') {
      const pageText = String(o.page.text || '').slice(0, 12000);
      last.content +=
        aiTr('ui.currentPage') +
        aiTr('ui.title') +
        String(o.page.title || '').slice(0, 300) +
        '\n' +
        'URL: ' +
        String(o.page.url || '').slice(0, 500) +
        '\n' +
        pageText;
    }
  }
  if (provider === 'anthropic') {
    return {
      url: endpoint,
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: {
        model,
        max_tokens: 2048,
        system: systemPrompt(),
        messages: history
      }
    };
  }
  /* OpenAI and OpenAI-compatible (Muse endpoint) chat completions. */
  return {
    url: endpoint,
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + apiKey
    },
    body: {
      model,
      messages: [{ role: 'system', content: systemPrompt() }, ...history]
    }
  };
}

/* Extract the reply text from a provider response JSON. */
function parseAiResponse(provider, json) {
  if (!json || typeof json !== 'object') return null;
  if (provider === 'anthropic') {
    if (Array.isArray(json.content)) {
      const text = json.content
        .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join('');
      return text || null;
    }
    return null;
  }
  const choice = Array.isArray(json.choices) ? json.choices[0] : null;
  const content = choice && choice.message && choice.message.content;
  return typeof content === 'string' && content ? content : null;
}

function aiErrorMessage(provider, status, json) {
  const detail =
    json &&
    json.error &&
    (json.error.message || json.error.type || json.error.code);
  if (status === 401 || status === 403) {
    return aiTr('ui.theAPIKeyWasRejected') + status + aiTr('common.closeParen');
  }
  if (status === 429)
    return aiTr('ui.rateLimited429PleaseWaitABit');
  return (
    aiTr('ui.failedToConnectToTheAI') +
    status +
    aiTr('common.closeParen') +
    (detail ? ': ' + String(detail).slice(0, 200) : '')
  );
}

const ParadoxAi = {
  AI_PROVIDERS,
  BG_TARGETS,
  BG_PRESET_PREFIX,
  isPresetBgId,
  isValidBgId,
  COLOR_THEMES,
  USER_CSS_MAX,
  systemPrompt,
  defaultBg,
  normalizeBg,
  defaultSettings,
  normalizeSettings,
  nextSlideIndex,
  buildAiRequest,
  parseAiResponse,
  aiErrorMessage
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = ParadoxAi;
}
if (typeof window !== 'undefined') {
  window.ParadoxAi = ParadoxAi;
}

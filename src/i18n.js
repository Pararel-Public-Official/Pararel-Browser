'use strict';
/* Language Pack runtime shared by the renderer and the main
   process.

   English (src/locales/en.js) is the base pack: every UI string
   key must exist there. Selecting another pack only overrides
   the keys that pack provides — a missing key falls back to
   English, and a key missing everywhere renders as the key
   itself so the gap is visible instead of blank.

   A Language Pack is a plain object mapping string keys to
   text, with an optional __meta: {code, label, nativeLabel}.
   Placeholders use {name} (or {0}, {1}, ... for arrays):
     t('history.moreCount', {count: 3})  ->  "… 3 more"
   See docs/i18n.md for how to add a pack. */

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
    /* Node (main process / tests): bundle the shipped packs so
       require('./i18n') is ready to use. The renderer instead
       loads the pack files with <script> tags after this file,
       and each pack registers itself. */
    try {
      for (const code of ['en', 'ja', 'es', 'pt', 'fr', 'ru', 'zh', 'hi']) {
        try {
          api.registerPack(code, require('./locales/' + code));
        } catch (_e) {
          /* a missing optional pack must not break startup */
        }
      }
    } catch (_e) {
      /* packs not present (partial checkout): t() still works,
         returning keys until a pack registers */
    }
  }
  if (root) root.PararelI18n = api;
})(typeof window !== 'undefined' ? window : null, function () {
  const BASE_LANGUAGE = 'en';
  /* Settings value meaning "follow the OS locale" (the same
     value ParadoX uses, so it can travel through sync). It is
     never a pack code: setLanguage('auto') resolves it against
     the system locale at display time. */
  const AUTO_LANGUAGE = 'auto';
  const packs = Object.create(null);
  /* The app's default UI language is Japanese (existing users);
     English is still the base/fallback pack for missing keys. */
  let currentLanguage = 'ja';
  let selectedLanguage = 'ja';
  /* OS locale as reported by the host (Electron app.getLocale()
     in main, navigator.language in the renderer). */
  let systemLocale =
    typeof navigator !== 'undefined' && navigator.language
      ? String(navigator.language)
      : '';

  /* Resolve a settings language value to the pack code that
     should actually render. Non-'auto' values pass through
     untouched (even if their pack is not loaded yet). For
     'auto', the locale is matched against the loaded packs
     from most to least specific — 'pt-BR' finds a 'pt-BR'
     user pack first, then the built-in 'pt'; 'zh-Hans-CN'
     finds 'zh'. No match (or no locale) falls back to the
     English base pack. */
  function resolveLanguage(code, locale) {
    if (code !== AUTO_LANGUAGE) {
      return typeof code === 'string' && code ? code : BASE_LANGUAGE;
    }
    const wanted = String(locale == null ? systemLocale : locale)
      .trim()
      .replace(/_/g, '-');
    if (!wanted) return BASE_LANGUAGE;
    const byLower = Object.create(null);
    for (const packCode of Object.keys(packs)) {
      byLower[packCode.toLowerCase()] = packCode;
    }
    const parts = wanted.split('-').filter(Boolean);
    for (let n = parts.length; n >= 1; n--) {
      const hit = byLower[parts.slice(0, n).join('-').toLowerCase()];
      if (hit) return hit;
    }
    return BASE_LANGUAGE;
  }

  /* Record the OS locale; if 'auto' is selected the rendered
     language follows immediately. */
  function setSystemLocale(locale) {
    systemLocale = locale ? String(locale) : '';
    if (selectedLanguage === AUTO_LANGUAGE) {
      currentLanguage = resolveLanguage(AUTO_LANGUAGE);
    }
    return currentLanguage;
  }

  function registerPack(code, pack, opts) {
    if (!code || !pack || typeof pack !== 'object') return false;
    const key = String(code);
    /* User packs may override a built-in pack of the same code:
       merging keeps built-in keys the user pack does not provide,
       so a partial override still shows the built-in language
       instead of dropping straight to English. */
    packs[key] =
      opts && opts.merge && packs[key]
        ? { ...packs[key], ...pack }
        : pack;
    /* A pack arriving after 'auto' was selected (user packs
       load asynchronously) may be the locale's best match. */
    if (selectedLanguage === AUTO_LANGUAGE) {
      currentLanguage = resolveLanguage(AUTO_LANGUAGE);
    }
    return true;
  }

  function getPack(code) {
    return packs[code] || null;
  }

  /* Validate/normalise an untrusted user Language Pack (parsed
     JSON from userData/languages/). Accepts either
       {meta: {code, label, nativeLabel}, messages: {key: text}}
     or a flat {key: text} object with an optional __meta.
     Returns {code, pack} or null; never throws. Non-string
     values are dropped, sizes are capped, and missing keys are
     fine — they fall back to English at lookup time. */
  function sanitizePack(raw, fallbackCode) {
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
      }
      const meta =
        raw.meta && typeof raw.meta === 'object' ? raw.meta : raw.__meta || {};
      const code = String(meta.code || fallbackCode || '');
      if (code === AUTO_LANGUAGE) return null; /* reserved value */
      if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]+)*$/.test(code)) return null;
      const source =
        raw.messages && typeof raw.messages === 'object'
          ? raw.messages
          : raw;
      const pack = {
        __meta: {
          code,
          label: String(meta.label || code).slice(0, 60),
          nativeLabel: String(
            meta.nativeLabel || meta.label || code
          ).slice(0, 60)
        }
      };
      let count = 0;
      for (const [key, value] of Object.entries(source)) {
        if (key === '__meta' || key === 'meta' || key === 'messages') {
          continue;
        }
        if (typeof value !== 'string') continue;
        if (!/^[A-Za-z0-9_.-]+$/.test(key)) continue;
        pack[key] = value.slice(0, 4000);
        if (++count >= 5000) break;
      }
      return { code, pack };
    } catch (_e) {
      return null;
    }
  }

  function availableLanguages() {
    return Object.keys(packs)
      .sort((a, b) =>
        a === BASE_LANGUAGE ? -1 : b === BASE_LANGUAGE ? 1 : a.localeCompare(b)
      )
      .map((code) => {
        const meta = (packs[code] && packs[code].__meta) || {};
        return {
          code,
          label: meta.label || code,
          nativeLabel: meta.nativeLabel || meta.label || code
        };
      });
  }

  /* The selected language is kept even if its pack is not
     loaded (e.g. a pack was removed): every lookup then falls
     back to English, and re-adding the pack restores it.
     'auto' is kept as the selection and resolved against the
     system locale for rendering. */
  function setLanguage(code) {
    selectedLanguage =
      typeof code === 'string' && code ? code : BASE_LANGUAGE;
    currentLanguage = resolveLanguage(selectedLanguage);
    return currentLanguage;
  }

  /* The pack code actually rendering ('auto' already resolved). */
  function getLanguage() {
    return currentLanguage;
  }

  /* The raw settings value, which may be 'auto'. */
  function getSelectedLanguage() {
    return selectedLanguage;
  }

  function lookup(code, key) {
    const pack = packs[code];
    if (!pack) return undefined;
    const value = pack[key];
    return typeof value === 'string' ? value : undefined;
  }

  function has(key, code) {
    return lookup(code || currentLanguage, key) !== undefined;
  }

  function format(template, params) {
    if (params == null) return template;
    return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => {
      const value = Array.isArray(params)
        ? params[Number(name)]
        : params[name];
      return value == null ? match : String(value);
    });
  }

  function t(key, params) {
    const value =
      lookup(currentLanguage, key) ??
      lookup(BASE_LANGUAGE, key) ??
      String(key);
    return format(value, params);
  }

  /* Keys of one pack (metadata excluded); used by tests to
     verify pack coverage against the English base. */
  function packKeys(code) {
    const pack = packs[code];
    if (!pack) return [];
    return Object.keys(pack).filter((k) => k !== '__meta');
  }

  return {
    BASE_LANGUAGE,
    AUTO_LANGUAGE,
    resolveLanguage,
    setSystemLocale,
    getSelectedLanguage,
    registerPack,
    getPack,
    sanitizePack,
    availableLanguages,
    setLanguage,
    getLanguage,
    has,
    t,
    packKeys
  };
});

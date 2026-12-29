'use strict';
/* On-device page translation (Firefox-style).
 *
 * Engine: Bergamot translator (the engine behind Firefox
 * Translations), vendored under src/translation/bergamot/ under
 * MPL-2.0 — see src/translation/NOTICE.md. It runs in a worker
 * thread of the main process; page text never leaves the device.
 *
 * Models are not bundled. The first time a language pair is used,
 * its model files are downloaded from Mozilla's official Firefox
 * Translations model registry into
 * <userData>/translation-models/<pair>/ and reused offline after
 * that. Pairs are all to/from English, so other combinations
 * pivot through English (two models), exactly like Firefox.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const REGISTRY_URL =
  'https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/db/models.json';
const REGISTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 180000;

/* Normalize a language tag to the registry's spelling:
   'ja-JP' -> 'ja', 'zh-Hans' -> 'zh', 'zh-Hant'/'zh-TW' ->
   'zh_hant', 'nb'/'nn'/'no' stay as-is (all exist). */
function normalizeLang(code) {
  if (!code || typeof code !== 'string') return '';
  const parts = code.trim().toLowerCase().replace(/_/g, '-').split('-');
  const primary = parts[0];
  if (!/^[a-z]{2,3}$/.test(primary)) return '';
  if (primary === 'zh') {
    if (parts.includes('hant') || parts.includes('tw') || parts.includes('hk'))
      return 'zh_hant';
    return 'zh';
  }
  if (primary === 'iw') return 'he';
  if (primary === 'in') return 'id';
  return primary;
}

/* Guess the page language: the <html lang> attribute wins when it
   is present and plausible; otherwise the dominant script of the
   text decides. Latin script is reported as English (the pivot
   language) — a wrong guess there still usually produces a
   readable result, and the manual button can be pressed again
   after fixing the target in settings. */
function detectLanguage(text, langAttr) {
  const fromAttr = normalizeLang(langAttr);
  const sample = String(text || '').slice(0, 8000);
  const counts = {
    kana: 0, hangul: 0, han: 0, cyrillic: 0, arabic: 0,
    devanagari: 0, hebrew: 0, thai: 0, greek: 0, latin: 0
  };
  for (const ch of sample) {
    const c = ch.codePointAt(0);
    if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0x31f0 && c <= 0x31ff))
      counts.kana++;
    else if (c >= 0xac00 && c <= 0xd7af) counts.hangul++;
    else if (c >= 0x4e00 && c <= 0x9fff) counts.han++;
    else if (c >= 0x0400 && c <= 0x04ff) counts.cyrillic++;
    else if (c >= 0x0600 && c <= 0x06ff) counts.arabic++;
    else if (c >= 0x0900 && c <= 0x097f) counts.devanagari++;
    else if (c >= 0x0590 && c <= 0x05ff) counts.hebrew++;
    else if (c >= 0x0e00 && c <= 0x0e7f) counts.thai++;
    else if (c >= 0x0370 && c <= 0x03ff) counts.greek++;
    else if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) ||
             (c >= 0xc0 && c <= 0x24f)) counts.latin++;
  }
  let scriptLang = '';
  if (counts.kana > 0) scriptLang = 'ja';
  else if (counts.hangul > 0 && counts.hangul >= counts.han) scriptLang = 'ko';
  else if (counts.han > 0 && counts.han > counts.latin) scriptLang = 'zh';
  else {
    const byScript = [
      ['cyrillic', 'ru'], ['arabic', 'ar'], ['devanagari', 'hi'],
      ['hebrew', 'he'], ['thai', 'th'], ['greek', 'el'], ['latin', 'en']
    ];
    let best = 0;
    for (const [name, lang] of byScript) {
      if (counts[name] > best) { best = counts[name]; scriptLang = lang; }
    }
  }
  /* A lang attribute that flatly contradicts the script (e.g.
     lang="en" on a Japanese page) is ignored. */
  if (fromAttr) {
    const scriptOf = {
      ja: 'kana', ko: 'hangul', zh: 'han', zh_hant: 'han',
      ru: 'cyrillic', uk: 'cyrillic', bg: 'cyrillic', sr: 'cyrillic',
      be: 'cyrillic', ar: 'arabic', fa: 'arabic', ur: 'arabic',
      ug: 'arabic', hi: 'devanagari', mr: 'devanagari', he: 'hebrew',
      th: 'thai', el: 'greek'
    };
    const expected = scriptOf[fromAttr];
    if (expected) return counts[expected] > 0 ? fromAttr : scriptLang || fromAttr;
    /* Latin-script lang attribute but the text is dominated by a
       non-Latin script: trust the text. */
    if (scriptLang && scriptLang !== 'en') return scriptLang;
    return fromAttr;
  }
  return scriptLang;
}

/* Pick which registry entry to download for a pair: the release
   build Firefox desktop ships, never an Android-only or nightly
   one when a release exists. */
function pickModel(entries) {
  if (!Array.isArray(entries) || !entries.length) return null;
  const score = (e) => {
    const status = String(e.releaseStatus || '');
    if (status === 'Release Desktop') return 0;
    if (status === 'Release') return 1;
    if (status === 'Release Android') return 3;
    if (status) return 4;
    return 2;
  };
  return [...entries].sort((a, b) => score(a) - score(b))[0];
}

/* Excluded-site check: entries are hostnames (optionally with a
   leading '*.'), matched against the page host and its parents. */
function isExcludedSite(host, excluded) {
  if (!host || !Array.isArray(excluded)) return false;
  const h = String(host).toLowerCase();
  return excluded.some((raw) => {
    const entry = String(raw || '').trim().toLowerCase().replace(/^\*\./, '');
    if (!entry) return false;
    return h === entry || h.endsWith('.' + entry);
  });
}

/* Keep the original segment's leading/trailing whitespace so
   inline layout (spaces around links etc.) survives. */
function preserveWhitespace(original, translated) {
  const lead = /^\s*/.exec(original)[0];
  const trail = /\s*$/.exec(original)[0];
  return lead + String(translated || '').trim() + trail;
}

/* Distance from a segment's document position [top, bottom, fixed]
   to the viewport [viewTop, viewBottom]: 0 when visible (or in a
   fixed header), otherwise the pixel gap. Viewport-first
   translation sorts by this so what the user is looking at is
   translated first and the rest follows in the background. */
function segmentDistance(pos, viewTop, viewBottom) {
  if (!pos) return 0;
  if (pos[2]) return 0;
  if (pos[1] >= viewTop && pos[0] <= viewBottom) return 0;
  return pos[0] > viewBottom ? pos[0] - viewBottom : viewTop - pos[1];
}

function prioritizeIndices(indices, positions, viewTop, viewBottom) {
  return [...indices].sort((a, b) => {
    const d =
      segmentDistance(positions[a], viewTop, viewBottom) -
      segmentDistance(positions[b], viewTop, viewBottom);
    return d !== 0 ? d : a - b;
  });
}

/* Take the next chunk of prioritized indices, bounded by total
   characters and count so each chunk finishes (and can be shown)
   quickly instead of waiting for the whole page. Always takes at
   least one index, however long that segment is. */
function takeChunk(sorted, segments, maxChars, maxCount) {
  const chunk = [];
  let chars = 0;
  for (const idx of sorted) {
    if (chunk.length >= maxCount) break;
    const len = segments[idx] ? segments[idx].length : 0;
    if (chunk.length && chars + len > maxChars) break;
    chunk.push(idx);
    chars += len;
  }
  return chunk;
}

/* Split a block segment into sentences for translation. The
   model translates sentence by sentence internally anyway, and
   a whole paragraph carrying many protected/inline markers
   confuses it (subjects drop, markers duplicate: "They
   <3>are not supported</3> by <4>." came back with the subject
   gone and a particle inside the link). One sentence at a time
   keeps each segment's marker count low. Abbreviations and
   initials do not split. */
function splitSentences(segment) {
  const text = String(segment || '');
  const abbrev = new Set([
    'e', 'i', 'etc', 'vs', 'mr', 'mrs', 'ms', 'dr', 'prof', 'sr',
    'jr', 'st', 'fig', 'no', 'vol', 'pp', 'approx', 'dept', 'est',
    'inc', 'ltd', 'co', 'al'
  ]);
  const parts = [];
  let start = 0;
  const re = /([.!?。！？]+["'”’)\]]*)\s+(?=[A-Z0-9"“'(\[<])/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const before = text.slice(start, match.index);
    const wordMatch = /([A-Za-z]+)$/.exec(before);
    const word = wordMatch ? wordMatch[1].toLowerCase() : '';
    if (word.length <= 1 || abbrev.has(word)) continue;
    parts.push(text.slice(start, match.index + match[1].length).trim());
    start = match.index + match[0].length;
  }
  parts.push(text.slice(start).trim());
  const out = parts.filter(Boolean);
  return out.length ? out : [text];
}

/* Longest common substring, for locating an inline element's
   separately translated text inside the block translation when
   the two do not match exactly. */
function longestCommonSubstring(a, b) {
  if (!a || !b || a.length > 600 || b.length > 4000) return '';
  let prev = new Array(b.length + 1).fill(0);
  let bestLen = 0;
  let bestEnd = 0;
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > bestLen) { bestLen = cur[j]; bestEnd = i; }
      }
    }
    prev = cur;
  }
  return a.slice(bestEnd - bestLen, bestEnd);
}

/* Put inline elements (links, emphasis) back into a translated
   block. Inline text is NOT marked in the segment sent to the
   model: numeric tags around link text wreck en->ja output
   ("They <3>are not supported</3> by <4>." loses its subject;
   "<0>porting</0>" stays untranslated). Instead the block is
   translated as plain text (protected placeholders only) and
   each inline element's text is translated separately; here
   that translation — or the original text, for names the model
   keeps verbatim like "systemd" — is located in the block
   translation and wrapped in the element's numeric tags for
   distributeMarkedText. When neither is found, a long common
   substring is wrapped; failing that the element stays empty
   and the sentence still reads correctly as plain text.
 *
 * inlineList: [{id, text, translated}] */
function wrapInlineTranslations(translated, inlineList) {
  let text = String(translated || '');
  if (!Array.isArray(inlineList) || !inlineList.length) return text;
  const occupied = []; // [start, end) ranges already wrapped
  const overlaps = (start, end, ranges) =>
    ranges.some(([a, b]) => start < b && end > a);
  const findSpot = (candidate, minLength) => {
    if (!candidate || candidate.length < (minLength || 3)) return -1;
    const markerRanges = [];
    const markerRe = /<\/?\d+>/g;
    let m;
    while ((m = markerRe.exec(text)) !== null)
      markerRanges.push([m.index, m.index + m[0].length]);
    let from = 0;
    for (;;) {
      const idx = text.indexOf(candidate, from);
      if (idx < 0) return -1;
      const end = idx + candidate.length;
      const cutsMarker = markerRanges.some(
        ([a, b]) => idx < b && end > a && !(idx <= a && end >= b)
      );
      if (!cutsMarker && !overlaps(idx, end, occupied)) return idx;
      from = idx + 1;
    }
  };
  const items = [...inlineList].sort(
    (a, b) =>
      String(b.translated || '').length - String(a.translated || '').length
  );
  for (const item of items) {
    if (item.id == null) continue;
    const translatedText = String(item.translated || '').trim();
    const originalText = String(item.text || '').trim();
    let candidate = '';
    let idx = -1;
    for (const cand of [translatedText, originalText]) {
      /* A two-character translation (移植 for "porting") is
         still worth wrapping; original text needs three. */
      idx = findSpot(cand, cand === translatedText ? 2 : 3);
      if (idx >= 0) { candidate = cand; break; }
    }
    if (idx < 0 && translatedText.length >= 4) {
      const common = longestCommonSubstring(translatedText, text).trim();
      if (common.length >= 4 &&
          common.length >= translatedText.length * 0.5) {
        idx = findSpot(common);
        if (idx >= 0) candidate = common;
      }
    }
    if (idx < 0) continue;
    const open = '<' + item.id + '>';
    const close = '</' + item.id + '>';
    text =
      text.slice(0, idx) + open + candidate + close +
      text.slice(idx + candidate.length);
    for (const range of occupied) {
      if (range[0] >= idx) {
        range[0] += open.length + close.length;
        range[1] += open.length + close.length;
      }
    }
    occupied.push([idx, idx + open.length + candidate.length + close.length]);
  }
  return text;
}

/* Renumber protected markers in a sentence to start from <0>.
   Marker numbers are not inert for the model: "They are not
   supported by <0>." translates correctly, the same sentence
   with <5> (its block-level id) loses the subject. Each
   sentence therefore gets fresh low numbers, restored to the
   block-level ids after translation. */
function renumberMarkers(text) {
  const map = []; // new id -> old id
  const seen = new Map();
  const out = String(text || '').replace(/<(\/?)(\d+)>/g, (m, slash, n) => {
    const old = Number(n);
    if (!seen.has(old)) {
      seen.set(old, map.length);
      map.push(old);
    }
    return '<' + slash + seen.get(old) + '>';
  });
  return { text: out, map };
}

function restoreMarkers(text, map) {
  if (!map || !map.length) return String(text || '');
  return String(text || '').replace(/<(\/?)(\d+)>/g, (m, slash, n) => {
    const old = map[Number(n)];
    return old == null ? m : '<' + slash + old + '>';
  });
}


/* The model invents spellings for names it does not know
   ("Arch" -> "Arcch"/"Arcix", "amd64" -> "AMD64"). Proper nouns
   now travel as plain text (empty placeholders made the model
   drop subjects: "They are not supported by <4>." came back
   subject-less), so known mistranslations are repaired here,
   but only when the source segment actually contains the name. */
function fixProperNounMistranslations(translated, source) {
  let text = String(translated || '');
  const src = String(source || '');
  if (/\bArch Linux\b/.test(src)) {
    text = text
      .replace(/\bArcch Linux\b/g, 'Arch Linux')
      .replace(/\bArcix Linux\b/g, 'Arch Linux')
      .replace(/\bArchLinux\b/g, 'Arch Linux')
      .replace(/アーチ[・]?リナックス/g, 'Arch Linux');
  }
  if (/\bArch\b/.test(src)) {
    text = text
      .replace(/\bArcch\b/g, 'Arch')
      .replace(/\bArcix\b/g, 'Arch');
  }
  if (/\bamd64\b/.test(src) && !/\bAMD64\b/.test(src))
    text = text.replace(/\bAMD64\b/g, 'amd64');
  if (/\bx86_64\b/.test(src))
    text = text.replace(/\bx86-64\b/g, 'x86_64');
  return text;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* Protected slots (code, proper nouns, identifiers, footnote
   markers) are sent to the model as their original plain text,
   not as empty <id> placeholders: an empty placeholder gives
   the model nothing to attach grammar to and subjects vanish.
   After translation the original (or a known mistranslation of
   it) is located in the output and swapped back for the <id>
   marker distributeMarkedText anchors on, so the slot itself
   keeps its verbatim original and word order still works.
   Longer originals are matched first so "Arch" cannot steal
   the head of "Arch Linux". */
function insertProtectedMarkers(translated, slots) {
  let text = String(translated || '');
  const originalById = new Map();
  for (const slot of slots || []) {
    if (slot.kind !== 'protected' || slot.id == null) continue;
    originalById.set(
      slot.id, (originalById.get(slot.id) || '') + (slot.original || ''));
  }
  const entries = [...originalById.entries()]
    .map(([id, original]) => [id, original.trim()])
    .filter(([, original]) => original.length >= 2)
    .sort((a, b) => b[1].length - a[1].length);
  for (const [id, original] of entries) {
    if (new RegExp('<\\/?' + id + '>').test(text)) continue;
    const variants = [original];
    if (original === 'Arch Linux')
      variants.push('Arcch Linux', 'Arcix Linux', 'ArchLinux');
    if (original === 'Arch') variants.push('Arcch', 'Arcix');
    let replaced = false;
    for (const variant of variants) {
      const boundary = /^[A-Za-z0-9_]/.test(variant) &&
        /[A-Za-z0-9_]$/.test(variant);
      const re = new RegExp(
        (boundary ? '(?<![A-Za-z0-9_])' : '') +
          escapeRegExp(variant) +
          (boundary ? '(?![A-Za-z0-9_])' : ''),
        'i'
      );
      if (re.test(text)) {
        text = text.replace(re, '<' + id + '>');
        replaced = true;
        break;
      }
    }
    void replaced;
  }
  return text;
}

/* Distribute a translated block back over its text-node slots.
 *
 * Blocks (a paragraph, a list item, ...) are translated as one
 * segment so the model sees whole sentences; translating text
 * node by node shreds sentences at every link or <code> and the
 * fragments come back as nonsense. Inline elements inside the
 * block are marked in the segment with numeric tags:
 *   "Arch only supports the <0> architecture, see <1>this</1>."
 * <0> alone is a protected slot (code, a proper noun, an
 * identifier) whose original text is kept verbatim; it is
 * re-inserted by insertProtectedMarkers after translation,
 * since the segment itself carries the original plain text.
 * <1>...</1>
 * wraps a translatable inline element (a link, emphasis) whose
 * translated text goes back into that element. Inline tags are
 * added after translation by wrapInlineTranslations, not sent
 * to the model (see there for why).
 *
 * slots: [{kind: 'plain'|'inline'|'protected', id}] in document
 * order; inline/protected slots sharing an id belong to the same
 * element. Returns one entry per slot: the text to write, or
 * null for protected slots (keep the original). The model
 * sometimes mangles the tags (drops the slash in a closing tag,
 * drops a tag entirely), so parsing is forgiving: a repeated
 * opening tag closes the element, unknown tags are stripped, and
 * text that cannot be attributed lands in the nearest slot
 * instead of being lost.
 *
 * Returns {results, order}: order lists slot indices in the
 * order they appear in the translation, so the caller can move
 * the inline elements themselves into translated word order
 * (Japanese routinely moves a link to the other end of the
 * sentence; writing chunks into the original DOM positions
 * would interleave them into nonsense). */
function distributeMarkedText(translated, slots) {
  translated = insertProtectedMarkers(translated, slots);
  const kindById = new Map();
  for (const slot of slots) {
    if (slot.kind !== 'plain' && slot.id != null)
      kindById.set(slot.id, slot.kind);
  }
  const sequence = [];
  /* {type:'plain'|'inlineChunk',text,id?} | {type:'marker',id} */
  const stack = [];
  const order = [];
  const firstSlotById = new Map();
  slots.forEach((slot, i) => {
    if (slot.kind !== 'plain' && slot.id != null &&
        !firstSlotById.has(slot.id))
      firstSlotById.set(slot.id, i);
  });
  const insideIdById = new Map();
  slots.forEach((slot, i) => {
    if (slot.kind !== 'plain' && slot.id != null &&
        !insideIdById.has(slot.id))
      insideIdById.set(slot.id, slot.insideId != null ? slot.insideId : null);
  });
  const pushChunk = (raw) => {
    const text = String(raw || '')
      .replace(/\uFFFD/g, '')
      .replace(/⟦\/?\d+⟧/g, '');
    if (!text) return;
    if (stack.length) {
      /* A dropped closing tag lets the inline element swallow
         the rest of the sentence. Link text does not contain a
         sentence terminator followed by more text, so split
         there and close the element. */
      const end = text.indexOf('。');
      if (end >= 0 && text.slice(end + 1).trim()) {
        const id = stack[stack.length - 1];
        sequence.push({
          type: 'inlineChunk', id, text: text.slice(0, end + 1)
        });
        stack.pop();
        pushChunk(text.slice(end + 1));
        return;
      }
      const id = stack[stack.length - 1];
      sequence.push({ type: 'inlineChunk', id, text });
    } else {
      sequence.push({ type: 'plain', text });
    }
  };
  /* The model occasionally drops the '<' of a tag, leaving a
     bare "4>"; accept that too when the number is a known id. */
  const tokenRe = /<\s*(\/?)\s*(\d+)\s*>|(?<![\d<])(\d+)>/g;
  const source = String(translated || '');
  let last = 0;
  let match;
  while ((match = tokenRe.exec(source)) !== null) {
    pushChunk(source.slice(last, match.index));
    last = tokenRe.lastIndex;
    const closing = match[1] === '/';
    const id = Number(match[2] !== undefined ? match[2] : match[3]);
    const kind = kindById.get(id);
    if (!kind) continue;
    if (kind === 'protected') {
      /* A protected placeholder that does not belong inside the
         open inline element means its closing tag was dropped. */
      if (stack.length &&
          insideIdById.get(id) !== stack[stack.length - 1])
        stack.length = 0;
      if (!closing && firstSlotById.has(id))
        sequence.push({ type: 'marker', id });
      continue;
    }
    if (closing || stack.includes(id)) {
      /* Close this element (and anything opened inside it). A
         repeated opening tag is the model dropping the slash. */
      while (stack.length && stack[stack.length - 1] !== id) stack.pop();
      stack.pop();
    } else {
      /* Inline elements are never nested in the segment (only
         the outermost is marked), so an opening tag while one
         is open means the previous closing tag was dropped. */
      if (stack.length &&
          insideIdById.get(id) !== stack[stack.length - 1])
        stack.length = 0;
      stack.push(id);
      if (firstSlotById.has(id)) sequence.push({ type: 'marker', id });
    }
  }
  pushChunk(source.slice(last));

  const results = slots.map((slot) =>
    slot.kind === 'protected' ? null : ''
  );
  const plainSlots = [];
  slots.forEach((slot, i) => {
    if (slot.kind === 'plain') plainSlots.push(i);
  });
  /* Assign each plain chunk to a plain slot between the same
     markers it sits between in the translation. Chunk count
     rarely equals slot count (inline text travels as plain text
     now, so a paragraph with five links may come back as two
     chunks around one protected placeholder); sequential
     assignment would put the sentence tail inside a footnote
     link. Anchoring on markers keeps chunks in reading order
     and leaves the other slots empty. */
  const lastSlotById = new Map();
  slots.forEach((slot, i) => {
    if (slot.kind !== 'plain' && slot.id != null)
      lastSlotById.set(slot.id, i);
  });
  const wrappedInlineIds = new Set(
    sequence
      .filter(
        (item) =>
          item.type === 'marker' && kindById.get(item.id) === 'inline'
      )
      .map((item) => item.id)
  );
  const usedPlain = new Set();
  sequence.forEach((item, idx) => {
    if (item.type === 'marker') {
      if (firstSlotById.has(item.id)) order.push(firstSlotById.get(item.id));
      return;
    }
    let prevId = null;
    let nextId = null;
    /* Inline chunks anchor on the markers around them too: a
       chunk after a protected placeholder inside the link
       belongs in the link slot after that placeholder, or the
       placeholder ends up at the wrong end of the link text. */
    if (item.type === 'inlineChunk') {
      for (let k = idx - 1; k >= 0; k--) {
        if (sequence[k].type === 'marker' && sequence[k].id !== item.id) {
          prevId = sequence[k].id;
          break;
        }
      }
      for (let k = idx + 1; k < sequence.length; k++) {
        if (sequence[k].type === 'marker' && sequence[k].id !== item.id) {
          nextId = sequence[k].id;
          break;
        }
      }
      const rangeStart =
        prevId != null && lastSlotById.has(prevId)
          ? lastSlotById.get(prevId) + 1
          : 0;
      const rangeEnd =
        nextId != null && firstSlotById.has(nextId)
          ? firstSlotById.get(nextId)
          : slots.length;
      const own = slots
        .map((slot, i) => i)
        .filter((i) => slots[i].kind === 'inline' && slots[i].id === item.id);
      let candidates = own.filter((i) => i >= rangeStart && i < rangeEnd);
      if (!candidates.length) candidates = own;
      if (candidates.length) {
        const target =
          candidates.find((i) => !usedPlain.has(i)) ??
          candidates[candidates.length - 1];
        usedPlain.add(target);
        results[target] += item.text;
      }
      return;
    }
    for (let k = idx - 1; k >= 0; k--) {
      if (sequence[k].type === 'marker') { prevId = sequence[k].id; break; }
    }
    for (let k = idx + 1; k < sequence.length; k++) {
      if (sequence[k].type === 'marker') { nextId = sequence[k].id; break; }
    }
    const rangeStart =
      prevId != null && lastSlotById.has(prevId)
        ? lastSlotById.get(prevId) + 1
        : 0;
    const rangeEnd =
      nextId != null && firstSlotById.has(nextId)
        ? firstSlotById.get(nextId)
        : slots.length;
    /* Plain slots, plus inline slots whose element was not
       wrapped back (a heading span covering the whole block, a
       link whose translation was not found): chunks anchored
       after a protected placeholder belong in the slot after
       it, whatever kind that slot is. */
    const chunkSlots = slots
      .map((slot, i) => i)
      .filter(
        (i) =>
          slots[i].kind === 'plain' ||
          (slots[i].kind === 'inline' &&
            !wrappedInlineIds.has(slots[i].id))
      );
    let candidates = chunkSlots.filter(
      (i) => i >= rangeStart && i < rangeEnd
    );
    if (!candidates.length) candidates = chunkSlots;
    if (!candidates.length) {
      /* No plain slot (the block is one link, say): unattributed
         text goes into the first inline slot rather than vanish. */
      const firstInline = slots.findIndex((slot) => slot.kind === 'inline');
      if (firstInline >= 0) {
        results[firstInline] += item.text;
        order.push(firstInline);
      }
      return;
    }
    const target =
      candidates.find((i) => !usedPlain.has(i)) ??
      candidates[candidates.length - 1];
    usedPlain.add(target);
    results[target] += item.text;
    order.push(target);
  });
  return { results, order };
}

class TranslationEngine {
  /* opts: { userDataDir, onProgress({phase, pair}) } */
  constructor(opts) {
    this.dir = path.join(opts.userDataDir, 'translation-models');
    this.onProgress = opts.onProgress || (() => {});
    this.translatorPromise = null;
    this.registryPromise = null;
    this.queue = Promise.resolve();
    /* Session cache of finished segments (nav labels, headings and
       other repeats across pages translate instantly the second
       time). On-device only, capped, oldest evicted first. */
    this.cache = new Map();
  }

  registryFile() {
    return path.join(this.dir, 'registry.json');
  }

  /* Mozilla's model registry, cached on disk so repeat use (and
     offline use with downloaded models) needs no network. */
  async registry() {
    if (this.registryPromise) return this.registryPromise;
    this.registryPromise = (async () => {
      let cached = null;
      try {
        const stat = fs.statSync(this.registryFile());
        cached = JSON.parse(fs.readFileSync(this.registryFile(), 'utf8'));
        if (Date.now() - stat.mtimeMs < REGISTRY_MAX_AGE_MS) return cached;
      } catch (_e) { /* no cache yet */ }
      try {
        const res = await fetch(REGISTRY_URL, {
          signal: AbortSignal.timeout(30000)
        });
        if (!res.ok) throw new Error('registry HTTP ' + res.status);
        const json = await res.json();
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(this.registryFile(), JSON.stringify(json));
        return json;
      } catch (err) {
        if (cached) return cached;
        throw err;
      }
    })();
    this.registryPromise.catch(() => { this.registryPromise = null; });
    return this.registryPromise;
  }

  /* Pairs needed for from->to (direct, or pivoting via English),
     or null when the registry has no route. */
  async route(from, to) {
    const reg = await this.registry();
    const has = (a, b) => Array.isArray(reg.models[a + '-' + b]);
    if (has(from, to)) return [{ from, to }];
    if (from !== 'en' && to !== 'en' && has(from, 'en') && has('en', to))
      return [{ from, to: 'en' }, { from: 'en', to }];
    return null;
  }

  async downloadFile(url, dest, expectedHash) {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
    });
    if (!res.ok) throw new Error('model HTTP ' + res.status + ' ' + url);
    const gz = Buffer.from(await res.arrayBuffer());
    const data = zlib.gunzipSync(gz);
    if (expectedHash) {
      const hash = crypto.createHash('sha256').update(data).digest('hex');
      if (hash !== expectedHash)
        throw new Error('model hash mismatch for ' + url);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, dest);
    return data;
  }

  /* One pair's model buffers, downloading into the cache first
     when needed. This is the backing the Bergamot wrapper calls. */
  async loadPair(from, to) {
    const reg = await this.registry();
    const entry = pickModel(reg.models[from + '-' + to]);
    if (!entry) throw new Error('no model for ' + from + '-' + to);
    const pairDir = path.join(this.dir, from + '-' + to);
    const parts = [
      ['model', entry.files.model],
      ['lexicalShortlist', entry.files.lexicalShortlist],
      ['vocab', entry.files.vocab],
      ['srcVocab', entry.files.srcVocab],
      ['trgVocab', entry.files.trgVocab]
    ].filter(([, f]) => f && f.path);
    const buffers = {};
    let downloading = false;
    for (const [name, file] of parts) {
      const base = path.basename(file.path).replace(/\.gz$/, '');
      const dest = path.join(pairDir, base);
      let data = null;
      try {
        data = fs.readFileSync(dest);
        if (file.uncompressedSize && data.length !== file.uncompressedSize)
          data = null;
      } catch (_e) { /* not downloaded yet */ }
      if (!data) {
        if (!downloading) {
          downloading = true;
          this.onProgress({ phase: 'downloading', pair: from + '-' + to });
        }
        data = await this.downloadFile(
          reg.baseUrl.replace(/\/$/, '') + '/' + file.path,
          dest,
          file.uncompressedHash || null
        );
      }
      buffers[name] = data.buffer.slice(
        data.byteOffset, data.byteOffset + data.byteLength
      );
    }
    const vocabs = buffers.vocab
      ? [buffers.vocab]
      : [buffers.srcVocab, buffers.trgVocab];
    return {
      model: buffers.model,
      shortlist: buffers.lexicalShortlist,
      vocabs,
      config: {}
    };
  }

  async translator() {
    if (!this.translatorPromise) {
      this.translatorPromise = (async () => {
        const mod = await import(
          pathToFileURL(
            path.join(__dirname, 'translation', 'bergamot', 'translator.mjs')
          ).href
        );
        const engine = this;
        class PararelBacking extends mod.TranslatorBacking {
          async loadModelRegistery() {
            const reg = await engine.registry();
            return Object.keys(reg.models).map((key) => {
              const idx = key.indexOf('-');
              return { from: key.slice(0, idx), to: key.slice(idx + 1) };
            });
          }
          async loadTranslationModel({ from, to }) {
            return engine.loadPair(from, to);
          }
        }
        /* Two workers on machines with cores to spare roughly
           halves a long page; a third mostly adds contention (and
           another copy of the model in memory). Batch 8 keeps each
           batch's latency low for progressive display. cacheSize
           turns on Bergamot's own segment cache (off by default). */
        const workers = os.cpus().length >= 4 ? 2 : 1;
        return new mod.BatchTranslator(
          { pivotLanguage: 'en', workers, batchSize: 8 },
          new PararelBacking({ cacheSize: 16384 })
        );
      })();
      this.translatorPromise.catch(() => { this.translatorPromise = null; });
    }
    return this.translatorPromise;
  }

  /* Translate an array of plain-text segments. Jobs are queued so
     two pages never fight over the workers. Duplicate segments are
     translated once and repeats come from the session cache.
     opts.onResult(index, text), when given, fires as each segment
     finishes so the caller can show results progressively instead
     of waiting for the whole page. Returns the translated
     segments, or throws with err.code set: 'unsupported-pair' when
     the registry has no route. */
  translateSegments(from, to, segments, opts) {
    const onResult = opts && opts.onResult;
    const job = async () => {
      const route = await this.route(from, to);
      if (!route) {
        const err = new Error('unsupported pair ' + from + '->' + to);
        err.code = 'unsupported-pair';
        throw err;
      }
      const translator = await this.translator();
      this.onProgress({ phase: 'translating', pair: from + '-' + to });
      const results = new Array(segments.length);
      const byText = new Map(); // text -> [indices]
      segments.forEach((text, i) => {
        if (!byText.has(text)) byText.set(text, []);
        byText.get(text).push(i);
      });
      const pending = [];
      for (const [text, indices] of byText) {
        const key = from + '>' + to + '\0' + text;
        const cached = this.cache.get(key);
        if (cached !== undefined) {
          for (const i of indices) {
            results[i] = cached;
            if (onResult) onResult(i, cached);
          }
        } else {
          pending.push(
            translator
              .translate({ from, to, text })
              .then((r) => r.target.text)
              .then((translated) => {
                if (text.length <= 1000) {
                  this.cache.set(key, translated);
                  if (this.cache.size > 3000)
                    this.cache.delete(this.cache.keys().next().value);
                }
                for (const i of indices) {
                  results[i] = translated;
                  if (onResult) onResult(i, translated);
                }
              })
          );
        }
      }
      await Promise.all(pending);
      return results;
    };
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => {});
    return run;
  }
}

/* distributeMarkedText runs inside the page (serialized by the
   main process), where none of this module's scope exists. It
   depends on insertProtectedMarkers (and that on escapeRegExp),
   so hand the page a self-contained source string with the
   dependencies closed over. Serializing distributeMarkedText
   alone throws "insertProtectedMarkers is not defined" in the
   page and every translation fails at apply time. */
function distributeMarkedTextSource() {
  return (
    '(function () {' +
    'const escapeRegExp = ' + escapeRegExp.toString() + ';' +
    'const insertProtectedMarkers = ' +
    insertProtectedMarkers.toString() + ';' +
    'return ' + distributeMarkedText.toString() + ';' +
    '})()'
  );
}

module.exports = {
  REGISTRY_URL,
  normalizeLang,
  detectLanguage,
  pickModel,
  isExcludedSite,
  preserveWhitespace,
  segmentDistance,
  prioritizeIndices,
  takeChunk,
  splitSentences,
  wrapInlineTranslations,
  renumberMarkers,
  restoreMarkers,
  fixProperNounMistranslations,
  insertProtectedMarkers,
  distributeMarkedText,
  distributeMarkedTextSource,
  TranslationEngine
};

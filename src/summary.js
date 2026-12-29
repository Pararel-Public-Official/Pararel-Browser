'use strict';
/* Extractive summary (Pararel-only): picks the most important
   sentences out of a page / PDF verbatim, entirely on-device.
   No LLM, no network, no API key — the trade-off against an AI
   summary is that sentences are quoted as-is, which is also
   what lets a click jump back to the exact source sentence.

   Pure module: blocks in, ranked sentences out. A block is
   { text, heading?, page?, blockIndex?, ...locator } where any
   extra locator fields (page geometry for PDF, block index for
   web pages) ride through to the selected sentences unchanged.

   Scoring, per sentence:
     - term frequency over the whole document (log-scaled),
       normalised by sentence length so long sentences do not
       win by bulk alone;
     - position: earlier blocks (abstract / lead) weigh more;
     - title and heading terms weigh extra, and sentences right
       after a heading get a small boost;
     - length sanity: fragments and run-ons are penalised.
   Selection is MMR-style: after picking a sentence, near
   duplicates (high token overlap) are pushed down so the
   summary covers different points instead of repeating one.
   Japanese text has no word spaces, so CJK runs contribute
   character bigrams as tokens; Latin text contributes words
   minus stopwords. */

const SUMMARY_COUNTS = [3, 4, 5, 8];
const DEFAULT_SUMMARY_COUNT = 4;

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'else',
  'of', 'at', 'by', 'for', 'with', 'about', 'into', 'through',
  'after', 'over', 'between', 'out', 'against', 'during',
  'without', 'before', 'under', 'around', 'among', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had',
  'do', 'does', 'did', 'will', 'would', 'shall', 'should',
  'can', 'could', 'may', 'might', 'must', 'it', 'its', 'this',
  'that', 'these', 'those', 'i', 'you', 'he', 'she', 'we',
  'they', 'them', 'his', 'her', 'their', 'our', 'your', 'my',
  'as', 'to', 'in', 'on', 'from', 'not', 'no', 'so', 'than',
  'too', 'very', 'also', 'such', 'only', 'own', 'same', 'each',
  'other', 'more', 'most', 'many', 'much', 'when', 'where',
  'which', 'who', 'whom', 'what', 'how', 'all', 'any', 'both',
  'few', 'some', 'one', 'two', 'first', 'using', 'used', 'use',
  'et', 'al', 'fig', 'figure', 'table', 'section', 'page'
]);

function normalizeSummaryCount(value) {
  const n = Number(value);
  return SUMMARY_COUNTS.includes(n) ? n : DEFAULT_SUMMARY_COUNT;
}

function cleanText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

/* Sentence splitting for English and Japanese. English needs
   abbreviation / decimal protection ("28.4 BLEU", "et al.");
   Japanese sentence punctuation ends a sentence even with no
   following space. */
function splitSentences(text) {
  const src = cleanText(text);
  if (!src) return [];
  const abbrev = new Set([
    'e', 'i', 'etc', 'vs', 'mr', 'mrs', 'ms', 'dr', 'prof',
    'sr', 'jr', 'st', 'fig', 'no', 'vol', 'pp', 'approx',
    'dept', 'est', 'inc', 'ltd', 'co', 'al', 'u', 's'
  ]);
  const parts = [];
  let start = 0;
  const re = /([.!?。！？]+["'”’)\]]*)\s*/g;
  let match;
  while ((match = re.exec(src)) !== null) {
    const end = match.index + match[1].length;
    const punct = match[1];
    const rest = src.slice(end);
    if (!rest) break;
    const cjkPunct = /[。！？]/.test(punct);
    if (!cjkPunct) {
      /* English: require whitespace (already consumed) and a
         plausible sentence start after it. */
      const afterSpace = src.slice(match.index + match[0].length);
      if (match[0].length === punct.length) continue; // no space
      if (!/^[A-Z0-9"“'(\[<]/.test(afterSpace)) continue;
      const before = src.slice(start, match.index);
      const wordMatch = /([A-Za-z]+)$/.exec(before);
      const word = wordMatch ? wordMatch[1].toLowerCase() : '';
      if ((word.length === 1 && /[A-Za-z]$/.test(before)) ||
          abbrev.has(word)) {
        continue;
      }
      /* Decimal / version numbers: "28.4" never reaches here
         (no space), but "3. 5" style splits are not sentences. */
      if (/\d$/.test(before) && /^\d/.test(afterSpace)) continue;
    }
    const sentence = src.slice(start, end).trim();
    if (sentence) parts.push(sentence);
    start = end;
    while (start < src.length && src[start] === ' ') start++;
    re.lastIndex = start;
  }
  const tail = src.slice(start).trim();
  if (tail) parts.push(tail);
  return parts.filter(Boolean);
}

/* Tokens for scoring: Latin words (stopwords removed) plus
   CJK character bigrams. Numbers keep a small presence —
   results like "28.4 BLEU" matter in papers. */
function tokenize(text) {
  const src = String(text || '').toLowerCase();
  const tokens = [];
  const latin = src.match(/[a-z][a-z0-9]*(?:[-'][a-z]+)*/g) || [];
  for (const word of latin) {
    if (word.length < 3 || STOPWORDS.has(word)) continue;
    tokens.push(word);
  }
  const cjkRuns = src.match(/[\u3040-\u30ff\u3400-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i + 1 < run.length; i++) {
      tokens.push(run.slice(i, i + 2));
    }
  }
  return tokens;
}

function isCjkHeavy(text) {
  const src = String(text || '');
  const cjk = (src.match(/[\u3040-\u30ff\u3400-\u9fff]/g) || []).length;
  return cjk > 0 && cjk * 3 >= src.replace(/\s/g, '').length;
}

/* Length sanity factor: 0 for fragments, 1 in the sweet spot,
   tapering for run-ons. */
function lengthFactor(text) {
  const len = cleanText(text).length;
  if (isCjkHeavy(text)) {
    if (len < 12) return 0;
    if (len < 24) return 0.55;
    if (len <= 180) return 1;
    if (len <= 280) return 0.7;
    return 0.4;
  }
  const words = cleanText(text).split(' ').filter(Boolean).length;
  if (words < 5 || len < 25) return 0;
  if (words < 8) return 0.6;
  if (words <= 42) return 1;
  if (words <= 65) return 0.72;
  return 0.45;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/* blocks: [{text, heading?, ...locator}]
   opts: {count, title}
   Returns {sentences: [{text, score, blockIndex, sentenceIndex,
   page?, ...locator}], totalSentences, totalBlocks} with the
   selected sentences in document order. */
function summarizeBlocks(blocks, opts) {
  const o = opts || {};
  const count = normalizeSummaryCount(o.count);
  const list = (Array.isArray(blocks) ? blocks : [])
    .map((b, i) => ({
      ...(b || {}),
      text: cleanText(b && b.text),
      heading: !!(b && b.heading),
      blockIndex:
        b && Number.isInteger(b.blockIndex) ? b.blockIndex : i
    }))
    .filter((b) => b.text);
  if (!list.length) {
    return { sentences: [], totalSentences: 0, totalBlocks: 0 };
  }

  /* Document term frequencies (headings count double: they name
     what the following text is about). */
  const df = new Map();
  const blockTokens = list.map((b) => tokenize(b.text));
  blockTokens.forEach((tokens, i) => {
    const seen = new Set(tokens);
    for (const t of seen) {
      df.set(t, (df.get(t) || 0) + (list[i].heading ? 2 : 1));
    }
  });
  const titleTokens = new Set(tokenize(o.title || ''));
  const headingTokens = new Set();
  list.forEach((b, i) => {
    if (b.heading) for (const t of blockTokens[i]) headingTokens.add(t);
  });

  const candidates = [];
  let order = 0;
  list.forEach((block, bi) => {
    if (block.heading) return; // headings steer, never selected
    const sentences = splitSentences(block.text);
    /* Sentences right after a heading usually state the point. */
    const afterHeading = bi > 0 && list[bi - 1].heading;
    sentences.forEach((text, si) => {
      const factor = lengthFactor(text);
      const tokens = tokenize(text);
      const tokenSet = new Set(tokens);
      let score = 0;
      if (factor > 0 && tokens.length) {
        let sum = 0;
        for (const t of tokenSet) {
          let w = Math.log(1 + (df.get(t) || 0));
          if (titleTokens.has(t)) w += 1.6;
          else if (headingTokens.has(t)) w += 0.7;
          sum += w;
        }
        score = sum / Math.sqrt(tokenSet.size);
        /* Position: the lead / abstract carries the summary;
           decay gently so later results sections still count. */
        const rel = list.length > 1 ? bi / (list.length - 1) : 0;
        score *= 1.18 - 0.32 * rel;
        if (afterHeading) score *= 1.12;
        if (si === 0) score *= 1.16; // topic sentence of a block
        /* Concrete results (numbers with units / %) are the
           sentences people quote from papers. */
        if (/\d+(?:\.\d+)?\s*(?:%|bleu|points?|x\b)/i.test(text)) {
          score *= 1.15;
        }
        score *= factor;
      }
      candidates.push({
        text,
        score,
        blockIndex: block.blockIndex,
        sentenceIndex: si,
        page: block.page,
        x: block.x,
        y: block.y,
        width: block.width,
        height: block.height,
        order: order++,
        tokenSet
      });
    });
  });

  const usable = candidates.filter((c) => c.score > 0);
  const pool = usable.length ? usable : candidates;
  const selected = [];
  const ranked = [...pool].sort((a, b) => b.score - a.score);
  /* MMR: relevance minus redundancy against what is picked. */
  while (selected.length < Math.min(count, ranked.length)) {
    let best = null;
    let bestValue = -Infinity;
    for (const cand of ranked) {
      if (selected.includes(cand)) continue;
      let redundancy = 0;
      for (const picked of selected) {
        redundancy = Math.max(
          redundancy,
          jaccard(cand.tokenSet, picked.tokenSet),
          /* Two sentences from one block rarely both belong in
             a short summary; spread picks across the document
             so results / conclusion blocks get a slot. */
          cand.blockIndex === picked.blockIndex ? 0.5 : 0
        );
      }
      if (redundancy > 0.72) continue; // near duplicate
      const value = cand.score * (1 - 0.7 * redundancy);
      if (value > bestValue) {
        bestValue = value;
        best = cand;
      }
    }
    if (!best) break;
    selected.push(best);
  }
  selected.sort((a, b) => a.order - b.order);
  return {
    sentences: selected.map((c) => {
      const out = {
        text: c.text,
        score: Math.round(c.score * 1000) / 1000,
        blockIndex: c.blockIndex,
        sentenceIndex: c.sentenceIndex
      };
      if (c.page != null) out.page = c.page;
      if (c.x != null) {
        out.x = c.x;
        out.y = c.y;
        out.width = c.width;
        out.height = c.height;
      }
      return out;
    }),
    totalSentences: candidates.length,
    totalBlocks: list.length
  };
}

function summarizeText(text, opts) {
  const paragraphs = String(text || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const blocks = (paragraphs.length ? paragraphs : [String(text || '')])
    .map((p) => ({ text: p }));
  return summarizeBlocks(blocks, opts);
}

const Summary = {
  SUMMARY_COUNTS,
  DEFAULT_SUMMARY_COUNT,
  normalizeSummaryCount,
  cleanText,
  splitSentences,
  tokenize,
  lengthFactor,
  summarizeBlocks,
  summarizeText
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = Summary;
}
if (typeof window !== 'undefined') {
  window.PararelSummary = Summary;
}

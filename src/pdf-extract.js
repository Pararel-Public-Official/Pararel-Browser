'use strict';
/* PDF text extraction for on-device translation.
 *
 * The PDF itself is shown by Chromium's built-in viewer, whose
 * text is not reachable from the page DOM, so translation works
 * from the file bytes instead: the main process fetches the PDF
 * (same session, so cookies apply), PDF.js (vendored under
 * src/pdf/, Apache-2.0 — see src/pdf/NOTICE.md) extracts the
 * text page by page with each paragraph's position, and each
 * page is translated and put back where the original text
 * stood in Pararel-PDF-viewer, first page
 * first. Scanned PDFs have no text layer and report no text.
 */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const MAX_PDF_BYTES = 64 * 1024 * 1024;
const MAX_PDF_PAGES = 200;
const MAX_PDF_CHARS = 300000;

/* A URL the built-in viewer would open as a PDF, judged by the
   address alone. PDFs served without a .pdf suffix are caught
   later by the %PDF magic check on the fetched bytes. */
function isPdfUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (/^data:application\/pdf[;,]/i.test(url)) return true;
  try {
    return /\.pdf$/i.test(new URL(url).pathname);
  } catch (_e) {
    return false;
  }
}

/* The file name the server calls the PDF (Content-Disposition),
   which is what Chromium's viewer shows in its toolbar — for
   arXiv that is 1706.03762v7.pdf, not the URL's last segment.
   Handles filename*=UTF-8''... and plain filename=, quoted or
   not; returns '' when there is nothing usable. */
function contentDispositionFilename(header) {
  if (!header || typeof header !== 'string') return '';
  let name = '';
  const star = /filename\*\s*=\s*([^;]+)/i.exec(header);
  if (star) {
    const raw = star[1].trim().replace(/^"|"$/g, '');
    const encoded = raw.replace(/^[^']*'[^']*'/, '');
    try {
      name = decodeURIComponent(encoded);
    } catch (_e) {
      name = encoded;
    }
  } else {
    const plain = /filename\s*=\s*("[^"]*"|[^;]+)/i.exec(header);
    if (plain) name = plain[1].trim().replace(/^"|"$/g, '');
  }
  name = name.split(/[\\/]/).pop().trim();
  return name && name !== '.' && name !== '..' ? name.slice(0, 200) : '';
}

function isPdfBytes(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length > 5 &&
    buffer.subarray(0, 1024).includes('%PDF-')
  );
}

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

/* Join two fragments of one line/paragraph: a space between
   Latin words, none around CJK, and a trailing hyphen from a
   wrapped word disappears. */
function joinFragments(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (/\s$/.test(a) || /^\s/.test(b)) return a + b;
  if (/[-\u00ad]$/.test(a) && /^[a-z]/.test(b))
    return a.slice(0, -1) + b;
  if (CJK.test(a[a.length - 1]) || CJK.test(b[0])) return a + b;
  if (/^[,.;:!?%)\]]/.test(b)) return a + b;
  return a + ' ' + b;
}

/* Group PDF.js text items into paragraphs. Items arrive in
   content-stream order (reading order for ordinary documents,
   column by column for two-column papers), so grouping follows
   that order: a new line when the baseline moves, a new
   paragraph when the gap is clearly larger than the line
   height or the type size changes (headings). Returns
   [{ text, heading, x, y, width, height, fontSize, align }]
   where x/y/width/height are the paragraph's box in PDF
   points with a top-left origin (y measured down from the
   top of the page, pageHeight tall), so the translated text
   can be put back where the original stood. */
function groupTextItems(items, pageWidth, pageHeight) {
  const usable = (items || []).filter((it) => {
    if (!it || typeof it.str !== 'string' || !it.str.trim()) return false;
    /* Rotated text (the arXiv side stamp, sideways table
       headers) has no horizontal box to put a translation
       back into; leave it as the original rendered glyphs. */
    const t = it.transform;
    if (t && Math.abs(t[1]) > 0.2 * Math.max(Math.abs(t[0]), Math.abs(t[3]), 1))
      return false;
    return true;
  });
  if (!usable.length) return [];
  /* Body size = char-weighted median height, so one big heading
     on a sparse page does not become the "body" size. */
  const weighted = usable
    .map((it) => ({
      h: Math.abs(it.height || (it.transform && it.transform[3]) || 0),
      n: it.str.trim().length
    }))
    .filter((e) => e.h > 0)
    .sort((a, b) => a.h - b.h);
  let median = 0;
  const totalChars = weighted.reduce((sum, e) => sum + e.n, 0);
  let seen = 0;
  for (const e of weighted) {
    seen += e.n;
    if (seen >= totalChars / 2) {
      median = e.h;
      break;
    }
  }

  const lines = [];
  let line = null;
  for (const it of usable) {
    const x = it.transform ? it.transform[4] : 0;
    const y = it.transform ? it.transform[5] : 0;
    const h =
      Math.abs(it.height || (it.transform && it.transform[3]) || 0) ||
      median ||
      10;
    const newLine =
      !line ||
      Math.abs(y - line.y) > Math.max(2, 0.5 * Math.max(h, line.h)) ||
      x < line.x - 4;
    if (newLine) {
      line = { text: it.str, x, y, h, endX: x + (it.width || 0) };
      lines.push(line);
    } else {
      const gap = x - line.endX;
      line.text =
        gap > 0.25 * h
          ? joinFragments(line.text, it.str)
          : line.text + it.str;
      line.x = Math.min(line.x, x);
      line.endX = Math.max(line.endX, x + (it.width || 0));
      line.h = Math.max(line.h, h);
    }
    if (it.hasEOL) line = null;
  }

  const paragraphs = [];
  let para = null;
  const startPara = (ln, heading) => {
    para = {
      text: ln.text,
      heading,
      lastY: ln.y,
      lastH: ln.h,
      x: ln.x,
      endX: ln.endX,
      /* Baseline y grows upwards in PDF space: the box top is
         a little above the highest baseline, the bottom a
         little below the lowest (descenders). */
      top: ln.y + 0.85 * ln.h,
      bottom: ln.y - 0.3 * ln.h,
      sizeSum: ln.h * Math.max(1, ln.text.trim().length),
      sizeChars: Math.max(1, ln.text.trim().length)
    };
    paragraphs.push(para);
  };
  for (const ln of lines) {
    const heading = median > 0 && ln.h >= 1.3 * median;
    if (!para) {
      startPara(ln, heading);
      continue;
    }
    const gap = para.lastY - ln.y;
    /* A jump far to the right is the next column, not an
       indented continuation line. */
    const columnJump =
      pageWidth > 0 && ln.x - para.x > 0.18 * pageWidth;
    const breakHere =
      heading !== para.heading ||
      columnJump ||
      gap > 1.9 * Math.max(ln.h, para.lastH) ||
      gap < -0.5 * Math.max(ln.h, para.lastH);
    if (breakHere) {
      startPara(ln, heading);
    } else {
      para.text = joinFragments(para.text, ln.text);
      para.lastY = ln.y;
      para.lastH = ln.h;
      para.x = Math.min(para.x, ln.x);
      para.endX = Math.max(para.endX, ln.endX);
      para.top = Math.max(para.top, ln.y + 0.85 * ln.h);
      para.bottom = Math.min(para.bottom, ln.y - 0.3 * ln.h);
      para.sizeSum += ln.h * Math.max(1, ln.text.trim().length);
      para.sizeChars += Math.max(1, ln.text.trim().length);
    }
  }
  const round1 = (n) => Math.round(n * 10) / 10;
  return paragraphs
    .map((p) => {
      const width = Math.max(1, p.endX - p.x);
      const center = p.x + width / 2;
      /* A short block centred on the page (paper titles,
         "Abstract", a lone author) stays centred; everything
         else is left-aligned like the original column. */
      const align =
        pageWidth > 0 &&
        width < 0.4 * pageWidth &&
        Math.abs(center - pageWidth / 2) < 0.09 * pageWidth
          ? 'center'
          : 'left';
      return {
        text: p.text.replace(/\s+/g, ' ').trim(),
        heading: p.heading,
        x: round1(p.x),
        y: round1((pageHeight || 0) - p.top),
        width: round1(width),
        height: round1(Math.max(1, p.top - p.bottom)),
        fontSize: round1(p.sizeSum / Math.max(1, p.sizeChars)),
        align
      };
    })
    .filter((p) => p.text);
}

/* Where the vendored PDF.js lives. In a packaged build the
   worker file must be a real file (asarUnpack in package.json),
   so prefer the unpacked copy when it exists. */
function pdfDir() {
  const dir = path.join(__dirname, 'pdf');
  const unpacked = dir.replace(
    'app.asar' + path.sep,
    'app.asar.unpacked' + path.sep
  );
  if (unpacked !== dir && fs.existsSync(unpacked)) return unpacked;
  return dir;
}

/* Text extraction goes through the Pararel PDF-viewer API
   (src/pdf-viewer-api.mjs) like the viewer UI does, so a
   PDF-engine update is absorbed in that layer alone. This
   binding only supplies where the bundled engine lives. */
let apiPromise = null;
function loadApi() {
  if (!apiPromise) {
    apiPromise = (async () => {
      const dir = pdfDir();
      const { createPararelPdfViewerApi } = await import(
        pathToFileURL(path.join(__dirname, 'pdf-viewer-api.mjs')).href
      );
      return createPararelPdfViewerApi({
        loadEngine: () =>
          import(pathToFileURL(path.join(dir, 'pdf.min.mjs')).href),
        workerSrc: pathToFileURL(path.join(dir, 'pdf.worker.min.mjs')).href,
        cMapUrl: pathToFileURL(path.join(dir, 'cmaps')).href + '/'
      });
    })();
    apiPromise.catch(() => {
      apiPromise = null;
    });
  }
  return apiPromise;
}

/* Extract text page by page. opts.onPage(page, totalPages,
   paragraphs) is awaited for each page before the next is
   extracted, so the caller can translate and display page 1
   while the rest is still being read. opts.isCancelled()
   stops between pages. Returns { totalPages, pages, chars,
   truncated }. Throws on a corrupt/encrypted PDF. */
async function extractPdfPages(buffer, opts) {
  const options = opts || {};
  const maxPages = options.maxPages || MAX_PDF_PAGES;
  const maxChars = options.maxChars || MAX_PDF_CHARS;
  const api = await loadApi();
  const doc = await api.open(new Uint8Array(buffer));
  let pages = 0;
  let chars = 0;
  let truncated = doc.numPages > maxPages;
  try {
    const limit = Math.min(doc.numPages, maxPages);
    for (let n = 1; n <= limit; n++) {
      if (options.isCancelled && options.isCancelled()) break;
      const page = await doc.pageText(n);
      const viewport = page.viewport;
      const rawWidth = Math.abs(page.view[2] - page.view[0]);
      const rawHeight = Math.abs(page.view[3] - page.view[1]);
      let paragraphs = groupTextItems(page.items, rawWidth, rawHeight);
      if (page.rotate) {
        /* Paragraph boxes are in unrotated page space; map the
           corners through the viewport transform so they land
           where the rendered (rotated) page shows them. */
        const [a, b, c, d, e, f] = viewport.transform;
        paragraphs = paragraphs.map((p) => {
          const corners = [
            [p.x, rawHeight - p.y],
            [p.x + p.width, rawHeight - p.y],
            [p.x, rawHeight - p.y - p.height],
            [p.x + p.width, rawHeight - p.y - p.height]
          ].map(([px, py]) => [a * px + c * py + e, b * px + d * py + f]);
          const xs = corners.map((pt) => pt[0]);
          const ys = corners.map((pt) => pt[1]);
          return {
            ...p,
            x: Math.round(Math.min(...xs) * 10) / 10,
            y: Math.round(Math.min(...ys) * 10) / 10,
            width:
              Math.round((Math.max(...xs) - Math.min(...xs)) * 10) / 10,
            height:
              Math.round((Math.max(...ys) - Math.min(...ys)) * 10) / 10
          };
        });
      }
      const pageSize = {
        width: Math.round(viewport.width * 10) / 10,
        height: Math.round(viewport.height * 10) / 10
      };
      pages = n;
      chars += paragraphs.reduce((sum, p) => sum + p.text.length, 0);
      if (options.onPage)
        await options.onPage(n, doc.numPages, paragraphs, pageSize);
      if (chars >= maxChars) {
        truncated = truncated || n < doc.numPages;
        break;
      }
    }
  } finally {
    await doc.destroy().catch(() => {});
  }
  return { totalPages: doc.numPages, pages, chars, truncated };
}

/* Document facts for the extension API (page count, metadata,
   outline with resolved page numbers), through the same
   Pararel PDF-viewer API as extraction. */
async function inspectPdf(buffer) {
  const api = await loadApi();
  const doc = await api.open(new Uint8Array(buffer));
  try {
    const metadata = await doc.metadata();
    const rawOutline = await doc.outline();
    const convert = async (items, depth) => {
      const out = [];
      for (const item of (items || []).slice(0, 200)) {
        out.push({
          title: String((item && item.title) || '').slice(0, 300),
          page: item ? await doc.destinationPage(item.dest) : null,
          items: depth < 6 ? await convert(item && item.items, depth + 1) : []
        });
      }
      return out;
    };
    const cleanMeta = {};
    for (const [k, v] of Object.entries(metadata || {})) {
      if (typeof v === 'string' || typeof v === 'number')
        cleanMeta[k] = String(v).slice(0, 500);
    }
    return {
      numPages: doc.numPages,
      metadata: cleanMeta,
      outline: rawOutline ? await convert(rawOutline, 0) : []
    };
  } finally {
    await doc.destroy().catch(() => {});
  }
}

module.exports = {
  MAX_PDF_BYTES,
  MAX_PDF_PAGES,
  MAX_PDF_CHARS,
  isPdfUrl,
  isPdfBytes,
  contentDispositionFilename,
  joinFragments,
  groupTextItems,
  extractPdfPages,
  inspectPdf
};

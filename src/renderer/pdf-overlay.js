/* Pararel-PDF-viewer: the translated-PDF viewer, shown in an overlay window covering
   the page area (the page view underneath never shrinks, and
   the tab keeps its URL/history). The main process sends the
   PDF bytes once, then translated blocks page by page, first
   page first; each block is drawn over the original text at
   the position it came from, like web-page translation
   replacing text in place. Figures, tables and rules stay
   from the rendered page underneath. Pressing the translate
   button again closes this overlay and the original Chromium
   PDF viewer is still there underneath.

   The chrome mirrors Chromium's built-in PDF viewer (toolbar
   buttons in the same places, thumbnail sidebar on the left)
   so the translated view does not feel like a foreign window
   pasted over the page, and each block keeps the original
   text colour and ground colour sampled from the rendered
   page (a red notice stays red, no white box on tinted
   paper). */
import {
  openPdfDocument,
  pdfZoomToScale,
  pdfScaleToZoom,
  pdfNextZoom
} from './pararel-pdf-viewer-api.mjs';
import { pickBlockColors } from './pdf-colors.mjs';

const $ = (id) => document.getElementById(id);
const scrollEl = $('scroll');
const sidebarEl = $('sidebar');
const thumbsEl = $('thumbs');
const outlineEl = $('outline');
const railEl = $('rail');
const statusEl = $('status');
const pageInput = $('page-input');

let labels = {};
let jobId = null;
let doc = null;
let docSeq = 0;
let totalPages = 0;
let scale = pdfZoomToScale(100);
let manualZoom = true; // opens at 100%, like the built-in viewer
let fitMode = null; // 'page' | 'width' while a fit is active
let currentPage = 1;
let rotation = 0; // extra clockwise degrees, like the viewer's rotate button
let sidebarOpen = true;
let printing = false;
let pageEls = []; // index 0 = page 1
let thumbEls = [];
let blocksByPage = new Map(); // page -> { pageWidth, pageHeight, blocks }
let observer = null;
let thumbObserver = null;
let sidebarTab = 'thumbs'; // 'thumbs' | 'outline', like the built-in viewer
let fileName = 'PDF';
let findHits = []; // { page, el } in document order
let findIndex = -1;
/* Extension writes (paradoxPdfWrite) and search highlights
   (paradoxPdfControl): overlays on top of the rendered page,
   separate from translation blocks so toggling the original
   does not drop them. */
let extReplacements = new Map(); // page -> [block]
let extAnnotations = []; // [{id,page,x,y,width,height,text,color,...}]
let extFindRects = []; // [{page,x,y,width,height,...}]
/* Extractive-summary jump target: one orange rect over the
   source paragraph, separate from extension find rects so
   clearing one never drops the other. */
let summaryRect = null; // {page,x,y,width,height} | null

function reportState() {
  if (jobId == null) return;
  window.pdfOverlay.sendEvent({
    type: 'state',
    jobId,
    currentPage,
    zoom: pdfScaleToZoom(scale),
    totalPages
  });
}

function setStatus(text) {
  statusEl.textContent = text || '';
}

function template(text, values) {
  return String(text || '').replace(/\{(\w+)\}/g, (_m, key) =>
    values && values[key] != null ? String(values[key]) : ''
  );
}

function pageSizeOf(n) {
  const el = pageEls[n - 1];
  if (!el) return null;
  return {
    width: Number(el.dataset.pageWidth) || 612,
    height: Number(el.dataset.pageHeight) || 792
  };
}

function swapped() {
  return rotation === 90 || rotation === 270;
}

function sizePageEl(el) {
  const w = Number(el.dataset.pageWidth) || 612;
  const h = Number(el.dataset.pageHeight) || 792;
  const innerW = Math.round(w * scale);
  const innerH = Math.round(h * scale);
  const outerW = swapped() ? innerH : innerW;
  const outerH = swapped() ? innerW : innerH;
  el.style.width = outerW + 'px';
  el.style.height = outerH + 'px';
  const inner = el.querySelector('.pdf-page-inner');
  if (inner) {
    inner.style.width = innerW + 'px';
    inner.style.height = innerH + 'px';
    inner.style.left = Math.round((outerW - innerW) / 2) + 'px';
    inner.style.top = Math.round((outerH - innerH) / 2) + 'px';
    inner.style.transform = rotation ? 'rotate(' + rotation + 'deg)' : '';
  }
}

/* Original colours for one block, sampled from the rendered
   page underneath (ground + glyph core colour; see
   pdf-colors.mjs for why the core, not the commonest
   antialiased colour). Returns null until the page has
   rendered; applyBlocks runs again after rendering. */
function sampleBlockColors(canvas, block, size) {
  if (!canvas || !canvas.width || !canvas.height) return null;
  const sx = canvas.width / size.width;
  const sy = canvas.height / size.height;
  const x0 = Math.max(0, Math.floor(block.x * sx));
  const y0 = Math.max(0, Math.floor(block.y * sy));
  const x1 = Math.min(canvas.width, Math.ceil((block.x + block.width) * sx));
  const y1 = Math.min(
    canvas.height,
    Math.ceil((block.y + block.height) * sy)
  );
  if (x1 - x0 < 2 || y1 - y0 < 2) return null;
  let data;
  try {
    data = canvas
      .getContext('2d', { willReadFrequently: true })
      .getImageData(x0, y0, x1 - x0, y1 - y0).data;
  } catch (_e) {
    return null;
  }
  const exact = new Map(); // rgb -> { n, r, g, b }
  const step = Math.max(1, Math.floor(data.length / 4 / 60000));
  for (let i = 0; i < data.length; i += 4 * step) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const ekey = (r << 16) | (g << 8) | b;
    let e = exact.get(ekey);
    if (!e) {
      e = { n: 0, r, g, b };
      exact.set(ekey, e);
    }
    e.n++;
  }
  return pickBlockColors([...exact.values()]);
}

/* Shrink a block's type until the translation fits the box
   the original text occupied (Japanese usually fits at full
   size; longer target languages step down instead of
   spilling over the next paragraph). */
function fitBlock(el) {
  const base = Number(el.dataset.basePx) || 12;
  let size = base;
  el.style.fontSize = size + 'px';
  let guard = 0;
  while (
    el.scrollHeight > el.clientHeight + 1 &&
    size > Math.max(6, base * 0.5) &&
    guard++ < 14
  ) {
    size *= 0.92;
    el.style.fontSize = size + 'px';
  }
}

function applyExtLayer(n) {
  const el = pageEls[n - 1];
  if (!el) return;
  const layer = el.querySelector('.pdf-ext-layer');
  if (!layer) return;
  layer.innerHTML = '';
  const size = pageSizeOf(n);
  const place = (div, r) => {
    const pw = r.pageWidth || size.width;
    const ph = r.pageHeight || size.height;
    div.style.left = (r.x / pw) * 100 + '%';
    div.style.top = (r.y / ph) * 100 + '%';
    div.style.width = (r.width / pw) * 100 + '%';
    div.style.height = (r.height / ph) * 100 + '%';
  };
  for (const r of extFindRects) {
    if (r.page !== n) continue;
    const div = document.createElement('div');
    div.className = 'pdf-ext-find';
    place(div, r);
    layer.appendChild(div);
  }
  if (summaryRect && summaryRect.page === n) {
    const div = document.createElement('div');
    div.className = 'pdf-summary-highlight';
    place(div, summaryRect);
    layer.appendChild(div);
  }
  for (const a of extAnnotations) {
    if (a.page !== n) continue;
    const div = document.createElement('div');
    div.className = 'pdf-annotation';
    div.style.background = (a.color || '#f9ab00') + '55';
    div.style.outlineColor = a.color || '#f9ab00';
    place(div, a);
    layer.appendChild(div);
    if (a.text) {
      const note = document.createElement('div');
      note.className = 'pdf-annotation-note';
      note.textContent = a.text;
      note.style.left = (a.x / (a.pageWidth || size.width)) * 100 + '%';
      note.style.top =
        ((a.y + a.height) / (a.pageHeight || size.height)) * 100 + '%';
      layer.appendChild(note);
    }
  }
}

function applyBlocks(n) {
  const el = pageEls[n - 1];
  const translated = blocksByPage.get(n);
  const replacements = extReplacements.get(n) || [];
  const entry =
    translated ||
    (replacements.length
      ? {
          pageWidth: replacements[0].pageWidth,
          pageHeight: replacements[0].pageHeight,
          blocks: []
        }
      : null);
  if (!el) return;
  applyExtLayer(n);
  if (!entry) {
    const layer = el.querySelector('.pdf-blocks');
    if (layer) layer.innerHTML = '';
    return;
  }
  if (entry.pageWidth && entry.pageHeight) {
    el.dataset.pageWidth = entry.pageWidth;
    el.dataset.pageHeight = entry.pageHeight;
    sizePageEl(el);
  }
  const size = pageSizeOf(n);
  const canvas = el.querySelector('canvas');
  const layer = el.querySelector('.pdf-blocks');
  layer.innerHTML = '';
  for (const block of [...(entry.blocks || []), ...replacements]) {
    const div = document.createElement('div');
    div.className = 'pdf-block' + (block.heading ? ' heading' : '');
    /* Percent geometry, so zoom only changes the type size.
       The cover is padded a few px past the original box so
       no original glyphs peek out at the edges. Headings get
       room to grow sideways (a translated heading is often
       longer than the original) instead of wrapping over the
       paragraph below. */
    let boxX = block.x;
    let boxWidth = block.width;
    if (block.heading) {
      const grown = Math.min(block.width * 1.9, size.width * 0.88);
      if (block.align === 'center') {
        boxWidth = Math.max(block.width, grown);
        boxX = Math.max(0, block.x + block.width / 2 - boxWidth / 2);
      } else {
        boxWidth = Math.max(
          block.width,
          Math.min(grown, size.width * 0.92 - block.x)
        );
      }
    }
    div.style.left = 'calc(' + (boxX / size.width) * 100 + '% - 2px)';
    div.style.top = 'calc(' + (block.y / size.height) * 100 + '% - 1px)';
    div.style.width = 'calc(' + (boxWidth / size.width) * 100 + '% + 4px)';
    div.style.height =
      'calc(' + (block.height / size.height) * 100 + '% + 2px)';
    div.style.textAlign = block.align === 'center' ? 'center' : 'left';
    div.style.lineHeight = block.heading ? '1.15' : '1.45';
    /* Keep the original ink and ground colours. Sampled once
       the page has rendered and cached on the block, so zoom
       and far-page bitmap release do not lose them. */
    if (!block._colors) {
      const sampled = sampleBlockColors(canvas, block, size);
      if (sampled) block._colors = sampled;
    }
    if (block._colors) {
      if (block._colors.color) div.style.color = block._colors.color;
      if (block._colors.background)
        div.style.background = block._colors.background;
    }
    div.dataset.basePx = Math.max(
      6,
      (block.fontSize || 11) * scale * 0.94
    );
    div.textContent = block.text;
    layer.appendChild(div);
    fitBlock(div);
  }
}

async function renderPage(n, seq) {
  const el = pageEls[n - 1];
  if (!el || !doc || seq !== docSeq) return;
  if (el.dataset.renderedScale === String(scale)) return;
  el.dataset.renderedScale = String(scale);
  try {
    const base = await doc.pageSize(n);
    if (seq !== docSeq) return;
    el.dataset.pageWidth = base.width;
    el.dataset.pageHeight = base.height;
    sizePageEl(el);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const canvas = el.querySelector('canvas');
    const task = doc.renderPage(n, canvas, { scale: scale * dpr });
    el._renderTask = task;
    await task.promise;
    /* Release far-away page bitmaps so a long PDF does not
       keep every rendered page in memory; they re-render on
       the way back, translated blocks stay. Printing keeps
       them all until the dialog is done. */
    if (!printing) {
      pageEls.forEach((other, i) => {
        if (Math.abs(i + 1 - n) <= 6) return;
        const c = other.querySelector('canvas');
        if (c && c.width > 0 && other.dataset.renderedScale) {
          c.width = 0;
          c.height = 0;
          delete other.dataset.renderedScale;
        }
      });
    }
    /* The canvas may have resized the page box; re-fit the
       translated blocks that sit on it (and sample their
       original colours now that the page is rendered). */
    applyBlocks(n);
  } catch (_e) {
    /* A page that fails to render still shows its translated
       blocks on the white placeholder. */
    if (el.dataset.renderedScale === String(scale))
      delete el.dataset.renderedScale;
  }
}

async function renderThumb(n, seq) {
  const el = thumbEls[n - 1];
  if (!el || !doc || seq !== docSeq) return;
  const key = String(rotation);
  if (el.dataset.renderedRotation === key) return;
  el.dataset.renderedRotation = key;
  try {
    const base = await doc.pageSize(n, rotation);
    if (seq !== docSeq) return;
    const thumbScale = 108 / base.width;
    const wrap = el.querySelector('.thumb-page');
    wrap.style.height = Math.round(108 * (base.height / base.width)) + 'px';
    const canvas = el.querySelector('canvas');
    await doc.renderPage(n, canvas, {
      scale: thumbScale * Math.min(2, window.devicePixelRatio || 1),
      rotation
    }).promise;
  } catch (_e) {
    if (el.dataset.renderedRotation === key)
      delete el.dataset.renderedRotation;
  }
}

function buildPages(firstSize) {
  scrollEl.innerHTML = '';
  thumbsEl.innerHTML = '';
  pageEls = [];
  thumbEls = [];
  if (observer) observer.disconnect();
  if (thumbObserver) thumbObserver.disconnect();
  observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting)
          renderPage(Number(entry.target.dataset.page), docSeq);
      }
    },
    { root: scrollEl, rootMargin: '900px 0px' }
  );
  thumbObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting)
          renderThumb(Number(entry.target.dataset.page), docSeq);
      }
    },
    { root: sidebarEl, rootMargin: '400px 0px' }
  );
  for (let n = 1; n <= totalPages; n++) {
    const el = document.createElement('div');
    el.className = 'pdf-page';
    el.dataset.page = n;
    el.dataset.pageWidth = firstSize.width;
    el.dataset.pageHeight = firstSize.height;
    const inner = document.createElement('div');
    inner.className = 'pdf-page-inner';
    const canvas = document.createElement('canvas');
    const layer = document.createElement('div');
    layer.className = 'pdf-blocks';
    const extLayer = document.createElement('div');
    extLayer.className = 'pdf-ext-layer';
    inner.appendChild(canvas);
    inner.appendChild(layer);
    inner.appendChild(extLayer);
    el.appendChild(inner);
    sizePageEl(el);
    scrollEl.appendChild(el);
    pageEls.push(el);
    observer.observe(el);
    if (blocksByPage.has(n)) applyBlocks(n);

    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'thumb' + (n === currentPage ? ' active' : '');
    thumb.dataset.page = n;
    const wrap = document.createElement('span');
    wrap.className = 'thumb-page';
    wrap.style.height =
      Math.round(108 * (firstSize.height / firstSize.width)) + 'px';
    wrap.appendChild(document.createElement('canvas'));
    const num = document.createElement('span');
    num.textContent = String(n);
    thumb.appendChild(wrap);
    thumb.appendChild(num);
    thumb.onclick = () => goToPage(n);
    thumbsEl.appendChild(thumb);
    thumbEls.push(thumb);
    thumbObserver.observe(thumb);
  }
}

function fitScale() {
  /* Fit-to-page: the whole page in view, with the same top
     margin the built-in viewer leaves under its toolbar. */
  const size = pageSizeOf(1) || { width: 612, height: 792 };
  const pageWidth = swapped() ? size.height : size.width;
  const pageHeight = swapped() ? size.width : size.height;
  const availW = Math.max(240, scrollEl.clientWidth - 36);
  const availH = Math.max(240, scrollEl.clientHeight - 36);
  return Math.max(0.2, Math.min(availW / pageWidth, availH / pageHeight));
}

function fitWidthScale() {
  const size = pageSizeOf(1) || { width: 612, height: 792 };
  const pageWidth = swapped() ? size.height : size.width;
  const available = Math.max(240, scrollEl.clientWidth - 36);
  return Math.max(0.2, available / pageWidth);
}

function setScale(next, opts) {
  const keepPage = currentPage;
  const keepOffset = pageEls[keepPage - 1]
    ? scrollEl.scrollTop - pageEls[keepPage - 1].offsetTop
    : 0;
  const oldScale = scale;
  scale = Math.max(pdfZoomToScale(10), Math.min(pdfZoomToScale(500), next));
  if (opts && opts.manual) {
    manualZoom = true;
    fitMode = null;
  }
  $('zoom-label').textContent = pdfScaleToZoom(scale) + '%';
  for (const el of pageEls) {
    sizePageEl(el);
    if (el._renderTask) {
      try {
        el._renderTask.cancel();
      } catch (_e) { /* already done */ }
      el._renderTask = null;
    }
    delete el.dataset.renderedScale;
  }
  for (let n = 1; n <= totalPages; n++) {
    if (blocksByPage.has(n) || extReplacements.has(n)) applyBlocks(n);
    else applyExtLayer(n);
  }
  reportState();
  if ($('findbar').classList.contains('open') && $('find-input').value.trim())
    runFind();
  const anchor = pageEls[keepPage - 1];
  if (anchor && oldScale !== scale) {
    scrollEl.scrollTop =
      anchor.offsetTop + keepOffset * (scale / oldScale);
  }
  /* Re-render whatever is near the viewport at the new size. */
  const top = scrollEl.scrollTop - 900;
  const bottom = scrollEl.scrollTop + scrollEl.clientHeight + 900;
  pageEls.forEach((el, i) => {
    if (el.offsetTop + el.offsetHeight > top && el.offsetTop < bottom)
      renderPage(i + 1, docSeq);
  });
}

function markCurrentThumb() {
  thumbEls.forEach((el, i) => {
    el.classList.toggle('active', i + 1 === currentPage);
  });
  const active = thumbEls[currentPage - 1];
  if (active && sidebarOpen) {
    const top = active.offsetTop;
    const bottom = top + active.offsetHeight;
    if (top < sidebarEl.scrollTop || bottom > sidebarEl.scrollTop + sidebarEl.clientHeight)
      sidebarEl.scrollTop = Math.max(0, top - 40);
  }
}

function goToPage(n) {
  const target = Math.max(1, Math.min(totalPages || 1, Math.round(n) || 1));
  const el = pageEls[target - 1];
  if (el) scrollEl.scrollTop = Math.max(0, el.offsetTop - 18);
  currentPage = target;
  pageInput.value = String(target);
  markCurrentThumb();
  reportState();
}

function updateCurrentPage() {
  const probe = scrollEl.scrollTop + scrollEl.clientHeight * 0.35;
  let found = 1;
  for (let i = 0; i < pageEls.length; i++) {
    if (pageEls[i].offsetTop <= probe) found = i + 1;
    else break;
  }
  if (found !== currentPage) {
    currentPage = found;
    markCurrentThumb();
    reportState();
  }
  if (document.activeElement !== pageInput)
    pageInput.value = String(found);
}

scrollEl.addEventListener('scroll', updateCurrentPage, { passive: true });
function zoomStep(dir) {
  setScale(pdfZoomToScale(pdfNextZoom(pdfScaleToZoom(scale), dir)), {
    manual: true
  });
}
$('btn-zoom-in').onclick = () => zoomStep(1);
$('btn-zoom-out').onclick = () => zoomStep(-1);
function fitWidth() {
  manualZoom = false;
  fitMode = 'width';
  setScale(fitWidthScale());
}
function fitPage() {
  manualZoom = false;
  fitMode = 'page';
  setScale(fitScale());
  goToPage(currentPage);
}
$('zoom-label').onclick = fitPage;
$('btn-fit').onclick = fitPage;
function setSidebarTab(tab) {
  sidebarTab = tab;
  $('rail-thumbs').classList.toggle('active', tab === 'thumbs');
  $('rail-outline').classList.toggle('active', tab === 'outline');
  thumbsEl.style.display = tab === 'thumbs' ? '' : 'none';
  outlineEl.classList.toggle('hidden', tab !== 'outline');
  if (!sidebarOpen) toggleSidebar(true);
}
function toggleSidebar(force) {
  sidebarOpen = force != null ? force : !sidebarOpen;
  sidebarEl.classList.toggle('hidden', !sidebarOpen);
  railEl.classList.toggle('hidden', !sidebarOpen);
  if (!manualZoom && doc)
    setScale(fitMode === 'width' ? fitWidthScale() : fitScale());
}
$('btn-sidebar').onclick = () => toggleSidebar();
$('rail-thumbs').onclick = () => setSidebarTab('thumbs');
$('rail-outline').onclick = () => setSidebarTab('outline');
$('btn-rotate').onclick = () => {
  rotation = (rotation + 90) % 360;
  for (const el of pageEls) sizePageEl(el);
  for (const thumb of thumbEls) {
    delete thumb.dataset.renderedRotation;
    const n = Number(thumb.dataset.page);
    const top = thumb.offsetTop;
    if (
      top + thumb.offsetHeight > sidebarEl.scrollTop - 400 &&
      top < sidebarEl.scrollTop + sidebarEl.clientHeight + 400
    )
      renderThumb(n, docSeq);
  }
  if (!manualZoom && doc)
    setScale(fitMode === 'width' ? fitWidthScale() : fitScale());
  else goToPage(currentPage);
};
$('btn-download').onclick = () => {
  if (window.pdfOverlay.sendEvent)
    window.pdfOverlay.sendEvent({ type: 'download' });
};
$('btn-print').onclick = async () => {
  if (printing || !doc) return;
  printing = true;
  const seq = docSeq;
  /* Render every page first so the printout is not blank
     past the first screenful; bitmaps are kept while the
     dialog is up (main process reports print-done). */
  for (let n = 1; n <= totalPages; n++) {
    if (seq !== docSeq) {
      printing = false;
      return;
    }
    await renderPage(n, seq);
  }
  if (window.pdfOverlay.sendEvent)
    window.pdfOverlay.sendEvent({ type: 'print' });
  else printing = false;
};

/* ---- "more" menu, find bar, outline, properties ----
   Same items the built-in viewer's menu offers that can
   actually work here; nothing decorative. */
const ICONS = {
  fit: 'M18 4H6c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H6V6h12z',
  fitWidth: 'M4 5v14h2V5zm14 0v14h2V5zM8 9l-3 3 3 3V9zm8 6l3-3-3-3v6z',
  rotate: 'M17.65 6.35A8 8 0 1 0 19.73 14h-2.08a6 6 0 1 1-1.41-6.24L13 11h7V4z',
  download: 'M19 9h-4V3H9v6H5l7 7zM5 18v2h14v-2z',
  print: 'M19 8H5c-1.66 0-3 1.34-3 3v6h4v4h12v-4h4v-6c0-1.66-1.34-3-3-3zm-3 11H8v-5h8zm3-7c-.55 0-1-.45-1-1s.45-1 1-1 1 .45 1 1-.45 1-1 1zm-1-9H6v4h12z',
  props: 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2zm0-8h-2V7h2z'
};
function menuItem(icon, text, fn) {
  const b = document.createElement('button');
  b.type = 'button';
  b.innerHTML =
    '<svg viewBox="0 0 24 24"><path d="' + ICONS[icon] + '"/></svg>';
  const span = document.createElement('span');
  span.textContent = text;
  b.appendChild(span);
  b.onclick = () => {
    closeMenu();
    fn();
  };
  return b;
}
function closeMenu() {
  $('menu').classList.remove('open');
}
$('btn-more').onclick = (e) => {
  e.stopPropagation();
  const menu = $('menu');
  if (menu.classList.contains('open')) {
    closeMenu();
    return;
  }
  menu.innerHTML = '';
  menu.appendChild(menuItem('fit', labels.fitPage || '', fitPage));
  menu.appendChild(menuItem('fitWidth', labels.fitWidth || '', fitWidth));
  menu.appendChild(menuItem('rotate', labels.rotate || '', () => $('btn-rotate').click()));
  const sep = document.createElement('div');
  sep.className = 'menu-sep';
  menu.appendChild(sep);
  menu.appendChild(menuItem('download', labels.download || '', () => $('btn-download').click()));
  menu.appendChild(menuItem('print', labels.print || '', () => $('btn-print').click()));
  const sep2 = document.createElement('div');
  sep2.className = 'menu-sep';
  menu.appendChild(sep2);
  menu.appendChild(menuItem('props', labels.properties || '', showProperties));
  menu.classList.add('open');
};
document.addEventListener('click', (e) => {
  if (!$('menu').contains(e.target)) closeMenu();
});

async function showProperties() {
  const rows = [];
  rows.push([labels.propFileName || '', fileName]);
  let info = {};
  try {
    if (doc) info = await doc.metadata();
  } catch (_e) { /* metadata is optional */ }
  if (info.Title) rows.push([labels.propTitle || '', String(info.Title)]);
  if (info.Author) rows.push([labels.propAuthor || '', String(info.Author)]);
  rows.push([labels.propPages || '', String(totalPages)]);
  const size = pageSizeOf(1);
  if (size)
    rows.push([
      labels.propPageSize || '',
      Math.round(size.width) + ' x ' + Math.round(size.height) + ' pt'
    ]);
  if (info.PDFFormatVersion)
    rows.push(['PDF', String(info.PDFFormatVersion)]);
  $('props-title').textContent = labels.properties || '';
  const table = $('props-table');
  table.innerHTML = '';
  for (const [k, v] of rows) {
    const tr = document.createElement('tr');
    const td1 = document.createElement('td');
    td1.textContent = k;
    const td2 = document.createElement('td');
    td2.textContent = v;
    tr.appendChild(td1);
    tr.appendChild(td2);
    table.appendChild(tr);
  }
  $('props-close').textContent = labels.close || '';
  $('props-backdrop').classList.add('open');
}
$('props-close').onclick = () =>
  $('props-backdrop').classList.remove('open');
$('props-backdrop').addEventListener('click', (e) => {
  if (e.target === $('props-backdrop'))
    $('props-backdrop').classList.remove('open');
});

/* Outline (bookmarks) from the PDF itself, like the
   built-in viewer's second sidebar tab. */
async function buildOutline(seq) {
  outlineEl.innerHTML = '';
  let outline = null;
  try {
    if (doc) outline = await doc.outline();
  } catch (_e) { /* no outline */ }
  if (seq !== docSeq) return;
  if (!outline || !outline.length) {
    const div = document.createElement('div');
    div.id = 'outline-empty';
    div.textContent = labels.noOutline || '';
    outlineEl.appendChild(div);
    return;
  }
  const addItems = (items, depth) => {
    for (const item of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'outline-item';
      b.style.paddingLeft = 10 + depth * 16 + 'px';
      b.textContent = item.title || '';
      b.title = item.title || '';
      b.onclick = async () => {
        try {
          const page = await doc.destinationPage(item.dest);
          if (page) goToPage(page);
        } catch (_e) { /* stale destination */ }
      };
      outlineEl.appendChild(b);
      if (item.items && item.items.length) addItems(item.items, depth + 1);
    }
  };
  addItems(outline, 0);
}

/* Find in the translated text (Ctrl+F), highlighting the
   blocks that contain the query, like the built-in viewer
   highlights matches. Original-only text (figures) is not
   searched. */
function runFind() {
  const q = $('find-input').value.trim().toLowerCase();
  findHits = [];
  findIndex = -1;
  document
    .querySelectorAll('.pdf-block.find-hit, .pdf-block.find-current')
    .forEach((el) => el.classList.remove('find-hit', 'find-current'));
  if (q) {
    for (let n = 1; n <= totalPages; n++) {
      const entry = blocksByPage.get(n);
      const pageEl = pageEls[n - 1];
      if (!entry || !pageEl) continue;
      const divs = pageEl.querySelectorAll('.pdf-block');
      (entry.blocks || []).forEach((block, i) => {
        if (String(block.text || '').toLowerCase().includes(q) && divs[i]) {
          divs[i].classList.add('find-hit');
          findHits.push({ page: n, el: divs[i] });
        }
      });
    }
  }
  updateFindCount();
  if (findHits.length) stepFind(1);
}
function updateFindCount() {
  $('find-count').textContent = findHits.length
    ? findIndex + 1 + ' / ' + findHits.length
    : $('find-input').value.trim()
      ? labels.findNoResults || '0 / 0'
      : '';
}
function stepFind(dir) {
  if (!findHits.length) return;
  if (findIndex >= 0 && findHits[findIndex])
    findHits[findIndex].el.classList.remove('find-current');
  findIndex =
    (findIndex + dir + findHits.length) % findHits.length;
  const hit = findHits[findIndex];
  hit.el.classList.add('find-current');
  const pageEl = pageEls[hit.page - 1];
  if (pageEl) {
    scrollEl.scrollTop = Math.max(
      0,
      pageEl.offsetTop + hit.el.getBoundingClientRect().top -
        scrollEl.getBoundingClientRect().top + scrollEl.scrollTop -
        scrollEl.clientHeight / 3
    );
  }
  updateFindCount();
}
function openFind() {
  $('findbar').classList.add('open');
  $('find-input').placeholder = labels.find || '';
  $('find-input').focus();
  $('find-input').select();
}
function closeFind() {
  $('findbar').classList.remove('open');
  $('find-input').value = '';
  runFind();
  scrollEl.focus();
}
$('find-input').addEventListener('input', runFind);
$('find-input').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') stepFind(e.shiftKey ? -1 : 1);
  else if (e.key === 'Escape') closeFind();
});
$('btn-find-next').onclick = () => stepFind(1);
$('btn-find-prev').onclick = () => stepFind(-1);
$('btn-find-close').onclick = closeFind;

pageInput.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') {
    goToPage(Number(pageInput.value));
    pageInput.blur();
  }
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && (e.key === '+' || e.key === '=')) {
    e.preventDefault();
    zoomStep(1);
  } else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
    e.preventDefault();
    zoomStep(-1);
  } else if ((e.ctrlKey || e.metaKey) && e.key === '0') {
    e.preventDefault();
    fitWidth();
  } else if ((e.ctrlKey || e.metaKey) && (e.key === 'p' || e.key === 'P')) {
    e.preventDefault();
    $('btn-print').click();
  } else if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
    e.preventDefault();
    $('btn-download').click();
  } else if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault();
    openFind();
  } else if (e.key === 'Escape') {
    closeMenu();
    $('props-backdrop').classList.remove('open');
    if ($('findbar').classList.contains('open')) closeFind();
  } else if (
    !e.ctrlKey && !e.metaKey && !e.altKey &&
    document.activeElement !== pageInput &&
    document.activeElement !== $('find-input')
  ) {
    /* Paging keys like the built-in viewer. Space/arrows
       keep native scrolling when text is selected. */
    if (e.key === 'PageDown') {
      e.preventDefault();
      goToPage(currentPage + 1);
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      goToPage(currentPage - 1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      goToPage(1);
    } else if (e.key === 'End') {
      e.preventDefault();
      goToPage(totalPages);
    }
  }
});
window.addEventListener('resize', () => {
  if (!manualZoom && doc)
    setScale(fitMode === 'width' ? fitWidthScale() : fitScale());
});

async function openDocument(msg) {
  const seq = ++docSeq;
  jobId = msg.jobId;
  labels = msg.labels || {};
  blocksByPage = new Map();
  extReplacements = new Map();
  extAnnotations = [];
  extFindRects = [];
  summaryRect = null;
  totalPages = 0;
  currentPage = 1;
  rotation = 0;
  printing = false;
  manualZoom = true;
  fitMode = null;
  sidebarOpen = true;
  sidebarEl.classList.remove('hidden');
  railEl.classList.remove('hidden');
  setSidebarTab('thumbs');
  closeMenu();
  $('findbar').classList.remove('open');
  $('props-backdrop').classList.remove('open');
  fileName = msg.fileName || 'PDF';
  $('file-name').textContent = msg.fileName || 'PDF';
  $('btn-zoom-in').title = labels.zoomIn || '';
  $('btn-zoom-out').title = labels.zoomOut || '';
  $('btn-sidebar').title = labels.thumbnails || '';
  $('btn-fit').title = labels.fitWidth || '';
  $('btn-rotate').title = labels.rotate || '';
  $('btn-download').title = labels.download || '';
  $('btn-print').title = labels.print || '';
  $('btn-more').title = labels.more || '';
  $('btn-annotate').title = labels.annotate || '';
  $('btn-undo').title = labels.undo || '';
  $('btn-redo').title = labels.redo || '';
  $('rail-thumbs').title = labels.thumbnails || '';
  $('rail-outline').title = labels.outline || '';
  $('btn-find-prev').title = labels.previousPage || '';
  $('btn-find-next').title = labels.nextPage || '';
  pageInput.title = labels.pageTitle || '';
  setStatus(msg.translated ? labels.translating || '' : '');
  scrollEl.innerHTML = '';
  thumbsEl.innerHTML = '';
  outlineEl.innerHTML = '';
  pageEls = [];
  thumbEls = [];
  if (doc) {
    const old = doc;
    doc = null;
    old.destroy().catch(() => {});
  }
  try {
    const bytes =
      msg.bytes instanceof Uint8Array
        ? msg.bytes
        : new Uint8Array(msg.bytes || []);
    doc = await openPdfDocument(bytes);
    if (seq !== docSeq) return;
    totalPages = doc.numPages;
    $('page-total').textContent = '/ ' + totalPages;
    pageInput.value = '1';
    const firstSize = await doc.pageSize(1);
    if (seq !== docSeq) return;
    scale = pdfZoomToScale(100);
    buildPages(firstSize);
    buildOutline(seq);
    setScale(scale);
    scrollEl.scrollTop = 0;
    markCurrentThumb();
    reportState();
  } catch (_e) {
    if (seq === docSeq) setStatus(labels.failed || '');
  }
}

function closeDocument() {
  docSeq++;
  jobId = null;
  blocksByPage = new Map();
  extReplacements = new Map();
  extAnnotations = [];
  extFindRects = [];
  summaryRect = null;
  totalPages = 0;
  pageEls = [];
  thumbEls = [];
  printing = false;
  scrollEl.innerHTML = '';
  thumbsEl.innerHTML = '';
  outlineEl.innerHTML = '';
  closeMenu();
  setStatus('');
  if (doc) {
    const old = doc;
    doc = null;
    old.destroy().catch(() => {});
  }
}

window.pdfOverlay.onRender((msg) => {
  if (!msg) return;
  if (msg.type === 'open') {
    openDocument(msg);
  } else if (msg.type === 'close') {
    closeDocument();
  } else if (msg.jobId !== jobId) {
    return;
  } else if (msg.type === 'page') {
    blocksByPage.set(msg.page, {
      pageWidth: msg.pageWidth,
      pageHeight: msg.pageHeight,
      blocks: msg.blocks || []
    });
    if (msg.totalPages) {
      totalPages = Math.max(totalPages, msg.totalPages);
      $('page-total').textContent = '/ ' + totalPages;
    }
    setStatus(
      template(labels.progress, { done: msg.page, total: msg.totalPages })
    );
    applyBlocks(msg.page);
    if ($('findbar').classList.contains('open') && $('find-input').value.trim()) runFind();
  } else if (msg.type === 'translating') {
    setStatus(labels.translating || '');
  } else if (msg.type === 'clear') {
    /* Back to the original in the same view: drop the
       translated blocks, keep zoom/page/sidebar as they are. */
    blocksByPage = new Map();
    for (let n = 1; n <= totalPages; n++) applyBlocks(n);
    setStatus('');
  } else if (msg.type === 'done') {
    /* Done: clear the status so the toolbar matches the
       built-in viewer again (progress only while working). */
    setStatus(msg.truncated ? labels.truncated || '' : '');
  } else if (msg.type === 'ext-write') {
    extReplacements = new Map();
    for (const b of msg.replacements || []) {
      if (!extReplacements.has(b.page)) extReplacements.set(b.page, []);
      extReplacements.get(b.page).push(b);
    }
    extAnnotations = msg.annotations || [];
    for (let n = 1; n <= totalPages; n++) applyBlocks(n);
  } else if (msg.type === 'ext-command') {
    if (msg.action === 'goToPage') goToPage(msg.page);
    else if (msg.action === 'setZoom') {
      if (msg.zoom === 'fit-width') fitWidth();
      else if (msg.zoom === 'fit-page') fitPage();
      else
        setScale(pdfZoomToScale(Number(msg.zoom) || 100), {
          manual: true
        });
      reportState();
    } else if (msg.action === 'find') {
      extFindRects = msg.rects || [];
      for (let n = 1; n <= totalPages; n++) applyExtLayer(n);
      if (extFindRects.length) goToPage(extFindRects[0].page);
    }
  } else if (msg.type === 'summary-highlight') {
    summaryRect = {
      page: Math.max(1, Number(msg.page) || 1),
      x: Number(msg.x) || 0,
      y: Number(msg.y) || 0,
      width: Number(msg.width) || 0,
      height: Number(msg.height) || 0
    };
    for (let n = 1; n <= totalPages; n++) applyExtLayer(n);
    goToPage(summaryRect.page);
    const el = pageEls[summaryRect.page - 1];
    if (el && summaryRect.height) {
      scrollEl.scrollTop = Math.max(
        0,
        el.offsetTop + summaryRect.y * scale - 90
      );
      currentPage = summaryRect.page;
      pageInput.value = String(currentPage);
      markCurrentThumb();
      reportState();
    }
  } else if (msg.type === 'summary-clear') {
    summaryRect = null;
    for (let n = 1; n <= totalPages; n++) applyExtLayer(n);
  } else if (msg.type === 'print-done') {
    printing = false;
  }
});

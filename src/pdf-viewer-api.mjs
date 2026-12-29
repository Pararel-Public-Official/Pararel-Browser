/* Pararel PDF-viewer API: the abstraction layer between
   Pararel (the Pararel-PDF-viewer UI and the translation
   text extraction) and the PDF engine underneath (today
   PDF.js; the Chromium built-in PDF plugin is separate and
   untouched — it stays enabled, and settings can hand PDFs
   back to it).

   Principle, same as the ParadoX API: callers only use the
   shape below. When a PDF.js or Chromium update changes
   the engine's API, only this file (and the small binding
   that loads the engine) changes; the viewer UI and the
   extraction logic keep working unchanged.

   Shape:
     const api = createPararelPdfViewerApi({ loadEngine, workerSrc, cMapUrl });
     const doc = await api.open(bytes);
     doc.numPages                       -> number
     await doc.pageSize(n, rotation?)   -> { width, height } (pt, rotated)
     doc.renderPage(n, canvas, { scale, rotation? })
                                        -> { promise, cancel() }
     await doc.pageText(n)              -> { items, view, rotate,
                                             viewport: { width, height, transform } }
     await doc.outline()                -> [{ title, dest, items }] | null
     await doc.destinationPage(dest)    -> page number | null
     await doc.metadata()               -> info object ({} if none)
     await doc.destroy()
*/
/* Zoom, in the built-in viewer's terms: 100% is 96 CSS px
   per inch, while PDF points are 72 per inch, so the render
   scale at 100% is 96/72 — a letter page is 816 CSS px wide,
   not 612. Keeping the conversion here means the viewer UI
   only ever talks in the same percent Chromium shows. */
export const PDF_CSS_PX_PER_PT = 96 / 72;
export function pdfZoomToScale(percent) {
  return (Number(percent) / 100) * PDF_CSS_PX_PER_PT;
}
export function pdfScaleToZoom(scale) {
  return Math.round((Number(scale) / PDF_CSS_PX_PER_PT) * 100);
}
export const PDF_ZOOM_LEVELS = [
  25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500
];
export function pdfNextZoom(percent, dir) {
  const cur = Number(percent) || 100;
  if (dir > 0) {
    for (const level of PDF_ZOOM_LEVELS) if (level > cur + 0.5) return level;
    return PDF_ZOOM_LEVELS[PDF_ZOOM_LEVELS.length - 1];
  }
  for (let i = PDF_ZOOM_LEVELS.length - 1; i >= 0; i--)
    if (PDF_ZOOM_LEVELS[i] < cur - 0.5) return PDF_ZOOM_LEVELS[i];
  return PDF_ZOOM_LEVELS[0];
}

export function createPararelPdfViewerApi(opts) {
  const options = opts || {};
  let enginePromise = null;
  function loadEngine() {
    if (!enginePromise) {
      enginePromise = (async () => {
        const engine = await options.loadEngine();
        if (options.workerSrc && engine.GlobalWorkerOptions)
          engine.GlobalWorkerOptions.workerSrc = options.workerSrc;
        return engine;
      })();
      enginePromise.catch(() => {
        enginePromise = null;
      });
    }
    return enginePromise;
  }

  async function open(bytes) {
    const engine = await loadEngine();
    const task = engine.getDocument({
      data: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []),
      cMapUrl: options.cMapUrl,
      cMapPacked: true,
      verbosity: 0
    });
    const raw = await task.promise;

    async function rawPage(n) {
      return raw.getPage(n);
    }

    return {
      numPages: raw.numPages,

      async pageSize(n, rotation) {
        const page = await rawPage(n);
        try {
          const viewport = page.getViewport({
            scale: 1,
            rotation: (page.rotate + (rotation || 0)) % 360
          });
          return { width: viewport.width, height: viewport.height };
        } finally {
          page.cleanup();
        }
      },

      renderPage(n, canvas, renderOpts) {
        const o = renderOpts || {};
        let renderTask = null;
        let cancelled = false;
        const promise = (async () => {
          const page = await rawPage(n);
          try {
            const viewport = page.getViewport({
              scale: o.scale || 1,
              rotation: (page.rotate + (o.rotation || 0)) % 360
            });
            canvas.width = Math.floor(viewport.width);
            canvas.height = Math.floor(viewport.height);
            renderTask = page.render({
              canvasContext: canvas.getContext('2d'),
              viewport
            });
            if (cancelled) renderTask.cancel();
            await renderTask.promise;
            return { width: viewport.width, height: viewport.height };
          } finally {
            page.cleanup();
          }
        })();
        return {
          promise,
          cancel() {
            cancelled = true;
            if (renderTask) {
              try {
                renderTask.cancel();
              } catch (_e) { /* already done */ }
            }
          }
        };
      },

      async pageText(n) {
        const page = await rawPage(n);
        try {
          const content = await page.getTextContent();
          const viewport = page.getViewport({ scale: 1 });
          return {
            items: content.items,
            view: page.view,
            rotate: page.rotate || 0,
            viewport: {
              width: viewport.width,
              height: viewport.height,
              transform: viewport.transform
            }
          };
        } finally {
          page.cleanup();
        }
      },

      async outline() {
        try {
          return (await raw.getOutline()) || null;
        } catch (_e) {
          return null;
        }
      },

      async destinationPage(dest) {
        try {
          let resolved = dest;
          if (typeof resolved === 'string')
            resolved = await raw.getDestination(resolved);
          if (!resolved || !resolved[0]) return null;
          return (await raw.getPageIndex(resolved[0])) + 1;
        } catch (_e) {
          return null;
        }
      },

      async metadata() {
        try {
          const meta = await raw.getMetadata();
          return (meta && meta.info) || {};
        } catch (_e) {
          return {};
        }
      },

      async destroy() {
        await raw.destroy();
      }
    };
  }

  return { open };
}

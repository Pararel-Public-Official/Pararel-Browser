'use strict';
/* Pararel PDF-viewer API: the shape callers depend on, with
   a fake engine standing in for PDF.js. If an engine update
   changes its own API, this shape must not change. */
const test = require('node:test');
const assert = require('node:assert');

function fakeEngine() {
  const page = {
    rotate: 0,
    view: [0, 0, 612, 792],
    getViewport: ({ scale, rotation }) => ({
      width: (rotation % 180 === 90 ? 792 : 612) * scale,
      height: (rotation % 180 === 90 ? 612 : 792) * scale,
      transform: [scale, 0, 0, -scale, 0, 792 * scale]
    }),
    getTextContent: async () => ({ items: [{ str: 'hello' }] }),
    render: () => ({ promise: Promise.resolve(), cancel() {} }),
    cleanup() {}
  };
  return {
    GlobalWorkerOptions: {},
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async () => page,
        getOutline: async () => [{ title: 'Ch1', dest: 'ch1', items: [] }],
        getDestination: async () => [{ num: 5 }],
        getPageIndex: async () => 1,
        getMetadata: async () => ({ info: { Title: 'T' } }),
        destroy: async () => {}
      })
    })
  };
}

test('pdf-viewer-api: normalized document shape', async () => {
  const { createPararelPdfViewerApi } = await import(
    '../src/pdf-viewer-api.mjs'
  );
  const api = createPararelPdfViewerApi({
    loadEngine: async () => fakeEngine(),
    workerSrc: 'worker.js',
    cMapUrl: 'cmaps/'
  });
  const doc = await api.open(new Uint8Array([37, 80, 68, 70]));
  assert.strictEqual(doc.numPages, 2);
  assert.deepStrictEqual(await doc.pageSize(1), { width: 612, height: 792 });
  assert.deepStrictEqual(await doc.pageSize(1, 90), {
    width: 792,
    height: 612
  });
  const text = await doc.pageText(1);
  assert.strictEqual(text.items[0].str, 'hello');
  assert.strictEqual(text.viewport.width, 612);
  const canvas = { width: 0, height: 0, getContext: () => ({}) };
  const rendered = await doc.renderPage(1, canvas, { scale: 2 }).promise;
  assert.deepStrictEqual(rendered, { width: 1224, height: 1584 });
  assert.strictEqual(canvas.width, 1224);
  assert.strictEqual((await doc.outline())[0].title, 'Ch1');
  assert.strictEqual(await doc.destinationPage('ch1'), 2);
  assert.strictEqual((await doc.metadata()).Title, 'T');
  await doc.destroy();
});

test('pdf-viewer-api: zoom percent matches the built-in viewer', async () => {
  const { pdfZoomToScale, pdfScaleToZoom, pdfNextZoom } = await import(
    '../src/pdf-viewer-api.mjs'
  );
  // 100% in Chromium is 96 CSS px/inch: a letter page (612pt)
  // is 816 CSS px wide, not 612.
  assert.strictEqual(Math.round(612 * pdfZoomToScale(100)), 816);
  assert.strictEqual(pdfScaleToZoom(pdfZoomToScale(100)), 100);
  assert.strictEqual(pdfScaleToZoom(pdfZoomToScale(109)), 109);
  assert.strictEqual(pdfNextZoom(100, 1), 110);
  assert.strictEqual(pdfNextZoom(100, -1), 90);
  assert.strictEqual(pdfNextZoom(109, 1), 110);
  assert.strictEqual(pdfNextZoom(500, 1), 500);
  assert.strictEqual(pdfNextZoom(25, -1), 25);
});

/* Renderer binding for the Pararel PDF-viewer API: loads
   the bundled PDF engine and hands the viewer UI only the
   API shape (see ../pdf-viewer-api.mjs). Engine updates are
   absorbed in the API layer, not in the viewer. */
import {
  createPararelPdfViewerApi,
  pdfZoomToScale,
  pdfScaleToZoom,
  pdfNextZoom
} from '../pdf-viewer-api.mjs';

export { pdfZoomToScale, pdfScaleToZoom, pdfNextZoom };

const api = createPararelPdfViewerApi({
  loadEngine: () => import('../pdf/pdf.min.mjs'),
  workerSrc: '../pdf/pdf.worker.min.mjs',
  cMapUrl: '../pdf/cmaps/'
});

export function openPdfDocument(bytes) {
  return api.open(bytes);
}

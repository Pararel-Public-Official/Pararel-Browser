# PDF text extraction (PDF.js)

PDF translation extracts the document's text with
[PDF.js](https://mozilla.github.io/pdf.js/) (`pdfjs-dist` 4.10.38,
legacy build: `pdf.min.mjs`, `pdf.worker.min.mjs`, and the `cmaps/`
character maps), used under the **Apache License 2.0**. The full
license text is in `LICENSE-APACHE-2.0.txt`. Source code is
available from https://github.com/mozilla/pdf.js.

The files are vendored unmodified. Extraction runs in the main
process on this device; the PDF's text is never sent to a server.
Only the PDF file itself is fetched, from the same address and
session the built-in viewer already loaded it from.

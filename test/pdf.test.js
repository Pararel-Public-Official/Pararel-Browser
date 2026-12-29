'use strict';
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const {
  isPdfUrl,
  isPdfBytes,
  joinFragments,
  groupTextItems,
  extractPdfPages,
  inspectPdf,
  contentDispositionFilename
} = require('../src/pdf-extract');

/* A minimal two-page PDF with a text layer, built the same way
   the screenshot fixture builds one. */
function makePdf(pages) {
  const esc = (s) =>
    s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const objs = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] =
    '<< /Type /Pages /Kids [' +
    pageIds.map((id) => id + ' 0 R').join(' ') +
    '] /Count ' +
    pages.length +
    ' >>';
  objs[3] =
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica ' +
    '/Encoding /WinAnsiEncoding >>';
  pages.forEach((lines, i) => {
    const pid = 4 + i * 2;
    const cid = pid + 1;
    objs[pid] =
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Contents ' +
      cid +
      ' 0 R /Resources << /Font << /F1 3 0 R >> >> >>';
    let content = '';
    lines.forEach((ln) => {
      const size = ln.size || 13;
      content +=
        'BT /F1 ' + size + ' Tf 56 ' + ln.y + ' Td (' +
        esc(ln.text) + ') Tj ET\n';
    });
    const comp = zlib.deflateSync(Buffer.from(content, 'latin1'));
    objs[cid] = {
      dict: '<< /Length ' + comp.length + ' /Filter /FlateDecode >>',
      stream: comp
    };
  });
  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  let pos = chunks[0].length;
  const offsets = [0];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = pos;
    const head = Buffer.from(i + ' 0 obj\n', 'latin1');
    const body =
      typeof objs[i] === 'string'
        ? Buffer.from(objs[i] + '\n', 'latin1')
        : Buffer.concat([
            Buffer.from(objs[i].dict + '\nstream\n', 'latin1'),
            objs[i].stream,
            Buffer.from('\nendstream\n', 'latin1')
          ]);
    const tail = Buffer.from('endobj\n', 'latin1');
    chunks.push(head, body, tail);
    pos += head.length + body.length + tail.length;
  }
  let xref =
    'xref\n0 ' + objs.length + '\n0000000000 65535 f \n';
  for (let i = 1; i < objs.length; i++)
    xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  xref +=
    'trailer\n<< /Size ' +
    objs.length +
    ' /Root 1 0 R >>\nstartxref\n' +
    pos +
    '\n%%EOF\n';
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}

test('isPdfUrl judges by address', () => {
  assert.equal(isPdfUrl('https://example.com/paper.pdf'), true);
  assert.equal(isPdfUrl('https://example.com/paper.PDF?page=2'), true);
  assert.equal(isPdfUrl('file:///home/user/paper.pdf#page=3'), true);
  assert.equal(isPdfUrl('data:application/pdf;base64,JVBERi0='), true);
  assert.equal(isPdfUrl('https://example.com/paper'), false);
  assert.equal(isPdfUrl('https://example.com/pdf.html'), false);
  assert.equal(isPdfUrl('paradox://home'), false);
  assert.equal(isPdfUrl(''), false);
});

test('contentDispositionFilename reads the server file name', () => {
  assert.equal(
    contentDispositionFilename('inline; filename="1706.03762v7.pdf"'),
    '1706.03762v7.pdf'
  );
  assert.equal(
    contentDispositionFilename("attachment; filename*=UTF-8''%E8%AB%96%E6%96%87.pdf"),
    '論文.pdf'
  );
  assert.equal(
    contentDispositionFilename('inline; filename=paper.pdf; size=10'),
    'paper.pdf'
  );
  assert.equal(contentDispositionFilename('inline'), '');
  assert.equal(contentDispositionFilename(''), '');
  assert.equal(contentDispositionFilename(null), '');
  assert.equal(
    contentDispositionFilename('inline; filename="../../etc/passwd"'),
    'passwd'
  );
});

test('isPdfBytes checks the magic', () => {
  assert.equal(isPdfBytes(Buffer.from('%PDF-1.7 rest')), true);
  assert.equal(isPdfBytes(Buffer.from('<html>nope</html>')), false);
  assert.equal(isPdfBytes(null), false);
});

test('joinFragments spaces Latin, not CJK, and dehyphenates', () => {
  assert.equal(joinFragments('hello', 'world'), 'hello world');
  assert.equal(joinFragments('transla-', 'tion'), 'translation');
  assert.equal(joinFragments('日本語の', '文章'), '日本語の文章');
  assert.equal(joinFragments('word', ','), 'word,');
});

test('groupTextItems makes paragraphs and headings', () => {
  const item = (str, x, y, h) => ({
    str,
    transform: [h, 0, 0, h, x, y],
    width: str.length * h * 0.5,
    height: h,
    hasEOL: true
  });
  const paras = groupTextItems(
    [
      item('A heading', 56, 720, 24),
      item('First line of a paragraph that', 56, 680, 12),
      item('wraps onto a second line.', 56, 664, 12),
      item('A separate paragraph below.', 56, 620, 12)
    ],
    612,
    792
  );
  assert.deepEqual(
    paras.map((p) => ({ text: p.text, heading: p.heading })),
    [
      { text: 'A heading', heading: true },
      {
        text: 'First line of a paragraph that wraps onto a second line.',
        heading: false
      },
      { text: 'A separate paragraph below.', heading: false }
    ]
  );
  /* Boxes are top-left-origin points, so the translation can
     go back where the original stood. */
  assert.equal(paras[0].x, 56);
  assert.ok(Math.abs(paras[0].y - (792 - 720 - 0.85 * 24)) < 0.2);
  assert.equal(paras[0].fontSize, 24);
  assert.equal(paras[1].x, 56);
  assert.ok(paras[1].width > 150);
  assert.ok(paras[1].height > 24);
  assert.equal(paras[1].align, 'left');
  /* A page-centred heading stays centred, and a jump to the
     next column starts a new paragraph. */
  const cols = groupTextItems(
    [
      item('Centred title here', 216, 720, 24),
      item('Left column line one', 56, 680, 12),
      item('left column line two', 56, 664, 12),
      item('Right column starts', 330, 656, 12)
    ],
    612,
    792
  );
  assert.equal(cols[0].align, 'center');
  assert.equal(cols.length, 3);
  assert.equal(cols[2].x, 330);
  /* Rotated side-stamp text is left as the original glyphs. */
  const rotated = groupTextItems(
    [
      item('Body text', 56, 680, 12),
      {
        str: 'arXiv:1706.03762v7',
        transform: [0, 20, -20, 0, 32, 538],
        width: 340,
        height: 20,
        hasEOL: true
      }
    ],
    612,
    792
  );
  assert.deepEqual(rotated.map((p) => p.text), ['Body text']);
  assert.deepEqual(groupTextItems([]), []);
});

test('extractPdfPages reads a text-layer PDF page by page', async () => {
  const pdf = makePdf([
    [
      { text: 'The branching history browser', size: 24, y: 720 },
      { text: 'Pararel keeps every branch of your', y: 680 },
      { text: 'browsing as a tree.', y: 662 }
    ],
    [
      { text: 'Second page', size: 24, y: 720 },
      { text: 'Translation runs on this device.', y: 680 }
    ]
  ]);
  const seen = [];
  const res = await extractPdfPages(pdf, {
    onPage: (page, total, paragraphs, pageSize) => {
      seen.push({
        page,
        total,
        pageSize,
        firstBox: paragraphs[0],
        texts: paragraphs.map((p) => p.text)
      });
    }
  });
  assert.deepEqual(seen[0].pageSize, { width: 612, height: 792 });
  assert.equal(seen[0].firstBox.x, 56);
  assert.ok(seen[0].firstBox.y > 0 && seen[0].firstBox.y < 100);
  assert.ok(seen[0].firstBox.width > 100);
  for (const entry of seen) {
    delete entry.pageSize;
    delete entry.firstBox;
  }
  assert.equal(res.totalPages, 2);
  assert.equal(res.pages, 2);
  assert.equal(res.truncated, false);
  assert.deepEqual(seen, [
    {
      page: 1,
      total: 2,
      texts: [
        'The branching history browser',
        'Pararel keeps every branch of your browsing as a tree.'
      ]
    },
    {
      page: 2,
      total: 2,
      texts: ['Second page', 'Translation runs on this device.']
    }
  ]);
});

test('extractPdfPages honours cancellation and page caps', async () => {
  const pdf = makePdf([
    [{ text: 'One', y: 720 }],
    [{ text: 'Two', y: 720 }],
    [{ text: 'Three', y: 720 }]
  ]);
  let calls = 0;
  const res = await extractPdfPages(pdf, {
    maxPages: 2,
    isCancelled: () => calls >= 1,
    onPage: () => {
      calls++;
    }
  });
  assert.equal(calls, 1);
  assert.equal(res.totalPages, 3);
  assert.equal(res.truncated, true);
});

test('inspectPdf reports page count, metadata and outline', async () => {
  const pdf = makePdf([[{ text: 'One', y: 720 }], [{ text: 'Two', y: 720 }]]);
  const info = await inspectPdf(pdf);
  assert.equal(info.numPages, 2);
  assert.deepEqual(info.outline, []);
  assert.equal(typeof info.metadata, 'object');
});

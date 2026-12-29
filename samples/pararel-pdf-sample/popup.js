'use strict';
/* Pararel-PDF-viewer API sample. The three permissions are
   independent: paradoxPdfRead (info/metadata/outline/text),
   paradoxPdfControl (goToPage/setZoom/find), paradoxPdfWrite
   (replaceParagraph/addAnnotation/...). Open a PDF first. */
(async () => {
  const status = document.getElementById('status');
  const pdf = window.paradox.pdf;
  try {
    const info = await pdf.info();
    const meta = await pdf.metadata();
    const outline = await pdf.outline();
    status.textContent =
      info.fileName + ' / ' + info.numPages + 'ページ' +
      ' / 現在 ' + (info.currentPage || '-') + 'ページ ' +
      (info.zoom || '-') + '%\n' +
      'タイトル: ' + (meta.Title || '(なし)') + '\n' +
      '目次: ' + outline.length + '件';
    let page = info.currentPage || 1;
    document.getElementById('next').onclick = async () => {
      page = Math.min(info.numPages, page + 1);
      await pdf.goToPage(null, page);
    };
    document.getElementById('zoom').onclick = () => pdf.setZoom(null, 150);
    document.getElementById('find').onclick = async () => {
      const r = await pdf.find(null, 'the');
      status.textContent = '検索: ' + r.count + '件';
    };
    document.getElementById('replace').onclick = async () => {
      const first = await pdf.text(null, { page: 1 });
      const p = first.paragraphs[0];
      if (p) await pdf.replaceParagraph(null, p.id, '拡張機能が差し替えた段落です。');
    };
    document.getElementById('highlight').onclick = async () => {
      const first = await pdf.text(null, { page: 1 });
      const p = first.paragraphs[0];
      if (p) await pdf.addAnnotation(null, {
        page: 1, x: p.x, y: p.y, width: p.width, height: p.height,
        text: 'ここ大事', color: '#f9ab00'
      });
    };
    document.getElementById('clear').onclick = () =>
      pdf.clearAnnotations(null, { replacements: true });
  } catch (err) {
    status.textContent = 'エラー: ' + err.message + '（PDFを開いてから試してください）';
  }
})();

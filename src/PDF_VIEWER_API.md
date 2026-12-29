# Pararel PDF-viewer API

自前PDFビューア **Pararel-PDF-viewer**（原文表示と翻訳表示の両方）と、翻訳用の
テキスト抽出は、PDFエンジン（現在はPDF.js）を直接呼ばず、この
抽象化層 **Pararel PDF-viewer API** 経由で動きます。

**原則**: PDF.jsやChromiumの更新でエンジン側のAPIが変わっても、
直すのはこの層（`src/pdf-viewer-api.mjs` と、エンジンの読み込み
だけを行う小さなバインディング）の中だけです。ビューアUI
（`src/renderer/pdf-overlay.js`）と抽出ロジック
（`src/pdf-extract.js`）はそのまま動きます。ParadoX APIと同じ
考え方です。

Chromium内蔵PDFプラグインは別物で、触っていません。PDFは原文も
翻訳もPararel-PDF-viewerで開き、翻訳ボタンで同じビューアのまま
切り替えます。設定→翻訳→PDFビューアで内蔵ビューアに戻すことも
でき、プラグイン有効化まわりの設定は変更していません
（プラグインは普通に動くままです）。

## 形

```js
const api = createPararelPdfViewerApi({ loadEngine, workerSrc, cMapUrl });
const doc = await api.open(bytes);   // Uint8Array
doc.numPages                         // ページ数
await doc.pageSize(n, rotation?)     // { width, height }（pt、回転込み）
doc.renderPage(n, canvas, { scale, rotation? })
                                     // { promise, cancel() }
await doc.pageText(n)                // { items, view, rotate,
                                     //   viewport: { width, height, transform } }
await doc.outline()                  // [{ title, dest, items }] | null
await doc.destinationPage(dest)      // ページ番号 | null
await doc.metadata()                 // infoオブジェクト（無ければ {}）
await doc.destroy()

pdfZoomToScale(percent)  // Chromiumの%表示→描画スケール（100% = 96/72）
pdfScaleToZoom(scale)    // 描画スケール→%表示
pdfNextZoom(percent, dir) // ズーム段階（100→110→125…）
```

- レンダラー側のバインディング: `src/renderer/pararel-pdf-viewer-api.mjs`
  （同梱エンジンを読み込み、`openPdfDocument(bytes)` を公開）
- メイン側（抽出）のバインディング: `src/pdf-extract.js` 内
  （asar展開先など、エンジンの置き場所だけを渡す）

## 更新の進め方

- エンジン更新で形が変わらない範囲は、この層の中だけで吸収する。
- 形そのものを変える必要が出たら、呼び出し側と合わせて変え、
  この文書と `test/pdf-viewer-api.test.js` の形のテストも更新する。

## 拡張機能向けAPI（window.paradox.pdf）

拡張機能ページ（ポップアップ／オプションページ）からは
`window.paradox.pdf` でPararel-PDF-viewerをいじれます。
権限は `manifest.json` の `permissions` に書く3つで、
既存の `paradoxRead` / `paradoxWrite`（ツリー・タブ・
セクション用）とは別物です。3つは互いに含み合いません
（操作だけの拡張はテキストを読めず、書き換えだけの拡張も
読めません）。`optional_permissions` は許可扱いになりません。
追加前の確認画面に日本語ラベルで表示されます。

| 権限 | できること |
| --- | --- |
| `paradoxPdfRead` | ページ数、目次、メタデータ、テキスト取得 |
| `paradoxPdfControl` | ページ移動、ズーム、検索 |
| `paradoxPdfWrite` | 段落の文字差し替え、注釈・ハイライト追加など中身の変更 |

対象は、拡張機能ページを開いたモードの範囲だけです
（一時モードでは開いた元のタブだけ）。`tabId` を省略すると
開いた元のタブが対象になります。すべてPromiseです。

### 読み取り（paradoxPdfRead）

| メソッド | 戻り値 |
| --- | --- |
| `pdf.info(tabId?)` | `{tabId, fileName, url, numPages, viewerOpen, translated, currentPage, zoom}` |
| `pdf.metadata(tabId?)` | メタデータ（Title / Author 等、無ければ `{}`） |
| `pdf.outline(tabId?)` | `[{title, page, items}]`（目次が無ければ `[]`） |
| `pdf.text(tabId?, {page})` | そのページの `{page, pageWidth, pageHeight, paragraphs:[{id, text, heading, x, y, width, height, fontSize, align}]}` |
| `pdf.text(tabId?)` | 全ページ分 `{totalPages, truncated, pages:[...]}`（上限200ページ／約30万文字） |

段落の `id` は `p<ページ>-<番号>` 形式で、書き換えの
`replaceParagraph` にそのまま渡せます。座標はPDFポイント
（ページ左上原点）です。

### 操作（paradoxPdfControl）

Pararel-PDF-viewerが開いているタブだけが対象です
（内蔵ビューア設定で開いていない場合はエラー）。

| メソッド | 戻り値 |
| --- | --- |
| `pdf.goToPage(tabId?, page)` | `{page}` |
| `pdf.setZoom(tabId?, percent \| 'fit-width' \| 'fit-page')` | `{zoom}`（percentは10〜500） |
| `pdf.find(tabId?, query)` | `{query, count, matches:[{page, paragraphId}]}`。一致箇所はビューア上で強調され最初の一致へ移動します。一致した本文は返しません（読むには `paradoxPdfRead` が必要） |

### 書き換え（paradoxPdfWrite）

書き換えはビューア上の上書きです（翻訳のその場置き換えと
同じ仕組み）。**元のPDFファイルは変わらず**、再読み込みで
消えます。原文⇄訳文を切り替えても残ります。

| メソッド | 戻り値 |
| --- | --- |
| `pdf.replaceParagraph(tabId?, paragraphId, text)` | `{paragraphId, page, replaced}`。`text` が空文字なら差し替えを解除 |
| `pdf.addAnnotation(tabId?, {page, x, y, width, height, text?, color?})` | 追加した注釈 `{id, page, ...}`。矩形はPDFポイント、色は `#rrggbb` |
| `pdf.removeAnnotation(tabId?, id)` | `{removed}` |
| `pdf.clearAnnotations(tabId?, {replacements})` | `{ok}`。`replacements:true` で段落差し替えも消す |

サンプル拡張機能が `samples/pararel-pdf-sample/` にあります
（情報表示＋ページ移動・ズーム・検索・段落差し替え・
ハイライト注釈）。

# Pararel PDF Sample

Pararel-PDF-viewer API（`window.paradox.pdf`）を使う拡張機能の
サンプル。PDFを開いた状態でポップアップを開くと、ページ数・
メタデータ・目次を表示し、ページ移動・ズーム・検索（操作）、
段落差し替え・ハイライト注釈（書き換え）ができます。

権限は3つに分かれていて、互いに含み合いません。

| 権限 | できること |
| --- | --- |
| `paradoxPdfRead` | ページ数・目次・メタデータ・テキスト取得 |
| `paradoxPdfControl` | ページ移動・ズーム・検索 |
| `paradoxPdfWrite` | 段落の文字差し替え、注釈・ハイライト追加 |

既存の `paradoxRead` / `paradoxWrite`（ツリー・タブ・
セクション）とは別物で、そちらを持っていてもPDFは読めません。

## 入れ方

1. Pararelの「…」→「拡張機能」→「追加」でこのフォルダを選ぶ
2. 確認画面で権限3つを確認して追加
3. PDFを開いて、ツールバーの拡張機能ボタンからポップアップを開く

APIの仕様は `src/PDF_VIEWER_API.md` と
`src/paradox-api/README.md` を参照。書き換えはビューア上の
上書きで、元のPDFファイルは変わりません。

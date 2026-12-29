# Pararel-ParadoX API

Pararel本体（UI・世界線ロジック・モード・セクション・同期等）と
Chromiumエンジン（現在はElectron、将来はAndroid向けChromium
パッチ方式も想定）の間に置く抽象化層。こちら側の名前は
**Pararel-ParadoX API**。

現在の版は、公開版 `x1.0` / 開発中版 `xp1.1`
（xはParadoXのX）。Pararel全体の表示では、開発中版が
`1.0-p1.12-x1.0-xp1.1`（Pararel公開版 `1.0` / Pararel開発中版
`p1.12` / ParadoX API公開版 `x1.0` / ParadoX API開発中版
`xp1.1`）、公開版が `1.0-x1.0` になる。公開版では開発中版の
部分（`p…` / `xp…`）を表示しない。

`xp1.1` は、春陽（ParadoX作者）から共有された93関数の
ParadoX API仕様書を、Pararel側の開発中版として採用したもの。
仕様（関数の形・入力・出力・前提）はその仕様書が正本で、
実装はPararel側で独自に行っている（春陽のソースは使って
いない）。下の表はその仕様の要約で、Pararel独自の追加は
「Pararel拡張」と明記する。

**原則**: 本体コード（`src/main.js`）はElectron/ChromiumのAPIを
直接呼ばず、この層経由で呼ぶ。`main.js` はElectronを
requireしておらず、このことはテスト
（`test/paradox-api.test.js`）で守っている。
Chromium/Electronの更新でAPIが変わったら、この層だけを
直せば本体はそのまま動く。Android版では、この層の実装だけを
差し替え、本体（レンダラー＋ロジック）は共通化する想定。

構成は2ファイル。呼び出し側はどちらも `ParadoxApi.*` で呼ぶ
（`index.js` が `platform.js` を再公開する）。

- `index.js` — エンジン面（セッション、タブ、権限、
  ダウンロード、拡張）
- `platform.js` — プラットフォーム面（アプリ、ウィンドウと
  配置、ダイアログ、クリップボード、OSの秘密保管、画像、
  IPC運搬路）

ハンドル（セッション、ビュー、ウィンドウ、画像）は不透明として
扱い、この層へ渡し戻す。タブ系の関数はビューでもウィンドウでも
その中身のハンドルでも受け付ける（chromeビュー、ページビュー、
拡張ウィンドウで同じ操作が要るため）。

## バージョン番号と更新の進め方

表示の切り替えは `package.json` の `pararelChannel`
（`development` / `public`、`PARAREL_RELEASE_CHANNEL` で上書き可）
で、実体は `package.json` の `pararelVersion` /
`paradoxApiVersion`、参照先は `src/version.js`。

- **マイナー更新**（`x1.0` → `x1.1` → …）：APIの形（仕様）は
  固定したまま、中身だけをChromium/Electronの更新に合わせて
  1〜2ヶ月に1回更新する。**マイナーでは基本的に仕様を足さず、
  Chromium更新時に中身だけ変える。マイナー更新は春陽と天根で
  独立に行う。**各自の実装を相手に合わせる必要はなく、互換性は
  「形が同じであること」で保つ。
- **メジャー更新**（`x1.x` → `x2.0`）：マイナー更新が蓄積して
  形の固定が難しくなったら、形から変える。**メジャー更新は
  仕様だけ一緒に決めて、実装は各自独自に行う。**一緒に決める
  のは関数の形・入力・出力・前提までで、実装コードの共有や
  追従はしない。仕様変更を伴う場合はPararel本体もメジャー
  更新にする。
- 開発中版（`xp…`）は次の公開版に向けて進める版で、公開版の
  表示には出さない。公開版は同じ数字の開発中版より新しいもの
  として扱う（更新チェックの比較もそうなっている）。

## エンジン面（index.js）

| 関数 | 入力 | 出力・前提 |
| --- | --- | --- |
| `getSession(partition)` | partition名（独自の命名） | 隔離された保存セッション。クッキー・ストレージ分離の単位 |
| `clearSessionData(ses, opts)` | セッション、`{cache, storages, cacheOnly}` | サイトデータ消去。`storages:['cookies']`等で限定可 |
| `interceptRequests(ses, handler)` | セッション、`handler(details, callback)` | 送信ヘッダの書き換え（UA/Client Hints、Googleログイン名乗り） |
| `setSessionUserAgent(ses, ua, langs)` | セッション、UA、言語リスト | セッション既定の名乗り |
| `listCookies(ses, filter)` / `removeCookie(ses, url, name)` | セッション等 | クッキーの一覧・削除（毒クッキー対策） |
| `fetchInSession(ses, url, opts)` | セッション、URL | そのpartitionのログイン状態で取得（favicon、PDFバイト列） |
| `createTabView({session, preload, additionalArguments})` | セッション等 | ページ表示ビュー。常にsandbox＋contextIsolation、Node無効 |
| `destroyTabView(view)` | ビュー | 破棄（既に消えていても可） |
| `navigate(view, url)` / `loadTabFile(view, file, opts)` | ビュー、URL/ファイル | 遷移。失敗時はPromiseがreject |
| `reloadTab(view, hard)` | ビュー、キャッシュ無視フラグ | 再読み込み |
| `onTabEvent(view, name, handler)` / `onceTabEvent(...)` | ビュー、イベント名 | 遷移検知・favicon・キー横取り・find結果等の配線。イベント名と引数の形は当面エンジンのもの |
| `setTabWindowOpenHandler(view, handler)` | ビュー、`handler({url})` | window.open / target=_blank の行き先判定 |
| `tabId(view)` / `isTabDestroyed(view)` / `tabUrl(view)` / `tabTitle(view)` | ビュー | タブの状態取得 |
| `focusTab(view)` / `sessionOfTab(view)` | ビュー | フォーカス、所属セッション |
| `tabUserAgent(view)` / `applyTabUserAgent(view, ua)` | ビュー、UA | タブ単位の名乗り切り替え |
| `executeInTab(view, code, userGesture)` | ビュー、JS文字列 | ページ内実行（ログイン検知、自動入力、概要、AI本文、翻訳） |
| `sendTabInput(view, event)` | ビュー、入力イベント | 合成入力（Tab再送、ホイール転送） |
| `sendToTab(view, channel, payload)` | ビュー、チャンネル | chromeレンダラーへの通知 |
| `setTabZoom(view, factor)` | ビュー、倍率 | ズーム |
| `findInTab(view, text, opts)` / `stopFindInTab(view, action)` | ビュー、検索語 | ページ内検索 |
| `clearTabHistory(view)` | ビュー | ナビゲーション履歴の消去 |
| `copyTabImageAt(view, x, y)` / `downloadTabUrl(view, url)` | ビュー等 | 右クリックメニューの画像操作 |
| `captureTab(view)` | ビュー | ピクセル取得（スモーク撮影）。画像ハンドルを返す |
| `setPermissionPolicy(ses, allow)` | セッション、`allow(permission)->bool` | 権限は原則拒否、例外だけ許可（WebAuthn） |
| `onDownload(ses, handler)` | セッション、`handler(item)` | そのセッションの全ダウンロードを通知。itemは包んであり生ハンドルは漏れない（`getFilename/getUrl/getTotalBytes/getReceivedBytes/getSavePath/setSavePath/pause/resume/cancel/onUpdated/onDone`） |
| `loadExtension(ses, dir)` | セッション、展開済み拡張フォルダ | エンジン側の拡張ID。非永続セッションでは失敗する |
| `removeExtension(ses, electronId)` | セッション、エンジン側ID | 拡張の取り外し |

Pararel拡張（エンジン面）:
`interceptResponseHeaders(ses, handler)`（拡張子なしPDFの検出）、
`editTab(view, command)`（切り取り/コピー/貼り付け/全選択）、
`inspectTab(view, x, y)`（検証）、`printTab(view, opts, cb)`
（Pararel-PDF-viewerの印刷）。

## プラットフォーム面（platform.js）

| 群 | 関数 | Androidでの対応 |
| --- | --- | --- |
| アプリ | `appPath/appVersion/appLocale/engineVersions/isPackaged/gpuFeatureStatus/quitApp/disableHardwareAcceleration/appendCommandSwitch/setFallbackUserAgent/onAppEvent/whenAppReady/requestSingleInstanceLock` | アプリ情報・ライフサイクル |
| ウィンドウ・配置 | `createWindow/createChromeView/isWindowDestroyed/focusWindow/showWindow/maximizeWindow/restoreWindow/isWindowMinimized/closeWindow/hideMenuBar/windowContentSize/nativeWindowHandle/onWindowEvent/onceWindowEvent/loadWindowUrl/addViewToWindow/removeViewFromWindow/windowChildViews/setViewBounds/viewBounds/setViewVisible/setViewBackgroundColor` | Activity＋View階層 |
| ダイアログ等 | `showSaveDialog/showOpenDialog/popupMenu/clipboardWriteText/clipboardReadText` | SAF、ネイティブメニュー、クリップボード |
| 外部で開く | `openExternal/openPath/showItemInFolder` | Intent |
| 秘密保管 | `encryptionAvailable/encryptString/decryptString` | Android Keystore（APIキー・同期トークン・保管庫の鍵ラップ） |
| 画像 | `imageFromBuffer/imageFromBitmap/imageIsEmpty/imageSize/resizeImage/imageToBitmap/imageToPng` | faviconの復号・再エンコード |
| IPC運搬路 | `ipcHandle/ipcOn` | `window.paradox` ブリッジの形は共通、運搬路だけ差し替え |

ウィンドウ生成ではsandbox＋contextIsolation＋Node無効を層で
強制する。呼び出し側で繰り返さない。

Pararel拡張（プラットフォーム面）:
`setAppName/setAppPath`（起動前の識別・userData配置）、
`createOverlayView/raiseOverlayView/destroyOverlayView/
getAppPath` と、窓操作の語彙をオーバーレイViewにも使える
ようにした `windowBounds/windowContentBounds/setWindowBounds/
isWindowVisible/hideWindow/showWindowInactive/isWindowFocused/
loadWindowFile`（単一ウィンドウ内の透明オーバーレイView：
H&C・カスケード・パネルミラー・メニュー・
Pararel-PDF-viewer。ポップアップでページを縮小せず、
透明部分からはページが見える。座標はメインウィンドウの
コンテンツ座標）、`imageToDataUrl`（favicon）。

注: `1.0-p1.6` でPararelも単一ウィンドウ内配置に移行した
（透明な別ウィンドウがWaylandで入力を吸う問題への対策。
実装はPararel側で独自）。拡張機能のポップアップ／
オプションページは利用者が明示的に開く実ウィンドウのまま。
Waylandでの実機確認は未実施（天根の環境はX11）。

## まだ漏れているもの（LEAK）と移行計画

1. preload類（`preload.js` / `preload-view.js` /
   `preload-extension.js` / `preload-cross.js` /
   `preload-menu.js` / `preload-panel.js` / `preload-pdf.js`）は
   ElectronのcontextBridge/ipcRendererを直接使う（sandbox制約）。
   レンダラー側の `window.paradox` の形自体はエンジン非依存
   なので、Androidでは同じ形のブリッジを用意する。ページ側
   preload（UA細工、ログイン情報キャプチャ橋）はChromium
   パッチでのスクリプト注入に置き換わる。
2. タブイベントの名前と引数の形、リクエスト傍受の
   `details`（`webContentsId` 等）は当面エンジンの形のまま。
   Android実装時に必要なら正規化する。
3. 自動更新（`update.js`）とWindows Hello（`hello.js`）は
   デスクトップ固有。Androidでは配布方式と生体認証に合わせて
   別実装。翻訳エンジン（`src/translation/`、Bergamot WASM）と
   PDFエンジン（`src/pdf/`、PDF.js）もそれぞれ
   Pararel PDF-viewer API等の層の内側で、エンジン面とは別。
4. ファイルシステム直接操作（状態JSON、partition実体の削除）は
   本体に残る。partition実体の場所はエンジン管理なので、
   Androidでは削除をAPI経由に寄せる必要がある。

## 拡張機能向けParadoX API（window.paradox）

Chrome拡張機能からParadoX固有の情報と操作に触れるAPI。
拡張機能ページ（ポップアップ／オプションページ）をPararelが
開いたときに `window.paradox` が注入される。コンテンツ
スクリプトとバックグラウンドでは使えない。すべての
メソッドはPromiseを返し、権限不足・対象なしはrejectする
（`events.poll` の権限外タイプ除外だけは例外。下記）。

### 権限

`manifest.json` の `permissions` に書く（追加前の確認画面に
日本語ラベルで表示される）。`optional_permissions` は
許可扱いにならない。

| 権限 | 確認画面ラベル | できること |
| --- | --- | --- |
| `paradoxRead` | ParadoXのツリー・タブ・セクションの読み取り | ツリー・タブ・セクションの読み取り、`tab.*` / `tree.*` / `section.*` / `mode.*` イベント |
| `paradoxWrite` | ParadoXのツリー移動・タブ・セクションの操作 | ツリー移動・タブ・セクションの操作（`paradoxRead` の範囲も含む） |
| `paradoxLibrary` | ParadoXの書庫の読み取り | `library.list`、`library.*` イベント |
| `paradoxBookmarks` | ParadoXのブックマークの読み取り | `bookmark.*` イベント |
| `paradoxDownloads` | ParadoXのダウンロードの読み取り | `download.*` イベント |
| `paradoxPdfRead` | PDFのページ数・目次・メタデータ・テキストの読み取り | Pararel拡張（下記） |
| `paradoxPdfControl` | PDFビューアのページ移動・ズーム・検索の操作 | Pararel拡張 |
| `paradoxPdfWrite` | PDFの段落差し替え・注釈・ハイライトの書き換え | Pararel拡張 |

領域は分離している。`paradoxRead` / `paradoxWrite` では書庫・
ブックマーク・ダウンロードは読めず、逆も同じ。PDF用の3権限も
別物で、互いにも含み合わない（操作だけではテキストは読めない）。

### モード境界

タブ・ツリー・セクションのデータと操作は、拡張機能ページを
開いたモードの範囲だけ。通常モードの拡張にシークレット／
一時モードのタブやツリーは見えず、逆も同じ。一時モードでは
開いた元のタブだけが対象。

例外は書庫とブックマーク。どちらもモード別ではなく単一
リストなので、`paradoxLibrary` / `paradoxBookmarks` を許可
された拡張には、どのモードから開いても同じリストと
イベントが返る。シークレット／一時タブから書庫へ入れた
項目も含まれる（`library.saved` / `library.updated` の
payloadに保存元 `mode` が入る）。外部へ送るかどうかは、
プレビュー等でユーザーが決める前提の設計。

### メソッド（すべてPromise）

| メソッド | 権限 | 戻り値 |
| --- | --- | --- |
| `paradox.version()` | なし | `{api, apiVersion, app, channel, mode}`（`api` はメジャー番号、`apiVersion` は `x1.0` / 開発中版では `x1.0-xp1.1`、`app` は表示版、`channel` は `public` / `development`。仕様の `{api, app, mode}` にPararelが `apiVersion` / `channel` を足した形で、既存互換を保つ） |
| `paradox.tabs.list()` | read | タブ一覧 `[{id, mode, sectionId, active, currentNodeId, title, url}]` |
| `paradox.tabs.current()` | read | 開いた元のタブ |
| `paradox.tree.get(tabId?)` | read | `{tabId, rootId, currentNodeId, nodes:[{id, parentId, children, title, url, createdAt, lastOpenedAt, pinned, permanent}]}` |
| `paradox.sections.list()` | read | `[{id, name, active, tabCount}]` |
| `paradox.tree.jump(tabId, nodeId)` | write | 移動後のタブ情報 |
| `paradox.tabs.open(url, {sectionId})` | write | 新規タブ情報（同じモードで開く） |
| `paradox.tabs.activate(tabId)` | write | タブ情報 |
| `paradox.tabs.close(tabId)` | write | `{closed}` |
| `paradox.sections.activate(sectionId)` | write | `{sectionId}` |
| `paradox.library.list({limit})` | library | 書庫項目 `[{id, title, url, description, sectionPath, memo, savedAt}]`。保存日時の新しい順、既定100件・上限500件 |
| `paradox.events.poll({since, types, limit})` | タイプごと | `{events, cursor}`（下記） |

Pararel独自機能への拡張機能向けAPIは、ParadoX APIとは別に
`window.pararel`（Pararel API、版は独自で `a1.0`）として出ている。
Teleporter・探索方式・翻訳・UIテーマ/背景・言語パック・同期状態・
更新/ロールバック・ショートカットを、機能ごとの独立権限で公開する。
詳細は `src/PARAREL_API.md`。

PDFビューア用メソッドは `window.paradox.pdf.*`（Pararel拡張）。
`info` / `metadata` / `outline` / `text` が読み取り、
`goToPage` / `setZoom` / `find` が操作、`replaceParagraph` /
`addAnnotation` / `removeAnnotation` / `clearAnnotations` が
書き換え。詳細は `src/PDF_VIEWER_API.md` の「拡張機能向けAPI」。
書き換えはビューア上の上書きで、元のPDFファイルは変わらない。

### イベント（events.poll）

```js
const { events, cursor } = await window.paradox.events.poll({
  since: lastCursor,              // 最後に受け取ったid（初回は0）
  types: ['library.saved'],       // 省略時は全タイプ
  limit: 100                      // 既定100、上限500
});
```

イベントは `{id, type, at, mode, tabId?, payload}`。

- `id` はセッション内の単調増加の通し番号。`cursor` は
  返した最後のイベントの `id`（何も返らなければ `since`
  のまま）。保存して次回の `since` に渡す。
- キューは上限500件のリングバッファ（メモリ内のみ。
  永続化も同期もしない）。古いイベントは捨てられるので、
  長くpollしないと取りこぼす。取りこぼしが困る用途は
  `library.list` 等の現在状態と併用する。
- `types` で要求しても権限のないタイプはエラーにせず
  除外する。全タイプが権限外なら空が返る。
- payloadは最小限のメタ情報のみ。本文・Cookie・
  パスワード・検索語句・ローカル保存パスは含まない。
- 起動時の状態復元・シード・同期マージでは発生しない。
  初期化完了後のユーザー操作だけがemitされる。

| タイプ | 権限 | payload | モード範囲 |
| --- | --- | --- | --- |
| `library.saved` | library | 書庫項目＋`mode`（保存元） | 全モード |
| `library.updated` | library | 書庫項目＋`mode`（保存元） | 全モード |
| `library.removed` | library | 書庫項目 | 全モード |
| `bookmark.added` | bookmarks | `{id, title, url}` | 全モード |
| `bookmark.removed` | bookmarks | `{id, title, url}` | 全モード |
| `download.completed` | downloads | `{filename, url, totalBytes, state}` | 開いたモードのみ。一時モードでは返らない |
| `tab.created` | read | `{tabId, mode, sectionId}` | 開いたモードのみ。一時は自タブのみ |
| `tab.closed` | read | `{tabId, mode, sectionId}` | 開いたモードのみ。一時は自タブのみ |
| `tree.nodeAdded` | read | `{tabId, nodeId, parentId, title, url}` | 開いたモードのみ。一時は自タブのみ |
| `tree.jumped` | read | `{tabId, nodeId, parentId, title, url}` | 開いたモードのみ。一時は自タブのみ |
| `section.created` | read | `{sectionId, name, mode}` | 開いたモードのみ |
| `section.renamed` | read | `{sectionId, name, mode}` | 開いたモードのみ |
| `section.removed` | read | `{sectionId, name, mode}` | 開いたモードのみ |
| `mode.switched` | read | `{from, to}` | イベントの `mode` は移動先 `to`。移動先モードで開いた拡張にだけ返る |

補足:

- `tree.nodeAdded` は遷移で新しいノードが伸びたときだけ。
  タイトル更新・リダイレクトの上書き・`tree.jumped` では
  出ない。`tab.created` のpayloadにURLは含めない。
- `tab.closed` はセクション削除で一緒に消えたタブ分も
  出る。閉じたタブの復元は `tab.created`。
- `download.completed` の `mode` はダウンロード開始時の
  partitionから判定する。保存パスは含めない。Pararelでは
  完了（`state: 'completed'`）したときだけemitする。
- Pararelには現状セクション名変更のUIがないため、
  `section.renamed` はまだemitされない（型と権限・poll側の
  対応は入っている）。
- 書庫項目は `{id, title, url, description, sectionPath,
  memo, savedAt}`。

サンプル拡張機能: `samples/paradox-tree-sample/`
（ツリー表示＋クリック移動）、`samples/pararel-pdf-sample/`
（PDF情報表示＋操作＋書き換え）。

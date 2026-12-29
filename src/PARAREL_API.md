# Pararel API (window.pararel) — a1.2

Pararel-only features for extensions. This is separate from the
ParadoX API (`window.paradox`, x1.0-xp1.1): the ParadoX API is
the shared shape with ParadoX, the Pararel API is Pararel's own
surface and evolves independently.

Sample: `samples/pararel-api-sample/`.

## Where it exists

Extension pages (popup / options) opened by Pararel, on the
page of the extension the window was opened for — the same
place `window.paradox` exists. Every call is re-checked in the
main process: caller extension, manifest permission, and mode
scope. The internal renderer bridge is never exposed.

## Version: a1.2

- `pararel.apiVersion` — plain string, e.g. `"a1.2"`, readable
  synchronously.
- `await pararel.version()` →
  `{apiVersion, apiMajor, apiMinor, app, paradoxApiVersion,
  channel, mode}`.

The shape (namespaces, method names, argument/result fields,
permission names) is fixed for the whole a1.x line; only the
insides may change. Adding a method or an optional field is a
minor bump (a1.1, a1.2, …). Removing/renaming a method, field
or permission, or changing a field's meaning, is a major bump
(a2.0). Extensions should check `apiMajor` (and `apiMinor` if
they use a later addition) before calling.

## Permissions

One independent permission per feature area, read/write split.
None implies another; reading does not imply writing or the
reverse. Only required manifest `permissions` entries count
(optional permissions are shown at install but never granted,
as with the ParadoX API). A call without its permission
rejects with `Permission denied (<permission>)`.

| Permission | Covers |
| --- | --- |
| `pararelTeleporterRead` | `teleporter.list/get` |
| `pararelTeleporterWrite` | `teleporter.create/update/remove/jump` |
| `pararelNavigationRead` | `navigation.listModes/get` |
| `pararelNavigationWrite` | `navigation.set` |
| `pararelTranslationRead` | `translation.getSettings` |
| `pararelTranslationWrite` | `translation.setSettings/translateText/translatePage/restorePage` |
| `pararelAppearanceRead` | `appearance.get/listBackgrounds` |
| `pararelAppearanceWrite` | `appearance.set` |
| `pararelLanguageRead` | `language.current/list` |
| `pararelLanguageWrite` | `language.set/reload` |
| `pararelSyncRead` | `sync.status` |
| `pararelSyncControl` | `sync.now` |
| `pararelUpdateRead` | `update.status` |
| `pararelUpdateControl` | `update.check/download/apply/rollback` |
| `pararelShortcutsRead` | `shortcuts.list` |
| `pararelShortcutsWrite` | `shortcuts.set/reset` |
| `pararelSummaryRead` | `summary.getSettings/summarizePage/summarizeText` |
| `pararelSummaryWrite` | `summary.setSettings/open/jump/close` |

`pararel.version()` and `pararel.apiVersion` need no permission.

## Mode scope and secrets

Calls are scoped to the mode the extension page was opened
from (normal / secret / temp; temp = only its own tab).

- Teleporter links are visible only when **both** ends are in
  the caller's mode (temp: both in its own tab). A normal-mode
  extension never learns a secret/temp node URL through a
  cross-mode link, and API jumps stay inside the caller's
  mode (the UI itself can jump across modes).
- `translation.translatePage/restorePage` only touch tabs in
  the caller's mode. Translation is on-device; page text is
  not sent anywhere. The only network traffic is the model
  download on first use of a language pair.
- `sync.status` never returns the server URL, token or
  passphrase — only `enabled`, `configured`, `lastSyncAt`,
  `lastVersion`, `lastError`. `sync.now` runs the normal sync
  round and is refused for secret/temp callers. There is no
  API to read or change sync credentials.
- `update.status` never returns the update server URL or
  filesystem paths. `update.apply/rollback` restart the app
  (with the usual automatic rollback if the new version does
  not confirm boot); they are under `pararelUpdateControl`,
  separate from reading status.
- `summary.summarizePage` only reads tabs in the caller's
  mode. Extraction is on-device (no LLM, no API key); page
  text is not sent anywhere and summaries are not saved to
  history or sync. The optional sentence translation reuses
  the on-device Bergamot engine (model download on first use
  of a pair is the only network traffic).
- Settings-shaped surfaces (navigation, appearance, language,
  translation settings, summary settings, shortcuts) are
  global app settings;
  their write permissions change them for the whole app.

## Methods

All methods return promises. Errors reject with an `Error`
whose message is localised where the UI has a string for it.

### teleporter

A link: `{id, name, color, createdAt, dormant, a, b}` where
each end is `{tabId, mode, sectionId, nodeId, url, title}`.
`dormant` is true when an end cannot be resolved in the
caller's scope (node gone; it reconnects when the node
reappears — same node id first, otherwise the newest node
with the same URL).

- `list()` → link[]
- `get(id)` → link
- `create({a, b, name?, color?})` → link. `a`/`b` are
  `{tabId?, nodeId?}`; omitted `tabId`/`nodeId` mean the
  originating tab / its current node (for `a`) — `b` needs a
  tab. Home nodes cannot be linked. `color` must be one of
  the Teleporter palette colours. Duplicate pairs and
  same-node links are rejected.
- `update(id, {name?, color?})` → link
- `remove(id)` → `{removed: id}`
- `jump(id, {fromTabId?, fromNodeId?})` →
  `{linkId, tabId, nodeId, sectionId, mode}`. Jumps to the far
  end and keeps browsing there, leaving the usual record node
  with a return portal. Without an origin on the link it jumps
  from side `a` to side `b`. Dormant links reject.

### navigation

Exploration modes: `cascade`, `hoverclick`,
`hoverclick-vertical`, `hoverclick-cascade-layout`,
`hoverclick-tree-view`, `gravity`.

- `listModes()` → `[{id, current}]`
- `get()` → `{mode, ancestorCount, modes}` (`ancestorCount`
  0 = all, otherwise 1–5)
- `set({mode?, ancestorCount?})` → same as `get()`

### translation

- `getSettings()` → `{auto, target, pdfViewer, excludedSites}`
  (`target: ''` follows the UI language)
- `setSettings({auto?, target?, pdfViewer?, excludedSites?})`
  → same as `getSettings()`. `pdfViewer` is `'pararel'` or
  `'builtin'`.
- `translateText(text, {target, source?})` →
  `{source, target, text}`. On-device; `source` is detected
  when omitted. Text is capped at 20000 characters.
- `translatePage({tabId?, target})` →
  `{tabId, source, target, segments}`. Translates the page in
  place, like the translate button. `target` is required.
- `restorePage({tabId?})` → `{tabId, restored}`

### appearance

- `get()` → `{uiStyle, theme, colorTheme, backgroundBlur,
  backgrounds: {chrome, home}}`; each background is
  `{mode, intervalSec, images: [{id, name}]}`.
  `uiStyle`: `'pararel' | 'rainbow'`, `theme`:
  `'light' | 'dark'`, `colorTheme`: `'violet' | 'ocean' |
  'forest' | 'sunset' | 'mono'`.
- `listBackgrounds()` → `[{id, name}]` (bundled presets)
- `set({uiStyle?, theme?, colorTheme?, backgroundBlur?,
  background?})` → same as `get()`. `background` is
  `{target: 'chrome' | 'home', presetId}`; `presetId: null`
  clears to no background. Only bundled presets can be set
  through the API (no arbitrary files/URLs).

### language

- `current()` → `{code, effective}` (`code` may be `'auto'`)
- `list()` → `{current, effective, languages: [{code, label,
  nativeLabel}], invalidPackFiles}` — built-in packs plus
  user Language Packs already loaded. Pack contents are not
  exposed.
- `set(code)` → `{code, effective}`. `code` is `'auto'` or a
  code from `list()`.
- `reload()` → same as `list()`. Re-reads user Language Packs
  from disk. There is no API to import or write pack files.

### sync

- `status()` → `{enabled, configured, lastSyncAt,
  lastVersion, lastError}` (no URL or credentials)
- `now()` → `{synced, lastSyncAt, lastVersion}`. Normal-mode
  callers only.

### update

- `status()` → `{version, fullVersion, channel, platform,
  configured, lastCheckAt, lastError, applySupported,
  updateState, backupVersion}` (no server URL or paths)
- `check()` → `{update: {version, notes} | null, latest}`
- `download()` → `{version}` (guided manual flow; the file
  path is not exposed)
- `apply()` → `{version, restarting}` — downloads, stages,
  backs up, hands over to the update helper and quits; the
  new version rolls back automatically if it does not confirm
  boot within the usual window.
- `rollback()` → `{version, restarting}` — manual rollback to
  the backed-up previous version.

### summary (a1.1)

Extractive summary: important sentences quoted verbatim,
picked on-device. A sentence is `{text, score, blockIndex,
sentenceIndex, translation?, page?, x?, y?, width?, height?}`
— `page` and the geometry are present for PDFs, and the whole
sentence object can be handed back to `jump()`.

- `getSettings()` → `{count, showTranslation, target}`
  (`count` is 3, 4, 5 or 8)
- `setSettings({count?, showTranslation?})` → same as
  `getSettings()`
- `summarizePage({tabId?, count?, translate?, target?,
  isPdf?})` → `{tabId, ok, kind: 'web' | 'pdf', url, title,
  source, target, sentences, translated, translationError,
  totalSentences}`. Works on web pages and PDFs (a PDF served
  without a `.pdf` suffix is detected). With `translate: true`
  each sentence gains `translation` in `target` (omitted when
  the page is already in that language). Rejects with
  `no-text` / `pdf-no-text` when there is nothing to extract.
- `summarizeText(text, {count?, title?, translate?, target?,
  source?})` → `{kind: 'text', source, target, sentences,
  translated, translationError, totalSentences}`. Text is
  capped at 120000 characters; sentences have no jump target.
- `open({tabId?})` → `{opened, tabId}`. Opens the summary
  panel for the tab (activating it first if needed) and starts
  summarizing; the reply does not wait for a model download.
- `jump(sentence, {tabId?})` → `{tabId, ok, kind, page?}`.
  Scrolls to the source sentence and highlights it in orange
  (PDF: jumps to its page). Rejects when the sentence cannot
  be found on the current page.
- `close()` → `{closed}`. Closes the panel and clears the
  highlight.

### inheritance (a1.2)

Enclose part of a history tree and detach it into a new tab or
a child section. Inheritance is a **snapshot** taken at
creation: settings are deep-copied, a child section clones
every tab of the parent section, and cookies are copied on
this device within the same mode only (never synced, never
across normal/secret/temp). Later parent changes do not
propagate. The moved nodes leave the source tree and a
Teleporter link is created back to the anchor node.

- `get({tabId?})` → `{tab: {id, parentTabId,
  inheritedFromTabId, inheritedAt}, section: {id, name,
  parentId, inheritedFromSectionId, inheritedAt, syncEnabled}
  | null, snapshot: true}`
- `detach({tabId?, nodeIds? | nodeId?, destination?: 'tab' |
  'section', name?, syncEnabled?})` → `{tabId, sectionId,
  parentTabId, movedNodeIds, teleporterId, childSectionId,
  clonedTabIds}`. `nodeId` alone means that node's whole
  subtree. The home root itself cannot move.
- `createChildSection({tabId?, sectionId?, name?,
  syncEnabled?})` → `{sectionId, parentId, syncEnabled,
  clonedTabIds}`

### sectionTree / tabTree (a1.2)

Sections and tabs each form a tree (parent references by id;
cycles are refused).

- `sectionTree.list()` → `[{id, name, parentId, depth,
  childCount, syncEnabled, tabCount}]` in tree order, caller's
  mode only (temp: only its own section)
- `sectionTree.setParent(sectionId, parentId | null)` →
  `{sectionId, parentId}`. Rejects cycles, self-parenting and
  moving `main`.
- `tabTree.list()` → `[{id, sectionId, parentTabId, depth,
  childCount, title, url}]` for tabs in the caller's scope
- `tabTree.setParent(tabId, parentTabId | null)` →
  `{tabId, parentTabId}`. Rejects cycles.

### sectionSync (a1.2)

Per-section sync on/off. Only ON sections enter sync data.
Cookies, login state, the password vault and one-time codes
never sync; secret mode never syncs at all.

- `list()` → `[{sectionId, name, parentId, depth,
  syncEnabled}]` (caller's mode; secret: `[]`)
- `set(sectionId, enabled)` → `{sectionId, syncEnabled}`

### shortcuts

- `list()` → `[{action, label, combo, defaultCombo, custom}]`.
  `combo: ''` means unbound.
- `set(action, combo)` → the updated entry. `combo` is the
  stored form (`'ctrl+shift+t'`, `'tab'`, `'alt+t'`); `''`
  unbinds.
- `reset(action?)` → full list. Without `action`, resets all.

## Errors

- Permission denied: `Permission denied (<permission>)`
- Invalid argument: `Invalid argument: <field>`
- Not found (teleporter id, tab, node, section): localised
  not-found message. Out-of-scope objects are reported as not
  found, never distinguished from missing ones.
- Dormant teleporter jump, duplicate/same-node link, sync
  disabled, update server not set / no newer version / no
  backup: the same messages the UI shows.

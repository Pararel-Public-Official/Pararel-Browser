# On-device translation (Bergamot / Firefox Translations)

Pararel's page translation runs entirely on the device. No page text
is sent to a server.

## Engine

The translation engine in `bergamot/` is
[@browsermt/bergamot-translator](https://github.com/browsermt/bergamot-translator)
version 0.4.9 (the Bergamot translator used by Firefox Translations),
used under the **Mozilla Public License 2.0**. The full license text
is in `bergamot/LICENSE-MPL-2.0.txt`. Source code is available from
the repository above.

Local modifications for Pararel (MPL-2.0 section 3.1): the files were
renamed so Electron's main process can load them
(`translator.js` → `translator.mjs`,
`worker/translator-worker.js` → `worker/translator-worker.cjs`, with
the one worker path inside `translator.mjs` updated to match). In
addition, `BatchTranslator.notify()` in `translator.mjs` was fixed
for multi-worker use: after awaiting a new worker's startup it now
checks that a batch is still queued before consuming one (another
`notify()` may have taken the last batch meanwhile, which crashed
with more than one worker), and a failed worker startup no longer
leaves a permanently busy placeholder slot.

## Models

Translation models are **not** bundled with Pararel. On first use of
a language pair, Pararel downloads that pair's model files from
Mozilla's official Firefox Translations model registry:

- Registry: https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/db/models.json
- Model files: under the registry's `baseUrl`
  (https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data)

The models are Mozilla's Firefox Translations models, distributed
under the **Mozilla Public License 2.0**
(https://mozilla.org/MPL/2.0/). Downloaded models are stored in the
user data directory (`translation-models/`) and reused offline
afterwards. Only the language pair being downloaded is visible to
the download server; page content never leaves the device.

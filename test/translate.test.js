'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {
  normalizeLang,
  detectLanguage,
  pickModel,
  isExcludedSite,
  preserveWhitespace,
  segmentDistance,
  prioritizeIndices,
  takeChunk,
  splitSentences,
  wrapInlineTranslations,
  renumberMarkers,
  restoreMarkers,
  fixProperNounMistranslations,
  insertProtectedMarkers,
  distributeMarkedText,
  distributeMarkedTextSource,
  TranslationEngine
} = require('../src/translate');

test('normalizeLang maps tags to registry spellings', () => {
  assert.equal(normalizeLang('ja-JP'), 'ja');
  assert.equal(normalizeLang('en-US'), 'en');
  assert.equal(normalizeLang('zh-Hans-CN'), 'zh');
  assert.equal(normalizeLang('zh-Hant'), 'zh_hant');
  assert.equal(normalizeLang('zh-TW'), 'zh_hant');
  assert.equal(normalizeLang('pt-BR'), 'pt');
  assert.equal(normalizeLang(''), '');
  assert.equal(normalizeLang('not a lang!'), '');
});

test('detectLanguage prefers a plausible lang attribute', () => {
  assert.equal(
    detectLanguage('Bonjour le monde, ceci est un texte.', 'fr'),
    'fr'
  );
  assert.equal(detectLanguage('Hello world, this is English.', 'en'), 'en');
});

test('detectLanguage falls back to script and ignores lying lang', () => {
  assert.equal(
    detectLanguage('これは日本語のテキストです。翻訳のテストです。', 'en'),
    'ja'
  );
  assert.equal(detectLanguage('これは日本語です。', ''), 'ja');
  assert.equal(detectLanguage('이것은 한국어 텍스트입니다.', ''), 'ko');
  assert.equal(detectLanguage('这是中文文本，用于测试翻译功能。', ''), 'zh');
  assert.equal(detectLanguage('Это русский текст для теста.', ''), 'ru');
  assert.equal(detectLanguage('यह हिंदी पाठ है।', ''), 'hi');
  assert.equal(detectLanguage('Hello world, this is a test page.', ''), 'en');
});

test('pickModel prefers release builds over android/nightly', () => {
  const entries = [
    { releaseStatus: 'Release Android', architecture: 'base-memory' },
    { releaseStatus: null, architecture: 'base' },
    { releaseStatus: 'Release', architecture: 'base-memory' }
  ];
  assert.equal(pickModel(entries).releaseStatus, 'Release');
  assert.equal(
    pickModel([
      { releaseStatus: 'Release', architecture: 'base-memory' },
      { releaseStatus: 'Release Desktop', architecture: 'base' }
    ]).releaseStatus,
    'Release Desktop'
  );
  assert.equal(pickModel([]), null);
  assert.equal(pickModel(null), null);
});

test('isExcludedSite matches host and subdomains', () => {
  assert.equal(isExcludedSite('example.com', ['example.com']), true);
  assert.equal(isExcludedSite('www.example.com', ['example.com']), true);
  assert.equal(isExcludedSite('example.com', ['*.example.com']), true);
  assert.equal(isExcludedSite('notexample.com', ['example.com']), false);
  assert.equal(isExcludedSite('example.com', []), false);
  assert.equal(isExcludedSite('', ['example.com']), false);
});

test('preserveWhitespace keeps inline spacing', () => {
  assert.equal(preserveWhitespace('  hello ', 'こんにちは'), '  こんにちは ');
  assert.equal(preserveWhitespace('hello', ' こんにちは '), 'こんにちは');
});

test('segmentDistance is 0 on screen and grows away from it', () => {
  assert.equal(segmentDistance([100, 200, 0], 0, 800), 0);
  assert.equal(segmentDistance([900, 1000, 0], 0, 800), 100);
  assert.equal(segmentDistance([0, 100, 0], 500, 1300), 400);
  assert.equal(segmentDistance([5000, 5100, 1], 0, 800), 0); // fixed
  assert.equal(segmentDistance(null, 0, 800), 0);
});

test('prioritizeIndices puts the viewport first, then nearest', () => {
  const positions = [
    [5000, 5100, 0], // far below
    [100, 200, 0], // visible
    [900, 1000, 0], // just below
    [300, 400, 0] // visible
  ];
  assert.deepEqual(
    prioritizeIndices([0, 1, 2, 3], positions, 0, 800),
    [1, 3, 2, 0]
  );
  // After scrolling to the bottom, the far segment comes first.
  assert.deepEqual(
    prioritizeIndices([0, 2], positions, 4800, 5600),
    [0, 2]
  );
});

test('takeChunk bounds characters and count, always takes one', () => {
  const segments = ['aaaa', 'bbbb', 'cccc', 'dddd'];
  assert.deepEqual(takeChunk([0, 1, 2, 3], segments, 9, 40), [0, 1]);
  assert.deepEqual(takeChunk([0, 1, 2, 3], segments, 100, 2), [0, 1]);
  assert.deepEqual(takeChunk([0], ['x'.repeat(5000)], 10, 40), [0]);
});

test('translateSegments dedupes, caches and reports progressively', async () => {
  const engine = new TranslationEngine({ userDataDir: '/tmp/unused' });
  engine.route = async () => [{ from: 'en', to: 'ja' }];
  let calls = 0;
  engine.translator = async () => ({
    translate: async ({ text }) => {
      calls++;
      return { target: { text: 'JA:' + text } };
    }
  });
  const seen = [];
  const out = await engine.translateSegments(
    'en', 'ja', ['Hello', 'World', 'Hello'],
    { onResult: (i, t) => seen.push([i, t]) });
  assert.deepEqual(out, ['JA:Hello', 'JA:World', 'JA:Hello']);
  assert.equal(calls, 2); // duplicate translated once
  assert.equal(seen.length, 3); // every index reported
  const out2 = await engine.translateSegments('en', 'ja', ['Hello']);
  assert.deepEqual(out2, ['JA:Hello']);
  assert.equal(calls, 2); // served from the session cache
});

test('distributeMarkedText puts block text back into its slots', () => {
  /* "Arch only supports the <code>x86_64</code> architecture,
     see <a>this page</a>." */
  const slots = [
    { kind: 'plain' },
    { kind: 'protected', id: 0 },
    { kind: 'plain' },
    { kind: 'inline', id: 1 },
    { kind: 'plain' }
  ];
  assert.deepEqual(
    distributeMarkedText(
      'Archは<0>アーキテクチャのみをサポートしています。<1>このページ</1>を参照。',
      slots
    ).results,
    [
      'Archは',
      null, // code kept verbatim
      'アーキテクチャのみをサポートしています。',
      'このページ',
      'を参照。'
    ]
  );
});

test('distributeMarkedText handles a protected noun inside a link', () => {
  /* <a>Help porting <protected>Arch Linux</protected> to ...</a>:
     the link text is split around the protected slot. */
  const slots = [
    { kind: 'plain' },
    { kind: 'inline', id: 0 },
    { kind: 'protected', id: 1, insideId: 0 },
    { kind: 'inline', id: 0 },
    { kind: 'plain' }
  ];
  assert.deepEqual(
    distributeMarkedText(
      '参照：<0>他のアーキテクチャへの<1>の移植</0>。',
      slots
    ).results,
    ['参照：', '他のアーキテクチャへの', null, 'の移植', '。']
  );
});

test('distributeMarkedText tolerates mangled or missing tags', () => {
  const slots = [
    { kind: 'plain' },
    { kind: 'inline', id: 0 },
    { kind: 'plain' }
  ];
  // Slash dropped from the closing tag: repeated opening closes.
  assert.deepEqual(
    distributeMarkedText('既存の<0>移植<0>作業を支援できます。', slots).results,
    ['既存の', '移植', '作業を支援できます。']
  );
  // Tags dropped entirely: text lands in the plain slots, in order.
  assert.deepEqual(
    distributeMarkedText('既存の移植作業を支援できます。', slots).results,
    ['既存の移植作業を支援できます。', '', '']
  );
  // Unknown tags are stripped, replacement chars removed.
  assert.deepEqual(
    distributeMarkedText('前<9>�<0>中</0>後', slots).results,
    ['前', '中', '後']
  );
});

test('distributeMarkedText reports translated word order', () => {
  /* The link moves to the end in Japanese; order must say so,
     and a tag that lost its '<' still counts. */
  const slots = [
    { kind: 'plain' },
    { kind: 'inline', id: 0 },
    { kind: 'plain' },
    { kind: 'protected', id: 1 },
    { kind: 'plain' }
  ];
  const out = distributeMarkedText(
    'i686向けの<0>派生版</0>は1>によってサポートされていません。',
    slots
  );
  assert.deepEqual(out.order, [0, 1, 2, 3, 4]);
  const moved = distributeMarkedText('<0>派生版</0>は<1>のもの', slots);
  assert.deepEqual(moved.order, [1, 2, 3, 4]);
});

test('distributeMarkedText recovers from a dropped closing tag', () => {
  const slots = [
    { kind: 'plain' },
    { kind: 'inline', id: 0 },
    { kind: 'plain' },
    { kind: 'protected', id: 1 },
    { kind: 'plain' }
  ];
  const out = distributeMarkedText(
    '持つ「<0>派生版」があります。 <1> によってサポートされていません。',
    slots
  );
  assert.equal(out.results[3], null);
  assert.ok(out.results[4].includes('によってサポートされていません'));
  assert.ok(!out.results[1].includes('によって'));
});


test('splitSentences splits paragraphs but not abbreviations', () => {
  assert.deepEqual(
    splitSentences(
      'Arch only supports the <0> architecture. Support for ' +
        'i686 was dropped in November 2017 [1].'
    ),
    [
      'Arch only supports the <0> architecture.',
      'Support for i686 was dropped in November 2017 [1].'
    ]
  );
  assert.deepEqual(
    splitSentences('Use e.g. this one. Dr. Smith agreed.'),
    ['Use e.g. this one.', 'Dr. Smith agreed.']
  );
  assert.deepEqual(splitSentences('One sentence only.'), [
    'One sentence only.'
  ]);
});

test('wrapInlineTranslations wraps link text back into the block', () => {
  /* The verb-phrase link that numeric markers used to wreck:
     block translated plain, link text translated separately. */
  assert.equal(
    wrapInlineTranslations(
      'それらは<0>によってサポートされていません。',
      [{ id: 1, text: 'are not supported', translated: 'サポートされていません' }]
    ),
    'それらは<0>によって<1>サポートされていません</1>。'
  );
  /* Names the model keeps verbatim wrap by their original text. */
  assert.equal(
    wrapInlineTranslations(
      'systemdサービスマネージャーを使用します。',
      [{ id: 2, text: 'systemd', translated: 'システム' }]
    ),
    '<2>systemd</2>サービスマネージャーを使用します。'
  );
  /* Footnote markers wrap by original text. */
  assert.equal(
    wrapInlineTranslations(
      'i686アーキテクチャ[2]およびARM CPU[3]には派生版があります。',
      [
        { id: 0, text: '[2]', translated: '' },
        { id: 1, text: '[3]', translated: '' }
      ]
    ),
    'i686アーキテクチャ<0>[2]</0>およびARM CPU<1>[3]</1>には派生版があります。'
  );
  /* No match: text stays plain and readable, element stays empty. */
  assert.equal(
    wrapInlineTranslations(
      'Arcchを使用したくない場合があります。',
      [{ id: 0, text: 'not', translated: 'なし' }]
    ),
    'Arcchを使用したくない場合があります。'
  );
});

test('distributeMarkedText anchors plain chunks on markers', () => {
  /* Inline text travels plain now, so a paragraph with several
     links comes back as two chunks around one protected
     placeholder. The tail must land after the placeholder, not
     inside the first footnote link slot. */
  const slots = [
    { kind: 'plain' }, // There are derivative distributions...
    { kind: 'inline', id: 0 }, // [2]
    { kind: 'plain' }, // and
    { kind: 'inline', id: 1 }, // ARM
    { kind: 'plain' }, // CPUs
    { kind: 'inline', id: 2 }, // [3]
    { kind: 'plain' }, // , each with... They
    { kind: 'inline', id: 3 }, // are not supported
    { kind: 'plain' }, // by
    { kind: 'protected', id: 4 }, // Arch Linux
    { kind: 'plain' } // .
  ];
  const out = distributeMarkedText(
    'i686アーキテクチャ<0>[2]</0>およびARM CPU<2>[3]</2>には' +
      '派生ディストリビューションがあります。' +
      'それらは<4>によって<3>サポートされていません</3>。',
    slots
  );
  assert.equal(out.results[0], 'i686アーキテクチャ');
  assert.equal(out.results[1], '[2]');
  assert.equal(out.results[5], '[3]');
  assert.equal(out.results[7], 'サポートされていません');
  assert.equal(out.results[9], null);
  assert.ok(!out.results[1].includes('によって'));
  /* Reading the units in translated order gives the sentence. */
  const reading = out.order
    .map((i) => (out.results[i] == null ? 'Arch Linux' : out.results[i]))
    .join('');
  assert.equal(
    reading,
    'i686アーキテクチャ[2]およびARM CPU[3]には' +
      '派生ディストリビューションがあります。' +
      'それらはArch Linuxによってサポートされていません。'
  );
});


test('renumberMarkers gives each sentence fresh low ids', () => {
  /* Marker numbers change the translation: "They are not
     supported by <5>." loses its subject, <0> does not. */
  const { text, map } = renumberMarkers(
    'They are not supported by <5>. See <2>this</2> and <5>.'
  );
  assert.equal(text, 'They are not supported by <0>. See <1>this</1> and <0>.');
  assert.deepEqual(map, [5, 2]);
  assert.equal(
    restoreMarkers('それらは<0>によって<1>サポートされていません</1>。', map),
    'それらは<5>によって<2>サポートされていません</2>。'
  );
  assert.equal(restoreMarkers('plain', []), 'plain');
});

test('distributeMarkedText anchors inline chunks on protected slots', () => {
  /* Link text split around a protected proper noun: the chunk
     after the placeholder belongs in the slot after it. */
  const slots = [
    { kind: 'plain' }, // See
    { kind: 'inline', id: 1 }, // Getting involved#Help porting
    { kind: 'protected', id: 2, insideId: 1 }, // Arch Linux
    { kind: 'inline', id: 1 }, // to other architectures
    { kind: 'plain' } // .
  ];
  const out = distributeMarkedText(
    '参加の <1><2> を他のアーキテクチャに移植するのを手助けする</1>。',
    slots
  );
  assert.equal(out.results[1], '');
  assert.equal(out.results[2], null);
  assert.equal(
    out.results[3],
    ' を他のアーキテクチャに移植するのを手助けする'
  );
});

test('fixProperNounMistranslations repairs known name mangling', () => {
  assert.equal(
    fixProperNounMistranslations(
      'Arcch は x86_64(場合によっては AMD64)アーキテクチャのみを' +
        'サポートしています。',
      'Arch only supports the x86_64 (sometimes called amd64) ' +
        'architecture.'
    ),
    'Arch は x86_64(場合によっては amd64)アーキテクチャのみを' +
      'サポートしています。'
  );
  assert.equal(
    fixProperNounMistranslations(
      'Arcix Linuxによってサポートされていません。',
      'They are not supported by Arch Linux.'
    ),
    'Arch Linuxによってサポートされていません。'
  );
  /* No repair when the source never mentioned the name. */
  assert.equal(
    fixProperNounMistranslations('Arcchの話です。', 'A story.'),
    'Arcchの話です。'
  );
});

test('protected names travel plain and re-anchor after translation', () => {
  /* The three ArchWiki segments that broke: an empty <4>
     placeholder dropped the subject, and plain "Arch" came back
     as "Arcch". Now the name travels as plain text, mistrans-
     lations are repaired, and the marker is re-inserted at the
     name's occurrence so distribution keeps the subject. */
  const slots = [
    { kind: 'plain' }, // They
    { kind: 'inline', id: 3 }, // are not supported
    { kind: 'plain' }, // by
    { kind: 'protected', id: 4, original: 'Arch Linux' },
    { kind: 'plain' } // .
  ];
  const fixed = fixProperNounMistranslations(
    'それらはArcch Linuxによってサポートされていません。',
    'They are not supported by Arch Linux.'
  );
  assert.equal(
    insertProtectedMarkers(fixed, slots),
    'それらは<4>によってサポートされていません。'
  );
  const out = distributeMarkedText(
    'それらは<4>によって<3>サポートされていません</3>。', slots);
  const reading = out.order
    .map((i) => (out.results[i] == null ? 'Arch Linux' : out.results[i]))
    .join('');
  assert.equal(
    reading, 'それらはArch Linuxによってサポートされていません。');
  assert.equal(out.results[3], null);

  /* Link whose text contains the protected name: the sentence
     stays readable and the name is not mangled, even when the
     separately translated link text is not found verbatim. */
  const linkSlots = [
    { kind: 'plain' }, // See
    { kind: 'inline', id: 1 }, // Getting involved#Help porting
    { kind: 'protected', id: 2, insideId: 1, original: 'Arch Linux' },
    { kind: 'inline', id: 1 }, // to other architectures
    { kind: 'plain' } // .
  ];
  const linkFixed = fixProperNounMistranslations(
    '他のアーキテクチャへのArcix Linuxの移植については、' +
      '参加方法を参照してください。',
    'See Getting involved#Help porting Arch Linux to other ' +
      'architectures.'
  );
  assert.ok(!linkFixed.includes('Arcix'));
  const linkOut = distributeMarkedText(linkFixed, linkSlots);
  const linkReading = linkOut.order
    .map((i) => (linkOut.results[i] == null
      ? 'Arch Linux' : linkOut.results[i]))
    .join('');
  assert.ok(linkReading.includes('Arch Linux'));
  assert.ok(!linkReading.includes('Arcix'));
  assert.ok(linkReading.includes('参照してください'));
});

test('distributeMarkedTextSource runs standalone in a page', () => {
  /* Regression: the main process serializes this into the page,
     where module scope does not exist. Serializing
     distributeMarkedText alone threw "insertProtectedMarkers is
     not defined" in the page, so every translation failed at
     apply time with the generic failure toast. Evaluate the
     source in an empty context, as the page would. */
  const vm = require('node:vm');
  const fn = vm.runInNewContext(distributeMarkedTextSource(), {});
  assert.equal(typeof fn, 'function');
  const slots = [
    { kind: 'plain' },
    { kind: 'protected', id: 4, original: 'Arch Linux' },
    { kind: 'plain' }
  ];
  const out = fn('それらはArch Linuxによってサポートされていません。', slots);
  assert.equal(out.results[1], null);
  assert.ok(out.results.join('').includes('サポートされていません'));
});

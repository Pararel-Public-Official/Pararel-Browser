'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Summary = require('../src/summary');
const Ai = require('../src/ai');

const PAPER = [
  { text: 'Abstract', heading: true },
  {
    text:
      'The dominant sequence transduction models are based on complex ' +
      'recurrent or convolutional neural networks. In this work we ' +
      'propose the Transformer, a model architecture eschewing ' +
      'recurrence and instead relying entirely on an attention ' +
      'mechanism to draw global dependencies between input and output.'
  },
  {
    text:
      'We propose a new simple network architecture, the Transformer, ' +
      'based solely on attention mechanisms. Experiments on two ' +
      'machine translation tasks show these models to be superior in ' +
      'quality while being more parallelizable and requiring ' +
      'significantly less time to train.'
  },
  {
    text:
      'Our model achieves 28.4 BLEU on the WMT 2014 English-to-German ' +
      'translation task. On the WMT 2014 English-to-French translation ' +
      'task, our model establishes a new single-model state-of-the-art ' +
      'BLEU score of 41.8 after training for 3.5 days on eight GPUs.'
  },
  {
    text:
      'The Transformer generalizes well to other tasks by applying it ' +
      'successfully to English constituency parsing. We show that the ' +
      'Transformer can be trained significantly faster than ' +
      'architectures based on recurrent or convolutional layers.'
  }
];

test('summary: sentence splitting handles English and Japanese', () => {
  assert.deepStrictEqual(
    Summary.splitSentences(
      'Our model achieves 28.4 BLEU on WMT 2014. It was trained ' +
        'for 3.5 days, e.g. on eight GPUs. Results follow.'
    ),
    [
      'Our model achieves 28.4 BLEU on WMT 2014.',
      'It was trained for 3.5 days, e.g. on eight GPUs.',
      'Results follow.'
    ]
  );
  assert.deepStrictEqual(
    Summary.splitSentences('これはテストです。次の文です！本当ですか？はい。'),
    ['これはテストです。', '次の文です！', '本当ですか？', 'はい。']
  );
  assert.deepStrictEqual(Summary.splitSentences(''), []);
  assert.deepStrictEqual(Summary.splitSentences('No punctuation here'), [
    'No punctuation here'
  ]);
});

test('summary: English paper picks spread-out key sentences', () => {
  const res = Summary.summarizeBlocks(PAPER, {
    count: 4,
    title: 'Attention Is All You Need'
  });
  assert.strictEqual(res.sentences.length, 4);
  assert.strictEqual(res.totalSentences, 8);
  const texts = res.sentences.map((s) => s.text);
  /* Document order, verbatim, headings never selected. */
  assert.ok(!texts.includes('Abstract'));
  const orders = res.sentences.map((s) => s.blockIndex);
  assert.deepStrictEqual(orders, [...orders].sort((a, b) => a - b));
  /* Covers proposal and results, not only the first block. */
  assert.ok(texts.some((t) => /Transformer/.test(t)));
  assert.ok(texts.some((t) => /BLEU/.test(t)));
  assert.ok(new Set(orders).size >= 3);
  for (const s of res.sentences) {
    assert.ok(Number.isInteger(s.blockIndex));
    assert.ok(Number.isInteger(s.sentenceIndex));
    assert.ok(s.score > 0);
  }
});

test('summary: Japanese blocks summarize with bigram tokens', () => {
  const res = Summary.summarizeBlocks(
    [
      { text: '概要', heading: true },
      {
        text:
          '本研究では履歴ツリーを持つブラウザを提案する。閲覧の分岐を' +
          '木構造で表すことで、戻る進むでは失われる経路を保持できる。'
      },
      {
        text:
          '実験では論文探しの作業時間を測定した。提案手法を使うと経路の' +
          '再発見にかかる時間が短くなった。'
      },
      { text: '今後の課題は同期と配布である。' }
    ],
    { count: 3 }
  );
  assert.strictEqual(res.sentences.length, 3);
  assert.ok(res.sentences.some((s) => s.text.includes('履歴ツリー')));
  assert.ok(res.sentences.some((s) => s.text.includes('短くなった')));
});

test('summary: count normalisation and locator passthrough', () => {
  assert.strictEqual(Summary.normalizeSummaryCount(8), 8);
  assert.strictEqual(Summary.normalizeSummaryCount(6), 4);
  assert.strictEqual(Summary.normalizeSummaryCount(undefined), 4);
  const res = Summary.summarizeBlocks(
    PAPER.map((b, i) => ({
      ...b,
      page: i + 1,
      x: 10,
      y: 20,
      width: 300,
      height: 40
    })),
    { count: 3, title: 'Attention Is All You Need' }
  );
  for (const s of res.sentences) {
    assert.ok(s.page >= 1);
    assert.strictEqual(s.x, 10);
    assert.strictEqual(s.width, 300);
  }
  assert.deepStrictEqual(Summary.summarizeBlocks([], {}).sentences, []);
  assert.deepStrictEqual(Summary.summarizeText('', {}).sentences, []);
});

test('summary: near duplicates are not both picked', () => {
  const dup =
    'The Transformer architecture uses attention mechanisms for ' +
    'sequence transduction tasks in machine translation systems.';
  const res = Summary.summarizeBlocks(
    [
      { text: dup + ' ' + dup },
      {
        text:
          'Training the model takes significantly less time than ' +
          'recurrent architectures on the same hardware setup.'
      },
      {
        text:
          'The model generalizes to constituency parsing and other ' +
          'structured prediction tasks beyond translation.'
      }
    ],
    { count: 3 }
  );
  assert.strictEqual(
    res.sentences.filter((s) => s.text === dup).length,
    1
  );
});

test('summary: settings defaults and normalisation', () => {
  const d = Ai.defaultSettings();
  assert.strictEqual(d.summaryCount, 4);
  assert.strictEqual(d.summaryShowTranslation, true);
  const n = Ai.normalizeSettings({
    summaryCount: 8,
    summaryShowTranslation: false
  });
  assert.strictEqual(n.summaryCount, 8);
  assert.strictEqual(n.summaryShowTranslation, false);
  const bad = Ai.normalizeSettings({ summaryCount: 6 });
  assert.strictEqual(bad.summaryCount, 4);
});

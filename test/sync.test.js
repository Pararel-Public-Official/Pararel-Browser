'use strict';
const test = require('node:test');
const assert = require('node:assert');
const L = require('../src/logic');
const Sync = require('../src/sync');

test('sync payload: excludes secret, cookies, vault (section tabs sync per section)', () => {
  const data = L.extractSyncData(
    {
      bookmarks: [{ id: 'b1', title: 'A', url: 'https://a.example/' }],
      library: [{ id: 'l1', title: '本', url: 'https://b.example/' }],
      widgets: [{ id: 'w1', type: 'memo', text: 'メモ' }],
      sections: {
        normal: [{ id: 'main', name: 'メイン' }],
        secret: [{ id: 'sec-secret', name: '秘密' }],
        temp: [{ id: 'main', name: 'メイン' }]
      },
      settings: { theme: 'dark' },
      tabs: [{ id: 't1', mode: 'secret' }],
      favicons: { 'https://a.example': { data: 'x' } }
    },
    1000
  );
  const json = JSON.stringify(data);
  assert.ok(!json.includes('sec-secret'));
  assert.ok(!json.includes('favicons'));
  assert.ok(!json.includes('t1'));
  assert.strictEqual(data.bookmarks.length, 1);
  assert.strictEqual(data.updatedAt, 1000);
});

test('sync merge: union by id, newer wins same id and settings', () => {
  const local = L.extractSyncData(
    {
      bookmarks: [{ id: 'b1', title: '旧', url: 'https://a.example/' }],
      settings: { theme: 'dark' },
      sections: { normal: [{ id: 'main', name: 'メイン' }], temp: [] }
    },
    1000
  );
  const remote = L.extractSyncData(
    {
      bookmarks: [
        { id: 'b1', title: '新', url: 'https://a.example/' },
        { id: 'b2', title: '追加', url: 'https://b.example/' }
      ],
      settings: { theme: 'light' },
      sections: { normal: [{ id: 'main', name: 'メイン' }], temp: [] }
    },
    2000
  );
  const merged = L.mergeSyncData(local, remote);
  assert.strictEqual(merged.bookmarks.length, 2);
  assert.strictEqual(merged.bookmarks.find((b) => b.id === 'b1').title, '新');
  assert.strictEqual(merged.settings.theme, 'light');
  // Applying keeps secret sections untouched.
  const state = {
    bookmarks: [],
    library: [],
    widgets: [],
    tileOrder: [],
    sections: {
      normal: [{ id: 'main', name: 'メイン' }],
      secret: [{ id: 'sec-secret', name: '秘密' }],
      temp: [{ id: 'main', name: 'メイン' }]
    },
    activeSection: { normal: 'main', secret: 'sec-secret', temp: 'main' },
    settings: {},
    shortcuts: {},
    searchHistory: []
  };
  L.applySyncData(state, merged);
  assert.strictEqual(state.bookmarks.length, 2);
  assert.strictEqual(state.sections.secret[0].id, 'sec-secret');
});

test('sync crypto: roundtrip, wrong passphrase rejected, no plaintext', () => {
  const data = { bookmarks: [{ id: 'b1', title: '秘密のブックマーク' }] };
  const blob = Sync.encryptSyncData(data, 'correct horse');
  assert.ok(!JSON.stringify(blob).includes('秘密'));
  assert.deepStrictEqual(Sync.decryptSyncData(blob, 'correct horse'), data);
  assert.throws(() => Sync.decryptSyncData(blob, 'wrong'));
  assert.throws(() => Sync.decryptSyncData({ v: 1 }, 'x'));
});

test('sync server URL validation', () => {
  assert.strictEqual(
    Sync.normalizeServerUrl('https://sync.example.com/'),
    'https://sync.example.com'
  );
  assert.strictEqual(
    Sync.normalizeServerUrl('http://127.0.0.1:8787'),
    'http://127.0.0.1:8787'
  );
  assert.strictEqual(Sync.normalizeServerUrl('ftp://x.example'), null);
  assert.strictEqual(
    Sync.normalizeServerUrl('https://user:pass@x.example'),
    null
  );
  assert.strictEqual(Sync.normalizeServerUrl(''), null);
});

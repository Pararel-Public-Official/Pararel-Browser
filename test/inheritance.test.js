'use strict';
const test = require('node:test');
const assert = require('node:assert');
const L = require('../src/logic');

function tabWithTree() {
  const root = L.createNode('paradox://home', 'ホーム', null, 1000);
  const nodes = { [root.id]: root };
  const a = L.addChild(nodes, root.id, 'https://a.example/', 'A', 1001);
  const b = L.addChild(nodes, a.id, 'https://b.example/', 'B', 1002);
  const c = L.addChild(nodes, b.id, 'https://c.example/', 'C', 1003);
  const d = L.addChild(nodes, a.id, 'https://d.example/', 'D', 1004);
  return {
    tab: {
      id: 'tab-1', mode: 'normal', sectionId: 'main', nodes,
      rootId: root.id, currentNodeId: c.id, createdAt: 1000
    },
    root, a, b, c, d
  };
}

test('inheritance: section tree normalisation breaks cycles and orphans', () => {
  const list = [
    { id: 'main', name: 'メイン', parentId: 'x' },
    { id: 'x', name: 'X', parentId: 'y' },
    { id: 'y', name: 'Y', parentId: 'x' },
    { id: 'z', name: 'Z', parentId: 'missing' }
  ];
  L.normalizeSectionList(list);
  assert.strictEqual(list[0].parentId, null);
  assert.strictEqual(list[3].parentId, null);
  const rows = L.sectionTreeRows(list);
  assert.strictEqual(rows.length, 4);
  assert.strictEqual(L.canSetSectionParent(list, 'y', 'x'), false);
  assert.strictEqual(L.canSetSectionParent(list, 'z', 'x'), true);
  assert.strictEqual(L.setSectionParent(list, 'z', 'x'), true);
  assert.deepStrictEqual(
    L.sectionAncestors(list, 'z').map((s) => s.id),
    ['y', 'x']
  );
});

test('inheritance: deleting a parent section keeps children (re-parented)', () => {
  const sections = {
    normal: [
      { id: 'main', name: 'メイン', parentId: null },
      { id: 'parent', name: '親', parentId: 'main' },
      { id: 'child', name: '子', parentId: 'parent' }
    ]
  };
  const tabs = [
    { id: 't1', mode: 'normal', sectionId: 'parent' },
    { id: 't2', mode: 'normal', sectionId: 'child' }
  ];
  const active = { normal: 'child' };
  const removed = L.deleteSection(sections, tabs, active, 'normal', 'parent');
  assert.deepStrictEqual(removed.map((t) => t.id), ['t1']);
  const child = sections.normal.find((s) => s.id === 'child');
  assert.strictEqual(child.parentId, 'main');
  assert.deepStrictEqual(tabs.map((t) => t.id), ['t2']);
});

test('inheritance: tab tree rows and cycle prevention', () => {
  const tabs = [
    { id: 't1', mode: 'normal', sectionId: 'main', parentTabId: null },
    { id: 't2', mode: 'normal', sectionId: 'child', parentTabId: 't1' },
    { id: 't3', mode: 'secret', sectionId: 'main', parentTabId: 't1' }
  ];
  L.normalizeTabs(tabs);
  assert.strictEqual(tabs[2].parentTabId, null);
  assert.deepStrictEqual(
    L.tabTreeRows(tabs.filter((t) => t.mode === 'normal')).map(
      (r) => r.tab.id + ':' + r.depth
    ),
    ['t1:0', 't2:1']
  );
  assert.strictEqual(L.canSetTabParent(tabs, 't1', 't2'), false);
});

test('inheritance: detach moves a subtree, unselected descendants stay', () => {
  const { tab, root, a, b, c, d } = tabWithTree();
  const out = L.detachTreeSelection(tab, [a.id, b.id], {
    homeTitle: 'ホーム'
  });
  assert.ok(out);
  assert.deepStrictEqual(new Set(out.movedIds), new Set([a.id, b.id]));
  assert.strictEqual(out.nodes[a.id].parentId, out.rootId);
  assert.strictEqual(out.nodes[b.id].parentId, a.id);
  assert.ok(!tab.nodes[a.id] && !tab.nodes[b.id]);
  /* C and D were not enclosed: they stay, re-parented upward. */
  assert.strictEqual(tab.nodes[c.id].parentId, root.id);
  assert.strictEqual(tab.nodes[d.id].parentId, root.id);
  assert.strictEqual(tab.currentNodeId, c.id);
  assert.strictEqual(out.anchorId, root.id);
  assert.strictEqual(L.detachTreeSelection(tab, [root.id]), null);
});

test('inheritance: cloned tab is an independent snapshot', () => {
  const { tab } = tabWithTree();
  const settings = { theme: 'dark', nested: { x: 1 } };
  const copy = L.cloneTabForInheritance(tab, {
    sectionId: 'child',
    settings
  });
  assert.notStrictEqual(copy.id, tab.id);
  assert.strictEqual(copy.parentTabId, tab.id);
  assert.strictEqual(copy.sectionId, 'child');
  assert.strictEqual(Object.keys(copy.nodes).length, 5);
  for (const id of Object.keys(copy.nodes)) {
    assert.ok(!tab.nodes[id], 'node ids must be remapped');
  }
  settings.nested.x = 99;
  assert.strictEqual(copy.inheritedSettings.nested.x, 1);
});

function syncState() {
  const { tab, a } = tabWithTree();
  return {
    bookmarks: [],
    library: [],
    widgets: [],
    tileOrder: [],
    sections: {
      normal: [
        { id: 'main', name: 'メイン', parentId: null, syncEnabled: true },
        {
          id: 'research', name: '研究', parentId: 'main',
          syncEnabled: true, cookieGroup: 'research',
          inheritedSettings: { theme: 'dark', apiKey: 'nope' }
        },
        {
          id: 'private', name: '個人', parentId: 'main',
          syncEnabled: false, syncUpdatedAt: 5000
        }
      ],
      secret: [{ id: 'main', name: 'メイン' }],
      temp: [{ id: 'main', name: 'メイン', parentId: null, syncEnabled: true }]
    },
    activeSection: { normal: 'research', temp: 'main' },
    tabs: [
      tab,
      {
        id: 'tab-r', mode: 'normal', sectionId: 'research',
        nodes: tab.nodes, rootId: tab.rootId,
        currentNodeId: a.id, parentTabId: tab.id,
        cookieGroup: 'research'
      },
      {
        id: 'tab-p', mode: 'normal', sectionId: 'private',
        nodes: {}, rootId: 'r', currentNodeId: 'r'
      },
      {
        id: 'tab-s', mode: 'secret', sectionId: 'main',
        nodes: {}, rootId: 'r', currentNodeId: 'r'
      }
    ],
    settings: { theme: 'light' },
    shortcuts: {},
    searchHistory: [],
    teleporters: [
      {
        id: 'tp-on',
        a: { tabId: 'tab-r', mode: 'normal', sectionId: 'research', nodeId: a.id, url: 'https://a.example/', title: 'A' },
        b: { tabId: tab.id, mode: 'normal', sectionId: 'main', nodeId: a.id, url: 'https://a.example/', title: 'A' }
      },
      {
        id: 'tp-off',
        a: { tabId: 'tab-p', mode: 'normal', sectionId: 'private', nodeId: 'n1', url: 'https://secret.example/', title: 'S' },
        b: { tabId: tab.id, mode: 'normal', sectionId: 'main', nodeId: a.id, url: 'https://a.example/', title: 'A' }
      }
    ],
    syncExtras: { futureField: { keep: true } }
  };
}

test('section sync: only ON sections, no cookies/secrets/secret mode', () => {
  const data = L.extractSyncData(syncState(), 10000);
  const json = JSON.stringify(data);
  assert.ok(data.pararelSectionSync.normal.research);
  assert.ok(!data.pararelSectionSync.normal.private);
  assert.ok(!json.includes('tab-p'));
  assert.ok(!json.includes('tab-s'));
  assert.ok(!json.includes('secret.example'));
  assert.ok(!json.includes('cookieGroup'));
  assert.ok(!json.includes('nope'));
  assert.deepStrictEqual(data.teleporters.map((l) => l.id), ['tp-on']);
  assert.deepStrictEqual(data.futureField, { keep: true });
  assert.ok(
    data.sections.normal.some((s) => s.id === 'research' && s.parentId === 'main')
  );
  assert.ok(!data.sections.normal.some((s) => s.id === 'private'));
  assert.deepStrictEqual(data.pararelSectionSync.disabled, [
    { mode: 'normal', id: 'private', updatedAt: 5000 }
  ]);
});

test('section sync: OFF tombstone beats older enabled copy, unknown fields survive', () => {
  const onState = syncState();
  onState.sections.normal.find((s) => s.id === 'private').syncEnabled = true;
  const older = L.extractSyncData(onState, 1000);
  older.futureField = { from: 'older' };
  older.anotherFuture = 1;
  const newer = L.extractSyncData(syncState(), 10000);
  const merged = L.mergeSyncData(newer, older);
  assert.ok(!merged.pararelSectionSync.normal.private);
  assert.ok(!merged.sections.normal.some((s) => s.id === 'private'));
  assert.deepStrictEqual(merged.futureField, { keep: true });
  assert.strictEqual(merged.anotherFuture, 1);
  /* Applying keeps the local OFF section and its tab. */
  const local = syncState();
  L.applySyncData(local, merged);
  const priv = local.sections.normal.find((s) => s.id === 'private');
  assert.strictEqual(priv.syncEnabled, false);
  assert.ok(local.tabs.some((t) => t.id === 'tab-p'));
  assert.ok(local.tabs.some((t) => t.id === 'tab-r'));
  assert.deepStrictEqual(local.syncExtras.futureField, { keep: true });
  assert.strictEqual(local.syncExtras.anotherFuture, 1);
});

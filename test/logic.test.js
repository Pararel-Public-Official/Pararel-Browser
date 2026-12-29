'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const L = require('../src/logic.js');

test('worldline: branching keeps the original future', () => {
  const nodes = {};
  const a = L.createNode('https://a.example/', 'A', null, 1000);
  nodes[a.id] = a;
  const b = L.addChild(nodes, a.id, 'https://b.example/', 'B', 2000);
  const c = L.addChild(nodes, b.id, 'https://c.example/', 'C', 3000);
  // Go back to B and open D instead: C must survive as a branch.
  const d = L.addChild(nodes, b.id, 'https://d.example/', 'D', 4000);
  assert.deepStrictEqual(nodes[b.id].children, [c.id, d.id]);
  assert.strictEqual(L.forwardTarget(nodes, b.id), d.id);
  assert.deepStrictEqual(L.pathTo(nodes, c.id), [a.id, b.id, c.id]);
});

test('branchChildren: main line first, then recent branches', () => {
  const nodes = {};
  const a = L.createNode('https://a.example/', 'A', null, 1000);
  nodes[a.id] = a;
  const b = L.addChild(nodes, a.id, 'https://b.example/', 'B', 2000);
  const c = L.addChild(nodes, a.id, 'https://c.example/', 'C', 3000);
  const d = L.addChild(nodes, a.id, 'https://d.example/', 'D', 4000);
  // D was added last, so it is the main line and leads the menu.
  assert.deepStrictEqual(L.branchChildren(nodes, a.id), [d.id, c.id, b.id]);
  // Re-opening B makes it the main line; the rest stay recent-first.
  b.lastOpenedAt = 9000;
  a.lastChildId = b.id;
  assert.deepStrictEqual(L.branchChildren(nodes, a.id), [b.id, d.id, c.id]);
  // Leaves and unknown nodes have no branches to show.
  assert.deepStrictEqual(L.branchChildren(nodes, b.id), []);
  assert.deepStrictEqual(L.branchChildren(nodes, 'missing'), []);
});

test('backAncestors: nearest first, root last, empty at the root', () => {
  const nodes = {};
  const a = L.createNode('https://a.example/', 'A', null, 1000);
  nodes[a.id] = a;
  const b = L.addChild(nodes, a.id, 'https://b.example/', 'B', 2000);
  const c = L.addChild(nodes, b.id, 'https://c.example/', 'C', 3000);
  const d = L.addChild(nodes, b.id, 'https://d.example/', 'D', 4000);
  // From D the way back is B, then A; C is a sibling branch of D,
  // reached by cascading from B, not part of the ancestor list.
  assert.deepStrictEqual(L.backAncestors(nodes, d.id), [b.id, a.id]);
  assert.deepStrictEqual(L.backAncestors(nodes, c.id), [b.id, a.id]);
  assert.deepStrictEqual(L.backAncestors(nodes, a.id), []);
  assert.deepStrictEqual(L.backAncestors(nodes, 'missing'), []);
});

test('miniTreeColumns: neighbourhood by depth, capped around lineage', () => {
  const nodes = {};
  const root = L.createNode('paradox://home', 'ホーム', null, 1000);
  nodes[root.id] = root;
  const a = L.addChild(nodes, root.id, 'https://a.example/', 'A', 2000);
  const b = L.addChild(nodes, a.id, 'https://b.example/', 'B', 3000);
  const c = L.addChild(nodes, b.id, 'https://c.example/', 'C', 4000);
  const d = L.addChild(nodes, b.id, 'https://d.example/', 'D', 5000);
  const e = L.addChild(nodes, d.id, 'https://e.example/', 'E', 6000);
  const f = L.addChild(nodes, d.id, 'https://f.example/', 'F', 7000);
  const cols = L.miniTreeColumns(nodes, d.id);
  assert.deepStrictEqual(
    cols.map((col) => col.depth),
    [-2, -1, 0, 1]
  );
  assert.deepStrictEqual(cols[0].items, [a.id]); // grandparent
  assert.deepStrictEqual(cols[1].items, [b.id]); // parent
  assert.deepStrictEqual(new Set(cols[2].items), new Set([c.id, d.id]));
  assert.deepStrictEqual(new Set(cols[3].items), new Set([e.id, f.id]));
  // Many siblings: cap keeps the current node visible.
  for (let i = 0; i < 10; i++) {
    L.addChild(nodes, b.id, 'https://s' + i + '.example/', 'S' + i, 8000 + i);
  }
  const capped = L.miniTreeColumns(nodes, d.id, 5);
  const own = capped.find((col) => col.depth === 0);
  assert.strictEqual(own.items.length, 5);
  assert.ok(own.items.includes(d.id));
  assert.strictEqual(own.more, 7);
  assert.deepStrictEqual(L.miniTreeColumns(nodes, 'missing'), []);
});

test('crossNeighbourhood / crossMove: parent, focus, children, siblings', () => {
  const nodes = {};
  const root = L.createNode('paradox://home', 'ホーム', null, 1000);
  nodes[root.id] = root;
  const a = L.addChild(nodes, root.id, 'https://a.example/', 'A', 2000);
  const b = L.addChild(nodes, a.id, 'https://b.example/', 'B', 3000);
  const c = L.addChild(nodes, b.id, 'https://c.example/', 'C', 4000);
  const d = L.addChild(nodes, b.id, 'https://d.example/', 'D', 5000);
  const e = L.addChild(nodes, d.id, 'https://e.example/', 'E', 6000);
  // D is B's main line; C and D are siblings, E is D's child.
  const hood = L.crossNeighbourhood(nodes, d.id);
  assert.strictEqual(hood.parent, b.id);
  assert.strictEqual(hood.focus, d.id);
  assert.deepStrictEqual(hood.children, [e.id]);
  assert.deepStrictEqual(hood.siblings, [d.id, c.id]);
  assert.strictEqual(L.crossNeighbourhood(nodes, 'missing'), null);
  // Root has no parent and is its own only sibling.
  const rootHood = L.crossNeighbourhood(nodes, root.id);
  assert.strictEqual(rootHood.parent, null);
  assert.deepStrictEqual(rootHood.siblings, [root.id]);
  // Arrows: left to parent, right to main-line child.
  assert.strictEqual(L.crossMove(nodes, d.id, 'left'), b.id);
  assert.strictEqual(L.crossMove(nodes, d.id, 'right'), e.id);
  assert.strictEqual(L.crossMove(nodes, root.id, 'left'), root.id);
  assert.strictEqual(L.crossMove(nodes, e.id, 'right'), e.id);
  // Up/down walk the sibling row and wrap around.
  assert.strictEqual(L.crossMove(nodes, d.id, 'down'), c.id);
  assert.strictEqual(L.crossMove(nodes, c.id, 'down'), d.id);
  assert.strictEqual(L.crossMove(nodes, d.id, 'up'), c.id);
  assert.strictEqual(L.crossMove(nodes, a.id, 'down'), a.id);
  assert.strictEqual(L.crossMove(nodes, 'missing', 'left'), 'missing');
  // Vertical cross: up to parent, down to main-line child,
  // left/right walk the sibling row and wrap around.
  assert.strictEqual(L.crossMoveVertical(nodes, d.id, 'up'), b.id);
  assert.strictEqual(L.crossMoveVertical(nodes, d.id, 'down'), e.id);
  assert.strictEqual(L.crossMoveVertical(nodes, root.id, 'up'), root.id);
  assert.strictEqual(L.crossMoveVertical(nodes, e.id, 'down'), e.id);
  assert.strictEqual(L.crossMoveVertical(nodes, d.id, 'right'), c.id);
  assert.strictEqual(L.crossMoveVertical(nodes, c.id, 'right'), d.id);
  assert.strictEqual(L.crossMoveVertical(nodes, d.id, 'left'), c.id);
  assert.strictEqual(L.crossMoveVertical(nodes, a.id, 'right'), a.id);
  assert.strictEqual(L.crossMoveVertical(nodes, 'missing', 'up'), 'missing');
  // Cascade-Layout H&C: down to parent (ancestors extend
  // downward), up to main-line child, left/right siblings.
  assert.strictEqual(L.crossMoveCascadeLayout(nodes, d.id, 'down'), b.id);
  assert.strictEqual(L.crossMoveCascadeLayout(nodes, d.id, 'up'), e.id);
  assert.strictEqual(L.crossMoveCascadeLayout(nodes, root.id, 'down'), root.id);
  assert.strictEqual(L.crossMoveCascadeLayout(nodes, e.id, 'up'), e.id);
  assert.strictEqual(L.crossMoveCascadeLayout(nodes, d.id, 'right'), c.id);
  assert.strictEqual(L.crossMoveCascadeLayout(nodes, c.id, 'right'), d.id);
  assert.strictEqual(L.crossMoveCascadeLayout(nodes, d.id, 'left'), c.id);
  assert.strictEqual(L.crossMoveCascadeLayout(nodes, a.id, 'right'), a.id);
  assert.strictEqual(L.crossMoveCascadeLayout(nodes, 'missing', 'down'), 'missing');
  // Tree-view H&C mini tree: left to parent (ancestors on
  // the left), right to main-line child (children on the
  // right), up/down walk the sibling column and wrap.
  assert.strictEqual(L.crossMoveTreeView(nodes, d.id, 'left'), b.id);
  assert.strictEqual(L.crossMoveTreeView(nodes, d.id, 'right'), e.id);
  assert.strictEqual(L.crossMoveTreeView(nodes, root.id, 'left'), root.id);
  assert.strictEqual(L.crossMoveTreeView(nodes, e.id, 'right'), e.id);
  assert.strictEqual(L.crossMoveTreeView(nodes, d.id, 'down'), c.id);
  assert.strictEqual(L.crossMoveTreeView(nodes, c.id, 'down'), d.id);
  assert.strictEqual(L.crossMoveTreeView(nodes, d.id, 'up'), c.id);
  assert.strictEqual(L.crossMoveTreeView(nodes, a.id, 'down'), a.id);
  assert.strictEqual(L.crossMoveTreeView(nodes, 'missing', 'left'), 'missing');
});

test('treeViewRelatives: uncles and nephews for T-VH&C', () => {
  const nodes = {};
  const gp = L.createNode('https://gp.example/', 'GP', null, 1000);
  nodes[gp.id] = gp;
  const unclePrev = L.addChild(nodes, gp.id, 'https://up.example/', 'UP', 2000);
  const uncleNext = L.addChild(nodes, gp.id, 'https://un.example/', 'UN', 3000);
  const parent = L.addChild(nodes, gp.id, 'https://p.example/', 'P', 4000);
  gp.lastChildId = unclePrev.id; // sibling order: UP, P, UN
  const prevSib = L.addChild(nodes, parent.id, 'https://ps.example/', 'PS', 5000);
  const nextSib = L.addChild(nodes, parent.id, 'https://ns.example/', 'NS', 6000);
  const focus = L.addChild(nodes, parent.id, 'https://f.example/', 'F', 7000);
  parent.lastChildId = prevSib.id; // sibling order: PS, F, NS
  const nephewPrev = L.addChild(nodes, prevSib.id, 'https://np.example/', 'NP', 8000);
  const nephewNext = L.addChild(nodes, nextSib.id, 'https://nn.example/', 'NN', 9000);
  L.addChild(nodes, focus.id, 'https://kid.example/', 'KID', 10000);

  const rel = L.treeViewRelatives(nodes, focus.id);
  assert.strictEqual(rel.unclePrev, unclePrev.id);
  assert.strictEqual(rel.uncleNext, uncleNext.id);
  assert.deepStrictEqual(rel.nephewPrev, {
    sibling: prevSib.id,
    child: nephewPrev.id
  });
  assert.deepStrictEqual(rel.nephewNext, {
    sibling: nextSib.id,
    child: nephewNext.id
  });
  // Arrow keys reach them through the tree: left to the
  // parent, then up/down to an uncle; up/down to a sibling,
  // then right to that sibling's child (the nephew).
  const atParent = L.crossMoveTreeView(nodes, focus.id, 'left');
  assert.strictEqual(atParent, parent.id);
  assert.strictEqual(L.crossMoveTreeView(nodes, atParent, 'up'), unclePrev.id);
  assert.strictEqual(L.crossMoveTreeView(nodes, atParent, 'down'), uncleNext.id);
  const atPrevSib = L.crossMoveTreeView(nodes, focus.id, 'up');
  assert.strictEqual(atPrevSib, prevSib.id);
  assert.strictEqual(
    L.crossMoveTreeView(nodes, atPrevSib, 'right'),
    nephewPrev.id
  );
  const atNextSib = L.crossMoveTreeView(nodes, focus.id, 'down');
  assert.strictEqual(atNextSib, nextSib.id);
  assert.strictEqual(
    L.crossMoveTreeView(nodes, atNextSib, 'right'),
    nephewNext.id
  );
  // No parent / no siblings: no relatives, no crash.
  assert.deepStrictEqual(L.treeViewRelatives(nodes, gp.id), {
    unclePrev: null,
    uncleNext: null,
    nephewPrev: null,
    nephewNext: null
  });
  assert.deepStrictEqual(L.treeViewRelatives(nodes, 'missing'), {
    unclePrev: null,
    uncleNext: null,
    nephewPrev: null,
    nephewNext: null
  });
});

test('gravityLayout / crossMoveGravity: orbit by relation closeness', () => {
  const nodes = {};
  const root = L.createNode('https://root.example/', 'ROOT', null, 1000);
  nodes[root.id] = root;
  const gp = L.addChild(nodes, root.id, 'https://gp.example/', 'GP', 2000);
  const unclePrev = L.addChild(nodes, gp.id, 'https://up.example/', 'UP', 3000);
  const uncleNext = L.addChild(nodes, gp.id, 'https://un.example/', 'UN', 4000);
  const parent = L.addChild(nodes, gp.id, 'https://p.example/', 'P', 5000);
  gp.lastChildId = unclePrev.id; // sibling order: UP, P, UN
  const prevSib = L.addChild(nodes, parent.id, 'https://ps.example/', 'PS', 6000);
  const nextSib = L.addChild(nodes, parent.id, 'https://ns.example/', 'NS', 7000);
  const focus = L.addChild(nodes, parent.id, 'https://f.example/', 'F', 8000);
  parent.lastChildId = prevSib.id; // sibling order: PS, F, NS
  const nephewPrev = L.addChild(nodes, prevSib.id, 'https://np.example/', 'NP', 9000);
  const kid = L.addChild(nodes, focus.id, 'https://kid.example/', 'KID', 10000);
  const kid2 = L.addChild(nodes, focus.id, 'https://kid2.example/', 'KID2', 11000);
  focus.lastChildId = kid.id;

  const layout = L.gravityLayout(nodes, focus.id);
  const byId = new Map(layout.map((e) => [e.id, e]));
  assert.strictEqual(layout[0].id, focus.id);
  assert.strictEqual(layout[0].relation, 'focus');
  assert.strictEqual(byId.get(parent.id).relation, 'parent');
  assert.strictEqual(byId.get(kid.id).relation, 'child');
  assert.strictEqual(byId.get(prevSib.id).relation, 'sibling');
  assert.strictEqual(byId.get(gp.id).relation, 'grandparent');
  assert.strictEqual(byId.get(unclePrev.id).relation, 'uncle');
  assert.strictEqual(byId.get(nephewPrev.id).relation, 'nephew');
  // Near relations sit closer to the centre than far ones.
  const dist = (id) => Math.hypot(byId.get(id).dx, byId.get(id).dy);
  assert.ok(dist(parent.id) < dist(gp.id));
  assert.ok(dist(kid.id) < dist(unclePrev.id));
  // No two chips overlap.
  for (let i = 0; i < layout.length; i++)
    for (let j = i + 1; j < layout.length; j++)
      assert.ok(
        Math.abs(layout[i].dx - layout[j].dx) >= 190 ||
          Math.abs(layout[i].dy - layout[j].dy) >= 56,
        'overlap: ' + layout[i].relation + ' / ' + layout[j].relation
      );
  // Arrows: left to parent (not the farther grandparent),
  // right to a child, down to the next sibling.
  assert.strictEqual(L.crossMoveGravity(nodes, focus.id, 'left'), parent.id);
  assert.ok([kid.id, kid2.id].includes(
    L.crossMoveGravity(nodes, focus.id, 'right')
  ));
  assert.strictEqual(L.crossMoveGravity(nodes, focus.id, 'down'), nextSib.id);
  assert.strictEqual(L.crossMoveGravity(nodes, 'missing', 'left'), 'missing');
  assert.deepStrictEqual(L.gravityLayout(nodes, 'missing'), []);
});

test('searchUrl: engines, custom template, fallback', () => {
  assert.equal(
    L.searchUrl('duckduckgo', '', 'a b'),
    'https://duckduckgo.com/?q=a%20b'
  );
  assert.equal(
    L.searchUrl('google', '', 'x'),
    'https://www.google.com/search?q=x'
  );
  assert.equal(
    L.searchUrl('yahoo-jp', '', 'x'),
    'https://search.yahoo.co.jp/search?p=x'
  );
  assert.equal(
    L.searchUrl('custom', 'https://example.com/s?q=%s&lang=ja', 'a b'),
    'https://example.com/s?q=a%20b&lang=ja'
  );
  assert.equal(
    L.searchUrl('custom', 'https://example.com/s?q=', 'x'),
    'https://example.com/s?q=x'
  );
  assert.equal(
    L.searchUrl('custom', 'not a url', 'x'),
    'https://duckduckgo.com/?q=x'
  );
  assert.equal(L.searchEngineById('nope').id, 'duckduckgo');
  assert.equal(L.searchEngineById('brave').suggest, null);
  assert.ok(L.looksLikeUrl('example.com/path'));
  assert.ok(!L.looksLikeUrl('検索 語句'));
});

test('worldline prune: old unopened branch removed, current path and pinned kept', () => {
  const now = 100 * L.DAY_MS;
  const nodes = {};
  const a = L.createNode('https://a.example/', 'A', null, now - 10 * L.DAY_MS);
  nodes[a.id] = a;
  const old = L.addChild(
    nodes,
    a.id,
    'https://old.example/',
    'Old',
    now - 10 * L.DAY_MS
  );
  const pinned = L.addChild(
    nodes,
    a.id,
    'https://pin.example/',
    'Pin',
    now - 10 * L.DAY_MS
  );
  pinned.pinned = true;
  const cur = L.addChild(nodes, a.id, 'https://cur.example/', 'Cur', now);
  const removed = L.pruneWorldline(nodes, cur.id, now);
  assert.ok(removed.includes(old.id));
  assert.ok(nodes[pinned.id], 'pinned node kept');
  assert.ok(nodes[a.id], 'ancestor of current kept');
  assert.ok(nodes[cur.id]);
});

test('worldline prune: node with children is not temporary', () => {
  const now = 100 * L.DAY_MS;
  const old = now - 30 * L.DAY_MS;
  const nodes = {};
  const root = L.createNode('paradox://home', 'ホーム', null, old);
  nodes[root.id] = root;
  const branch = L.addChild(nodes, root.id, 'https://b.example/', 'B', old);
  const leaf = L.addChild(nodes, branch.id, 'https://l.example/', 'L', old);
  const side = L.addChild(nodes, root.id, 'https://s.example/', 'S', old);
  const cur = L.addChild(nodes, root.id, 'https://cur.example/', 'Cur', now);
  const removed = L.pruneWorldline(nodes, cur.id, now);
  assert.ok(nodes[branch.id], 'branch point kept despite age');
  assert.ok(!removed.includes(branch.id));
  assert.ok(removed.includes(leaf.id), 'expired leaf under it removed');
  assert.ok(removed.includes(side.id), 'expired side leaf removed');
  assert.ok(nodes[cur.id]);
});

test('worldline prune: last opened node and main-line leaf are kept', () => {
  const now = 100 * L.DAY_MS;
  const old = now - 30 * L.DAY_MS;
  const nodes = {};
  const root = L.createNode('paradox://home', 'ホーム', null, old);
  nodes[root.id] = root;
  const a = L.addChild(nodes, root.id, 'https://a.example/', 'A', old);
  const mainLeaf = L.addChild(
    nodes,
    a.id,
    'https://m.example/',
    'M',
    old + 1000
  );
  const sideLeaf = L.addChild(
    nodes,
    a.id,
    'https://x.example/',
    'X',
    old + 2000
  );
  // Forward from A leads to mainLeaf (last opened child); sideLeaf is
  // a plain expired leaf. Current node is A (most recently opened).
  a.lastChildId = mainLeaf.id;
  a.lastOpenedAt = now - 10 * L.DAY_MS;
  assert.strictEqual(L.lastOpenedNodeId(nodes), a.id);
  assert.deepStrictEqual(L.mainlineIds(nodes, root.id), [
    root.id,
    a.id,
    mainLeaf.id
  ]);
  const removed = L.pruneWorldline(nodes, a.id, now);
  assert.ok(nodes[a.id], 'last opened / current kept');
  assert.ok(nodes[mainLeaf.id], 'main-line leaf kept despite age');
  assert.ok(removed.includes(sideLeaf.id), 'plain expired leaf removed');
  // Opening another node moves the "last opened" protection.
  sideLeaf && assert.ok(!nodes[sideLeaf.id]);
});

test('worldline prune: permanent and custom retention', () => {
  const now = 100 * L.DAY_MS;
  const old = now - 30 * L.DAY_MS;
  const nodes = {};
  const root = L.createNode('paradox://home', 'ホーム', null, old);
  nodes[root.id] = root;
  const perm = L.addChild(nodes, root.id, 'https://p.example/', 'P', old);
  perm.permanent = true;
  const custom = L.addChild(nodes, root.id, 'https://c.example/', 'C', old);
  custom.retentionDays = 10;
  custom.retentionSetAt = now - 5 * L.DAY_MS; // 5 days left
  const short = L.addChild(nodes, root.id, 'https://s.example/', 'S', old);
  short.retentionDays = 1;
  short.retentionSetAt = now - 5 * L.DAY_MS; // already past
  const cur = L.addChild(nodes, root.id, 'https://cur.example/', 'Cur', now);
  assert.strictEqual(L.nodeExpiry(perm), null);
  assert.strictEqual(L.nodeExpiry(custom), now + 5 * L.DAY_MS);
  const removed = L.pruneWorldline(nodes, cur.id, now);
  assert.ok(nodes[perm.id], 'permanent leaf kept');
  assert.ok(nodes[custom.id], 'custom retention not yet expired');
  assert.ok(removed.includes(short.id), 'custom retention expired');
  // Reverting permanent back to a period makes it expirable again.
  perm.permanent = false;
  perm.retentionDays = 3;
  perm.retentionSetAt = now - 10 * L.DAY_MS;
  const removed2 = L.pruneWorldline(nodes, cur.id, now);
  assert.ok(removed2.includes(perm.id));
});

test('expiry: 0 days is next midnight, n days is n*24h', () => {
  const base = new Date(2026, 11, 17, 15, 30, 0).getTime();
  const zero = new Date(L.expiryForDays(0, base));
  assert.strictEqual(zero.getDate(), 18);
  assert.strictEqual(zero.getHours(), 0);
  assert.strictEqual(L.expiryForDays(3, base), base + 3 * L.DAY_MS);
  assert.strictEqual(L.expiryForDays(30, base), base + 30 * L.DAY_MS);
});

test('pickModeTab: switching modes never moves a tab between modes', () => {
  const tabs = [
    { id: 'n1', mode: 'normal', sectionId: 'main' },
    { id: 'n2', mode: 'normal', sectionId: 'sub' },
    { id: 't1', mode: 'temp', sectionId: 'main' }
  ];
  // Remembered tab of the target mode wins.
  assert.strictEqual(L.pickModeTab(tabs, 'normal', 'main', 'n2').id, 'n2');
  // A remembered id from another mode is ignored, not adopted:
  // switching to temp shows the temp tab, switching to secret (no
  // tabs) returns null so a fresh secret tab is created instead of
  // dragging the open normal tab along.
  assert.strictEqual(L.pickModeTab(tabs, 'temp', 'main', 'n1').id, 't1');
  assert.strictEqual(L.pickModeTab(tabs, 'secret', 'main', 'n1'), null);
  // Fallbacks: active section first, then any tab of the mode.
  assert.strictEqual(L.pickModeTab(tabs, 'normal', 'sub', null).id, 'n2');
  assert.strictEqual(L.pickModeTab(tabs, 'normal', 'missing', null).id, 'n1');
  // Modes of the tabs themselves are untouched.
  assert.deepStrictEqual(
    tabs.map((t) => t.mode),
    ['normal', 'normal', 'temp']
  );
});

test('search AND/OR over fields', () => {
  const fields = [
    '世界線ブラウザ',
    'https://example.com/worldline',
    '分岐の検証メモ'
  ];
  assert.ok(L.searchMatch('世界線 検証', fields, 'AND'));
  assert.ok(!L.searchMatch('世界線 存在しない', fields, 'AND'));
  assert.ok(L.searchMatch('世界線 存在しない', fields, 'OR'));
  assert.ok(!L.searchMatch('', fields, 'AND'));
});

test('formatRemaining', () => {
  const now = 1000000000000;
  assert.strictEqual(L.formatRemaining(now + 3 * L.DAY_MS, now), '残り3日');
  assert.strictEqual(L.formatRemaining(now - 1, now), '期限切れ');
});

test('worldline: back at the root is a no-op and creates nothing', () => {
  const nodes = {};
  const root = L.createNode('paradox://home', 'ホーム', null, 1000);
  nodes[root.id] = root;
  const a = L.addChild(nodes, root.id, 'https://a.example/', 'A', 2000);
  assert.strictEqual(L.backTarget(nodes, a.id), root.id);
  // Pressing back repeatedly at the first (root) node: always null,
  // and the tree must not grow.
  for (let i = 0; i < 10; i++) {
    assert.strictEqual(L.backTarget(nodes, root.id), null);
  }
  assert.deepStrictEqual(Object.keys(nodes).sort(), [a.id, root.id].sort());
  assert.deepStrictEqual(nodes[root.id].children, [a.id]);
  assert.strictEqual(L.backTarget(nodes, 'missing'), null);
});

test('truncateText / shortUrlLabel keep panel text short', () => {
  assert.strictEqual(L.truncateText('短い', 10), '短い');
  assert.strictEqual(L.truncateText('あ'.repeat(30), 10).length, 10);
  assert.ok(L.truncateText('あ'.repeat(30), 10).endsWith('…'));
  assert.strictEqual(L.shortUrlLabel('https://example.com/'), 'example.com');
  assert.ok(
    L.shortUrlLabel('https://example.com/' + 'x'.repeat(80)).length <= 28
  );
  // Percent-encoded Japanese titles collapse to host + short path,
  // never raw %E3%81%82-style text.
  const wiki =
    'https://ja.wikipedia.org/wiki/' + encodeURIComponent('大阪の陣');
  assert.strictEqual(L.shortUrlLabel(wiki, 26), 'ja.wikipedia.org/wiki/…');
  assert.ok(!L.shortUrlLabel(wiki, 26).includes('%'));
  assert.strictEqual(
    L.shortUrlLabel('https://example.com/docs/page', 28),
    'example.com/docs/page'
  );
});

test('navDecision: worldline jump stays in the same tab/node', () => {
  const cur = 'https://a.example/';
  // Jump from the worldline panel to another node in the same tab:
  // arriving at the expected target (even via redirect) only updates.
  assert.strictEqual(
    L.navDecision({
      currentUrl: cur,
      url: 'https://b.example/',
      expectedUrl: 'https://b.example/'
    }),
    'update'
  );
  assert.strictEqual(
    L.navDecision({
      currentUrl: cur,
      url: 'https://b.example/final',
      expectedUrl: 'https://b.example/',
      redirect: true
    }),
    'update'
  );
  // Hash-only changes never create nodes.
  assert.strictEqual(
    L.navDecision({ currentUrl: cur, url: cur + '#x', inPage: true }),
    'update'
  );
  // Background page navigating while current node is home: ignored,
  // so going back to the root cannot multiply nodes/tabs.
  assert.strictEqual(
    L.navDecision({ currentUrl: 'paradox://home', url: 'https://a.example/' }),
    'ignore'
  );
  // A genuine link click branches.
  assert.strictEqual(
    L.navDecision({ currentUrl: cur, url: 'https://c.example/' }),
    'branch'
  );
});

test('navDecision: every page move is recorded', () => {
  const yt = 'https://www.youtube.com/watch?v=aaa';
  // Login flow: clicking log in 302s through accounts.google.com and
  // back. The first event seen is already a redirect target; it must
  // branch so the YouTube page stays as the parent for back.
  assert.strictEqual(
    L.navDecision({
      currentUrl: yt,
      url: 'https://accounts.google.com/signin',
      redirect: true
    }),
    'branch'
  );
  // The rest of that redirect chain continues the just-recorded node.
  assert.strictEqual(
    L.navDecision({
      currentUrl: 'https://accounts.google.com/signin',
      url: 'https://www.youtube.com/',
      redirect: true,
      chainFresh: true
    }),
    'update'
  );
  // Once settled, another redirect (session expiry -> login) is a
  // new move and is recorded too.
  assert.strictEqual(
    L.navDecision({
      currentUrl: yt,
      url: 'https://accounts.google.com/signin',
      redirect: true,
      chainFresh: false
    }),
    'branch'
  );
  // SPA move to the next video (query change) is recorded; a hash
  // change on the same video is not.
  assert.strictEqual(
    L.navDecision({
      currentUrl: yt,
      url: 'https://www.youtube.com/watch?v=bbb',
      inPage: true
    }),
    'branch'
  );
  assert.strictEqual(
    L.navDecision({ currentUrl: yt, url: yt + '#t=30', inPage: true }),
    'update'
  );
  // Reload of the same URL updates in place.
  assert.strictEqual(L.navDecision({ currentUrl: yt, url: yt }), 'update');
  // Our own load is pending but the user clicked elsewhere first:
  // record the real move instead of swallowing it as our jump.
  assert.strictEqual(
    L.navDecision({
      currentUrl: yt,
      url: 'https://elsewhere.example/',
      expectedUrl: 'https://expected.example/'
    }),
    'branch'
  );
  // Form submit to the same path then redirect home: recorded.
  assert.strictEqual(
    L.navDecision({
      currentUrl: 'https://example.com/login',
      url: 'https://example.com/',
      redirect: true
    }),
    'branch'
  );
});

test('suggestMatches: ranking, dedupe, secret-mode history exclusion', () => {
  const items = [
    { kind: 'history', title: 'Wikipedia', url: 'https://ja.wikipedia.org/' },
    { kind: 'bookmark', title: 'Wikipedia', url: 'https://ja.wikipedia.org/' },
    {
      kind: 'library',
      title: '大坂の陣 - Wikipedia',
      url: 'https://ja.wikipedia.org/wiki/x',
      sub: '歴史'
    },
    { kind: 'history', title: 'ArchWiki', url: 'https://wiki.archlinux.jp/' },
    { kind: 'bookmark', title: 'Example', url: 'https://example.com/wiki' }
  ];
  const all = L.suggestMatches('wiki', items, { includeHistory: true });
  assert.strictEqual(
    all[0].kind,
    'bookmark',
    'title-prefix bookmark wins and dedupes the history copy'
  );
  assert.strictEqual(
    all.filter((i) => i.url === 'https://ja.wikipedia.org/').length,
    1
  );
  assert.ok(all.some((i) => i.kind === 'history'));
  const secret = L.suggestMatches('wiki', items, { includeHistory: false });
  assert.ok(
    secret.every((i) => i.kind !== 'history'),
    'no history-derived suggestions in secret mode'
  );
  assert.deepStrictEqual(L.suggestMatches('', items, {}), []);
  assert.deepStrictEqual(L.suggestMatches('zzz', items, {}), []);
});

test('deleteSection: tabs are deleted with it, main is undeletable', () => {
  const sections = {
    normal: [
      { id: 'main', name: 'メイン' },
      { id: 'sec-a', name: '調査' }
    ],
    temp: [
      { id: 'main', name: 'メイン' },
      { id: 'sec-a', name: '一時用' }
    ]
  };
  const tabs = [
    { id: 't1', mode: 'normal', sectionId: 'sec-a' },
    { id: 't2', mode: 'normal', sectionId: 'main' },
    { id: 't3', mode: 'temp', sectionId: 'sec-a' },
    { id: 't4', mode: 'normal', sectionId: 'sec-a' }
  ];
  const activeSection = { normal: 'sec-a', temp: 'main' };
  assert.strictEqual(
    L.deleteSection(sections, tabs, activeSection, 'normal', 'main'),
    null,
    'main cannot be deleted'
  );
  assert.strictEqual(sections.normal.length, 2);
  const removed = L.deleteSection(
    sections,
    tabs,
    activeSection,
    'normal',
    'sec-a'
  );
  assert.deepStrictEqual(
    removed.map((t) => t.id),
    ['t1', 't4'],
    'tabs inside are removed and handed back for view/partition cleanup'
  );
  assert.deepStrictEqual(
    sections.normal.map((s) => s.id),
    ['main']
  );
  assert.deepStrictEqual(
    tabs.map((t) => t.id),
    ['t2', 't3'],
    'main tabs and same-id section in another mode are untouched'
  );
  assert.strictEqual(
    activeSection.normal,
    'main',
    'active section falls back to main'
  );
  assert.strictEqual(
    L.deleteSection(sections, tabs, activeSection, 'normal', 'sec-a'),
    null,
    'already gone'
  );
});

test('autoSectionName: smallest unused セクションN from 2', () => {
  assert.strictEqual(
    L.autoSectionName([{ id: 'main', name: 'メイン' }]),
    'セクション2'
  );
  assert.strictEqual(
    L.autoSectionName([
      { id: 'main', name: 'メイン' },
      { id: 'a', name: 'セクション2' },
      { id: 'b', name: 'セクション3' }
    ]),
    'セクション4'
  );
  assert.strictEqual(
    L.autoSectionName([
      { id: 'main', name: 'メイン' },
      { id: 'a', name: '調査' },
      { id: 'b', name: 'セクション3' }
    ]),
    'セクション2'
  );
});
test('evalExpression: calculator arithmetic without eval', () => {
  assert.strictEqual(L.evalExpression('1+2*3'), 7);
  assert.strictEqual(L.evalExpression('(1+2)*3'), 9);
  assert.strictEqual(L.evalExpression('10÷4'), 2.5);
  assert.strictEqual(L.evalExpression('2×-3'), -6);
  assert.strictEqual(L.evalExpression('0.1+0.2'), 0.3);
  assert.strictEqual(L.evalExpression('10%3'), 1);
  assert.strictEqual(L.evalExpression(''), null);
  assert.strictEqual(L.evalExpression('1+'), null);
  assert.strictEqual(L.evalExpression('alert(1)'), null);
  assert.strictEqual(L.evalExpression('1/0'), null);
  assert.strictEqual(L.evalExpression('(1+2'), null);
});

test('deleteNodeOnly: children re-parent, tree stays intact', () => {
  const root = L.createNode('paradox://home', 'ホーム', null, 1000);
  const nodes = { [root.id]: root };
  const a = L.addChild(nodes, root.id, 'https://a.example/', 'A', 2000);
  const b = L.addChild(nodes, a.id, 'https://b.example/', 'B', 3000);
  const c = L.addChild(nodes, a.id, 'https://c.example/', 'C', 4000);
  assert.strictEqual(
    L.deleteNodeOnly(nodes, root.id),
    false,
    'root cannot be deleted'
  );
  assert.strictEqual(L.deleteNodeOnly(nodes, a.id), true);
  assert.strictEqual(nodes[a.id], undefined);
  assert.deepStrictEqual(
    root.children,
    [b.id, c.id],
    "children take the deleted node's place"
  );
  assert.strictEqual(nodes[b.id].parentId, root.id);
  assert.strictEqual(nodes[c.id].parentId, root.id);
  assert.deepStrictEqual(L.pathTo(nodes, c.id), [root.id, c.id]);
});

test('deleteSubtree: whole branch goes, siblings stay', () => {
  const root = L.createNode('paradox://home', 'ホーム', null, 1000);
  const nodes = { [root.id]: root };
  const a = L.addChild(nodes, root.id, 'https://a.example/', 'A', 2000);
  const b = L.addChild(nodes, a.id, 'https://b.example/', 'B', 3000);
  const d = L.addChild(nodes, root.id, 'https://d.example/', 'D', 4000);
  assert.strictEqual(L.deleteSubtree(nodes, a.id), true);
  assert.strictEqual(nodes[a.id], undefined);
  assert.strictEqual(nodes[b.id], undefined);
  assert.deepStrictEqual(root.children, [d.id]);
  assert.strictEqual(root.lastChildId, d.id);
});

test('clearTreeHistory: period filter, root/current survive', () => {
  const root = L.createNode('paradox://home', 'ホーム', null, 1000);
  const nodes = { [root.id]: root };
  const old = L.addChild(nodes, root.id, 'https://old.example/', 'old', 2000);
  const mid = L.addChild(nodes, old.id, 'https://mid.example/', 'mid', 9000);
  const cur = L.addChild(nodes, mid.id, 'https://cur.example/', 'cur', 9500);
  const removed = L.clearTreeHistory(nodes, root.id, cur.id, 5000);
  assert.deepStrictEqual(
    removed.sort(),
    [mid.id].sort(),
    'only nodes opened in the period go'
  );
  assert.ok(nodes[old.id], 'older node stays');
  assert.strictEqual(
    nodes[cur.id].parentId,
    old.id,
    'current node re-parented upward'
  );
  const removedAll = L.clearTreeHistory(nodes, root.id, cur.id, 0);
  assert.deepStrictEqual(removedAll, [old.id]);
  assert.deepStrictEqual(
    Object.keys(nodes).sort(),
    [root.id, cur.id].sort(),
    'root and current survive all-period'
  );
  assert.strictEqual(nodes[cur.id].parentId, root.id);
});

test('shortcutAction: standard browser set', () => {
  const k = (key, mods) => L.shortcutAction({ key, ...(mods || {}) });
  assert.strictEqual(k('t', { control: true }), 'new-tab');
  assert.strictEqual(k('T', { control: true, shift: true }), 'restore-tab');
  assert.strictEqual(k('w', { control: true }), 'close-tab');
  assert.strictEqual(k('Tab', { control: true }), 'next-tab');
  assert.strictEqual(k('Tab', { control: true, shift: true }), 'prev-tab');
  assert.strictEqual(k('1', { control: true }), 'tab-1');
  assert.strictEqual(k('9', { control: true }), 'tab-9');
  assert.strictEqual(k('l', { control: true }), 'address');
  assert.strictEqual(k('r', { control: true }), 'reload');
  assert.strictEqual(k('F5'), 'reload');
  assert.strictEqual(k('d', { control: true }), 'bookmark');
  assert.strictEqual(k('ArrowLeft', { alt: true }), 'back');
  assert.strictEqual(k('ArrowRight', { alt: true }), 'forward');
  assert.strictEqual(k('f', { control: true }), 'find');
  assert.strictEqual(k('+', { control: true, shift: true }), 'zoom-in');
  assert.strictEqual(k('-', { control: true }), 'zoom-out');
  assert.strictEqual(k('0', { control: true }), 'zoom-reset');
  assert.strictEqual(k('N', { control: true, shift: true }), 'secret-tab');
  assert.strictEqual(k('t'), null, 'plain typing is not a shortcut');
  assert.strictEqual(k('Tab'), 'cross-toggle', 'H&C opens on Tab');
  assert.strictEqual(
    k('Tab', { shift: true }),
    null,
    'Shift+Tab stays focus traversal'
  );
  assert.strictEqual(k('a', { control: true }), null);
});

test('shortcutAction: custom bindings, conflict, aliases', () => {
  const custom = { 'new-tab': 'ctrl+y', find: '' };
  assert.strictEqual(
    L.shortcutAction({ key: 'y', control: true }, custom),
    'new-tab'
  );
  assert.strictEqual(
    L.shortcutAction({ key: 't', control: true }, custom),
    null,
    'old combo no longer fires'
  );
  assert.strictEqual(
    L.shortcutAction({ key: 'f', control: true }, custom),
    null,
    'unbound action does not fire'
  );
  assert.strictEqual(
    L.shortcutAction({ key: 'F5' }, custom),
    'reload',
    'F5 alias'
  );
  assert.strictEqual(
    L.shortcutAction({ key: 'k', control: true }, custom),
    'address'
  );
  assert.strictEqual(
    L.shortcutConflict(custom, 'bookmark', 'ctrl+y'),
    'new-tab'
  );
  assert.strictEqual(
    L.shortcutConflict(custom, 'new-tab', 'ctrl+y'),
    null,
    'own combo is not a conflict'
  );
  assert.strictEqual(
    L.comboFromInput({ key: 'T', control: true, shift: true }),
    'ctrl+shift+t'
  );
  assert.strictEqual(
    L.comboFromInput({ key: 'Shift', shift: true }),
    null,
    'bare modifier'
  );
  assert.strictEqual(L.shortcutLabel('ctrl+shift+t'), 'Ctrl+Shift+T');
  assert.strictEqual(
    L.effectiveShortcuts({ bogus: 'ctrl+z', find: 'ctrl+g' }).find,
    'ctrl+g'
  );
  /* cross-toggle is changeable / unbindable like the rest. */
  assert.strictEqual(
    L.shortcutAction(
      { key: 'h', control: true, shift: true },
      { 'cross-toggle': 'ctrl+shift+h' }
    ),
    'cross-toggle'
  );
  assert.strictEqual(
    L.shortcutAction({ key: 'Tab' }, { 'cross-toggle': 'ctrl+shift+h' }),
    null,
    'rebound: Tab no longer opens H&C'
  );
  assert.strictEqual(
    L.shortcutAction({ key: 'Tab' }, { 'cross-toggle': '' }),
    null,
    'unbound: Tab is plain focus traversal again'
  );
  assert.strictEqual(
    L.shortcutConflict({}, 'new-tab', 'tab'),
    'cross-toggle',
    'Tab conflicts with the H&C default'
  );
  assert.strictEqual(L.isPlainShortcutCombo('tab'), true);
  assert.strictEqual(L.isPlainShortcutCombo('shift+tab'), true);
  assert.strictEqual(L.isPlainShortcutCombo('ctrl+shift+h'), false);
  assert.strictEqual(L.isPlainShortcutCombo('alt+h'), false);
  assert.strictEqual(L.isPlainShortcutCombo(''), false);
});

test('crossKeyRoute: popup keys from page / overlay focus', () => {
  const open = (key, mods, overrides) =>
    L.crossKeyRoute({ key, ...(mods || {}) }, overrides, true);
  const closed = (key, mods, overrides) =>
    L.crossKeyRoute({ key, ...(mods || {}) }, overrides, false);
  /* Open: plain arrows / Enter / Escape are modal, Tab closes.
     This routing is shared by page views and the overlay
     views, so Gravity / T-VH&C keys work wherever focus sits. */
  assert.strictEqual(open('ArrowLeft'), 'cross-left');
  assert.strictEqual(open('ArrowRight'), 'cross-right');
  assert.strictEqual(open('ArrowUp'), 'cross-up');
  assert.strictEqual(open('ArrowDown'), 'cross-down');
  assert.strictEqual(open('Enter'), 'cross-enter');
  assert.strictEqual(open('Escape'), 'cross-escape');
  assert.strictEqual(open('Tab'), 'cross-toggle');
  /* Tab still closes when cross-toggle is rebound / unbound,
     unless Tab itself was bound to another action. */
  assert.strictEqual(
    open('Tab', null, { 'cross-toggle': 'ctrl+shift+h' }),
    'cross-toggle'
  );
  assert.strictEqual(open('Tab', null, { 'cross-toggle': '' }), 'cross-toggle');
  assert.strictEqual(
    open('Tab', null, { 'cross-toggle': '', 'new-tab': 'tab' }),
    'new-tab'
  );
  /* Modified arrows are not popup keys (Alt+Left is Back). */
  assert.strictEqual(open('ArrowLeft', { alt: true }), 'back');
  assert.strictEqual(open('ArrowLeft', { shift: true }), null);
  assert.strictEqual(open('t', { control: true }), 'new-tab');
  /* Closed: only real bindings are claimed; arrows / Enter /
     Escape keep their normal job in pages, panels and menus,
     and plain Tab is the cross-toggle that opens the popup. */
  assert.strictEqual(closed('Tab'), 'cross-toggle');
  assert.strictEqual(closed('ArrowLeft'), null);
  assert.strictEqual(closed('ArrowDown'), null);
  assert.strictEqual(closed('Enter'), null);
  assert.strictEqual(closed('Escape'), null);
  assert.strictEqual(closed('Tab', null, { 'cross-toggle': '' }), null);
  assert.strictEqual(
    closed('h', { control: true, shift: true }, {
      'cross-toggle': 'ctrl+shift+h'
    }),
    'cross-toggle'
  );
  assert.strictEqual(L.crossKeyRoute(null, null, true), null);
  assert.strictEqual(L.crossKeyRoute({}, null, false), null);
});

test('tile order: normalise drops stale, appends new, keeps order', () => {
  assert.deepStrictEqual(
    L.normalizeTileOrder(['b', 'gone', 'a', 'b'], ['a', 'b', 'c']),
    ['b', 'a', 'c']
  );
  assert.deepStrictEqual(L.normalizeTileOrder(null, ['x', 'y']), ['x', 'y']);
  assert.deepStrictEqual(L.normalizeTileOrder(['x'], []), []);
});

test('seeded LINE tile: retired web.line.me bookmark is removed', () => {
  const bookmarks = [
    { id: 'line', title: 'LINE', url: 'https://web.line.me/' },
    { id: 'line-http', title: 'LINE', url: 'http://web.line.me/chat' },
    { id: 'discord', title: 'Discord', url: 'https://discord.com/app' },
    { id: 'line-site', title: 'LINE', url: 'https://line.me/ja/' },
    { id: 'broken', title: 'broken', url: 'not a url' }
  ];
  assert.deepStrictEqual(
    L.removeSeededLineBookmarks(bookmarks).map((b) => b.id),
    ['discord', 'line-site', 'broken']
  );
  assert.deepStrictEqual(L.removeSeededLineBookmarks(null), []);
});

test('tile order: move before/after a target tile', () => {
  const order = ['a', 'b', 'c', 'd'];
  assert.deepStrictEqual(L.moveTileOrder(order, 'a', 'c', true), [
    'b',
    'c',
    'a',
    'd'
  ]);
  assert.deepStrictEqual(L.moveTileOrder(order, 'd', 'b', false), [
    'a',
    'd',
    'b',
    'c'
  ]);
  assert.deepStrictEqual(L.moveTileOrder(order, 'b', 'b', true), order);
  assert.deepStrictEqual(L.moveTileOrder(order, 'zz', 'b', true), order);
  assert.deepStrictEqual(order, ['a', 'b', 'c', 'd'], 'input not mutated');
});

test('splash: only the first launch of the day', () => {
  const morning = new Date(2026, 11, 20, 8, 0, 0);
  const night = new Date(2026, 11, 20, 23, 59, 0);
  const nextDay = new Date(2026, 11, 21, 0, 1, 0);
  assert.strictEqual(L.dateKeyLocal(morning), '2026-12-20');
  assert.strictEqual(L.shouldShowSplash(null, morning), true);
  assert.strictEqual(L.shouldShowSplash('2026-12-19', morning), true);
  assert.strictEqual(L.shouldShowSplash('2026-12-20', night), false);
  assert.strictEqual(L.shouldShowSplash('2026-12-20', nextDay), true);
});

test('identity: Chromium browser naming, no Electron or Chrome brand', () => {
  const id = L.browserIdentity('linux', '156.0.8078.157', '1.0.1');
  assert.ok(id.userAgent.includes('Chrome/156.0.8078.157'));
  assert.ok(id.userAgent.includes('X11; Linux x86_64'));
  assert.ok(!/Electron/i.test(id.userAgent));
  assert.deepStrictEqual(id.brands, [
    { brand: 'Chromium', version: '156' },
    { brand: 'ParadoX', version: '1' }
  ]);
  assert.deepStrictEqual(id.fullVersionList, [
    { brand: 'Chromium', version: '156.0.8078.157' },
    { brand: 'ParadoX', version: '1.0.1' }
  ]);
  assert.strictEqual(id.platform, 'Linux');
  assert.strictEqual(id.mobile, false);
  const win = L.browserIdentity('win32', '140.0.0.0', '2.3.4');
  assert.ok(win.userAgent.includes('Windows NT 10.0; Win64; x64'));
  assert.strictEqual(win.platform, 'Windows');
  assert.deepStrictEqual(win.brands[1], { brand: 'ParadoX', version: '2' });
  for (const b of [...id.brands, ...id.fullVersionList]) {
    assert.notStrictEqual(b.brand, 'Google Chrome');
  }
});

test('identity: client hints gain ParadoX, keep Chromium entries', () => {
  const id = L.browserIdentity('linux', '156.0.8078.157', '1.0.1');
  const out = L.applyClientHints(
    {
      'sec-ch-ua': '"Not:A-Brand";v="8", "Chromium";v="156"',
      'Sec-CH-UA-Full-Version-List':
        '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.157"',
      'sec-ch-ua-platform': '"Linux"',
      'sec-ch-ua-mobile': '?0',
      'user-agent': id.userAgent
    },
    id
  );
  assert.strictEqual(
    out['sec-ch-ua'],
    '"Not:A-Brand";v="8", "Chromium";v="156", "ParadoX";v="1"'
  );
  assert.strictEqual(
    out['Sec-CH-UA-Full-Version-List'],
    '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.157", ' +
      '"ParadoX";v="1.0.1"'
  );
  assert.strictEqual(out['sec-ch-ua-platform'], '"Linux"');
  assert.strictEqual(out['sec-ch-ua-mobile'], '?0');
  assert.strictEqual(out['user-agent'], id.userAgent);
  // Electron sends no hints at all: https gains the low-entropy
  // set a Chromium browser sends, http gains nothing.
  assert.deepStrictEqual(L.applyClientHints({}, id, 'http://a.example/'), {});
  assert.deepStrictEqual(L.applyClientHints({}, id, 'https://a.example/'), {
    'sec-ch-ua': '"Chromium";v="156", "ParadoX";v="1"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Linux"'
  });
  // Already-branded -> unchanged (no duplicate ParadoX entry).
  const again = L.applyClientHints(out, id, 'https://a.example/');
  assert.strictEqual(again['sec-ch-ua'], out['sec-ch-ua']);
});

test('google accounts hosts get the plain Electron UA, others do not', () => {
  const id = L.browserIdentity('linux', '156.0.8078.157', '1.0.1');
  const eua = L.electronUserAgent('linux', '156.0.8078.157', '45.8.1', '1.0.1');
  assert.strictEqual(
    eua,
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) ParadoX/1.0.1 Chrome/156.0.8078.157 ' +
      'Electron/45.8.1 Safari/537.36'
  );
  assert.ok(
    L.electronUserAgent('win32', '156.0.0.0', '45.0.0', '1.0.1').includes(
      '(Windows NT 10.0; Win64; x64)'
    )
  );
  // Accounts hosts: Electron UA. Everywhere else: browser identity.
  assert.strictEqual(
    L.userAgentForUrl(
      'https://accounts.google.com/v3/signin/identifier',
      id,
      eua
    ),
    eua
  );
  assert.strictEqual(
    L.userAgentForUrl('https://accounts.youtube.com/accounts/SetSID', id, eua),
    eua
  );
  assert.strictEqual(
    L.userAgentForUrl('https://www.google.com/', id, eua),
    id.userAgent
  );
  assert.strictEqual(
    L.userAgentForUrl('https://www.dmm.co.jp/', id, eua),
    id.userAgent
  );
  assert.strictEqual(
    L.userAgentForUrl('https://accounts.google.com.evil.example/', id, eua),
    id.userAgent
  );
  // No Client Hints processing on accounts hosts: headers pass
  // through untouched, nothing added.
  assert.deepStrictEqual(
    L.applyClientHints({}, id, 'https://accounts.google.com/'),
    {}
  );
  assert.deepStrictEqual(
    L.applyClientHints(
      { 'sec-ch-ua': '"Chromium";v="156"' },
      id,
      'https://accounts.youtube.com/'
    ),
    { 'sec-ch-ua': '"Chromium";v="156"' }
  );
});

test('google sign-in url detection for the UA switch', () => {
  assert.strictEqual(
    L.isGoogleSignInUrl(
      'https://accounts.google.com/v3/signin/rejected?client_id=x'
    ),
    true
  );
  assert.strictEqual(
    L.isGoogleSignInUrl(
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=x'
    ),
    true
  );
  assert.strictEqual(
    L.isGoogleSignInUrl('https://accounts.youtube.com/accounts/SetSID'),
    true
  );
  assert.strictEqual(L.isGoogleSignInUrl('https://www.google.com/'), false);
  assert.strictEqual(
    L.isGoogleSignInUrl('https://accounts.google.com.evil.example/'),
    false
  );
  assert.strictEqual(L.isGoogleSignInUrl('paradox://home'), false);
  assert.strictEqual(L.isGoogleSignInUrl(''), false);
  assert.strictEqual(L.isGoogleSignInUrl(null), false);
});

test('section partitions: main keeps legacy, sections separate', () => {
  // Migration: main section = the partition it always had.
  assert.strictEqual(
    L.partitionForTab({ id: 't1', mode: 'normal', sectionId: 'main' }),
    'persist:paradox-normal'
  );
  assert.strictEqual(
    L.partitionForTab({ id: 't1', mode: 'normal' }),
    'persist:paradox-normal'
  );
  assert.strictEqual(
    L.partitionForTab({ id: 't1', mode: 'secret', sectionId: 'main' }),
    'persist:paradox-secret'
  );
  // Other sections get their own storage, per mode.
  assert.strictEqual(
    L.partitionForTab({ id: 't1', mode: 'normal', sectionId: 'sec-abc' }),
    'persist:paradox-normal-sec-sec-abc'
  );
  assert.strictEqual(
    L.partitionForTab({ id: 't1', mode: 'secret', sectionId: 'sec-abc' }),
    'persist:paradox-secret-sec-sec-abc'
  );
  assert.notStrictEqual(
    L.sectionPartition('normal', 'sec-a'),
    L.sectionPartition('normal', 'sec-b')
  );
  // Temp stays per-tab regardless of section.
  assert.strictEqual(
    L.partitionForTab({ id: 'tab-1', mode: 'temp', sectionId: 'sec-abc' }),
    'persist:paradox-temp-tab-1'
  );
  assert.strictEqual(L.sectionPartition('temp', 'sec-abc'), null);
  // Crafted ids cannot smuggle separators into partition names.
  const evil = L.partitionForTab({
    id: 't',
    mode: 'normal',
    sectionId: '../evil'
  });
  assert.ok(!evil.includes('/') && !evil.includes('..'));
  // Validation for the clear-browsing-data IPC.
  for (const ok of [
    'persist:paradox-normal',
    'persist:paradox-normal-sec-sec-abc',
    'persist:paradox-temp-tab-1',
    'persist:paradox-secret',
    'persist:paradox-secret-sec-sec-abc',
    // Legacy in-memory secret names stay valid for clearing.
    'paradox-secret',
    'paradox-secret-sec-sec-abc'
  ]) {
    assert.strictEqual(L.isParadoxPartition(ok), true, ok);
  }
  for (const ng of [
    'persist:other',
    'paradox-normal',
    'persist:paradox-normal-sec-../x',
    '',
    null,
    42
  ]) {
    assert.strictEqual(L.isParadoxPartition(ng), false, String(ng));
  }
  // Cookie groups: same group shares, different groups isolate.
  assert.strictEqual(L.cookieGroupOf({ id: 'sec-a' }), 'sec-a');
  assert.strictEqual(
    L.cookieGroupOf({ id: 'sec-a', cookieGroup: 'sec-b' }),
    'sec-b'
  );
  assert.strictEqual(
    L.partitionForTab({
      id: 't',
      mode: 'normal',
      sectionId: 'sec-a',
      cookieGroup: 'sec-b'
    }),
    L.partitionForTab({ id: 't', mode: 'normal', sectionId: 'sec-b' })
  );
  // Grouped with main = the legacy partition.
  assert.strictEqual(
    L.partitionForTab({
      id: 't',
      mode: 'normal',
      sectionId: 'sec-a',
      cookieGroup: 'main'
    }),
    'persist:paradox-normal'
  );
  assert.strictEqual(
    L.partitionForTab({
      id: 't',
      mode: 'secret',
      sectionId: 'sec-a',
      cookieGroup: 'main'
    }),
    'persist:paradox-secret'
  );
  // Secret groups are persistent (extensions load there) and
  // separate from normal groups; site data is wiped on close.
  assert.strictEqual(
    L.partitionForTab({
      id: 't',
      mode: 'secret',
      sectionId: 'sec-a',
      cookieGroup: 'sec-b'
    }),
    'persist:paradox-secret-sec-sec-b'
  );
  // Temp ignores groups: still per-tab.
  assert.strictEqual(
    L.partitionForTab({
      id: 'tab-1',
      mode: 'temp',
      sectionId: 'sec-a',
      cookieGroup: 'main'
    }),
    'persist:paradox-temp-tab-1'
  );
});

test('tree flatten: collapse hides descendants and counts them', () => {
  const nodes = {};
  const root = L.createNode('paradox://home', 'ホーム', null, 1000);
  nodes[root.id] = root;
  const a = L.addChild(nodes, root.id, 'https://a.example/', 'A', 2000);
  const b = L.addChild(nodes, a.id, 'https://b.example/', 'B', 3000);
  L.addChild(nodes, b.id, 'https://c.example/', 'C', 4000);
  const side = L.addChild(nodes, root.id, 'https://s.example/', 'S', 5000);
  const all = L.flattenTree(nodes, root.id, new Set());
  assert.deepStrictEqual(
    all.map((r) => r.depth),
    [0, 1, 2, 3, 1]
  );
  assert.ok(all[1].hasChildren && !all[4].hasChildren);
  const folded = L.flattenTree(nodes, root.id, new Set([a.id]));
  assert.deepStrictEqual(
    folded.map((r) => r.id),
    [root.id, a.id, side.id]
  );
  assert.strictEqual(folded[1].collapsed, true);
  assert.strictEqual(folded[1].hiddenCount, 2);
  // Dangling / cyclic data does not hang or crash.
  nodes[side.id].children.push('missing', root.id);
  assert.ok(L.flattenTree(nodes, root.id, []).length >= 3);
});

test('opened time label: today, this year, older', () => {
  const now = new Date(2026, 11, 21, 22, 10).getTime();
  assert.strictEqual(
    L.formatOpenedTime(new Date(2026, 11, 21, 14, 2).getTime(), now),
    '14:02'
  );
  assert.strictEqual(
    L.formatOpenedTime(new Date(2026, 11, 20, 9, 5).getTime(), now),
    '12/20 09:05'
  );
  assert.strictEqual(
    L.formatOpenedTime(new Date(2025, 0, 3, 9, 5).getTime(), now),
    '2025/1/3'
  );
  assert.strictEqual(L.formatOpenedTime(0, now), '');
});

test('favicon cache: origin, candidate order, pruning caps', () => {
  assert.strictEqual(
    L.originOfUrl('https://example.com/a?b=1'),
    'https://example.com'
  );
  assert.strictEqual(L.originOfUrl('paradox://home'), null);
  assert.strictEqual(L.originOfUrl('data:text/html,x'), null);
  assert.deepStrictEqual(
    L.orderFaviconUrls([
      'https://example.com/favicon.ico',
      'javascript:alert(1)',
      'https://example.com/icon.png',
      'https://example.com/icon.png',
      'https://example.com/icon.svg'
    ]),
    [
      'https://example.com/icon.svg',
      'https://example.com/icon.png',
      'https://example.com/favicon.ico'
    ]
  );
  /* Declared icons are scraped from the page head for shortcut
     tiles of unvisited sites: svg first, then larger pngs
     (apple-touch counts as 180), then ico; non-icons ignored. */
  assert.deepStrictEqual(
    L.parseFaviconLinks(
      '<link rel="stylesheet" href="/x.css">' +
        '<link rel="icon" sizes="16x16" href="/small.png">' +
        '<link rel="apple-touch-icon" href="/touch.png">' +
        '<link rel="shortcut icon" href="favicon.ico">' +
        '<link rel="icon" type="image/svg+xml" href="/icon.svg">' +
        '<link rel="icon" href="javascript:alert(1)">',
      'https://example.com/dir/page'
    ),
    [
      'https://example.com/icon.svg',
      'https://example.com/touch.png',
      'https://example.com/small.png',
      'https://example.com/dir/favicon.ico'
    ]
  );
  assert.deepStrictEqual(L.parseFaviconLinks('', 'https://example.com/'), []);
  const cache = {
    'https://old.example': {
      data: 'data:image/png;base64,AAAA',
      updatedAt: 1,
      lastUsedAt: 1
    },
    'https://new.example': {
      data: 'data:image/png;base64,BBBB',
      updatedAt: 9,
      lastUsedAt: 9
    },
    'https://none.example': { data: null, updatedAt: 5, lastUsedAt: 5 },
    'not-an-origin': { data: 'data:image/png;base64,CCCC' },
    'https://bad.example': { data: 'https://evil.example/x.png' },
    'https://huge.example': {
      data: 'data:image/png;base64,' + 'A'.repeat(200 * 1024),
      updatedAt: 10,
      lastUsedAt: 10
    }
  };
  L.pruneFaviconCache(cache, { maxEntries: 2, maxChars: 1000 });
  // Malformed/oversized dropped, then least-recently-used evicted.
  assert.deepStrictEqual(Object.keys(cache).sort(), [
    'https://new.example',
    'https://none.example'
  ]);
  const big = {};
  for (let i = 0; i < 5; i++) {
    big['https://s' + i + '.example'] = {
      data: 'data:image/png;base64,' + 'A'.repeat(400),
      updatedAt: i,
      lastUsedAt: i
    };
  }
  L.pruneFaviconCache(big, { maxEntries: 200, maxChars: 1000 });
  assert.ok(Object.keys(big).length <= 2);
  assert.ok(big['https://s4.example'], 'most recent kept');
});

test('downloads: mode is derived from the partition', () => {
  assert.strictEqual(
    L.downloadModeForPartition('persist:paradox-normal'),
    'normal'
  );
  assert.strictEqual(
    L.downloadModeForPartition('persist:paradox-normal-sec-work'),
    'normal'
  );
  assert.strictEqual(
    L.downloadModeForPartition('persist:paradox-secret'),
    'secret'
  );
  assert.strictEqual(L.downloadModeForPartition('paradox-secret'), 'secret');
  assert.strictEqual(
    L.downloadModeForPartition('persist:paradox-secret-sec-work'),
    'secret'
  );
  assert.strictEqual(
    L.downloadModeForPartition('persist:paradox-temp-t1'),
    'temp'
  );
});

test('downloads: filename cannot escape the chosen folder', () => {
  assert.strictEqual(L.sanitizeDownloadFilename('../../etc/passwd'), 'passwd');
  assert.strictEqual(
    L.sanitizeDownloadFilename('..\\..\\evil.exe'),
    'evil.exe'
  );
  assert.strictEqual(L.sanitizeDownloadFilename(''), 'download');
  assert.strictEqual(L.sanitizeDownloadFilename('...'), 'download');
  assert.strictEqual(L.sanitizeDownloadFilename('a<b>c:d.txt'), 'a_b_c_d.txt');
  assert.strictEqual(L.sanitizeDownloadFilename('report.pdf'), 'report.pdf');
});

test('downloads: existing names are never overwritten', () => {
  assert.strictEqual(L.uniqueDownloadFilename('file.txt', []), 'file.txt');
  assert.strictEqual(
    L.uniqueDownloadFilename('file.txt', ['file.txt']),
    'file (1).txt'
  );
  assert.strictEqual(
    L.uniqueDownloadFilename('file.txt', ['FILE.TXT', 'file (1).txt']),
    'file (2).txt'
  );
  assert.strictEqual(
    L.uniqueDownloadFilename('archive', ['archive']),
    'archive (1)'
  );
  assert.strictEqual(
    L.uniqueDownloadFilename('.hidden', ['hidden']),
    'hidden (1)'
  );
});

test('teleporter: create, normalize, resolve by id then URL', () => {
  const a = { tabId: 't1', mode: 'normal', sectionId: 'main', nodeId: 'n1', url: 'https://a.example/', title: 'A' };
  const b = { tabId: 't2', mode: 'normal', sectionId: 'research', nodeId: 'n2', url: 'https://b.example/', title: 'B' };
  const link = L.createTeleporter(a, b, '引用つながり', '#22c55e', 1000);
  assert.strictEqual(link.name, '引用つながり');
  assert.strictEqual(link.color, '#22c55e');
  assert.strictEqual(L.createTeleporter(a, b, '', 'red').color, L.TELEPORTER_COLORS[0]);
  assert.deepStrictEqual(L.normalizeTeleporters([link, link, null, { id: 'x' }]).length, 1);

  const entries = [
    { ...a, lastOpenedAt: 10 },
    { ...b, lastOpenedAt: 20 }
  ];
  let portals = L.teleportersForNode([link], 't1', 'n1', entries);
  assert.strictEqual(portals.length, 1);
  assert.strictEqual(portals[0].dormant, false);
  assert.strictEqual(portals[0].resolved.nodeId, 'n2');
  assert.strictEqual(portals[0].via, 'id');

  /* Far node deleted: dormant, link kept. */
  portals = L.teleportersForNode([link], 't1', 'n1', [entries[0]]);
  assert.strictEqual(portals[0].dormant, true);
  assert.strictEqual(portals[0].resolved, null);

  /* Same URL reappears as a new node: reconnect to newest. */
  const reopened = [
    entries[0],
    { tabId: 't9', mode: 'normal', sectionId: 'main', nodeId: 'n7', url: b.url, title: 'B2', lastOpenedAt: 30 },
    { tabId: 't8', mode: 'normal', sectionId: 'main', nodeId: 'n8', url: b.url, title: 'B3', lastOpenedAt: 40 }
  ];
  portals = L.teleportersForNode([link], 't1', 'n1', reopened);
  assert.strictEqual(portals[0].dormant, false);
  assert.strictEqual(portals[0].via, 'url');
  assert.strictEqual(portals[0].resolved.nodeId, 'n8');

  /* Same node id in a restored tab reconnects by id. */
  portals = L.teleportersForNode([link], 't1', 'n1', [
    entries[0],
    { ...b, tabId: 't-restored', lastOpenedAt: 50 }
  ]);
  assert.strictEqual(portals[0].via, 'id');
  assert.strictEqual(portals[0].resolved.tabId, 't-restored');
});

test('teleporter: sync carries normal-normal links only', () => {
  const mk = (id, modeA, modeB) =>
    L.createTeleporter(
      { tabId: 't1', mode: modeA, sectionId: 'main', nodeId: 'n1', url: 'https://a.example/', title: 'A' },
      { tabId: 't2', mode: modeB, sectionId: 'main', nodeId: 'n2', url: 'https://b.example/', title: 'B' },
      id,
      '#8b5cf6',
      1000
    );
  const normal = mk('normal', 'normal', 'normal');
  const secret = mk('secret', 'normal', 'secret');
  const temp = mk('temp', 'temp', 'normal');
  const data = L.extractSyncData({ teleporters: [normal, secret, temp] }, 2000);
  assert.deepStrictEqual(data.teleporters.map((l) => l.id), [normal.id]);

  const merged = L.mergeSyncData(
    { updatedAt: 10, teleporters: [normal] },
    { updatedAt: 20, teleporters: [{ ...normal, name: 'renamed' }] }
  );
  assert.strictEqual(merged.teleporters.length, 1);
  assert.strictEqual(merged.teleporters[0].name, 'renamed');

  const state = { teleporters: [secret] };
  L.applySyncData(state, data);
  assert.deepStrictEqual(
    state.teleporters.map((l) => l.id).sort(),
    [normal.id, secret.id].sort()
  );
});

test('teleporter: shortcut default is Alt+T and rebindable', () => {
  assert.strictEqual(L.DEFAULT_SHORTCUTS['teleporter-link'], 'alt+t');
  assert.strictEqual(
    L.shortcutAction({ key: 't', alt: true }, {}),
    'teleporter-link'
  );
  assert.strictEqual(
    L.shortcutAction({ key: 't', alt: true }, { 'teleporter-link': '' }),
    null
  );
});

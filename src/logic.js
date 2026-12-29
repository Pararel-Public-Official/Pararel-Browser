'use strict';
/* Shared pure logic: worldline tree, expiry, search. Used by the renderer
   (window.ParadoxLogic) and by node tests (module.exports). */

const logicI18n =
  typeof window !== 'undefined' && window.PararelI18n
    ? window.PararelI18n
    : require('./i18n');
const logicTr = (key, params) => logicI18n.t(key, params);

const DAY_MS = 24 * 60 * 60 * 1000;
const WORLDLINE_RETENTION_MS = 3 * DAY_MS;

function uid(prefix) {
  return (
    (prefix || 'id') +
    '-' +
    Date.now().toString(36) +
    '-' +
    Math.random().toString(36).slice(2, 9)
  );
}

/* Retention days -> expiry timestamp.
   0 = today only (next local midnight). n>0 = now + n days. */
function expiryForDays(days, now) {
  const t = now instanceof Date ? now.getTime() : now || Date.now();
  const d = Math.max(0, Math.floor(Number(days) || 0));
  if (d === 0) {
    const dt = new Date(t);
    dt.setHours(24, 0, 0, 0);
    return dt.getTime();
  }
  return t + d * DAY_MS;
}

function createNode(url, title, parentId, now) {
  const t = now || Date.now();
  return {
    id: uid('node'),
    url: url || 'paradox://home',
    title: title || '',
    parentId: parentId || null,
    children: [],
    lastChildId: null,
    pinned: false,
    /* Retention overrides set from the worldline panel badge:
       permanent = never expires; retentionDays = keep this many days
       (0 = today only) instead of the default; retentionSetAt = when
       the override was chosen, so the countdown runs from then. */
    permanent: false,
    retentionDays: null,
    retentionSetAt: null,
    createdAt: t,
    lastOpenedAt: t
  };
}

/* Add a child node under parentId. Returns the new node. */
function addChild(nodes, parentId, url, title, now) {
  const node = createNode(url, title, parentId, now);
  nodes[node.id] = node;
  const parent = nodes[parentId];
  if (parent) {
    parent.children.push(node.id);
    parent.lastChildId = node.id;
  }
  return node;
}

/* Ids on the path from the root down to nodeId (inclusive). */
function pathTo(nodes, nodeId) {
  const path = [];
  let cur = nodes[nodeId];
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    path.unshift(cur.id);
    cur = cur.parentId ? nodes[cur.parentId] : null;
  }
  return path;
}

function subtreeIds(nodes, rootId) {
  const out = [];
  const stack = [rootId];
  const seen = new Set();
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id) || !nodes[id]) continue;
    seen.add(id);
    out.push(id);
    for (const c of nodes[id].children) stack.push(c);
  }
  return out;
}

/* The node most recently opened in this tab (max lastOpenedAt). */
function lastOpenedNodeId(nodes) {
  let best = null;
  let bestAt = -1;
  for (const id of Object.keys(nodes)) {
    const at = nodes[id].lastOpenedAt || nodes[id].createdAt || 0;
    if (at > bestAt) {
      bestAt = at;
      best = id;
    }
  }
  return best;
}

/* The "main line": from the root, always following the child that was
   opened last (lastChildId). Its leaf is where forward navigation
   leads, so it is not treated as temporary either. */
function mainlineIds(nodes, rootId) {
  const out = [];
  const seen = new Set();
  let cur = nodes[rootId];
  if (!cur) {
    // Fall back to the parentless node.
    cur = Object.values(nodes).find((n) => !n.parentId) || null;
  }
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur.id);
    cur = cur.lastChildId ? nodes[cur.lastChildId] : null;
  }
  return out;
}

/* Expiry timestamp for a node, or null when it never expires.
   A per-node retentionDays override counts from when it was set (or
   from the last open, whichever is later); 0 means today only. */
function nodeExpiry(node, retentionMs) {
  if (!node || node.permanent) return null;
  const retention = retentionMs == null ? WORLDLINE_RETENTION_MS : retentionMs;
  const base = Math.max(
    node.lastOpenedAt || node.createdAt || 0,
    node.retentionSetAt || 0
  );
  if (node.retentionDays != null) {
    return expiryForDays(node.retentionDays, base);
  }
  return base + retention;
}

/* Nodes that are not "temporary": they never expire and show no
   remaining-days badge. That is any node with children (a branch
   point), the most recently opened node, the main line, the path to
   the current node, pinned nodes and permanent nodes. Only a leaf
   outside all of those can expire. */
function protectedIds(nodes, currentId) {
  const keep = new Set(pathTo(nodes, currentId));
  const rootId = keep.size ? [...keep][0] : null;
  for (const id of mainlineIds(nodes, rootId)) keep.add(id);
  const last = lastOpenedNodeId(nodes);
  if (last) for (const a of pathTo(nodes, last)) keep.add(a);
  for (const id of Object.keys(nodes)) {
    const node = nodes[id];
    const hasChildren = (node.children || []).some((c) => nodes[c]);
    if (hasChildren || node.pinned || node.permanent) {
      for (const a of pathTo(nodes, id)) keep.add(a);
    }
  }
  return keep;
}

/* Prune expired worldline leaves. Protected nodes (see protectedIds)
   are kept regardless of age; a branch point whose leaves expire in
   this pass stays until a later pass finds it childless and expired.
   Returns the list of removed node ids. */
function pruneWorldline(nodes, currentId, now, retentionMs) {
  const t = now || Date.now();
  const keep = protectedIds(nodes, currentId);
  const removed = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of Object.keys(nodes)) {
      const node = nodes[id];
      if (!node || keep.has(id)) continue;
      if ((node.children || []).some((c) => nodes[c])) continue; // leaf only
      const expiry = nodeExpiry(node, retentionMs);
      if (expiry != null && t > expiry) {
        const parent = node.parentId ? nodes[node.parentId] : null;
        if (parent) {
          parent.children = parent.children.filter((c) => c !== id);
          if (parent.lastChildId === id) {
            parent.lastChildId = parent.children.length
              ? parent.children[parent.children.length - 1]
              : null;
          }
        }
        delete nodes[id];
        removed.push(id);
        changed = true;
      }
    }
  }
  return removed;
}

/* Back target: the parent node, or null at the root. Pressing back at
   the root must be a no-op (it used to be able to multiply nodes via
   stray navigation events from the still-loaded background page). */
function backTarget(nodes, nodeId) {
  const node = nodes[nodeId];
  if (!node || !node.parentId || !nodes[node.parentId]) return null;
  return node.parentId;
}

/* Ancestors of a node, nearest first (parent, grandparent, …,
   root): the order the back-hover menu lists the way back.
   Hovering one of them cascades into that ancestor's children,
   which is how a sibling branch further up is reached. */
function backAncestors(nodes, nodeId) {
  if (!nodes[nodeId]) return [];
  return pathTo(nodes, nodeId).slice(0, -1).reverse();
}

/* Columns for the mini tree around the current node, left to
   right by depth: grandparent, parent (with its siblings),
   current (with its siblings), children, grandchildren. Each
   column is capped, centred on the lineage node so the path
   through the middle always stays visible; `more` counts what
   the cap hid. Empty columns are dropped, except the current
   node's own. */
function miniTreeColumns(nodes, nodeId, cap) {
  const cur = nodes[nodeId];
  if (!cur) return [];
  const limit = Math.max(1, Math.floor(cap) || 7);
  const centred = (items, focusId) => {
    const live = items.filter((id) => nodes[id]);
    if (live.length <= limit) return { items: live, more: 0 };
    const at = Math.max(0, live.indexOf(focusId));
    let start = Math.min(
      Math.max(0, at - Math.floor(limit / 2)),
      live.length - limit
    );
    return {
      items: live.slice(start, start + limit),
      more: live.length - limit
    };
  };
  const siblingsOf = (node) => {
    const parent = node.parentId ? nodes[node.parentId] : null;
    return parent ? branchChildren(nodes, parent.id) : [node.id];
  };
  const parent = cur.parentId ? nodes[cur.parentId] : null;
  const grandparent = parent && parent.parentId ? nodes[parent.parentId] : null;
  const columns = [];
  if (grandparent) {
    columns.push({ depth: -2, ...centred([grandparent.id], grandparent.id) });
  }
  if (parent) {
    columns.push({ depth: -1, ...centred(siblingsOf(parent), parent.id) });
  }
  columns.push({ depth: 0, ...centred(siblingsOf(cur), cur.id) });
  const kids = branchChildren(nodes, cur.id);
  if (kids.length) {
    columns.push({
      depth: 1,
      ...centred(kids, forwardTarget(nodes, cur.id))
    });
    const grandkids = [];
    for (const kid of kids) {
      for (const gk of branchChildren(nodes, kid)) {
        if (!grandkids.includes(gk)) grandkids.push(gk);
      }
    }
    if (grandkids.length) {
      columns.push({ depth: 2, ...centred(grandkids, grandkids[0]) });
    }
  }
  return columns;
}

/* Neighbourhood for the compact cross Hover & Click (Tab):
   parent on the left, the focused node in the centre, its
   children on the right (main line first) and its siblings
   below. Siblings include the focused node itself, so the
   centre is always marked in the row underneath. */
function crossNeighbourhood(nodes, nodeId) {
  const node = nodes[nodeId];
  if (!node) return null;
  const parent =
    node.parentId && nodes[node.parentId] ? node.parentId : null;
  return {
    parent,
    focus: nodeId,
    children: branchChildren(nodes, nodeId),
    siblings: parent ? branchChildren(nodes, parent) : [nodeId]
  };
}

/* One arrow-key step in the cross Hover & Click: ← parent,
   → main-line child, ↑ / ↓ previous / next sibling (wrapping
   around the sibling row). Returns the node id focus lands on,
   which is the same id when there is nowhere to go that way. */
function crossMove(nodes, nodeId, dir) {
  const hood = crossNeighbourhood(nodes, nodeId);
  if (!hood) return nodeId;
  if (dir === 'left') return hood.parent || nodeId;
  if (dir === 'right') return hood.children[0] || nodeId;
  if (dir === 'up' || dir === 'down') {
    const sibs = hood.siblings;
    if (sibs.length < 2) return nodeId;
    const at = sibs.indexOf(nodeId);
    const step = dir === 'down' ? 1 : -1;
    return sibs[(at + step + sibs.length) % sibs.length];
  }
  return nodeId;
}

/* One arrow-key step in the experimental vertical Hover &
   Click: ↑ parent, ↓ main-line child, ← / → previous / next
   sibling (wrapping around the sibling row). Same
   neighbourhood as the horizontal cross, rotated 90°. */
function crossMoveVertical(nodes, nodeId, dir) {
  const hood = crossNeighbourhood(nodes, nodeId);
  if (!hood) return nodeId;
  if (dir === 'up') return hood.parent || nodeId;
  if (dir === 'down') return hood.children[0] || nodeId;
  if (dir === 'left' || dir === 'right') {
    const sibs = hood.siblings;
    if (sibs.length < 2) return nodeId;
    const at = sibs.indexOf(nodeId);
    const step = dir === 'right' ? 1 : -1;
    return sibs[(at + step + sibs.length) % sibs.length];
  }
  return nodeId;
}

/* One arrow-key step in Cascade-Layout H&C (C-LH&C):
   ancestors extend downward from the focus, so ↓ goes to the
   parent and ↑ to the main-line child (children sit in the
   row above the focus); ← / → walk the sibling row, which
   extends sideways from the parent. Same neighbourhood as
   the other crosses, rotated to match the cascade layout. */
function crossMoveCascadeLayout(nodes, nodeId, dir) {
  const hood = crossNeighbourhood(nodes, nodeId);
  if (!hood) return nodeId;
  if (dir === 'down') return hood.parent || nodeId;
  if (dir === 'up') return hood.children[0] || nodeId;
  if (dir === 'left' || dir === 'right') {
    const sibs = hood.siblings;
    if (sibs.length < 2) return nodeId;
    const at = sibs.indexOf(nodeId);
    const step = dir === 'right' ? 1 : -1;
    return sibs[(at + step + sibs.length) % sibs.length];
  }
  return nodeId;
}

/* One arrow-key step in Tree-view H&C (T-VH&C): the mini
   tree has ancestors to the left of the focus, children to
   the right and siblings above / below, so ← goes to the
   parent, → to the main-line child and ↑ / ↓ walk the
   sibling column (wrapping). Same neighbourhood as the
   other crosses, laid out as a tree. */
function crossMoveTreeView(nodes, nodeId, dir) {
  const hood = crossNeighbourhood(nodes, nodeId);
  if (!hood) return nodeId;
  if (dir === 'left') return hood.parent || nodeId;
  if (dir === 'right') return hood.children[0] || nodeId;
  if (dir === 'up' || dir === 'down') {
    const sibs = hood.siblings;
    if (sibs.length < 2) return nodeId;
    const at = sibs.indexOf(nodeId);
    const step = dir === 'down' ? 1 : -1;
    return sibs[(at + step + sibs.length) % sibs.length];
  }
  return nodeId;
}

/* Uncle / nephew candidates for Tree-view H&C (T-VH&C).
   Uncles are the parent's siblings (the parent sits in the
   column left of the focus, so its previous / next siblings
   belong above / below it); nephews are the shown siblings'
   main-line children (a sibling above / below the focus has
   its child in the children column on its own row). Only the
   immediate previous / next of each kind is returned — the
   mini tree has three rows, so anything further has no row
   to sit on. Whether a candidate is actually shown is the
   renderer's call: children and ancestors (parent first)
   take priority, and an uncle / nephew appears only in a
   cell they leave free. Arrow keys reach them through the
   tree (← to the parent then ↑↓ to an uncle, ↑↓ to a
   sibling then → to its child), and hover / click focus
   them directly like any other chip. */
function treeViewRelatives(nodes, nodeId) {
  const empty = {
    unclePrev: null,
    uncleNext: null,
    nephewPrev: null,
    nephewNext: null
  };
  const hood = crossNeighbourhood(nodes, nodeId);
  if (!hood) return empty;
  const parent = hood.parent ? nodes[hood.parent] : null;
  const grandparent =
    parent && parent.parentId && nodes[parent.parentId]
      ? parent.parentId
      : null;
  let unclePrev = null;
  let uncleNext = null;
  if (parent && grandparent) {
    const parentSibs = branchChildren(nodes, grandparent);
    const at = parentSibs.indexOf(parent.id);
    if (at > 0) unclePrev = parentSibs[at - 1];
    if (at >= 0 && at < parentSibs.length - 1) {
      uncleNext = parentSibs[at + 1];
    }
  }
  const sibs = hood.siblings;
  const at = sibs.indexOf(nodeId);
  const nephewOf = (siblingId) => {
    if (!siblingId || !nodes[siblingId]) return null;
    const kids = branchChildren(nodes, siblingId);
    return kids.length ? { sibling: siblingId, child: kids[0] } : null;
  };
  return {
    unclePrev,
    uncleNext,
    nephewPrev: at > 0 ? nephewOf(sibs[at - 1]) : null,
    nephewNext:
      at >= 0 && at < sibs.length - 1 ? nephewOf(sibs[at + 1]) : null
  };
}

/* Gravity: a gravity-well layout. The focus sits in the
   centre and relatives orbit at a distance that matches how
   close the relation is — parent and children on the near
   ring, siblings a little further, grandparent / uncles /
   nephews / grandchildren on the far ring, older ancestors
   furthest. Slots are deterministic per relation (parent
   upper-left, children right, siblings lower-left, far
   relatives around the rim), so the same tree always lays
   out the same way and focus moves animate chips between
   known places. Children and the parent are placed first
   and never dropped; when slots collide or the cap is hit,
   far relations (ancestors, grandchildren, uncles,
   nephews — in that order) are dropped first. Returns
   [{id, relation, dx, dy, lineFrom}] with the focus first;
   lineFrom is the parent node a connector curve is drawn
   from, or null. */
const GRAVITY_MAX_NODES = 13;
function gravityLayout(nodes, nodeId) {
  const hood = crossNeighbourhood(nodes, nodeId);
  if (!hood) return [];
  const parent = hood.parent;
  const ancestors = backAncestors(nodes, nodeId);
  const grandparent = ancestors[1] || null;
  const rel = treeViewRelatives(nodes, nodeId);
  const sibs = hood.siblings;
  const at = sibs.indexOf(nodeId);
  const candidates = [];
  const add = (id, relation, dx, dy, lineFrom) => {
    if (id && nodes[id] && id !== nodeId)
      candidates.push({ id, relation, dx, dy, lineFrom: lineFrom || null });
  };
  /* Priority order: parent and children first (never
     dropped), then siblings, grandparent, uncles, nephews,
     older ancestors, grandchildren. */
  add(parent, 'parent', -270, -105, nodeId);
  const childSlots = [[300, -120], [330, 0], [300, 120]];
  hood.children.slice(0, 3).forEach((id, i) =>
    add(id, 'child', childSlots[i][0], childSlots[i][1], nodeId)
  );
  if (at > 0) add(sibs[at - 1], 'sibling', -260, 120, parent);
  if (at >= 0 && at < sibs.length - 1)
    add(sibs[at + 1], 'sibling', -40, 170, parent);
  if (at > 1) add(sibs[at - 2], 'sibling', -475, 35, parent);
  if (at >= 0 && at < sibs.length - 2)
    add(sibs[at + 2], 'sibling', 185, 175, parent);
  add(grandparent, 'grandparent', -480, -35, parent);
  add(rel.unclePrev, 'uncle', -405, -178, grandparent);
  add(rel.uncleNext, 'uncle', -480, 128, grandparent);
  if (rel.nephewPrev)
    add(rel.nephewPrev.child, 'nephew', -290, 188, rel.nephewPrev.sibling);
  if (rel.nephewNext)
    add(rel.nephewNext.child, 'nephew', 185, 182, rel.nephewNext.sibling);
  const ancestorSlots = [[-480, -165], [-185, -185], [45, -188], [275, -185]];
  ancestors.slice(2, 6).forEach((id, i) =>
    add(id, 'ancestor', ancestorSlots[i][0], ancestorSlots[i][1],
      ancestors[i + 1] || grandparent)
  );
  const grandkidSlots = [[475, -175], [475, 175]];
  let gk = 0;
  for (const kid of hood.children) {
    for (const id of branchChildren(nodes, kid)) {
      if (gk < grandkidSlots.length)
        add(id, 'grandchild', grandkidSlots[gk][0], grandkidSlots[gk][1], kid);
      gk++;
    }
  }
  const placed = [{ id: nodeId, relation: 'focus', dx: 0, dy: 0, lineFrom: null }];
  const seen = new Set([nodeId]);
  for (const c of candidates) {
    if (placed.length >= GRAVITY_MAX_NODES) break;
    if (seen.has(c.id)) continue;
    /* Chip is 184x52; skip a far relative whose slot would
       overlap an already-placed (nearer) chip. */
    if (placed.some((q) => Math.abs(q.dx - c.dx) < 190 && Math.abs(q.dy - c.dy) < 56))
      continue;
    placed.push(c);
    seen.add(c.id);
  }
  return placed;
}

/* One arrow-key step in Gravity: move focus to the shown
   node that lies best in that direction from the centre —
   nearest first, with a penalty for being off-axis, so
   ← lands on the parent rather than a far ancestor that
   happens to be more exactly left. The chosen node becomes
   the new centre. */
function crossMoveGravity(nodes, nodeId, dir) {
  const layout = gravityLayout(nodes, nodeId);
  const vec = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] }[dir];
  if (!vec) return nodeId;
  let best = null;
  let bestScore = Infinity;
  for (const e of layout.slice(1)) {
    const proj = e.dx * vec[0] + e.dy * vec[1];
    if (proj < 80) continue;
    const perp = Math.abs(e.dx * vec[1] - e.dy * vec[0]);
    const score = Math.hypot(e.dx, e.dy) + 1.5 * perp;
    if (score < bestScore) { bestScore = score; best = e.id; }
  }
  return best || nodeId;
}

/* Shorten text to at most max characters, with an ellipsis. */
function truncateText(text, max) {
  const t = String(text || '');
  const m = Math.max(1, Math.floor(max) || 1);
  return t.length > m ? t.slice(0, m - 1) + '…' : t;
}

/* Compact URL label for the worldline panel: host-centred, with the
   path decoded and non-ASCII / long segments (e.g. a Japanese article
   title) collapsed to an ellipsis instead of percent-encoding. */
function shortUrlLabel(url, max) {
  const m = max || 28;
  try {
    const u = new URL(url);
    let label = u.host;
    const segments = u.pathname.split('/').filter(Boolean);
    for (const seg of segments) {
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch (_e) {
        /* keep raw */
      }
      if (/^[\x21-\x7e]+$/.test(decoded) && decoded.length <= 16) {
        label += '/' + decoded;
      } else {
        label += '/…';
        break;
      }
    }
    return truncateText(label, m);
  } catch (_e) {
    return truncateText(url, m);
  }
}

/* Forward target: the child most recently visited, else the first child. */
function forwardTarget(nodes, nodeId) {
  const node = nodes[nodeId];
  if (!node || !node.children.length) return null;
  if (node.lastChildId && nodes[node.lastChildId]) return node.lastChildId;
  return node.children[0];
}

/* Children of a node in the order the forward-hover branch menu
   shows them: the forward target (the main line) first, then the
   other branches most recently opened first, so the likely
   destinations sit at the top. Missing nodes are skipped. */
function branchChildren(nodes, nodeId) {
  const node = nodes[nodeId];
  if (!node) return [];
  const kids = (node.children || []).filter((id) => nodes[id]);
  const main = forwardTarget(nodes, nodeId);
  const rest = kids
    .filter((id) => id !== main)
    .sort((a, b) => {
      const na = nodes[a];
      const nb = nodes[b];
      const ta = na.lastOpenedAt || na.createdAt || 0;
      const tb = nb.lastOpenedAt || nb.createdAt || 0;
      return tb - ta;
    });
  return main ? [main, ...rest] : rest;
}

/* True when two URLs differ only in the fragment (#hash). */
function hashOnlyChange(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    ua.hash = '';
    ub.hash = '';
    return ua.href === ub.href;
  } catch (_e) {
    return false;
  }
}

/* Decide what a navigation event means for the worldline. Every page
   move must be recorded, so the default is 'branch'; 'update' is only
   for moves that are not a new page:
   - 'ignore': background page while we sit on home, or junk input.
   - 'update': same URL (reload), hash-only change, our own jump/load
     arriving at its target (or redirecting from it), or a redirect
     continuing a navigation chain that was just recorded.
   - 'branch': any other move, including a redirect chain that starts
     from a settled page (e.g. clicking "log in" on YouTube, which
     302s through accounts.google.com and back: the first event we
     see is already the redirect target, and updating in place would
     overwrite and lose the page we came from), and SPA/in-page moves
     that change the path or query (e.g. the next YouTube video).

   opts: { currentUrl, url, inPage, redirect, expectedUrl, chainFresh }
   expectedUrl is the target of our own load (jump/address bar/tab
   activation) still awaiting its event; chainFresh means the current
   node was just created/updated by this navigation chain, so a
   redirect is its continuation rather than a new move. */
function navDecision(opts) {
  const o = opts || {};
  if (!o.url || o.url === 'about:blank') return 'ignore';
  if (!o.currentUrl) return 'ignore';
  if (o.currentUrl === 'paradox://home') {
    return o.expectedUrl ? 'update' : 'ignore';
  }
  if (o.url === o.currentUrl) return 'update';
  if (hashOnlyChange(o.currentUrl, o.url)) return 'update';
  if (o.expectedUrl) {
    if (o.url === o.expectedUrl || o.redirect) return 'update';
    if (o.inPage) return 'update'; // SPA routing during our own load
    /* A different, non-redirect navigation while our load was still
       pending: the user (or the page) moved somewhere else. Record
       it instead of swallowing it as our jump. */
    return 'branch';
  }
  if (o.inPage) return 'branch';
  if (o.redirect && o.chainFresh) return 'update';
  return 'branch';
}

/* Pick which tab to show when switching to a mode. Switching modes
   only changes what is displayed: a tab never moves between modes
   (that happens only via the explicit "move to normal tab" action).
   Preference: the tab last active in that mode, then a tab in the
   mode's active section, then any tab of the mode, else null (the
   caller creates a fresh tab in that mode). A remembered id that
   belongs to another mode is ignored, never adopted. */
function pickModeTab(tabs, mode, sectionId, rememberedId) {
  const inMode = (tabs || []).filter((t) => t.mode === mode);
  if (!inMode.length) return null;
  return (
    inMode.find((t) => t.id === rememberedId) ||
    inMode.find((t) => t.sectionId === sectionId) ||
    inMode[0]
  );
}

function splitTerms(query) {
  return String(query || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/* fields: array of strings to search in. mode: 'AND' | 'OR'. */
function searchMatch(query, fields, mode) {
  const terms = splitTerms(query).map((s) => s.toLowerCase());
  if (!terms.length) return false;
  const hay = fields.filter(Boolean).join('\n').toLowerCase();
  if (mode === 'OR') return terms.some((term) => hay.includes(term));
  return terms.every((term) => hay.includes(term));
}

/* Address-bar suggestions from local sources (bookmarks, library,
   history). Items are { kind, title, url, sub }. Ranking: title
   prefix match, then title substring, then URL substring; ties keep
   source order (bookmarks, library, history). Duplicate URLs keep
   the best-ranked item. History items are dropped entirely when
   includeHistory is false (secret mode). */
function suggestMatches(query, items, opts) {
  const o = opts || {};
  const limit = o.limit || 6;
  const q = String(query || '')
    .trim()
    .toLowerCase();
  if (!q) return [];
  const kindRank = { bookmark: 0, library: 1, history: 2 };
  const scored = [];
  (items || []).forEach((item, index) => {
    if (!item || !item.url) return;
    if (item.kind === 'history' && o.includeHistory === false) return;
    const title = String(item.title || '').toLowerCase();
    const url = String(item.url).toLowerCase();
    const sub = String(item.sub || '').toLowerCase();
    let score = -1;
    if (title.startsWith(q)) score = 0;
    else if (title.includes(q)) score = 1;
    else if (url.includes(q) || sub.includes(q)) score = 2;
    if (score < 0) return;
    scored.push({
      item,
      score,
      kind: kindRank[item.kind] != null ? kindRank[item.kind] : 3,
      index
    });
  });
  scored.sort(
    (a, b) => a.score - b.score || a.kind - b.kind || a.index - b.index
  );
  const seen = new Set();
  const out = [];
  for (const { item } of scored) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function formatRemaining(expiresAt, now) {
  if (!expiresAt) return '';
  const t = now || Date.now();
  const diff = expiresAt - t;
  if (diff <= 0) return logicTr('ui.expired');
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return logicTr('time.remainingMinutes', { n: Math.max(1, mins) });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return logicTr('time.remainingHours', { n: hours });
  const days = Math.ceil(diff / DAY_MS);
  return logicTr('time.remainingDays', { n: days });
}

/* Delete a section within one mode. The main section ('main') can
   never be deleted. Tabs in the deleted section are deleted with
   it (they do not move to main); the caller is responsible for
   closing their views and clearing temporary partitions. If the
   deleted section was active, main becomes active. Mutates
   sections/tabs/activeSection in place (tabs is spliced, so the
   caller's array stays the live one). Returns the removed tabs,
   or null when nothing was deleted. */
function deleteSection(sections, tabs, activeSection, mode, sectionId) {
  if (!sections || !sections[mode] || sectionId === 'main') return null;
  const list = sections[mode];
  const idx = list.findIndex((s) => s.id === sectionId);
  if (idx < 0) return null;
  if (!list.some((s) => s.id === 'main')) return null;
  const deleted = list[idx];
  list.splice(idx, 1);
  /* Child sections survive a parent deletion (safe side): they
     are re-parented to the deleted section's parent, or become
     roots when there is none. Their tabs/cookies are untouched. */
  for (const sec of list) {
    if (sec.parentId === sectionId) {
      sec.parentId =
        deleted.parentId &&
        deleted.parentId !== sec.id &&
        list.some((x) => x.id === deleted.parentId)
          ? deleted.parentId
          : null;
      sec.updatedAt = Date.now();
    }
  }
  const removed = [];
  if (Array.isArray(tabs)) {
    for (let i = tabs.length - 1; i >= 0; i--) {
      if (tabs[i].mode === mode && tabs[i].sectionId === sectionId) {
        removed.unshift(tabs[i]);
        tabs.splice(i, 1);
      }
    }
  }
  if (activeSection && activeSection[mode] === sectionId) {
    activeSection[mode] = 'main';
  }
  return removed;
}

/* Automatic name for a section created without one: the smallest
   unused セクションN with N >= 2 (メイン counts as the first). */
function autoSectionName(sections) {
  const used = new Set((sections || []).map((s) => s.name));
  let n = 2;
  while (used.has(logicTr('section.number', { n }))) n++;
  return logicTr('section.number', { n });
}

/* Delete one worldline node only: its children are re-parented to
   the deleted node's parent (in place, preserving order), so the
   rest of the tree stays intact. The root cannot be deleted this
   way. Returns true when a node was removed. */
function deleteNodeOnly(nodes, nodeId) {
  const node = nodes[nodeId];
  if (!node || !node.parentId) return false;
  const parent = nodes[node.parentId];
  if (!parent) return false;
  const idx = parent.children.indexOf(nodeId);
  const kids = (node.children || []).filter((c) => nodes[c]);
  for (const kid of kids) nodes[kid].parentId = parent.id;
  if (idx >= 0) parent.children.splice(idx, 1, ...kids);
  else parent.children.push(...kids);
  if (parent.lastChildId === nodeId) {
    parent.lastChildId =
      node.lastChildId && nodes[node.lastChildId]
        ? node.lastChildId
        : parent.children.length
          ? parent.children[parent.children.length - 1]
          : null;
  }
  delete nodes[nodeId];
  return true;
}

/* Delete a node and its whole subtree (branch delete). */
function deleteSubtree(nodes, nodeId) {
  const node = nodes[nodeId];
  if (!node || !node.parentId) return false;
  const parent = nodes[node.parentId];
  for (const id of subtreeIds(nodes, nodeId)) delete nodes[id];
  if (parent) {
    parent.children = parent.children.filter((c) => c !== nodeId);
    if (parent.lastChildId === nodeId) {
      parent.lastChildId = parent.children.length
        ? parent.children[parent.children.length - 1]
        : null;
    }
  }
  return true;
}

/* Clear tree history opened at/after `since` (0 = all periods).
   The root and the current node always survive; children of a
   removed node are re-parented upward, so the tree never breaks.
   Returns the removed node ids. */
function clearTreeHistory(nodes, rootId, currentId, since) {
  const removed = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of Object.keys(nodes)) {
      if (id === rootId || id === currentId) continue;
      const node = nodes[id];
      if (!node || !node.parentId) continue;
      const at = Math.max(node.createdAt || 0, node.lastOpenedAt || 0);
      if (at >= (since || 0) && deleteNodeOnly(nodes, id)) {
        removed.push(id);
        changed = true;
      }
    }
  }
  return removed;
}

/* Flatten the visible part of a worldline tree for display.
   collapsedIds is a Set (or array) of node ids whose children are
   hidden. Each row: {id, depth, parentId, hasChildren, collapsed,
   hiddenCount} where hiddenCount is the number of descendants a
   collapsed row is hiding. Cycles / dangling ids are skipped. */
function flattenTree(nodes, rootId, collapsedIds) {
  const collapsed =
    collapsedIds instanceof Set ? collapsedIds : new Set(collapsedIds || []);
  const rows = [];
  const seen = new Set();
  const walk = (id, depth) => {
    const node = nodes[id];
    if (!node || seen.has(id)) return;
    seen.add(id);
    const kids = (node.children || []).filter((c) => nodes[c]);
    const isCollapsed = kids.length > 0 && collapsed.has(id);
    rows.push({
      id,
      depth,
      parentId: node.parentId || null,
      hasChildren: kids.length > 0,
      collapsed: isCollapsed,
      hiddenCount: isCollapsed
        ? Math.max(0, subtreeIds(nodes, id).length - 1)
        : 0
    });
    if (!isCollapsed) for (const c of kids) walk(c, depth + 1);
  };
  if (nodes[rootId]) walk(rootId, 0);
  return rows;
}

/* Small opened-at label for tree rows: "14:02" today, "12/20 14:02"
   on another day this year, "2025/12/20" before that. */
function formatOpenedTime(ts, now) {
  const t = Number(ts) || 0;
  if (!t) return '';
  const d = new Date(t);
  const n = new Date(now || Date.now());
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate();
  if (sameDay) return hh + ':' + mm;
  if (d.getFullYear() === n.getFullYear()) {
    return d.getMonth() + 1 + '/' + d.getDate() + ' ' + hh + ':' + mm;
  }
  return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
}

/* Origin key for the favicon cache: http(s) origins only, so
   paradox://home and data: pages never enter the cache. */
function originOfUrl(url) {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch (_e) {
    return null;
  }
}

/* Order favicon candidates a page declared: scalable / png first
   (crisp at tab size), then ico, then anything else http(s) or a
   small data:image. Duplicates and other schemes are dropped. */
function orderFaviconUrls(urls) {
  const seen = new Set();
  const scored = [];
  for (const raw of Array.isArray(urls) ? urls : []) {
    const url = String(raw || '');
    if (!url || seen.has(url)) continue;
    seen.add(url);
    let score = null;
    if (/^data:image\//i.test(url)) {
      score = url.length <= 96 * 1024 ? 3 : null;
    } else if (/^https?:\/\//i.test(url)) {
      const path = url.split(/[?#]/)[0].toLowerCase();
      score = path.endsWith('.svg')
        ? 0
        : path.endsWith('.png')
          ? 1
          : path.endsWith('.ico')
            ? 2
            : 3;
    }
    if (score != null) scored.push({ url, score, at: scored.length });
  }
  return scored
    .sort((a, b) => a.score - b.score || a.at - b.at)
    .map((s) => s.url);
}

/* Extract the icon URLs a page declares in its HTML head
   (<link rel="icon" / "apple-touch-icon" ...>), resolved against
   the page URL. Used for home shortcut tiles whose site has not
   been visited yet, so no page-favicon-updated ever fired for it.
   Returns candidates best-first: SVG, then PNG (larger declared
   sizes first, they stay crisp in the shortcut disc), then ICO,
   then anything else http(s). */
function parseFaviconLinks(html, baseUrl) {
  const out = [];
  const text = String(html || '').slice(0, 256 * 1024);
  const attr = (tag, name) => {
    const m = new RegExp(
      '\\b' + name + '\\s*=\\s*(?:"([^"]*)"|' + "'([^']*)'" + '|([^\\s>]+))',
      'i'
    ).exec(tag);
    return m ? m[1] || m[2] || m[3] || '' : '';
  };
  for (const m of text.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const rel = attr(tag, 'rel').toLowerCase();
    if (!/(^|\s)(icon|apple-touch-icon|apple-touch-icon-precomposed|mask-icon)(\s|$)/.test(rel)) continue;
    const href = attr(tag, 'href').trim();
    if (!href) continue;
    let url;
    try {
      url = new URL(href, baseUrl).href;
    } catch (_e) {
      continue;
    }
    if (!/^https?:\/\//i.test(url) && !/^data:image\//i.test(url)) continue;
    const sizes = attr(tag, 'sizes');
    let size = Math.max(
      0,
      ...[...sizes.matchAll(/(\d+)x(\d+)/gi)].map((s) => Number(s[1]) || 0)
    );
    /* apple-touch-icons are conventionally 180px even undeclared */
    if (!size && rel.includes('apple-touch-icon')) size = 180;
    const path = url.split(/[?#]/)[0].toLowerCase();
    const kind = path.endsWith('.svg') || /\.svg($|[?#])/.test(url)
      ? 0
      : path.endsWith('.png')
        ? 1
        : path.endsWith('.ico')
          ? 2
          : 3;
    out.push({ url, kind, size, at: out.length });
  }
  const seen = new Set();
  return out
    .sort((a, b) => a.kind - b.kind || b.size - a.size || a.at - b.at)
    .map((o) => o.url)
    .filter((u) => (seen.has(u) ? false : (seen.add(u), true)));
}

const FAVICON_CACHE_MAX_ENTRIES = 200;
const FAVICON_CACHE_MAX_CHARS = 2 * 1000 * 1000;
const FAVICON_ENTRY_MAX_CHARS = 128 * 1024;
const FAVICON_REFRESH_MS = 30 * DAY_MS;

/* Trim the persistent favicon cache ({origin: {data, updatedAt,
   lastUsedAt}}; data may be null for "site has no usable icon").
   Malformed / oversized entries go first, then the least recently
   used, until both caps hold. Mutates and returns the cache. */
function pruneFaviconCache(cache, opts) {
  const o = opts || {};
  const maxEntries = o.maxEntries || FAVICON_CACHE_MAX_ENTRIES;
  const maxChars = o.maxChars || FAVICON_CACHE_MAX_CHARS;
  const out = cache && typeof cache === 'object' ? cache : {};
  for (const origin of Object.keys(out)) {
    const e = out[origin];
    const okOrigin = originOfUrl(origin) === origin;
    const okData =
      e &&
      (e.data === null ||
        (typeof e.data === 'string' &&
          /^data:image\//i.test(e.data) &&
          e.data.length <= FAVICON_ENTRY_MAX_CHARS));
    if (!okOrigin || !okData) delete out[origin];
  }
  const size = () =>
    Object.values(out).reduce(
      (sum, e) => sum + (e.data ? e.data.length : 0),
      0
    );
  while (Object.keys(out).length > maxEntries || size() > maxChars) {
    let oldest = null;
    let oldestAt = Infinity;
    for (const origin of Object.keys(out)) {
      const e = out[origin];
      const at = Math.max(e.lastUsedAt || 0, e.updatedAt || 0);
      if (at < oldestAt) {
        oldestAt = at;
        oldest = origin;
      }
    }
    if (!oldest) break;
    delete out[oldest];
  }
  return out;
}

/* Customisable shortcuts. Each action has one primary combo
   ("ctrl+shift+t" form); state.shortcuts holds only the actions
   the user changed. A few fixed aliases (F5, Ctrl+K, Ctrl+N,
   Ctrl+PageUp/Down, Ctrl+1-9, numpad zoom) always work unless
   the combo is claimed as another action's primary. */
const SHORTCUT_ACTIONS = [
  ['new-tab', 'ui.newTab', 'ctrl+t'],
  ['restore-tab', 'ui.restoreClosedTab', 'ctrl+shift+t'],
  ['close-tab', 'ui.closeTab', 'ctrl+w'],
  ['next-tab', 'ui.nextTab', 'ctrl+tab'],
  ['prev-tab', 'ui.previousTab', 'ctrl+shift+tab'],
  ['address', 'ui.addressBar', 'ctrl+l'],
  ['reload', 'ui.reload', 'ctrl+r'],
  ['reload-hard', 'ui.reloadBypassingCache', 'ctrl+shift+r'],
  ['bookmark', 'common.bookmarks', 'ctrl+d'],
  ['back', 'common.back', 'alt+arrowleft'],
  ['forward', 'common.forward', 'alt+arrowright'],
  /* History exploration popup (H&C / T-VH&C / …). Plain Tab
     by default, as before, but now changeable / unbindable
     here like every other action; while a page form field
     is focused the plain key is given back to the page so
     Tab keeps moving through forms (see main.js). */
  ['cross-toggle', 'ui.openHoverClick', 'tab'],
  /* Teleporter: mark the current node, then press again on
     another node (any tab / section) to link the two.
     Alt+T is free in the default set. */
  ['teleporter-link', 'teleporter.shortcut', 'alt+t'],
  ['find', 'ui.findInPage', 'ctrl+f'],
  ['find-next', 'ui.findNext', 'f3'],
  ['find-prev', 'ui.findPrevious', 'shift+f3'],
  ['zoom-in', 'ui.zoomIn', 'ctrl+='],
  ['zoom-out', 'ui.zoomOut', 'ctrl+-'],
  ['zoom-reset', 'ui.resetZoom', 'ctrl+0'],
  ['secret-tab', 'ui.incognitoTab', 'ctrl+shift+n'],
  /* Escape hatch: if user CSS hides the UI, this turns it off
     even when the settings panel cannot be reached. */
  ['user-css-toggle', 'ui.toggleUserCSS', 'ctrl+shift+u']
];
const DEFAULT_SHORTCUTS = {};
for (const [action, , combo] of SHORTCUT_ACTIONS) {
  DEFAULT_SHORTCUTS[action] = combo;
}

/* Normalise one key name inside a combo. '+' itself is stored as
   '=' (the unshifted key), '_' as '-'. */
function normalizeShortcutKey(key) {
  let k = String(key || '').toLowerCase();
  if (k === '+') k = '=';
  if (k === '_') k = '-';
  if (k === ' ') k = 'space';
  if (k === 'esc') k = 'escape';
  return k;
}

/* Combo string for a keyboard input ({key, code, control, meta,
   alt, shift}), or null for a bare modifier / plain typing key
   with no modifier and not a function key. */
function comboFromInput(input) {
  if (!input) return null;
  let key = String(input.key || '');
  if (input.code === 'NumpadAdd') key = '=';
  else if (input.code === 'NumpadSubtract') key = '-';
  else if (input.code === 'Numpad0') key = '0';
  key = normalizeShortcutKey(key);
  if (!key || ['control', 'meta', 'alt', 'shift'].includes(key)) {
    return null;
  }
  const parts = [];
  if (input.control || input.meta) parts.push('ctrl');
  if (input.alt) parts.push('alt');
  if (input.shift) parts.push('shift');
  parts.push(key);
  return parts.join('+');
}

/* Effective bindings: defaults merged with the user's overrides.
   Overrides naming unknown actions or malformed combos are
   dropped; an override of '' unbinds the action. */
function effectiveShortcuts(overrides) {
  const out = { ...DEFAULT_SHORTCUTS };
  if (overrides && typeof overrides === 'object') {
    for (const action of Object.keys(DEFAULT_SHORTCUTS)) {
      if (!(action in overrides)) continue;
      const v = overrides[action];
      if (v === '') {
        out[action] = '';
        continue;
      }
      if (
        typeof v === 'string' &&
        /^[a-z0-9+=\-.,\/\\[\];'` ]+$/.test(v) &&
        v.length <= 40
      ) {
        out[action] = v
          .split('+')
          .map((part) =>
            ['ctrl', 'alt', 'shift'].includes(part)
              ? part
              : normalizeShortcutKey(part)
          )
          .join('+');
      }
    }
  }
  return out;
}

/* Which other action already uses this combo, or null. */
function shortcutConflict(overrides, action, combo) {
  const eff = effectiveShortcuts(overrides);
  for (const [other, used] of Object.entries(eff)) {
    if (other !== action && combo && used === combo) return other;
  }
  return null;
}

/* Human label: "ctrl+shift+t" -> "Ctrl+Shift+T". */
function shortcutLabel(combo) {
  if (!combo) return logicTr('common.none');
  return combo
    .split('+')
    .map((part) => {
      if (part === 'ctrl') return 'Ctrl';
      if (part === 'alt') return 'Alt';
      if (part === 'shift') return 'Shift';
      if (part === 'arrowleft') return '←';
      if (part === 'arrowright') return '→';
      if (part === 'arrowup') return '↑';
      if (part === 'arrowdown') return '↓';
      if (part === '=') return '＋';
      if (part === '-') return '−';
      if (part.length === 1) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join('+');
}

/* A combo with no Ctrl/Alt (plain Tab, a letter, Shift+Tab…):
   in a form field such a key belongs to the page (typing,
   caret movement, focus traversal), so the cross-toggle
   handler only claims it when no editable element is
   focused. Ctrl/Alt combos fire like other browser
   shortcuts even while typing. */
function isPlainShortcutCombo(combo) {
  return !!combo && !combo.includes('ctrl+') && !combo.includes('alt+');
}

/* Map a keyboard input to a browser shortcut action, or null.
   Shared by the main process (page focus) and tests. */
function shortcutAction(input, overrides) {
  if (!input) return null;
  const combo = comboFromInput(input);
  if (!combo) return null;
  const eff = effectiveShortcuts(overrides);
  for (const [action, used] of Object.entries(eff)) {
    if (used && used === combo) return action;
  }
  /* Fixed aliases, only when no primary binding claims the combo. */
  const claimed = new Set(Object.values(eff).filter(Boolean));
  if (claimed.has(combo)) return null;
  const key = String(input.key || '');
  const ctrl = !!(input.control || input.meta);
  if (key === 'F5') return input.shift ? 'reload-hard' : 'reload';
  if (!ctrl) return null;
  if (combo === 'ctrl+shift+=') return 'zoom-in';
  if (combo === 'ctrl+k') return 'address';
  if (combo === 'ctrl+n') return 'new-tab';
  if (combo === 'ctrl+pagedown') return 'next-tab';
  if (combo === 'ctrl+pageup') return 'prev-tab';
  if (/^[1-9]$/.test(key) && !input.alt && !input.shift) {
    return 'tab-' + key;
  }
  return null;
}

/* Route one keydown that landed outside the chrome renderer
   (page focus, or focus trapped in an overlay view) while the
   history-exploration popup (H&C / T-VH&C / Gravity / …) may
   be open. Returns the action to send to the renderer, or
   null to leave the key with whoever has focus.
   While the popup is open it is modal for plain arrows /
   Enter / Escape, and plain Tab closes it even if
   cross-toggle was rebound / unbound (unless Tab was
   explicitly bound to another action). While it is closed,
   only real shortcut bindings are claimed, so arrows and Tab
   keep their normal job in pages, panels and menus. The
   caller still owes the editable-field check before claiming
   a plain cross-toggle key (see main.js). */
function crossKeyRoute(input, overrides, crossOpen) {
  if (!input || !input.key) return null;
  const action = shortcutAction(input, overrides);
  if (crossOpen) {
    const plain = !input.control && !input.meta && !input.alt;
    if (plain && !input.shift) {
      const crossKeys = {
        ArrowLeft: 'cross-left',
        ArrowRight: 'cross-right',
        ArrowUp: 'cross-up',
        ArrowDown: 'cross-down',
        Enter: 'cross-enter',
        Escape: 'cross-escape'
      };
      if (crossKeys[input.key]) return crossKeys[input.key];
      if (input.key === 'Tab' && (!action || action === 'cross-toggle')) {
        return 'cross-toggle';
      }
    }
  }
  return action;
}

/* Safe arithmetic evaluator for the calculator widget: numbers,
   + - * / × ÷ % parentheses and unary minus. Returns a finite
   number, or null for anything malformed. No eval(). */
function evalExpression(src) {
  const s = String(src == null ? '' : src)
    .replace(/[×x]/gi, '*')
    .replace(/÷/g, '/')
    .replace(/−/g, '-')
    .replace(/,/g, '');
  let i = 0;
  const peek = () => s[i];
  const skip = () => {
    while (s[i] === ' ') i++;
  };
  function parseExpr() {
    let v = parseTerm();
    for (;;) {
      skip();
      if (peek() === '+') {
        i++;
        v += parseTerm();
      } else if (peek() === '-') {
        i++;
        v -= parseTerm();
      } else return v;
    }
  }
  function parseTerm() {
    let v = parseFactor();
    for (;;) {
      skip();
      if (peek() === '*') {
        i++;
        v *= parseFactor();
      } else if (peek() === '/') {
        i++;
        v /= parseFactor();
      } else if (peek() === '%') {
        i++;
        v %= parseFactor();
      } else return v;
    }
  }
  function parseFactor() {
    skip();
    if (peek() === '-') {
      i++;
      return -parseFactor();
    }
    if (peek() === '+') {
      i++;
      return parseFactor();
    }
    if (peek() === '(') {
      i++;
      const v = parseExpr();
      skip();
      if (peek() !== ')') throw new Error('paren');
      i++;
      return v;
    }
    const m = /^\d*\.?\d+/.exec(s.slice(i));
    if (!m) throw new Error('number');
    i += m[0].length;
    return Number(m[0]);
  }
  try {
    if (!s.trim()) return null;
    const v = parseExpr();
    skip();
    if (i !== s.length || !Number.isFinite(v)) return null;
    return Math.round(v * 1e10) / 1e10;
  } catch (_e) {
    return null;
  }
}

/* Home tile order: bookmarks and widgets share one persisted order
   (state.tileOrder, an array of tile ids). Normalising drops ids
   that no longer exist, de-duplicates, and appends tiles that are
   not in the order yet (newly added ones land at the end). The
   initial migration order is whatever ids are passed in. */
function normalizeTileOrder(order, ids) {
  const known = new Set(ids || []);
  const out = [];
  for (const id of Array.isArray(order) ? order : []) {
    if (known.has(id) && !out.includes(id)) out.push(id);
  }
  for (const id of ids || []) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/* A short-lived 1.0.1 seed added a LINE tile pointing at
   web.line.me, but LINE has no ordinary web version and that host
   does not resolve. Drop that seeded tile from existing states on
   startup; other LINE pages and malformed bookmark URLs are kept. */
function removeSeededLineBookmarks(bookmarks) {
  return (Array.isArray(bookmarks) ? bookmarks : []).filter((bm) => {
    try {
      return new URL(bm && bm.url).hostname !== 'web.line.me';
    } catch (_e) {
      return true;
    }
  });
}

/* Move tile `id` so it sits just before (after=false) or just after
   (after=true) tile `targetId`. Returns a new array; unknown ids
   leave the order unchanged. */
function moveTileOrder(order, id, targetId, after) {
  const list = [...(order || [])];
  if (id === targetId || !list.includes(id) || !list.includes(targetId)) {
    return list;
  }
  list.splice(list.indexOf(id), 1);
  const at = list.indexOf(targetId) + (after ? 1 : 0);
  list.splice(at, 0, id);
  return list;
}

/* Local calendar-day key (YYYY-MM-DD) for the once-a-day splash. */
function dateKeyLocal(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

/* The startup motion plays only on the first launch of each local
   day: shown when the recorded day differs from today. */
function shouldShowSplash(lastShownKey, now) {
  return lastShownKey !== dateKeyLocal(now);
}

/* Browser identity presented to web pages.
 *
 * ParadoX is a Chromium browser, so it names itself the way other
 * Chromium browsers (Brave, Vivaldi) do: the User-Agent carries the
 * Chrome/<chromium-version> compatibility token, and the Client
 * Hints brand list carries "Chromium" plus our own "ParadoX" brand.
 * It never claims the "Google Chrome" brand. The UA, sec-ch-ua
 * headers and navigator.userAgentData are all derived from this
 * one object so they cannot disagree with each other.
 *
 * Exception: Google sign-in (accounts.google.com /
 * accounts.youtube.com). Measured across several Electron apps in
 * 2026, a plain Chrome-shaped UA is refused there ("this browser
 * or app may not be secure"): it claims Chrome while the rest of
 * the signals say Chromium/Electron, so Google runs its full
 * check and the window fails it. Presenting Electron's own plain
 * UA on those hosts only — app name, Chrome and Electron tokens,
 * no Client Hints dressing-up — instead reaches the password
 * screen and completes 2FA and OAuth callbacks. So while a tab's
 * main frame is on a Google accounts host, the honest Electron UA
 * (electronUserAgent below) is used for both the request header
 * and navigator.userAgent, and Client Hints are left untouched. */
function browserIdentity(platform, chromeVersion, appVersion) {
  const chrome = String(chromeVersion || '0.0.0.0');
  const chromeMajor = chrome.split('.')[0] || '0';
  const app = String(appVersion || '1.0.0');
  const appMajor = app.split('.')[0] || '1';
  const osPart =
    platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : 'X11; Linux x86_64';
  const platformName =
    platform === 'win32'
      ? 'Windows'
      : platform === 'darwin'
        ? 'macOS'
        : 'Linux';
  return {
    userAgent:
      'Mozilla/5.0 (' +
      osPart +
      ') AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/' +
      chrome +
      ' Safari/537.36',
    brands: [
      { brand: 'Chromium', version: chromeMajor },
      { brand: 'ParadoX', version: appMajor }
    ],
    fullVersionList: [
      { brand: 'Chromium', version: chrome },
      { brand: 'ParadoX', version: app }
    ],
    platform: platformName,
    mobile: false
  };
}

/* Electron's own default User-Agent shape, with ParadoX named as
   the app: "Mozilla/5.0 (...) AppleWebKit/537.36 (KHTML, like
   Gecko) ParadoX/<app> Chrome/<chromium> Electron/<electron>
   Safari/537.36". Used only on Google accounts hosts (see the
   browserIdentity comment above). */
function electronUserAgent(
  platform,
  chromeVersion,
  electronVersion,
  appVersion
) {
  const osPart =
    platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : 'X11; Linux x86_64';
  return (
    'Mozilla/5.0 (' +
    osPart +
    ') AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) ParadoX/' +
    String(appVersion || '1.0.0') +
    ' Chrome/' +
    String(chromeVersion || '0.0.0.0') +
    ' Electron/' +
    String(electronVersion || '0.0.0') +
    ' Safari/537.36'
  );
}

/* Which UA a tab presents for a main-frame URL: the plain
   Electron UA on Google accounts hosts, the Chromium-browser
   identity everywhere else. */
function userAgentForUrl(url, identity, electronUa) {
  return isGoogleSignInUrl(url) ? electronUa : identity.userAgent;
}

function brandListHeader(brands) {
  return brands
    .map((b) => '"' + b.brand + '";v="' + b.version + '"')
    .join(', ');
}

/* Insert the ParadoX brand into a sec-ch-ua / full-version-list
   header value Chromium generated, keeping Chromium's own entries
   (including its GREASE "Not?A-Brand" entry) untouched. Returns the
   value unchanged when there is nothing to add. */
function addBrandToHeader(value, brand, version) {
  const entry = '"' + brand + '";v="' + version + '"';
  if (!value) return value;
  if (value.includes('"' + brand + '"')) return value;
  return value.replace(/("Chromium";v="[^"]*")/, '$1, ' + entry) === value
    ? value + ', ' + entry
    : value.replace(/("Chromium";v="[^"]*")/, '$1, ' + entry);
}

/* Make the Client Hints headers of an outgoing request match
   browserIdentity(). Electron's Chromium sends no sec-ch-ua
   headers at all (measured locally over https), and that absence
   is itself an embedded-browser signal next to a Chrome-token UA,
   so on https requests the low-entropy hints a Chromium browser
   sends by default are added when missing. High-entropy hints
   are only rewritten when Chromium already sent them (after an
   Accept-CH opt-in); they are never added unprompted. Plain http
   requests get no hints, as in Chrome. Header names are matched
   case-insensitively, original casing is kept. */
function applyClientHints(headers, identity, url) {
  const out = Object.assign({}, headers || {});
  /* Google accounts hosts get the plain Electron identity with
     no Client Hints processing at all (see browserIdentity). */
  if (isGoogleSignInUrl(url)) return out;
  const has = (name) => Object.keys(out).some((k) => k.toLowerCase() === name);
  if (/^https:/i.test(String(url || '')) && !has('sec-ch-ua')) {
    out['sec-ch-ua'] = brandListHeader(identity.brands);
    out['sec-ch-ua-mobile'] = identity.mobile ? '?1' : '?0';
    out['sec-ch-ua-platform'] = '"' + identity.platform + '"';
  }
  for (const name of Object.keys(out)) {
    const lower = name.toLowerCase();
    if (lower === 'sec-ch-ua') {
      const paradox = identity.brands.find((b) => b.brand === 'ParadoX');
      out[name] = addBrandToHeader(out[name], 'ParadoX', paradox.version);
    } else if (lower === 'sec-ch-ua-full-version-list') {
      const paradox = identity.fullVersionList.find(
        (b) => b.brand === 'ParadoX'
      );
      out[name] = addBrandToHeader(out[name], 'ParadoX', paradox.version);
    } else if (lower === 'sec-ch-ua-platform') {
      out[name] = '"' + identity.platform + '"';
    } else if (lower === 'sec-ch-ua-mobile') {
      out[name] = identity.mobile ? '?1' : '?0';
    }
  }
  return out;
}

/* Google accounts hosts. While a tab's main frame is on one of
   these, the tab presents the plain Electron UA and unprocessed
   Client Hints (see browserIdentity); everywhere else it uses
   the Chromium-browser identity. */
function isGoogleSignInUrl(url) {
  try {
    const u = new URL(String(url || ''));
    return (
      u.protocol === 'https:' &&
      (u.hostname === 'accounts.google.com' ||
        u.hostname === 'accounts.youtube.com')
    );
  } catch (_e) {
    return false;
  }
}

/* Storage partitions: cookies / login state are separated per
   section within a mode, so different sections can be signed in
   to different accounts of the same site. Sections can be
   grouped (the … menu's Cookie dialog): sections in the same
   cookie group share one partition, sections in different
   groups are isolated. By default every section is its own
   group (cookieGroup = its own section id).
 *
 * Migration: the main section — and any section grouped with
 * it — keeps the partition it always had
 * (persist:paradox-normal / persist:paradox-secret), so existing login
 * state survives untouched. A non-main group gets its own
 * partition (…-sec-<groupId>) and starts empty — tabs that were
 * sitting in a non-main section before this change therefore
 * start signed out there, while main keeps everything.
 *
 * Group changes never delete storage: joining another group
 * switches the section's tabs to that group's partition, and
 * the section's previous partition stays on disk untouched, so
 * leaving the group again brings its old cookies back.
 *
 * Temporary mode keeps its per-tab partition (stronger than
 * per-section: every temp tab is isolated and expires with its
 * storage), so cookie groups do not apply there.
 * Secret groups each get their own partition. Secret partitions
 * are persistent on disk — Electron refuses to load extensions
 * into an in-memory session, and extensions must work (and keep
 * their settings) in secret mode too — but their site data is
 * wiped whenever the last secret tab closes, and again at
 * startup in case a crash left some behind. Only extension
 * settings survive that wipe. */
function safePartitionId(id) {
  const s = String(id || '');
  if (/^[A-Za-z0-9_-]{1,64}$/.test(s)) return s;
  /* Deterministic escape for unexpected ids, so a crafted state
     file cannot smuggle path separators into a partition name. */
  let out = 'x';
  for (const ch of s) {
    out += ch.codePointAt(0).toString(16).padStart(4, '0');
  }
  return out.slice(0, 96);
}

/* The cookie group a section belongs to: its stored cookieGroup,
   or itself when unset (the default, independent). */
function cookieGroupOf(section) {
  if (!section) return 'main';
  return section.cookieGroup || section.id || 'main';
}

function sectionPartition(mode, sectionId, cookieGroup) {
  if (mode === 'temp') return null; // per-tab, see partitionForTab
  const group = cookieGroup || sectionId;
  const main = !group || group === 'main';
  if (mode === 'secret') {
    return main
      ? 'persist:paradox-secret'
      : 'persist:paradox-secret-sec-' + safePartitionId(group);
  }
  return main
    ? 'persist:paradox-normal'
    : 'persist:paradox-normal-sec-' + safePartitionId(group);
}

function partitionForTab(tab) {
  if (tab.mode === 'temp') {
    return 'persist:paradox-temp-' + safePartitionId(tab.id);
  }
  return sectionPartition(tab.mode, tab.sectionId, tab.cookieGroup);
}

function isParadoxPartition(name) {
  return (
    typeof name === 'string' &&
    /^(persist:paradox-(normal(-sec-[\w-]+)?|secret(-sec-[\w-]+)?|temp-[\w-]+)|paradox-secret(-sec-[\w-]+)?)$/.test(
      name
    )
  );
}

/* ---------- search engines ---------- */

/* Built-in engines. `suggest` names the suggestion endpoint the
   main process may query; engines without one (Brave, Yahoo!
   JAPAN, custom) get local candidates only, so typed text is
   never sent somewhere the user did not pick as their engine. */
const SEARCH_ENGINES = [
  {
    id: 'duckduckgo',
    name: 'DuckDuckGo',
    url: 'https://duckduckgo.com/?q=%s',
    suggest: 'duckduckgo'
  },
  {
    id: 'google',
    name: 'Google',
    url: 'https://www.google.com/search?q=%s',
    suggest: 'google'
  },
  {
    id: 'bing',
    name: 'Bing',
    url: 'https://www.bing.com/search?q=%s',
    suggest: 'bing'
  },
  {
    id: 'brave',
    name: 'Brave',
    url: 'https://search.brave.com/search?q=%s',
    suggest: null
  },
  {
    id: 'yahoo-jp',
    name: 'Yahoo! JAPAN',
    url: 'https://search.yahoo.co.jp/search?p=%s',
    suggest: null
  },
  { id: 'custom', name: 'Custom', nameKey: 'ui.custom', url: '', suggest: null }
];

function searchEngineById(id) {
  return SEARCH_ENGINES.find((e) => e.id === id) || SEARCH_ENGINES[0];
}

/* Search URL for a query. Custom templates use %s as the
   placeholder (a template without %s gets the query appended);
   an empty/invalid custom template falls back to DuckDuckGo
   rather than navigating somewhere broken. */
function searchUrl(engineId, customUrl, query) {
  const q = encodeURIComponent(String(query || ''));
  if (engineId === 'custom') {
    const tpl = String(customUrl || '').trim();
    if (/^https?:\/\//i.test(tpl)) {
      return tpl.includes('%s') ? tpl.split('%s').join(q) : tpl + q;
    }
    return searchUrl('duckduckgo', '', query);
  }
  return searchEngineById(engineId).url.split('%s').join(q);
}

function looksLikeUrl(text) {
  const t = String(text || '').trim();
  return /^https?:\/\//i.test(t) || /^[^\s]+\.[^\s]{2,}(\/\S*)?$/.test(t);
}

/* ---------- downloads ---------- */

/* Which mode a storage partition belongs to. Downloads are
   attributed by partition (the session that raised will-download),
   so secret / temp downloads can be kept out of the persistent
   download history even though every mode downloads the same way. */
function downloadModeForPartition(partition) {
  const p = String(partition || '');
  if (
    p === 'paradox-secret' ||
    p.startsWith('paradox-secret-') ||
    p === 'persist:paradox-secret' ||
    p.startsWith('persist:paradox-secret-')
  ) {
    return 'secret';
  }
  if (p.startsWith('persist:paradox-temp-')) return 'temp';
  return 'normal';
}

/* A server-supplied filename must never escape the folder the
   user picked: strip any directory part (both separators),
   control characters and characters Windows forbids, and never
   return an empty or dot-only name. */
function sanitizeDownloadFilename(name) {
  let s = String(name == null ? '' : name);
  s = s.split(/[\\/]/).pop() || '';
  s = s.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_');
  s = s
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim();
  if (!s) s = 'download';
  /* Keep the name comfortably below filesystem limits, preserving
     a short extension when there is one. */
  if (s.length > 180) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : '';
    s = s.slice(0, 180 - ext.length) + ext;
  }
  return s;
}

/* "file.txt" -> "file (1).txt" -> "file (2).txt" ... until the
   name is not in `taken` (array or Set of existing names,
   compared case-insensitively for Windows). Downloads never
   silently overwrite an existing file. */
function uniqueDownloadFilename(name, taken) {
  const clean = sanitizeDownloadFilename(name);
  const used = new Set();
  for (const t of taken || []) used.add(String(t).toLowerCase());
  if (!used.has(clean.toLowerCase())) return clean;
  const dot = clean.lastIndexOf('.');
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : '';
  for (let i = 1; i < 10000; i++) {
    const candidate = stem + ' (' + i + ')' + ext;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return stem + ' (' + Date.now() + ')' + ext;
}


/* ---------- section / tab inheritance trees ----------
   Sections and tabs each form a tree by parent id reference
   (section.parentId within one mode; tab.parentTabId within
   one mode, possibly across sections because a child section's
   tabs were inherited from the parent section's tabs).
   Inheritance is a snapshot taken at creation time: the child
   gets its own copies (settings snapshot, cloned tabs, copied
   cookies on the same device) and never follows later parent
   changes, so there is no propagation or cycle to chase.
   Normalisation breaks dangling parents and cycles by making
   the offending item a root; it never deletes user data. */
function cloneJson(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}
function normalizeSectionList(list) {
  const secs = Array.isArray(list) ? list : [];
  const byId = new Map();
  for (const sec of secs) {
    if (sec && sec.id && !byId.has(sec.id)) byId.set(sec.id, sec);
  }
  for (const sec of secs) {
    if (!sec || !sec.id) continue;
    if (sec.id === 'main') sec.parentId = null;
    else if (!sec.parentId || sec.parentId === sec.id || !byId.has(sec.parentId)) {
      sec.parentId = null;
    }
    if (typeof sec.syncEnabled !== 'boolean') sec.syncEnabled = true;
  }
  /* Break cycles: walk each chain, root the first repeat. */
  for (const sec of secs) {
    if (!sec || !sec.id) continue;
    const seen = new Set([sec.id]);
    let cur = sec;
    while (cur && cur.parentId) {
      if (seen.has(cur.parentId)) {
        cur.parentId = null;
        break;
      }
      seen.add(cur.parentId);
      cur = byId.get(cur.parentId);
    }
  }
  return secs;
}
function normalizeSections(sections) {
  if (!sections || typeof sections !== 'object') return sections;
  for (const mode of Object.keys(sections)) {
    normalizeSectionList(sections[mode]);
  }
  return sections;
}
function sectionAncestors(list, sectionId) {
  const secs = normalizeSectionList(cloneJson(list || []));
  const byId = new Map(secs.map((s) => [s.id, s]));
  const out = [];
  const seen = new Set();
  let cur = byId.get(sectionId);
  while (cur && cur.parentId && !seen.has(cur.parentId)) {
    seen.add(cur.parentId);
    cur = byId.get(cur.parentId);
    if (cur) out.unshift(cur);
  }
  return out;
}
function sectionTreeRows(list) {
  const secs = (list || []).filter((s) => s && s.id);
  const byId = new Map(secs.map((s) => [s.id, s]));
  const children = new Map();
  const roots = [];
  for (const sec of secs) {
    const parent =
      sec.parentId && sec.parentId !== sec.id && byId.has(sec.parentId)
        ? sec.parentId
        : null;
    if (!parent) roots.push(sec);
    else {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(sec);
    }
  }
  const rows = [];
  const seen = new Set();
  const walk = (sec, depth) => {
    if (!sec || seen.has(sec.id)) return;
    seen.add(sec.id);
    const kids = children.get(sec.id) || [];
    rows.push({ section: sec, depth, childCount: kids.length });
    for (const kid of kids) walk(kid, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  /* Anything left is in a cycle (normalisation normally breaks
     these first); surface it as a root rather than hiding it. */
  for (const sec of secs) if (!seen.has(sec.id)) walk(sec, 0);
  return rows;
}
function canSetSectionParent(list, sectionId, parentId) {
  if (!sectionId || sectionId === 'main') return false;
  if (!parentId) return true;
  if (parentId === sectionId) return false;
  const secs = list || [];
  if (!secs.some((s) => s.id === sectionId)) return false;
  if (!secs.some((s) => s.id === parentId)) return false;
  /* Reject when the new parent is inside the section's subtree. */
  const rows = sectionTreeRows(secs);
  const start = rows.findIndex((r) => r.section.id === sectionId);
  if (start < 0) return false;
  const depth = rows[start].depth;
  for (let i = start + 1; i < rows.length; i++) {
    if (rows[i].depth <= depth) break;
    if (rows[i].section.id === parentId) return false;
  }
  return true;
}
function setSectionParent(list, sectionId, parentId, now) {
  if (!canSetSectionParent(list, sectionId, parentId)) return false;
  const sec = (list || []).find((s) => s.id === sectionId);
  sec.parentId = parentId || null;
  sec.updatedAt = now || Date.now();
  normalizeSectionList(list);
  return true;
}
function normalizeTabs(tabs) {
  const list = Array.isArray(tabs) ? tabs : [];
  const byId = new Map();
  for (const tab of list) {
    if (tab && tab.id && !byId.has(tab.id)) byId.set(tab.id, tab);
  }
  for (const tab of list) {
    if (!tab || !tab.id) continue;
    const parent = tab.parentTabId ? byId.get(tab.parentTabId) : null;
    if (!parent || parent.id === tab.id || parent.mode !== tab.mode) {
      tab.parentTabId = null;
    }
  }
  for (const tab of list) {
    if (!tab || !tab.id) continue;
    const seen = new Set([tab.id]);
    let cur = tab;
    while (cur && cur.parentTabId) {
      if (seen.has(cur.parentTabId)) {
        cur.parentTabId = null;
        break;
      }
      seen.add(cur.parentTabId);
      cur = byId.get(cur.parentTabId);
    }
  }
  return list;
}
function tabTreeRows(tabs) {
  const list = (tabs || []).filter((t) => t && t.id);
  const byId = new Map(list.map((t) => [t.id, t]));
  const children = new Map();
  const roots = [];
  for (const tab of list) {
    const parent =
      tab.parentTabId && tab.parentTabId !== tab.id && byId.has(tab.parentTabId)
        ? tab.parentTabId
        : null;
    if (!parent) roots.push(tab);
    else {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(tab);
    }
  }
  const rows = [];
  const seen = new Set();
  const walk = (tab, depth) => {
    if (!tab || seen.has(tab.id)) return;
    seen.add(tab.id);
    const kids = children.get(tab.id) || [];
    rows.push({ tab, depth, childCount: kids.length });
    for (const kid of kids) walk(kid, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  for (const tab of list) if (!seen.has(tab.id)) walk(tab, 0);
  return rows;
}
function canSetTabParent(tabs, tabId, parentTabId) {
  if (!tabId) return false;
  if (!parentTabId) return true;
  if (parentTabId === tabId) return false;
  const tab = (tabs || []).find((t) => t.id === tabId);
  const parent = (tabs || []).find((t) => t.id === parentTabId);
  if (!tab || !parent || tab.mode !== parent.mode) return false;
  const rows = tabTreeRows(tabs);
  const start = rows.findIndex((r) => r.tab.id === tabId);
  if (start < 0) return false;
  const depth = rows[start].depth;
  for (let i = start + 1; i < rows.length; i++) {
    if (rows[i].depth <= depth) break;
    if (rows[i].tab.id === parentTabId) return false;
  }
  return true;
}
function setTabParent(tabs, tabId, parentTabId) {
  if (!canSetTabParent(tabs, tabId, parentTabId)) return false;
  const tab = (tabs || []).find((t) => t.id === tabId);
  tab.parentTabId = parentTabId || null;
  normalizeTabs(tabs);
  return true;
}
/* Detach the selected nodes from a tab's tree (move, not copy):
   selected nodes keep their ids and their relationships with
   each other under a fresh home root; unselected descendants of
   selected nodes stay behind, re-parented to their nearest
   unselected ancestor. The source root itself never moves.
   Returns {nodes, rootId, movedIds, rootNodeIds, anchorId,
   sourceCurrentId, currentNodeId} or null when nothing valid
   was selected. Mutates tab.nodes / tab.currentNodeId. */
function detachTreeSelection(tab, selectedIds, opts) {
  const o = opts || {};
  if (!tab || !tab.nodes || !tab.rootId || !tab.nodes[tab.rootId]) return null;
  const selected = new Set(
    (selectedIds || []).filter(
      (id) => id && id !== tab.rootId && tab.nodes[id]
    )
  );
  if (!selected.size) return null;
  const nodes = tab.nodes;
  const roots = [...selected].filter(
    (id) => !selected.has(nodes[id].parentId)
  );
  if (!roots.length) return null;
  const anchorId =
    nodes[roots[0]].parentId && nodes[nodes[roots[0]].parentId]
      ? nodes[roots[0]].parentId
      : tab.rootId;
  const nearestKeptAncestor = (id) => {
    let cur = nodes[id] ? nodes[nodes[id].parentId] : null;
    const seen = new Set();
    while (cur && selected.has(cur.id) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = nodes[cur.parentId];
    }
    return cur ? cur.id : tab.rootId;
  };
  /* Unselected children of selected nodes stay in the source. */
  const reparented = [];
  for (const id of selected) {
    for (const childId of [...(nodes[id].children || [])]) {
      if (!nodes[childId] || selected.has(childId)) continue;
      const targetId = nearestKeptAncestor(id);
      nodes[childId].parentId = targetId;
      reparented.push(childId);
    }
  }
  const newRoot = createNode(
    'paradox://home',
    o.homeTitle || '',
    null,
    o.now
  );
  const movedNodes = {};
  movedNodes[newRoot.id] = newRoot;
  for (const id of selected) {
    const node = nodes[id];
    node.children = (node.children || []).filter((c) => selected.has(c));
    if (node.lastChildId && !selected.has(node.lastChildId)) {
      node.lastChildId = node.children.length
        ? node.children[node.children.length - 1]
        : null;
    }
    movedNodes[id] = node;
  }
  for (const id of roots) {
    movedNodes[id].parentId = newRoot.id;
    newRoot.children.push(id);
  }
  newRoot.lastChildId = roots[roots.length - 1] || null;
  /* Remove moved nodes from the source and repair kept lists. */
  for (const id of Object.keys(nodes)) {
    if (selected.has(id)) continue;
    const node = nodes[id];
    node.children = (node.children || []).filter(
      (c) => nodes[c] && !selected.has(c)
    );
    for (const childId of reparented) {
      if (nodes[childId].parentId === id && !node.children.includes(childId)) {
        node.children.push(childId);
      }
    }
    if (node.lastChildId && selected.has(node.lastChildId)) {
      node.lastChildId = node.children.length
        ? node.children[node.children.length - 1]
        : null;
    }
  }
  for (const id of selected) delete nodes[id];
  let sourceCurrentId = tab.currentNodeId;
  if (!nodes[sourceCurrentId]) {
    sourceCurrentId = nodes[anchorId] ? anchorId : tab.rootId;
    tab.currentNodeId = sourceCurrentId;
  }
  const currentNodeId =
    o.currentNodeId && selected.has(o.currentNodeId)
      ? o.currentNodeId
      : roots[0];
  return {
    nodes: movedNodes,
    rootId: newRoot.id,
    movedIds: [...selected],
    rootNodeIds: roots,
    anchorId,
    sourceCurrentId,
    currentNodeId
  };
}
/* Snapshot-clone a tab for inheritance: new tab id and new node
   ids (so the copy is independent), parent pointers recorded,
   settings snapshot deep-copied. Cookies are copied separately
   by the main process on the same device; they are never part
   of this object or of sync. */
function cloneTabForInheritance(tab, opts) {
  const o = opts || {};
  if (!tab || !tab.nodes) return null;
  const idMap = new Map();
  for (const id of Object.keys(tab.nodes)) idMap.set(id, uid('node'));
  const nodes = {};
  for (const [oldId, node] of Object.entries(tab.nodes)) {
    const copy = cloneJson(node);
    copy.id = idMap.get(oldId);
    copy.parentId = node.parentId ? idMap.get(node.parentId) || null : null;
    copy.children = (node.children || [])
      .map((c) => idMap.get(c))
      .filter(Boolean);
    copy.lastChildId = node.lastChildId
      ? idMap.get(node.lastChildId) || null
      : null;
    if (copy.teleporterJump) delete copy.teleporterJump;
    nodes[copy.id] = copy;
  }
  const now = o.now || Date.now();
  return {
    id: uid('tab'),
    mode: tab.mode,
    sectionId: o.sectionId || tab.sectionId || 'main',
    nodes,
    rootId: idMap.get(tab.rootId),
    currentNodeId: idMap.get(tab.currentNodeId) || idMap.get(tab.rootId),
    expiresAt: tab.expiresAt || null,
    createdAt: now,
    parentTabId: tab.id,
    inheritedFromTabId: tab.id,
    inheritedAt: now,
    inheritedSettings: cloneJson(
      o.settings != null ? o.settings : tab.inheritedSettings || null
    )
  };
}
function sectionSyncEnabled(section) {
  return !section || section.syncEnabled !== false;
}

/* ---------- sync payload ----------
   What ParadoX-to-ParadoX sync carries: bookmarks, library,
   settings, normal/temp section layout, widgets, tile order,
   shortcuts and normal-mode search history. Never carried:
   the password vault, cookies/login state, secret-mode data
   (sections included), temp tabs, open tabs/worldlines, or
   favicon cache. The payload is encrypted with the user's
   passphrase in the main process before it leaves the app;
   the sync server only ever stores ciphertext.
 *
 * Merge rule (conflict): item-wise union by id for bookmarks /
 * library / widgets / sections, so additions from both sides
 * survive; when the same id differs, the side whose document
 * is newer (updatedAt) wins that item. Settings, tile order,
 * shortcuts and search history come from the newer document.
 * Known limitation: deletions do not propagate — an item
 * deleted on one side can come back from the other side's
 * union until both sides have synced past the deletion. */

/* ---------- Teleporter ----------
   A Teleporter links two history nodes, possibly in
   different trees (tabs), sections or modes. One node can
   carry several. The link stores both ends with enough
   reconnect info (tab / mode / section / node id / URL /
   title) that it survives the far node being deleted: it
   goes dormant (shown faded, cannot be jumped through)
   and reconnects when the node reappears — same node id
   first, otherwise the newest node with the same URL. */
const TELEPORTER_COLORS = [
  '#8b5cf6', '#22c55e', '#f59e0b', '#ec4899',
  '#06b6d4', '#ef4444', '#3b82f6', '#a3e635'
];
function teleporterEndpoint(entry) {
  if (!entry) return null;
  return {
    tabId: entry.tabId || null,
    mode: entry.mode || 'normal',
    sectionId: entry.sectionId || 'main',
    nodeId: entry.nodeId || null,
    url: entry.url || '',
    title: entry.title || ''
  };
}
function createTeleporter(a, b, name, color, now) {
  return {
    id: uid('teleporter'),
    a: teleporterEndpoint(a),
    b: teleporterEndpoint(b),
    name: String(name || '').slice(0, 60),
    color: TELEPORTER_COLORS.includes(color) ? color : TELEPORTER_COLORS[0],
    createdAt: now || Date.now(),
    updatedAt: now || Date.now()
  };
}
function normalizeTeleporters(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const l of raw) {
    if (!l || typeof l !== 'object' || !l.id || seen.has(l.id)) continue;
    const a = teleporterEndpoint(l.a);
    const b = teleporterEndpoint(l.b);
    if (!a || !b || (!a.nodeId && !a.url) || (!b.nodeId && !b.url)) continue;
    seen.add(l.id);
    out.push({
      id: String(l.id),
      a,
      b,
      name: String(l.name || '').slice(0, 60),
      color: TELEPORTER_COLORS.includes(l.color)
        ? l.color
        : TELEPORTER_COLORS[0],
      createdAt: Number(l.createdAt) || 0,
      updatedAt: Number(l.updatedAt) || Number(l.createdAt) || 0
    });
  }
  return out;
}
/* Resolve one end of a link against live node entries
   ({tabId, mode, sectionId, nodeId, url, title,
   lastOpenedAt}). Exact tab+node first, then the same node
   id in any tab (tab restored / moved), then the newest
   node with the same URL. Returns {entry, via} or null
   when dormant. excludeNodeId keeps a URL reconnect from
   landing on the link's other end. */
function resolveTeleporterEnd(end, entries, excludeNodeId) {
  if (!end || !Array.isArray(entries)) return null;
  const live = entries.filter((e) => e && e.nodeId);
  let hit = live.find(
    (e) => e.tabId === end.tabId && e.nodeId === end.nodeId
  );
  if (hit) return { entry: hit, via: 'id' };
  hit = live.find((e) => e.nodeId === end.nodeId);
  if (hit) return { entry: hit, via: 'id' };
  if (end.url) {
    const same = live
      .filter((e) => e.url === end.url && e.nodeId !== excludeNodeId)
      .sort(
        (x, y) =>
          (y.lastOpenedAt || y.createdAt || 0) -
          (x.lastOpenedAt || x.createdAt || 0)
      );
    if (same.length) return { entry: same[0], via: 'url' };
  }
  return null;
}
/* Portals visible from one node: every link touching it
   (by exact tab+node, or by node id alone after a tab
   restore), with the far end resolved or dormant. A jump
   record node carries teleporterJump.linkId; pass it as
   extraLinkId so the return portal shows from the record
   too. Returns [{link, side, other, resolved, dormant}]
   where side is the near end ('a' | 'b') and other is the
   stored far end. */
function teleportersForNode(links, tabId, nodeId, entries, extraLinkId) {
  const out = [];
  for (const link of normalizeTeleporters(links)) {
    let side = null;
    for (const s of ['a', 'b']) {
      const end = link[s];
      if (
        end.nodeId === nodeId &&
        (!end.tabId || !tabId || end.tabId === tabId)
      ) {
        side = s;
        break;
      }
    }
    if (!side && extraLinkId && link.id === extraLinkId) {
      /* Standing on a jump record: the return portal leads
         back to the end we came from, which the record
         stores; the caller passes it via extraSide. Here
         default to 'b' as the far end. */
      side = 'a';
    }
    if (!side) continue;
    const otherSide = side === 'a' ? 'b' : 'a';
    const other = link[otherSide];
    const resolved = resolveTeleporterEnd(other, entries, nodeId);
    out.push({
      link,
      side,
      otherSide,
      other,
      resolved: resolved ? resolved.entry : null,
      via: resolved ? resolved.via : null,
      dormant: !resolved
    });
  }
  return out;
}

/* Section-unit sync (Pararel extension of the sync payload).
   The legacy fields keep their shape so ParadoX can still read
   the document: sections.normal/temp now contain only sections
   whose sync toggle is ON. The full per-section data (section
   record + its tabs/worldlines) lives under pararelSectionSync,
   which older clients ignore — and which mergeSyncData below
   preserves instead of dropping, like every unknown top-level
   field. Turning a section OFF records a tombstone in
   pararelSectionSync.disabled so an older enabled copy coming
   back through union merge does not silently turn it on again.
   Never carried, per section or otherwise: cookies, login
   state, the password vault, one-time codes, secret-mode data.
   A section's cookieGroup is stripped (it names a local storage
   partition; the receiving device starts signed out). */
const SYNC_KNOWN_FIELDS = new Set([
  'syncVersion', 'updatedAt', 'bookmarks', 'library', 'widgets',
  'tileOrder', 'sections', 'activeSection', 'settings',
  'shortcuts', 'searchHistory', 'teleporters', 'seededWebApps',
  'pararelSectionSync'
]);
function sanitizeSettingsForSync(settings) {
  const out = cloneJson(settings || {});
  if (out && typeof out === 'object') {
    for (const key of Object.keys(out)) {
      if (/api[-_]?key|token|password|passphrase|secret|otp|one[-_]?time/i.test(key)) {
        delete out[key];
      }
    }
  }
  return out;
}
function sanitizeSectionForSync(section) {
  if (!section || !section.id) return null;
  const out = cloneJson(section);
  delete out.cookieGroup;
  if (out.inheritedSettings) {
    out.inheritedSettings = sanitizeSettingsForSync(out.inheritedSettings);
  }
  if (out.settingsSnapshot) {
    out.settingsSnapshot = sanitizeSettingsForSync(out.settingsSnapshot);
  }
  out.syncEnabled = true;
  return out;
}
function sanitizeTabForSync(tab) {
  if (!tab || !tab.id || tab.mode === 'secret') return null;
  const out = cloneJson(tab);
  delete out.cookieGroup;
  if (out.inheritedSettings) {
    out.inheritedSettings = sanitizeSettingsForSync(out.inheritedSettings);
  }
  return out;
}
function syncDisabledRecords(state) {
  const byKey = new Map();
  const put = (mode, id, updatedAt) => {
    if (!mode || !id) return;
    const key = mode + ':' + id;
    const prev = byKey.get(key);
    if (!prev || (updatedAt || 0) >= (prev.updatedAt || 0)) {
      byKey.set(key, { mode, id, updatedAt: updatedAt || 0 });
    }
  };
  for (const rec of (state && state.syncSectionDisabled) || []) {
    if (rec) put(rec.mode, rec.id, rec.updatedAt);
  }
  for (const mode of ['normal', 'temp']) {
    for (const sec of (state && state.sections && state.sections[mode]) || []) {
      if (sec && sec.syncEnabled === false) {
        put(mode, sec.id, sec.syncUpdatedAt || sec.updatedAt || 0);
      }
    }
  }
  return [...byKey.values()];
}
function extractSyncData(state, now) {
  const st = state || {};
  const clone = (v) => JSON.parse(JSON.stringify(v == null ? null : v));
  normalizeSections(st.sections || {});
  const disabled = syncDisabledRecords(st);
  const disabledKeys = new Set(disabled.map((r) => r.mode + ':' + r.id));
  const enabledSections = { normal: [], temp: [] };
  const pararelSectionSync = { version: 1, normal: {}, temp: {}, disabled };
  for (const mode of ['normal', 'temp']) {
    for (const sec of (st.sections && st.sections[mode]) || []) {
      if (!sec || !sec.id) continue;
      if (!sectionSyncEnabled(sec) || disabledKeys.has(mode + ':' + sec.id)) {
        continue;
      }
      const clean = sanitizeSectionForSync(sec);
      enabledSections[mode].push(clean);
      pararelSectionSync[mode][sec.id] = {
        section: clean,
        tabs: (st.tabs || [])
          .filter((t) => t && t.mode === mode && t.sectionId === sec.id)
          .map(sanitizeTabForSync)
          .filter(Boolean),
        updatedAt: sec.syncUpdatedAt || sec.updatedAt || sec.createdAt || 0
      };
    }
    if (!enabledSections[mode].some((sec) => sec.id === 'main')) {
      /* Legacy readers expect a main section. If main itself is
         sync-OFF, send a bare placeholder (no name/settings/tabs
         beyond the well-known id) rather than its real record. */
      enabledSections[mode].unshift({ id: 'main', name: 'メイン' });
    }
  }
  const activeFor = (mode) => {
    const id = (st.activeSection && st.activeSection[mode]) || 'main';
    return enabledSections[mode].some((sec) => sec.id === id) &&
      !disabledKeys.has(mode + ':' + id)
      ? id
      : 'main';
  };
  /* Global settings: when the active normal section is sync-OFF
     its snapshot must not leak through the global field; fall
     back to the main section's snapshot when one exists. */
  let settings = st.settings || {};
  const activeNormal = (st.sections && st.sections.normal || []).find(
    (sec) => sec.id === ((st.activeSection && st.activeSection.normal) || 'main')
  );
  if (activeNormal && !sectionSyncEnabled(activeNormal)) {
    const main = (st.sections.normal || []).find((sec) => sec.id === 'main');
    settings = (main && (main.settingsSnapshot || main.inheritedSettings)) || {};
  }
  const data = {
    syncVersion: 1,
    updatedAt: now || Date.now(),
    bookmarks: clone(st.bookmarks || []),
    library: clone(st.library || []),
    widgets: clone(st.widgets || []),
    tileOrder: clone(st.tileOrder || []),
    sections: enabledSections,
    activeSection: { normal: activeFor('normal'), temp: activeFor('temp') },
    settings: sanitizeSettingsForSync(settings),
    shortcuts: clone(st.shortcuts || {}),
    searchHistory: clone(st.searchHistory || []),
    /* Teleporter links sync only when both ends are normal mode
       AND both sections are sync-ON: a link touching a sync-OFF
       (or secret/temp) section would leak its node URL/title. */
    teleporters: clone(
      (st.teleporters || []).filter(
        (l) =>
          l && l.a && l.b &&
          l.a.mode === 'normal' && l.b.mode === 'normal' &&
          !disabledKeys.has('normal:' + (l.a.sectionId || 'main')) &&
          !disabledKeys.has('normal:' + (l.b.sectionId || 'main'))
      )
    ),
    seededWebApps: st.seededWebApps === true,
    pararelSectionSync
  };
  /* Unknown fields preserved from a previous merge round-trip
     instead of being dropped (forward compatibility). */
  if (st.syncExtras && typeof st.syncExtras === 'object') {
    for (const [key, value] of Object.entries(st.syncExtras)) {
      if (!SYNC_KNOWN_FIELDS.has(key)) data[key] = clone(value);
    }
  }
  return data;
}

function mergeSyncItems(localItems, remoteItems, localNewer) {
  const byId = new Map();
  const order = [];
  const put = (item, overwrite) => {
    if (!item || typeof item !== 'object' || !item.id) return;
    if (!byId.has(item.id)) order.push(item.id);
    if (overwrite || !byId.has(item.id)) byId.set(item.id, item);
  };
  /* Older side first, newer side overwrites same-id items;
     order follows the newer side where possible. */
  const older = localNewer ? remoteItems : localItems;
  const newer = localNewer ? localItems : remoteItems;
  for (const item of older || []) put(item, false);
  for (const item of newer || []) put(item, true);
  const newerIds = (newer || []).filter((i) => i && i.id).map((i) => i.id);
  const rest = order.filter((id) => !newerIds.includes(id));
  return newerIds.concat(rest).map((id) => byId.get(id));
}

function mergeSectionSync(local, remote, localNewer) {
  const out = { version: 1, normal: {}, temp: {}, disabled: [] };
  const disabledByKey = new Map();
  for (const doc of [local, remote]) {
    const recs =
      (doc && doc.pararelSectionSync && doc.pararelSectionSync.disabled) || [];
    for (const rec of recs) {
      if (!rec || !rec.mode || !rec.id) continue;
      const key = rec.mode + ':' + rec.id;
      const prev = disabledByKey.get(key);
      if (!prev || (rec.updatedAt || 0) >= (prev.updatedAt || 0)) {
        disabledByKey.set(key, {
          mode: rec.mode,
          id: rec.id,
          updatedAt: rec.updatedAt || 0
        });
      }
    }
  }
  for (const mode of ['normal', 'temp']) {
    const ids = new Set();
    for (const doc of [local, remote]) {
      const entries =
        (doc && doc.pararelSectionSync && doc.pararelSectionSync[mode]) || {};
      for (const id of Object.keys(entries)) ids.add(id);
    }
    for (const id of ids) {
      const l =
        local && local.pararelSectionSync && local.pararelSectionSync[mode]
          ? local.pararelSectionSync[mode][id]
          : null;
      const r =
        remote && remote.pararelSectionSync && remote.pararelSectionSync[mode]
          ? remote.pararelSectionSync[mode][id]
          : null;
      const winner = l && r ? (localNewer ? l : r) : l || r;
      const loser = winner === l ? r : l;
      if (!winner || !winner.section) continue;
      const entryUpdatedAt = Math.max(
        winner.updatedAt || 0,
        (loser && loser.updatedAt) || 0
      );
      const disabled = disabledByKey.get(mode + ':' + id);
      if (disabled && (disabled.updatedAt || 0) >= entryUpdatedAt) {
        continue; /* OFF tombstone wins over an older enabled copy */
      }
      if (disabled) disabledByKey.delete(mode + ':' + id);
      out[mode][id] = {
        section: sanitizeSectionForSync(winner.section),
        tabs: mergeSyncItems(
          (l && l.tabs) || [],
          (r && r.tabs) || [],
          localNewer
        )
          .map(sanitizeTabForSync)
          .filter(Boolean),
        updatedAt: entryUpdatedAt
      };
    }
  }
  out.disabled = [...disabledByKey.values()];
  return out;
}

function mergeSyncData(local, remote) {
  if (!remote || typeof remote !== 'object') return local;
  if (!local || typeof local !== 'object') return remote;
  const localNewer = (local.updatedAt || 0) >= (remote.updatedAt || 0);
  const newer = localNewer ? local : remote;
  const older = localNewer ? remote : local;
  const pararelSectionSync = mergeSectionSync(local, remote, localNewer);
  const disabledKeys = new Set(
    pararelSectionSync.disabled.map((r) => r.mode + ':' + r.id)
  );
  const merged = {
    syncVersion: 1,
    updatedAt: Math.max(local.updatedAt || 0, remote.updatedAt || 0),
    bookmarks: mergeSyncItems(local.bookmarks, remote.bookmarks, localNewer),
    library: mergeSyncItems(local.library, remote.library, localNewer),
    widgets: mergeSyncItems(local.widgets, remote.widgets, localNewer),
    tileOrder: newer.tileOrder || [],
    sections: { normal: [], temp: [] },
    activeSection: newer.activeSection || { normal: 'main', temp: 'main' },
    settings: newer.settings || {},
    shortcuts: newer.shortcuts || {},
    searchHistory: newer.searchHistory || [],
    teleporters: mergeSyncItems(local.teleporters, remote.teleporters, localNewer)
      .filter(
        (l) =>
          l && l.a && l.b &&
          !disabledKeys.has('normal:' + (l.a.sectionId || 'main')) &&
          !disabledKeys.has('normal:' + (l.b.sectionId || 'main'))
      ),
    seededWebApps: local.seededWebApps === true || remote.seededWebApps === true,
    pararelSectionSync
  };
  for (const mode of ['normal', 'temp']) {
    let list = mergeSyncItems(
      local.sections && local.sections[mode],
      remote.sections && remote.sections[mode],
      localNewer
    ).filter((sec) => !disabledKeys.has(mode + ':' + sec.id));
    /* Section-sync entries are authoritative for enabled
       sections (they carry parentId / inheritance fields). */
    for (const entry of Object.values(pararelSectionSync[mode])) {
      const clean = sanitizeSectionForSync(entry.section);
      const idx = list.findIndex((sec) => sec.id === clean.id);
      if (idx >= 0) list[idx] = clean;
      else list.push(clean);
    }
    list = list.map((sec) => sanitizeSectionForSync(sec)).filter(Boolean);
    if (!list.some((sec) => sec.id === 'main')) {
      list.unshift({ id: 'main', name: 'メイン' });
    }
    merged.sections[mode] = list;
    if (disabledKeys.has(mode + ':' + merged.activeSection[mode])) {
      merged.activeSection[mode] = 'main';
    }
  }
  /* Preserve unknown top-level fields from both sides (newer
     wins) instead of dropping them. */
  for (const doc of [older, newer]) {
    for (const [key, value] of Object.entries(doc)) {
      if (!SYNC_KNOWN_FIELDS.has(key)) merged[key] = cloneJson(value);
    }
  }
  return merged;
}

/* Apply a merged sync document onto local state in place.
   Secret sections/tabs and everything not in the payload are
   left untouched. Local sync-OFF sections (and their tabs)
   survive an apply; enabled sections gain/refresh their tabs
   from pararelSectionSync by union (deletions do not
   propagate, matching the rest of sync). */
function applySyncData(state, data) {
  if (!state || !data || typeof data !== 'object') return state;
  if (Array.isArray(data.bookmarks)) state.bookmarks = data.bookmarks;
  if (Array.isArray(data.library)) state.library = data.library;
  if (Array.isArray(data.widgets)) state.widgets = data.widgets;
  if (Array.isArray(data.tileOrder)) state.tileOrder = data.tileOrder;
  const disabled = syncDisabledRecords({
    sections: state.sections,
    syncSectionDisabled:
      (data.pararelSectionSync && data.pararelSectionSync.disabled) || []
  });
  const disabledKeys = new Set(disabled.map((r) => r.mode + ':' + r.id));
  state.syncSectionDisabled = disabled;
  if (data.sections) {
    if (!state.sections) state.sections = {};
    for (const mode of ['normal', 'temp']) {
      if (!Array.isArray(data.sections[mode])) continue;
      const localList = state.sections[mode] || [];
      const localById = new Map(localList.map((s) => [s.id, s]));
      const next = [];
      for (const sec of data.sections[mode]) {
        if (!sec || !sec.id) continue;
        if (disabledKeys.has(mode + ':' + sec.id)) {
          const localSec = localById.get(sec.id);
          if (localSec) {
            localSec.syncEnabled = false;
            next.push(localSec);
          }
          continue;
        }
        const localSec = localById.get(sec.id);
        const mergedSec = Object.assign({}, localSec || {}, cloneJson(sec));
        /* Local-only fields never come from sync. */
        if (localSec && localSec.cookieGroup) {
          mergedSec.cookieGroup = localSec.cookieGroup;
        } else {
          delete mergedSec.cookieGroup;
        }
        mergedSec.syncEnabled = true;
        next.push(mergedSec);
      }
      /* Local sections absent from the payload are kept: sync-OFF
         ones by design, enabled ones because deletions do not
         propagate. */
      for (const sec of localList) {
        if (!next.some((s) => s.id === sec.id)) next.push(sec);
      }
      if (!next.some((s) => s.id === 'main')) {
        next.unshift({ id: 'main', name: 'メイン', parentId: null, syncEnabled: true });
      }
      state.sections[mode] = next;
    }
  }
  normalizeSections(state.sections || {});
  /* Per-section tabs/worldlines for sync-ON sections. */
  if (data.pararelSectionSync && Array.isArray(state.tabs)) {
    for (const mode of ['normal', 'temp']) {
      const entries = data.pararelSectionSync[mode] || {};
      for (const [sectionId, entry] of Object.entries(entries)) {
        if (disabledKeys.has(mode + ':' + sectionId)) continue;
        if (!(state.sections[mode] || []).some((s) => s.id === sectionId)) {
          continue;
        }
        for (const remoteTab of (entry && entry.tabs) || []) {
          const clean = sanitizeTabForSync(remoteTab);
          if (!clean || clean.mode !== mode) continue;
          clean.sectionId = sectionId;
          const idx = state.tabs.findIndex((t) => t.id === clean.id);
          if (idx >= 0) {
            if (state.tabs[idx].mode === mode) state.tabs[idx] = clean;
          } else {
            state.tabs.push(clean);
          }
        }
      }
    }
    normalizeTabs(state.tabs);
  }
  if (data.activeSection) {
    if (!state.activeSection) state.activeSection = {};
    for (const mode of ['normal', 'temp']) {
      const id = data.activeSection[mode];
      if (
        id &&
        !disabledKeys.has(mode + ':' + id) &&
        (state.sections[mode] || []).some((sec) => sec.id === id)
      ) {
        state.activeSection[mode] = id;
      }
    }
  }
  if (data.settings && typeof data.settings === 'object') {
    state.settings = data.settings;
  }
  if (data.shortcuts && typeof data.shortcuts === 'object') {
    state.shortcuts = data.shortcuts;
  }
  if (Array.isArray(data.searchHistory)) {
    state.searchHistory = data.searchHistory;
  }
  if (Array.isArray(data.teleporters)) {
    /* Union with local links so secret / temp / sync-OFF links
       (never synced) survive an apply; synced ids win. */
    const byId = new Map();
    for (const l of state.teleporters || []) if (l && l.id) byId.set(l.id, l);
    for (const l of data.teleporters) if (l && l.id) byId.set(l.id, l);
    state.teleporters = normalizeTeleporters([...byId.values()]);
  }
  if (data.seededWebApps === true) state.seededWebApps = true;
  const extras = {};
  for (const [key, value] of Object.entries(data)) {
    if (!SYNC_KNOWN_FIELDS.has(key)) extras[key] = cloneJson(value);
  }
  if (Object.keys(extras).length) state.syncExtras = extras;
  return state;
}

const ParadoxLogic = {
  DAY_MS,
  WORLDLINE_RETENTION_MS,
  uid,
  expiryForDays,
  createNode,
  addChild,
  pathTo,
  subtreeIds,
  lastOpenedNodeId,
  mainlineIds,
  nodeExpiry,
  protectedIds,
  pruneWorldline,
  forwardTarget,
  branchChildren,
  backTarget,
  backAncestors,
  miniTreeColumns,
  crossNeighbourhood,
  crossMove,
  crossMoveVertical,
  crossMoveCascadeLayout,
  crossMoveTreeView,
  treeViewRelatives,
  gravityLayout,
  crossMoveGravity,
  SEARCH_ENGINES,
  searchEngineById,
  searchUrl,
  looksLikeUrl,
  truncateText,
  shortUrlLabel,
  hashOnlyChange,
  navDecision,
  pickModeTab,
  splitTerms,
  searchMatch,
  suggestMatches,
  deleteSection,
  autoSectionName,
  normalizeSectionList,
  normalizeSections,
  sectionAncestors,
  sectionTreeRows,
  canSetSectionParent,
  setSectionParent,
  normalizeTabs,
  tabTreeRows,
  canSetTabParent,
  setTabParent,
  detachTreeSelection,
  cloneTabForInheritance,
  sectionSyncEnabled,
  sanitizeSectionForSync,
  sanitizeTabForSync,
  deleteNodeOnly,
  deleteSubtree,
  clearTreeHistory,
  shortcutAction,
  crossKeyRoute,
  SHORTCUT_ACTIONS,
  DEFAULT_SHORTCUTS,
  comboFromInput,
  effectiveShortcuts,
  shortcutConflict,
  shortcutLabel,
  isPlainShortcutCombo,
  formatRemaining,
  evalExpression,
  normalizeTileOrder,
  removeSeededLineBookmarks,
  moveTileOrder,
  dateKeyLocal,
  shouldShowSplash,
  browserIdentity,
  electronUserAgent,
  userAgentForUrl,
  brandListHeader,
  addBrandToHeader,
  applyClientHints,
  isGoogleSignInUrl,
  safePartitionId,
  cookieGroupOf,
  sectionPartition,
  partitionForTab,
  isParadoxPartition,
  flattenTree,
  formatOpenedTime,
  originOfUrl,
  orderFaviconUrls,
  parseFaviconLinks,
  pruneFaviconCache,
  FAVICON_CACHE_MAX_ENTRIES,
  FAVICON_CACHE_MAX_CHARS,
  FAVICON_ENTRY_MAX_CHARS,
  FAVICON_REFRESH_MS,
  downloadModeForPartition,
  sanitizeDownloadFilename,
  uniqueDownloadFilename,
  TELEPORTER_COLORS,
  createTeleporter,
  normalizeTeleporters,
  resolveTeleporterEnd,
  teleportersForNode,
  extractSyncData,
  mergeSyncData,
  applySyncData
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = ParadoxLogic;
}
if (typeof window !== 'undefined') {
  window.ParadoxLogic = ParadoxLogic;
}

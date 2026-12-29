'use strict';
/* ParadoX API sample: list the current tab's worldline tree and
   jump to a node on click. Requires paradoxRead + paradoxWrite
   in manifest.json (shown on the install confirmation screen). */
(async () => {
  const status = document.getElementById('status');
  const box = document.getElementById('nodes');
  try {
    const version = await window.paradox.version();
    const tab = await window.paradox.tabs.current();
    const tree = await window.paradox.tree.get(tab.id);
    status.textContent =
      'Pararel ' + version.app +
        ' / ParadoX API ' + (version.apiVersion || version.api) +
        ' / ' + version.mode + ' / ' + tab.title;
    const byId = new Map(tree.nodes.map((n) => [n.id, n]));
    const walk = (id, depth) => {
      const node = byId.get(id);
      if (!node) return;
      const b = document.createElement('button');
      b.textContent = '　'.repeat(depth) + (node.title || node.url || '(無題)');
      if (id === tree.currentNodeId) b.className = 'current';
      b.onclick = async () => {
        await window.paradox.tree.jump(tab.id, id);
        window.close();
      };
      box.appendChild(b);
      for (const child of node.children) walk(child, depth + 1);
    };
    walk(tree.rootId, 0);
  } catch (err) {
    status.textContent = 'エラー: ' + err.message;
  }
})();

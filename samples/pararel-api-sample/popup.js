'use strict';
/* Pararel API a1.2 sample. Permissions are per feature and
   independent: this sample can read Teleporters and change the
   navigation mode, but creating a Teleporter is denied
   because pararelTeleporterWrite is not declared. */
(async () => {
  const status = document.getElementById('status');
  const pararel = window.pararel;
  const show = async () => {
    const version = await pararel.version();
    const links = await pararel.teleporter.list();
    const nav = await pararel.navigation.get();
    const appearance = await pararel.appearance.get();
    const language = await pararel.language.current();
    const sync = await pararel.sync.status();
    const update = await pararel.update.status();
    const shortcuts = await pararel.shortcuts.list();
    const summarySettings = await pararel.summary.getSettings();
    const sectionTree = await pararel.sectionTree.list();
    const sectionSync = await pararel.sectionSync.list();
    const inheritance = await pararel.inheritance.get();
    status.textContent =
      'Pararel API ' + pararel.apiVersion +
      ' / app ' + version.app + ' / mode ' + version.mode + '\n' +
      'Teleporter: ' + links.length + '件' +
      (links.length
        ? '（' + links.map((l) => l.name || l.id).join(', ') + '）'
        : '') + '\n' +
      '探索方式: ' + nav.mode + ' / 祖先表示: ' + nav.ancestorCount + '\n' +
      'UI: ' + appearance.uiStyle + ' / ' + appearance.theme +
      ' / ' + appearance.colorTheme + '\n' +
      '言語: ' + language.code + '（実効 ' + language.effective + '）\n' +
      '同期: ' + (sync.enabled ? '有効' : '無効') +
      ' / 更新: ' + update.version +
      '（バックアップ ' + (update.backupVersion || 'なし') + '）\n' +
      'ショートカット: ' + shortcuts.length + '件\n' +
      '要約: ' + summarySettings.count + '文 / 訳表示 ' +
      (summarySettings.showTranslation ? 'ON' : 'OFF') + '\n' +
      'セクションツリー: ' +
      sectionTree
        .map((s) => '　'.repeat(s.depth) + s.name)
        .join(' / ') + '\n' +
      'セクション同期: ' +
      sectionSync
        .map((s) => s.name + '=' + (s.syncEnabled ? 'ON' : 'OFF'))
        .join(', ') + '\n' +
      '継承: 親タブ ' +
      (inheritance.tab.parentTabId || 'なし') +
      ' / 親セクション ' +
      (inheritance.section && inheritance.section.parentId
        ? inheritance.section.parentId
        : 'なし');
  };
  try {
    await show();
    document.getElementById('gravity').onclick = async () => {
      await pararel.navigation.set({ mode: 'gravity' });
      await show();
    };
    document.getElementById('cascade').onclick = async () => {
      await pararel.navigation.set({ mode: 'cascade' });
      await show();
    };
    document.getElementById('summary').onclick = async () => {
      try {
        const res = await pararel.summary.summarizePage({
          translate: true,
          target: 'ja'
        });
        status.textContent =
          '要約（' + res.kind + '、全' + res.totalSentences + '文中）:\n' +
          res.sentences
            .map(
              (s, i) =>
                i + 1 + '. ' + s.text +
                (s.translation ? '\n   ' + s.translation : '') +
                (s.page ? '\n   p.' + s.page : '')
            )
            .join('\n');
        if (res.sentences[0]) {
          await pararel.summary.jump(res.sentences[0]);
        }
      } catch (err) {
        status.textContent = '要約エラー: ' + err.message;
      }
    };
    document.getElementById('summary-open').onclick = async () => {
      await pararel.summary.open();
      status.textContent = '要約パネルを開きました';
    };
    document.getElementById('denied').onclick = async () => {
      try {
        await pararel.teleporter.create({ b: {} });
        status.textContent = '作成できてしまいました（権限チェック失敗）';
      } catch (err) {
        status.textContent = '期待どおり拒否: ' + err.message;
      }
    };
  } catch (err) {
    status.textContent = 'エラー: ' + err.message;
  }
})();

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const Ext = require('../src/extensions');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'paradox-ext-test-'));
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* Build a small zip (deflate) from {name: string} for fixtures. */
function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const count = Object.keys(files).length;
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const MANIFEST = JSON.stringify({
  manifest_version: 3,
  name: 'テスト拡張',
  version: '1.2.3',
  description: '説明',
  action: { default_popup: 'popup.html', default_icon: 'icon.png' },
  options_page: 'options.html',
  permissions: ['storage', 'declarativeNetRequest'],
  content_scripts: [
    {
      matches: ['http://127.0.0.1/*'],
      js: ['content.js']
    }
  ]
});

test('install from folder copies into userData and lists it', () => {
  const base = tmpDir();
  const src = path.join(base, 'src-ext');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'manifest.json'), MANIFEST);
  fs.writeFileSync(path.join(src, 'content.js'), 'void 0;');
  const userData = path.join(base, 'userData');
  const installed = Ext.installFromPath(userData, src);
  assert.match(installed.id, /^[a-p]{32}$/);
  assert.equal(installed.name, 'テスト拡張');
  assert.equal(installed.version, '1.2.3');
  assert.equal(installed.popup, 'popup.html');
  assert.equal(installed.options, 'options.html');
  assert.equal(installed.enabled, true);
  assert.ok(
    installed.warnings.some((w) => w.includes('declarativeNetRequest'))
  );
  assert.ok(fs.existsSync(path.join(installed.dir, 'manifest.json')));
  /* Registry must not record the picked path. */
  const registry = fs.readFileSync(
    path.join(userData, 'paradox-extensions.json'),
    'utf8'
  );
  assert.ok(!registry.includes(src));
  const list = Ext.listInstalled(userData);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, installed.id);
  /* Reinstall (update) keeps the id and the enabled flag. */
  Ext.setEnabled(userData, installed.id, false);
  const again = Ext.installFromPath(userData, src);
  assert.equal(again.id, installed.id);
  assert.equal(again.enabled, false);
  Ext.removeInstalled(userData, installed.id);
  assert.equal(Ext.listInstalled(userData).length, 0);
});

test('install from zip and crx, wrapped in one top folder', () => {
  const base = tmpDir();
  const zip = makeZip({
    'my-ext/manifest.json': MANIFEST,
    'my-ext/popup.html': '<p>hi</p>'
  });
  const zipPath = path.join(base, 'ext.zip');
  fs.writeFileSync(zipPath, zip);
  const userData = path.join(base, 'userData');
  const fromZip = Ext.installFromPath(userData, zipPath);
  assert.equal(fromZip.source, 'zip');
  assert.ok(fs.existsSync(path.join(fromZip.dir, 'popup.html')));

  const header = Buffer.alloc(12);
  header.write('Cr24', 0, 'latin1');
  header.writeUInt32LE(3, 4);
  header.writeUInt32LE(4, 8);
  const crx = Buffer.concat([header, Buffer.from([1, 2, 3, 4]), zip]);
  const crxPath = path.join(base, 'ext.crx');
  fs.writeFileSync(crxPath, crx);
  const fromCrx = Ext.installFromPath(userData, crxPath);
  assert.equal(fromCrx.source, 'crx');
  assert.equal(fromCrx.id, fromZip.id);
});

test('zip path traversal is rejected', () => {
  const base = tmpDir();
  const zipPath = path.join(base, 'evil.zip');
  fs.writeFileSync(
    zipPath,
    makeZip({
      'manifest.json': MANIFEST,
      '../evil.txt': 'x'
    })
  );
  assert.throws(
    () => Ext.installFromPath(path.join(base, 'userData'), zipPath),
    /不正なパス/
  );
  assert.ok(!fs.existsSync(path.join(base, 'evil.txt')));
});

test('missing or invalid manifest reports a reason', () => {
  const base = tmpDir();
  const src = path.join(base, 'empty');
  fs.mkdirSync(src);
  assert.throws(
    () => Ext.installFromPath(path.join(base, 'userData'), src),
    /manifest\.json が見つかりません/
  );
  fs.writeFileSync(
    path.join(src, 'manifest.json'),
    JSON.stringify({ manifest_version: 9, name: 'x', version: '1' })
  );
  assert.throws(
    () => Ext.installFromPath(path.join(base, 'userData'), src),
    /manifest_version/
  );
});

test('localized name resolves from _locales', () => {
  const base = tmpDir();
  const src = path.join(base, 'src-ext');
  fs.mkdirSync(path.join(src, '_locales', 'ja'), { recursive: true });
  fs.writeFileSync(
    path.join(src, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: '__MSG_appName__',
      version: '0.1',
      default_locale: 'ja'
    })
  );
  fs.writeFileSync(
    path.join(src, '_locales', 'ja', 'messages.json'),
    JSON.stringify({ appName: { message: 'ローカライズ名' } })
  );
  const installed = Ext.installFromPath(path.join(base, 'userData'), src);
  assert.equal(installed.name, 'ローカライズ名');
});

test('id from manifest key matches the Chrome algorithm shape', () => {
  const key = Buffer.from('fake-der-public-key').toString('base64');
  const id = Ext.extensionIdForManifest({ key }, 'whatever');
  assert.match(id, /^[a-p]{32}$/);
  assert.equal(id, Ext.extensionIdForManifest({ key }, 'other name'));
});

test('permission summary labels permissions and target sites', () => {
  const summary = Ext.permissionSummary({
    manifest_version: 3,
    name: 'x',
    version: '1',
    permissions: ['storage', 'tabs', 'someUnknownPerm'],
    optional_permissions: ['history'],
    host_permissions: ['<all_urls>', 'https://*.example.com/*'],
    optional_host_permissions: ['https://optional.example/*'],
    content_scripts: [
      { matches: ['*://*/*', 'https://news.example/*'], js: ['a.js'] },
      { matches: ['https://news.example/*'], js: ['b.js'] }
    ]
  });
  const byName = Object.fromEntries(
    summary.permissions.map((p) => [p.name, p])
  );
  assert.equal(byName.storage.label, '拡張機能のデータ保存（storage）');
  assert.equal(byName.tabs.label, 'タブ一覧・URLの読み取り（tabs）');
  assert.equal(byName.someUnknownPerm.label, 'someUnknownPerm');
  assert.equal(byName.history.optional, true);
  assert.equal(byName.storage.optional, false);
  const labels = summary.sites.map((s) => s.label);
  /* all-urls patterns collapse into one すべてのサイト. */
  assert.deepEqual(labels, [
    'すべてのサイト',
    'https://*.example.com/*',
    'https://optional.example/*',
    'https://news.example/*'
  ]);
  assert.equal(summary.sites[0].optional, false);
  assert.equal(summary.sites[2].optional, true);
});

test('paradox API permissions: required only, labelled for confirm', () => {
  assert.deepEqual(Ext.paradoxPermissions({ permissions: ['paradoxRead'] }), {
    read: true,
    write: false,
    library: false,
    bookmarks: false,
    downloads: false,
    pdfRead: false,
    pdfControl: false,
    pdfWrite: false,
    pararel: {
      teleporterRead: false,
      teleporterWrite: false,
      navigationRead: false,
      navigationWrite: false,
      translationRead: false,
      translationWrite: false,
      appearanceRead: false,
      appearanceWrite: false,
      languageRead: false,
      languageWrite: false,
      syncRead: false,
      syncControl: false,
      updateRead: false,
      updateControl: false,
      shortcutsRead: false,
      shortcutsWrite: false,
      summaryRead: false,
      summaryWrite: false,
      inheritanceRead: false,
      inheritanceWrite: false,
      sectionTreeRead: false,
      sectionTreeWrite: false,
      sectionSyncRead: false,
      sectionSyncWrite: false
    }
  });
  assert.deepEqual(
    Ext.paradoxPermissions({
      permissions: ['paradoxWrite'],
      optional_permissions: ['paradoxRead']
    }),
    {
      read: false,
      write: true,
      library: false,
      bookmarks: false,
      downloads: false,
      pdfRead: false,
      pdfControl: false,
      pdfWrite: false,
    pararel: {
        teleporterRead: false,
        teleporterWrite: false,
        navigationRead: false,
        navigationWrite: false,
        translationRead: false,
        translationWrite: false,
        appearanceRead: false,
        appearanceWrite: false,
        languageRead: false,
        languageWrite: false,
        syncRead: false,
        syncControl: false,
        updateRead: false,
        updateControl: false,
        shortcutsRead: false,
        shortcutsWrite: false,
        summaryRead: false,
        summaryWrite: false,
        inheritanceRead: false,
        inheritanceWrite: false,
        sectionTreeRead: false,
        sectionTreeWrite: false,
        sectionSyncRead: false,
        sectionSyncWrite: false
      }
      }
  );
  assert.deepEqual(Ext.paradoxPermissions({}), {
    read: false,
    write: false,
    library: false,
    bookmarks: false,
    downloads: false,
    pdfRead: false,
    pdfControl: false,
    pdfWrite: false,
    pararel: {
      teleporterRead: false,
      teleporterWrite: false,
      navigationRead: false,
      navigationWrite: false,
      translationRead: false,
      translationWrite: false,
      appearanceRead: false,
      appearanceWrite: false,
      languageRead: false,
      languageWrite: false,
      syncRead: false,
      syncControl: false,
      updateRead: false,
      updateControl: false,
      shortcutsRead: false,
      shortcutsWrite: false,
      summaryRead: false,
      summaryWrite: false,
      inheritanceRead: false,
      inheritanceWrite: false,
      sectionTreeRead: false,
      sectionTreeWrite: false,
      sectionSyncRead: false,
      sectionSyncWrite: false
    }
  });
  /* PDF permissions are independent of each other and of
     paradoxRead / paradoxWrite. */
  assert.deepEqual(
    Ext.paradoxPermissions({
      permissions: ['paradoxPdfControl', 'paradoxWrite']
    }),
    {
      read: false,
      write: true,
      library: false,
      bookmarks: false,
      downloads: false,
      pdfRead: false,
      pdfControl: true,
      pdfWrite: false,
    pararel: {
        teleporterRead: false,
        teleporterWrite: false,
        navigationRead: false,
        navigationWrite: false,
        translationRead: false,
        translationWrite: false,
        appearanceRead: false,
        appearanceWrite: false,
        languageRead: false,
        languageWrite: false,
        syncRead: false,
        syncControl: false,
        updateRead: false,
        updateControl: false,
        shortcutsRead: false,
        shortcutsWrite: false,
        summaryRead: false,
        summaryWrite: false,
        inheritanceRead: false,
        inheritanceWrite: false,
        sectionTreeRead: false,
        sectionTreeWrite: false,
        sectionSyncRead: false,
        sectionSyncWrite: false
      }
      }
  );
  const pdfSummary = Ext.permissionSummary({
    manifest_version: 3,
    name: 'x',
    version: '1',
    permissions: ['paradoxPdfRead', 'paradoxPdfControl', 'paradoxPdfWrite']
  });
  const pdfLabels = pdfSummary.permissions.map((p) => p.label);
  assert.ok(pdfLabels[0].includes('読み取り'));
  assert.ok(pdfLabels[1].includes('操作'));
  assert.ok(pdfLabels[2].includes('書き換え'));
  const summary = Ext.permissionSummary({
    manifest_version: 3,
    name: 'x',
    version: '1',
    permissions: ['paradoxRead', 'paradoxWrite']
  });
  const labels = summary.permissions.map((p) => p.label);
  assert.ok(labels[0].includes('読み取り'));
  assert.ok(labels[1].includes('操作'));
});

test('MV2 host patterns in permissions count as sites', () => {
  const summary = Ext.permissionSummary({
    manifest_version: 2,
    name: 'x',
    version: '1',
    permissions: ['storage', '*://*/*', 'http://*/*']
  });
  assert.deepEqual(
    summary.permissions.map((p) => p.name),
    ['storage']
  );
  assert.deepEqual(
    summary.sites.map((s) => s.label),
    ['すべてのサイト', 'すべてのサイト（httpのみ）']
  );
});

test('prepare stages without installing; discard leaves nothing', () => {
  const base = tmpDir();
  const zipPath = path.join(base, 'ext.zip');
  fs.writeFileSync(
    zipPath,
    makeZip({
      'manifest.json': JSON.stringify({
        manifest_version: 3,
        name: '確認テスト',
        version: '2.0',
        permissions: ['storage', 'cookies'],
        host_permissions: ['<all_urls>'],
        content_scripts: [{ matches: ['https://example.com/*'], js: ['c.js'] }]
      }),
      'c.js': 'void 0;'
    })
  );
  const userData = path.join(base, 'userData');
  const prepared = Ext.prepareInstall(userData, zipPath);
  assert.equal(prepared.info.name, '確認テスト');
  assert.equal(prepared.isUpdate, false);
  assert.ok(prepared.info.sites.some((s) => s.label === 'すべてのサイト'));
  /* Not installed yet: no list entry, no registry, no dest dir. */
  assert.equal(Ext.listInstalled(userData).length, 0);
  assert.ok(!fs.existsSync(path.join(userData, 'paradox-extensions.json')));
  assert.ok(!fs.existsSync(path.join(userData, 'extensions', prepared.id)));
  /* Cancel: staged extraction is gone entirely. */
  Ext.discardPrepared(prepared);
  assert.ok(!fs.existsSync(prepared.stagingDir));
  assert.deepEqual(fs.readdirSync(path.join(userData, 'extensions')), []);
  assert.equal(Ext.listInstalled(userData).length, 0);
});

test('commitPrepared installs the staged copy', () => {
  const base = tmpDir();
  const src = path.join(base, 'src-ext');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'manifest.json'), MANIFEST);
  fs.writeFileSync(path.join(src, 'content.js'), 'void 0;');
  const userData = path.join(base, 'userData');
  const prepared = Ext.prepareInstall(userData, src);
  const installed = Ext.commitPrepared(userData, prepared);
  assert.equal(installed.id, prepared.id);
  assert.equal(installed.enabled, true);
  assert.ok(!fs.existsSync(prepared.stagingDir));
  assert.equal(Ext.listInstalled(userData).length, 1);
  /* Second prepare of the same extension reports an update, and
     discarding it keeps the installed copy. */
  const again = Ext.prepareInstall(userData, src);
  assert.equal(again.isUpdate, true);
  Ext.discardPrepared(again);
  assert.equal(Ext.listInstalled(userData).length, 1);
  assert.ok(fs.existsSync(path.join(installed.dir, 'manifest.json')));
});

test('cleanupStalePending drops staging dirs only', () => {
  const base = tmpDir();
  const userData = path.join(base, 'userData');
  const root = path.join(userData, 'extensions');
  fs.mkdirSync(path.join(root, '.pending-deadbeef'), { recursive: true });
  fs.mkdirSync(path.join(root, '.staging-deadbeef'), { recursive: true });
  const keep = path.join(root, 'abcdefghijklmnopabcdefghijklmnop');
  fs.mkdirSync(keep, { recursive: true });
  Ext.cleanupStalePending(userData);
  assert.deepEqual(fs.readdirSync(root), ['abcdefghijklmnopabcdefghijklmnop']);
});

test('extension data: canonical store seeds and harvests partitions', () => {
  const base = tmpDir();
  const userData = path.join(base, 'userData');
  const id = 'a'.repeat(32);
  const electronId = 'b'.repeat(32);
  const rel = path.join('Local Extension Settings', electronId);
  // Settings appear in a normal partition first (pre-store data):
  // sync on load harvests them into the canonical store.
  const normalSettings = path.join(
    userData,
    'Partitions',
    'paradox-normal',
    rel
  );
  fs.mkdirSync(normalSettings, { recursive: true });
  fs.writeFileSync(path.join(normalSettings, '000003.log'), 'v=hello');
  fs.writeFileSync(path.join(normalSettings, 'LOCK'), 'x');
  Ext.syncExtensionDataOnLoad(
    userData,
    'persist:paradox-normal',
    id,
    electronId
  );
  const canon = path.join(userData, 'extension-data', id, rel);
  assert.strictEqual(
    fs.readFileSync(path.join(canon, '000003.log'), 'utf8'),
    'v=hello'
  );
  assert.ok(!fs.existsSync(path.join(canon, 'LOCK')));
  // A fresh secret / temp partition is seeded from the store.
  for (const part of ['persist:paradox-secret', 'persist:paradox-temp-t1']) {
    Ext.syncExtensionDataOnLoad(userData, part, id, electronId);
    const seeded = path.join(
      userData,
      'Partitions',
      part.slice('persist:'.length),
      rel,
      '000003.log'
    );
    assert.strictEqual(fs.readFileSync(seeded, 'utf8'), 'v=hello', part);
  }
  // Changes in the temp partition harvest back before teardown,
  // and the next temp partition picks them up.
  const tempSettings = path.join(
    userData,
    'Partitions',
    'paradox-temp-t1',
    rel
  );
  fs.writeFileSync(path.join(tempSettings, '000003.log'), 'v=changed');
  assert.strictEqual(
    Ext.harvestExtensionData(
      userData,
      'persist:paradox-temp-t1',
      id,
      electronId
    ),
    true
  );
  Ext.syncExtensionDataOnLoad(
    userData,
    'persist:paradox-temp-t2',
    id,
    electronId
  );
  assert.strictEqual(
    fs.readFileSync(
      path.join(userData, 'Partitions', 'paradox-temp-t2', rel, '000003.log'),
      'utf8'
    ),
    'v=changed'
  );
  // Seeding never overwrites settings a partition already has.
  Ext.syncExtensionDataOnLoad(
    userData,
    'persist:paradox-normal',
    id,
    electronId
  );
  assert.strictEqual(
    fs.readFileSync(path.join(normalSettings, '000003.log'), 'utf8'),
    'v=hello'
  );
  // Crafted ids / partitions cannot escape the store.
  Ext.syncExtensionDataOnLoad(userData, 'persist:../evil', id, electronId);
  Ext.harvestExtensionData(
    userData,
    'persist:paradox-normal',
    '../evil',
    electronId
  );
  assert.ok(!fs.existsSync(path.join(base, 'evil')));
  // Removing the extension drops its canonical settings.
  Ext.removeExtensionData(userData, id);
  assert.ok(!fs.existsSync(path.join(userData, 'extension-data', id)));
});

test('electronExtensionId: manifest key wins, else path-derived', () => {
  const base = tmpDir();
  const dir = path.join(base, 'ext');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'X',
      version: '1.0'
    })
  );
  const byPath = Ext.electronExtensionId(dir);
  assert.ok(/^[a-p]{32}$/.test(byPath));
  assert.strictEqual(Ext.electronExtensionId(dir), byPath);
  const key = Buffer.alloc(32, 7).toString('base64');
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'X',
      version: '1.0',
      key
    })
  );
  assert.strictEqual(
    Ext.electronExtensionId(dir),
    Ext.extensionIdForManifest({ key }, '')
  );
});

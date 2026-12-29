'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Update = require('../src/update');

test('update version compare and platform key', () => {
  assert.strictEqual(Update.compareVersions('1.0.2', '1.0.1'), 1);
  assert.strictEqual(Update.compareVersions('1.0.1', '1.0.1'), 0);
  assert.strictEqual(Update.compareVersions('1.0.1', '1.1.0'), -1);
  assert.strictEqual(Update.platformKey('win32', false), 'win');
  assert.strictEqual(Update.platformKey('linux', true), 'flatpak');
  assert.strictEqual(Update.platformKey('linux', false), 'linux');
});

test('update signature: unchecked without embedded public key', () => {
  const r = Update.verifyManifestSignature({ version: '9.9.9', files: {} });
  assert.strictEqual(r.checked, false);
  assert.strictEqual(r.ok, true);
});

/* ---- rollback-capable apply: dummy update end to end ---- */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text);
    const nameBuf = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((a, b) => a + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}
const GOOD_APP = `
const fs = require('fs');
const state = JSON.parse(fs.readFileSync(process.env.PARAREL_UPDATE_STATE, 'utf8'));
fs.writeFileSync(state.bootOkFile, process.env.PARAREL_UPDATE_BOOT_ID + '\\n');
setTimeout(() => {}, 30000);
`;
function dummyInstall(t, newApp) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pararel-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installDir = path.join(root, 'install');
  const userDataDir = path.join(root, 'userData');
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(
    path.join(installDir, 'package.json'),
    JSON.stringify({ pararelVersion: '1.0-p1.5-x1.0-xp1.1' })
  );
  fs.writeFileSync(path.join(installDir, 'app.js'), '// old version\n');
  const archivePath = path.join(root, 'update.zip');
  fs.writeFileSync(
    archivePath,
    makeZip({
      'pararel/package.json': JSON.stringify({
        pararelVersion: '1.0-p1.6-x1.0-xp1.1'
      }),
      'pararel/app.js': newApp,
      'pararel/added.txt': 'new file\n'
    })
  );
  const state = Update.prepareUpdate({
    archivePath,
    userDataDir,
    installDir,
    fromVersion: '1.0-p1.5-x1.0-xp1.1',
    toVersion: '1.0-p1.6-x1.0-xp1.1',
    launch: { exe: process.execPath, args: [path.join(installDir, 'app.js')] }
  });
  return { root, installDir, userDataDir, state };
}
function runHelper(state, mode, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        path.join(__dirname, '..', 'src', 'update-helper.js'),
        state.stateFile,
        '--mode',
        mode,
        '--boot-timeout-ms',
        String(timeoutMs || 8000)
      ],
      { timeout: 30000 },
      (err) => resolve(err ? err.code : 0)
    );
  });
}

test('update prepare: staged root, backup and added files', (t) => {
  const { installDir, state } = dummyInstall(t, GOOD_APP);
  assert.strictEqual(state.status, 'prepared');
  assert.deepStrictEqual(state.addedFiles, ['added.txt']);
  assert.ok(state.overwrittenFiles.includes('app.js'));
  assert.ok(state.overwrittenFiles.includes('package.json'));
  /* Install untouched until the helper runs. */
  assert.strictEqual(
    fs.readFileSync(path.join(installDir, 'app.js'), 'utf8'),
    '// old version\n'
  );
});

test('update apply: new version boots and is kept', async (t) => {
  const { installDir, userDataDir, state } = dummyInstall(t, GOOD_APP);
  const code = await runHelper(state, 'apply');
  assert.strictEqual(code, 0);
  const after = Update.readUpdateState(userDataDir);
  assert.strictEqual(after.status, 'confirmed');
  assert.match(
    fs.readFileSync(path.join(installDir, 'app.js'), 'utf8'),
    /bootOkFile/
  );
  assert.ok(fs.existsSync(path.join(installDir, 'added.txt')));
});

test('update apply: broken new version rolls back', async (t) => {
  const { installDir, userDataDir, state } = dummyInstall(
    t,
    'process.exit(3);\n'
  );
  const code = await runHelper(state, 'apply');
  assert.strictEqual(code, 1);
  const after = Update.readUpdateState(userDataDir);
  assert.strictEqual(after.status, 'rolled-back');
  assert.strictEqual(
    fs.readFileSync(path.join(installDir, 'app.js'), 'utf8'),
    '// old version\n'
  );
  assert.ok(!fs.existsSync(path.join(installDir, 'added.txt')));
  assert.strictEqual(
    JSON.parse(fs.readFileSync(path.join(installDir, 'package.json'), 'utf8'))
      .pararelVersion,
    '1.0-p1.5-x1.0-xp1.1'
  );
});

test('update apply: hanging new version times out and rolls back', async (t) => {
  const { installDir, userDataDir, state } = dummyInstall(
    t,
    'setTimeout(() => {}, 30000);\n'
  );
  const code = await runHelper(state, 'apply', 1500);
  assert.strictEqual(code, 1);
  assert.strictEqual(Update.readUpdateState(userDataDir).status, 'rolled-back');
  assert.strictEqual(
    fs.readFileSync(path.join(installDir, 'app.js'), 'utf8'),
    '// old version\n'
  );
});

test('update manual rollback restores the backup', async (t) => {
  const { installDir, userDataDir, state } = dummyInstall(t, GOOD_APP);
  assert.strictEqual(await runHelper(state, 'apply'), 0);
  assert.strictEqual(await runHelper(state, 'rollback'), 0);
  assert.strictEqual(Update.readUpdateState(userDataDir).status, 'rolled-back');
  assert.strictEqual(
    fs.readFileSync(path.join(installDir, 'app.js'), 'utf8'),
    '// old version\n'
  );
  assert.ok(!fs.existsSync(path.join(installDir, 'added.txt')));
});

test('update archive extraction rejects path traversal', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pararel-zip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const archivePath = path.join(root, 'evil.zip');
  fs.writeFileSync(
    archivePath,
    makeZip({ '../evil.txt': 'x', 'ok.txt': 'y' })
  );
  const files = Update.extractArchive(archivePath, path.join(root, 'out'));
  assert.deepStrictEqual(files, ['ok.txt']);
  assert.ok(!fs.existsSync(path.join(root, 'evil.txt')));
});

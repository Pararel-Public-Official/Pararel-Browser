'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createVault,
  openVault,
  originOf,
  PasswordStore
} = require('../src/passwords.js');

test('vault: PIN encrypts entries, wrong PIN fails, no plaintext', () => {
  const entries = [
    {
      id: 'pw-1',
      origin: 'https://example.com',
      username: 'user@example.com',
      password: 's3cret!',
      updatedAt: 1
    }
  ];
  const vault = createVault('1234', entries);
  const serialized = JSON.stringify(vault);
  assert.ok(!serialized.includes('s3cret!'), 'password not in vault file');
  assert.ok(!serialized.includes('user@example.com'));
  assert.ok(!serialized.includes('1234'), 'PIN not stored');
  assert.deepStrictEqual(openVault('1234', vault).entries, entries);
  assert.strictEqual(openVault('9999', vault), null);
});

test('store: setup, save, lock, unlock, matching, credential', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paradox-pw-'));
  const file = path.join(dir, 'vault.json');
  const store = new PasswordStore(file);
  assert.deepStrictEqual(store.status(), {
    configured: false,
    unlocked: false,
    unlockExpiresAt: null,
    count: null,
    hasPin: false,
    hasHello: false,
    helloSupported: false
  });
  assert.strictEqual(store.setup('12').ok, false, 'short PIN rejected');
  assert.strictEqual(store.setup('1234').ok, true);
  assert.strictEqual(store.setup('5678').ok, false, 'already configured');
  assert.strictEqual(
    store.save('https://example.com/login', 'a@example.com', 'pw1').ok,
    true
  );
  assert.strictEqual(
    store.save('https://example.com/', 'a@example.com', 'pw2').updated,
    true
  );
  store.save('https://example.com/', 'b@example.com', 'pw3');
  assert.strictEqual(store.list().length, 2);
  assert.ok(
    !JSON.stringify(store.list()).includes('pw2'),
    'list exposes no passwords'
  );
  assert.strictEqual(store.matching('https://example.com/x').length, 2);
  assert.strictEqual(store.matching('https://other.example/').length, 0);
  const onDisk = fs.readFileSync(file, 'utf8');
  assert.ok(!onDisk.includes('pw2') && !onDisk.includes('a@example.com'));
  store.lock();
  assert.strictEqual(store.list(), null);
  assert.strictEqual(store.credential(null, 'https://example.com/'), null);
  assert.strictEqual(store.unlock('0000').ok, false);
  assert.strictEqual(store.unlock('1234').ok, true);
  assert.deepStrictEqual(store.credential(null, 'https://example.com/'), {
    username: 'a@example.com',
    password: 'pw2'
  });
  // A credential is never handed out for a different origin.
  const id = store.list()[0].id;
  assert.strictEqual(store.credential(id, 'https://evil.example/'), null);
  store.remove(id);
  assert.strictEqual(store.list().length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('originOf only accepts http/https', () => {
  assert.strictEqual(
    originOf('https://example.com/a?b=1'),
    'https://example.com'
  );
  assert.strictEqual(originOf('paradox://home'), null);
  assert.strictEqual(originOf('not a url'), null);
});

/* Fake DPAPI wrap/unwrap for Hello tests: XOR with a fixed pad so
   the vault key itself never appears in the serialized vault. */
function fakeHello() {
  const pad = Buffer.from('paradox-test-pad-paradox-test-pa');
  const xor = (buf) => Buffer.from(buf.map((b, i) => b ^ pad[i % pad.length]));
  return {
    wrapHelloKey: (key) => xor(key).toString('base64'),
    unwrapHelloKey: (wrapped) => xor(Buffer.from(wrapped, 'base64'))
  };
}

test('hello: v1 PIN vault migrates, Hello and PIN both unlock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paradox-pw-'));
  const file = path.join(dir, 'vault.json');
  const plain = new PasswordStore(file);
  assert.strictEqual(plain.setup('1234').ok, true);
  plain.save('https://example.com/', 'a@example.com', 'pw1');
  plain.lock();

  const store = new PasswordStore(file, fakeHello());
  assert.deepStrictEqual(
    (({ hasPin, hasHello }) => ({ hasPin, hasHello }))(store.status()),
    { hasPin: true, hasHello: false }
  );
  assert.strictEqual(store.addHelloWrap().ok, false, 'locked: no migration');
  assert.strictEqual(store.unlock('1234').ok, true);
  assert.strictEqual(store.addHelloWrap().ok, true);
  const onDisk = fs.readFileSync(file, 'utf8');
  assert.strictEqual(JSON.parse(onDisk).version, 2);
  assert.ok(!onDisk.includes('pw1') && !onDisk.includes('a@example.com'));
  store.lock();
  assert.strictEqual(
    store.unlockHello().ok,
    true,
    'Hello unlock after migration'
  );
  assert.deepStrictEqual(store.credential(null, 'https://example.com/'), {
    username: 'a@example.com',
    password: 'pw1'
  });
  store.lock();
  assert.strictEqual(
    store.unlock('1234').ok,
    true,
    'app PIN still works as fallback after migration'
  );
  store.lock();
  assert.strictEqual(store.unlock('9999').ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hello: Hello-only setup, fallback PIN added later', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paradox-pw-'));
  const file = path.join(dir, 'vault.json');
  const store = new PasswordStore(file, fakeHello());
  assert.strictEqual(store.setupHello().ok, true);
  store.save('https://example.com/', 'a@example.com', 'pw1');
  store.lock();
  assert.strictEqual(store.unlock('1234').error, 'no-pin');
  assert.strictEqual(store.unlockHello().ok, true);
  assert.strictEqual(store.addPinWrap('12').ok, false, 'short PIN rejected');
  assert.strictEqual(store.addPinWrap('5678').ok, true);
  assert.strictEqual(store.addPinWrap('5678').ok, false, 'PIN already set');
  store.lock();
  assert.strictEqual(
    store.unlock('5678').ok,
    true,
    'fallback PIN unlocks a Hello-created vault'
  );
  assert.deepStrictEqual(store.credential(null, 'https://example.com/'), {
    username: 'a@example.com',
    password: 'pw1'
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hello: unwrap failure falls back to PIN; unsupported without wrap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paradox-pw-'));
  const file = path.join(dir, 'vault.json');
  const store = new PasswordStore(file, fakeHello());
  assert.strictEqual(store.setupHello('1234').ok, true);
  store.save('https://example.com/', 'a@example.com', 'pw1');
  store.lock();

  const broken = new PasswordStore(file, {
    wrapHelloKey: () => null,
    unwrapHelloKey: () => Buffer.alloc(32, 7)
  });
  assert.strictEqual(
    broken.unlockHello().ok,
    false,
    'garbage unwrapped key is rejected by the verifier'
  );
  assert.strictEqual(
    broken.unlock('1234').ok,
    true,
    'PIN fallback still works when Hello unwrap fails'
  );
  broken.lock();

  const noHello = new PasswordStore(file);
  assert.strictEqual(noHello.unlockHello().error, 'hello-unsupported');
  assert.strictEqual(noHello.setupHello().ok, false);
  assert.strictEqual(noHello.unlock('1234').ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('24h unlock session survives restart, manual lock clears it', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paradox-pw-'));
  const vaultFile = path.join(dir, 'vault.json');
  const sessionFile = path.join(dir, 'session.json');
  const localKey = crypto.randomBytes(32);
  const wrap = (key) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', localKey, iv);
    const enc = Buffer.concat([c.update(key), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
  };
  const unwrap = (wrapped) => {
    const buf = Buffer.from(wrapped, 'base64');
    const d = crypto.createDecipheriv(
      'aes-256-gcm',
      localKey,
      buf.subarray(0, 12)
    );
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
  };
  const opts = { sessionFile, wrapSessionKey: wrap, unwrapSessionKey: unwrap };
  const a = new PasswordStore(vaultFile, opts);
  assert.strictEqual(a.setup('1234').ok, true);
  a.save('https://example.com', 'user', 'secret-pw');
  assert.ok(fs.existsSync(sessionFile));
  // "Restart": a fresh store restores the unlocked session.
  const b = new PasswordStore(vaultFile, opts);
  assert.strictEqual(b.unlocked(), true);
  assert.strictEqual(b.list().length, 1);
  assert.ok(b.status().unlockExpiresAt > Date.now() + 23 * 3600 * 1000);
  // Manual lock clears the session for the next start too.
  b.lock();
  assert.ok(!fs.existsSync(sessionFile));
  const c = new PasswordStore(vaultFile, opts);
  assert.strictEqual(c.unlocked(), false);
  // Expired session is dropped.
  assert.strictEqual(c.unlock('1234').ok, true);
  const data = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  data.expiresAt = Date.now() - 1000;
  fs.writeFileSync(sessionFile, JSON.stringify(data));
  const d = new PasswordStore(vaultFile, opts);
  assert.strictEqual(d.unlocked(), false);
  assert.ok(!fs.existsSync(sessionFile));
});

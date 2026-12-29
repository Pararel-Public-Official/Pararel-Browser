'use strict';
/* Password vault.

   Entries are encrypted with a random vault key (AES-256-GCM). The
   vault key itself is never stored in plaintext; it is wrapped by
   one or both of:

   - PIN wrap: a key derived from the app PIN (scrypt) encrypts the
     vault key. The PIN itself is never stored.
   - Hello wrap (Windows): Electron safeStorage (DPAPI, bound to the
     Windows user account) encrypts the vault key. Unwrapping is
     gated by a Windows Hello consent check in the main process
     (see hello.js); this module only sees the wrap/unwrap callbacks
     injected by main, so it stays platform-agnostic and testable.

   Vault file formats:
   - v1 (<= 0.3.7): { version:1, salt, verifier, blob } where the
     PIN-derived key encrypts the entries directly.
   - v2: { version:2, verifier, blob, pinWrap?, helloWrap? } where
     blob is encrypted with the vault key, verifier is an HMAC of
     the vault key, pinWrap is { salt, verifier, wrappedKey? } and
     helloWrap is { data } (base64 safeStorage ciphertext).
     A migrated v1 vault keeps its blob and gets a pinWrap without
     wrappedKey, meaning the PIN-derived key IS the vault key.

   Plaintext passwords and keys never touch the disk.

   Unlock session: the vault has exactly one PIN (never per-site).
   After unlocking, save/autofill need no re-entry for 24 hours,
   across app restarts: the vault key is stored wrapped (via the
   wrapSessionKey callback injected by main — safeStorage where
   available, else a local random key file) with an expiry in a
   0600 session file. Manual lock deletes the session at once.
   Tradeoff: within those 24 hours, anyone who can run processes
   as this OS user could unwrap the session key; the PIN still
   protects the vault beyond that window and on other machines. */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const AUTO_LOCK_MS = 24 * 60 * 60 * 1000; // unlock lasts a day
const PIN_PATTERN = /^\d{4,12}$/;

function deriveKey(pin, salt) {
  return crypto.scryptSync(String(pin), salt, 32, SCRYPT);
}

function verifierFor(key) {
  return crypto
    .createHmac('sha256', key)
    .update('paradox-password-verifier')
    .digest('hex');
}

function verifierMatches(key, verifierHex) {
  try {
    const expected = Buffer.from(verifierHex, 'hex');
    const actual = Buffer.from(verifierFor(key), 'hex');
    return (
      expected.length === actual.length &&
      crypto.timingSafeEqual(expected, actual)
    );
  } catch (_e) {
    return false;
  }
}

function encryptBytes(key, plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  };
}

function decryptBytes(key, blob) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(blob.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(blob.data, 'base64')),
    decipher.final()
  ]);
}

function encryptEntries(key, entries) {
  return encryptBytes(key, Buffer.from(JSON.stringify(entries), 'utf8'));
}

function decryptEntries(key, blob) {
  return JSON.parse(decryptBytes(key, blob).toString('utf8'));
}

/* ---- v1 vaults (PIN-derived key encrypts entries directly) ---- */

function createVault(pin, entries) {
  const salt = crypto.randomBytes(16);
  const key = deriveKey(pin, salt);
  return {
    version: 1,
    salt: salt.toString('base64'),
    verifier: verifierFor(key),
    blob: encryptEntries(key, entries || [])
  };
}

function openVault(pin, vault) {
  try {
    const key = deriveKey(pin, Buffer.from(vault.salt, 'base64'));
    if (!verifierMatches(key, vault.verifier)) return null;
    return { key, entries: decryptEntries(key, vault.blob) };
  } catch (_e) {
    return null;
  }
}

/* ---- v2 vaults (random vault key, wrapped by PIN and/or Hello) ---- */

function makePinWrap(pin, vaultKey) {
  const salt = crypto.randomBytes(16);
  const pinKey = deriveKey(pin, salt);
  return {
    salt: salt.toString('base64'),
    verifier: verifierFor(pinKey),
    wrappedKey: encryptBytes(pinKey, vaultKey)
  };
}

/* wrapHelloKey(vaultKeyBuffer) -> base64 string, or null on failure.
   unwrapHelloKey(base64) -> vaultKeyBuffer, or null on failure. */
function createVaultV2(opts) {
  const o = opts || {};
  const vaultKey = crypto.randomBytes(32);
  const vault = {
    version: 2,
    verifier: verifierFor(vaultKey),
    blob: encryptEntries(vaultKey, o.entries || [])
  };
  if (o.pin) vault.pinWrap = makePinWrap(o.pin, vaultKey);
  if (o.wrapHelloKey) {
    const wrapped = o.wrapHelloKey(vaultKey);
    if (!wrapped) return null;
    vault.helloWrap = { data: wrapped };
  }
  if (!vault.pinWrap && !vault.helloWrap) return null;
  return { vault, vaultKey };
}

function vaultInfo(vault) {
  if (!vault) return { hasPin: false, hasHello: false };
  if (vault.version === 1) return { hasPin: true, hasHello: false };
  return {
    hasPin: !!vault.pinWrap,
    hasHello: !!vault.helloWrap
  };
}

/* Open a v2 vault with an already-unwrapped vault key. */
function openWithVaultKey(vaultKey, vault) {
  try {
    if (!Buffer.isBuffer(vaultKey) || vaultKey.length !== 32) return null;
    if (!verifierMatches(vaultKey, vault.verifier)) return null;
    return { key: vaultKey, entries: decryptEntries(vaultKey, vault.blob) };
  } catch (_e) {
    return null;
  }
}

function originOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin;
  } catch (_e) {
    return null;
  }
}

class PasswordStore {
  /* opts.wrapHelloKey / opts.unwrapHelloKey: injected by the main
     process on Windows (safeStorage/DPAPI). Absent elsewhere. */
  constructor(file, opts) {
    const o = opts || {};
    this.file = file;
    this.wrapHelloKey = o.wrapHelloKey || null;
    this.unwrapHelloKey = o.unwrapHelloKey || null;
    this.sessionFile = o.sessionFile || null;
    this.wrapSessionKey = o.wrapSessionKey || null;
    this.unwrapSessionKey = o.unwrapSessionKey || null;
    this.unlockExpiresAt = 0;
    this.key = null; // vault key, memory only while unlocked
    this.entries = null; // decrypted entries, memory only
    this.lockTimer = null;
    this.failedAttempts = 0;
    this.lockedUntil = 0;
    this.restoreSession();
  }

  writeSession() {
    if (!this.sessionFile || !this.wrapSessionKey || !this.key) return;
    try {
      const wrapped = this.wrapSessionKey(this.key);
      if (!wrapped) return;
      fs.mkdirSync(path.dirname(this.sessionFile), { recursive: true });
      fs.writeFileSync(
        this.sessionFile,
        JSON.stringify({
          expiresAt: this.unlockExpiresAt,
          wrappedKey: wrapped
        }),
        { mode: 0o600 }
      );
    } catch (_e) {
      /* session is best-effort */
    }
  }

  clearSession() {
    if (!this.sessionFile) return;
    try {
      fs.unlinkSync(this.sessionFile);
    } catch (_e) {
      /* absent */
    }
  }

  restoreSession() {
    if (!this.sessionFile || !this.unwrapSessionKey) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8'));
      if (!data || !(data.expiresAt > Date.now())) {
        this.clearSession();
        return;
      }
      const vault = this.readVault();
      if (!vault) {
        this.clearSession();
        return;
      }
      const key = this.unwrapSessionKey(data.wrappedKey);
      if (!key || key.length !== 32) {
        this.clearSession();
        return;
      }
      this.entries = decryptEntries(key, vault.blob);
      this.key = key;
      this.unlockExpiresAt = data.expiresAt;
      this.armAutoLock();
    } catch (_e) {
      this.key = null;
      this.entries = null;
      this.clearSession();
    }
  }

  readVault() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (_e) {
      return null;
    }
  }

  configured() {
    return !!this.readVault();
  }
  unlocked() {
    return !!this.key;
  }
  helloSupported() {
    return !!(this.wrapHelloKey && this.unwrapHelloKey);
  }

  status() {
    const info = vaultInfo(this.readVault());
    return {
      configured: this.configured(),
      unlocked: this.unlocked(),
      unlockExpiresAt: this.unlocked() ? this.unlockExpiresAt : null,
      count: this.unlocked() ? this.entries.length : null,
      hasPin: info.hasPin,
      hasHello: info.hasHello,
      helloSupported: this.helloSupported()
    };
  }

  writeVault(vault) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(vault), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  persist() {
    const vault = this.readVault();
    if (!vault || !this.key) return false;
    vault.blob = encryptEntries(this.key, this.entries);
    this.writeVault(vault);
    return true;
  }

  /* Uses within the 24h window need no PIN re-entry; the
     deadline is fixed at unlock time (not sliding). */
  touch() {
    /* session deadline unchanged */
  }

  armAutoLock() {
    clearTimeout(this.lockTimer);
    const ms = Math.max(0, this.unlockExpiresAt - Date.now());
    this.lockTimer = setTimeout(() => this.lock(), ms);
    if (this.lockTimer.unref) this.lockTimer.unref();
  }

  adoptOpened(opened) {
    this.failedAttempts = 0;
    this.key = opened.key;
    this.entries = opened.entries;
    this.unlockExpiresAt = Date.now() + AUTO_LOCK_MS;
    this.armAutoLock();
    this.writeSession();
    return { ok: true };
  }

  setup(pin) {
    if (this.configured()) return { ok: false, error: 'already-configured' };
    if (!PIN_PATTERN.test(String(pin || ''))) {
      return { ok: false, error: 'pin-format' };
    }
    const vault = createVault(pin, []);
    this.writeVault(vault);
    return this.adoptOpened(openVault(pin, vault));
  }

  /* First-time setup unlocked by Windows Hello. The caller (main
     process) must have verified Hello consent before calling this.
     An optional fallback PIN can be set at the same time. */
  setupHello(pin) {
    if (this.configured()) return { ok: false, error: 'already-configured' };
    if (!this.helloSupported()) {
      return { ok: false, error: 'hello-unsupported' };
    }
    if (pin && !PIN_PATTERN.test(String(pin))) {
      return { ok: false, error: 'pin-format' };
    }
    const created = createVaultV2({
      pin: pin || null,
      wrapHelloKey: this.wrapHelloKey,
      entries: []
    });
    if (!created) return { ok: false, error: 'hello-wrap-failed' };
    this.writeVault(created.vault);
    return this.adoptOpened({ key: created.vaultKey, entries: [] });
  }

  unlock(pin) {
    const now = Date.now();
    if (now < this.lockedUntil) {
      return {
        ok: false,
        error: 'rate-limited',
        retryAfterMs: this.lockedUntil - now
      };
    }
    const vault = this.readVault();
    if (!vault) return { ok: false, error: 'not-configured' };
    if (!vaultInfo(vault).hasPin) return { ok: false, error: 'no-pin' };
    let opened = null;
    if (vault.version === 1) {
      opened = openVault(pin, vault);
    } else {
      try {
        const pinKey = deriveKey(
          pin,
          Buffer.from(vault.pinWrap.salt, 'base64')
        );
        if (verifierMatches(pinKey, vault.pinWrap.verifier)) {
          /* Migrated v1 vaults have no wrappedKey: the PIN-derived
             key is the vault key itself. */
          const vaultKey = vault.pinWrap.wrappedKey
            ? decryptBytes(pinKey, vault.pinWrap.wrappedKey)
            : pinKey;
          opened = openWithVaultKey(vaultKey, vault);
        }
      } catch (_e) {
        opened = null;
      }
    }
    if (!opened) {
      this.failedAttempts += 1;
      if (this.failedAttempts >= 5) {
        this.lockedUntil = now + 60 * 1000;
        this.failedAttempts = 0;
      }
      return { ok: false, error: 'wrong-pin' };
    }
    return this.adoptOpened(opened);
  }

  /* Unlock via the Hello wrap. The caller must have verified
     Windows Hello consent immediately before calling this; this
     method only unwraps the vault key via DPAPI. */
  unlockHello() {
    const vault = this.readVault();
    if (!vault) return { ok: false, error: 'not-configured' };
    if (!vaultInfo(vault).hasHello) return { ok: false, error: 'no-hello' };
    if (!this.helloSupported()) {
      return { ok: false, error: 'hello-unsupported' };
    }
    let vaultKey = null;
    try {
      vaultKey = this.unwrapHelloKey(vault.helloWrap.data);
    } catch (_e) {
      vaultKey = null;
    }
    const opened = vaultKey && openWithVaultKey(vaultKey, vault);
    if (!opened) return { ok: false, error: 'hello-unwrap-failed' };
    return this.adoptOpened(opened);
  }

  /* Add a Hello wrap to the current vault (migration). Requires an
     unlocked vault and a Hello consent check by the caller. A v1
     vault is converted to v2 in place; its blob and PIN keep
     working because the PIN-derived key becomes the vault key. */
  addHelloWrap() {
    if (!this.unlocked()) return { ok: false, error: 'locked' };
    if (!this.helloSupported()) {
      return { ok: false, error: 'hello-unsupported' };
    }
    const vault = this.readVault();
    if (!vault) return { ok: false, error: 'not-configured' };
    let wrapped = null;
    try {
      wrapped = this.wrapHelloKey(this.key);
    } catch (_e) {
      wrapped = null;
    }
    if (!wrapped) return { ok: false, error: 'hello-wrap-failed' };
    if (vault.version === 1) {
      const migrated = {
        version: 2,
        verifier: vault.verifier,
        blob: vault.blob,
        pinWrap: { salt: vault.salt, verifier: vault.verifier },
        helloWrap: { data: wrapped }
      };
      this.writeVault(migrated);
    } else {
      vault.helloWrap = { data: wrapped };
      this.writeVault(vault);
    }
    return { ok: true };
  }

  /* Set a fallback app PIN on a Hello-only vault. Requires unlocked. */
  addPinWrap(pin) {
    if (!this.unlocked()) return { ok: false, error: 'locked' };
    if (!PIN_PATTERN.test(String(pin || ''))) {
      return { ok: false, error: 'pin-format' };
    }
    const vault = this.readVault();
    if (!vault) return { ok: false, error: 'not-configured' };
    if (vaultInfo(vault).hasPin) {
      return { ok: false, error: 'already-has-pin' };
    }
    vault.pinWrap = makePinWrap(pin, this.key);
    this.writeVault(vault);
    return { ok: true };
  }

  lock() {
    if (this.key) this.key.fill(0);
    this.key = null;
    this.entries = null;
    this.unlockExpiresAt = 0;
    clearTimeout(this.lockTimer);
    this.clearSession();
    return { ok: true };
  }

  /* Metadata only (no passwords) for the management dialog. */
  list() {
    this.touch();
    if (!this.unlocked()) return null;
    this.armAutoLock();
    return this.entries.map((e) => ({
      id: e.id,
      origin: e.origin,
      username: e.username,
      updatedAt: e.updatedAt
    }));
  }

  save(origin, username, password) {
    this.touch();
    if (!this.unlocked()) return { ok: false, error: 'locked' };
    const cleanOrigin = originOf(origin);
    if (!cleanOrigin || !password) return { ok: false, error: 'invalid' };
    const user = String(username || '');
    const existing = this.entries.find(
      (e) => e.origin === cleanOrigin && e.username === user
    );
    if (existing) {
      existing.password = String(password);
      existing.updatedAt = Date.now();
    } else {
      this.entries.push({
        id: 'pw-' + crypto.randomBytes(8).toString('hex'),
        origin: cleanOrigin,
        username: user,
        password: String(password),
        updatedAt: Date.now()
      });
    }
    this.persist();
    this.armAutoLock();
    return { ok: true, updated: !!existing };
  }

  remove(id) {
    this.touch();
    if (!this.unlocked()) return { ok: false, error: 'locked' };
    this.entries = this.entries.filter((e) => e.id !== id);
    this.persist();
    this.armAutoLock();
    return { ok: true };
  }

  /* Entries matching an origin (metadata), for choosing when several
     accounts exist on the same site. */
  matching(origin) {
    this.touch();
    if (!this.unlocked()) return null;
    const cleanOrigin = originOf(origin);
    if (!cleanOrigin) return [];
    return this.entries
      .filter((e) => e.origin === cleanOrigin)
      .map((e) => ({ id: e.id, origin: e.origin, username: e.username }));
  }

  credential(id, origin) {
    this.touch();
    if (!this.unlocked()) return null;
    const cleanOrigin = originOf(origin);
    const entry = id
      ? this.entries.find((e) => e.id === id)
      : this.entries.find((e) => e.origin === cleanOrigin);
    if (!entry || entry.origin !== cleanOrigin) return null;
    this.armAutoLock();
    return { username: entry.username, password: entry.password };
  }
}

module.exports = {
  AUTO_LOCK_MS,
  createVault,
  openVault,
  createVaultV2,
  vaultInfo,
  originOf,
  PasswordStore
};

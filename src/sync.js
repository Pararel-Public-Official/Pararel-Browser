'use strict';
/* ParadoX-to-ParadoX sync client (main-process side).
 *
 * The sync payload (bookmarks, library, settings, sections,
 * widgets — see logic.extractSyncData) is encrypted here with
 * the user's passphrase: scrypt derives the key, AES-256-GCM
 * encrypts. The passphrase itself never leaves the app, and
 * the sync server only stores the ciphertext blob produced
 * here. The bearer token authenticates to the server; it is
 * not involved in encryption.
 *
 * Conflict handling: the server keeps a version counter and
 * refuses writes based on a stale version (409). On conflict
 * the client pulls the newer blob, merges item-wise
 * (logic.mergeSyncData), and retries — newer data is never
 * silently clobbered. */
const crypto = require('crypto');
const { mergeSyncData } = require('./logic');
const { t: tr } = require('./i18n');

const SCRYPT = { N: 16384, r: 8, p: 1, keyLen: 32 };

function deriveKey(passphrase, salt) {
  return crypto.scryptSync(String(passphrase), salt, SCRYPT.keyLen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: 64 * 1024 * 1024
  });
}

/* data object -> opaque blob JSON for the server. */
function encryptSyncData(data, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([
    cipher.update(JSON.stringify(data), 'utf8'),
    cipher.final()
  ]);
  return {
    v: 1,
    kdf: 'scrypt',
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    data: Buffer.concat([cipher.getAuthTag(), enc]).toString('base64')
  };
}

/* Throws on wrong passphrase / corrupted blob (GCM auth). */
function decryptSyncData(blob, passphrase) {
  if (
    !blob ||
    blob.v !== 1 ||
    typeof blob.data !== 'string' ||
    typeof blob.salt !== 'string' ||
    typeof blob.iv !== 'string'
  ) {
    throw new Error(tr('ui.invalidSyncDataFormat'));
  }
  const salt = Buffer.from(blob.salt, 'base64');
  const iv = Buffer.from(blob.iv, 'base64');
  const raw = Buffer.from(blob.data, 'base64');
  if (salt.length < 8 || iv.length !== 12 || raw.length < 17) {
    throw new Error(tr('ui.invalidSyncDataFormat'));
  }
  const key = deriveKey(passphrase, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(raw.subarray(0, 16));
  const plain = Buffer.concat([
    decipher.update(raw.subarray(16)),
    decipher.final()
  ]);
  return JSON.parse(plain.toString('utf8'));
}

function normalizeServerUrl(url) {
  const s = String(url || '')
    .trim()
    .replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]+$/i.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.username || u.password) return null;
    return s;
  } catch (_e) {
    return null;
  }
}

async function syncRequest(serverUrl, token, method, body) {
  const res = await fetch(serverUrl + '/v1/blob', {
    method,
    headers: {
      authorization: 'Bearer ' + token,
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000)
  });
  let json = null;
  try {
    json = await res.json();
  } catch (_e) {
    /* empty */
  }
  return { status: res.status, json };
}

/* One sync round: pull remote, merge with local, push merged.
   Returns {version, merged, changed} where changed says the
   merged document differs from what the server already had
   (or from local, for the caller to apply). Throws with a
   user-readable message on auth/network/passphrase errors. */
async function syncRound({ serverUrl, token, passphrase, localData }) {
  const base = normalizeServerUrl(serverUrl);
  if (!base) throw new Error(tr('ui.invalidServerURL'));
  if (!token) throw new Error(tr('ui.noTokenSet'));
  if (!passphrase) throw new Error(tr('ui.noPassphraseSet'));
  let local = localData;
  for (let attempt = 0; attempt < 3; attempt++) {
    const got = await syncRequest(base, token, 'GET');
    let remoteData = null;
    let version = 0;
    if (got.status === 200 && got.json) {
      version = got.json.version || 0;
      try {
        remoteData = decryptSyncData(got.json.blob, passphrase);
      } catch (_e) {
        throw new Error(
          tr('ui.couldnTDecryptSyncDataThePassphraseMay')
        );
      }
    } else if (got.status === 401) {
      throw new Error(tr('ui.theTokenWasRejected'));
    } else if (got.status !== 404) {
      throw new Error(tr('ui.serverError') + got.status + tr('common.closeParen'));
    }
    const merged = remoteData ? mergeSyncData(local, remoteData) : local;
    const blob = encryptSyncData(merged, passphrase);
    const put = await syncRequest(base, token, 'PUT', {
      baseVersion: version,
      blob
    });
    if (put.status === 200 && put.json) {
      return {
        version: put.json.version,
        updatedAt: put.json.updatedAt || null,
        merged
      };
    }
    if (put.status === 401) throw new Error(tr('ui.theTokenWasRejected'));
    if (put.status === 409) {
      /* Someone else wrote between our GET and PUT: merge
         against the newest and retry. */
      local = merged;
      continue;
    }
    throw new Error(tr('ui.serverError') + put.status + tr('common.closeParen'));
  }
  throw new Error(tr('ui.syncFailedDueToRepeatedConflicts'));
}

module.exports = {
  encryptSyncData,
  decryptSyncData,
  normalizeServerUrl,
  syncRound
};

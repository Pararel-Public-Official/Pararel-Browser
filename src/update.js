'use strict';
/* ParadoX update check / download (main process).
   The update server is the same self-hosted server as sync
   (or any host serving the same paths), behind the reverse
   proxy on HTTPS 443: GET <base>/v1/update returns a manifest
   {version, notes, files:{win|flatpak|linux:{file,sha256,size}},
    signature?} and files live at <base>/v1/update/files/<name>.
   The manifest version is the display form from src/version.js:
   public builds publish "1.0-x1.0", development builds
   "1.0-p1.0-x1.0-xp1.0"; a public final supersedes the
   development builds of the same numbers.

   Integrity: the downloaded file's SHA-256 must match the
   manifest or it is deleted and never applied. Signature:
   optional Ed25519 over the canonical manifest (see
   canonicalManifest). UPDATE_PUBLIC_KEY is empty in this
   build: to enable, the maintainer generates a keypair offline
   (scripts/sign-release.js), embeds the public key here, and
   signs each manifest; the private key must never ship in the
   app, the source, or any distribution zip. Until then,
   integrity rests on HTTPS + SHA-256. If a public key IS set,
   a missing/invalid signature refuses the update. */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { normalizeServerUrl } = require('./sync');
const { t: tr } = require('./i18n');
const { compareVersions } = require('./version');

const UPDATE_PUBLIC_KEY = ''; // PEM, maintainer-set; see above

function platformKey(platform, isFlatpak) {
  if (platform === 'win32') return 'win';
  if (isFlatpak) return 'flatpak';
  return 'linux';
}

function canonicalManifest(manifest) {
  const files = {};
  for (const k of Object.keys(manifest.files || {}).sort()) {
    const f = manifest.files[k];
    files[k] = { file: f.file, sha256: f.sha256, size: f.size || null };
  }
  return JSON.stringify({ version: manifest.version, files });
}

function verifyManifestSignature(manifest) {
  if (!UPDATE_PUBLIC_KEY) return { checked: false, ok: true };
  if (!manifest.signature) return { checked: true, ok: false };
  try {
    const ok = crypto.verify(
      null,
      Buffer.from(canonicalManifest(manifest), 'utf8'),
      UPDATE_PUBLIC_KEY,
      Buffer.from(manifest.signature, 'base64')
    );
    return { checked: true, ok };
  } catch (_e) {
    return { checked: true, ok: false };
  }
}

async function fetchManifest(serverUrl) {
  const base = normalizeServerUrl(serverUrl);
  if (!base) throw new Error(tr('ui.invalidUpdateServerURL'));
  const res = await fetch(base + '/v1/update');
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(tr('ui.failedToCheckForUpdates') + res.status + tr('common.closeParen'));
  const manifest = await res.json();
  if (!manifest || typeof manifest.version !== 'string' || !manifest.files) {
    throw new Error(tr('ui.theUpdateInformationIsMalformed'));
  }
  const sig = verifyManifestSignature(manifest);
  if (!sig.ok) throw new Error(tr('ui.failedToVerifyTheUpdateSignature'));
  return manifest;
}

/* Download the platform file, verify SHA-256, and only then
   keep it. On mismatch the file is deleted. */
async function downloadUpdate(serverUrl, manifest, key, destDir) {
  const base = normalizeServerUrl(serverUrl);
  const entry = manifest.files[key];
  if (!base || !entry)
    throw new Error(tr('ui.noUpdateAvailableForThisPlatform'));
  const res = await fetch(
    base + '/v1/update/files/' + encodeURIComponent(entry.file)
  );
  if (!res.ok)
    throw new Error(tr('ui.downloadFailed.42bc57') + res.status + tr('common.closeParen'));
  const buf = Buffer.from(await res.arrayBuffer());
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (sha !== entry.sha256) {
    throw new Error(tr('ui.discardedBecauseTheSHA256HashDidnT'));
  }
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, path.basename(entry.file));
  fs.writeFileSync(dest, buf);
  return { path: dest, size: buf.length, sha256: sha };
}


/* ---------- rollback-capable apply ----------
   Downloading is only half of an update. Applying replaces
   the running install, so it is done by src/update-helper.js
   after this process exits: the helper copies the staged
   tree over the install dir, launches the new version, and
   waits for the boot-confirmation file (written by the app
   once its renderer loaded). No confirmation within the
   timeout, or an early exit, restores the previous version
   from the backup taken here and relaunches it. The backup
   covers exactly the files the update overwrites; files the
   update adds are listed so rollback can remove them. One
   backup generation is kept, which also powers the manual
   "roll back" button in settings. Flatpak installs are
   read-only and keep the guided manual flow. */
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 20000;

function safeRelPath(name) {
  const rel = String(name || '').replace(/\\/g, '/');
  if (!rel || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return null;
  const parts = rel.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) return null;
  return parts.join('/');
}
function writeStagedFile(destDir, rel, data, mode) {
  const dest = path.join(destDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, data);
  if (mode) {
    try {
      fs.chmodSync(dest, mode & 0o777);
    } catch (_e) {
      /* best effort */
    }
  }
}
function extractZip(buf, destDir) {
  /* End of central directory record, scanned from the tail. */
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  if (count > MAX_ARCHIVE_FILES) throw new Error('archive has too many files');
  let off = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50)
      throw new Error('malformed zip central directory');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const extAttrs = buf.readUInt32LE(off + 38);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    const rel = safeRelPath(name);
    if (!rel || name.endsWith('/')) continue;
    const unixMode = extAttrs >>> 16;
    if ((unixMode & 0o170000) === 0o120000)
      throw new Error('archive contains a symlink: ' + name);
    if (buf.readUInt32LE(localOff) !== 0x04034b50)
      throw new Error('malformed zip local header');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) data = zlib.inflateRawSync(comp);
    else throw new Error('unsupported zip method ' + method);
    writeStagedFile(destDir, rel, data, unixMode);
    files.push(rel);
  }
  return files;
}
function extractTar(buf, destDir) {
  const files = [];
  let off = 0;
  let longName = null;
  let paxPath = null;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const str = (start, len) =>
      header
        .toString('utf8', start, start + len)
        .replace(/\0.*$/, '')
        .trim();
    const size = parseInt(str(124, 12) || '0', 8) || 0;
    const mode = parseInt(str(100, 8) || '0', 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    let name = str(0, 100);
    const prefix = str(345, 155);
    if (prefix) name = prefix + '/' + name;
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/, '');
      continue;
    }
    if (type === 'x' || type === 'g') {
      const m = /(?:^|\n)\d+ path=([^\n]+)/.exec(data.toString('utf8'));
      if (m) paxPath = m[1];
      continue;
    }
    if (longName) name = longName;
    if (paxPath) name = paxPath;
    longName = null;
    paxPath = null;
    if (type === '1' || type === '2')
      throw new Error('archive contains a link: ' + name);
    if (type !== '0' && type !== '') continue; // dirs etc.
    const rel = safeRelPath(name);
    if (!rel) continue;
    if (files.length >= MAX_ARCHIVE_FILES)
      throw new Error('archive has too many files');
    writeStagedFile(destDir, rel, Buffer.from(data), mode);
    files.push(rel);
  }
  return files;
}
function extractArchive(archivePath, destDir) {
  const buf = fs.readFileSync(archivePath);
  if (buf.length > MAX_ARCHIVE_BYTES) throw new Error('archive too large');
  fs.mkdirSync(destDir, { recursive: true });
  if (/\.zip$/i.test(archivePath)) return extractZip(buf, destDir);
  if (/\.(tar\.gz|tgz)$/i.test(archivePath))
    return extractTar(zlib.gunzipSync(buf), destDir);
  if (/\.tar$/i.test(archivePath)) return extractTar(buf, destDir);
  throw new Error('unsupported update archive: ' + path.basename(archivePath));
}
function listTreeFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), r);
      else if (entry.isFile()) out.push(r);
    }
  };
  walk(root, '');
  return out.sort();
}
/* Archives usually wrap everything in one top folder
   (pararel/ or the electron-builder output dir). The staged
   root is that folder when it looks like the app. */
function stagedRootOf(dir) {
  const looksLikeApp = (d) =>
    fs.existsSync(path.join(d, 'package.json')) ||
    fs.existsSync(path.join(d, 'resources', 'app.asar')) ||
    fs.existsSync(path.join(d, 'src', 'main.js'));
  if (looksLikeApp(dir)) return dir;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory());
  if (entries.length === 1) {
    const inner = path.join(dir, entries[0].name);
    if (looksLikeApp(inner)) return inner;
  }
  return dir;
}
function updateStateFile(userDataDir) {
  return path.join(userDataDir, 'updates', 'state.json');
}
function readUpdateState(userDataDir) {
  try {
    return JSON.parse(fs.readFileSync(updateStateFile(userDataDir), 'utf8'));
  } catch (_e) {
    return null;
  }
}
/* Extract the downloaded archive, back up every install file
   it would overwrite, and write the state the helper needs.
   Nothing in the install dir is touched here. */
function prepareUpdate(opts) {
  const {
    archivePath,
    userDataDir,
    installDir,
    fromVersion,
    toVersion,
    launch
  } = opts;
  const updatesDir = path.join(userDataDir, 'updates');
  const stagedDir = path.join(updatesDir, 'staged');
  const backupDir = path.join(updatesDir, 'backup');
  fs.rmSync(stagedDir, { recursive: true, force: true });
  extractArchive(archivePath, stagedDir);
  const root = stagedRootOf(stagedDir);
  const stagedFiles = listTreeFiles(root);
  if (!stagedFiles.length) throw new Error('update archive is empty');
  /* A source-layout archive must declare the version the
     manifest promised; packaged layouts carry app.asar and
     are trusted via the manifest SHA-256 instead. */
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const declared = pkg.pararelVersion || pkg.version;
      if (declared && compareVersions(declared, toVersion) !== 0) {
        throw new Error(
          'archive version ' + declared + ' != manifest ' + toVersion
        );
      }
    } catch (err) {
      if (/archive version/.test(err.message)) throw err;
      /* unreadable package.json: SHA-256 already verified */
    }
  }
  fs.rmSync(backupDir, { recursive: true, force: true });
  const overwrittenFiles = [];
  const addedFiles = [];
  for (const rel of stagedFiles) {
    const target = path.join(installDir, rel);
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      const backed = path.join(backupDir, rel);
      fs.mkdirSync(path.dirname(backed), { recursive: true });
      fs.copyFileSync(target, backed);
      overwrittenFiles.push(rel);
    } else {
      addedFiles.push(rel);
    }
  }
  const bootId = crypto.randomBytes(16).toString('hex');
  const state = {
    status: 'prepared',
    fromVersion,
    toVersion,
    installDir,
    stagedDir: root,
    backupDir,
    stagedFiles,
    overwrittenFiles,
    addedFiles,
    bootId,
    bootOkFile: path.join(updatesDir, 'boot-ok'),
    launch,
    preparedAt: new Date().toISOString()
  };
  fs.mkdirSync(updatesDir, { recursive: true });
  const stateFile = updateStateFile(userDataDir);
  state.stateFile = stateFile;
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  return state;
}
/* Called by the app once its renderer has loaded. If an
   update is waiting for boot confirmation and this boot is
   the updated version, confirm it so the helper keeps it. */
function confirmBoot(userDataDir, currentVersion) {
  const stateFile =
    process.env.PARAREL_UPDATE_STATE || updateStateFile(userDataDir);
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch (_e) {
    return false;
  }
  if (!state || state.status !== 'pending-boot') return false;
  if (compareVersions(currentVersion, state.toVersion) !== 0) return false;
  const bootId = process.env.PARAREL_UPDATE_BOOT_ID || state.bootId;
  if (bootId !== state.bootId) return false;
  fs.mkdirSync(path.dirname(state.bootOkFile), { recursive: true });
  fs.writeFileSync(state.bootOkFile, state.bootId + '\n');
  return true;
}

module.exports = {
  compareVersions,
  platformKey,
  canonicalManifest,
  verifyManifestSignature,
  fetchManifest,
  downloadUpdate,
  extractArchive,
  listTreeFiles,
  stagedRootOf,
  updateStateFile,
  readUpdateState,
  prepareUpdate,
  confirmBoot,
  UPDATE_PUBLIC_KEY
};

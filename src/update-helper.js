'use strict';
/* Pararel update helper: a tiny standalone process (plain
   Node, or the Electron binary with ELECTRON_RUN_AS_NODE=1)
   that applies a prepared update after the app has exited,
   launches the new version, and rolls back to the previous
   version if the new one does not confirm a successful boot.

   Why a separate process: if the new version is broken badly
   enough that its own main process never runs, rollback code
   inside the app would never run either. The helper survives
   the swap, watches for the boot-confirmation file the app
   writes once its renderer has loaded, and restores the
   backed-up files on timeout or early exit.

   Usage: update-helper.js <state.json> [--wait-pid N]
          [--mode apply|rollback] [--boot-timeout-ms N]
   The state file is written by src/update.js (prepareUpdate)
   and updated here as the outcome is decided. */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function log(state, msg) {
  try {
    fs.appendFileSync(
      path.join(path.dirname(state.stateFile), 'update-helper.log'),
      new Date().toISOString() + ' ' + msg + '\n'
    );
  } catch (_e) {
    /* logging must never break the update */
  }
}
function saveState(state) {
  const tmp = state.stateFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, state.stateFile);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
async function waitForPidExit(pid, timeoutMs) {
  if (!pid) return true;
  const deadline = Date.now() + (timeoutMs || 120000);
  for (;;) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (_e) {
      alive = false;
    }
    if (!alive) return true;
    if (Date.now() > deadline) return false;
    await sleep(200);
  }
}
function copyFileInto(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  try {
    fs.chmodSync(dest, fs.statSync(src).mode);
  } catch (_e) {
    /* mode is best effort (Windows) */
  }
}
/* Copy every staged file over the install dir. Only files the
   staged tree contains are touched; the backup taken at
   prepare time covers exactly the overwritten ones. */
function applyStaged(state) {
  for (const rel of state.stagedFiles) {
    copyFileInto(
      path.join(state.stagedDir, rel),
      path.join(state.installDir, rel)
    );
  }
}
/* Restore the previous version: put back every overwritten
   file from the backup and remove files the update added. */
function rollbackFiles(state) {
  for (const rel of state.overwrittenFiles || []) {
    const backed = path.join(state.backupDir, rel);
    if (fs.existsSync(backed)) {
      copyFileInto(backed, path.join(state.installDir, rel));
    }
  }
  for (const rel of state.addedFiles || []) {
    try {
      fs.rmSync(path.join(state.installDir, rel), { force: true });
    } catch (_e) {
      /* already gone */
    }
  }
}
function launch(state, detached) {
  const env = Object.assign({}, process.env, {
    PARAREL_UPDATE_BOOT_ID: state.bootId || '',
    PARAREL_UPDATE_STATE: state.stateFile
  });
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(state.launch.exe, state.launch.args || [], {
    detached: !!detached,
    stdio: 'ignore',
    env,
    cwd: state.installDir
  });
  if (detached) child.unref();
  return child;
}
async function waitForBoot(state, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let exited = false;
  child.once('exit', () => {
    exited = true;
  });
  child.once('error', () => {
    exited = true;
  });
  for (;;) {
    try {
      const ok = fs.readFileSync(state.bootOkFile, 'utf8').trim();
      if (ok && ok === state.bootId) return 'confirmed';
    } catch (_e) {
      /* not yet */
    }
    if (exited) return 'exited';
    if (Date.now() > deadline) return 'timeout';
    await sleep(250);
  }
}

async function main() {
  const stateFile = process.argv[2];
  const args = process.argv.slice(3);
  const opt = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
  };
  const waitPid = Number(opt('--wait-pid', '0')) || 0;
  const mode = opt('--mode', 'apply');
  const bootTimeoutMs = Number(opt('--boot-timeout-ms', '90000')) || 90000;
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.stateFile = stateFile;
  log(state, 'helper start mode=' + mode + ' to=' + state.toVersion);

  if (!(await waitForPidExit(waitPid))) {
    state.status = 'failed';
    state.error = 'app did not exit in time';
    saveState(state);
    log(state, 'failed: app did not exit');
    return 1;
  }

  if (mode === 'rollback') {
    rollbackFiles(state);
    state.status = 'rolled-back';
    state.rolledBackAt = new Date().toISOString();
    saveState(state);
    log(state, 'manual rollback done, relaunching previous version');
    launch(state, true);
    return 0;
  }

  try {
    fs.rmSync(state.bootOkFile, { force: true });
  } catch (_e) {
    /* ignore */
  }
  state.status = 'applying';
  saveState(state);
  try {
    applyStaged(state);
  } catch (err) {
    log(state, 'apply failed: ' + ((err && err.message) || err));
    rollbackFiles(state);
    state.status = 'rolled-back';
    state.error = 'apply failed: ' + ((err && err.message) || err);
    saveState(state);
    launch(state, true);
    return 1;
  }
  state.status = 'pending-boot';
  saveState(state);
  log(state, 'applied, launching new version');
  const child = launch(state, false);
  const outcome = await waitForBoot(state, child, bootTimeoutMs);
  if (outcome === 'confirmed') {
    state.status = 'confirmed';
    state.confirmedAt = new Date().toISOString();
    saveState(state);
    log(state, 'boot confirmed for ' + state.toVersion);
    child.unref();
    return 0;
  }
  log(state, 'boot not confirmed (' + outcome + '), rolling back');
  try {
    child.kill('SIGKILL');
  } catch (_e) {
    /* already gone */
  }
  await sleep(500);
  rollbackFiles(state);
  state.status = 'rolled-back';
  state.error = 'new version did not confirm boot (' + outcome + ')';
  state.rolledBackAt = new Date().toISOString();
  saveState(state);
  launch(state, true);
  return 1;
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      try {
        console.error('update-helper failed:', err);
      } catch (_e) {
        /* ignore */
      }
      process.exit(1);
    });
}
module.exports = { applyStaged, rollbackFiles, waitForPidExit };

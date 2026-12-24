import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acquireOperationLock,
  atomicWriteJsonSync,
  readRegularJsonSync,
  removeTreeEntries,
} from '../lib/atomic-fs.mjs';
import { openStoreDb, closeStoreDb, upsertThreadInDb } from '../lib/db.mjs';
import {
  APT_BUNDLE_ITEMS,
  buildReleaseBundle,
  collectWhitelistFiles,
} from '../lib/release-bundle.mjs';
import {
  normalizePluginRootPath,
  serveSidecarControl,
  waitForSidecarHealth,
} from '../lib/runtime-control.mjs';
import {
  dispatchDetachedUpdateJob,
  materializeWorkerBootstrap,
  runStandaloneRecoveryCli,
  runUpdateWorkerPlan,
  WORKER_BOOTSTRAP_FILES,
} from '../lib/update-worker.mjs';
import {
  applyPluginUpdate,
  checkPluginUpdate,
  getPluginUpdateJobStatus,
  maybeTriggerStartupRecovery,
  resetUpdateCache,
  runStartupAutoHotReloadIfNeeded,
  triggerControlledSidecarRestart,
} from '../lib/updater.mjs';
import { REMOTE_BLOCKED_ROUTES } from '../lib/remote/gateway.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');

function makeTempEnv(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const geminiDir = path.join(root, '.gemini');
  const pluginsDir = path.join(geminiDir, 'config', 'plugins');
  const configPath = path.join(geminiDir, 'config', 'config.json');
  const appDataDir = path.join(geminiDir, 'antigravity');
  const stateDir = path.join(appDataDir, 'extensions', 'apt');
  const runtimeDir = path.join(stateDir, 'runtime');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  atomicWriteJsonSync(configPath, {
    theme: 'dark',
    plugins: {
      apt: { enabled: true, customSetting: 'preserve-me' },
      unrelated: { enabled: true },
    },
  });

  const prevEnv = {
    APT_FORBID_DEFAULT_HOST_STATE_DIR: process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    APT_SIDECAR_NO_AUTOSTART: process.env.APT_SIDECAR_NO_AUTOSTART,
  };
  process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;

  t.after(() => {
    try {
      closeStoreDb(stateDir, { checkpoint: 'TRUNCATE' });
    } catch {
      // ignore close failures
    }
    resetUpdateCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      removeTreeEntries(root, { preserveRoot: false });
    } catch {
      // ignore cleanup failures
    }
  });

  return { root, geminiDir, pluginsDir, configPath, appDataDir, stateDir, runtimeDir };
}

function buildVersionedPluginAndBundle(rootDir, version = '3.2.0', { outDir = '' } = {}) {
  const stagingSource = path.join(rootDir, `src-${version}`);
  const files = collectWhitelistFiles(REPO_ROOT);
  for (const rel of files) {
    const dst = path.join(stagingSource, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    let buf = fs.readFileSync(path.join(REPO_ROOT, ...rel.split('/')));
    if (
      rel === 'plugin.json' ||
      rel === 'sidecars/threads/sidecar.json' ||
      rel === 'sidecars/threads/package.json'
    ) {
      const obj = JSON.parse(buf.toString('utf8'));
      obj.version = version;
      buf = Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    } else if (rel === 'mcp/server.mjs') {
      const txt = buf.toString('utf8').replace(
        /(const\s+SERVER_INFO\s*=\s*\{[\s\S]*?\bversion\s*:\s*['"])[^'"]+(['"])/,
        `$1${version}$2`,
      );
      buf = Buffer.from(txt, 'utf8');
    }
    fs.writeFileSync(dst, buf);
  }
  const bundle = buildReleaseBundle({
    rootDir: stagingSource,
    outDir: outDir || path.join(rootDir, `dist-${version}`),
    writeFiles: true,
  });
  return { stagingSource, bundle };
}

test('Minimal 10-file bootstrap has zero SQLite/db/store/ls-client coupling and runs scripts/update-worker.mjs standalone', async (t) => {
  assert.equal(WORKER_BOOTSTRAP_FILES.length, 10);
  assert.ok(APT_BUNDLE_ITEMS.scriptsRuntimeAllowlist.includes('scripts/update-worker.mjs'));
  assert.ok(APT_BUNDLE_ITEMS.scriptsRuntimeAllowlist.includes('scripts/run-update-worker.cmd'));

  const forbiddenImportRe = /^[\s]*import\b.*(?:db\.mjs|store\.mjs|ls-client\.mjs|updater\.mjs|node:sqlite)/m;
  for (const rel of WORKER_BOOTSTRAP_FILES) {
    if (!rel.endsWith('.mjs')) continue;
    const text = fs.readFileSync(path.join(REPO_ROOT, ...rel.split('/')), 'utf8');
    assert.equal(
      forbiddenImportRe.test(text),
      false,
      `Bootstrap file ${rel} must not import db/store/ls-client/updater/node:sqlite`,
    );
  }
  // Confirm release-bundle.mjs only lazy-requires version-drift inside getDefaultDriftWatchFiles
  const rbText = fs.readFileSync(path.join(REPO_ROOT, 'lib/release-bundle.mjs'), 'utf8');
  assert.doesNotMatch(rbText, /^\s*import\s+.*version-drift\.mjs/m);

  const env = makeTempEnv(t, 'apt-m2-boot-');
  const bootstrapDir = path.join(env.root, 'boot-isolated');
  const mat = materializeWorkerBootstrap(REPO_ROOT, bootstrapDir);
  assert.equal(mat.fileCount, 10);
  const pkg = readRegularJsonSync(path.join(bootstrapDir, 'package.json')).data;
  assert.equal(pkg.type, 'module');

  // Verify scripts/update-worker.mjs executes restart-sidecar plan strictly inside bootstrapDir in a child process!
  const installedDir = path.join(env.pluginsDir, 'apt');
  fs.mkdirSync(installedDir, { recursive: true });
  atomicWriteJsonSync(path.join(installedDir, 'plugin.json'), { name: 'apt', version: '3.1.0' });
  const jobDir = path.join(env.stateDir, 'update-jobs', 'boot-job-1');
  const isolatedBoot = path.join(jobDir, 'bootstrap');
  materializeWorkerBootstrap(REPO_ROOT, isolatedBoot);

  const lockNonce = 'boot-nonce-1';
  const lockPath = path.join(env.stateDir, 'update.lock');
  const lock = await acquireOperationLock(lockPath, {
    kind: 'restart-sidecar',
    jobId: 'boot-job-1',
    lockNonce,
    pid: process.pid,
  });
  assert.equal(lock.acquired, true);

  const planPath = path.join(jobDir, 'plan.json');
  atomicWriteJsonSync(planPath, {
    jobId: 'boot-job-1',
    kind: 'restart-sidecar',
    lockNonce,
    stateDir: env.stateDir,
    runtimeDir: env.runtimeDir,
    pluginsDir: env.pluginsDir,
    configPath: env.configPath,
    configKey: 'apt',
    installedDir,
    fromVersion: '3.1.0',
    expectedVersion: '3.1.0',
    bootTokenBefore: 'old-boot-tok',
    restartDelayMs: 50,
    healthTimeoutMs: 2000,
    createdAt: new Date().toISOString(),
  });

  // Spawn isolated bootstrap script with --supervise to exercise cmd-close fast detach -> --worker-run
  const workerScript = path.join(isolatedBoot, 'scripts', 'update-worker.mjs');
  const child = spawn(process.execPath, [workerScript, '--worker-run', '--plan', planPath], {
    cwd: os.tmpdir(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const childExitPromise = new Promise((resolveExit) => {
    if (child.exitCode !== null) {
      resolveExit({ code: child.exitCode, signal: null });
    } else {
      child.once('exit', (code, signal) => resolveExit({ code, signal }));
    }
  });
  let ctlTimer = null;
  t.after(() => {
    clearTimeout(ctlTimer);
    child.stdout?.destroy();
    child.stderr?.destroy();
    if (!child.killed && child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore cleanup kill errors
      }
    }
  });
  let childStdout = '';
  let childStderr = '';
  child.stdout.on('data', (c) => {
    childStdout += c.toString();
  });
  child.stderr.on('data', (c) => {
    childStderr += c.toString();
  });
  const readyPath = path.join(jobDir, 'worker-ready.json');
  const deadline = Date.now() + 5000;
  let ready = null;
  while (Date.now() < deadline) {
    if (fs.existsSync(readyPath)) {
      ready = readRegularJsonSync(readyPath).data;
      if (ready?.nonce === lockNonce) break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(ready && ready.pid > 0, `Detached bootstrap worker must write worker-ready.json (stderr: ${childStderr})`);
  await lock.update({ pid: ready.pid, lockNonce });

  let freshCtl = null;
  t.after(async () => {
    if (freshCtl) await freshCtl.close();
  });

  atomicWriteJsonSync(path.join(jobDir, 'worker-grant.json'), {
    nonce: lockNonce,
    pid: ready.pid,
    lockPath,
    grantedAt: new Date().toISOString(),
  });

  ctlTimer = setTimeout(async () => {
    freshCtl = await serveSidecarControl({
      runtimeDir: env.runtimeDir,
      version: '3.1.0',
      apiRevision: 47,
      bootToken: 'new-boot-tok-child',
      pluginRoot: installedDir,
    });
  }, 150);
  ctlTimer.unref?.();

  const exitInfo = await childExitPromise;
  const exitCode = exitInfo.code;
  const jobEntries = fs.existsSync(jobDir) ? fs.readdirSync(jobDir) : [];
  const workerLog = fs.existsSync(path.join(jobDir, 'update-worker.log'))
    ? fs.readFileSync(path.join(jobDir, 'update-worker.log'), 'utf8')
    : '';
  assert.equal(exitCode, 0, `Worker exited ${JSON.stringify(exitInfo)}, stdout=${childStdout}, stderr=${childStderr}, log=${workerLog}`);
  assert.equal(
    fs.existsSync(path.join(env.stateDir, 'update-state.json')),
    true,
    `Missing update-state.json, exitInfo=${JSON.stringify(exitInfo)}, stdout=${childStdout}, stderr=${childStderr}, stateDir=${fs.readdirSync(env.stateDir).join(',')}, jobEntries=${jobEntries.join(',')}, log=${workerLog}`,
  );
  const stateAfter = readRegularJsonSync(path.join(env.stateDir, 'update-state.json')).data;
  assert.equal(stateAfter.status, 'completed');
  assert.equal(stateAfter.bootTokenAfter, 'new-boot-tok-child');
  assert.equal(fs.existsSync(lockPath), false, 'Worker must release handed-off lock on exit');
  const finalCfg = readRegularJsonSync(env.configPath).data;
  assert.equal(finalCfg.plugins.apt.enabled, true);
  assert.equal(finalCfg.plugins.apt.customSetting, 'preserve-me');
  assert.equal(finalCfg.plugins.unrelated.enabled, true);
});

test('dispatchDetachedUpdateJob falls back from explorer-cmd at 55% timeout to node-worker cleanly', async (t) => {
  const env = makeTempEnv(t, 'apt-m2-fallback-');
  const installedDir = path.join(env.pluginsDir, 'apt');
  const v1 = buildVersionedPluginAndBundle(env.root, '3.1.0');
  fs.cpSync(v1.stagingSource, installedDir, { recursive: true });

  const spawnCalls = [];
  let timer = null;
  t.after(() => clearTimeout(timer));

  const res = await dispatchDetachedUpdateJob(
    {
      kind: 'restart-sidecar',
      jobId: 'fb-job',
      stateDir: env.stateDir,
      pluginRoot: installedDir,
      configPath: env.configPath,
      configKey: 'apt',
    },
    {
      platform: 'win32',
      preferExplorerEscape: true,
      workerHandshakeTimeoutMs: 400,
      isProcessAlive: () => true,
      spawnImpl: (cmd, args) => {
        spawnCalls.push({ cmd, args });
        if (spawnCalls.length === 2) {
          // node-worker writes worker-ready.json promptly
          const readyPath = path.join(env.stateDir, 'update-jobs', 'fb-job', 'worker-ready.json');
          const plan = readRegularJsonSync(
            path.join(env.stateDir, 'update-jobs', 'fb-job', 'plan.json'),
          ).data;
          timer = setTimeout(() => {
            atomicWriteJsonSync(readyPath, { nonce: plan.lockNonce, pid: process.pid });
          }, 20);
          timer.unref?.();
        }
        return { pid: 12345, unref() {} };
      },
    },
  );

  assert.equal(res.ok, true);
  assert.equal(spawnCalls.length, 2);
  assert.match(spawnCalls[0].cmd, /explorer\.exe$/i);
  assert.equal(res.strategyUsed, 'node-worker');
  assert.equal(res.fallbackUsed, true);
});

test('bundle-update succeeds end-to-end (with non-4xx retry, EXDEV/EPERM in-place fallback, pending-reload autoHotReloadMcp, and backup pruning) and rolls back cleanly on failure', async (t) => {
  const env = makeTempEnv(t, 'apt-m2-bundle-');
  const installedDir = path.join(env.pluginsDir, 'apt');
  const v1 = buildVersionedPluginAndBundle(env.root, '3.1.0');
  fs.rmSync(installedDir, { recursive: true, force: true });
  fs.cpSync(v1.stagingSource, installedDir, { recursive: true });
  // Add an orphan file to v1 install to verify synchronizeTree removes orphans
  fs.writeFileSync(path.join(installedDir, 'legacy-orphan.txt'), 'remove-on-sync', 'utf8');

  const v2 = buildVersionedPluginAndBundle(env.root, '3.2.0');
  const bundleUrl = 'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz';
  const shaUrl = 'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz.sha256';
  const cdnUrl = 'https://objects.githubusercontent.com/apt-cdn/v3.2.0/apt-v3.2.0.bundle.gz';

  // Plant 3 old backups to test MAX_BACKUP_RETENTION = 2 pruning
  const backupsRoot = path.join(env.stateDir, 'update-backups');
  for (let i = 1; i <= 3; i += 1) {
    const oldBk = path.join(backupsRoot, `backup-3.0.${i}-old${i}`);
    fs.mkdirSync(oldBk, { recursive: true });
    fs.writeFileSync(path.join(oldBk, 'marker.txt'), `old-${i}`, 'utf8');
    const tTime = new Date(Date.now() - (10 - i) * 60_000);
    fs.utimesSync(oldBk, tTime, tTime);
  }

  let fetchAttemptBundle = 0;
  const flakyFetch = async (url, init) => {
    if (url === shaUrl) {
      return new Response(v2.bundle.checksumText, { status: 200 });
    }
    if (url === bundleUrl) {
      fetchAttemptBundle += 1;
      if (fetchAttemptBundle === 1) {
        return new Response('transient glitch', { status: 503 });
      }
      return new Response(null, { status: 302, headers: { Location: cdnUrl } });
    }
    if (url === cdnUrl) {
      return new Response(v2.bundle.gzBuffer, { status: 200 });
    }
    return new Response('unexpected', { status: 404 });
  };

  // Seed active MCP snapshot to test pending-reload staleMcpPids capture
  atomicWriteJsonSync(path.join(env.runtimeDir, `mcp-${process.pid}.json`), {
    kind: 'mcp_runtime',
    pid: process.pid,
    version: '3.1.0',
  });

  const jobId = 'bundle-ok-job';
  const jobDir = path.join(env.stateDir, 'update-jobs', jobId);
  const lockPath = path.join(env.stateDir, 'update.lock');
  const lockNonce = 'bundle-ok-nonce';
  const lock = await acquireOperationLock(lockPath, {
    kind: 'bundle-update',
    jobId,
    lockNonce,
    pid: process.pid,
  });
  await lock.update({ pid: process.pid, lockNonce });

  atomicWriteJsonSync(path.join(jobDir, 'plan.json'), {
    jobId,
    kind: 'bundle-update',
    lockNonce,
    stateDir: env.stateDir,
    runtimeDir: env.runtimeDir,
    geminiDir: env.geminiDir,
    pluginsDir: env.pluginsDir,
    configPath: env.configPath,
    configKey: 'apt',
    installedDir,
    fromVersion: '3.1.0',
    expectedVersion: '3.2.0',
    repoSlug: 'agy-plugins/APT',
    bundleAsset: {
      name: v2.bundle.bundleFileName,
      url: bundleUrl,
      checksumUrl: shaUrl,
      sha256: v2.bundle.bundleSha256,
      size: v2.bundle.compressedBytes,
    },
    bootTokenBefore: 'boot-v1',
    createdAt: new Date().toISOString(),
  });
  atomicWriteJsonSync(path.join(jobDir, 'worker-grant.json'), {
    nonce: lockNonce,
    pid: process.pid,
    lockPath,
  });

  // Simulate directory rename EPERM/EXDEV fallback once on installedDir -> backup, then succeed on copying -> backup
  let simulatedBackupRenameFail = true;
  let spawnedV2Ctl = null;
  t.after(async () => {
    if (spawnedV2Ctl) await spawnedV2Ctl.close();
  });

  const outOk = await runUpdateWorkerPlan(path.join(jobDir, 'plan.json'), {
    fetchImpl: flakyFetch,
    isProcessAlive: (pid) => pid === process.pid,
    renameFn: async (a, b, opts) => {
      if (simulatedBackupRenameFail && path.resolve(a) === path.resolve(installedDir)) {
        simulatedBackupRenameFail = false;
        const err = new Error('EXDEV cross-device swap');
        err.code = 'EXDEV';
        throw err;
      }
      return fs.renameSync(a, b);
    },
    stopSidecarRuntimesFn: async () => ({ attempted: 1, allExited: true, results: [] }),
    waitForSidecarHealthFn: async (rDir, opts) => {
      assert.equal(opts.expectedVersion, '3.2.0');
      assert.ok(opts.excludeBootTokens.includes('boot-v1'));
      spawnedV2Ctl = await serveSidecarControl({
        runtimeDir: rDir,
        version: '3.2.0',
        apiRevision: 47,
        bootToken: 'boot-v2',
        pluginRoot: installedDir,
      });
      return { ok: true, health: { bootToken: 'boot-v2', version: '3.2.0', healthy: true, dbReady: true } };
    },
  });

  assert.equal(outOk.ok, true);
  assert.equal(fetchAttemptBundle, 2, 'Should retry 503 once before redirect');
  assert.equal(fs.existsSync(path.join(installedDir, 'legacy-orphan.txt')), false, 'in-place synchronizeTree must delete orphan files');
  assert.equal(readRegularJsonSync(path.join(installedDir, 'plugin.json')).data.version, '3.2.0');
  assert.equal(readRegularJsonSync(path.join(installedDir, '.apt-install.json')).data.version, '3.2.0');
  assert.equal(fs.existsSync(path.join(env.stateDir, 'install-recovery.json')), false);
  const pendingReload = readRegularJsonSync(path.join(env.runtimeDir, 'pending-reload.json')).data;
  assert.equal(pendingReload.autoHotReloadMcp, true);
  assert.equal(pendingReload.triggerSource, 'detached_worker');
  assert.deepEqual(pendingReload.staleMcpPids, [process.pid]);
  // Verify backupsRoot pruned to MAX_BACKUP_RETENTION = 2
  const remainingBackups = fs.readdirSync(backupsRoot).filter((d) => d.startsWith('backup-'));
  assert.equal(remainingBackups.length, 2);

  // Now simulate health-timeout failure on upgrade 3.2.0 -> 3.3.0 -> auto rollback restores 3.2.0!
  const v3 = buildVersionedPluginAndBundle(env.root, '3.3.0');
  const rbJobId = 'bundle-rb-job';
  const rbJobDir = path.join(env.stateDir, 'update-jobs', rbJobId);
  const rbNonce = 'bundle-rb-nonce';
  const rbLock = await acquireOperationLock(lockPath, {
    kind: 'bundle-update',
    jobId: rbJobId,
    lockNonce: rbNonce,
    pid: process.pid,
  });
  await rbLock.update({ pid: process.pid, lockNonce: rbNonce });
  const v3Url = 'https://github.com/agy-plugins/APT/releases/download/v3.3.0/apt-v3.3.0.bundle.gz';
  const v3ShaUrl = 'https://github.com/agy-plugins/APT/releases/download/v3.3.0/apt-v3.3.0.bundle.gz.sha256';
  atomicWriteJsonSync(path.join(rbJobDir, 'plan.json'), {
    jobId: rbJobId,
    kind: 'bundle-update',
    lockNonce: rbNonce,
    stateDir: env.stateDir,
    runtimeDir: env.runtimeDir,
    geminiDir: env.geminiDir,
    pluginsDir: env.pluginsDir,
    configPath: env.configPath,
    configKey: 'apt',
    installedDir,
    fromVersion: '3.2.0',
    expectedVersion: '3.3.0',
    repoSlug: 'agy-plugins/APT',
    bundleAsset: {
      name: v3.bundle.bundleFileName,
      url: v3Url,
      checksumUrl: v3ShaUrl,
      sha256: v3.bundle.bundleSha256,
    },
    bootTokenBefore: 'boot-v2',
    createdAt: new Date().toISOString(),
  });
  atomicWriteJsonSync(path.join(rbJobDir, 'worker-grant.json'), {
    nonce: rbNonce,
    pid: process.pid,
    lockPath,
  });
  const outRb = await runUpdateWorkerPlan(path.join(rbJobDir, 'plan.json'), {
    isProcessAlive: (pid) => pid === process.pid,
    stopSidecarRuntimesFn: async () => ({ attempted: 0, allExited: true, results: [] }),
    waitForSidecarHealthFn: async () => ({ ok: false, reason: 'health_timeout', lastProbeError: 'boot crashed' }),
    fetchImpl: async (url) => {
      if (url === v3ShaUrl) return new Response(v3.bundle.checksumText, { status: 200 });
      if (url === v3Url) return new Response(v3.bundle.gzBuffer, { status: 200 });
      return new Response('missing', { status: 404 });
    },
  });
  assert.equal(outRb.ok, false);
  assert.equal(outRb.rolledBack, true);
  assert.equal(outRb.state.status, 'rolled-back');
  assert.equal(readRegularJsonSync(path.join(installedDir, 'plugin.json')).data.version, '3.2.0');
  assert.equal(readRegularJsonSync(env.configPath).data.plugins.apt.enabled, true);
  assert.equal(readRegularJsonSync(env.configPath).data.plugins.apt.customSetting, 'preserve-me');
});

test('Stage 1 security aborts without retry on 404/disallowed redirect, Stage 2 aborts on corrupt config.json, and startup recovery enforces 30s x 3 throttle', async (t) => {
  const env = makeTempEnv(t, 'apt-m2-sec-');
  const installedDir = path.join(env.pluginsDir, 'apt');
  const v1 = buildVersionedPluginAndBundle(env.root, '3.1.0');
  fs.rmSync(installedDir, { recursive: true, force: true });
  fs.cpSync(v1.stagingSource, installedDir, { recursive: true });
  const v2 = buildVersionedPluginAndBundle(env.root, '3.2.0');

  // 1. Disallowed redirect fails immediately on first hop (0 retries)
  const badRedirectJobDir = path.join(env.stateDir, 'update-jobs', 'bad-redir');
  const lockPath = path.join(env.stateDir, 'update.lock');
  const l1 = await acquireOperationLock(lockPath, { jobId: 'bad-redir', lockNonce: 'n1', pid: process.pid });
  atomicWriteJsonSync(path.join(badRedirectJobDir, 'plan.json'), {
    jobId: 'bad-redir',
    kind: 'bundle-update',
    lockNonce: 'n1',
    stateDir: env.stateDir,
    runtimeDir: env.runtimeDir,
    geminiDir: env.geminiDir,
    pluginsDir: env.pluginsDir,
    configPath: env.configPath,
    configKey: 'apt',
    installedDir,
    fromVersion: '3.1.0',
    expectedVersion: '3.2.0',
    repoSlug: 'agy-plugins/APT',
    bundleAsset: {
      name: v2.bundle.bundleFileName,
      url: 'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz',
      sha256: v2.bundle.bundleSha256,
    },
  });
  atomicWriteJsonSync(path.join(badRedirectJobDir, 'worker-grant.json'), { nonce: 'n1', pid: process.pid, lockPath });

  let redirFetches = 0;
  await assert.rejects(
    () =>
      runUpdateWorkerPlan(path.join(badRedirectJobDir, 'plan.json'), {
        fetchImpl: async () => {
          redirFetches += 1;
          return new Response(null, { status: 302, headers: { Location: 'https://evil.example/payload.gz' } });
        },
      }),
    (err) => err?.code === 'disallowed_redirect_url',
  );
  assert.equal(redirFetches, 1, 'Security redirect failure must never retry');

  // 2. Corrupt config.json aborts Stage 2 without overwriting installedDir or corrupting config further
  fs.writeFileSync(env.configPath, '{broken json', 'utf8');
  const cfgJobDir = path.join(env.stateDir, 'update-jobs', 'bad-cfg');
  await acquireOperationLock(lockPath, { jobId: 'bad-cfg', lockNonce: 'n2', pid: process.pid });
  atomicWriteJsonSync(path.join(cfgJobDir, 'plan.json'), {
    jobId: 'bad-cfg',
    kind: 'bundle-update',
    lockNonce: 'n2',
    stateDir: env.stateDir,
    runtimeDir: env.runtimeDir,
    geminiDir: env.geminiDir,
    pluginsDir: env.pluginsDir,
    configPath: env.configPath,
    configKey: 'apt',
    installedDir,
    fromVersion: '3.1.0',
    expectedVersion: '3.2.0',
    repoSlug: 'agy-plugins/APT',
    bundleAsset: {
      name: v2.bundle.bundleFileName,
      url: 'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz',
      sha256: v2.bundle.bundleSha256,
    },
  });
  atomicWriteJsonSync(path.join(cfgJobDir, 'worker-grant.json'), { nonce: 'n2', pid: process.pid, lockPath });
  await assert.rejects(
    () =>
      runUpdateWorkerPlan(path.join(cfgJobDir, 'plan.json'), {
        fetchImpl: async () => new Response(v2.bundle.gzBuffer, { status: 200 }),
      }),
    (err) => err?.code === 'ERR_INVALID_CONFIG_JSON',
  );
  assert.equal(fs.readFileSync(env.configPath, 'utf8'), '{broken json');
  assert.equal(readRegularJsonSync(path.join(installedDir, 'plugin.json')).data.version, '3.1.0');

  // 3. Cold-start recovery throttling: 30s cooldown x max 3 attempts per markerKey
  atomicWriteJsonSync(env.configPath, { plugins: { apt: { enabled: false } } });
  atomicWriteJsonSync(path.join(env.stateDir, 'install-recovery.json'), {
    kind: 'restart',
    phase: 'restarting',
    markerKey: 'rec-marker-1',
    configPath: env.configPath,
    configKey: 'apt',
    previousConfigEntry: { enabled: true },
    hadConfigEntry: true,
  });
  let clock = 100_000;
  let dispatchCount = 0;
  const fakeDispatch = async () => {
    dispatchCount += 1;
    return { ok: true, jobId: `rec-${dispatchCount}` };
  };
  const r1 = await maybeTriggerStartupRecovery({
    pluginDir: installedDir,
    stateDir: env.stateDir,
    nowFn: () => clock,
    dispatchFn: fakeDispatch,
  });
  assert.equal(r1.triggered, true);
  // Cooldown active (< 30s)
  clock += 10_000;
  const rCooldown = await maybeTriggerStartupRecovery({
    pluginDir: installedDir,
    stateDir: env.stateDir,
    nowFn: () => clock,
    dispatchFn: fakeDispatch,
  });
  assert.equal(rCooldown.triggered, false);
  assert.equal(rCooldown.reason, 'cooldown_active');
  // Attempts 2 and 3 after 30s
  clock += 30_000;
  await maybeTriggerStartupRecovery({ pluginDir: installedDir, stateDir: env.stateDir, nowFn: () => clock, dispatchFn: fakeDispatch });
  clock += 30_000;
  await maybeTriggerStartupRecovery({ pluginDir: installedDir, stateDir: env.stateDir, nowFn: () => clock, dispatchFn: fakeDispatch });
  clock += 30_000;
  const rMax = await maybeTriggerStartupRecovery({
    pluginDir: installedDir,
    stateDir: env.stateDir,
    nowFn: () => clock,
    dispatchFn: fakeDispatch,
  });
  assert.equal(rMax.triggered, false);
  assert.equal(rMax.reason, 'max_retries_exceeded');
  assert.equal(dispatchCount, 3);
});

test('updater.mjs M2: 4 fail-closed gates, dev -rc.N bundle apply, expectedVersion 409, dead worker 5s convergence, controlled Git restart, and REMOTE_BLOCKED_ROUTES', async (t) => {
  const env = makeTempEnv(t, 'apt-m2-gates-');
  const installedDir = path.join(env.pluginsDir, 'apt');
  const v1 = buildVersionedPluginAndBundle(env.root, '3.1.0');
  fs.rmSync(installedDir, { recursive: true, force: true });
  fs.cpSync(v1.stagingSource, installedDir, { recursive: true });
  const vRc = buildVersionedPluginAndBundle(env.root, '3.2.0-rc.1');

  const rcReleaseFetch = async (url) => {
    if (url.includes('/releases')) {
      return new Response(
        JSON.stringify([
          {
            tag_name: 'v3.2.0-rc.1',
            draft: false,
            prerelease: true,
            published_at: '2026-12-21T00:00:00Z',
            html_url: 'https://github.com/agy-plugins/APT/releases/tag/v3.2.0-rc.1',
            body: '## Highlights\n- M2 RC1',
            assets: [
              {
                name: vRc.bundle.bundleFileName,
                state: 'uploaded',
                size: vRc.bundle.compressedBytes,
                digest: `sha256:${vRc.bundle.bundleSha256}`,
                browser_download_url: `https://github.com/agy-plugins/APT/releases/download/v3.2.0-rc.1/${vRc.bundle.bundleFileName}`,
              },
              {
                name: vRc.bundle.checksumFileName,
                state: 'uploaded',
                size: 88,
                browser_download_url: `https://github.com/agy-plugins/APT/releases/download/v3.2.0-rc.1/${vRc.bundle.checksumFileName}`,
              },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('missing', { status: 404 });
  };

  // Dev -rc.1 non-Git install opens canApplyUpdate: true
  const rcCheck = await checkPluginUpdate({
    channel: 'dev',
    force: true,
    pluginDir: installedDir,
    stateDir: env.stateDir,
    fetchFn: rcReleaseFetch,
  });
  assert.equal(rcCheck.ok, true);
  assert.equal(rcCheck.hasUpdate, true);
  assert.equal(rcCheck.canApplyUpdate, true);
  assert.equal(rcCheck.targetVersion, '3.2.0-rc.1');

  // Gate 1: dual_install blocks applyPluginUpdate
  const dupDir = path.join(env.pluginsDir, 'project-threads');
  fs.mkdirSync(dupDir, { recursive: true });
  atomicWriteJsonSync(path.join(dupDir, 'plugin.json'), { name: 'apt', version: '3.0.0' });
  const dualBlocked = await applyPluginUpdate({
    pluginDir: installedDir,
    stateDir: env.stateDir,
    geminiDir: env.geminiDir,
    channel: 'dev',
    fetchFn: rcReleaseFetch,
  });
  assert.equal(dualBlocked.ok, false);
  assert.equal(dualBlocked.statusCode, 409);
  assert.equal(dualBlocked.errorCode, 'dual_install');
  removeTreeEntries(dupDir, { preserveRoot: false });

  // Gate 3: active DB running thread blocks applyPluginUpdate & triggerControlledSidecarRestart
  const db = openStoreDb(env.stateDir);
  upsertThreadInDb(db, {
    threadId: 'thr-busy-1',
    workspaceKey: 'ws-test',
    coordinatorId: 'coord-test',
    title: 'Active task',
    bucket: 'working',
    runState: 'RUN_STATE_RUNNING',
    hasPendingBgTask: true,
    archived: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const busyDbRes = await applyPluginUpdate({
    pluginDir: installedDir,
    stateDir: env.stateDir,
    geminiDir: env.geminiDir,
    channel: 'dev',
    db,
    fetchFn: rcReleaseFetch,
  });
  assert.equal(busyDbRes.ok, false);
  assert.equal(busyDbRes.statusCode, 409);
  assert.equal(busyDbRes.errorCode, 'threads_busy_running');

  // expectedVersion mismatch -> 409 version_changed
  const verMismatch = await applyPluginUpdate({
    pluginDir: installedDir,
    stateDir: env.stateDir,
    geminiDir: env.geminiDir,
    channel: 'dev',
    expectedVersion: '3.1.9',
    runningThreads: [],
    fetchFn: rcReleaseFetch,
  });
  assert.equal(verMismatch.ok, false);
  assert.equal(verMismatch.statusCode, 409);
  assert.equal(verMismatch.errorCode, 'version_changed');

  // Dead worker > 5s converges update-state.json to failed using last line of update-worker.log
  const deadJobId = 'dead-worker-job';
  const deadLogPath = path.join(env.stateDir, 'update-jobs', deadJobId, 'update-worker.log');
  fs.mkdirSync(path.dirname(deadLogPath), { recursive: true });
  fs.writeFileSync(deadLogPath, '[t1] booting\n[t2] fatal disk write aborted by OS\n', 'utf8');
  atomicWriteJsonSync(path.join(env.stateDir, 'update-state.json'), {
    jobId: deadJobId,
    kind: 'bundle-update',
    status: 'downloading',
    workerPid: 999999,
    startedAt: new Date(10_000).toISOString(),
    updatedAt: new Date(10_000).toISOString(),
  });
  const deadStatus = getPluginUpdateJobStatus({
    pluginDir: installedDir,
    stateDir: env.stateDir,
    isProcessAlive: () => false,
    nowFn: () => 20_000,
  });
  assert.equal(deadStatus.job.status, 'failed');
  assert.match(deadStatus.job.error, /fatal disk write aborted by OS/);

  // triggerControlledSidecarRestart rejects external dev dir with 409 unmanaged_install_path
  const extRestart = await triggerControlledSidecarRestart({
    pluginDir: REPO_ROOT,
    stateDir: env.stateDir,
    geminiDir: env.geminiDir,
  });
  assert.equal(extRestart.ok, false);
  assert.equal(extRestart.statusCode, 409);
  assert.equal(extRestart.errorCode, 'unmanaged_install_path');

  // triggerControlledSidecarRestart allows managed Git install (init git in installedDir)
  execFileSync('git', ['init', '-q'], { cwd: installedDir });
  let mockRestartTimer = null;
  t.after(() => clearTimeout(mockRestartTimer));
  const managedRestartBlocked = await triggerControlledSidecarRestart({
    pluginDir: installedDir,
    stateDir: env.stateDir,
    geminiDir: env.geminiDir,
    runningThreads: [],
    workerDeps: {
      preferExplorerEscape: false,
      preferDirectNodeWorker: true,
      workerHandshakeTimeoutMs: 1000,
      isProcessAlive: () => true,
      spawnImpl: (_cmd, args) => {
        const pIdx = args.indexOf('--plan');
        const pPath = pIdx >= 0 ? args[pIdx + 1] : '';
        const jDir = path.dirname(pPath);
        const planData = readRegularJsonSync(pPath).data;
        mockRestartTimer = setTimeout(() => {
          atomicWriteJsonSync(path.join(jDir, 'worker-ready.json'), {
            nonce: planData.lockNonce,
            pid: process.pid,
          });
        }, 15);
        mockRestartTimer.unref?.();
        return { pid: process.pid, unref() {} };
      },
    },
  });
  assert.equal(managedRestartBlocked.ok, true);
  assert.equal(managedRestartBlocked.action, 'sidecar_restart');
  removeTreeEntries(path.join(env.stateDir, 'update.lock'), { preserveRoot: false });

  // runStartupAutoHotReloadIfNeeded skips under ANTIGRAVITY_LS_ADDRESS=127.0.0.1:1, runs when allowed
  atomicWriteJsonSync(path.join(env.runtimeDir, 'pending-reload.json'), {
    kind: 'pending_reload',
    pluginRoot: installedDir,
    pluginRootNorm: normalizePluginRootPath(installedDir),
    toVersion: '3.2.0',
    autoHotReloadMcp: true,
    triggerSource: 'detached_worker',
  });
  const skippedHr = await runStartupAutoHotReloadIfNeeded({
    pluginRoot: installedDir,
    stateDir: env.stateDir,
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1' },
  });
  assert.equal(skippedHr.triggered, false);
  let hrCalled = 0;
  const triggeredHr = await runStartupAutoHotReloadIfNeeded({
    pluginRoot: installedDir,
    stateDir: env.stateDir,
    allowInTestIsolation: true,
    hotReloadFn: async () => {
      hrCalled += 1;
      return { ok: true, mcpHotReloaded: true };
    },
  });
  assert.equal(triggeredHr.triggered, true);
  assert.equal(hrCalled, 1);

  // REMOTE_BLOCKED_ROUTES includes all new M2 update routes
  for (const r of [
    '/api/update_job_status',
    '/api/update_job_status_get',
    '/api/update_restart',
    '/api/update_restart_get',
  ]) {
    assert.equal(REMOTE_BLOCKED_ROUTES.has(r), true, `REMOTE_BLOCKED_ROUTES must block ${r}`);
  }
});

test('Sidecar registerThreadsRoutes exposes GET /api/update_job_status and POST-only /api/update_restart with 409 unmanaged gate', async (t) => {
  const env = makeTempEnv(t, 'apt-m2-routes-');
  process.env.APT_SIDECAR_NO_AUTOSTART = '1';
  const { registerThreadsRoutes, DefaultSidecarResponse } = await import('../sidecars/threads/main.mjs');

  const routes = [];
  const mockApp = {
    page() {},
    api(p, handler, method) {
      routes.push({ path: p, handler, method: String(method || '').toUpperCase() });
    },
  };
  const factory = registerThreadsRoutes(mockApp, { pluginRoot: REPO_ROOT });
  const jobRoute = routes.find((r) => r.path === '/api/update_job_status' && r.method === 'GET');
  const restartPostRoute = routes.find((r) => r.path === '/api/update_restart' && r.method === 'POST');
  const restartGetRoute = routes.find((r) => r.path === '/api/update_restart' && r.method === 'GET');

  assert.ok(jobRoute, 'Missing GET /api/update_job_status');
  assert.ok(restartPostRoute, 'Missing POST /api/update_restart');
  assert.equal(restartGetRoute, undefined, 'POST-only /api/update_restart must not expose GET');

  const statusPayload = await jobRoute.handler({});
  assert.equal(statusPayload.ok, true);
  assert.equal(statusPayload.recoveryPending, false);
  assert.equal(statusPayload.currentBootToken, factory.bootToken);
  assert.equal(statusPayload.serverInfo.apiRevision, 50);

  const restartResp = await restartPostRoute.handler({});
  assert.ok(restartResp instanceof DefaultSidecarResponse);
  assert.equal(restartResp.status, 409);
  const restartJson = JSON.parse(restartResp.body);
  assert.equal(restartJson.ok, false);
  assert.equal(restartJson.action, 'sidecar_restart');
  assert.equal(restartJson.errorCode, 'unmanaged_install_path');
});

test('R1 hardening: !granted orphan never overwrites update-state, SQLite checkHealth fail triggers rollback, GET /api/update_job_status is pure read with dead-worker TOCTOU double-read, and --recover CLI works', async (t) => {
  const env = makeTempEnv(t, 'apt-m2-r1-');
  const installedDir = path.join(env.pluginsDir, 'apt');
  const v1 = buildVersionedPluginAndBundle(env.root, '3.1.0');
  fs.rmSync(installedDir, { recursive: true, force: true });
  fs.cpSync(v1.stagingSource, installedDir, { recursive: true });
  const v2 = buildVersionedPluginAndBundle(env.root, '3.2.0');

  // 1. Losing/orphan worker waiting for grant timeout MUST NOT overwrite winner's global update-state.json
  const lockPath = path.join(env.stateDir, 'update.lock');
  const winLock = await acquireOperationLock(lockPath, {
    jobId: 'winner-job',
    lockNonce: 'winner-nonce',
    pid: process.pid,
  });
  const winnerState = {
    jobId: 'winner-job',
    kind: 'bundle-update',
    status: 'downloading',
    stage: 'downloading',
    workerPid: process.pid,
    startedAt: new Date().toISOString(),
  };
  atomicWriteJsonSync(path.join(env.stateDir, 'update-state.json'), winnerState);

  const loserJobDir = path.join(env.stateDir, 'update-jobs', 'loser-job');
  atomicWriteJsonSync(path.join(loserJobDir, 'plan.json'), {
    jobId: 'loser-job',
    kind: 'restart-sidecar',
    lockNonce: 'winner-nonce',
    stateDir: env.stateDir,
    runtimeDir: env.runtimeDir,
    installedDir,
    configPath: env.configPath,
    configKey: 'apt',
  });
  await assert.rejects(
    () =>
      runUpdateWorkerPlan(path.join(loserJobDir, 'plan.json'), {
        workerPid: 998877,
        grantTimeoutMs: 500,
      }),
    (err) => err?.code === 'WORKER_GRANT_TIMEOUT',
  );
  const globalAfterTimeout = readRegularJsonSync(path.join(env.stateDir, 'update-state.json')).data;
  assert.equal(globalAfterTimeout.jobId, 'winner-job');
  assert.equal(globalAfterTimeout.status, 'downloading');
  assert.match(fs.readFileSync(path.join(loserJobDir, 'update-worker.log'), 'utf8'), /WORKER_GRANT_TIMEOUT|Timed out waiting/);
  winLock.release();

  // 2. Real serveSidecarControl with failing checkHealth (e.g. broken SQLite schema) returns dbReady=false, healthy=false -> bundle-update automatically rolls back
  let badCtl = await serveSidecarControl({
    runtimeDir: env.runtimeDir,
    version: '3.2.0',
    apiRevision: 47,
    bootToken: 'broken-db-boot',
    pluginRoot: installedDir,
    checkHealth: () => {
      throw new Error('SQLITE_CORRUPT: malformed db');
    },
  });
  t.after(async () => {
    if (badCtl) await badCtl.close();
  });
  const badHealthRes = await fetch(`http://127.0.0.1:${badCtl.port}/health`, {
    headers: { Authorization: `Bearer ${badCtl.token}` },
  });
  assert.equal(badHealthRes.status, 200);
  const badHealthJson = await badHealthRes.json();
  assert.equal(badHealthJson.dbReady, false);
  assert.equal(badHealthJson.healthy, false);

  const rbJobId = 'sqlite-rb-job';
  const rbJobDir = path.join(env.stateDir, 'update-jobs', rbJobId);
  const rbLock = await acquireOperationLock(lockPath, {
    jobId: rbJobId,
    lockNonce: 'rb-sqlite-nonce',
    pid: process.pid,
  });
  await rbLock.update({ pid: process.pid, lockNonce: 'rb-sqlite-nonce' });
  const v2Url = 'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz';
  const v2ShaUrl = 'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz.sha256';
  atomicWriteJsonSync(path.join(rbJobDir, 'plan.json'), {
    jobId: rbJobId,
    kind: 'bundle-update',
    lockNonce: 'rb-sqlite-nonce',
    stateDir: env.stateDir,
    runtimeDir: env.runtimeDir,
    geminiDir: env.geminiDir,
    pluginsDir: env.pluginsDir,
    configPath: env.configPath,
    configKey: 'apt',
    installedDir,
    fromVersion: '3.1.0',
    expectedVersion: '3.2.0',
    repoSlug: 'agy-plugins/APT',
    bundleAsset: {
      name: v2.bundle.bundleFileName,
      url: v2Url,
      checksumUrl: v2ShaUrl,
      sha256: v2.bundle.bundleSha256,
    },
    bootTokenBefore: 'boot-v1',
    healthTimeoutMs: 250,
  });
  atomicWriteJsonSync(path.join(rbJobDir, 'worker-grant.json'), {
    nonce: 'rb-sqlite-nonce',
    pid: process.pid,
    lockPath,
  });
  const badHealthRb = await runUpdateWorkerPlan(path.join(rbJobDir, 'plan.json'), {
    isProcessAlive: (pid) => pid === process.pid,
    stopSidecarRuntimesFn: async () => {
      await badCtl.close();
      return { attempted: 1, allExited: true, results: [] };
    },
    fetchImpl: async (url) => {
      if (url === v2ShaUrl) return new Response(v2.bundle.checksumText, { status: 200 });
      if (url === v2Url) return new Response(v2.bundle.gzBuffer, { status: 200 });
      return new Response('missing', { status: 404 });
    },
    waitForSidecarHealthFn: async (rDir, opts) => {
      const brokenCtl = await serveSidecarControl({
        runtimeDir: rDir,
        version: '3.2.0',
        apiRevision: 47,
        bootToken: 'new-broken-db-boot',
        pluginRoot: installedDir,
        checkHealth: () => ({ dbReady: false, healthy: false }),
      });
      try {
        return await waitForSidecarHealth(rDir, {
          ...opts,
          timeoutMs: 180,
          pollIntervalMs: 40,
          isProcessAlive: (pid) => pid === process.pid,
        });
      } finally {
        await brokenCtl.close();
      }
    },
  });
  assert.equal(badHealthRb.ok, false);
  assert.equal(badHealthRb.rolledBack, true);
  assert.equal(readRegularJsonSync(path.join(installedDir, 'plugin.json')).data.version, '3.1.0');

  // 3. getPluginUpdateJobStatus dead-worker double-read prevents clobbering concurrent completed state, and GET /api/update_job_status stays pure read
  atomicWriteJsonSync(path.join(env.stateDir, 'update-state.json'), {
    jobId: 'race-job',
    kind: 'bundle-update',
    status: 'restarting',
    workerPid: 777666,
    startedAt: new Date(10_000).toISOString(),
    updatedAt: new Date(10_000).toISOString(),
  });
  const toctouStatus = getPluginUpdateJobStatus({
    pluginDir: installedDir,
    stateDir: env.stateDir,
    isProcessAlive: () => {
      // Worker finishes and writes completed right before convergence decision!
      atomicWriteJsonSync(path.join(env.stateDir, 'update-state.json'), {
        jobId: 'race-job',
        kind: 'bundle-update',
        status: 'completed',
        stage: 'completed',
        workerPid: 777666,
        bootTokenAfter: 'boot-race-ok',
        finishedAt: new Date(19_500).toISOString(),
      });
      return false;
    },
    nowFn: () => 20_000,
  });
  assert.equal(toctouStatus.job.status, 'completed');
  assert.equal(readRegularJsonSync(path.join(env.stateDir, 'update-state.json')).data.status, 'completed');

  // GET /api/update_job_status never dispatches recovery or writes recovery-throttle.json
  const sidecarRealStateDir = path.join(env.appDataDir, 'apt');
  const recoveryPayload = {
    kind: 'restart',
    phase: 'restarting',
    markerKey: 'pure-get-marker',
    configPath: env.configPath,
    configKey: 'apt',
    previousConfigEntry: { enabled: true, customSetting: 'preserve-me' },
    hadConfigEntry: true,
  };
  atomicWriteJsonSync(env.configPath, { plugins: { apt: { enabled: false }, unrelated: { enabled: true } } });
  atomicWriteJsonSync(path.join(sidecarRealStateDir, 'install-recovery.json'), recoveryPayload);
  atomicWriteJsonSync(path.join(env.stateDir, 'install-recovery.json'), recoveryPayload);
  const throttleFile = path.join(sidecarRealStateDir, 'recovery-throttle.json');
  assert.equal(fs.existsSync(throttleFile), false);
  process.env.APT_SIDECAR_NO_AUTOSTART = '1';
  const { registerThreadsRoutes } = await import('../sidecars/threads/main.mjs');
  const pureGetRoutes = [];
  registerThreadsRoutes(
    {
      page() {},
      api(p, h, m) {
        pureGetRoutes.push({ path: p, handler: h, method: String(m || '').toUpperCase() });
      },
    },
    { pluginRoot: installedDir },
  );
  const pureJobRoute = pureGetRoutes.find((r) => r.path === '/api/update_job_status' && r.method === 'GET');
  process.env.APT_SIDECAR_NO_AUTOSTART = '0';
  const getOut = await pureJobRoute.handler({});
  process.env.APT_SIDECAR_NO_AUTOSTART = '1';
  assert.equal(getOut.recoveryPending, true);
  assert.equal(fs.existsSync(throttleFile), false, 'GET /api/update_job_status must not trigger recovery writes');

  // 4. scripts/update-worker.mjs dynamic import gate + --recover --state-dir CLI works end-to-end
  const workerEntrySrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'update-worker.mjs'), 'utf8');
  assert.equal(/^\s*import\s+.*update-worker\.mjs/m.test(workerEntrySrc), false, 'scripts/update-worker.mjs must dynamically import ../lib/update-worker.mjs after Node version check');
  assert.match(workerEntrySrc, /await\s+import\(['"]\.\.\/lib\/update-worker\.mjs['"]\)/);

  const cliOut = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'update-worker.mjs'), '--recover', '--state-dir', env.stateDir],
    {
      cwd: os.tmpdir(),
      env: { ...process.env, APT_FORBID_DEFAULT_HOST_STATE_DIR: '1' },
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  assert.equal(typeof cliOut, 'string');
  assert.equal(fs.existsSync(path.join(env.stateDir, 'install-recovery.json')), false);
  assert.equal(readRegularJsonSync(env.configPath).data.plugins.apt.enabled, true);
  assert.equal(readRegularJsonSync(env.configPath).data.plugins.apt.customSetting, 'preserve-me');
  assert.equal(fs.existsSync(lockPath), false);
});

test('R2 hardening: runStandaloneRecoveryCli rejects lock_held & empty stateDir, double-reads post-lock TOCTOU, and enforces host isolation guard', async (t) => {
  const env = makeTempEnv(t, 'apt-m2-r2-');
  const lockPath = path.join(env.stateDir, 'update.lock');
  const recoveryPath = path.join(env.stateDir, 'install-recovery.json');
  const statePath = path.join(env.stateDir, 'update-state.json');

  // 1. Empty / whitespace stateDir throws ERR_INVALID_STATE_DIR instead of resolving cwd
  await assert.rejects(
    () => runStandaloneRecoveryCli(''),
    (err) => err?.code === 'ERR_INVALID_STATE_DIR',
  );
  await assert.rejects(
    () => runStandaloneRecoveryCli('   '),
    (err) => err?.code === 'ERR_INVALID_STATE_DIR',
  );

  // 2. Active update.lock held -> ERR_UPDATE_LOCK_HELD, zero mutation to recovery, config.json, or update-state.json
  const heldLock = await acquireOperationLock(lockPath, {
    jobId: 'active-winner',
    lockNonce: 'winner-lock-nonce',
    pid: process.pid,
  });
  atomicWriteJsonSync(env.configPath, { plugins: { apt: { enabled: false }, unrelated: { enabled: true } } });
  atomicWriteJsonSync(recoveryPath, {
    kind: 'restart',
    phase: 'restarting',
    markerKey: 'r2-lock-held',
    configPath: env.configPath,
    configKey: 'apt',
    previousConfigEntry: { enabled: true },
    hadConfigEntry: true,
  });
  atomicWriteJsonSync(statePath, {
    jobId: 'active-winner',
    kind: 'bundle-update',
    status: 'installing',
    workerPid: process.pid,
  });

  await assert.rejects(
    () => runStandaloneRecoveryCli(env.stateDir, { lockWaitMs: 60 }),
    (err) => err?.code === 'ERR_UPDATE_LOCK_HELD',
  );
  assert.equal(fs.existsSync(recoveryPath), true, 'Held lock must preserve install-recovery.json');
  assert.equal(readRegularJsonSync(env.configPath).data.plugins.apt.enabled, false);
  assert.equal(readRegularJsonSync(statePath).data.jobId, 'active-winner');
  assert.equal(readRegularJsonSync(statePath).data.status, 'installing');

  // Also test real --recover --state-dir CLI refuses exit non-zero while lock is held
  let cliHeldErr = null;
  try {
    execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'update-worker.mjs'), '--recover', '--state-dir', env.stateDir],
      {
        cwd: os.tmpdir(),
        env: { ...process.env, APT_FORBID_DEFAULT_HOST_STATE_DIR: '1' },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
  } catch (err) {
    cliHeldErr = err;
  }
  assert.ok(cliHeldErr && cliHeldErr.status !== 0, '--recover CLI must fail when update.lock is held');
  assert.match(String(cliHeldErr.stderr || ''), /ERR_UPDATE_LOCK_HELD|lock is held/);
  assert.equal(fs.existsSync(recoveryPath), true);
  assert.equal(readRegularJsonSync(env.configPath).data.plugins.apt.enabled, false);
  assert.equal(readRegularJsonSync(statePath).data.jobId, 'active-winner');
  assert.equal(readRegularJsonSync(statePath).data.status, 'installing');

  // 3. Post-lock TOCTOU double-read: worker finishes and clears recoveryPath right before releasing lock
  let releaseTimer = setTimeout(() => {
    try {
      fs.unlinkSync(recoveryPath);
    } catch {
      // ignore
    }
    heldLock.release();
  }, 80);
  releaseTimer.unref?.();
  t.after(() => clearTimeout(releaseTimer));

  const toctouRes = await runStandaloneRecoveryCli(env.stateDir, { lockWaitMs: 1000 });
  assert.equal(toctouRes.ok, true);
  assert.equal(toctouRes.skipped, true);
  assert.equal(toctouRes.reason, 'no_recovery');
  assert.equal(readRegularJsonSync(statePath).data.jobId, 'active-winner', 'Skipped TOCTOU recovery must not overwrite update-state.json');

  // 4. Isolation guard: APT_FORBID_DEFAULT_HOST_STATE_DIR=1 without --state-dir or ANTIGRAVITY_* (even with APT_STATE_DIR) refuses host fallback
  let isolationErr = null;
  const isoChildEnv = { ...process.env, APT_FORBID_DEFAULT_HOST_STATE_DIR: '1', APT_STATE_DIR: env.stateDir };
  delete isoChildEnv.ANTIGRAVITY_GEMINI_DIR;
  delete isoChildEnv.ANTIGRAVITY_APP_DATA_DIR;
  try {
    execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'update-worker.mjs'), '--recover'],
      {
        cwd: os.tmpdir(),
        env: isoChildEnv,
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
  } catch (err) {
    isolationErr = err;
  }
  assert.ok(isolationErr && isolationErr.status !== 0, '--recover without isolation env/arg must fail under APT_FORBID_DEFAULT_HOST_STATE_DIR=1');
  assert.match(String(isolationErr.stderr || ''), /FORBIDDEN_HOST_STATE_DIR_IN_TEST/);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { removeTreeEntries } from '../lib/atomic-fs.mjs';
import {
  listSidecarDescriptors,
  normalizePluginRootPath,
  serveSidecarControl,
  stopSidecarRuntimes,
  waitForSidecarHealth,
} from '../lib/runtime-control.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      removeTreeEntries(dir, { preserveRoot: false });
    } catch {
      // ignore cleanup failures
    }
  });
  return dir;
}

test('serveSidecarControl binds 127.0.0.1:0, enforces 48-hex timingSafeEqual auth, prunes dead PIDs, and supports ordered /stop with soft-timeout', async (t) => {
  const root = makeTempDir(t, 'apt-rctrl-');
  const runtimeDir = path.join(root, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });

  // Plant a stale dead-PID descriptor and verify startup cleans it automatically
  const staleDescPath = path.join(runtimeDir, 'sidecar-999999-stale.json');
  fs.writeFileSync(
    staleDescPath,
    JSON.stringify({ id: 'apt', pid: 999999, port: 49999, token: 'a'.repeat(48) }),
    'utf8',
  );

  const stopOrder = [];
  let afterStopped = false;
  const ctl = await serveSidecarControl({
    runtimeDir,
    version: '3.2.0',
    apiRevision: 47,
    bootToken: 'boot-token-1',
    startedFingerprint: 'fp-1',
    pluginRoot: path.join(root, 'plugins', 'apt'),
    isProcessAlive: (pid) => pid === process.pid,
    onStop: async () => {
      stopOrder.push('gateway');
      stopOrder.push('loops');
      stopOrder.push('db_truncate');
    },
    onAfterStop: () => {
      afterStopped = true;
    },
  });
  t.after(async () => {
    await ctl.close();
  });

  assert.equal(ctl.host, '127.0.0.1');
  assert.ok(Number.isInteger(ctl.port) && ctl.port > 0);
  assert.match(ctl.token, /^[a-f0-9]{48}$/);
  assert.equal(fs.existsSync(staleDescPath), false, 'dead PID descriptor must be pruned on startup');
  assert.equal(fs.existsSync(ctl.descriptorPath), true);

  // Missing or bad token -> 403 on both /health and /stop
  const unauthHealth = await fetch(`http://127.0.0.1:${ctl.port}/health`);
  assert.equal(unauthHealth.status, 403);
  const badAuthStop = await fetch(`http://127.0.0.1:${ctl.port}/stop`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${'f'.repeat(48)}` },
  });
  assert.equal(badAuthStop.status, 403);

  // GET /stop must return 405
  const getStop = await fetch(`http://127.0.0.1:${ctl.port}/stop`, {
    headers: { Authorization: `Bearer ${ctl.token}` },
  });
  assert.equal(getStop.status, 405);

  // Authorized GET /health
  const okHealth = await fetch(`http://127.0.0.1:${ctl.port}/health`, {
    headers: { Authorization: `Bearer ${ctl.token}` },
  });
  assert.equal(okHealth.status, 200);
  const healthJson = await okHealth.json();
  assert.deepEqual(
    {
      ok: healthJson.ok,
      id: healthJson.id,
      version: healthJson.version,
      apiRevision: healthJson.apiRevision,
      bootToken: healthJson.bootToken,
      startedFingerprint: healthJson.startedFingerprint,
      dbReady: healthJson.dbReady,
      healthy: healthJson.healthy,
    },
    {
      ok: true,
      id: 'apt',
      version: '3.2.0',
      apiRevision: 47,
      bootToken: 'boot-token-1',
      startedFingerprint: 'fp-1',
      dbReady: true,
      healthy: true,
    },
  );

  // Authorized POST /stop runs onStop -> 200 {} -> deletes descriptor -> closes server -> onAfterStop
  const stopRes = await fetch(`http://127.0.0.1:${ctl.port}/stop`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ctl.token}` },
  });
  assert.equal(stopRes.status, 200);
  assert.deepEqual(await stopRes.json(), {});
  assert.deepEqual(stopOrder, ['gateway', 'loops', 'db_truncate']);
  // Give onAfterStop callback a tick after server closes
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(afterStopped, true);
  assert.equal(fs.existsSync(ctl.descriptorPath), false);

  // Hung onStop respects soft timeout protection cleanly
  let timeoutFlag = false;
  const hungCtl = await serveSidecarControl({
    runtimeDir,
    version: '3.2.0',
    apiRevision: 47,
    bootToken: 'boot-hung',
    pluginRoot: path.join(root, 'plugins', 'apt'),
    stopSoftTimeoutMs: 80,
    onStop: () => new Promise(() => {}),
    onAfterStop: (info) => {
      timeoutFlag = Boolean(info?.timedOut);
    },
  });
  t.after(async () => {
    await hungCtl.close();
  });
  const hungStop = await fetch(`http://127.0.0.1:${hungCtl.port}/stop`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hungCtl.token}` },
  });
  assert.equal(hungStop.status, 200);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(timeoutFlag, true);
});

test('stopSidecarRuntimes & waitForSidecarHealth filter pluginRootNorm, exclude old bootTokens, and poll until fresh healthy boot', async (t) => {
  const root = makeTempDir(t, 'apt-rctrl-poll-');
  const runtimeDir = path.join(root, 'runtime');
  const pluginRoot = path.join(root, 'plugins', 'apt');
  const otherRoot = path.join(root, 'plugins', 'other');

  let oldAlive = true;
  const oldCtl = await serveSidecarControl({
    runtimeDir,
    version: '3.1.0',
    apiRevision: 47,
    bootToken: 'old-boot-token',
    pluginRoot,
    isProcessAlive: (pid) => (pid === process.pid ? oldAlive : false),
    onAfterStop: () => {
      oldAlive = false;
    },
  });
  t.after(async () => {
    await oldCtl.close();
  });

  const otherCtl = await serveSidecarControl({
    runtimeDir,
    version: '1.0.0',
    apiRevision: 1,
    bootToken: 'other-boot',
    pluginRoot: otherRoot,
  });
  t.after(async () => {
    await otherCtl.close();
  });

  const stopOut = await stopSidecarRuntimes(runtimeDir, {
    pluginRootNorm: normalizePluginRootPath(pluginRoot),
    waitExitMs: 1200,
    isProcessAlive: (pid) => (pid === process.pid ? oldAlive : false),
  });
  assert.equal(stopOut.attempted, 1);
  assert.equal(stopOut.allExited, true);
  // Other plugin's descriptor must stay untouched
  const remaining = listSidecarDescriptors(runtimeDir, { pruneDead: false });
  assert.equal(remaining.some((d) => d.bootToken === 'other-boot'), true);

  // Clean delayed timer in t.after
  let newCtl = null;
  let delayedTimer = null;
  t.after(async () => {
    clearTimeout(delayedTimer);
    if (newCtl) await newCtl.close();
  });
  delayedTimer = setTimeout(async () => {
    newCtl = await serveSidecarControl({
      runtimeDir,
      version: '3.2.0',
      apiRevision: 47,
      bootToken: 'new-boot-token',
      startedFingerprint: 'fp-new',
      pluginRoot,
    });
  }, 150);
  delayedTimer.unref?.();

  const waitOk = await waitForSidecarHealth(runtimeDir, {
    expectedVersion: '3.2.0',
    pluginRootNorm: normalizePluginRootPath(pluginRoot),
    excludeBootTokens: ['old-boot-token'],
    timeoutMs: 3000,
    pollIntervalMs: 50,
  });
  assert.equal(waitOk.ok, true);
  assert.equal(waitOk.health.bootToken, 'new-boot-token');
  assert.equal(waitOk.health.version, '3.2.0');

  // Timeout when expected version never appears
  const waitTimeout = await waitForSidecarHealth(runtimeDir, {
    expectedVersion: '9.9.9',
    pluginRootNorm: normalizePluginRootPath(pluginRoot),
    timeoutMs: 180,
    pollIntervalMs: 40,
  });
  assert.equal(waitTimeout.ok, false);
  assert.equal(waitTimeout.reason, 'health_timeout');
});

test('serveSidecarControl pins runtimeDir via assertPinnedPath and refuses symlink/Junction token writes', async (t) => {
  const root = makeTempDir(t, 'apt-rctrl-sym-');
  const realTarget = path.join(root, 'real-runtime');
  fs.mkdirSync(realTarget, { recursive: true });
  const linkRuntime = path.join(root, 'link-runtime');
  fs.symlinkSync(realTarget, linkRuntime, process.platform === 'win32' ? 'junction' : 'dir');

  await assert.rejects(
    () =>
      serveSidecarControl({
        runtimeDir: linkRuntime,
        version: '3.2.0',
        apiRevision: 47,
        bootToken: 'sym-boot',
        pluginRoot: path.join(root, 'plugins', 'apt'),
      }),
    (err) => err?.code === 'ERR_SYMLINK_REJECTED' || err?.code === 'ERR_PINNED_ALIAS_MISMATCH',
  );
  assert.deepEqual(fs.readdirSync(realTarget), [], 'Symlink/Junction target must receive zero Token descriptors');
});

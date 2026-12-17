import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  acquireScopedOperationLockInDb,
  claimInFlightLockInDb,
  closeStoreDb,
  DB_FILENAME,
  openRawDatabase,
  openStoreDb,
  pruneExpiredInFlightLocksInDb,
  releaseScopedOperationLockInDb,
  transitionScopedOperationLockToCooldownInDb,
  writeRegistrySnapshotToDb,
} from '../lib/db.mjs';
import { resetLsEndpointCache } from '../lib/ls-client.mjs';
import { normalizeKey, resetStorePerfCaches } from '../lib/store.mjs';

const WORKTREE_ROOT = join(import.meta.dirname, '..');
const STORE_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'store.mjs')).href;

function makeIsolatedEnv(t, prefix = 'pt-inflight-xproc-') {
  const root = makeTestTempDir(prefix);
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  resetLsEndpointCache();
  resetStorePerfCaches();

  t.after(() => {
    resetStorePerfCaches();
    closeStoreDb();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetLsEndpointCache();
    removeTestTempDir(root);
  });

  return { t, root, geminiDir, appDataDir, stateDir, dbPath: join(stateDir, DB_FILENAME) };
}

function seedSqliteDb(stateDir, reg) {
  const db = openStoreDb(stateDir);
  try {
    writeRegistrySnapshotToDb(db, reg, { countPerf: false });
  } finally {
    closeStoreDb(stateDir);
  }
}

function queryLocksByKind(dbPath, lockKind) {
  const raw = openRawDatabase(dbPath, { readonly: true });
  try {
    return raw
      .prepare('SELECT * FROM in_flight_locks WHERE lock_kind = ? ORDER BY lock_key ASC')
      .all(lockKind);
  } finally {
    raw.close();
  }
}

function expireLockRowInDb(dbPath, lockKind, lockKey, newExpiresAt = Date.now() - 50) {
  const raw = openRawDatabase(dbPath);
  try {
    raw
      .prepare('UPDATE in_flight_locks SET expires_at = ? WHERE lock_kind = ? AND lock_key = ?')
      .run(newExpiresAt, lockKind, lockKey);
  } finally {
    raw.close();
  }
}

function initGitRepo(dir, initialBranch = 'dev') {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', initialBranch], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function commitFile(dir, relPath, content, message, offsetSec = 10) {
  writeFileSync(join(dir, relPath), content, 'utf8');
  execFileSync('git', ['add', relPath], { cwd: dir, stdio: 'ignore' });
  const iso = new Date(1700000000000 + offsetSec * 1000).toISOString();
  execFileSync('git', ['commit', '-m', message], {
    cwd: dir,
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
  });
}

function createFakeAgentApi(dir, { name = 'agentapi', modeFile = '' } = {}) {
  const countFile = join(dir, `${name}-calls.log`);
  const runnerScript = join(dir, `${name}-runner.mjs`);
  writeFileSync(
    runnerScript,
    [
      'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
      `const countPath = ${JSON.stringify(countFile)};`,
      `const modePath = ${JSON.stringify(modeFile)};`,
      'const readMode = () => {',
      '  if (!modePath || !existsSync(modePath)) return { exitCode: 0 };',
      '  try { return JSON.parse(readFileSync(modePath, "utf8")); } catch { return { exitCode: 0 }; }',
      '};',
      'const cfg = readMode();',
      'const finish = (exitCode) => {',
      '  const rec = { pid: process.pid, argv: process.argv.slice(2), projectId: process.env.ANTIGRAVITY_PROJECT_ID || "" };',
      '  appendFileSync(countPath, JSON.stringify(rec) + "\\n", "utf8");',
      '  if (exitCode !== 0) process.stderr.write("mock agentapi failure");',
      '  process.exit(exitCode);',
      '};',
      'if (cfg.holdEnteredFile && cfg.holdReleaseFile) {',
      '  const argvStr = process.argv.join(" ");',
      '  const matchOk = !cfg.holdMatch || argvStr.includes(cfg.holdMatch);',
      '  if (matchOk && !existsSync(cfg.holdReleaseFile)) {',
      '    writeFileSync(cfg.holdEnteredFile, String(process.pid), "utf8");',
      '    const deadline = Date.now() + 8000;',
      '    const timer = setInterval(() => {',
      '      if (existsSync(cfg.holdReleaseFile) || Date.now() >= deadline) {',
      '        clearInterval(timer);',
      '        finish(Number(readMode().exitCode) || 0);',
      '      }',
      '    }, 20);',
      '  } else {',
      '    finish(Number(cfg.exitCode) || 0);',
      '  }',
      '} else {',
      '  finish(Number(cfg.exitCode) || 0);',
      '}',
    ].join('\n'),
    'utf8',
  );

  let exePath;
  if (process.platform === 'win32') {
    exePath = join(dir, `${name}.cmd`);
    writeFileSync(exePath, `@echo off\r\n"${process.execPath}" "${runnerScript}" %*\r\n`, 'utf8');
  } else {
    exePath = join(dir, name);
    writeFileSync(
      exePath,
      `#!/usr/bin/env sh\nexec "${process.execPath}" "${runnerScript}" "$@"\n`,
      'utf8',
    );
    execFileSync('chmod', ['+x', exePath]);
  }
  return { exePath, countFile };
}

function readAgentCallCount(countFile) {
  if (!existsSync(countFile)) return 0;
  return readFileSync(countFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean).length;
}

function startMockLs(t, handler) {
  const requests = [];
  const openSockets = new Set();
  const server = http.createServer((req, res) => {
    openSockets.add(res);
    res.on('close', () => openSockets.delete(res));
    let rawBody = '';
    req.on('data', (c) => {
      rawBody += c;
    });
    req.on('end', () => {
      let body = {};
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        body = {};
      }
      requests.push({ url: req.url, body });
      handler(req, res, body, requests);
    });
  });

  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const address = `127.0.0.1:${server.address().port}`;
      t.after(async () => {
        for (const r of openSockets) {
          try {
            r.destroy();
          } catch {
            // Ignore socket cleanup errors
          }
        }
        await new Promise((r) => server.close(r));
      });
      resolveListen({ address, requests });
    });
  });
}

function withTimeout(promise, ms = 15_000, label = 'async operation') {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms}ms waiting for ${label}`));
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function spawnStoreCall(env, { fnName, arg, extraEnv = {}, t = null, timeoutMs = 15_000 }) {
  const script = `
    const store = await import(${JSON.stringify(STORE_URL)});
    try {
      const result = await store[${JSON.stringify(fnName)}](${JSON.stringify(arg)});
      process.stdout.write(JSON.stringify({ threw: false, pid: process.pid, result }));
    } catch (err) {
      process.stdout.write(JSON.stringify({
        threw: true,
        pid: process.pid,
        error: { message: err?.message || String(err), code: err?.code || '' },
      }));
    }
    process.exit(0);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
        ...extraEnv,
      },
      { tempRoot: env.root },
    ),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let exited = false;
  child.stdout.on('data', (d) => {
    stdout += d;
  });
  child.stderr.on('data', (d) => {
    stderr += d;
  });
  const rawDone = new Promise((resolveDone) => {
    child.on('close', (code, signal) => {
      exited = true;
      let parsed = null;
      try {
        parsed = stdout.trim() ? JSON.parse(stdout.trim()) : null;
      } catch {
        parsed = null;
      }
      resolveDone({ code, signal, stdout, stderr, parsed, pid: child.pid });
    });
  });
  const testCtx = t || env?.t;
  if (testCtx && typeof testCtx.after === 'function') {
    testCtx.after(async () => {
      if (exited || child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited
      }
      await Promise.race([rawDone, new Promise((r) => setTimeout(r, 1500))]);
    });
  }
  const done = withTimeout(rawDone, timeoutMs, `child ${fnName}`).catch((err) => {
    if (!exited && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore cleanup kill error
      }
    }
    throw err;
  });
  return { child, done };
}

async function waitForCondition(fn, { timeoutMs = 8000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('1. SQLite dual-connection primitives: acquire/cooldown/restore, dead-PID reclaim, token isolation, and expired lock pruning', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-lock-prim-');
  seedSqliteDb(env.stateDir, { version: 1, coordinators: {}, threads: {}, decisions: {} });

  const connA = openRawDatabase(env.dbPath);
  const connB = openRawDatabase(env.dbPath);
  const aliveHolder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
  });
  t.after(() => {
    try {
      aliveHolder.kill('SIGKILL');
    } catch {
      // Already exited
    }
    try {
      connA.close();
    } catch {
      // Ignore close error
    }
    try {
      connB.close();
    } catch {
      // Ignore close error
    }
  });

  const t0 = 1_750_000_000_000;
  // Seed expired rows to verify automatic pruning when acquiring
  claimInFlightLockInDb(connA, {
    lockKind: 'worktree_merge_request',
    lockKey: 'stale-key-1',
    ownerPid: process.pid,
    claimToken: 'tok-stale-1',
    state: 'sending',
    nowMs: t0 - 120_000,
    ttlMs: 1000,
  });
  claimInFlightLockInDb(connA, {
    lockKind: 'worktree_merge_request',
    lockKey: 'stale-key-2',
    ownerPid: 0,
    claimToken: '',
    state: 'synced',
    meta: { phase: 'cooldown', sig: 'old' },
    nowMs: t0 - 10_000,
    ttlMs: 3500,
  });

  // Alive child PID holds lock via connA -> connB is blocked across separate connection
  const acqA = acquireScopedOperationLockInDb(connA, {
    lockKind: 'worktree_merge_request',
    lockKey: 'scope-a|thr-001',
    ownerPid: aliveHolder.pid,
    claimToken: 'tok-a',
    meta: { scopeKey: 'scope-a', threadId: 'thr-001' },
    nowMs: t0,
    ttlMs: 60_000,
    pidGraceMs: 0,
  });
  assert.equal(acqA.claimed, true);
  assert.equal(acqA.prevCooldown, null);

  // Expired stale rows were pruned during acquisition
  const rowsAfterAcq = queryLocksByKind(env.dbPath, 'worktree_merge_request');
  assert.equal(rowsAfterAcq.length, 1);
  assert.equal(rowsAfterAcq[0].lock_key, 'scope-a|thr-001');
  assert.equal(rowsAfterAcq[0].owner_pid, aliveHolder.pid);
  assert.equal(rowsAfterAcq[0].state, 'sending');
  assert.equal(JSON.parse(rowsAfterAcq[0].meta_json).phase, 'in_flight');

  const acqB = acquireScopedOperationLockInDb(connB, {
    lockKind: 'worktree_merge_request',
    lockKey: 'scope-a|thr-001',
    ownerPid: process.pid,
    claimToken: 'tok-b',
    nowMs: t0 + 100,
    ttlMs: 60_000,
    pidGraceMs: 0,
  });
  assert.equal(acqB.claimed, false);
  assert.equal(acqB.reason, 'in_progress');

  // Wrong token cannot transition or release connA's lock
  const badTrans = transitionScopedOperationLockToCooldownInDb(connB, {
    lockKind: 'worktree_merge_request',
    lockKey: 'scope-a|thr-001',
    claimToken: 'wrong-tok',
    sig: 'hijack',
    nowMs: t0 + 150,
    cooldownMs: 3500,
  });
  assert.equal(badTrans.transitioned, false);
  assert.equal(badTrans.reason, 'claim_token_mismatch');
  assert.equal(
    releaseScopedOperationLockInDb(connB, {
      lockKind: 'worktree_merge_request',
      lockKey: 'scope-a|thr-001',
      claimToken: 'wrong-tok',
      nowMs: t0 + 160,
    }),
    false,
  );

  // Transition to ownerless cooldown (owner_pid = 0, state = 'synced')
  const okTrans = transitionScopedOperationLockToCooldownInDb(connA, {
    lockKind: 'worktree_merge_request',
    lockKey: 'scope-a|thr-001',
    claimToken: 'tok-a',
    sig: 'dev|abc123|0|1|auto',
    meta: { scopeKey: 'scope-a', threadId: 'thr-001' },
    nowMs: t0 + 200,
    cooldownMs: 3500,
  });
  assert.equal(okTrans.transitioned, true);
  assert.equal(okTrans.expiresAt, t0 + 3700);

  const cooldownRow = queryLocksByKind(env.dbPath, 'worktree_merge_request')[0];
  assert.equal(cooldownRow.owner_pid, 0);
  assert.equal(cooldownRow.claim_token, '');
  assert.equal(cooldownRow.state, 'synced');
  assert.equal(JSON.parse(cooldownRow.meta_json).phase, 'cooldown');
  assert.equal(JSON.parse(cooldownRow.meta_json).sig, 'dev|abc123|0|1|auto');

  // connB acquires during cooldown -> inherits prevCooldown, then restores exact expires_at on release
  const acqDuringCd = acquireScopedOperationLockInDb(connB, {
    lockKind: 'worktree_merge_request',
    lockKey: 'scope-a|thr-001',
    ownerPid: process.pid,
    claimToken: 'tok-cd-check',
    nowMs: t0 + 500,
    ttlMs: 60_000,
    pidGraceMs: 0,
  });
  assert.equal(acqDuringCd.claimed, true);
  assert.equal(acqDuringCd.prevCooldown?.sig, 'dev|abc123|0|1|auto');
  assert.equal(acqDuringCd.prevCooldown?.expiresAt, t0 + 3700);

  assert.equal(
    releaseScopedOperationLockInDb(connB, {
      lockKind: 'worktree_merge_request',
      lockKey: 'scope-a|thr-001',
      claimToken: 'tok-cd-check',
      restoreCooldown: acqDuringCd.prevCooldown,
      nowMs: t0 + 550,
    }),
    true,
  );
  const restoredRow = queryLocksByKind(env.dbPath, 'worktree_merge_request')[0];
  assert.equal(restoredRow.owner_pid, 0);
  assert.equal(restoredRow.state, 'synced');
  assert.equal(restoredRow.expires_at, t0 + 3700);

  // Explicit prune removes expired cooldown without touching unexpired ones
  assert.equal(
    pruneExpiredInFlightLocksInDb(connA, { lockKind: 'worktree_merge_request', nowMs: t0 + 3600 }),
    0,
  );
  assert.equal(
    pruneExpiredInFlightLocksInDb(connA, { lockKind: 'worktree_merge_request', nowMs: t0 + 3700 }),
    1,
  );
  assert.equal(queryLocksByKind(env.dbPath, 'worktree_merge_request').length, 0);

  // Expired in-flight lock held even by an alive PID is automatically reclaimed
  acquireScopedOperationLockInDb(connA, {
    lockKind: 'batch_archive',
    lockKey: 'scope-ttl-expired',
    ownerPid: process.pid,
    claimToken: 'tok-ttl-old',
    nowMs: t0 + 4000,
    ttlMs: 100,
    pidGraceMs: 0,
  });
  const ttlReclaimed = acquireScopedOperationLockInDb(connB, {
    lockKind: 'batch_archive',
    lockKey: 'scope-ttl-expired',
    ownerPid: process.pid,
    claimToken: 'tok-ttl-new',
    nowMs: t0 + 4100,
    ttlMs: 60_000,
    pidGraceMs: 0,
  });
  assert.equal(ttlReclaimed.claimed, true);

  // Kill real holder child and verify immediate dead-PID reclaim
  const deadPid = aliveHolder.pid;
  aliveHolder.kill('SIGKILL');
  await withTimeout(
    new Promise((r) => aliveHolder.once('close', r)),
    15_000,
    'aliveHolder exit',
  );

  acquireScopedOperationLockInDb(connA, {
    lockKind: 'create_rebind',
    lockKey: 'scope-dead',
    ownerPid: deadPid,
    claimToken: 'tok-dead-owner',
    nowMs: t0 + 4000,
    ttlMs: 60_000,
    pidGraceMs: 0,
  });
  const reclaimed = acquireScopedOperationLockInDb(connB, {
    lockKind: 'create_rebind',
    lockKey: 'scope-dead',
    ownerPid: process.pid,
    claimToken: 'tok-live-reclaimer',
    nowMs: t0 + 4010,
    ttlMs: 60_000,
    pidGraceMs: 0,
  });
  assert.equal(reclaimed.claimed, true);
  assert.equal(reclaimed.reclaimed, true);
});

test('2. Real cross-process createAndRebindCoordinator (create_rebind): concurrent mutex, cross-scope parallelism, failure cleanup, and SIGKILL recovery', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-xproc-rebind-');
  const repoA = join(env.root, 'repo-alpha');
  const repoB = join(env.root, 'repo-beta');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  seedSqliteDb(env.stateDir, {
    version: 1,
    activeCoordinatorId: 'conv-coord-a-0',
    coordinators: {
      [keyA]: {
        conversationId: 'conv-coord-a-0',
        projectId: 'proj-a',
        environmentId: 'env-a',
        workspacePath: repoA,
        repoRoot: repoA,
        projectName: 'Alpha',
        title: '[Coordinator] Alpha',
        groupId: 'grp-a',
      },
      [keyB]: {
        conversationId: 'conv-coord-b-0',
        projectId: 'proj-b',
        environmentId: 'env-b',
        workspacePath: repoB,
        repoRoot: repoB,
        projectName: 'Beta',
        title: '[Coordinator] Beta',
        groupId: 'grp-b',
      },
    },
    threads: {},
    decisions: {},
  });

  let createCounter = 0;
  let alphaCreateCount = 0;
  let alphaMode = 'hold'; // 'hold' | 'ok' | 'fail_500'
  let heldAlphaRes = null;
  let onAlphaHeld = null;

  const ls = await startMockLs(t, (_req, res, body) => {
    const url = _req.url || '';
    if (url.endsWith('/GetConversation')) {
      const cid = String(body.conversationId || '');
      const isB = cid.includes('-b-') || cid.includes('beta');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          conversation: {
            id: cid,
            projectId: isB ? 'proj-b' : 'proj-a',
            environmentId: isB ? 'env-b' : 'env-a',
            title: isB ? '[Coordinator] Beta' : '[Coordinator] Alpha',
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }),
      );
      return;
    }
    if (url.endsWith('/CreateConversation')) {
      const isBeta = body.projectId === 'proj-b';
      if (!isBeta) {
        alphaCreateCount += 1;
        if (alphaMode === 'fail_500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'simulated CreateConversation 500' }));
          return;
        }
        if (alphaMode === 'hold') {
          heldAlphaRes = res;
          if (onAlphaHeld) {
            const cb = onAlphaHeld;
            onAlphaHeld = null;
            cb();
          }
          return;
        }
      }
      createCounter += 1;
      const newId = isBeta ? `conv-created-beta-${createCounter}` : `conv-created-alpha-${createCounter}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          conversation: {
            id: newId,
            projectId: body.projectId || 'proj-a',
            environmentId: isBeta ? 'env-b' : 'env-a',
            title: body.title || '',
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  });

  const lsEnv = {
    ANTIGRAVITY_LS_ADDRESS: ls.address,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-xproc',
  };

  // 2a. Child A holds 'create_rebind' on repoA -> Child B blocked by SQLite, Child C on repoB succeeds
  const heldPromise = new Promise((r) => {
    onAlphaHeld = r;
  });
  const procA = spawnStoreCall(env, {
    fnName: 'createAndRebindCoordinator',
    arg: { workspacePath: repoA, coordinatorId: 'conv-coord-a-0' },
    extraEnv: lsEnv,
  });
  await withTimeout(heldPromise, 15_000, 'create_rebind held LS CreateConversation');

  const activeLocks = queryLocksByKind(env.dbPath, 'create_rebind');
  assert.equal(activeLocks.length, 1);
  assert.equal(activeLocks[0].lock_key, keyA);
  assert.equal(activeLocks[0].owner_pid, procA.child.pid);
  assert.equal(activeLocks[0].state, 'sending');
  assert.equal(JSON.parse(activeLocks[0].meta_json).phase, 'in_flight');

  const procB = spawnStoreCall(env, {
    fnName: 'createAndRebindCoordinator',
    arg: { workspacePath: repoA, coordinatorId: 'conv-coord-a-0' },
    extraEnv: lsEnv,
  });
  const resB = await procB.done;
  assert.equal(resB.code, 0, resB.stderr);
  assert.equal(resB.parsed?.threw, true);
  assert.equal(resB.parsed?.error?.code, 'in_progress');
  assert.equal(alphaCreateCount, 1, 'Child B must be blocked before hitting LS CreateConversation');

  // Different scope repoB must NOT be blocked
  const procC = spawnStoreCall(env, {
    fnName: 'createAndRebindCoordinator',
    arg: { workspacePath: repoB, coordinatorId: 'conv-coord-b-0' },
    extraEnv: lsEnv,
  });
  const resC = await procC.done;
  assert.equal(resC.code, 0, resC.stderr);
  assert.equal(resC.parsed?.threw, false);
  assert.equal(resC.parsed?.result?.ok, true);

  // Release held CreateConversation for Child A
  createCounter += 1;
  const createdAlphaId = `conv-created-alpha-${createCounter}`;
  heldAlphaRes.writeHead(200, { 'Content-Type': 'application/json' });
  heldAlphaRes.end(
    JSON.stringify({
      conversation: {
        id: createdAlphaId,
        projectId: 'proj-a',
        environmentId: 'env-a',
        title: '[Coordinator] Alpha',
      },
    }),
  );
  heldAlphaRes = null;
  const resA = await procA.done;
  assert.equal(resA.code, 0, resA.stderr);
  assert.equal(resA.parsed?.threw, false);
  assert.equal(resA.parsed?.result?.ok, true);
  assert.equal(resA.parsed?.result?.coordinatorId, createdAlphaId);
  assert.equal(queryLocksByKind(env.dbPath, 'create_rebind').length, 0);

  // 2b. Failure releases lock cleanly so next process can retry immediately
  alphaMode = 'fail_500';
  const procFail = spawnStoreCall(env, {
    fnName: 'createAndRebindCoordinator',
    arg: { workspacePath: repoA, coordinatorId: createdAlphaId },
    extraEnv: lsEnv,
  });
  const resFail = await procFail.done;
  assert.equal(resFail.parsed?.threw, true);
  assert.equal(queryLocksByKind(env.dbPath, 'create_rebind').length, 0);

  alphaMode = 'ok';
  const procRetry = spawnStoreCall(env, {
    fnName: 'createAndRebindCoordinator',
    arg: { workspacePath: repoA, coordinatorId: createdAlphaId },
    extraEnv: lsEnv,
  });
  const resRetry = await procRetry.done;
  assert.equal(resRetry.parsed?.threw, false);
  assert.equal(resRetry.parsed?.result?.ok, true);
  const secondAlphaId = resRetry.parsed.result.coordinatorId;

  // 2c. SIGKILL crash recovery: Child F crashes while holding lock -> Child G immediately reclaims
  alphaMode = 'hold';
  const heldKillPromise = new Promise((r) => {
    onAlphaHeld = r;
  });
  const procKill = spawnStoreCall(env, {
    fnName: 'createAndRebindCoordinator',
    arg: { workspacePath: repoA, coordinatorId: secondAlphaId },
    extraEnv: lsEnv,
  });
  await withTimeout(heldKillPromise, 15_000, 'create_rebind SIGKILL held LS CreateConversation');
  const lockBeforeKill = queryLocksByKind(env.dbPath, 'create_rebind');
  assert.equal(lockBeforeKill.length, 1);
  assert.equal(lockBeforeKill[0].owner_pid, procKill.child.pid);

  procKill.child.kill('SIGKILL');
  if (heldAlphaRes) {
    try {
      heldAlphaRes.destroy();
    } catch {
      // Ignore destroy error
    }
    heldAlphaRes = null;
  }
  await procKill.done;

  alphaMode = 'ok';
  const procRecover = spawnStoreCall(env, {
    fnName: 'createAndRebindCoordinator',
    arg: { workspacePath: repoA, coordinatorId: secondAlphaId },
    extraEnv: lsEnv,
  });
  const resRecover = await procRecover.done;
  assert.equal(resRecover.code, 0, resRecover.stderr);
  assert.equal(resRecover.parsed?.threw, false);
  assert.equal(resRecover.parsed?.result?.ok, true);
  assert.equal(queryLocksByKind(env.dbPath, 'create_rebind').length, 0);
});

test('3. Real cross-process requestWorktreeMergeToCoordinator (worktree_merge_request): concurrency, cooldown, failure non-pollution, expiry, SIGKILL, and scope isolation', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-xproc-wtm-');
  const repoA = join(env.root, 'repo-a');
  const repoB = join(env.root, 'repo-b');
  initGitRepo(repoA, 'dev');
  initGitRepo(repoB, 'dev');

  const wtA1 = join(env.root, 'wt-a1');
  const wtA2 = join(env.root, 'wt-a2');
  const wtB1 = join(env.root, 'wt-b1');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001', wtA1, 'dev'], { cwd: repoA, stdio: 'ignore' });
  commitFile(wtA1, 'a1.txt', 'hello a1\n', 'feat a1', 10);
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-002', wtA2, 'dev'], { cwd: repoA, stdio: 'ignore' });
  commitFile(wtA2, 'a2.txt', 'hello a2\n', 'feat a2', 20);
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001', wtB1, 'dev'], { cwd: repoB, stdio: 'ignore' });
  commitFile(wtB1, 'b1.txt', 'hello b1\n', 'feat b1', 30);

  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  seedSqliteDb(env.stateDir, {
    version: 1,
    activeCoordinatorId: 'coord-a',
    coordinators: {
      [keyA]: {
        conversationId: 'coord-a',
        projectId: 'proj-a',
        workspacePath: repoA,
        repoRoot: repoA,
        defaultBranch: 'dev',
      },
      [keyB]: {
        conversationId: 'coord-b',
        projectId: 'proj-b',
        workspacePath: repoB,
        repoRoot: repoB,
        defaultBranch: 'dev',
      },
    },
    threads: {
      'pt-a-thr-001': {
        threadId: 'pt-a-thr-001',
        localId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyA,
        workspacePath: wtA1,
        worktreePath: wtA1,
        repoRoot: repoA,
        branch: 'thread/thr-001',
        baseRef: 'dev',
        coordinatorId: 'coord-a',
        conversationId: 'conv-a1',
        title: 'Alpha One',
        status: 'IDLE',
        runState: 'RUN_STATE_IDLE',
        archived: false,
      },
      'pt-a-thr-002': {
        threadId: 'pt-a-thr-002',
        localId: 'thr-002',
        projectSeq: 2,
        workspaceKey: keyA,
        workspacePath: wtA2,
        worktreePath: wtA2,
        repoRoot: repoA,
        branch: 'thread/thr-002',
        baseRef: 'dev',
        coordinatorId: 'coord-a',
        conversationId: 'conv-a2',
        title: 'Alpha Two',
        status: 'IDLE',
        runState: 'RUN_STATE_IDLE',
        archived: false,
      },
      'pt-b-thr-001': {
        threadId: 'pt-b-thr-001',
        localId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyB,
        workspacePath: wtB1,
        worktreePath: wtB1,
        repoRoot: repoB,
        branch: 'thread/thr-001',
        baseRef: 'dev',
        coordinatorId: 'coord-b',
        conversationId: 'conv-b1',
        title: 'Beta One',
        status: 'IDLE',
        runState: 'RUN_STATE_IDLE',
        archived: false,
      },
    },
    decisions: {},
  });

  const agentModeFile = join(env.root, 'wtm-agent-mode.json');
  const holdEnteredFile = join(env.root, 'wtm-hold-entered.txt');
  const holdReleaseFile = join(env.root, 'wtm-hold-release.txt');
  writeFileSync(
    agentModeFile,
    JSON.stringify({ exitCode: 0, holdEnteredFile, holdReleaseFile, holdMatch: 'thr-001' }),
    'utf8',
  );
  t.after(() => {
    try {
      writeFileSync(holdReleaseFile, 'cleanup', 'utf8');
    } catch {
      // Ignore cleanup release
    }
  });
  const fakeAgent = createFakeAgentApi(env.root, { name: 'wtm-agentapi', modeFile: agentModeFile });

  let holdLsConvId = '';
  let heldLsRes = null;
  let onLsHeld = null;
  const ls = await startMockLs(t, (_req, res, body) => {
    if ((_req.url || '').endsWith('/GetConversation')) {
      const cid = String(body.conversationId || '');
      if (holdLsConvId && cid === holdLsConvId) {
        heldLsRes = res;
        if (onLsHeld) {
          const cb = onLsHeld;
          onLsHeld = null;
          cb();
        }
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          conversation: {
            id: cid,
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  });

  const childEnv = {
    ANTIGRAVITY_LS_ADDRESS: ls.address,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-wtm',
    ANTIGRAVITY_AGENTAPI_EXE: fakeAgent.exePath,
  };

  // 3a. Child A holds 'worktree_merge_request' on repoA|pt-a-thr-001
  const procA = spawnStoreCall(env, {
    fnName: 'requestWorktreeMergeToCoordinator',
    arg: { workspacePath: repoA, threadId: 'thr-001', targetBranch: 'dev', locale: 'zh-CN' },
    extraEnv: childEnv,
  });
  await waitForCondition(() => existsSync(holdEnteredFile), { label: 'wtm agentapi hold' });

  const lockKeyA1 = `${keyA}|pt-a-thr-001`;
  const activeRows = queryLocksByKind(env.dbPath, 'worktree_merge_request');
  assert.equal(activeRows.length, 1);
  assert.equal(activeRows[0].lock_key, lockKeyA1);
  assert.equal(activeRows[0].owner_pid, procA.child.pid);
  assert.equal(activeRows[0].state, 'sending');
  assert.equal(JSON.parse(activeRows[0].meta_json).phase, 'in_flight');

  // Child B concurrently calls same scope+thread -> blocked with 409 in_progress
  const procB = spawnStoreCall(env, {
    fnName: 'requestWorktreeMergeToCoordinator',
    arg: { workspacePath: repoA, threadId: 'thr-001', targetBranch: 'dev', locale: 'zh-CN' },
    extraEnv: childEnv,
  });
  const resB = await procB.done;
  assert.equal(resB.parsed?.result?.ok, false);
  assert.equal(resB.parsed?.result?.statusCode, 409);
  assert.equal(resB.parsed?.result?.errorCode, 'in_progress');
  assert.equal(resB.parsed?.result?.deduplicated, true);
  assert.equal(resB.parsed?.result?.inProgress, true);

  if (process.platform === 'win32') {
    const procUpper = spawnStoreCall(env, {
      fnName: 'requestWorktreeMergeToCoordinator',
      arg: { workspacePath: repoA.toUpperCase(), threadId: 'thr-001', targetBranch: 'dev', locale: 'zh-CN' },
      extraEnv: childEnv,
    });
    const resUpper = await procUpper.done;
    assert.equal(resUpper.parsed?.result?.statusCode, 409);
    assert.equal(resUpper.parsed?.result?.errorCode, 'in_progress');
  }

  // Different thread in same repo (thr-002) and same localId in repoB (pt-b-thr-001) succeed without blocking
  const procA2 = spawnStoreCall(env, {
    fnName: 'requestWorktreeMergeToCoordinator',
    arg: { workspacePath: repoA, threadId: 'thr-002', targetBranch: 'dev', locale: 'en' },
    extraEnv: childEnv,
  });
  const resA2 = await procA2.done;
  assert.equal(resA2.parsed?.result?.ok, true, JSON.stringify(resA2));

  // Release thr-001 hold -> Child A finishes and transitions row to cooldown
  writeFileSync(holdReleaseFile, 'go', 'utf8');
  const resA = await procA.done;
  assert.equal(resA.parsed?.result?.ok, true, JSON.stringify(resA));
  writeFileSync(agentModeFile, JSON.stringify({ exitCode: 0 }), 'utf8');

  const rowsAfterSuccess = queryLocksByKind(env.dbPath, 'worktree_merge_request');
  const cdRowA1 = rowsAfterSuccess.find((r) => r.lock_key === lockKeyA1);
  assert.ok(cdRowA1, 'Expected cooldown row for thr-001');
  assert.equal(cdRowA1.owner_pid, 0);
  assert.equal(cdRowA1.claim_token, '');
  assert.equal(cdRowA1.state, 'synced');
  const cdMetaA1 = JSON.parse(cdRowA1.meta_json);
  assert.equal(cdMetaA1.phase, 'cooldown');
  assert.match(cdMetaA1.sig, /^dev\|.*\|auto$/);
  const originalCdExpiresAt = cdRowA1.expires_at;

  // 3b. Cross-process cooldown hit with same sig (no extra agentapi call)
  const callsBeforeCd = readAgentCallCount(fakeAgent.countFile);
  const procCdHit = spawnStoreCall(env, {
    fnName: 'requestWorktreeMergeToCoordinator',
    arg: { workspacePath: repoA, threadId: 'thr-001', targetBranch: 'dev', locale: 'zh-CN' },
    extraEnv: childEnv,
  });
  const resCdHit = await procCdHit.done;
  assert.equal(resCdHit.parsed?.result?.ok, false);
  assert.equal(resCdHit.parsed?.result?.statusCode, 409);
  assert.equal(resCdHit.parsed?.result?.errorCode, 'recently_requested');
  assert.equal(resCdHit.parsed?.result?.deduplicated, true);
  assert.equal(readAgentCallCount(fakeAgent.countFile), callsBeforeCd);

  // Failure on different signature ('merge') MUST NOT pollute existing 'auto' cooldown
  writeFileSync(agentModeFile, JSON.stringify({ exitCode: 1 }), 'utf8');
  const procDiffFail = spawnStoreCall(env, {
    fnName: 'requestWorktreeMergeToCoordinator',
    arg: { workspacePath: repoA, threadId: 'thr-001', targetBranch: 'dev', mergeStrategy: 'merge' },
    extraEnv: childEnv,
  });
  const resDiffFail = await procDiffFail.done;
  assert.equal(resDiffFail.parsed?.result?.ok, false);
  assert.equal(resDiffFail.parsed?.result?.statusCode, 500);
  const cdAfterDiffFail = queryLocksByKind(env.dbPath, 'worktree_merge_request').find(
    (r) => r.lock_key === lockKeyA1,
  );
  assert.equal(cdAfterDiffFail.owner_pid, 0);
  assert.equal(cdAfterDiffFail.state, 'synced');
  assert.equal(cdAfterDiffFail.expires_at, originalCdExpiresAt);
  assert.match(JSON.parse(cdAfterDiffFail.meta_json).sig, /\|auto$/);

  // Different signature ('merge') SUCCEEDS during active 'auto' cooldown and transitions cooldown to 'merge'
  writeFileSync(agentModeFile, JSON.stringify({ exitCode: 0 }), 'utf8');
  const procDiffOk = spawnStoreCall(env, {
    fnName: 'requestWorktreeMergeToCoordinator',
    arg: { workspacePath: repoA, threadId: 'thr-001', targetBranch: 'dev', mergeStrategy: 'merge' },
    extraEnv: childEnv,
  });
  const resDiffOk = await procDiffOk.done;
  assert.equal(resDiffOk.parsed?.result?.ok, true, JSON.stringify(resDiffOk));
  const cdAfterDiffOk = queryLocksByKind(env.dbPath, 'worktree_merge_request').find(
    (r) => r.lock_key === lockKeyA1,
  );
  assert.equal(cdAfterDiffOk.owner_pid, 0);
  assert.equal(cdAfterDiffOk.state, 'synced');
  assert.match(JSON.parse(cdAfterDiffOk.meta_json).sig, /\|merge$/);

  // Failure on fresh key (repoB|pt-b-thr-001) leaves ZERO lock rows and permits immediate retry
  writeFileSync(agentModeFile, JSON.stringify({ exitCode: 1 }), 'utf8');
  const lockKeyB1 = `${keyB}|pt-b-thr-001`;
  const procFreshFail = spawnStoreCall(env, {
    fnName: 'requestWorktreeMergeToCoordinator',
    arg: { workspacePath: repoB, threadId: 'thr-001', targetBranch: 'dev' },
    extraEnv: childEnv,
  });
  const resFreshFail = await procFreshFail.done;
  assert.equal(resFreshFail.parsed?.result?.ok, false);
  assert.equal(resFreshFail.parsed?.result?.statusCode, 500);
  assert.equal(
    queryLocksByKind(env.dbPath, 'worktree_merge_request').some((r) => r.lock_key === lockKeyB1),
    false,
    'Failed merge request must never write cooldown row',
  );

  writeFileSync(agentModeFile, JSON.stringify({ exitCode: 0 }), 'utf8');
  const procFreshRetry = spawnStoreCall(env, {
    fnName: 'requestWorktreeMergeToCoordinator',
    arg: { workspacePath: repoB, threadId: 'thr-001', targetBranch: 'dev' },
    extraEnv: childEnv,
  });
  const resFreshRetry = await procFreshRetry.done;
  assert.equal(resFreshRetry.parsed?.result?.ok, true, JSON.stringify(resFreshRetry));

  // Cooldown expiry allows same signature again
  expireLockRowInDb(env.dbPath, 'worktree_merge_request', lockKeyA1);
  const procAfterExp = spawnStoreCall(env, {
    fnName: 'requestWorktreeMergeToCoordinator',
    arg: { workspacePath: repoA, threadId: 'thr-001', targetBranch: 'dev' },
    extraEnv: childEnv,
  });
  const resAfterExp = await procAfterExp.done;
  assert.equal(resAfterExp.parsed?.result?.ok, true, JSON.stringify(resAfterExp));

  // 3c. SIGKILL crash recovery during GetConversation probe
  expireLockRowInDb(env.dbPath, 'worktree_merge_request', lockKeyA1);
  holdLsConvId = 'conv-a1';
  const lsHeldPromise = new Promise((r) => {
    onLsHeld = r;
  });
  const procCrash = spawnStoreCall(env, {
    fnName: 'requestWorktreeMergeToCoordinator',
    arg: { workspacePath: repoA, threadId: 'thr-001', targetBranch: 'dev' },
    extraEnv: childEnv,
  });
  await withTimeout(lsHeldPromise, 15_000, 'worktree_merge_request SIGKILL held LS GetConversation');
  const crashRow = queryLocksByKind(env.dbPath, 'worktree_merge_request').find(
    (r) => r.lock_key === lockKeyA1,
  );
  assert.equal(crashRow.owner_pid, procCrash.child.pid);
  assert.equal(crashRow.state, 'sending');

  procCrash.child.kill('SIGKILL');
  holdLsConvId = '';
  if (heldLsRes) {
    try {
      heldLsRes.destroy();
    } catch {
      // Ignore destroy error
    }
    heldLsRes = null;
  }
  await procCrash.done;

  const procAfterCrash = spawnStoreCall(env, {
    fnName: 'requestWorktreeMergeToCoordinator',
    arg: { workspacePath: repoA, threadId: 'thr-001', targetBranch: 'dev' },
    extraEnv: childEnv,
  });
  const resAfterCrash = await procAfterCrash.done;
  assert.equal(resAfterCrash.parsed?.result?.ok, true, JSON.stringify(resAfterCrash));
});

test('4. Real cross-process requestBatchArchiveWorktreesToCoordinator (batch_archive): concurrency, cooldown, failure non-pollution, expiry, SIGKILL, and scope isolation', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-xproc-batch-');
  const repoA = join(env.root, 'repo-a');
  const repoB = join(env.root, 'repo-b');
  initGitRepo(repoA, 'dev');
  initGitRepo(repoB, 'dev');

  const wtA1 = join(env.root, 'wt-ba-a1');
  const wtA2 = join(env.root, 'wt-ba-a2');
  const wtB1 = join(env.root, 'wt-ba-b1');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001', wtA1, 'dev'], { cwd: repoA, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-002', wtA2, 'dev'], { cwd: repoA, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001', wtB1, 'dev'], { cwd: repoB, stdio: 'ignore' });

  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  seedSqliteDb(env.stateDir, {
    version: 1,
    activeCoordinatorId: 'coord-ba-a',
    coordinators: {
      [keyA]: {
        conversationId: 'coord-ba-a',
        projectId: 'proj-ba-a',
        workspacePath: repoA,
        repoRoot: repoA,
        defaultBranch: 'dev',
      },
      [keyB]: {
        conversationId: 'coord-ba-b',
        projectId: 'proj-ba-b',
        workspacePath: repoB,
        repoRoot: repoB,
        defaultBranch: 'dev',
      },
    },
    threads: {
      'pt-ba-thr-001': {
        threadId: 'pt-ba-thr-001',
        localId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyA,
        workspacePath: wtA1,
        worktreePath: wtA1,
        repoRoot: repoA,
        branch: 'thread/thr-001',
        baseRef: 'dev',
        coordinatorId: 'coord-ba-a',
        conversationId: 'conv-ba-a1',
        title: 'Batch Alpha 1',
        status: 'IDLE',
        runState: 'RUN_STATE_IDLE',
        archived: false,
      },
      'pt-ba-thr-002': {
        threadId: 'pt-ba-thr-002',
        localId: 'thr-002',
        projectSeq: 2,
        workspaceKey: keyA,
        workspacePath: wtA2,
        worktreePath: wtA2,
        repoRoot: repoA,
        branch: 'thread/thr-002',
        baseRef: 'dev',
        coordinatorId: 'coord-ba-a',
        conversationId: 'conv-ba-a2',
        title: 'Batch Alpha 2',
        status: 'IDLE',
        runState: 'RUN_STATE_IDLE',
        archived: false,
      },
      'pt-bb-thr-001': {
        threadId: 'pt-bb-thr-001',
        localId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyB,
        workspacePath: wtB1,
        worktreePath: wtB1,
        repoRoot: repoB,
        branch: 'thread/thr-001',
        baseRef: 'dev',
        coordinatorId: 'coord-ba-b',
        conversationId: 'conv-ba-b1',
        title: 'Batch Beta 1',
        status: 'IDLE',
        runState: 'RUN_STATE_IDLE',
        archived: false,
      },
    },
    decisions: {},
  });

  const agentModeFile = join(env.root, 'ba-agent-mode.json');
  const holdEnteredFile = join(env.root, 'ba-hold-entered.txt');
  const holdReleaseFile = join(env.root, 'ba-hold-release.txt');
  writeFileSync(
    agentModeFile,
    JSON.stringify({ exitCode: 0, holdEnteredFile, holdReleaseFile, holdMatch: 'coord-ba-a' }),
    'utf8',
  );
  t.after(() => {
    try {
      writeFileSync(holdReleaseFile, 'cleanup', 'utf8');
    } catch {
      // Ignore cleanup release
    }
  });
  const fakeAgent = createFakeAgentApi(env.root, { name: 'ba-agentapi', modeFile: agentModeFile });

  let holdLsConvId = '';
  let heldLsRes = null;
  let onLsHeld = null;
  const ls = await startMockLs(t, (_req, res, body) => {
    if ((_req.url || '').endsWith('/GetConversation')) {
      const cid = String(body.conversationId || '');
      if (holdLsConvId && cid === holdLsConvId) {
        heldLsRes = res;
        if (onLsHeld) {
          const cb = onLsHeld;
          onLsHeld = null;
          cb();
        }
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          conversation: {
            id: cid,
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  });

  const childEnv = {
    ANTIGRAVITY_LS_ADDRESS: ls.address,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-ba',
    ANTIGRAVITY_AGENTAPI_EXE: fakeAgent.exePath,
  };

  // 4a. Child A holds 'batch_archive' on repoA -> Child B blocked, Child C on repoB succeeds
  const procA = spawnStoreCall(env, {
    fnName: 'requestBatchArchiveWorktreesToCoordinator',
    arg: { workspacePath: repoA, locale: 'zh-CN' },
    extraEnv: childEnv,
  });
  await waitForCondition(() => existsSync(holdEnteredFile), { label: 'batch archive agentapi hold' });

  const activeRows = queryLocksByKind(env.dbPath, 'batch_archive');
  assert.equal(activeRows.length, 1);
  assert.equal(activeRows[0].lock_key, keyA);
  assert.equal(activeRows[0].owner_pid, procA.child.pid);
  assert.equal(activeRows[0].state, 'sending');
  assert.equal(JSON.parse(activeRows[0].meta_json).phase, 'in_flight');

  const procB = spawnStoreCall(env, {
    fnName: 'requestBatchArchiveWorktreesToCoordinator',
    arg: { workspacePath: repoA, locale: 'zh-CN' },
    extraEnv: childEnv,
  });
  const resB = await procB.done;
  assert.equal(resB.parsed?.result?.ok, false);
  assert.equal(resB.parsed?.result?.deduplicated, true);
  assert.equal(resB.parsed?.result?.inProgress, true);
  assert.equal(resB.parsed?.result?.reason, 'in_progress');

  // Different scope repoB runs independently without blocking
  const procC = spawnStoreCall(env, {
    fnName: 'requestBatchArchiveWorktreesToCoordinator',
    arg: { workspacePath: repoB, locale: 'en' },
    extraEnv: childEnv,
  });
  const resC = await procC.done;
  assert.equal(resC.parsed?.result?.ok, true, JSON.stringify(resC));
  assert.equal(resC.parsed?.result?.count, 1);

  writeFileSync(holdReleaseFile, 'go', 'utf8');
  const resA = await procA.done;
  assert.equal(resA.parsed?.result?.ok, true, JSON.stringify(resA));
  assert.equal(resA.parsed?.result?.count, 2);
  writeFileSync(agentModeFile, JSON.stringify({ exitCode: 0 }), 'utf8');

  const cdRowA = queryLocksByKind(env.dbPath, 'batch_archive').find((r) => r.lock_key === keyA);
  assert.ok(cdRowA);
  assert.equal(cdRowA.owner_pid, 0);
  assert.equal(cdRowA.claim_token, '');
  assert.equal(cdRowA.state, 'synced');
  assert.equal(JSON.parse(cdRowA.meta_json).phase, 'cooldown');
  assert.equal(JSON.parse(cdRowA.meta_json).sig, 'pt-ba-thr-001,pt-ba-thr-002');
  const originalCdExp = cdRowA.expires_at;

  // 4b. Cross-process cooldown deduplicates identical sorted signature (zero extra agentapi call)
  const callsBeforeCd = readAgentCallCount(fakeAgent.countFile);
  const procCd = spawnStoreCall(env, {
    fnName: 'requestBatchArchiveWorktreesToCoordinator',
    arg: {
      workspacePath: repoA,
      threadIds: ['pt-ba-thr-002', 'pt-ba-thr-001'],
      locale: 'zh-CN',
    },
    extraEnv: childEnv,
  });
  const resCd = await procCd.done;
  assert.equal(resCd.parsed?.result?.ok, false);
  assert.equal(resCd.parsed?.result?.deduplicated, true);
  assert.equal(resCd.parsed?.result?.reason, 'recently_requested');
  assert.equal(readAgentCallCount(fakeAgent.countFile), callsBeforeCd);

  // Failure on different signature subset MUST NOT overwrite original cooldown
  writeFileSync(agentModeFile, JSON.stringify({ exitCode: 1 }), 'utf8');
  const procDiffFail = spawnStoreCall(env, {
    fnName: 'requestBatchArchiveWorktreesToCoordinator',
    arg: { workspacePath: repoA, threadIds: ['pt-ba-thr-001'], locale: 'zh-CN' },
    extraEnv: childEnv,
  });
  const resDiffFail = await procDiffFail.done;
  assert.equal(resDiffFail.parsed?.threw, true);
  const cdAfterDiffFail = queryLocksByKind(env.dbPath, 'batch_archive').find((r) => r.lock_key === keyA);
  assert.equal(cdAfterDiffFail.owner_pid, 0);
  assert.equal(cdAfterDiffFail.expires_at, originalCdExp);
  assert.equal(JSON.parse(cdAfterDiffFail.meta_json).sig, 'pt-ba-thr-001,pt-ba-thr-002');

  // After cooldown expiry, failing send leaves ZERO lock rows and permits immediate retry
  expireLockRowInDb(env.dbPath, 'batch_archive', keyA);
  const procFailNoCd = spawnStoreCall(env, {
    fnName: 'requestBatchArchiveWorktreesToCoordinator',
    arg: { workspacePath: repoA, threadIds: ['pt-ba-thr-001'], locale: 'zh-CN' },
    extraEnv: childEnv,
  });
  const resFailNoCd = await procFailNoCd.done;
  assert.equal(resFailNoCd.parsed?.threw, true);
  assert.equal(
    queryLocksByKind(env.dbPath, 'batch_archive').some((r) => r.lock_key === keyA),
    false,
    'Failed batch archive must never leave a cooldown row',
  );

  writeFileSync(agentModeFile, JSON.stringify({ exitCode: 0 }), 'utf8');
  const procRetryOk = spawnStoreCall(env, {
    fnName: 'requestBatchArchiveWorktreesToCoordinator',
    arg: { workspacePath: repoA, threadIds: ['pt-ba-thr-001'], locale: 'zh-CN' },
    extraEnv: childEnv,
  });
  const resRetryOk = await procRetryOk.done;
  assert.equal(resRetryOk.parsed?.result?.ok, true, JSON.stringify(resRetryOk));
  assert.equal(resRetryOk.parsed?.result?.count, 1);

  // Different subset signature succeeds immediately during active cooldown for pt-ba-thr-001
  const procDiffSubsetOk = spawnStoreCall(env, {
    fnName: 'requestBatchArchiveWorktreesToCoordinator',
    arg: { workspacePath: repoA, threadIds: ['pt-ba-thr-002'], locale: 'zh-CN' },
    extraEnv: childEnv,
  });
  const resDiffSubsetOk = await procDiffSubsetOk.done;
  assert.equal(resDiffSubsetOk.parsed?.result?.ok, true, JSON.stringify(resDiffSubsetOk));
  assert.deepEqual(resDiffSubsetOk.parsed?.result?.threadIds, ['pt-ba-thr-002']);
  const cdAfterSubset = queryLocksByKind(env.dbPath, 'batch_archive').find((r) => r.lock_key === keyA);
  assert.equal(JSON.parse(cdAfterSubset.meta_json).sig, 'pt-ba-thr-002');

  // 4c. SIGKILL crash recovery during GetConversation probe
  expireLockRowInDb(env.dbPath, 'batch_archive', keyA);
  holdLsConvId = 'conv-ba-a1';
  const lsHeldPromise = new Promise((r) => {
    onLsHeld = r;
  });
  const procCrash = spawnStoreCall(env, {
    fnName: 'requestBatchArchiveWorktreesToCoordinator',
    arg: { workspacePath: repoA, locale: 'zh-CN' },
    extraEnv: childEnv,
  });
  await withTimeout(lsHeldPromise, 15_000, 'batch_archive SIGKILL held LS GetConversation');
  const crashRow = queryLocksByKind(env.dbPath, 'batch_archive').find((r) => r.lock_key === keyA);
  assert.equal(crashRow.owner_pid, procCrash.child.pid);
  assert.equal(crashRow.state, 'sending');

  procCrash.child.kill('SIGKILL');
  holdLsConvId = '';
  if (heldLsRes) {
    try {
      heldLsRes.destroy();
    } catch {
      // Ignore destroy error
    }
    heldLsRes = null;
  }
  await procCrash.done;

  const procAfterCrash = spawnStoreCall(env, {
    fnName: 'requestBatchArchiveWorktreesToCoordinator',
    arg: { workspacePath: repoA, locale: 'zh-CN' },
    extraEnv: childEnv,
  });
  const resAfterCrash = await procAfterCrash.done;
  assert.equal(resAfterCrash.parsed?.result?.ok, true, JSON.stringify(resAfterCrash));
  assert.equal(resAfterCrash.parsed?.result?.count, 2);

  // Ensure unused rmSync import warning doesn't trip linters if needed
  assert.equal(typeof rmSync, 'function');
});

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

import {
  addDecision,
  buildCachedStateSnapshot,
  dismissDecision,
  executeDecisionAction,
  getStorePerfCounters,
  loadRegistry,
  normalizeKey,
  resetStorePerfCaches,
  resolveDecisionScopeSync,
  resolveFastKnownDecisionScopeSync,
  resolveProjectScope,
  saveRegistry,
  syncThreads,
} from '../lib/store.mjs';

const execFileAsync = promisify(execFile);
const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));

function createTempEnv(t, prefix = 'pt-issue38-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'APT_PLUGIN_ROOT',
    'PROJECT_THREADS_PLUGIN_ROOT',
    'APT_STATE_SYNC_BUDGET_MS',
    'APT_STATE_INFLIGHT_STALE_MS',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.APT_STATE_SYNC_BUDGET_MS;
  delete process.env.APT_STATE_INFLIGHT_STALE_MS;

  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function initGitRepo(dir, branchName = 'main') {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', branchName], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function createFakeAgentApi(dir, { exitCode = 0 } = {}) {
  const captureFile = join(dir, 'agentapi-calls.log');
  const runnerScript = join(dir, 'fake-agentapi.mjs');
  writeFileSync(
    runnerScript,
    [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify(process.argv.slice(2)) + "\\n", "utf8");`,
      `process.exit(${Number(exitCode) || 0});`,
    ].join('\n'),
    'utf8',
  );
  if (process.platform === 'win32') {
    const exePath = join(dir, 'agentapi.cmd');
    writeFileSync(exePath, `@echo off\r\n"${process.execPath}" "${runnerScript}" %*\r\n`, 'utf8');
    return { exePath, captureFile };
  }
  const exePath = join(dir, 'agentapi');
  writeFileSync(
    exePath,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${runnerScript}" "$@"\n`,
    'utf8',
  );
  chmodSync(exePath, 0o755);
  return { exePath, captureFile };
}

async function startMockLsServer(t, handler) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let payload = {};
      try {
        payload = body ? JSON.parse(body) : {};
      } catch {
        payload = {};
      }
      Promise.resolve(handler(req, payload, res)).catch((err) => {
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: err?.message || 'mock_ls_error' }));
        }
      });
    });
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = `127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  return { server, address: addr };
}

function extractFunctionSource(source, fnName) {
  let start = source.indexOf(`async function ${fnName}(`);
  if (start === -1) start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `Expected ${fnName} in source`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let i = bodyStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

function extractI18nSource(source) {
  const normalized = source.replace(/\r\n/g, '\n');
  const start = normalized.indexOf('const I18N = {');
  const end = normalized.indexOf('\n  };\n', start);
  assert.ok(start > 0 && end > start, 'Expected const I18N block in app.js');
  return normalized.slice(start, end + 5);
}

test('Issue #38 Item 1a: MCP manage_decisions(list) uses sync fast path with 0 LS RPCs & 0 git spawns, blocks retiredCoordinatorIds, and falls back fail-closed on conflicts', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createTempEnv(t, 'pt-i38-mcp-fast-');
  const repoA = join(tempRoot, 'repo-alpha');
  const repoB = join(tempRoot, 'repo-beta');
  const repoC = join(tempRoot, 'repo-gamma-unknown');
  const nestedRepo = join(repoA, 'nested-subrepo');
  const subDirA = join(repoA, 'src', 'components');
  initGitRepo(repoA);
  initGitRepo(repoB);
  initGitRepo(repoC);
  initGitRepo(nestedRepo);
  mkdirSync(subDirA, { recursive: true });

  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  const lsCalls = [];
  const ls = await startMockLsServer(t, (req, payload, res) => {
    lsCalls.push({ url: req.url, payload });
    // Intentionally stall GetConversation > 4000ms to prove fast path never touches it
    if (req.url.endsWith('/GetConversation')) {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.end(
            JSON.stringify({
              conversation: {
                id: payload.conversationId,
                metadata: { projectId: 'proj-fallback' },
                annotations: { title: 'Slow LS Conv' },
                state: { runState: 'RUN_STATE_IDLE' },
              },
            }),
          );
        }
      }, 4500);
      timer.unref?.();
      return;
    }
    if (req.url.endsWith('/ReadProject')) {
      res.end(JSON.stringify({ project: { id: payload.id, name: 'Fallback Project' } }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const reg = loadRegistry({ bypassCache: true });
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'coord-alpha-active',
    retiredCoordinatorIds: ['coord-alpha-retired'],
    projectId: 'proj-alpha',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] Alpha',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'coord-beta-active',
    projectId: 'proj-beta',
    workspacePath: repoB,
    repoRoot: repoB,
    title: '[Coordinator] Beta',
  };
  saveRegistry(reg);

  const decA = addDecision({
    workspacePath: repoA,
    coordinatorId: 'coord-alpha-active',
    title: 'Alpha decision',
  });
  const decB = addDecision({
    workspacePath: repoB,
    coordinatorId: 'coord-beta-active',
    title: 'Beta decision',
  });
  assert.ok(decA.id && decB.id);

  // Direct fast-path resolver checks (0 git spawns, fail-closed guards)
  resetStorePerfCaches();
  const fastByWs = resolveFastKnownDecisionScopeSync({ workspacePath: repoA });
  const fastByCoord = resolveFastKnownDecisionScopeSync({ coordinatorId: 'coord-alpha-active' });
  const fastBySubdirUri = resolveFastKnownDecisionScopeSync({
    workspacePath: pathToFileURL(subDirA).href,
  });
  assert.equal(fastByWs?.scopeKey, keyA);
  assert.equal(fastByCoord?.scopeKey, keyA);
  assert.equal(fastBySubdirUri?.scopeKey, keyA);
  assert.equal(getStorePerfCounters().repoInfoGitSpawns, 0, 'Fast path must spawn 0 git processes');

  // Retired coordinator must throw immediately
  assert.throws(
    () =>
      resolveFastKnownDecisionScopeSync({
        workspacePath: repoA,
        coordinatorId: 'coord-alpha-retired',
      }),
    /has been retired/i,
  );
  assert.throws(
    () => resolveFastKnownDecisionScopeSync({ coordinatorId: 'coord-alpha-retired' }),
    /has been retired/i,
  );

  // Conflicts / nested .git / unknown scopes must return null (safe fallback to resolveProjectScope)
  assert.equal(resolveFastKnownDecisionScopeSync({ workspacePath: nestedRepo }), null);
  assert.equal(
    resolveFastKnownDecisionScopeSync({
      workspacePath: repoA,
      coordinatorId: 'coord-beta-active',
    }),
    null,
  );
  assert.equal(
    resolveFastKnownDecisionScopeSync({
      workspacePath: repoA,
      projectId: 'proj-beta',
    }),
    null,
  );
  assert.equal(resolveFastKnownDecisionScopeSync({ workspacePath: repoC }), null);

  // Also check exported resolveDecisionScopeSync directly
  const rawSync = resolveDecisionScopeSync({ coordinatorId: 'coord-alpha-active' });
  assert.equal(rawSync.scopeKey, keyA);

  // End-to-end MCP stdio call: must return < 1500ms with 0 LS calls even when LS GetConversation stalls 4.5s
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'manage_decisions',
        arguments: { action: 'list', workspacePath: repoA, coordinatorId: 'coord-alpha-active' },
      },
    },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'manage_decisions',
        arguments: { action: 'list', coordinatorId: 'coord-alpha-active' },
      },
    },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'manage_decisions',
        arguments: { action: 'list', workspacePath: pathToFileURL(subDirA).href },
      },
    },
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'manage_decisions',
        arguments: {
          action: 'list',
          workspacePath: repoA,
          coordinatorId: 'coord-alpha-retired',
        },
      },
    },
  ];

  const t0 = Date.now();
  const mcpRes = spawnSync(process.execPath, ['mcp/server.mjs'], {
    cwd: WORKTREE_ROOT,
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-i38-mcp',
    },
    input: `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`,
    encoding: 'utf8',
  });
  const elapsedMs = Date.now() - t0;

  assert.equal(mcpRes.status, 0, mcpRes.stderr);
  assert.ok(elapsedMs < 2500, `Expected fast MCP list execution, took ${elapsedMs}ms`);
  assert.equal(lsCalls.length, 0, `Fast path must trigger 0 LS RPC calls, got ${lsCalls.length}`);

  const msgs = mcpRes.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));

  for (const id of [2, 3, 4]) {
    const out = msgs.find((m) => m.id === id)?.result;
    assert.notEqual(out?.isError, true, `RPC id=${id} failed: ${out?.content?.[0]?.text}`);
    assert.equal(out?.structuredContent?.scopeKey, keyA);
    assert.deepEqual(
      (out?.structuredContent?.decisions || []).map((d) => d.id),
      [decA.id],
    );
  }

  const retiredOut = msgs.find((m) => m.id === 5)?.result;
  assert.equal(retiredOut?.isError, true, 'Retired coordinator must be blocked on list');
  assert.match(retiredOut?.content?.[0]?.text || '', /retired/i);
});

test('Issue #38 Item 1b: resolveProjectScope() runs independent GetConversation / resolveRepoInfo / ReadProject in parallel and tightens timeouts', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-i38-scope-par-');
  const repoDir = join(tempRoot, 'repo-parallel');
  initGitRepo(repoDir);

  let mode = 'parallel_delay';
  let activeGetConv = 0;
  let activeReadProj = 0;
  let maxConcurrentRpc = 0;

  const ls = await startMockLsServer(t, (req, payload, res) => {
    if (req.url.endsWith('/GetConversation')) {
      activeGetConv++;
      maxConcurrentRpc = Math.max(maxConcurrentRpc, activeGetConv + activeReadProj);
      const delay = mode === 'hang_conv' ? 6000 : 400;
      const timer = setTimeout(() => {
        activeGetConv--;
        if (!res.writableEnded) {
          res.end(
            JSON.stringify({
              conversation: {
                id: payload.conversationId,
                metadata: { projectId: 'proj-par-1', environmentId: 'env-1' },
                annotations: { title: 'Parallel Conv' },
                state: { runState: 'RUN_STATE_IDLE' },
              },
            }),
          );
        }
      }, delay);
      timer.unref?.();
      return;
    }
    if (req.url.endsWith('/ReadProject')) {
      activeReadProj++;
      maxConcurrentRpc = Math.max(maxConcurrentRpc, activeGetConv + activeReadProj);
      const timer = setTimeout(() => {
        activeReadProj--;
        if (!res.writableEnded) {
          res.end(JSON.stringify({ project: { id: payload.id, name: 'Parallel Project' } }));
        }
      }, 400);
      timer.unref?.();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-par';

  // 1. Both GetConversation (400ms) and ReadProject (400ms) + resolveRepoInfo run concurrently
  const t0 = Date.now();
  const scope = await resolveProjectScope({
    workspacePath: repoDir,
    conversationId: 'conv-par-1',
    projectId: 'proj-par-1',
  });
  const parallelMs = Date.now() - t0;
  assert.equal(scope.projectName, 'Parallel Project');
  assert.equal(scope.projectId, 'proj-par-1');
  assert.ok(maxConcurrentRpc >= 2, `Expected concurrent LS RPCs >= 2, got ${maxConcurrentRpc}`);
  assert.ok(parallelMs < 750, `Expected parallel resolveProjectScope < 750ms, took ${parallelMs}ms`);

  // 2. Tightened GetConversation timeout (3000ms instead of 6000ms) when LS hangs
  mode = 'hang_conv';
  const t1 = Date.now();
  const scopeHung = await resolveProjectScope({
    workspacePath: repoDir,
    conversationId: 'conv-hung-3s',
    projectId: 'proj-par-1',
  });
  const hungMs = Date.now() - t1;
  assert.equal(scopeHung.scopeKey, normalizeKey(repoDir));
  assert.ok(hungMs >= 2800 && hungMs < 4800, `Expected ~3000ms tightened GetConversation timeout, took ${hungMs}ms`);

  // Verify static timeout constants in lib/store.mjs
  const storeSrc = readFileSync(join(WORKTREE_ROOT, 'lib/store.mjs'), 'utf8');
  assert.match(storeSrc, /const\s+CONV_META_TIMEOUT_MS\s*=\s*3000\s*;/);
  assert.match(storeSrc, /const\s+REPO_INFO_GIT_TIMEOUT_MS\s*=\s*3500\s*;/);
});

test('Issue #38 Item 2 & 4a: /api/state budget degradation, stateApiInFlight & syncThreadsInFlight stale eviction, stderr observability, and process diagnostics isolation', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createTempEnv(t, 'pt-i38-sidecar-');
  const repoDir = join(tempRoot, 'repo-sidecar');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);

  let lsMode = 'hang_400ms'; // 'hang_400ms' | 'reject_late' | 'fast'
  let getConvCount = 0;

  const ls = await startMockLsServer(t, (req, payload, res) => {
    if (req.url.endsWith('/GetConversation')) {
      getConvCount++;
      if (lsMode === 'fast') {
        res.end(
          JSON.stringify({
            conversation: {
              id: payload.conversationId,
              metadata: { projectId: 'proj-sc' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T10:00:00Z' },
            },
          }),
        );
        return;
      }
      const delay = lsMode === 'reject_late' ? 350 : 600;
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          if (lsMode === 'reject_late') {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: 'late ls boom' }));
          } else {
            res.end(
              JSON.stringify({
                conversation: {
                  id: payload.conversationId,
                  metadata: { projectId: 'proj-sc' },
                  state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T10:00:00Z' },
                },
              }),
            );
          }
        }
      }, delay);
      timer.unref?.();
      return;
    }
    if (req.url.endsWith('/ReadProject')) {
      res.end(JSON.stringify({ project: { id: payload.id, name: 'Sidecar Proj' } }));
      return;
    }
    if (req.url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
      res.end(JSON.stringify({ generatorMetadata: [] }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const reg = loadRegistry({ bypassCache: true });
  reg.coordinators[key] = {
    key,
    conversationId: 'coord-sc-1',
    projectId: 'proj-sc',
    projectName: 'Sidecar Proj',
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] Sidecar Proj',
  };
  reg.threads['pt-sc38-thr-001'] = {
    threadId: 'pt-sc38-thr-001',
    localId: 'thr-001',
    projectSeq: 1,
    conversationId: 'conv-worker-sc-1',
    coordinatorId: 'coord-sc-1',
    workspaceKey: key,
    projectId: 'proj-sc',
    title: 'Active worker thread',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: '2026-11-30T09:00:00Z',
    updatedAt: '2026-11-30T09:01:00Z',
  };
  saveRegistry(reg);
  addDecision({
    workspacePath: repoDir,
    coordinatorId: 'coord-sc-1',
    title: 'Cached decision visible during degradation',
  });

  // 1. Direct syncThreadsInFlight stale eviction check
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-sc';
  let unhandledCount = 0;
  const onUnhandled = () => {
    unhandledCount++;
  };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  lsMode = 'hang_400ms';
  const f1 = syncThreads({ workspacePath: repoDir, inflightStaleMs: 90 });
  const f1Dup = syncThreads({ workspacePath: repoDir, inflightStaleMs: 90 });
  assert.equal(f1, f1Dup, 'Fresh in-flight syncThreads must be deduplicated');

  await new Promise((r) => setTimeout(r, 120));
  lsMode = 'fast';
  const f2 = syncThreads({ workspacePath: repoDir, inflightStaleMs: 90 });
  assert.notEqual(f2, f1, 'Stale in-flight syncThreads (> inflightStaleMs) must be evicted');
  const [res2, res1] = await Promise.all([f2, f1]);
  assert.equal(res2.threads.length, 1);
  assert.equal(res1.threads.length, 1);

  // Direct buildCachedStateSnapshot check
  const cachedSnap = buildCachedStateSnapshot({ workspacePath: repoDir });
  assert.equal(cachedSnap.degraded, true);
  assert.equal(cachedSnap.degradedReason, 'sync_timeout');
  assert.equal(cachedSnap.threads.length, 1);
  assert.equal(cachedSnap.decisions.length, 1);
  assert.equal(cachedSnap.projectName, 'Sidecar Proj');

  // 2. Real main.mjs import in child process: /api/state time budget degradation, stateApiInFlight eviction, stderr logs, and non-pollution
  const sdkShimPath = join(tempRoot, 'sdk-shim.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response {
  constructor(body, init = {}) { this.body = body; this.status = init.status || 200; this.headers = init.headers || {}; }
}
export class SidecarApp {
  constructor() { globalThis.__PT_ROUTES = []; }
  page() {}
  api(path, handler, method) { globalThis.__PT_ROUTES.push({ path, handler, method }); }
  run() {}
}
`,
    'utf8',
  );
  const loaderHookPath = join(tempRoot, 'loader.mjs');
  writeFileSync(
    loaderHookPath,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(sdkShimPath)}).href, shortCircuit: true };
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );

  const errRepoDir = join(tempRoot, 'repo-sync-err');
  initGitRepo(errRepoDir);
  mkdirSync(join(errRepoDir, '.agents', 'rules', 'project-memory.md'), { recursive: true });

  const mainUrl = pathToFileURL(join(WORKTREE_ROOT, 'sidecars/threads/main.mjs')).href;
  const driverPath = join(tempRoot, 'driver.mjs');
  writeFileSync(
    driverPath,
    `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
const preSigterm = process.listenerCount('SIGTERM');
const preSigint = process.listenerCount('SIGINT');
const preUncaught = process.listenerCount('uncaughtException');
const preRejection = process.listenerCount('unhandledRejection');
const mod = await import(${JSON.stringify(mainUrl)});
const postSigterm = process.listenerCount('SIGTERM');
const postSigint = process.listenerCount('SIGINT');
const postUncaught = process.listenerCount('uncaughtException');
const postRejection = process.listenerCount('unhandledRejection');

const getState = globalThis.__PT_ROUTES.find((r) => r.path === '/api/state' && r.method === 'GET').handler;

// a) Budget degradation when LS hangs > 140ms budget
const tStart = Date.now();
const degraded = await getState({ workspace: ${JSON.stringify(repoDir)} });
const degradedMs = Date.now() - tStart;

// b) Test /api/state catch error logging when syncThreads throws (EISDIR on project-memory.md)
const errRes = await getState({ workspace: ${JSON.stringify(errRepoDir)} });

// c) Test stateApiInFlight stale eviction (> 180ms stale threshold)
// First call returns degraded at 140ms; wait another 100ms (> 180ms from start), switch LS to fast via fetch?
// Actually start a fresh scopeSig with coordinatorId so it enters in-flight, wait 220ms -> evicted, then call with fast LS!
const pSlow = getState({ workspace: ${JSON.stringify(repoDir)}, coordinatorId: 'coord-sc-1' });
await new Promise((r) => setTimeout(r, 230));
await fetch(${JSON.stringify(`http://${ls.address}/__set_fast`)}, { method: 'POST', body: '{}' }).catch(() => {});
const pFast = getState({ workspace: ${JSON.stringify(repoDir)}, coordinatorId: 'coord-sc-1' });
const [slowOut, fastOut] = await Promise.all([pSlow, pFast]);

// d) Verify registerProcessDiagnostics idempotency returns true once then false
const regFirst = mod.registerProcessDiagnostics();
const regSecond = mod.registerProcessDiagnostics();
process.stdout.write(JSON.stringify({
  preSigterm, postSigterm,
  preSigint, postSigint,
  preUncaught, postUncaught,
  preRejection, postRejection,
  degraded, degradedMs,
  errRes,
  slowOut, fastOut,
  regFirst, regSecond,
}));
`,
    'utf8',
  );

  // Add /__set_fast endpoint to mock LS for the stale eviction test
  lsMode = 'hang_400ms';
  const ls2 = await startMockLsServer(t, (req, payload, res) => {
    if (req.url === '/__set_fast') {
      lsMode = 'fast';
      res.end('{}');
      return;
    }
    if (req.url.endsWith('/GetConversation')) {
      if (lsMode === 'fast') {
        res.end(
          JSON.stringify({
            conversation: {
              id: payload.conversationId,
              metadata: { projectId: 'proj-sc' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T10:00:00Z' },
            },
          }),
        );
        return;
      }
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: 'late rejection after timeout' }));
        }
      }, 450);
      timer.unref?.();
      return;
    }
    if (req.url.endsWith('/ReadProject')) {
      res.end(JSON.stringify({ project: { id: payload.id, name: 'Sidecar Proj' } }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  // Patch driver to point __set_fast at ls2
  const driverContent = readFileSync(driverPath, 'utf8').replace(
    `http://${ls.address}/__set_fast`,
    `http://${ls2.address}/__set_fast`,
  );
  writeFileSync(driverPath, driverContent, 'utf8');

  const { stdout, stderr } = await execFileAsync(process.execPath, [driverPath], {
    cwd: WORKTREE_ROOT,
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls2.address,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-sc2',
      PROJECT_THREADS_PLUGIN_ROOT: WORKTREE_ROOT,
      APT_STATE_SYNC_BUDGET_MS: '140',
      APT_STATE_INFLIGHT_STALE_MS: '180',
    },
    encoding: 'utf8',
    timeout: 15000,
  });

  const out = JSON.parse(stdout);
  // Non-pollution on import: listeners unchanged!
  assert.equal(out.postSigterm, out.preSigterm);
  assert.equal(out.postSigint, out.preSigint);
  assert.equal(out.postUncaught, out.preUncaught);
  assert.equal(out.postRejection, out.preRejection);
  assert.equal(out.regFirst, true);
  assert.equal(out.regSecond, false);

  // Degraded snapshot returned under budget without error
  assert.equal(out.degraded.error, undefined);
  assert.equal(out.degraded.degraded, true);
  assert.equal(out.degraded.degradedReason, 'sync_timeout');
  assert.equal(out.degraded.threads.length, 1);
  assert.equal(out.degraded.decisions.length, 1);
  assert.equal(out.degraded.serverInfo.apiRevision, 19);
  assert.ok(out.degradedMs < 400, `Budget degradation took ${out.degradedMs}ms`);

  // Stale eviction allowed fast second request to succeed non-degraded
  assert.equal(out.slowOut.degraded, true);
  assert.equal(out.fastOut.degraded, undefined);
  assert.equal(out.fastOut.threads.length, 1);

  // Error response logged to stderr with ISO timestamp and ms
  assert.equal(out.errRes.error, 'sync_failed');
  assert.match(stderr, /\[\d{4}-\d{2}-\d{2}T.*Z\] \[apt sidecar\] WARNING: \/api\/state sync exceeded 140ms budget/);
  assert.match(stderr, /\[\d{4}-\d{2}-\d{2}T.*Z\] \[apt sidecar\] ERROR: \/api\/state failed \(\d+ms\):/);

  // 3. Real main-entry subprocess test: running main.mjs directly registers diagnostics & logs to stderr
  const mainEntrySdkShim = join(tempRoot, 'sdk-shim-main-entry.mjs');
  writeFileSync(
    mainEntrySdkShim,
    `export class Response {
  constructor(body, init = {}) { this.body = body; this.status = init.status || 200; this.headers = init.headers || {}; }
}
export class SidecarApp {
  page() {}
  api() {}
  run() {
    Promise.reject(new Error('diag_unhandled_rejection'));
    setTimeout(() => {
      throw new Error('diag_uncaught_exception');
    }, 80);
  }
}
`,
    'utf8',
  );
  const mainEntryLoader = join(tempRoot, 'loader-main-entry.mjs');
  writeFileSync(
    mainEntryLoader,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(mainEntrySdkShim)}).href, shortCircuit: true };
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );
  const preloadHook = join(tempRoot, 'preload-register.mjs');
  writeFileSync(
    preloadHook,
    `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(mainEntryLoader)}).href);
`,
    'utf8',
  );
  const child = spawn(
    process.execPath,
    ['--import', pathToFileURL(preloadHook).href, join(WORKTREE_ROOT, 'sidecars/threads/main.mjs')],
    {
      cwd: WORKTREE_ROOT,
      env: {
        ...process.env,
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: ls2.address,
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-main-sig',
        PROJECT_THREADS_PLUGIN_ROOT: WORKTREE_ROOT,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let childStderr = '';
  child.stderr.on('data', (d) => {
    childStderr += d.toString('utf8');
  });
  const exitInfo = await new Promise((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
  });
  assert.equal(exitInfo.code, 1);
  assert.match(childStderr, /\[apt sidecar\] ERROR unhandledRejection:.*diag_unhandled_rejection/);
  assert.match(childStderr, /\[apt sidecar\] FATAL uncaughtException:.*diag_uncaught_exception/);
  assert.equal(unhandledCount, 0, 'Must never emit unhandledRejection');
});

test('Issue #38 Item 3: app.js getWorkspaceUris() bounded timeout, blank-state recovery card (3 locales + Retry Now + auto-hide), theme.css & static invariants', async () => {
  const appJs = readFileSync(join(WORKTREE_ROOT, 'sidecars/threads/app.js'), 'utf8');
  const mainMjs = readFileSync(join(WORKTREE_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  const htmlSrc = readFileSync(join(WORKTREE_ROOT, 'sidecars/threads/index.html'), 'utf8');
  const cssSrc = readFileSync(join(WORKTREE_ROOT, 'sidecars/threads/theme.css'), 'utf8');
  const hookSrc = readFileSync(join(WORKTREE_ROOT, 'scripts/hook-handler.mjs'), 'utf8');

  // Static checks
  assert.match(mainMjs, /const\s+SERVER_API_REVISION\s*=\s*19\s*;/);
  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*19\s*;/);
  assert.match(appJs, /const\s+WORKSPACE_URIS_TIMEOUT_MS\s*=\s*3500\s*;/);
  assert.match(hookSrc, /const\s+DIRECTIVE_VERSION\s*=\s*19\s*;/);
  assert.equal(/\bexecFileSync\b/.test(mainMjs), false, 'main.mjs must never use execFileSync');
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);
  assert.match(appJs, /\[elToast,\s*elSettingsToast\]/);
  assert.match(cssSrc, /\.o2-time\s*\{[^}]*color:\s*var\(--pt-dim\);/);
  assert.match(cssSrc, /\.board-init-error-card\s*\{/);
  assert.match(cssSrc, /:root\[data-theme="light"\]\s+\.board-init-error-card\s*\{/);
  assert.match(cssSrc, /@media\s*\(max-width:\s*360px\)/);

  // VM harness for readInitialWorkspaceUrisWithTimeout, renderBoardInitErrorCard, refreshBoard, applyLocale, bindOverviewEvents
  const readWsFn = extractFunctionSource(appJs, 'readInitialWorkspaceUrisWithTimeout');
  const clearErrFn = extractFunctionSource(appJs, 'clearBoardInitErrorCard');
  const renderErrFn = extractFunctionSource(appJs, 'renderBoardInitErrorCard');
  const refreshFn = extractFunctionSource(appJs, 'refreshBoard');
  const applyLocaleFn = extractFunctionSource(appJs, 'applyLocale');
  const bindOverviewFn = extractFunctionSource(appJs, 'bindOverviewEvents');

  function makeFakeElement(id = '') {
    const listeners = new Map();
    const classes = new Set();
    const el = {
      id,
      hidden: false,
      disabled: false,
      textContent: '',
      title: '',
      innerHTML: '',
      placeholder: '',
      value: '',
      dataset: {},
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (name, force) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) classes.add(name);
          else classes.delete(name);
        },
        contains: (name) => classes.has(name),
      },
      setAttribute: () => {},
      removeAttribute: () => {},
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchClick: (target = el) => {
        for (const fn of listeners.get('click') || []) {
          fn({ target, stopPropagation: () => {} });
        }
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: (sel) => (el.dataset?.action && (sel === 'button[data-action]' || sel === '[data-action]')) ? el : null,
    };
    return el;
  }

  const domMap = new Map();
  for (const id of [
    'threads-cards',
    'panel-title',
    'goal-kicker-text',
    'goal-title',
    'lbl-tab-threads',
    'lbl-tab-library',
    'lbl-tab-archived',
    'lbl-new',
    'btn-bind',
    'lbl-sort',
    'lbl-drawer-title',
    'btn-close-drawer',
    'lbl-f-title',
    'f-title',
    'lbl-f-branch',
    'lbl-f-model',
    'lbl-f-prompt',
    'f-prompt',
    'btn-submit-dispatch',
    'btn-cancel-dispatch',
    'lbl-lib-mem',
    'btn-save-mem',
    'btn-reload-mem',
    'lbl-lib-wt',
    'lbl-back',
    'btn-sync-coord',
    'btn-archive-cur',
    'btn-popout-cur',
    'dispatch-drawer',
    'thread-screen',
    'board-screen',
    'settings-screen',
    'chat-input',
    'live-pill',
    'live-label',
  ]) {
    domMap.set(id, makeFakeElement(id));
  }

  let activeTimerId = 1;
  const activeTimers = new Map();
  let clearTimeoutCalls = 0;

  let fetchResponder = async () => ({ data: { error: 'sync_failed', message: 'LS offline', locale: 'zh-CN' } });
  let renderBoardCalls = 0;

  const sandbox = {
    URLSearchParams,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Promise,
    JSON,
    Error,
    setTimeout: (fn, ms) => {
      const id = activeTimerId++;
      const handle = globalThis.setTimeout(() => {
        activeTimers.delete(id);
        fn();
      }, ms);
      activeTimers.set(id, handle);
      return id;
    },
    clearTimeout: (id) => {
      clearTimeoutCalls++;
      const handle = activeTimers.get(id);
      if (handle) {
        globalThis.clearTimeout(handle);
        activeTimers.delete(id);
      }
    },
    document: {
      documentElement: { lang: 'en' },
      hidden: false,
      getElementById: (id) => domMap.get(id) || null,
    },
    window: { innerWidth: 400, innerHeight: 800 },
    __fetchJson: (...args) => fetchResponder(...args),
    __setFetchResponder: (fn) => {
      fetchResponder = fn;
    },
    __onRenderBoard: () => {
      renderBoardCalls++;
    },
    __getRenderBoardCalls: () => renderBoardCalls,
    __getClearTimeoutCalls: () => clearTimeoutCalls,
    __getActiveTimerCount: () => activeTimers.size,
  };

  vm.runInNewContext(
    `
    const WORKSPACE_URIS_TIMEOUT_MS = 3500;
    const API_READ_TIMEOUT_MS = 10000;
    const BOARD_POLL_WHILE_THREAD_OPEN_MS = 10000;
    ${extractI18nSource(appJs)}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    let workspace = '';
    let activeScopeKey = null;
    let scopeEpoch = 0;
    let lastSnapScopeEpoch = -1;
    let hostProjectId = '';
    let lastSnap = null;
    let isLiveOk = true;
    let currentTab = 'threads';
    let sortMode = 'priority';
    let openThreadId = '';
    let settingsScreenOpen = false;
    const SETTINGS_AUTO_REFRESH_MIN_MS = 15000;
    let loadedSettingsData = null;
    let settingsNeedsRefresh = false;
    let settingsDirtyByUser = false;
    let lastSettingsAutoLoadAt = 0;
    let boardRefreshInFlight = false;
    let boardRefreshQueuedForce = false;
    let lastBoardRefreshAt = 0;
    let boardInitErrorActive = false;
    let boardInitErrorMessage = '';
    let memoryActiveView = 'index';
    let memoryActiveTopicId = '';
    let memoryActiveTopicData = null;
    let memorySnapshot = null;
    let memoryImeComposing = false;
    let lastMemoryTopicsKey = '';
    let modelMenuOpen = false;
    let slashMenuOpen = false;
    let openThreadObj = null;
    let openThreadEpochRetryCount = 0;
    let lastThreadStamp = '';
    let lastRenderedItems = null;
    let lastCoordinatorTurnStamp = '';
    let lastBoardKey = '';
    let lastHasGitRepo = null;
    let manualPopoutConvId = '';
    let activeModalCtx = null;
    let deferredDecisionsList = null;
    let lastDecisionsRenderKey = '';
    let decisionsPanelCollapsed = false;
    const expandedCustomDecisionIds = new Set();
    const decisionCustomDrafts = new Map();
    const decisionImeComposingIds = new Set();
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const threadOpenState = new Map();
    const boardToastState = { text: '' };
    const elDrawer = document.getElementById('dispatch-drawer');
    const elThreadScreen = document.getElementById('thread-screen');
    const elBoardScreen = document.getElementById('board-screen');
    const elSettingsScreen = document.getElementById('settings-screen');
    const elChatInput = document.getElementById('chat-input');
    const elBtnMemNewTopic = null;
    const elBtnMemBackIndex = null;
    const elBtnMemDelTopic = null;
    const elMemTopicId = null;
    const elMemTopicTitle = null;
    const elMemTopicKeywords = null;
    const elMemTopicSummary = null;
    const elMemDirtyPill = null;

    const isPanelHidden = () => false;
    const syncHostConversationScope = async () => false;
    const supportsCompactStatePayload = () => true;
    const supportsTopicMemory = () => true;
    const supportsBatchArchiveWorktrees = () => false;
    const supportsMigrationTransitionNotice = () => false;
    const getHostConvId = () => '';
    const getArchivableWorktreeThreads = () => [];
    const buildScopePayload = (extra = {}) => ({ workspace, ...extra });
    const fetchJsonWithTimeout = (...args) => __fetchJson(...args);
    const inspectServerInfo = () => {};
    const clearExpiredToastOnRecovery = () => {};
    const updateCoordinatorControls = () => {};
    const syncSendButtonState = () => {};
    const syncSettingsUpdateDot = () => {};
    const isSettingsDraftDirty = () => false;
    const loadSettingsData = () => {};
    const setMemoryDirty = () => {};
    const closePtModal = () => {};
    const clearToast = () => {};
    let loadMemoryCalls = 0;
    const loadMemory = () => { loadMemoryCalls++; };
    const resetScopeCalls = [];
    const resetScopeOnWorkspaceChange = (nextWs) => {
      const cleanNext = String(nextWs || '');
      if (cleanNext === workspace) return false;
      resetScopeCalls.push(cleanNext);
      workspace = cleanNext;
      scopeEpoch += 1;
      lastSnapScopeEpoch = -1;
      clearBoardInitErrorCard();
      return true;
    };
    const abortOpenThreadRequest = () => {};
    const closeModelMenu = () => {};
    const setLiveStatus = (ok) => { isLiveOk = ok; };
    const renderBoard = (snap) => {
      __onRenderBoard();
      lastSnap = snap;
      boardInitErrorActive = false;
      boardInitErrorMessage = '';
      const cardsEl = document.getElementById('threads-cards');
      if (cardsEl?.dataset?.initError === '1') delete cardsEl.dataset.initError;
      if (cardsEl) cardsEl.innerHTML = '<div class="ok-board">loaded</div>';
    };

    ${readWsFn}
    ${clearErrFn}
    ${renderErrFn}
    ${bindOverviewFn}
    ${applyLocaleFn}
    ${refreshFn}

    bindOverviewEvents(document.getElementById('threads-cards'));

    this.api = {
      readInitialWorkspaceUrisWithTimeout,
      refreshBoard,
      applyLocale,
      setTestWorkspace: (ws, tab = 'threads') => {
        workspace = String(ws || '');
        currentTab = tab;
        lastSnap = null;
        isLiveOk = true;
        boardInitErrorActive = false;
        boardInitErrorMessage = '';
        resetScopeCalls.length = 0;
        loadMemoryCalls = 0;
      },
      getState: () => ({
        isLiveOk,
        lastSnap,
        boardInitErrorActive,
        boardInitErrorMessage,
        curLocale,
        workspace,
        currentTab,
        resetScopeCalls: [...resetScopeCalls],
        loadMemoryCalls,
      }),
    };
    `,
    sandbox,
  );

  // 1. readInitialWorkspaceUrisWithTimeout: fast resolve + timeout fallback + timer cleanup
  const fastUris = await sandbox.api.readInitialWorkspaceUrisWithTimeout(
    { getWorkspaceUris: async () => ['C:\\fast-repo'] },
    100,
  );
  assert.deepEqual([...fastUris], ['C:\\fast-repo']);
  assert.equal(sandbox.__getActiveTimerCount(), 0);

  const tStart = Date.now();
  const hungUris = await sandbox.api.readInitialWorkspaceUrisWithTimeout(
    { getWorkspaceUris: () => new Promise(() => {}) },
    60,
  );
  assert.deepEqual([...hungUris], []);
  assert.ok(Date.now() - tStart < 500);
  assert.equal(sandbox.__getActiveTimerCount(), 0);

  const clearCallsBeforeReject = sandbox.__getClearTimeoutCalls();
  const lateRejectUris = await sandbox.api.readInitialWorkspaceUrisWithTimeout(
    {
      getWorkspaceUris: () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('late error')), 80);
        }),
    },
    30,
  );
  assert.deepEqual([...lateRejectUris], []);
  assert.ok(sandbox.__getClearTimeoutCalls() > clearCallsBeforeReject);

  // [P2-1] Late-arriving initial URI after timeout recovers workspace, library memory, and board; never overwrites active workspace
  sandbox.__setFetchResponder(async () => ({
    data: {
      locale: 'en',
      scopeKey: 'c:\\late-init-repo',
      threads: [],
      decisions: [],
      serverInfo: { apiRevision: 19, capabilities: ['compact_state_payload'] },
    },
  }));
  sandbox.api.setTestWorkspace('', 'library');
  const beforeLateRenderCount = sandbox.__getRenderBoardCalls();
  const lateFallback = await sandbox.api.readInitialWorkspaceUrisWithTimeout(
    {
      getWorkspaceUris: () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(['C:\\late-init-repo']), 80);
        }),
    },
    30,
  );
  assert.deepEqual([...lateFallback], []);
  await new Promise((r) => setTimeout(r, 120));
  const lateState = sandbox.api.getState();
  assert.equal(lateState.workspace, 'C:\\late-init-repo');
  assert.deepEqual([...lateState.resetScopeCalls], ['C:\\late-init-repo']);
  assert.equal(lateState.loadMemoryCalls, 1);
  assert.ok(sandbox.__getRenderBoardCalls() > beforeLateRenderCount);

  // Must NOT overwrite workspace if another non-empty workspace is already bound
  sandbox.api.setTestWorkspace('C:\\already-active-repo', 'threads');
  await sandbox.api.readInitialWorkspaceUrisWithTimeout(
    {
      getWorkspaceUris: () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(['C:\\stale-late-repo']), 60);
        }),
    },
    25,
  );
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(sandbox.api.getState().workspace, 'C:\\already-active-repo');
  assert.deepEqual([...sandbox.api.getState().resetScopeCalls], []);

  // [thr-252 P2] Real start() + hostWorkspaceEventSeen guard:
  // Timeout -> onWorkspaceChange(['file:///B']) -> onWorkspaceChange([]) -> late getWorkspaceUris() ['file:///A'] must be IGNORED
  const startFn = extractFunctionSource(appJs, 'start');
  const startIntervals = [];
  let emitHostWsChange = null;
  const startSandbox = {
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      const id = globalThis.setInterval(fn, ms);
      startIntervals.push(id);
      return id;
    },
    clearInterval: globalThis.clearInterval,
    window: {
      sidecar: {
        getWorkspaceUris: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(['file:///C:/stale-repo-A']), 140);
          }),
        onWorkspaceChange: (cb) => {
          emitHostWsChange = cb;
        },
        onConversationChange: () => {},
      },
    },
  };
  vm.runInNewContext(
    `
    const WORKSPACE_URIS_TIMEOUT_MS = 50;
    const BOARD_POLL_MS = 60000;
    const CHAT_POLL_MS = 60000;
    const params = new URLSearchParams('');
    let workspace = '';
    let currentTab = 'threads';
    let openThreadId = '';
    let lastSnap = null;
    const resetCalls = [];
    const refreshCalls = [];
    const loadMemCalls = [];
    const applyLocale = () => {};
    const syncHostConversationScope = async () => false;
    const resetScopeOnWorkspaceChange = (nextWs) => {
      const clean = String(nextWs || '');
      if (clean === workspace) return false;
      resetCalls.push(clean);
      workspace = clean;
      return true;
    };
    const loadMemory = () => { loadMemCalls.push(workspace); };
    const refreshBoard = async (force) => { refreshCalls.push({ workspace, force: Boolean(force) }); };
    const normalizeValidConversationId = (x) => String(x || '').trim();
    const readRawSidecarConvId = () => '';
    const resetScopeOnConversationChange = () => {};
    const syncDispatchModelSelectForState = () => {};
    const loadSelectableModels = () => {};
    const loadPluginUpdateStatus = () => {};
    const syncLiveDurationTimer = () => {};
    ${readWsFn}
    ${startFn}
    this.startApi = {
      start,
      getState: () => ({ workspace, resetCalls: [...resetCalls], refreshCalls: [...refreshCalls] }),
    };
    `,
    startSandbox,
  );
  try {
    await startSandbox.startApi.start();
    assert.equal(startSandbox.startApi.getState().workspace, '');
    assert.equal(typeof emitHostWsChange, 'function');
    emitHostWsChange(['file:///C:/repo-B']);
    assert.equal(startSandbox.startApi.getState().workspace, 'file:///C:/repo-B');
    emitHostWsChange([]);
    assert.equal(startSandbox.startApi.getState().workspace, '');
    await new Promise((r) => setTimeout(r, 170));
    const afterStaleResolve = startSandbox.startApi.getState();
    assert.equal(
      afterStaleResolve.workspace,
      '',
      'Late getWorkspaceUris() must NEVER write back stale repo-A after hostWorkspaceEventSeen is true',
    );
    assert.deepEqual([...afterStaleResolve.resetCalls], ['file:///C:/repo-B', '']);
  } finally {
    for (const id of startIntervals) globalThis.clearInterval(id);
  }

  // Reset harness to initial blank error-card state before Section 2 checks
  sandbox.__setFetchResponder(async () => ({
    data: { error: 'sync_failed', message: 'LS offline', locale: 'zh-CN' },
  }));
  sandbox.api.setTestWorkspace('', 'threads');
  renderBoardCalls = 0;

  // 2. Initial blank-state recovery card on error response & zh-CN/zh-TW/en locale switching
  await sandbox.api.refreshBoard(true);
  const cardsEl = domMap.get('threads-cards');
  assert.equal(sandbox.api.getState().isLiveOk, false);
  assert.equal(sandbox.api.getState().boardInitErrorActive, true);
  assert.equal(cardsEl.dataset.initError, '1');
  assert.match(cardsEl.innerHTML, /id="board-init-error-card"/);
  assert.match(cardsEl.innerHTML, /暂未获取到项目看板状态/);
  assert.match(cardsEl.innerHTML, /原因：LS offline/);
  assert.match(cardsEl.innerHTML, /立即重试/);

  sandbox.api.applyLocale('zh-TW');
  assert.match(cardsEl.innerHTML, /暫未取得專案看板狀態/);
  assert.match(cardsEl.innerHTML, /立即重試/);

  sandbox.api.applyLocale('en');
  assert.match(cardsEl.innerHTML, /Unable to load project board/);
  assert.match(cardsEl.innerHTML, /Retry Now/);

  // 3. Network throw on initial load updates card reason, then Retry Now recovers & hides error card
  sandbox.__setFetchResponder(async () => {
    throw new Error('Request timed out after 10s');
  });
  await sandbox.api.refreshBoard(true);
  assert.match(cardsEl.innerHTML, /Reason: Request timed out after 10s/);

  const retryBtn = makeFakeElement('btn-board-init-retry');
  retryBtn.dataset = { action: 'board-init-retry' };
  domMap.set('btn-board-init-retry', retryBtn);
  sandbox.__setFetchResponder(async () => ({
    data: {
      locale: 'zh-CN',
      scopeKey: '/repo-ok',
      threads: [],
      decisions: [],
      serverInfo: { apiRevision: 19, capabilities: ['compact_state_payload'] },
    },
  }));
  cardsEl.dispatchClick(retryBtn);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sandbox.api.getState().isLiveOk, true);
  assert.equal(sandbox.api.getState().boardInitErrorActive, false);
  assert.equal(cardsEl.dataset.initError, undefined);
  assert.equal(cardsEl.innerHTML, '<div class="ok-board">loaded</div>');
  assert.equal(sandbox.__getRenderBoardCalls(), 1);

  // 4. Subsequent reconnect failure after lastSnap exists must NOT replace visible board with init error card
  sandbox.__setFetchResponder(async () => {
    throw new Error('transient drop');
  });
  await sandbox.api.refreshBoard(true);
  assert.equal(sandbox.api.getState().isLiveOk, false);
  assert.equal(sandbox.api.getState().boardInitErrorActive, false);
  assert.equal(cardsEl.innerHTML, '<div class="ok-board">loaded</div>');

  // Verify zero U+00B7 and strict LF on modified files
  for (const [label, src] of [
    ['lib/store.mjs', readFileSync(join(WORKTREE_ROOT, 'lib/store.mjs'), 'utf8')],
    ['mcp/server.mjs', readFileSync(join(WORKTREE_ROOT, 'mcp/server.mjs'), 'utf8')],
    ['sidecars/threads/main.mjs', mainMjs],
    ['sidecars/threads/app.js', appJs],
    ['sidecars/threads/index.html', htmlSrc],
    ['sidecars/threads/theme.css', cssSrc],
    ['tests/issue38-resilience-observability.test.mjs', readFileSync(join(WORKTREE_ROOT, 'tests/issue38-resilience-observability.test.mjs'), 'utf8')],
  ]) {
    assert.equal(src.includes('\u00b7'), false, `${label} must not contain U+00B7`);
  }
  for (const rel of [
    'lib/store.mjs',
    'mcp/server.mjs',
    'sidecars/threads/main.mjs',
    'tests/issue38-resilience-observability.test.mjs',
  ]) {
    assert.equal(
      readFileSync(join(WORKTREE_ROOT, rel)).includes(Buffer.from('\r')),
      false,
      `${rel} must use strict LF`,
    );
  }
});

test('Issue #38 Item 4b: dismissDecision() records dismissedBy & resolvedOptionId/Label across MCP, board option/button, auto-dismiss, and saveRegistry merges', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createTempEnv(t, 'pt-i38-audit-');
  const repoDir = join(tempRoot, 'repo-audit');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);
  const { exePath } = createFakeAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;

  const ls = await startMockLsServer(t, (req, payload, res) => {
    if (req.url.endsWith('/GetConversation')) {
      res.end(
        JSON.stringify({
          conversation: {
            id: payload.conversationId,
            metadata: { projectId: 'proj-audit' },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-audit';

  const reg = loadRegistry({ bypassCache: true });
  reg.coordinators[key] = {
    key,
    conversationId: 'coord-audit-1',
    projectId: 'proj-audit',
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] Audit',
  };
  reg.threads['pt-au-thr-001'] = {
    threadId: 'pt-au-thr-001',
    localId: 'thr-001',
    projectSeq: 1,
    conversationId: 'conv-worker-audit-1',
    coordinatorId: 'coord-audit-1',
    workspaceKey: key,
    projectId: 'proj-audit',
    worktreePath: repoDir,
    branch: 'thread/thr-001-audit',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    git: { exists: true, aheadCount: 1, dirtyCount: 0, merged: false, lastCommit: 'abc1234' },
  };
  saveRegistry(reg);

  const dOpt = addDecision({
    workspacePath: repoDir,
    coordinatorId: 'coord-audit-1',
    title: 'Option dismiss decision',
    options: [
      { id: 'go', label: '立即处理', action: 'send_coordinator' },
      { id: 'hold', label: '暂缓处理', action: 'dismiss' },
    ],
  });
  const dBtn = addDecision({
    workspacePath: repoDir,
    coordinatorId: 'coord-audit-1',
    title: 'Close button dismiss decision',
  });
  const dMcp = addDecision({
    workspacePath: repoDir,
    coordinatorId: 'coord-audit-1',
    title: 'MCP dismiss decision',
  });
  const dDirect = addDecision({
    workspacePath: repoDir,
    coordinatorId: 'coord-audit-1',
    title: 'Legacy direct dismiss decision',
  });

  // 1. Board option dismiss (action: 'dismiss' with optionId='hold')
  const optRes = await executeDecisionAction({
    decisionId: dOpt.id,
    optionId: 'hold',
    action: 'dismiss',
    dismissedBy: 'board_option',
    workspacePath: repoDir,
    coordinatorId: 'coord-audit-1',
  });
  assert.equal(optRes.ok, true);
  assert.equal(optRes.result.decision.dismissedBy, 'board_option');
  assert.equal(optRes.result.decision.resolvedOptionId, 'hold');
  assert.equal(optRes.result.decision.resolvedOptionLabel, '暂缓处理');

  // 2. Board close (x) button dismiss
  const btnRes = await executeDecisionAction({
    decisionId: dBtn.id,
    optionId: 'dismiss',
    label: '忽略',
    action: 'dismiss',
    dismissedBy: 'board_dismiss_btn',
    workspacePath: repoDir,
    coordinatorId: 'coord-audit-1',
  });
  assert.equal(btnRes.ok, true);
  assert.equal(btnRes.result.decision.dismissedBy, 'board_dismiss_btn');
  assert.equal(btnRes.result.decision.resolvedOptionId, 'dismiss');
  assert.equal(btnRes.result.decision.resolvedOptionLabel, '忽略');

  // 3. Auto-decision resolved via send_coordinator records dismissedBy: 'auto_dismiss'
  const autoSendRes = await executeDecisionAction({
    decisionId: 'auto:worktree_merge_ready:pt-au-thr-001',
    action: 'send_coordinator',
    optionId: 'merge_to_target',
    label: 'Merge to target',
    workspacePath: repoDir,
    coordinatorId: 'coord-audit-1',
  });
  assert.equal(autoSendRes.ok, true);
  assert.equal(autoSendRes.autoResult.dismissedBy, 'auto_dismiss');
  assert.equal(autoSendRes.autoResult.resolvedOptionId, 'merge_to_target');

  // 4. Direct dismissDecision backward compatibility
  const directRes = dismissDecision(dDirect.id);
  assert.equal(directRes.ok, true);
  assert.equal(directRes.decision.status, 'dismissed');
  assert.equal(directRes.decision.dismissedBy, 'direct_dismiss');

  // 5. MCP manage_decisions(action="dismiss") persists dismissedBy: 'mcp_dismiss'
  const mcpDismissRes = spawnSync(process.execPath, ['mcp/server.mjs'], {
    cwd: WORKTREE_ROOT,
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-audit',
    },
    input: `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'manage_decisions',
        arguments: {
          action: 'dismiss',
          decisionId: dMcp.id,
          workspacePath: repoDir,
          coordinatorId: 'coord-audit-1',
        },
      },
    })}\n`,
    encoding: 'utf8',
  });
  assert.equal(mcpDismissRes.status, 0, mcpDismissRes.stderr);
  const mcpMsg = JSON.parse(mcpDismissRes.stdout.trim());
  assert.equal(mcpMsg.result.structuredContent.decision.dismissedBy, 'mcp_dismiss');

  // 6. Concurrent stale saveRegistry() preserves audit fields on both explicit & auto decisions
  const staleReg = loadRegistry({ bypassCache: true });
  staleReg.decisions[dOpt.id].dismissedBy = '';
  staleReg.decisions[dOpt.id].resolvedOptionId = '';
  staleReg.decisions[dOpt.id].resolvedOptionLabel = '';
  staleReg.decisions[dOpt.id].updatedAt = '2099-01-01T00:00:00Z';
  delete staleReg.dismissedAutoDecisions['pt-au-thr-001:worktree_merge_ready'].dismissedBy;
  saveRegistry(staleReg);

  const afterMerge = loadRegistry({ bypassCache: true });
  assert.equal(afterMerge.decisions[dOpt.id].dismissedBy, 'board_option');
  assert.equal(afterMerge.decisions[dOpt.id].resolvedOptionId, 'hold');
  assert.equal(afterMerge.decisions[dOpt.id].resolvedOptionLabel, '暂缓处理');
  assert.equal(afterMerge.decisions[dBtn.id].dismissedBy, 'board_dismiss_btn');
  assert.equal(afterMerge.decisions[dMcp.id].dismissedBy, 'mcp_dismiss');
  assert.equal(
    afterMerge.dismissedAutoDecisions['pt-au-thr-001:worktree_merge_ready'].dismissedBy,
    'auto_dismiss',
  );

  // 7. app.js handleDecisionActionTrigger sends dismissedBy='board_dismiss_btn' vs 'board_option'
  const appJs = readFileSync(join(WORKTREE_ROOT, 'sidecars/threads/app.js'), 'utf8');
  assert.match(appJs, /dismissedBy:\s*['"]board_dismiss_btn['"]/);
  assert.match(appJs, /dismissedBy:\s*String\(opt\?\.dismissedBy\s*\|\|\s*['"]['"]\)\.trim\(\)\s*\|\|\s*['"]board_option['"]/);
});

test('Issue #38 Review Regression (P0-1/P0-2/P1-1/P2-2/P2-3): nested repo & symlink/junction containment, malformed file: URI rejection, cross-project coordinator guard, cross-commit auto-decision merge, handleDecisionAction default passthrough, and pure-decision baseDir/path claims', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createTempEnv(t, 'pt-i38-rev-');
  const repoA = join(tempRoot, 'repo-a');
  const repoB = join(tempRoot, 'repo-b');
  const repoC = join(tempRoot, 'repo-c-unreg');
  const repoD = join(tempRoot, 'repo-d-deconly');
  const repoHash = join(tempRoot, 'repo#encoded');
  const nestedRepo = join(repoA, 'nested-subrepo');
  const pkgADir = join(repoA, 'packages');
  const subBDir = join(repoB, 'packages', 'sub');
  const subDDir = join(repoD, 'src', 'sub');
  const nestedSubD = join(repoD, 'packages', 'subpkg');

  initGitRepo(repoA);
  initGitRepo(repoB);
  initGitRepo(repoC);
  initGitRepo(repoD);
  initGitRepo(repoHash);
  initGitRepo(nestedRepo);
  mkdirSync(pkgADir, { recursive: true });
  mkdirSync(subBDir, { recursive: true });
  mkdirSync(subDDir, { recursive: true });
  mkdirSync(nestedSubD, { recursive: true });

  // Secret parent memory inside repoA to verify nested-subrepo degraded snapshot never reads it
  mkdirSync(join(repoA, '.agents', 'rules'), { recursive: true });
  writeFileSync(
    join(repoA, '.agents', 'rules', 'project-memory.md'),
    '# Parent RepoA Secret Memory\n- secret-alpha-only\n',
    'utf8',
  );

  // Windows Junction / POSIX directory symlink inside repoA escaping to repoB subdir & nestedRepo
  const linkToRepoB = join(pkgADir, 'linked-beta');
  const linkToNested = join(pkgADir, 'linked-nested');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(subBDir, linkToRepoB, linkType);
  symlinkSync(nestedRepo, linkToNested, linkType);

  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  const keyC = normalizeKey(repoC);
  const keyD = normalizeKey(repoD);
  const keyHash = normalizeKey(repoHash);
  const keyNested = normalizeKey(nestedRepo);
  const keyDSub = normalizeKey(nestedSubD);

  const ls = await startMockLsServer(t, (req, payload, res) => {
    if (req.url.endsWith('/GetConversation')) {
      res.end(
        JSON.stringify({
          conversation: {
            id: payload.conversationId,
            metadata: { projectId: 'proj-alpha' },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  const { exePath } = createFakeAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-rev';

  const reg = loadRegistry({ bypassCache: true });
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'coord-rev-alpha',
    retiredCoordinatorIds: ['coord-rev-alpha-retired'],
    projectId: 'proj-alpha',
    projectName: 'Alpha Review Project',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] Alpha',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'coord-rev-beta',
    projectId: 'proj-beta',
    projectName: 'Beta Review Project',
    workspacePath: repoB,
    repoRoot: repoB,
    title: '[Coordinator] Beta',
  };
  reg.coordinators[keyHash] = {
    key: keyHash,
    conversationId: 'coord-rev-hash',
    projectId: 'proj-hash',
    projectName: 'Encoded Hash Project',
    workspacePath: repoHash,
    repoRoot: repoHash,
    title: '[Coordinator] Encoded Hash',
  };
  reg.threads['pt-rev-a1'] = {
    threadId: 'pt-rev-a1',
    localId: 'thr-001',
    projectSeq: 1,
    conversationId: 'conv-rev-worker-a1',
    coordinatorId: 'coord-rev-alpha',
    workspaceKey: keyA,
    projectId: 'proj-alpha',
    worktreePath: repoA,
    repoRoot: repoA,
    branch: 'thread/thr-001-a1',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    git: { exists: true, aheadCount: 1, dirtyCount: 0, merged: false, lastCommit: 'c-a1' },
  };
  saveRegistry(reg);

  const decAlpha = addDecision({
    workspacePath: repoA,
    coordinatorId: 'coord-rev-alpha',
    title: 'Alpha secret decision',
    options: [
      { id: 'go', label: 'Proceed', action: 'send_coordinator' },
      { id: 'hold', label: 'Hold', action: 'dismiss' },
    ],
  });
  const decBeta = addDecision({
    workspacePath: repoB,
    coordinatorId: 'coord-rev-beta',
    title: 'Beta secret decision',
  });
  // Decision-only scope for P2-3
  const regOnlyDec = loadRegistry({ bypassCache: true });
  regOnlyDec.decisions['dec-901'] = {
    id: 'dec-901',
    workspaceKey: keyD,
    projectId: 'proj-delta',
    title: 'Root D decision only',
    status: 'pending',
    createdAt: '2026-11-30T10:00:00Z',
    updatedAt: '2026-11-30T10:00:00Z',
    options: [],
  };
  regOnlyDec.decisions['dec-902'] = {
    id: 'dec-902',
    workspaceKey: keyDSub,
    projectId: 'proj-delta-sub',
    title: 'Nested subpkg decision only',
    status: 'pending',
    createdAt: '2026-11-30T10:01:00Z',
    updatedAt: '2026-11-30T10:01:00Z',
    options: [],
  };
  saveRegistry(regOnlyDec);

  // 1. [P0-1] buildCachedStateSnapshot(): nested subrepo isolation, retired/conflict fail-closed, no cross-key projectId coordinator binding
  const nestedSnap = buildCachedStateSnapshot({ workspacePath: nestedRepo });
  assert.equal(nestedSnap.degraded, true);
  assert.equal(nestedSnap.scopeKey, keyNested, 'Nested git repo must resolve its own scopeKey, never parent repoA');
  assert.equal(nestedSnap.coordinator, null, 'Nested repo must not inherit parent repoA coordinator');
  assert.deepEqual(nestedSnap.threads, []);
  assert.deepEqual(nestedSnap.decisions, []);
  assert.equal(nestedSnap.watchdog?.hasProjectOverride, false);
  assert.equal(nestedSnap.watchdog?.stalledCount, 0);
  assert.equal(nestedSnap.memory.content, '', 'Nested repo must not leak parent repoA project-memory.md');

  const retiredSnap = buildCachedStateSnapshot({
    workspacePath: repoA,
    coordinatorId: 'coord-rev-alpha-retired',
  });
  assert.equal(retiredSnap.scopeKey, '', 'Retired coordinator must fail closed to empty scope');
  assert.equal(retiredSnap.coordinator, null);
  assert.deepEqual(retiredSnap.threads, []);
  assert.deepEqual(retiredSnap.decisions, []);
  assert.equal(retiredSnap.watchdog, null);
  assert.equal(retiredSnap.memory.content, '');

  const conflictCoordSnap = buildCachedStateSnapshot({
    workspacePath: repoA,
    coordinatorId: 'coord-rev-beta',
  });
  assert.equal(conflictCoordSnap.scopeKey, '', 'Cross-project coordinatorId must fail closed');
  assert.equal(conflictCoordSnap.coordinator, null);
  assert.deepEqual(conflictCoordSnap.decisions, []);

  const conflictProjSnap = buildCachedStateSnapshot({
    workspacePath: repoA,
    projectId: 'proj-beta',
  });
  assert.equal(conflictProjSnap.scopeKey, '', 'Cross-project projectId must fail closed');
  assert.deepEqual(conflictProjSnap.threads, []);

  const unregSameProjSnap = buildCachedStateSnapshot({
    workspacePath: repoC,
    projectId: 'proj-beta',
  });
  assert.equal(unregSameProjSnap.scopeKey, keyC);
  assert.equal(
    unregSameProjSnap.coordinator,
    null,
    'Filesystem scopeKey must never bind coordinator from another key via projectId fallback',
  );
  assert.deepEqual(unregSameProjSnap.decisions, []);

  // 2. [P0-2] resolveFastKnownDecisionScopeSync(): reject symlink/junction escapes and malformed/relative file: URIs
  assert.equal(
    resolveFastKnownDecisionScopeSync({ workspacePath: linkToRepoB }),
    null,
    'Junction escaping repoA -> repoB/packages/sub must fail physical containment and return null',
  );
  assert.equal(
    resolveFastKnownDecisionScopeSync({ workspacePath: pathToFileURL(linkToRepoB).href }),
    null,
    'file:// URI to escaping junction must fail physical containment',
  );
  assert.equal(
    resolveFastKnownDecisionScopeSync({ workspacePath: linkToNested }),
    null,
    'Junction pointing to nested-subrepo must fail physical nested-.git walk',
  );
  const linkWithAlphaCoordSnap = buildCachedStateSnapshot({
    workspacePath: linkToRepoB,
    coordinatorId: 'coord-rev-alpha',
  });
  assert.equal(linkWithAlphaCoordSnap.scopeKey, '', 'Escaping symlink + repoA coordinator must fail closed');
  assert.deepEqual(linkWithAlphaCoordSnap.decisions, []);

  const linkDirectSnap = buildCachedStateSnapshot({ workspacePath: linkToRepoB });
  assert.equal(linkDirectSnap.scopeKey, keyB, 'Degraded snapshot for escaping junction resolves physical repoB, never repoA');
  assert.equal(linkDirectSnap.decisions.some((d) => d.id === decAlpha.id), false);

  const rawRepoAUrl = pathToFileURL(repoA).href;
  const encodedHashUri = pathToFileURL(repoHash).href;
  assert.equal(encodedHashUri.includes('%23') && !encodedHashUri.includes('#'), true);
  assert.equal(
    resolveFastKnownDecisionScopeSync({ workspacePath: encodedHashUri })?.scopeKey,
    keyHash,
    'Percent-encoded %23 in valid file: URI must succeed cleanly',
  );
  assert.equal(
    buildCachedStateSnapshot({ workspacePath: encodedHashUri }).scopeKey,
    keyHash,
  );

  for (const badInput of [
    'file://relative-host/sub',
    'file:sub',
    'file:///C:/repo/%ZZ',
    'file:///C:/repo/%00bad',
    `${rawRepoAUrl}?foo=bar`,
    `${rawRepoAUrl}#frag`,
    `${rawRepoAUrl}?sub=1#frag`,
    `${encodedHashUri}?extra=1`,
    `${repoA}\nbad`,
    'relative/subdir',
    './nested',
  ]) {
    assert.equal(
      resolveFastKnownDecisionScopeSync({ workspacePath: badInput }),
      null,
      `Malformed/relative/query-or-hash input ${JSON.stringify(badInput)} must fail closed`,
    );
    const badSnap = buildCachedStateSnapshot({ workspacePath: badInput });
    assert.equal(badSnap.scopeKey, '', `Cached snapshot for bad input ${JSON.stringify(badInput)} must be empty`);
    assert.equal(badSnap.coordinator, null);
    assert.deepEqual(badSnap.threads, []);
    assert.deepEqual(badSnap.decisions, []);
  }

  // 3. [P1-1] saveRegistry(): dismissedAutoDecisions must NOT merge stale audit fields across different lastCommit
  const staleCommitReg = loadRegistry({ bypassCache: true });
  staleCommitReg.dismissedAutoDecisions['pt-rev-a1:worktree_merge_ready'] = {
    key: 'pt-rev-a1:worktree_merge_ready',
    workspaceKey: keyA,
    threadId: 'pt-rev-a1',
    autoKind: 'worktree_merge_ready',
    lastCommit: 'commit-111',
    dismissedAt: '2026-11-30T09:00:00.000Z',
    dismissedBy: 'auto_dismiss',
    resolution: 'custom_reply',
    customMessage: 'stale reply for commit-111',
    resolvedOptionId: 'opt-old',
    resolvedOptionLabel: 'Old Reply',
  };
  saveRegistry(staleCommitReg);

  // Newer entry for commit-222 is pure dismiss without resolution/customMessage/resolvedOptionId
  const newCommitReg = loadRegistry({ bypassCache: true });
  newCommitReg.dismissedAutoDecisions['pt-rev-a1:worktree_merge_ready'] = {
    key: 'pt-rev-a1:worktree_merge_ready',
    workspaceKey: keyA,
    threadId: 'pt-rev-a1',
    autoKind: 'worktree_merge_ready',
    lastCommit: 'commit-222',
    dismissedAt: '2026-11-30T10:00:00.000Z',
    dismissedBy: 'mcp_dismiss',
  };
  saveRegistry(newCommitReg);

  const afterDiffCommit = loadRegistry({ bypassCache: true }).dismissedAutoDecisions['pt-rev-a1:worktree_merge_ready'];
  assert.equal(afterDiffCommit.lastCommit, 'commit-222');
  assert.equal(afterDiffCommit.dismissedBy, 'mcp_dismiss');
  assert.equal(afterDiffCommit.resolution, undefined, 'Must not inherit old resolution across lastCommit');
  assert.equal(afterDiffCommit.customMessage, undefined, 'Must not inherit old customMessage across lastCommit');
  assert.equal(afterDiffCommit.resolvedOptionId, undefined);
  assert.equal(afterDiffCommit.resolvedOptionLabel, undefined);

  // Same lastCommit MUST still backfill missing audit fields
  const sameCommitNewer = loadRegistry({ bypassCache: true });
  sameCommitNewer.dismissedAutoDecisions['pt-rev-a1:worktree_merge_ready'].resolvedOptionId = 'opt-222';
  saveRegistry(sameCommitNewer);
  const sameCommitMissingField = loadRegistry({ bypassCache: true });
  delete sameCommitMissingField.dismissedAutoDecisions['pt-rev-a1:worktree_merge_ready'].resolvedOptionId;
  sameCommitMissingField.dismissedAutoDecisions['pt-rev-a1:worktree_merge_ready'].dismissedAt =
    '2026-11-30T11:00:00.000Z';
  saveRegistry(sameCommitMissingField);
  assert.equal(
    loadRegistry({ bypassCache: true }).dismissedAutoDecisions['pt-rev-a1:worktree_merge_ready'].resolvedOptionId,
    'opt-222',
    'Same lastCommit should preserve audit field backfill',
  );

  // 4. [P2-3] Pure-decision branch baseDir prefers normKey over subdir, and hasOtherScopePathClaim blocks overlapping decisions scope
  resetStorePerfCaches();
  const fastOnlyDecSubdir = resolveFastKnownDecisionScopeSync({
    workspaceKey: keyD,
    workspacePath: subDDir,
  });
  assert.equal(fastOnlyDecSubdir?.scopeKey, keyD);
  assert.equal(fastOnlyDecSubdir?.baseDir, keyD, 'Pure decision branch baseDir must prefer root normKey over subdir cleanWsPath');
  assert.equal(normalizeKey(fastOnlyDecSubdir?.info?.workspacePath), normalizeKey(subDDir));
  assert.equal(
    resolveFastKnownDecisionScopeSync({
      workspaceKey: keyD,
      workspacePath: nestedSubD,
    }),
    null,
    'hasOtherScopePathClaim() must inspect decisions workspaceKey and fail closed on overlap',
  );

  // 5. [P2-2] handleDecisionAction() in main.mjs must not infer dismissedBy prematurely when action is omitted
  const shimPath = join(tempRoot, 'sdk-shim-action.mjs');
  writeFileSync(
    shimPath,
    `export class Response {
  constructor(body, init = {}) { this.body = body; this.status = init.status || 200; this.headers = init.headers || {}; }
}
export class SidecarApp {
  constructor() { globalThis.__PT_ROUTES = []; }
  page() {}
  api(path, handler, method) { globalThis.__PT_ROUTES.push({ path, handler, method }); }
  run() {}
}
`,
    'utf8',
  );
  const hookLoaderPath = join(tempRoot, 'loader-action.mjs');
  writeFileSync(
    hookLoaderPath,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(shimPath)}).href, shortCircuit: true };
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );
  const actionDriverPath = join(tempRoot, 'driver-action.mjs');
  const mainHref = pathToFileURL(join(WORKTREE_ROOT, 'sidecars/threads/main.mjs')).href;
  writeFileSync(
    actionDriverPath,
    `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(hookLoaderPath)}).href);
await import(${JSON.stringify(mainHref)});
const postAction = globalThis.__PT_ROUTES.find((r) => r.path === '/api/decision_action' && r.method === 'POST').handler;
const sendRes = await postAction({
  decisionId: ${JSON.stringify(decAlpha.id)},
  optionId: 'go',
  workspacePath: ${JSON.stringify(repoA)},
  coordinatorId: 'coord-rev-alpha',
});
const autoDismissRes = await postAction({
  decisionId: 'pt-rev-a1:worktree_merge_ready',
  workspacePath: ${JSON.stringify(repoA)},
  coordinatorId: 'coord-rev-alpha',
});
process.stdout.write(JSON.stringify({ sendRes, autoDismissRes }));
`,
    'utf8',
  );
  const childOut = execFileSync(process.execPath, [actionDriverPath], {
    cwd: WORKTREE_ROOT,
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_AGENTAPI_EXE: exePath,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-rev',
    },
    encoding: 'utf8',
  });
  const parsedActionOut = JSON.parse(childOut.trim());
  assert.equal(parsedActionOut.sendRes.ok, true);
  assert.equal(parsedActionOut.sendRes.action, 'send_coordinator');
  assert.equal(
    parsedActionOut.sendRes.decision.dismissedBy || '',
    '',
    'send_coordinator option without explicit action must NOT receive dismissedBy',
  );
  assert.equal(parsedActionOut.autoDismissRes.ok, true);
  assert.equal(parsedActionOut.autoDismissRes.action, 'dismiss');
  assert.equal(
    parsedActionOut.autoDismissRes.result.dismissedBy,
    'board_dismiss_btn',
    'Omitted action auto-dismiss delegates dismissedBy fallback cleanly to executeDecisionAction',
  );
});

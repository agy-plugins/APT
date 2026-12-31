import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  CURRENT_SCHEMA_VERSION,
  closeStoreDb,
  getDbPerfStats,
  openStoreDb,
  queryTasksByKeys,
  queryThreadById,
  resetDbPerfStats,
} from '../lib/db.mjs';
import { resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  appendDeterministicDossierTimelineEvent,
  archiveThread,
  buildCachedStateSnapshot,
  dispatchThread,
  executeTaskDossierAction,
  finalizeTaskDossierRefreshThread,
  getTaskDossierForScope,
  initCoordinator,
  manageTasks,
  normalizeKey,
  probeTaskDossierRefreshThread,
  resetRepoInfoCache,
  resetStorePerfCaches,
  saveSettings,
  syncCompletionToCoordinator,
  syncThreads,
} from '../lib/store.mjs';
import {
  buildCompactTaskSummary,
  cloneTaskRecord,
  computeArchivedTasksDigest,
  computeDossierContentSha256,
  DOSSIER_BEGIN_MARKER,
  DOSSIER_END_MARKER,
  evaluateDossierHashChain,
  normalizeDossierWriteLedger,
  normalizeTaskRecord,
  replayDossierLedgerOntoCandidate,
  resolveAndApplyBackgroundDossierCandidate,
  resolveTaskDossierDraftPath,
  verifyReplayedDossierCandidate,
} from '../lib/tasks.mjs';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOK_HANDLER_PATH = join(WORKTREE_ROOT, 'scripts', 'hook-handler.mjs');
const MAIN_MJS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'main.mjs');
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');

function createTempEnv(t, prefix = 'pt-dossier-chain-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'APT_PLUGIN_ROOT',
    'PROJECT_THREADS_PLUGIN_ROOT',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.APT_PLUGIN_ROOT;
  delete process.env.PROJECT_THREADS_PLUGIN_ROOT;
  resetModelConfigCache();
  resetRepoInfoCache();
  resetStorePerfCaches();

  t.after(() => {
    closeStoreDb(stateDir);
    resetModelConfigCache();
    resetRepoInfoCache();
    resetStorePerfCaches();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Chain Replay Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function writeMockAgentApi(tempRoot, sentLogPath) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(sentLogPath)}, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: 'ok' } } }));
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdFile = join(tempRoot, 'mock-agentapi.cmd');
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
    return cmdFile;
  }
  const shFile = join(tempRoot, 'mock-agentapi.sh');
  writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8');
  chmodSync(shFile, 0o755);
  return shFile;
}

function startMockLs(t) {
  let seq = 0;
  const conversations = {};
  const createCalls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const urlPath = String(req.url || '').split('?')[0];
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      res.setHeader('Content-Type', 'application/json');
      if (urlPath.endsWith('/CreateConversation') || urlPath.endsWith('/StartCascade')) {
        seq += 1;
        const cid = `conv-chain-${seq}`;
        conversations[cid] = {
          id: cid,
          state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date().toISOString() },
          annotations: {},
        };
        createCalls.push({ cid, body });
        res.end(JSON.stringify({ cascadeId: cid, conversation: conversations[cid] }));
        return;
      }
      if (urlPath.endsWith('/SendUserCascadeMessage')) {
        const cid = String(body.conversationId || '');
        if (conversations[cid]) conversations[cid].state.runState = 'RUN_STATE_RUNNING';
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (urlPath.endsWith('/GetConversation')) {
        const cid = String(body.conversationId || body.cascadeId || body.id || '');
        const conv = conversations[cid] || null;
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (
        urlPath.endsWith('/UpdateConversation') ||
        urlPath.endsWith('/GetSelectableModels') ||
        urlPath.endsWith('/GetModelConfig')
      ) {
        res.end(JSON.stringify({ models: [], defaultModel: null, ok: true }));
        return;
      }
      if (urlPath.endsWith('/GetCascadeModelConfigData')) {
        res.end(JSON.stringify({ clientModelConfigs: [] }));
        return;
      }
      if (urlPath.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.end(JSON.stringify({ generatorMetadata: [] }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.on('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      t.after(() => {
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // ignore
        }
      });
      resolvePromise({
        address: `127.0.0.1:${addr.port}`,
        conversations,
        createCalls,
      });
    });
  });
}

function writeTranscriptLogs(appDataDir, convId, steps) {
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const jsonl = steps.map((s) => `${JSON.stringify(s)}\n`).join('');
  writeFileSync(join(logsDir, 'transcript.jsonl'), jsonl, 'utf8');
  writeFileSync(join(logsDir, 'transcript_full.jsonl'), jsonl, 'utf8');
  return join(logsDir, 'transcript.jsonl');
}

function runHook(eventName, payload, env) {
  const res = spawnSync(process.execPath, [HOOK_HANDLER_PATH, eventName], {
    cwd: WORKTREE_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      },
      { tempRoot: env.tempRoot },
    ),
    input: JSON.stringify({ hookEventName: eventName, ...payload }),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `hook-handler ${eventName} failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim() || '{}');
}

async function startSidecarHttpServer(
  t,
  { tempRoot, geminiDir, appDataDir, lsAddress, extraEnv = {} } = {},
) {
  const sdkStub = join(tempRoot, 'sdk-http-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response {
  constructor(body, init = {}) {
    this.body = body;
    this.init = init;
  }
}
export class SidecarApp {
  constructor() {
    this.pages = [];
    this.routes = [];
    globalThis.__PT_PAGES = this.pages;
    globalThis.__PT_ROUTES = this.routes;
  }
  page(path, handler) {
    this.pages.push({ path, handler });
  }
  api(path, handler, method) {
    this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() });
  }
  run() {}
  start() {}
}
`,
    'utf8',
  );

  const loader = join(tempRoot, 'sdk-http-loader.mjs');
  writeFileSync(
    loader,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );

  const driver = join(tempRoot, 'sidecar-http-driver.mjs');
  writeFileSync(
    driver,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(pathToFileURL(${JSON.stringify(loader)}).href);
await import(pathToFileURL(${JSON.stringify(MAIN_MJS_PATH)}).href);

const routes = globalThis.__PT_ROUTES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  const samePathRoutes = routes.filter((r) => r.path === u.pathname);
  if (samePathRoutes.length === 0) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 404, error: 'Not Found' }));
    return;
  }
  const route = samePathRoutes.find((r) => r.method === method);
  if (!route) {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 405, error: 'Method Not Allowed' }));
    return;
  }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) {
      try {
        data = { ...data, ...JSON.parse(raw) };
      } catch {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, statusCode: 400, error: 'Invalid JSON' }));
        return;
      }
    }
  }
  const out = await route.handler(data);
  res.statusCode = Number(out?.statusCode) || (out?.ok === false ? 400 : 200);
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(out));
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write('READY ' + addr.port + '\\n');
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.stdin.resume();
process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
    'utf8',
  );

  const child = spawn(process.execPath, [driver], {
    cwd: WORKTREE_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'test-chain-csrf',
        PROJECT_THREADS_PLUGIN_ROOT: WORKTREE_ROOT,
        ...extraEnv,
      },
      { tempRoot },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  t.after(() => {
    try {
      child.stdin.end();
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  });

  const port = await new Promise((resolvePromise, rejectPromise) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => rejectPromise(new Error(`Sidecar timeout: ${err}`)), 8000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const m = out.match(/READY (\d+)/);
      if (m) {
        clearTimeout(timer);
        resolvePromise(Number(m[1]));
      }
    });
    child.stderr.on('data', (chunk) => {
      err += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectPromise(new Error(`Sidecar exited early (${code}): ${err}`));
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    async request(pathAndQuery, { method = 'GET', body = undefined } = {}) {
      const headers = {};
      let rawBody;
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        rawBody = typeof body === 'string' ? body : JSON.stringify(body);
      }
      const res = await fetch(`${baseUrl}${pathAndQuery}`, { method, headers, body: rawBody });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, text, json };
    },
  };
}

test('Static invariants (#79): schema v2, API rev 38, directive v25, strict LF, and zero U+00B7', () => {
  assert.equal(CURRENT_SCHEMA_VERSION, 2);
  const mainSrc = readFileSync(MAIN_MJS_PATH, 'utf8');
  const appSrc = readFileSync(APP_JS_PATH, 'utf8');
  const hookSrc = readFileSync(HOOK_HANDLER_PATH, 'utf8');
  assert.match(mainSrc, /const\s+SERVER_API_REVISION\s*=\s*52\s*;/);
  assert.match(appSrc, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*52\s*;/);
  assert.match(hookSrc, /const\s+DIRECTIVE_VERSION\s*=\s*28\s*;/);

  for (const rel of [
    'lib/tasks.mjs',
    'lib/db.mjs',
    'lib/store.mjs',
    'scripts/hook-handler.mjs',
    'sidecars/threads/main.mjs',
    'tests/task-dossier-hash-chain-replay.test.mjs',
  ]) {
    const raw = readFileSync(join(WORKTREE_ROOT, rel));
    assert.equal(raw.includes(Buffer.from('\r')), false, `${rel} must use strict LF`);
    assert.equal(raw.toString('utf8').includes('\u00b7'), false, `${rel} must have zero U+00B7`);
  }
});

test('Unit (#79): normalizeDossierWriteLedger, normalizeTaskRecord/cloneTaskRecord, evaluateDossierHashChain & replayDossierLedgerOntoCandidate', () => {
  const h0 = computeDossierContentSha256('h0');
  const h1 = computeDossierContentSha256('h1');
  const h2 = computeDossierContentSha256('h2');
  const h3 = computeDossierContentSha256('h3');
  const hExt = computeDossierContentSha256('hExt');

  // Empty & corrupt ledger handling (zero bloat when empty)
  assert.deepEqual(normalizeDossierWriteLedger(null), []);
  assert.deepEqual(normalizeDossierWriteLedger('bad'), []);
  const normEmpty = normalizeTaskRecord({ taskKey: 'pt-x-tsk-001', dossierWriteLedger: [] });
  assert.equal('dossierWriteLedger' in normEmpty, false);
  const cloneEmpty = cloneTaskRecord({ taskKey: 'pt-x-tsk-001', threadIds: [], dossierWriteLedger: [] });
  assert.equal('dossierWriteLedger' in cloneEmpty, false);

  // Bounding to 32 entries & filtering invalid items
  const raw35 = Array.from({ length: 35 }, (_, idx) => ({
    seq: idx + 1,
    beforeHash: idx === 0 ? '' : computeDossierContentSha256(`s${idx - 1}`),
    afterHash: computeDossierContentSha256(`s${idx}`),
    kind: 'timeline_sync',
    eventKind: 'thread_completed',
    entryLine: `- [2026-12-08] item ${idx}`,
    ts: '2026-12-08T00:00:00Z',
  }));
  raw35.push({ beforeHash: 'invalid', afterHash: h1, kind: 'timeline_sync' });
  const bounded = normalizeDossierWriteLedger(raw35);
  assert.equal(bounded.length, 32);
  assert.equal(bounded[0].seq, 4);
  assert.equal(bounded[31].seq, 35);
  assert.equal('threadId' in bounded[0], false);
  const normThreadApply = normalizeDossierWriteLedger([
    { beforeHash: h0, afterHash: h1, kind: 'bg_refresh_apply', threadId: 'thr-bg-999', ts: '2026-12-08T00:00:00Z' },
  ]);
  assert.equal(normThreadApply[0].threadId, 'thr-bg-999');

  const normWithLedger = normalizeTaskRecord({ taskKey: 'pt-x-tsk-002', dossierWriteLedger: bounded });
  assert.equal(normWithLedger.dossierWriteLedger.length, 32);
  const clonedWithLedger = cloneTaskRecord(normWithLedger);
  clonedWithLedger.dossierWriteLedger[0].entryLine = 'mutated';
  assert.notEqual(normWithLedger.dossierWriteLedger[0].entryLine, 'mutated');

  // Hash-chain evaluation cases
  assert.equal(
    evaluateDossierHashChain({ ledger: [], expectedBaseSha256: h0, currentSha256: h0 }).kind,
    'exact',
  );

  // Pre-refresh todo cycle [h0 -> h1 (todo_edit), h1 -> h0 (todo_edit)] followed by [h0 -> h2 (timeline_sync)]
  // Maximizing startIdx picks the post-cycle suffix [h0 -> h2] cleanly!
  const cycleLedger = [
    { seq: 1, beforeHash: h0, afterHash: h1, kind: 'todo_edit', ts: '2026-12-08T01:00:00Z' },
    { seq: 2, beforeHash: h1, afterHash: h0, kind: 'todo_edit', ts: '2026-12-08T01:01:00Z' },
    {
      seq: 3,
      beforeHash: h0,
      afterHash: h2,
      kind: 'timeline_sync',
      eventKind: 'thread_completed',
      entryLine: '- [2026-12-08] `thr-001` completed',
      ts: '2026-12-08T01:02:00Z',
    },
  ];
  const evalCycle = evaluateDossierHashChain({ ledger: cycleLedger, expectedBaseSha256: h0, currentSha256: h2 });
  assert.equal(evalCycle.kind, 'replayable');
  assert.equal(evalCycle.replayHops.length, 1);

  // Non-replayable todo_edit followed by Layer 1 timeline_sync -> blocked with conflictSource='todo_edit'
  const todoPlusL1 = [
    { seq: 1, beforeHash: h0, afterHash: h1, kind: 'todo_edit', ts: '2026-12-08T01:00:00Z' },
    {
      seq: 2,
      beforeHash: h1,
      afterHash: h2,
      kind: 'timeline_sync',
      eventKind: 'thread_completed',
      entryLine: '- [2026-12-08] `thr-002` completed',
      ts: '2026-12-08T01:01:00Z',
    },
  ];
  const evalTodo = evaluateDossierHashChain({ ledger: todoPlusL1, expectedBaseSha256: h0, currentSha256: h2 });
  assert.equal(evalTodo.kind, 'blocked');
  assert.equal(evalTodo.conflictSource, 'todo_edit');

  // Non-replayable coordinator_update followed by Layer 1 -> blocked with conflictSource='coordinator_update'
  const coordPlusL1 = [
    { seq: 1, beforeHash: h0, afterHash: h1, kind: 'coordinator_update', ts: '2026-12-08T01:00:00Z' },
    {
      seq: 2,
      beforeHash: h1,
      afterHash: h2,
      kind: 'doc_attached',
      eventKind: 'doc_attached',
      entryLine: '- [2026-12-08] Linked document: Spec',
      ts: '2026-12-08T01:01:00Z',
    },
  ];
  const evalCoord = evaluateDossierHashChain({ ledger: coordPlusL1, expectedBaseSha256: h0, currentSha256: h2 });
  assert.equal(evalCoord.kind, 'blocked');
  assert.equal(evalCoord.conflictSource, 'coordinator_update');

  // External manual edit first (h0 -> hExt, unrecorded), then Layer 1 (hExt -> h3) -> broken external_manual
  const extPlusL1 = [
    {
      seq: 1,
      beforeHash: hExt,
      afterHash: h3,
      kind: 'timeline_sync',
      eventKind: 'thread_completed',
      entryLine: '- [2026-12-08] `thr-003` completed',
      ts: '2026-12-08T01:01:00Z',
    },
  ];
  const evalBroken = evaluateDossierHashChain({ ledger: extPlusL1, expectedBaseSha256: h0, currentSha256: h3 });
  assert.equal(evalBroken.kind, 'broken');
  assert.equal(evalBroken.conflictSource, 'external_manual');

  // Replay merge: preserves 5-section order, handles missing timeline, deduplicates existing entries & docs
  const aiCandidate = [
    '# [tsk-001] Replay Demo',
    '',
    '## 背景与目标',
    '',
    'AI updated goal.',
    '',
    '## 解决方案',
    '',
    'AI updated architecture.',
    '',
    '```markdown',
    '## 处理经过（时间线）',
    'fenced example heading must be ignored',
    '```',
    '',
    '## 当前待办与路线图',
    '',
    '- [x] Core logic',
    '',
    '## 关联文档与链接',
    '',
    '- **Existing**: `docs/existing.md`',
    '',
  ].join('\n');

  const hops = [
    {
      kind: 'timeline_sync',
      entryLine: '- [2026-12-08] `thr-001` 完成执行（Impl）：完成核心逻辑',
      ts: '2026-12-08T01:00:00Z',
    },
    {
      kind: 'doc_attached',
      entryLine: '- [2026-12-08] 关联文档：设计文档',
      docEntry: { kind: 'doc', label: '设计文档', target: 'docs/design.md' },
      ts: '2026-12-08T01:01:00Z',
    },
    {
      kind: 'doc_attached',
      entryLine: '- [2026-12-08] 关联文档：Existing',
      docEntry: { kind: 'doc', label: 'Existing', target: 'docs/existing.md' },
      ts: '2026-12-08T01:02:00Z',
    },
    {
      kind: 'timeline_sync',
      entryLine: '- [2026-12-08] `thr-001` 已归档并清理 Worktree（Impl）',
      ts: '2026-12-08T01:03:00Z',
    },
  ];
  const merged = replayDossierLedgerOntoCandidate(aiCandidate, hops, { title: 'Replay Demo' });
  const bgPos = merged.indexOf('## 背景与目标');
  const solPos = merged.indexOf('## 解决方案');
  const tlPos = merged.indexOf('\n## 处理经过（时间线）\n');
  const todoPos = merged.indexOf('## 当前待办与路线图');
  const docsPos = merged.indexOf('## 关联文档与链接');
  assert.ok(bgPos >= 0 && bgPos < solPos && solPos < tlPos && tlPos < todoPos && todoPos < docsPos);
  // Newest-first timeline order
  assert.ok(merged.indexOf('已归档并清理 Worktree') < merged.indexOf('关联文档：设计文档'));
  assert.ok(merged.indexOf('关联文档：设计文档') < merged.indexOf('完成执行'));
  // Docs inserted & deduplicated cleanly
  assert.equal((merged.match(/docs\/design\.md/g) || []).length, 1);
  assert.equal((merged.match(/docs\/existing\.md/g) || []).length, 1);
  // Re-running replay is idempotent (zero duplicates)
  assert.equal(replayDossierLedgerOntoCandidate(merged, hops, { title: 'Replay Demo' }), merged);
});

test('Scenario 1 (#79): multi-hop Layer 1 (thread_completed + doc_attached + thread_archived) during requireReview=false applies with 0 conflicts, lossless merge, and 0 full-snapshot I/O', async (t) => {
  const env = createTempEnv(t, 'pt-79-s1-');
  const repoDir = join(env.tempRoot, 'repo-s1');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-s1';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(env.tempRoot, join(env.tempRoot, 'agentapi.log'));

  const coordId = 'conv-coord-s1';
  ls.conversations[coordId] = { id: coordId, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: '主控 S1' });
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'milestone', cooldownMs: 60_000, requireReview: false },
  });

  const db = openStoreDb();
  const scopeKey = normalizeKey(repoDir);
  const taskRes = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: '实现哈希链重放',
  });
  const localId = taskRes.task.localId;
  const taskKey = taskRes.task.taskKey;
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: localId });

  const worker = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: '核心实现线程',
    taskPrompt: 'Implement hash chain',
    createWorktree: true,
    taskId: localId,
  });

  // Start background dossier refresh (requireReview = false)
  const bgStart = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: localId,
  });
  const sideTid = bgStart.backgroundRefresh.threadId;
  const sideCid = bgStart.backgroundRefresh.conversationId;
  const dossierPath = join(repoDir, '.agents', 'tasks', `${localId}.md`);

  // During refresh: Hop 1 (thread_completed), Hop 2 (doc_attached), Hop 3 (thread_archived)
  writeTranscriptLogs(env.appDataDir, worker.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T01:00:00Z', content: 'start' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T01:00:05Z', content: '完成哈希链核心开发与验证', tool_calls: [] },
  ]);
  await syncCompletionToCoordinator({ threadId: worker.threadId, force: false });

  writeFileSync(join(repoDir, 'SPEC.md'), '# Spec\n', 'utf8');
  await manageTasks({
    action: 'attach_doc',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: localId,
    target: 'SPEC.md',
    label: '设计规范',
  });

  ls.conversations[worker.conversationId].state.runState = 'RUN_STATE_IDLE';
  await archiveThread(worker.threadId, {
    workspacePath: repoDir,
    coordinatorId: coordId,
    removeWorktree: true,
    deleteBranch: true,
  });

  const ledgerMid = queryTasksByKeys(db, [taskKey])[taskKey].dossierWriteLedger || [];
  assert.equal(ledgerMid.length >= 4, true, 'init + 3 Layer 1 hops should be recorded in ledger');

  // AI candidate already includes thread_completed (to test deduplication) and updates Background/Solution/Todos,
  // while missing doc_attached & thread_archived!
  const completedLineOnDisk = readFileSync(dossierPath, 'utf8')
    .split('\n')
    .find((l) => l.includes('完成执行'))
    .trim();
  const aiCandidate = [
    `# [${localId}] 实现哈希链重放`,
    '',
    '- **任务 ID**: `' + localId + '`',
    '- **状态**: `active`',
    '',
    '## 背景与目标',
    '',
    'AI 汇总：已引入有界哈希链与无损重放机制。',
    '',
    '## 解决方案',
    '',
    'AI 汇总：在 withMemoryLock 内核验链并增量重放 Layer 1 事件。',
    '',
    '## 处理经过（时间线）',
    '',
    completedLineOnDisk,
    '- [2026-12-08] 创建任务档案',
    '',
    '## 当前待办与路线图',
    '',
    '- [x] 实现哈希链校验',
    '- [ ] 合并至 dev',
    '',
    '## 关联文档与链接',
    '',
    '_暂无关联文档_',
    '',
  ].join('\n');

  writeTranscriptLogs(env.appDataDir, sideCid, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T01:02:00Z', content: 'refresh' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-08T01:02:05Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${aiCandidate}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[sideCid].state.runState = 'RUN_STATE_IDLE';

  resetDbPerfStats();
  const perf0 = getDbPerfStats();
  const fin = await finalizeTaskDossierRefreshThread({ threadId: sideTid });
  const perf1 = getDbPerfStats();
  assert.equal(perf1.dbFullSnapshotReads - perf0.dbFullSnapshotReads, 0);
  assert.equal(perf1.dbFullSnapshotWrites - perf0.dbFullSnapshotWrites, 0);

  assert.equal(fin.status, 'applied', 'Multi-hop Layer 1 chain MUST settle with 0 conflict');
  assert.equal(fin.backgroundRefresh.conflictSource || '', '');

  const finalMd = readFileSync(dossierPath, 'utf8');
  assert.ok(finalMd.includes('AI 汇总：已引入有界哈希链与无损重放机制。'));
  assert.ok(finalMd.includes('AI 汇总：在 withMemoryLock 内核验链并增量重放 Layer 1 事件。'));
  assert.ok(finalMd.includes('- [x] 实现哈希链校验'));
  // All 3 Layer 1 timeline lines present, zero duplicates!
  assert.equal((finalMd.match(/完成执行/g) || []).length, 1, 'Existing completed line must not duplicate');
  assert.equal((finalMd.match(/关联文档：设计规范/g) || []).length, 1, 'doc_attached timeline line must be replayed once');
  assert.equal((finalMd.match(/已归档并清理 Worktree/g) || []).length, 1, 'thread_archived timeline line must be replayed once');
  assert.ok(finalMd.includes('- **设计规范**: `SPEC.md`'), 'Attached doc entry must be merged into docs section');
  assert.equal(finalMd.includes('_暂无关联文档_'), false);

  // Verify ledger records bg_refresh_apply and archivedTasksDigest stays unaffected by ledger metadata
  const taskAfter = queryTasksByKeys(db, [taskKey])[taskKey];
  assert.equal(taskAfter.dossierWriteLedger.at(-1).kind, 'bg_refresh_apply');
  assert.equal(computeArchivedTasksDigest([{ ...taskAfter, status: 'archived' }]), computeArchivedTasksDigest([{ ...taskAfter, status: 'archived', dossierWriteLedger: [] }]));
});

test('Scenarios 2, 3 & 4 (#79): Fail-Closed conflicts and exact conflictSource (external_manual after Layer 1, todo_edit, coordinator_update) + HTTP 409', async (t) => {
  const env = createTempEnv(t, 'pt-79-conflicts-');
  const repoDir = join(env.tempRoot, 'repo-conflicts');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-conflicts';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(env.tempRoot, join(env.tempRoot, 'agentapi.log'));

  const coordId = 'conv-coord-conf';
  ls.conversations[coordId] = { id: coordId, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: '主控冲突测试' });
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'off', cooldownMs: 60_000, requireReview: false },
  });

  const db = openStoreDb();
  const scopeKey = normalizeKey(repoDir);
  const tRes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Conflict Sources' });
  const localId = tRes.task.localId;
  const taskKey = tRes.task.taskKey;
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: localId });
  const dossierPath = join(repoDir, '.agents', 'tasks', `${localId}.md`);

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
  });

  // --- Scenario 2: External manual edit FIRST, then Layer 1 auto-write SECOND -> chain broken -> conflictSource = 'external_manual' ---
  const bgExt = await executeTaskDossierAction({ action: 'refresh_background', workspacePath: repoDir, coordinatorId: coordId, taskId: localId });
  const manualContent = `${readFileSync(dossierPath, 'utf8')}\n<!-- manual note -->\nManual edit that MUST NOT be overwritten.\n`;
  writeFileSync(dossierPath, manualContent, 'utf8');

  appendDeterministicDossierTimelineEvent({
    db,
    taskKey,
    thread: { threadId: 'thr-901', localId: 'thr-901', title: 'Late worker' },
    eventKind: 'thread_completed',
    eventKey: 'ext-then-l1-key',
    summaryText: 'Layer 1 after external manual edit',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    nowIso: '2026-12-08T02:00:00Z',
  });
  const diskAfterExtPlusL1 = readFileSync(dossierPath, 'utf8');
  const shaAfterExtPlusL1 = computeDossierContentSha256(diskAfterExtPlusL1);

  const aiCandExt = `# [${localId}] Conflict Sources\n\n## 背景与目标\nAI tries to overwrite.\n`;
  writeTranscriptLogs(env.appDataDir, bgExt.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T02:00:05Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T02:00:10Z', content: `${DOSSIER_BEGIN_MARKER}\n${aiCandExt}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[bgExt.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const finExt = await finalizeTaskDossierRefreshThread({ threadId: bgExt.backgroundRefresh.threadId });
  assert.equal(finExt.status, 'conflict');
  assert.equal(finExt.backgroundRefresh.conflictSource, 'external_manual');
  assert.equal(readFileSync(dossierPath, 'utf8'), diskAfterExtPlusL1, 'Must NEVER overwrite manual edit even after Layer 1');

  const viewExt = await sidecar.request(`/api/task_dossier?workspacePath=${encodeURIComponent(repoDir)}&taskId=${encodeURIComponent(localId)}`);
  assert.equal(viewExt.status, 200);
  assert.equal(viewExt.json.backgroundRefresh.conflictSource, 'external_manual');

  // Force apply resets cleanly
  const appliedExt = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_background_refresh',
      workspacePath: repoDir,
      coordinatorId: coordId,
      taskId: localId,
      forceOverwrite: true,
      expectedCurrentSha256: shaAfterExtPlusL1,
    },
  });
  assert.equal(appliedExt.status, 200);
  assert.equal(appliedExt.json.backgroundRefresh.conflictSource, '');

  // --- Scenario 3: UI todo_edit during refresh (followed by Layer 1) -> conflictSource = 'todo_edit' ---
  const bgTodo = await executeTaskDossierAction({ action: 'refresh_background', workspacePath: repoDir, coordinatorId: coordId, taskId: localId });
  await executeTaskDossierAction({
    action: 'add_todo',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: localId,
    text: 'Concurrent UI todo item',
  });
  appendDeterministicDossierTimelineEvent({
    db,
    taskKey,
    thread: { threadId: 'thr-902', localId: 'thr-902', title: 'After todo' },
    eventKind: 'thread_completed',
    eventKey: 'todo-then-l1-key',
    summaryText: 'Layer 1 after todo edit',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    nowIso: '2026-12-08T02:05:00Z',
  });
  const diskAfterTodo = readFileSync(dossierPath, 'utf8');
  const shaAfterTodo = computeDossierContentSha256(diskAfterTodo);

  writeTranscriptLogs(env.appDataDir, bgTodo.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T02:05:05Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T02:05:10Z', content: `${DOSSIER_BEGIN_MARKER}\n# [${localId}] Conflict Sources\n\n## 背景与目标\nOverwritten?\n${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[bgTodo.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const finTodo = await finalizeTaskDossierRefreshThread({ threadId: bgTodo.backgroundRefresh.threadId });
  assert.equal(finTodo.status, 'conflict');
  assert.equal(finTodo.backgroundRefresh.conflictSource, 'todo_edit');
  assert.equal(readFileSync(dossierPath, 'utf8'), diskAfterTodo);

  // HTTP 409 conflictSource when force-apply passes stale expectedCurrentSha256 after another todo edit
  await executeTaskDossierAction({
    action: 'add_todo',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: localId,
    text: 'Second UI todo edit',
  });
  const err409Todo = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_background_refresh',
      workspacePath: repoDir,
      coordinatorId: coordId,
      taskId: localId,
      forceOverwrite: true,
      expectedCurrentSha256: shaAfterTodo,
    },
  });
  assert.equal(err409Todo.status, 409);
  assert.equal(err409Todo.json.errorCode, 'dossier_conflict');
  assert.equal(err409Todo.json.conflictSource, 'todo_edit');
  assert.equal(err409Todo.json.backgroundRefresh.conflictSource, 'todo_edit');

  await executeTaskDossierAction({ action: 'dismiss_background_refresh', workspacePath: repoDir, coordinatorId: coordId, taskId: localId });

  // --- Scenario 4: Coordinator explicit update_dossier during refresh -> conflictSource = 'coordinator_update' ---
  const bgCoord = await executeTaskDossierAction({ action: 'refresh_background', workspacePath: repoDir, coordinatorId: coordId, taskId: localId });
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: localId,
    section: 'solution',
    mode: 'replace',
    content: 'Coordinator explicit solution update.',
  });
  const diskAfterCoord = readFileSync(dossierPath, 'utf8');
  writeTranscriptLogs(env.appDataDir, bgCoord.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T02:10:00Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T02:10:10Z', content: `${DOSSIER_BEGIN_MARKER}\n# [${localId}] Conflict Sources\n\n## 背景与目标\nStale AI candidate.\n${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[bgCoord.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const finCoord = await finalizeTaskDossierRefreshThread({ threadId: bgCoord.backgroundRefresh.threadId });
  assert.equal(finCoord.status, 'conflict');
  assert.equal(finCoord.backgroundRefresh.conflictSource, 'coordinator_update');
  assert.equal(readFileSync(dossierPath, 'utf8'), diskAfterCoord);
});

test('Scenario 5 (#79): requireReview=true replays Layer 1 writes into draft with staleBase=false & 200 apply, while real manual edit keeps staleBase=true & 409 disk_mismatch', async (t) => {
  const env = createTempEnv(t, 'pt-79-review-');
  const repoDir = join(env.tempRoot, 'repo-review');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-review';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(env.tempRoot, join(env.tempRoot, 'agentapi.log'));

  const coordId = 'conv-coord-rev';
  ls.conversations[coordId] = { id: coordId, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: '主控审阅测试' });
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'off', cooldownMs: 60_000, requireReview: true },
  });

  const db = openStoreDb();
  const scopeKey = normalizeKey(repoDir);
  const tRes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: '审阅重放测试任务' });
  const localId = tRes.task.localId;
  const taskKey = tRes.task.taskKey;
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: localId });
  const dossierPath = join(repoDir, '.agents', 'tasks', `${localId}.md`);

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
  });

  // Part A: Layer 1 writes during requireReview=true refresh -> draft gets replayed timeline + staleBase=false + 200 apply
  const trig1 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'refresh_background', workspacePath: repoDir, coordinatorId: coordId, taskId: localId },
  });
  assert.equal(trig1.status, 200);
  const sideTid1 = trig1.json.backgroundRefresh.threadId;
  const sideCid1 = trig1.json.backgroundRefresh.conversationId;

  appendDeterministicDossierTimelineEvent({
    db,
    taskKey,
    thread: { threadId: 'thr-801', localId: 'thr-801', title: 'Worker 801' },
    eventKind: 'thread_completed',
    eventKey: 'rev-replay-1',
    summaryText: 'Review replay milestone 1',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    nowIso: '2026-12-08T03:00:00Z',
  });
  writeFileSync(join(repoDir, 'PLAN.md'), '# Plan\n', 'utf8');
  await manageTasks({
    action: 'attach_doc',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: localId,
    target: 'PLAN.md',
    label: '实施计划',
  });

  const diskBeforeReview1 = readFileSync(dossierPath, 'utf8');
  const shaBeforeReview1 = computeDossierContentSha256(diskBeforeReview1);

  const aiCand1 = [
    `# [${localId}] 审阅重放测试任务`,
    '',
    `- **任务 ID**: \`${localId}\``,
    '- **状态**: `active`',
    '',
    '## 背景与目标',
    '',
    'AI 审阅稿更新背景。',
    '',
    '## 解决方案',
    '',
    'AI 审阅稿更新方案。',
    '',
    '## 处理经过（时间线）',
    '',
    '- [2026-12-08] 创建任务档案',
    '',
    '## 当前待办与路线图',
    '',
    '- [x] 完成审阅稿合并',
    '',
    '## 关联文档与链接',
    '',
    '_暂无关联文档_',
    '',
  ].join('\n');

  writeTranscriptLogs(env.appDataDir, sideCid1, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T03:00:05Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T03:00:10Z', content: `${DOSSIER_BEGIN_MARKER}\n${aiCand1}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[sideCid1].state.runState = 'RUN_STATE_IDLE';

  const fin1 = await finalizeTaskDossierRefreshThread({ threadId: sideTid1 });
  assert.equal(fin1.status, 'pending_review');
  assert.equal(readFileSync(dossierPath, 'utf8'), diskBeforeReview1, 'Disk must remain untouched while pending_review');

  const get1 = await sidecar.request(`/api/task_dossier?workspacePath=${encodeURIComponent(repoDir)}&taskId=${encodeURIComponent(localId)}`);
  assert.equal(get1.status, 200);
  assert.equal(get1.json.pendingReview.staleBase, false, 'staleBase MUST be false after clean Layer 1 replay');
  assert.equal(get1.json.pendingReview.conflictSource, '');
  assert.equal(get1.json.pendingReview.baseSha256, shaBeforeReview1);
  assert.equal(get1.json.pendingReview.currentSha256, shaBeforeReview1);
  assert.ok(get1.json.pendingReview.candidateContent.includes('Review replay milestone 1'));
  assert.ok(get1.json.pendingReview.candidateContent.includes('关联文档：实施计划'));
  assert.ok(get1.json.pendingReview.candidateContent.includes('- **实施计划**: `PLAN.md`'));

  // Confirm apply succeeds with 200 (NO 409 disk_mismatch!)
  const apply1 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_pending_review',
      workspacePath: repoDir,
      coordinatorId: coordId,
      taskId: localId,
      expectedCurrentSha256: get1.json.pendingReview.currentSha256,
      expectedCandidateSha256: get1.json.pendingReview.candidateSha256,
    },
  });
  assert.equal(apply1.status, 200);
  assert.equal(apply1.json.pendingReview, null);
  assert.ok(readFileSync(dossierPath, 'utf8').includes('Review replay milestone 1'));
  assert.ok(readFileSync(dossierPath, 'utf8').includes('AI 审阅稿更新背景。'));

  // Part B: Real external manual edit during requireReview=true -> staleBase=true & conflictSource='external_manual' & 409 disk_mismatch
  const trig2 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'refresh_background', workspacePath: repoDir, coordinatorId: coordId, taskId: localId },
  });
  const sideTid2 = trig2.json.backgroundRefresh.threadId;
  const sideCid2 = trig2.json.backgroundRefresh.conversationId;
  const baseSha2 = trig2.json.backgroundRefresh.baseSha256;

  const manualBody2 = `${readFileSync(dossierPath, 'utf8')}\nExternal manual edit during review.\n`;
  writeFileSync(dossierPath, manualBody2, 'utf8');
  const aiCand2 = `# [${localId}] Review Replay Task\n\n## 背景与目标\nAI v2.\n`;
  writeTranscriptLogs(env.appDataDir, sideCid2, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T03:05:00Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T03:05:10Z', content: `${DOSSIER_BEGIN_MARKER}\n${aiCand2}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[sideCid2].state.runState = 'RUN_STATE_IDLE';

  const fin2 = await finalizeTaskDossierRefreshThread({ threadId: sideTid2 });
  assert.equal(fin2.status, 'pending_review');
  assert.equal(fin2.backgroundRefresh.conflictSource, 'external_manual');

  const get2 = await sidecar.request(`/api/task_dossier?workspacePath=${encodeURIComponent(repoDir)}&taskId=${encodeURIComponent(localId)}`);
  assert.equal(get2.json.pendingReview.staleBase, true);
  assert.equal(get2.json.pendingReview.conflictSource, 'external_manual');

  const errApply2 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_pending_review',
      workspacePath: repoDir,
      coordinatorId: coordId,
      taskId: localId,
      expectedCurrentSha256: baseSha2,
      expectedCandidateSha256: get2.json.pendingReview.candidateSha256,
    },
  });
  assert.equal(errApply2.status, 409);
  assert.equal(errApply2.json.errorCode, 'dossier_conflict');
  assert.equal(errApply2.json.conflictReason, 'disk_mismatch');
  assert.equal(errApply2.json.conflictSource, 'external_manual');

  // Part C: Archive crash-healing preserves replayed merged draft without clobbering it
  await executeTaskDossierAction({
    action: 'discard_pending_review',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: localId,
    expectedCandidateSha256: get2.json.pendingReview.candidateSha256,
  });
  const trig3 = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: localId,
  });
  appendDeterministicDossierTimelineEvent({
    db,
    taskKey,
    thread: { threadId: 'thr-802', localId: 'thr-802', title: 'Crash heal L1' },
    eventKind: 'thread_completed',
    eventKey: 'crash-heal-l1-key',
    summaryText: 'Crash heal timeline line',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    nowIso: '2026-12-08T03:10:00Z',
  });
  const aiCand3 = `# [${localId}] Review Replay Task\n\n## 背景与目标\nCrash heal AI.\n\n## 处理经过（时间线）\n\n- [2026-12-08] 创建任务档案\n`;
  writeTranscriptLogs(env.appDataDir, trig3.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T03:10:05Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T03:10:10Z', content: `${DOSSIER_BEGIN_MARKER}\n${aiCand3}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  db.prepare('UPDATE threads SET archived = 1 WHERE thread_id = ?').run(trig3.backgroundRefresh.threadId);
  const healedView = await getTaskDossierForScope({ workspacePath: repoDir, taskId: localId });
  assert.equal(healedView.pendingReview.status, 'pending_review');
  assert.equal(healedView.pendingReview.staleBase, false);
  assert.ok(healedView.pendingReview.candidateContent.includes('Crash heal timeline line'));
  assert.equal(
    existsSync(
      resolveTaskDossierDraftPath({
        stateDir: env.stateDir,
        scopeKey,
        task: tRes.task,
        candidateSha256: healedView.pendingReview.candidateSha256,
      }).absPath,
    ),
    true,
  );
  // Also verify probeTaskDossierRefreshThread works cleanly
  const probe3 = await probeTaskDossierRefreshThread(trig3.backgroundRefresh.threadId);
  assert.equal(probe3.alreadyArchived, true);
});

test('Scenario 6 (#79): PreToolUse hard-blocks task_dossier_refresh side threads from edit_file/write_file while allowing normal Worktree threads', async (t) => {
  const env = createTempEnv(t, 'pt-79-hook-');
  const repoDir = join(env.tempRoot, 'repo-hook');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-hook';

  const coordId = 'conv-coord-hook';
  ls.conversations[coordId] = { id: coordId, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: '主控 Hook 测试' });
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'off', cooldownMs: 60_000, requireReview: false },
  });

  const tRes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'Hook Guard Task' });
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: tRes.task.localId });

  const worker = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Normal Worktree Worker',
    taskPrompt: 'Edit code in worktree',
    createWorktree: true,
    taskId: tRes.task.localId,
  });

  const bg = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: tRes.task.localId,
  });
  const refreshConvId = bg.backgroundRefresh.conversationId;

  // Release DB handle in parent before child hook runs
  closeStoreDb(env.stateDir);

  // 1. task_dossier_refresh thread MUST be denied for edit_file, write_file, invoke_subagent, run_workflow, and write/exec third-party MCP tools (P2-4)
  for (const tc of [
    { name: 'edit_file', args: { Path: join(repoDir, '.agents', 'tasks', `${tRes.task.localId}.md`) } },
    { name: 'write_file', args: { file_path: join(repoDir, 'README.md') } },
    { name: 'edit_file', args: { TargetFile: join(repoDir, 'any.txt') } },
    { name: 'write_file', args: {} },
    { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'writer', Prompt: 'edit file' } },
    { name: 'invoke_subagent', args: { TypeName: 'browser', Role: 'b', Prompt: 'x' } },
    { name: 'invoke_subagent', args: { TypeName: 'image-generator', Role: 'img', Prompt: 'x' } },
    { name: 'run_workflow', args: { Description: 'indirect write' } },
    { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: repoDir, edits: [] } },
    { name: 'mcp_agy-fast_fast_run_checks', args: { cwd: repoDir, commands: [] } },
    { name: 'call_mcp_tool', args: { ServerName: 'agy-fast_fast', ToolName: 'apply_edits', Arguments: { cwd: repoDir, edits: [] } } },
    { name: 'call_mcp_tool', args: { ServerName: 'agy-fast_fast', ToolName: 'run_checks', Arguments: { cwd: repoDir, commands: [] } } },
  ]) {
    const out = runHook('PreToolUse', { conversationId: refreshConvId, toolCall: tc }, env);
    assert.equal(out.decision, 'deny', `task_dossier_refresh must be denied for ${JSON.stringify(tc)}`);
    assert.match(out.reason, /read-only background task dossier refresh/i);
    assert.match(out.reason, /APT_DOSSIER_BEGIN/);
  }

  // 1b. task_dossier_refresh thread MUST remain allowed for read-only third-party MCP tools
  for (const tc of [
    { name: 'mcp_agy-fast_fast_batch_search', args: { cwd: repoDir, queries: [] } },
    { name: 'call_mcp_tool', args: { ServerName: 'agy-fast_fast', ToolName: 'read_slices', Arguments: { cwd: repoDir } } },
  ]) {
    const out = runHook('PreToolUse', { conversationId: refreshConvId, toolCall: tc }, env);
    assert.equal(out.decision, 'allow', `task_dossier_refresh must allow read-only MCP ${JSON.stringify(tc)}`);
  }

  // 2. Normal Worktree thread MUST remain allowed for edit_file, write_file, invoke_subagent, run_workflow, and third-party MCP tools
  for (const tc of [
    { name: 'edit_file', args: { Path: join(worker.worktreePath, 'README.md') } },
    { name: 'write_file', args: { file_path: join(worker.worktreePath, 'new-file.mjs') } },
    { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'r', Prompt: 'inspect' } },
    { name: 'run_workflow', args: { Description: 'fan-out' } },
    { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: worker.worktreePath, edits: [] } },
    { name: 'mcp_agy-fast_fast_run_checks', args: { cwd: worker.worktreePath, commands: [] } },
    { name: 'call_mcp_tool', args: { ServerName: 'agy-fast_fast', ToolName: 'apply_edits', Arguments: { cwd: worker.worktreePath, edits: [] } } },
    { name: 'call_mcp_tool', args: { ServerName: 'agy-fast_fast', ToolName: 'run_checks', Arguments: { cwd: worker.worktreePath, commands: [] } } },
    { name: 'mcp_agy-fast_fast_batch_search', args: { cwd: worker.worktreePath, queries: [] } },
    { name: 'call_mcp_tool', args: { ServerName: 'agy-fast_fast', ToolName: 'read_slices', Arguments: { cwd: worker.worktreePath } } },
  ]) {
    const out = runHook('PreToolUse', { conversationId: worker.conversationId, toolCall: tc }, env);
    assert.equal(out.decision, 'allow', `Normal Worktree worker must remain allowed for ${JSON.stringify(tc)}`);
  }
});

test('P2-1 (#79): 5-step sequence A -> manual X -> Layer 1 Y preserves conflictSource="external_manual" on both bg_refresh_apply and review_apply 409', async (t) => {
  const env = createTempEnv(t, 'pt-79-p2-1-');
  const repoDir = join(env.tempRoot, 'repo-p2-1');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-p2-1';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(env.tempRoot, join(env.tempRoot, 'agentapi.log'));

  const coordId = 'conv-coord-p2-1';
  ls.conversations[coordId] = { id: coordId, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: 'P2-1 主控测试' });

  const db = openStoreDb();
  const scopeKey = normalizeKey(repoDir);
  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
  });

  // Part A: bg_refresh_apply conflict attribution under A -> manual X -> Layer 1 Y
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'off', cooldownMs: 60_000, requireReview: false },
  });
  const tBg = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'P2-1 冲突覆盖链' });
  const bgLocalId = tBg.task.localId;
  const bgKey = tBg.task.taskKey;
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: bgLocalId });
  const bgPath = join(repoDir, '.agents', 'tasks', `${bgLocalId}.md`);
  const contentA = readFileSync(bgPath, 'utf8');

  // Step 1: Start background refresh at snapshot A
  const bgStart = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'refresh_background', workspacePath: repoDir, coordinatorId: coordId, taskId: bgLocalId },
  });
  assert.equal(bgStart.status, 200);
  const bgTid = bgStart.json.backgroundRefresh.threadId;
  const bgCid = bgStart.json.backgroundRefresh.conversationId;

  // Step 2: External manual edit to X (NOT in ledger)
  const contentX = `${contentA}\n<!-- manual X -->\n`;
  writeFileSync(bgPath, contentX, 'utf8');
  const shaX = computeDossierContentSha256(contentX);

  // Step 3: Background refresh finalizes -> conflicts at X (external_manual)
  const bgCand = `# [${bgLocalId}] P2-1 冲突覆盖链\n\n## 背景与目标\n\nAI candidate for bg_refresh_apply.\n`;
  writeTranscriptLogs(env.appDataDir, bgCid, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T04:00:05Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T04:00:10Z', content: `${DOSSIER_BEGIN_MARKER}\n${bgCand}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[bgCid].state.runState = 'RUN_STATE_IDLE';
  const finBg = await finalizeTaskDossierRefreshThread({ threadId: bgTid });
  assert.equal(finBg.status, 'conflict');
  assert.equal(finBg.backgroundRefresh.conflictSource, 'external_manual');

  // Step 4: Layer 1 auto-sync appends Y on top of X (X -> Y recorded as timeline_sync in ledger)
  appendDeterministicDossierTimelineEvent({
    db,
    taskKey: bgKey,
    thread: { threadId: 'thr-911', localId: 'thr-911', title: 'Worker 911' },
    eventKind: 'thread_completed',
    eventKey: 'p2-1-bg-l1-key',
    summaryText: 'Layer 1 Y on top of manual X',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    nowIso: '2026-12-08T04:01:00Z',
  });

  // Step 5: User calls apply_background_refresh using stale shaX -> 409 MUST report external_manual, NOT timeline_sync!
  const applyBg409 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_background_refresh',
      workspacePath: repoDir,
      coordinatorId: coordId,
      taskId: bgLocalId,
      threadId: bgTid,
      forceOverwrite: true,
      expectedCurrentSha256: shaX,
    },
  });
  assert.equal(applyBg409.status, 409);
  assert.equal(applyBg409.json.errorCode, 'dossier_conflict');
  assert.equal(applyBg409.json.conflictSource, 'external_manual');
  assert.equal(applyBg409.json.backgroundRefresh.conflictSource, 'external_manual');
  const getBgAfter409 = await sidecar.request(`/api/task_dossier?workspacePath=${encodeURIComponent(repoDir)}&taskId=${encodeURIComponent(bgLocalId)}`);
  assert.equal(getBgAfter409.json.backgroundRefresh.conflictSource, 'external_manual');

  // Part B: review_apply conflict attribution under A -> manual X -> Layer 1 Y
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'off', cooldownMs: 60_000, requireReview: true },
  });
  const tRev = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'P2-1 审阅冲突链' });
  const revLocalId = tRev.task.localId;
  const revKey = tRev.task.taskKey;
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: revLocalId });
  const revPath = join(repoDir, '.agents', 'tasks', `${revLocalId}.md`);
  const revContentA = readFileSync(revPath, 'utf8');

  // Step 1: Start review refresh at snapshot A & finalize pending_review while still at A
  const revStart = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'refresh_background', workspacePath: repoDir, coordinatorId: coordId, taskId: revLocalId },
  });
  assert.equal(revStart.status, 200);
  const revTid = revStart.json.backgroundRefresh.threadId;
  const revCid = revStart.json.backgroundRefresh.conversationId;
  const revCand = `# [${revLocalId}] P2-1 审阅冲突链\n\n## 背景与目标\n\nAI candidate for review_apply.\n\n## 处理经过（时间线）\n\n- [2026-12-08] 创建任务档案\n`;
  writeTranscriptLogs(env.appDataDir, revCid, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T04:05:05Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T04:05:10Z', content: `${DOSSIER_BEGIN_MARKER}\n${revCand}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[revCid].state.runState = 'RUN_STATE_IDLE';
  const finRev = await finalizeTaskDossierRefreshThread({ threadId: revTid });
  assert.equal(finRev.status, 'pending_review');
  const revCandSha = finRev.backgroundRefresh.candidateSha256;

  // Step 2: External manual edit X during review waiting period
  const revContentX = `${revContentA}\n<!-- manual review X -->\n`;
  writeFileSync(revPath, revContentX, 'utf8');
  const revShaX = computeDossierContentSha256(revContentX);

  // Step 3: User inspects stale review UI at X (observes external_manual)
  const getRevAtX = await sidecar.request(`/api/task_dossier?workspacePath=${encodeURIComponent(repoDir)}&taskId=${encodeURIComponent(revLocalId)}`);
  assert.equal(getRevAtX.json.pendingReview.staleBase, true);
  assert.equal(getRevAtX.json.pendingReview.conflictSource, 'external_manual');

  // Step 4: Before user clicks Confirm, Layer 1 appends Y on top of X
  appendDeterministicDossierTimelineEvent({
    db,
    taskKey: revKey,
    thread: { threadId: 'thr-912', localId: 'thr-912', title: 'Worker 912' },
    eventKind: 'thread_completed',
    eventKey: 'p2-1-rev-l1-key',
    summaryText: 'Layer 1 review Y after manual X',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    nowIso: '2026-12-08T04:06:00Z',
  });

  // Step 5: User clicks apply_pending_review with stale shaX -> 409 MUST preserve external_manual!
  const applyRev409 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_pending_review',
      workspacePath: repoDir,
      coordinatorId: coordId,
      taskId: revLocalId,
      expectedCurrentSha256: revShaX,
      expectedCandidateSha256: revCandSha,
    },
  });
  assert.equal(applyRev409.status, 409);
  assert.equal(applyRev409.json.errorCode, 'dossier_conflict');
  assert.equal(applyRev409.json.conflictReason, 'disk_mismatch');
  assert.equal(applyRev409.json.conflictSource, 'external_manual');
  assert.equal(applyRev409.json.pendingReview.conflictSource, 'external_manual');
  assert.equal(applyRev409.json.backgroundRefresh.conflictSource, 'external_manual');
  const getRevAfter409 = await sidecar.request(`/api/task_dossier?workspacePath=${encodeURIComponent(repoDir)}&taskId=${encodeURIComponent(revLocalId)}`);
  assert.equal(getRevAfter409.json.pendingReview.conflictSource, 'external_manual');
  assert.equal(getRevAfter409.json.backgroundRefresh.conflictSource, 'external_manual');
});

test('P2-2 & P2-3 (#79): auto-apply idempotency retries (exact disk candidate & same-thread tail entry) + pending_review waiting-period Layer 1 lossless replay on apply', async (t) => {
  const env = createTempEnv(t, 'pt-79-p2-2-3-');
  const repoDir = join(env.tempRoot, 'repo-p2-2-3');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-p2-2-3';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(env.tempRoot, join(env.tempRoot, 'agentapi.log'));

  const coordId = 'conv-coord-p2-2-3';
  ls.conversations[coordId] = { id: coordId, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: 'P2-2/3 主控' });

  const db = openStoreDb();
  const scopeKey = normalizeKey(repoDir);
  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
  });

  // --- P2-2 Part A: exact disk candidate short-circuits idempotently even if expectedBaseSha256 drifted ---
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'off', cooldownMs: 60_000, requireReview: false },
  });
  const tIdemp = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: '幂等恢复测试' });
  const idempLocalId = tIdemp.task.localId;
  const idempKey = tIdemp.task.taskKey;
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: idempLocalId });
  const idempPath = join(repoDir, '.agents', 'tasks', `${idempLocalId}.md`);
  const exactCand = `# [${idempLocalId}] 幂等恢复测试\n\n## 背景与目标\n\nExact already on disk.\n`;

  const resExact = resolveAndApplyBackgroundDossierCandidate({
    db,
    task: queryTasksByKeys(db, [idempKey])[idempKey],
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir: env.stateDir,
    candidateContent: exactCand,
    expectedBaseSha256: computeDossierContentSha256(readFileSync(idempPath, 'utf8')),
    requireReview: false,
    threadId: 'thr-exact-test',
  });
  assert.equal(resExact.status, 'applied');
  const ledgerAfterFirst = queryTasksByKeys(db, [idempKey])[idempKey].dossierWriteLedger;
  const ledgerLenBeforeRetry = ledgerAfterFirst.length;
  assert.equal(ledgerAfterFirst.at(-1).threadId, 'thr-exact-test');

  // Re-invoke with stale expectedBaseSha256 (say hash before first apply): currentSha256 === rawCandidateSha256 -> applied without rewrite!
  const resExactRetry = resolveAndApplyBackgroundDossierCandidate({
    db,
    task: queryTasksByKeys(db, [idempKey])[idempKey],
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir: env.stateDir,
    candidateContent: exactCand,
    expectedBaseSha256: '0'.repeat(64),
    requireReview: false,
    threadId: 'thr-exact-other',
  });
  assert.equal(resExactRetry.status, 'applied');
  assert.equal(resExactRetry.conflict, false);
  assert.equal(queryTasksByKeys(db, [idempKey])[idempKey].dossierWriteLedger.length, ledgerLenBeforeRetry);

  // --- P2-2 Part B: tail ledger entry written by same threadId with replayed hops -> retry finalize settles idempotently as 'applied' ---
  const trigReplayIdemp = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: idempLocalId,
  });
  const sidIdemp = trigReplayIdemp.backgroundRefresh.threadId;
  const cidIdemp = trigReplayIdemp.backgroundRefresh.conversationId;
  const oldBaseSha = trigReplayIdemp.backgroundRefresh.baseSha256;
  const oldLedgerSeq = queryThreadById(db, sidIdemp).dossierBaseLedgerSeq;

  appendDeterministicDossierTimelineEvent({
    db,
    taskKey: idempKey,
    thread: { threadId: 'thr-711', localId: 'thr-711', title: 'Worker 711' },
    eventKind: 'thread_completed',
    eventKey: 'idemp-l1-hop',
    summaryText: 'Layer 1 incremental line for idemp retry',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    nowIso: '2026-12-08T05:00:00Z',
  });

  const rawAiCand = `# [${idempLocalId}] 幂等恢复测试\n\n## 背景与目标\n\nAI body updated.\n\n## 处理经过（时间线）\n\n- [2026-12-08] 已有记录\n`;
  writeTranscriptLogs(env.appDataDir, cidIdemp, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T05:00:05Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T05:00:10Z', content: `${DOSSIER_BEGIN_MARKER}\n${rawAiCand}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[cidIdemp].state.runState = 'RUN_STATE_IDLE';

  // First call writes disk + appends bg_refresh_apply(threadId=sidIdemp) to ledger, leaving disk !== rawAiCand
  const firstApply = resolveAndApplyBackgroundDossierCandidate({
    db,
    task: queryTasksByKeys(db, [idempKey])[idempKey],
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir: env.stateDir,
    candidateContent: rawAiCand,
    expectedBaseSha256: oldBaseSha,
    baseLedgerSeq: oldLedgerSeq,
    requireReview: false,
    threadId: sidIdemp,
  });
  assert.equal(firstApply.status, 'applied');
  assert.notEqual(computeDossierContentSha256(rawAiCand), firstApply.currentSha256);
  const ledgerAfterTail = firstApply.task.dossierWriteLedger;
  assert.equal(ledgerAfterTail.at(-1).kind, 'bg_refresh_apply');
  assert.equal(ledgerAfterTail.at(-1).threadId, sidIdemp);

  // Now simulate crash BEFORE finalize archived sideThread, and run finalizeTaskDossierRefreshThread (retry!)
  const finRetry = await finalizeTaskDossierRefreshThread({ threadId: sidIdemp });
  assert.equal(finRetry.status, 'applied');
  assert.equal(finRetry.backgroundRefresh.status, 'applied');
  assert.equal(queryTasksByKeys(db, [idempKey])[idempKey].dossierWriteLedger.length, ledgerAfterTail.length);
  assert.ok(readFileSync(idempPath, 'utf8').includes('Layer 1 incremental line for idemp retry'));

  // --- P2-3: pending_review waiting-period Layer 1 writes replay losslessly on apply_pending_review (200 OK!) ---
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'off', cooldownMs: 60_000, requireReview: true },
  });
  const tWait = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: '审核等待重放测试' });
  const waitLocalId = tWait.task.localId;
  const waitKey = tWait.task.taskKey;
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: waitLocalId });
  const waitPath = join(repoDir, '.agents', 'tasks', `${waitLocalId}.md`);

  const trigWait = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'refresh_background', workspacePath: repoDir, coordinatorId: coordId, taskId: waitLocalId },
  });
  assert.equal(trigWait.status, 200);
  const waitTid = trigWait.json.backgroundRefresh.threadId;
  const waitCid = trigWait.json.backgroundRefresh.conversationId;
  const waitAiCand = [
    `# [${waitLocalId}] 审核等待重放测试`,
    '',
    '## 背景与目标',
    '',
    '审阅候选项保留的背景。',
    '',
    '## 解决方案',
    '',
    '审阅候选项保留的方案。',
    '',
    '## 处理经过（时间线）',
    '',
    '- [2026-12-08] 初始节点',
    '',
    '## 当前待办与路线图',
    '',
    '- [x] 完成审阅前验证',
    '',
    '## 关联文档与链接',
    '',
    '_暂无关联文档_',
    '',
  ].join('\n');
  writeTranscriptLogs(env.appDataDir, waitCid, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T05:10:05Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T05:10:10Z', content: `${DOSSIER_BEGIN_MARKER}\n${waitAiCand}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[waitCid].state.runState = 'RUN_STATE_IDLE';
  const finWait = await finalizeTaskDossierRefreshThread({ threadId: waitTid });
  assert.equal(finWait.status, 'pending_review');

  // UI opens review modal when disk is still at baseSha256
  const uiGetBeforeL1 = await sidecar.request(`/api/task_dossier?workspacePath=${encodeURIComponent(repoDir)}&taskId=${encodeURIComponent(waitLocalId)}`);
  assert.equal(uiGetBeforeL1.json.pendingReview.staleBase, false);
  const expectedShaPreL1 = uiGetBeforeL1.json.pendingReview.currentSha256;
  const candShaWait = uiGetBeforeL1.json.pendingReview.candidateSha256;

  // Waiting period: Layer 1 timeline + attach_doc advance disk h0 -> h1 -> h2
  appendDeterministicDossierTimelineEvent({
    db,
    taskKey: waitKey,
    thread: { threadId: 'thr-881', localId: 'thr-881', title: 'Wait Worker' },
    eventKind: 'thread_completed',
    eventKey: 'wait-period-l1-key',
    summaryText: 'Waiting period Layer 1 milestone',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    nowIso: '2026-12-08T05:11:00Z',
  });
  writeFileSync(join(repoDir, 'WAIT_SPEC.md'), '# Wait Spec\n', 'utf8');
  await manageTasks({
    action: 'attach_doc',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: waitLocalId,
    target: 'WAIT_SPEC.md',
    label: '等待期规范',
  });

  // User clicks one-click Confirm & Apply (passing stale expectedCurrentSha256 from before L1!) -> MUST return 200 & preserve L1!
  const applyWaitRes = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_pending_review',
      workspacePath: repoDir,
      coordinatorId: coordId,
      taskId: waitLocalId,
      expectedCurrentSha256: expectedShaPreL1,
      expectedCandidateSha256: candShaWait,
    },
  });
  assert.equal(applyWaitRes.status, 200);
  assert.equal(applyWaitRes.json.pendingReview, null);
  const finalWaitMd = readFileSync(waitPath, 'utf8');
  assert.ok(finalWaitMd.includes('审阅候选项保留的背景。'), 'Reviewed candidate section must apply');
  assert.ok(finalWaitMd.includes('Waiting period Layer 1 milestone'), 'Waiting-period Layer 1 timeline MUST NOT be lost');
  assert.ok(finalWaitMd.includes('关联文档：等待期规范'), 'Waiting-period doc timeline MUST be preserved');
  assert.ok(finalWaitMd.includes('- **等待期规范**: `WAIT_SPEC.md`'), 'Waiting-period attached doc MUST be merged');
  assert.equal(queryTasksByKeys(db, [waitKey])[waitKey].dossierWriteLedger.at(-1).kind, 'review_apply');

  // Also test waiting-period todo_edit still stays strict 409 conflictSource='todo_edit'
  const trigWait2 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'refresh_background', workspacePath: repoDir, coordinatorId: coordId, taskId: waitLocalId },
  });
  const waitTid2 = trigWait2.json.backgroundRefresh.threadId;
  const waitCid2 = trigWait2.json.backgroundRefresh.conversationId;
  const waitCand2 = `# [${waitLocalId}] 审核等待重放测试\n\n## 背景与目标\n\nSecond draft.\n`;
  writeTranscriptLogs(env.appDataDir, waitCid2, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T05:15:05Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T05:15:10Z', content: `${DOSSIER_BEGIN_MARKER}\n${waitCand2}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[waitCid2].state.runState = 'RUN_STATE_IDLE';
  const finWait2 = await finalizeTaskDossierRefreshThread({ threadId: waitTid2 });
  assert.equal(finWait2.status, 'pending_review');
  const staleShaBeforeTodo = finWait2.backgroundRefresh.baseSha256;

  await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'add_todo', workspacePath: repoDir, coordinatorId: coordId, taskId: waitLocalId, text: '等待期手动待办' },
  });
  const applyBlocked409 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_pending_review',
      workspacePath: repoDir,
      coordinatorId: coordId,
      taskId: waitLocalId,
      expectedCurrentSha256: staleShaBeforeTodo,
      expectedCandidateSha256: finWait2.backgroundRefresh.candidateSha256,
    },
  });
  assert.equal(applyBlocked409.status, 409);
  assert.equal(applyBlocked409.json.conflictSource, 'todo_edit');
});

test('P3-2, P3-4, P3-5, P3-7 & P3-9 (#79): detached-doc skip, unclosed code fence degrade, monotonic todo timestamp, archived probe exit from running, and zero state leak', async (t) => {
  const env = createTempEnv(t, 'pt-79-p3-');
  const repoDir = join(env.tempRoot, 'repo-p3');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-p3';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(env.tempRoot, join(env.tempRoot, 'agentapi.log'));

  const coordId = 'conv-coord-p3';
  ls.conversations[coordId] = { id: coordId, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId, title: 'P3 核查测试' });
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'off', cooldownMs: 60_000, requireReview: false },
  });

  const db = openStoreDb();
  const scopeKey = normalizeKey(repoDir);
  const tRes = await manageTasks({ action: 'create', workspacePath: repoDir, coordinatorId: coordId, title: 'P3 防线验证' });
  const localId = tRes.task.localId;
  const taskKey = tRes.task.taskKey;
  await executeTaskDossierAction({ action: 'init', workspacePath: repoDir, coordinatorId: coordId, taskId: localId });
  const dossierPath = join(repoDir, '.agents', 'tasks', `${localId}.md`);

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
  });

  // --- P3-2: attach_doc -> detach_doc during refresh skips restoring removed doc into ## 关联文档与链接 while keeping timeline ---
  const trigDoc = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'refresh_background', workspacePath: repoDir, coordinatorId: coordId, taskId: localId },
  });
  writeFileSync(join(repoDir, 'REMOVED.md'), '# Temp\n', 'utf8');
  await manageTasks({ action: 'attach_doc', workspacePath: repoDir, coordinatorId: coordId, taskId: localId, target: 'REMOVED.md', label: '临时移除文档' });
  await manageTasks({ action: 'detach_doc', workspacePath: repoDir, coordinatorId: coordId, taskId: localId, target: 'REMOVED.md' });

  const docCleanCand = [
    `# [${localId}] P3 防线验证`,
    '',
    '## 背景与目标',
    '',
    'AI clean draft without detached doc.',
    '',
    '## 处理经过（时间线）',
    '',
    '- [2026-12-08] 初始节点',
    '',
    '## 关联文档与链接',
    '',
    '_暂无关联文档_',
    '',
  ].join('\n');
  writeTranscriptLogs(env.appDataDir, trigDoc.json.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T06:00:05Z', content: 'p' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T06:00:10Z', content: `${DOSSIER_BEGIN_MARKER}\n${docCleanCand}${DOSSIER_END_MARKER}`, tool_calls: [] },
  ]);
  ls.conversations[trigDoc.json.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const finDoc = await finalizeTaskDossierRefreshThread({ threadId: trigDoc.json.backgroundRefresh.threadId });
  assert.equal(finDoc.status, 'applied');
  const mdAfterDoc = readFileSync(dossierPath, 'utf8');
  assert.ok(mdAfterDoc.includes('关联文档：临时移除文档'), 'Historical timeline line must remain preserved');
  assert.equal(mdAfterDoc.includes('REMOVED.md'), false, 'Detached doc MUST NOT be re-added to docs section');

  // --- P3-4: unclosed code fence in AI candidate swallows timeline section -> verify catches it and degrades to conflict without overwriting ---
  const baseShaBeforeFence = computeDossierContentSha256(readFileSync(dossierPath, 'utf8'));
  const baseSeqBeforeFence = queryTasksByKeys(db, [taskKey])[taskKey].dossierWriteLedger.at(-1)?.seq ?? 0;
  appendDeterministicDossierTimelineEvent({
    db,
    taskKey,
    thread: { threadId: 'thr-951', localId: 'thr-951', title: 'Fence L1' },
    eventKind: 'thread_completed',
    eventKey: 'p3-4-fence-l1',
    summaryText: 'Must not be swallowed by unclosed fence',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    nowIso: '2026-12-08T06:05:00Z',
  });
  const diskBeforeFence = readFileSync(dossierPath, 'utf8');
  const unclosedFenceCand = `# [${localId}] P3 防线验证\n\n## 背景与目标\n\n\`\`\`markdown\nunclosed fence sample\n`;
  assert.equal(
    verifyReplayedDossierCandidate(
      replayDossierLedgerOntoCandidate(
        unclosedFenceCand,
        [{ kind: 'timeline_sync', entryLine: '- [2026-12-08] `thr-951` 完成执行：test', ts: '2026-12-08T06:05:00Z' }],
        { docs: [] },
      ),
      [{ kind: 'timeline_sync', entryLine: '- [2026-12-08] `thr-951` 完成执行：test', ts: '2026-12-08T06:05:00Z' }],
      { docs: [] },
    ).ok,
    false,
  );
  const finFence = resolveAndApplyBackgroundDossierCandidate({
    db,
    task: queryTasksByKeys(db, [taskKey])[taskKey],
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir: env.stateDir,
    candidateContent: unclosedFenceCand,
    expectedBaseSha256: baseShaBeforeFence,
    baseLedgerSeq: baseSeqBeforeFence,
    requireReview: false,
    threadId: 'thr-p3-4-fence',
  });
  assert.equal(finFence.status, 'conflict');
  assert.equal(finFence.conflict, true);
  assert.equal(finFence.conflictSource, 'timeline_sync');
  assert.equal(readFileSync(dossierPath, 'utf8'), diskBeforeFence, 'Unclosed code fence candidate must NOT overwrite disk');

  // --- P3-5: mutateTaskDossierTodo preserves monotonic updatedAt against newer task.updatedAt inside lock ---
  db.prepare('UPDATE tasks SET updated_at = ? WHERE task_key = ?').run('2099-01-01T00:00:00.000Z', taskKey);
  const todoFuture = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'add_todo', workspacePath: repoDir, coordinatorId: coordId, taskId: localId, text: '单调时间戳待办' },
  });
  assert.equal(todoFuture.status, 200);
  const taskAfterFutureTodo = queryTasksByKeys(db, [taskKey])[taskKey];
  assert.ok(taskAfterFutureTodo.updatedAt > '2099-01-01T00:00:00.000Z');
  assert.ok(taskAfterFutureTodo.dossierWriteLedger.at(-1).ts > '2099-01-01T00:00:00.000Z');

  // --- P3-7: probeTaskDossierRefreshThread on archived thread stuck with dossierRefreshStatus='running' & waitingOnBackgroundTask ---
  const trigStuck = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'refresh_background', workspacePath: repoDir, coordinatorId: coordId, taskId: localId },
  });
  const stuckTid = trigStuck.json.backgroundRefresh.threadId;
  const stuckCid = trigStuck.json.backgroundRefresh.conversationId;
  writeTranscriptLogs(env.appDataDir, stuckCid, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T06:10:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-08T06:10:05Z',
      content: 'running command',
      tool_calls: [{ id: 'bg-1', name: 'run_command', output: 'Tool is running as a background task' }],
    },
  ]);
  db.prepare('UPDATE threads SET archived = 1 WHERE thread_id = ?').run(stuckTid);
  const probeStuck = await probeTaskDossierRefreshThread(stuckTid);
  assert.equal(probeStuck.finalized, true);
  assert.notEqual(probeStuck.result.status, 'running');
  assert.notEqual(queryThreadById(db, stuckTid).dossierRefreshStatus, 'running');
  assert.notEqual(queryTasksByKeys(db, [taskKey])[taskKey].lastDossierRefresh.status, 'running');

  // --- P3-9: /api/state & buildCompactTaskSummary never leak dossierWriteLedger, and archivedTasksDigest ignores ledger-only diffs ---
  const stateRes = await sidecar.request(`/api/state?workspace=${encodeURIComponent(repoDir)}`);
  assert.equal(stateRes.status, 200);
  const stateTask = (stateRes.json.tasks || []).find((x) => x.taskKey === taskKey);
  assert.ok(stateTask);
  assert.equal('dossierWriteLedger' in stateTask, false);
  const fullTask = queryTasksByKeys(db, [taskKey])[taskKey];
  assert.ok(Array.isArray(fullTask.dossierWriteLedger) && fullTask.dossierWriteLedger.length > 0);
  const compactTask = buildCompactTaskSummary(fullTask, { threads: {}, tasks: { [taskKey]: fullTask } });
  assert.equal('dossierWriteLedger' in compactTask, false);
  assert.equal(
    computeArchivedTasksDigest([fullTask]),
    computeArchivedTasksDigest([{ ...fullTask, dossierWriteLedger: [] }]),
  );
});

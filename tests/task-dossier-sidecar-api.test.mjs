import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');

function createTempEnv(t, prefix = 'pt-sidecar-dossier-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(tempRoot, 'appdata');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  t.after(() => {
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function writeMockAgentApi(tempRoot, captureLog) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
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

function startMockLs(t, { conversations = {} } = {}) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const path = String(req.url || '').split('?')[0];
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      res.setHeader('Content-Type', 'application/json');
      if (path.endsWith('/GetConversation')) {
        const cid = body.conversationId || body.id || '';
        const conv = conversations[cid] || null;
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (path.endsWith('/GetSelectableModels') || path.endsWith('/GetModelConfig')) {
        res.end(JSON.stringify({ models: [], defaultModel: null }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  return new Promise((resolveFn, rejectFn) => {
    server.on('error', rejectFn);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      t.after(() => {
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // Ignore close error
        }
      });
      resolveFn({ address: `127.0.0.1:${addr.port}` });
    });
  });
}

async function startSidecarHttpServer(
  t,
  { tempRoot, geminiDir, appDataDir, lsAddress, extraEnv = {}, cwd = REPO_ROOT } = {},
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
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);

const pages = globalThis.__PT_PAGES || [];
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
    const allow = [...new Set(samePathRoutes.map((r) => r.method))].join(', ');
    res.statusCode = 405;
    res.setHeader('Allow', allow);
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
        res.end(JSON.stringify({ ok: false, statusCode: 400, error: 'Invalid JSON body' }));
        return;
      }
    }
  }

  const out = await route.handler(data);
  res.statusCode = 200;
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
    cwd,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'test-sidecar-dossier-csrf',
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
        ...extraEnv,
      },
      { tempRoot },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      child.stdin.end();
      child.kill();
    } catch {
      // Ignore cleanup errors
    }
  });

  const port = await new Promise((resolveFn, rejectFn) => {
    let outBuf = '';
    let errBuf = '';
    const timer = setTimeout(() => {
      rejectFn(new Error(`Sidecar server startup timeout: stdout=${outBuf} stderr=${errBuf}`));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      outBuf += chunk;
      const m = outBuf.match(/READY\s+(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveFn(Number(m[1]));
      }
    });
    child.stderr.on('data', (chunk) => {
      errBuf += chunk;
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectFn(new Error(`Sidecar server exited early (${code}): ${errBuf}`));
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    async request(path, { method = 'GET', body = undefined } = {}) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, headers: res.headers, text, json };
    },
  };
}

test('Task Dossier Sidecar static contracts: rev 23 preserved, 3 new routes, POST-only task_dossier_action, zero execFileSync/U+00B7, strict LF', () => {
  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  const selfSrc = readFileSync(new URL(import.meta.url), 'utf8');

  assert.match(mainSrc, /const\s+SERVER_API_REVISION\s*=\s*24\s*;/);
  assert.match(mainSrc, /'coordinator_task_dossier'/);
  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/, 'sidecars/threads/main.mjs must never use execFileSync');
  assert.match(mainSrc, /app\.api\(\s*['"]\/api\/task_dossier['"]\s*,\s*handleTaskDossier\s*,\s*['"]GET['"]\s*\)/);
  assert.match(mainSrc, /app\.api\(\s*['"]\/api\/task_dossier_doc['"]\s*,\s*handleTaskDossierDoc\s*,\s*['"]GET['"]\s*\)/);
  assert.match(mainSrc, /app\.api\(\s*['"]\/api\/task_dossier_action['"]\s*,\s*handleTaskDossierAction\s*,\s*['"]POST['"]\s*\)/);
  assert.doesNotMatch(mainSrc, /\/api\/task_dossier_action_get/);

  for (const [label, src] of [
    ['sidecars/threads/main.mjs', mainSrc],
    ['tests/task-dossier-sidecar-api.test.mjs', selfSrc],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${label} must not contain U+00B7 middle dot`);
    assert.equal(src.includes('\r'), false, `${label} must use strict LF line endings`);
  }
});

test('Sidecar HTTP E2E: /api/task_dossier timeline aggregation, /api/task_dossier_doc double whitelist, and POST-only /api/task_dossier_action', async (t) => {
  const env = createTempEnv(t, 'pt-dossier-http-');
  const repoA = join(env.tempRoot, 'repo-a');
  const repoB = join(env.tempRoot, 'repo-b');
  const outsideDir = join(env.tempRoot, 'outside');
  initGitRepo(repoA);
  initGitRepo(repoB);
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.txt'), 'EXTERNAL_SECRET\n', 'utf8');

  mkdirSync(join(repoA, 'docs'), { recursive: true });
  writeFileSync(join(repoA, 'docs', 'bound-spec.md'), '# Bound Spec\n\nDetails here.\n', 'utf8');
  writeFileSync(join(repoA, 'docs', 'oversize.md'), 'z'.repeat(256 * 1024 + 100), 'utf8');
  writeFileSync(join(repoA, 'unbound-secret.txt'), 'DO_NOT_EXPOSE\n', 'utf8');

  const agentLog = join(env.tempRoot, 'agentapi.log');
  const agentExe = writeMockAgentApi(env.tempRoot, agentLog);

  // Seed SQLite DB with isolated child-like store setup using dynamic import with isolated env
  const { closeStoreDb, openStoreDb, runInWriteTransaction } = await import('../lib/db.mjs');
  const { normalizeKey } = await import('../lib/tasks.mjs');

  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
  const scopeA = normalizeKey(repoA);
  const scopeB = normalizeKey(repoB);

  try {
    const db = openStoreDb(env.stateDir);
    runInWriteTransaction(db, (txDb) => {
      txDb
        .prepare(
          'INSERT INTO coordinators (scope_key, conversation_id, project_id, workspace_path, repo_root, extra_json) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          scopeA,
          'conv-coord-a',
          'proj-a',
          repoA,
          repoA,
          JSON.stringify({ retiredCoordinatorIds: ['conv-coord-a-retired'] }),
        );
      txDb
        .prepare('INSERT INTO retired_coordinators (scope_key, retired_conv_id, target_coordinator_id) VALUES (?, ?, ?)')
        .run(scopeA, 'conv-coord-a-retired', 'conv-coord-a');
      txDb
        .prepare(
          'INSERT INTO coordinators (scope_key, conversation_id, project_id, workspace_path, repo_root) VALUES (?, ?, ?, ?, ?)',
        )
        .run(scopeB, 'conv-coord-b', 'proj-b', repoB, repoB);

      txDb
        .prepare(
          `INSERT INTO tasks (task_key, local_id, project_seq, workspace_key, project_id, coordinator_id, title, status, issue_ref, summary, created_at, updated_at, status_updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'pt-a0000001-tsk-001',
          'tsk-001',
          1,
          scopeA,
          'proj-a',
          'conv-coord-a',
          '实现任务全貌档案抽屉',
          'active',
          '#49',
          'Phase 1 MVP',
          '2026-12-01T00:00:00.000Z',
          '2026-12-02T01:00:00.000Z',
          '2026-12-01T00:00:00.000Z',
        );

      const insertThread = txDb.prepare(
        `INSERT INTO threads (thread_id, local_id, display_id, project_seq, workspace_key, workspace_path, repo_root, project_id, coordinator_id, conversation_id, engine, thread_type, title, archived, archived_at, created_at, updated_at, last_summary, last_completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // thr-001: archived oldest
      insertThread.run(
        'pt-a0000001-thr-001',
        'thr-001',
        'thr-001',
        1,
        scopeA,
        repoA,
        repoA,
        'proj-a',
        'conv-coord-a',
        'conv-thr-1',
        'antigravity',
        'worktree',
        'Archived Step 1',
        1,
        '2026-12-01T10:00:00.000Z',
        '2026-12-01T08:00:00.000Z',
        '2026-12-01T10:00:00.000Z',
        'Done step 1',
        '2026-12-01T09:30:00.000Z',
      );
      // thr-002: active middle
      insertThread.run(
        'pt-a0000001-thr-002',
        'thr-002',
        'thr-002',
        2,
        scopeA,
        repoA,
        repoA,
        'proj-a',
        'conv-coord-a',
        'conv-thr-2',
        'antigravity',
        'worktree',
        'Active Step 2',
        0,
        '',
        '2026-12-01T11:00:00.000Z',
        '2026-12-02T01:00:00.000Z',
        'Completed API',
        '2026-12-02T01:00:00.000Z',
      );
      // thr-003: active newest (updatedAt without lastCompletedAt)
      insertThread.run(
        'pt-a0000001-thr-003',
        'thr-003',
        'thr-003',
        3,
        scopeA,
        repoA,
        repoA,
        'proj-a',
        'conv-coord-a',
        'conv-thr-3',
        'codex',
        'readonly',
        'Active Review',
        0,
        '',
        '2026-12-02T02:00:00.000Z',
        '2026-12-02T03:00:00.000Z',
        '',
        '',
      );

      const linkStmt = txDb.prepare(
        'INSERT INTO task_thread_links (thread_id, task_key, scope_key, sort_order, linked_at) VALUES (?, ?, ?, ?, ?)',
      );
      linkStmt.run('pt-a0000001-thr-001', 'pt-a0000001-tsk-001', scopeA, 0, '2026-12-01T08:00:00.000Z');
      linkStmt.run('pt-a0000001-thr-002', 'pt-a0000001-tsk-001', scopeA, 1, '2026-12-01T11:00:00.000Z');
      linkStmt.run('pt-a0000001-thr-003', 'pt-a0000001-tsk-001', scopeA, 2, '2026-12-02T02:00:00.000Z');
    });
  } finally {
    closeStoreDb(env.stateDir);
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
  }

  const ls = await startMockLs(t, {
    conversations: {
      'conv-coord-a': { id: 'conv-coord-a', state: { runState: 'RUN_STATE_IDLE' } },
      'conv-coord-b': { id: 'conv-coord-b', state: { runState: 'RUN_STATE_IDLE' } },
    },
  });
  const srv = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
    extraEnv: { ANTIGRAVITY_AGENTAPI_EXE: agentExe },
  });

  const scopeQs = new URLSearchParams({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    projectId: 'proj-a',
    taskId: 'tsk-001',
  });

  // 1. GET /api/task_dossier before init -> exists=false, aggregates active + archived threads descending
  const d0 = await srv.request(`/api/task_dossier?${scopeQs.toString()}`);
  assert.equal(d0.status, 200);
  assert.equal(d0.json.ok, true);
  assert.equal(d0.json.task.localId, 'tsk-001');
  assert.equal(d0.json.dossier.exists, false);
  assert.equal(d0.json.dossier.defaultBriefPath, '.agents/tasks/tsk-001.md');
  assert.equal(d0.json.timeline.length, 3, 'timeline must aggregate both active (2) and archived (1) threads');
  assert.deepEqual(
    d0.json.timeline.map((th) => th.localId),
    ['thr-003', 'thr-002', 'thr-001'],
    'timeline must sort descending by lastCompletedAt || archivedAt || updatedAt || createdAt',
  );
  assert.deepEqual(
    d0.json.timeline.map((th) => th.conversationId),
    ['conv-thr-3', 'conv-thr-2', 'conv-thr-1'],
    'timeline entries must project conversationId for active and archived threads',
  );
  assert.deepEqual(
    d0.json.timeline.map((th) => th.summary),
    ['', 'Completed API', 'Done step 1'],
    'timeline entries must project summary alongside lastSummary',
  );
  for (const tlEntry of d0.json.timeline) {
    assert.ok(tlEntry.engineCapabilities && typeof tlEntry.engineCapabilities === 'object', 'timeline entries must project engineCapabilities');
  }
  assert.equal(d0.json.counts.total, 3);
  assert.equal(d0.json.counts.archived, 1);

  // 2. POST-only /api/task_dossier_action & fail-closed guards
  const getActionRejected = await srv.request(`/api/task_dossier_action?${scopeQs.toString()}&action=init`);
  assert.equal(getActionRejected.status, 405, 'GET /api/task_dossier_action must be 405 Method Not Allowed');

  const workerRejected = await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-thr-2',
      taskId: 'tsk-001',
      action: 'init',
    },
  });
  assert.equal(workerRejected.json.ok, false);
  assert.equal(workerRejected.json.statusCode, 403);

  const retiredRejected = await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a-retired',
      taskId: 'tsk-001',
      action: 'init',
    },
  });
  assert.equal(retiredRejected.json.ok, false);
  assert.equal(retiredRejected.json.statusCode, 403);

  // 3. init is idempotent and does not overwrite custom edits
  const init1 = await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      projectId: 'proj-a',
      taskId: 'tsk-001',
      action: 'init',
    },
  });
  assert.equal(init1.json.ok, true);
  assert.equal(init1.json.action, 'init');
  assert.equal(init1.json.created, true);
  assert.ok(init1.json.serverInfo);

  const briefAbs = join(repoA, '.agents', 'tasks', 'tsk-001.md');
  assert.equal(existsSync(briefAbs), true);
  writeFileSync(briefAbs, '# [tsk-001] Custom Edited\n\n## 当前待办与路线图\n\n- [x] Kept\n', 'utf8');

  const init2 = await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      projectId: 'proj-a',
      taskId: 'tsk-001',
      action: 'init',
    },
  });
  assert.equal(init2.json.ok, true);
  assert.equal(init2.json.created, false);
  assert.equal(init2.json.alreadyExisted, true);
  assert.ok(readFileSync(briefAbs, 'utf8').includes('Custom Edited'), 'second init must not overwrite existing dossier');

  // 4. attach_doc & GET /api/task_dossier_doc double whitelist
  const attBound = await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      projectId: 'proj-a',
      taskId: 'tsk-001',
      action: 'attach_doc',
      target: 'docs/bound-spec.md',
      label: 'Bound Spec',
    },
  });
  assert.equal(attBound.json.ok, true);
  assert.equal(attBound.json.action, 'attach_doc');
  const boundDocId = attBound.json.doc.id;

  const attUrl = await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      projectId: 'proj-a',
      taskId: 'tsk-001',
      action: 'attach_doc',
      docKind: 'url',
      target: 'https://github.com/agy-plugins/APT/issues/49',
      label: 'Issue #49',
    },
  });
  assert.equal(attUrl.json.ok, true);

  // Reading bound doc works (both fileUri & uri alias, plus path query alias)
  const docReadOk = await srv.request(
    `/api/task_dossier_doc?${scopeQs.toString()}&docId=${encodeURIComponent(boundDocId)}`,
  );
  assert.equal(docReadOk.json.ok, true);
  assert.equal(docReadOk.json.doc.exists, true);
  assert.ok(docReadOk.json.doc.content.includes('# Bound Spec'));
  assert.ok(docReadOk.json.doc.fileUri.startsWith('file://'));
  assert.equal(docReadOk.json.doc.uri, docReadOk.json.doc.fileUri);

  const docReadPathAlias = await srv.request(
    `/api/task_dossier_doc?${scopeQs.toString()}&path=${encodeURIComponent('docs/bound-spec.md')}`,
  );
  assert.equal(docReadPathAlias.json.ok, true);
  assert.equal(docReadPathAlias.json.doc.id, boundDocId);

  // Defensive path/url aliases & memory docKind on /api/task_dossier_action
  mkdirSync(join(repoA, '.agents', 'memory'), { recursive: true });
  writeFileSync(join(repoA, '.agents', 'memory', 'topic-1.md'), '# Topic 1\n', 'utf8');
  const attMemoryAlias = await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      projectId: 'proj-a',
      taskId: 'tsk-001',
      action: 'attach_doc',
      docKind: 'memory',
      path: '.agents/memory/topic-1.md',
      label: 'Topic Memory',
    },
  });
  assert.equal(attMemoryAlias.json.ok, true);
  assert.equal(attMemoryAlias.json.doc.kind, 'memory');

  const attUrlAlias = await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      projectId: 'proj-a',
      taskId: 'tsk-001',
      action: 'attach_doc',
      url: 'https://github.com/agy-plugins/APT/issues/50',
      label: 'Issue #50',
    },
  });
  assert.equal(attUrlAlias.json.ok, true);
  assert.equal(attUrlAlias.json.doc.kind, 'url');

  const detUrlAlias = await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      projectId: 'proj-a',
      taskId: 'tsk-001',
      action: 'detach_doc',
      url: 'https://github.com/agy-plugins/APT/issues/50',
    },
  });
  assert.equal(detUrlAlias.json.ok, true);

  // Reading bound briefPath works
  const briefDocRead = await srv.request(
    `/api/task_dossier_doc?${scopeQs.toString()}&target=${encodeURIComponent('.agents/tasks/tsk-001.md')}`,
  );
  assert.equal(briefDocRead.json.ok, true);
  assert.ok(briefDocRead.json.doc.content.includes('Custom Edited'));

  // Reading UNBOUND workspace file MUST be rejected (double whitelist!)
  for (const unboundTarget of ['README.md', 'unbound-secret.txt', '../outside/secret.txt', '.git/config']) {
    const blocked = await srv.request(
      `/api/task_dossier_doc?${scopeQs.toString()}&target=${encodeURIComponent(unboundTarget)}`,
    );
    assert.equal(blocked.json.ok, false, `unbound file ${unboundTarget} must be rejected`);
    assert.equal(blocked.json.statusCode, 403);
  }

  // Reading URL doc as local file must fail
  const urlReadBlocked = await srv.request(
    `/api/task_dossier_doc?${scopeQs.toString()}&docId=${encodeURIComponent(attUrl.json.doc.id)}`,
  );
  assert.equal(urlReadBlocked.json.ok, false);

  // Cross-project doc read must fail closed (404 for foreign localId, 403 for global taskKey / mismatched coordinator)
  const crossProjQs = new URLSearchParams({
    workspacePath: repoB,
    coordinatorId: 'conv-coord-b',
    projectId: 'proj-b',
    taskId: 'tsk-001',
    docId: boundDocId,
  });
  const crossReadLocal = await srv.request(`/api/task_dossier_doc?${crossProjQs.toString()}`);
  assert.equal(crossReadLocal.json.ok, false);
  assert.equal(crossReadLocal.json.statusCode, 404);

  const crossProjGlobalKeyQs = new URLSearchParams({
    workspacePath: repoB,
    coordinatorId: 'conv-coord-b',
    projectId: 'proj-b',
    taskId: 'pt-a0000001-tsk-001',
    docId: boundDocId,
  });
  const crossReadGlobal = await srv.request(`/api/task_dossier_doc?${crossProjGlobalKeyQs.toString()}`);
  assert.equal(crossReadGlobal.json.ok, false);
  assert.equal(crossReadGlobal.json.statusCode, 403);

  // Even if an oversize file or junction escape is bound, /api/task_dossier_doc rejects it
  await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      projectId: 'proj-a',
      taskId: 'tsk-001',
      action: 'attach_doc',
      target: 'docs/new-later.md',
    },
  });
  // Replace docs/new-later.md with oversize file or junction after binding
  writeFileSync(join(repoA, 'docs', 'new-later.md'), 'x'.repeat(256 * 1024 + 50), 'utf8');
  const oversizeRead = await srv.request(
    `/api/task_dossier_doc?${scopeQs.toString()}&target=${encodeURIComponent('docs/new-later.md')}`,
  );
  assert.equal(oversizeRead.json.ok, false);

  const symDir = join(repoA, 'docs', 'sym-after');
  let symCreated = false;
  try {
    symlinkSync(outsideDir, symDir, process.platform === 'win32' ? 'junction' : 'dir');
    symCreated = true;
  } catch {
    symCreated = false;
  }
  if (symCreated) {
    // Reject at attach time too
    const symAttach = await srv.request('/api/task_dossier_action', {
      method: 'POST',
      body: {
        workspacePath: repoA,
        coordinatorId: 'conv-coord-a',
        projectId: 'proj-a',
        taskId: 'tsk-001',
        action: 'attach_doc',
        target: 'docs/sym-after/secret.txt',
      },
    });
    assert.equal(symAttach.json.ok, false);
  }

  // 5. detach_doc works
  const detRes = await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      projectId: 'proj-a',
      taskId: 'tsk-001',
      action: 'detach_doc',
      docId: boundDocId,
    },
  });
  assert.equal(detRes.json.ok, true);
  assert.equal(detRes.json.action, 'detach_doc');

  // 6. refresh_by_coordinator sends [TASK_DOSSIER_REFRESH_REQUEST] via agentapi without holding DB write lock
  const refreshRes = await srv.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      coordinatorId: 'conv-coord-a',
      projectId: 'proj-a',
      taskId: 'tsk-001',
      action: 'refresh_by_coordinator',
    },
  });
  assert.equal(refreshRes.json.ok, true);
  assert.equal(refreshRes.json.action, 'refresh_by_coordinator');
  assert.ok(refreshRes.json.serverInfo);
  assert.equal(existsSync(agentLog), true);
  const sentArgs = readFileSync(agentLog, 'utf8');
  assert.ok(sentArgs.includes('[TASK_DOSSIER_REFRESH_REQUEST]'));
  assert.ok(sentArgs.includes('tsk-001'));
  assert.ok(sentArgs.includes('thr-003'));
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');

function createTempEnv(t, prefix = 'pt-sidecar-tasks-') {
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

function startMockLs(t, { conversations = {}, projects = {}, delayMs = 0 } = {}) {
  let seq = 1;
  let currentDelayMs = Number(delayMs) || 0;
  const createCalls = [];
  const sendCalls = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const path = String(req.url || '').split('?')[0];
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      if (currentDelayMs > 0) {
        await new Promise((r) => setTimeout(r, currentDelayMs));
      }
      res.setHeader('Content-Type', 'application/json');

      if (path.endsWith('/GetWorkspaceUris')) {
        res.end(JSON.stringify({ workspaceUris: [] }));
        return;
      }
      if (path.endsWith('/GetConversation')) {
        const cid = body.conversationId || body.id || '';
        const conv = conversations[cid] || null;
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        if (Number(conv.__delayMs) > 0) {
          await new Promise((r) => setTimeout(r, Number(conv.__delayMs)));
        }
        if (Number(conv.__status) >= 400) {
          res.statusCode = Number(conv.__status);
          res.end(JSON.stringify(conv.__rawBody || { error: `HTTP ${conv.__status}` }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (path.endsWith('/ReadProject')) {
        const pid = body.projectId || '';
        const name = projects[pid] || '';
        res.end(JSON.stringify(name ? { project: { id: pid, name } } : {}));
        return;
      }
      if (path.endsWith('/CreateConversation')) {
        createCalls.push(body);
        const id = `conv-created-${seq++}`;
        const conv = {
          id,
          annotations: { title: body.title || '' },
          metadata: {
            projectId: body.projectId || '',
            environmentId: body.environmentId || '',
            workspacePath: body.workspacePath || '',
          },
          state: { runState: 'RUN_STATE_RUNNING' },
          lastModifiedTime: new Date().toISOString(),
        };
        conversations[id] = conv;
        res.end(JSON.stringify({ id, conversation: conv }));
        return;
      }
      if (path.endsWith('/SendUserCascadeMessage')) {
        sendCalls.push(body);
        res.end(JSON.stringify({ ok: true }));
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
      resolveFn({
        address: `127.0.0.1:${addr.port}`,
        createCalls,
        sendCalls,
        setDelayMs(nextMs) {
          currentDelayMs = Number(nextMs) || 0;
        },
      });
    });
  });
}

async function startSidecarHttpServer(
  t,
  { tempRoot, geminiDir, appDataDir, lsAddress, syncBudgetMs = 7000, cwd = REPO_ROOT } = {},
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

  if (method === 'GET') {
    const page = pages.find((p) => p.path === u.pathname);
    if (page) {
      const out = await page.handler();
      const headers = out?.init?.headers || {};
      if (out?.init?.contentType) res.setHeader('Content-Type', out.init.contentType);
      for (const [hk, hv] of Object.entries(headers)) {
        res.setHeader(hk, hv);
      }
      res.statusCode = Number(out?.init?.status) || 200;
      res.end(String(out?.body ?? ''));
      return;
    }
  }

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
    env: buildTestChildEnv({
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'test-sidecar-tasks-csrf',
      PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      APT_STATE_SYNC_BUDGET_MS: String(syncBudgetMs),
    }),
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

test('Issue #39 Stage 2 static contracts: API rev 37, 47 capabilities, POST-only task_action, zero execFileSync/U+00B7, strict LF, and 10 READMEs rev 37', () => {
  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  const appSrc = readFileSync(join(REPO_ROOT, 'sidecars/threads/app.js'), 'utf8');
  const tasksSrc = readFileSync(join(REPO_ROOT, 'lib/tasks.mjs'), 'utf8');
  const storeSrc = readFileSync(join(REPO_ROOT, 'lib/store.mjs'), 'utf8');
  const selfSrc = readFileSync(new URL(import.meta.url), 'utf8');

  assert.match(mainSrc, /const\s+SERVER_API_REVISION\s*=\s*37\s*;/);
  assert.match(mainSrc, /['"]coordinator_tasks['"]/);
  assert.match(mainSrc, /['"]coordinator_task_archive_threads['"]/);
  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/, 'sidecars/threads/main.mjs must never use execFileSync');
  assert.match(mainSrc, /app\.api\(\s*['"]\/api\/tasks['"]\s*,\s*handleTasks\s*,\s*['"]GET['"]\s*\)/);
  assert.match(mainSrc, /app\.api\(\s*['"]\/api\/task_action['"]\s*,\s*handleTaskAction\s*,\s*['"]POST['"]\s*\)/);
  assert.doesNotMatch(mainSrc, /\/api\/task_action_get/);
  assert.match(mainSrc, /handleDispatch[\s\S]*?taskId:\s*data\.taskId\s*\|\|\s*''/);

  assert.match(appSrc, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*37\s*;/);

  for (const [label, src] of [
    ['sidecars/threads/main.mjs', mainSrc],
    ['sidecars/threads/app.js', appSrc],
    ['lib/tasks.mjs', tasksSrc],
    ['lib/store.mjs', storeSrc],
    ['tests/coordinator-tasks-sidecar-api.test.mjs', selfSrc],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${label} must not contain U+00B7 middle dot`);
    if (label.endsWith('.mjs')) {
      assert.equal(src.includes('\r'), false, `${label} must use strict LF line endings`);
    }
  }

  for (const readmeName of [
    'README.md',
    'README.zh-CN.md',
    'README.zh-TW.md',
    'README.ja.md',
    'README.ko.md',
    'README.pt.md',
    'README.es.md',
    'README.fr.md',
    'README.it.md',
    'README.ru.md',
  ]) {
    const raw = readFileSync(join(REPO_ROOT, readmeName));
    assert.equal(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${readmeName} must not have BOM`);
    const txt = raw.toString('utf8');
    assert.equal(txt.includes('\u00B7'), false, `${readmeName} must not contain U+00B7`);
    assert.equal(txt.includes('rev 18'), false, `${readmeName} must not have leftover rev 18`);
    assert.equal(txt.includes('rev 19'), false, `${readmeName} must not have leftover rev 19`);
    assert.equal(txt.includes('rev 20'), false, `${readmeName} must not have leftover rev 20`);
    assert.equal(txt.includes('rev 23'), false, `${readmeName} must not have leftover rev 23`);
    assert.equal(txt.includes('rev 24'), false, `${readmeName} must not have leftover rev 24`);
    assert.equal(txt.includes('rev 25'), false, `${readmeName} must not have leftover rev 25`);
    assert.equal(txt.includes('rev 27'), false, `${readmeName} must not have leftover rev 27`);
    assert.equal(txt.includes('rev 29'), false, `${readmeName} must not have leftover rev 29`);
    assert.ok(txt.includes('rev 37'), `${readmeName} must document rev 37`);
  }
});

test('Issue #39 Stage 2 Sidecar HTTP API E2E: /api/state parity, /api/tasks, POST-only /api/task_action, security matrix, worktree preservation, and /api/dispatch taskId', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-http-');
  const repoA = join(env.tempRoot, 'repo-a');
  const repoB = join(env.tempRoot, 'repo-b');
  const repoUnbound = join(env.tempRoot, 'repo-unbound');
  initGitRepo(repoA);
  initGitRepo(repoB);
  initGitRepo(repoUnbound);

  // Create a real dirty, unmerged worktree for thr-a-dirty in repoA to verify archive preserves worktrees
  const dirtyWt = join(env.tempRoot, '.worktrees', 'repo-a', 'thr-002');
  mkdirSync(dirname(dirtyWt), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-002-dirty', dirtyWt, 'main'], {
    cwd: repoA,
    stdio: 'ignore',
  });
  t.after(() => {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', dirtyWt], { cwd: repoA, stdio: 'ignore' });
    } catch {
      // Ignore cleanup errors
    }
  });
  writeFileSync(join(dirtyWt, 'committed-work.txt'), 'unmerged commit\n', 'utf8');
  execFileSync('git', ['add', 'committed-work.txt'], { cwd: dirtyWt, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'unmerged change'], { cwd: dirtyWt, stdio: 'ignore' });
  writeFileSync(join(dirtyWt, 'dirty-untracked.txt'), 'keep me intact\n', 'utf8');

  const ls = await startMockLs(t, {
    projects: { 'proj-a': 'Project Alpha', 'proj-b': 'Project Beta' },
    conversations: {
      'conv-coord-a': {
        id: 'conv-coord-a',
        metadata: { projectId: 'proj-a' },
        state: { runState: 'RUN_STATE_IDLE' },
        lastModifiedTime: '2026-11-30T01:00:00Z',
      },
      'conv-coord-b': {
        id: 'conv-coord-b',
        metadata: { projectId: 'proj-b' },
        state: { runState: 'RUN_STATE_IDLE' },
        lastModifiedTime: '2026-11-30T01:00:00Z',
      },
      'conv-worker-a1': {
        id: 'conv-worker-a1',
        metadata: { projectId: 'proj-a' },
        state: { runState: 'RUN_STATE_RUNNING' },
        lastModifiedTime: '2026-11-30T02:00:00Z',
      },
      'conv-worker-a2': {
        id: 'conv-worker-a2',
        metadata: { projectId: 'proj-a' },
        state: { runState: 'RUN_STATE_IDLE' },
        lastModifiedTime: '2026-11-30T02:00:00Z',
      },
      'conv-worker-b1': {
        id: 'conv-worker-b1',
        metadata: { projectId: 'proj-b' },
        state: { runState: 'RUN_STATE_IDLE' },
        lastModifiedTime: '2026-11-30T02:00:00Z',
      },
    },
  });

  process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  const store = await import('../lib/store.mjs');
  const keyA = store.normalizeKey(repoA);
  const keyB = store.normalizeKey(repoB);
  const keyUnbound = store.normalizeKey(repoUnbound);

  const taskA1Key = 'pt-aaaa1111-tsk-001';
  const taskA2ArchKey = 'pt-aaaa1111-tsk-002';
  const taskB1Key = 'pt-bbbb2222-tsk-001';
  const longSummary = 'Detailed summary '.repeat(18).trim();

  store.saveRegistry({
    version: 1,
    seq: 4,
    decisionSeq: 0,
    projectSeqs: { [keyA]: 3, [keyB]: 1 },
    taskSeqs: { [keyA]: 2, [keyB]: 1 },
    coordinators: {
      [keyA]: {
        key: keyA,
        conversationId: 'conv-coord-a',
        retiredCoordinatorIds: ['conv-coord-retired-a'],
        projectId: 'proj-a',
        projectName: 'Project Alpha',
        workspacePath: repoA,
        repoRoot: repoA,
        defaultBranch: 'main',
      },
      [keyB]: {
        key: keyB,
        conversationId: 'conv-coord-b',
        projectId: 'proj-b',
        projectName: 'Project Beta',
        workspacePath: repoB,
        repoRoot: repoB,
        defaultBranch: 'main',
      },
    },
    threads: {
      'pt-aaaa1111-thr-001': {
        threadId: 'pt-aaaa1111-thr-001',
        localId: 'thr-001',
        displayId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: 'conv-worker-a1',
        coordinatorId: 'conv-coord-a',
        projectId: 'proj-a',
        taskId: taskA1Key,
        taskLinkUpdatedAt: '2026-11-30T01:00:00.000Z',
        title: 'Active thread in A',
        taskPrompt: 'Very heavy prompt content that MUST NOT appear in compact payloads '.repeat(10),
        runState: 'RUN_STATE_RUNNING',
        bucket: 'working',
        archived: false,
        createdAt: '2026-11-30T01:00:00.000Z',
        updatedAt: '2026-11-30T01:05:00.000Z',
      },
      'pt-aaaa1111-thr-002': {
        threadId: 'pt-aaaa1111-thr-002',
        localId: 'thr-002',
        displayId: 'thr-002',
        projectSeq: 2,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        worktreePath: dirtyWt,
        branch: 'thread/thr-002-dirty',
        baseRef: 'main',
        conversationId: 'conv-worker-a2',
        coordinatorId: 'conv-coord-a',
        projectId: 'proj-a',
        taskId: '',
        title: 'Dirty worktree thread in A',
        taskPrompt: 'Dirty worktree task prompt',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-11-30T01:10:00.000Z',
        updatedAt: '2026-11-30T01:15:00.000Z',
      },
      'pt-aaaa1111-thr-003': {
        threadId: 'pt-aaaa1111-thr-003',
        localId: 'thr-003',
        displayId: 'thr-003',
        projectSeq: 3,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: 'conv-worker-a3-arch',
        coordinatorId: 'conv-coord-a',
        projectId: 'proj-a',
        taskId: taskA1Key,
        taskLinkUpdatedAt: '2026-11-30T01:00:00.000Z',
        title: 'Archived thread linked to tsk-001',
        taskPrompt: 'Heavy archived prompt MUST NOT appear in /api/tasks compact thread list',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: true,
        archivedAt: '2026-11-30T01:20:00.000Z',
        createdAt: '2026-11-30T00:50:00.000Z',
        updatedAt: '2026-11-30T01:20:00.000Z',
      },
      'pt-bbbb2222-thr-001': {
        threadId: 'pt-bbbb2222-thr-001',
        localId: 'thr-001',
        displayId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyB,
        workspacePath: repoB,
        repoRoot: repoB,
        conversationId: 'conv-worker-b1',
        coordinatorId: 'conv-coord-b',
        projectId: 'proj-b',
        taskId: taskB1Key,
        taskLinkUpdatedAt: '2026-11-30T01:00:00.000Z',
        title: 'Thread in B',
        taskPrompt: 'Repo B prompt',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-11-30T01:00:00.000Z',
      },
      'pt-uuuu3333-thr-001': {
        threadId: 'pt-uuuu3333-thr-001',
        localId: 'thr-001',
        displayId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyUnbound,
        workspacePath: repoUnbound,
        repoRoot: repoUnbound,
        conversationId: 'conv-worker-unbound',
        coordinatorId: '',
        title: 'Thread in unbound repo',
        runState: 'RUN_STATE_IDLE',
        archived: false,
        createdAt: '2026-11-30T01:00:00.000Z',
      },
    },
    tasks: {
      [taskA1Key]: {
        taskKey: taskA1Key,
        id: 'tsk-001',
        localId: 'tsk-001',
        projectSeq: 1,
        workspaceKey: keyA,
        projectId: 'proj-a',
        coordinatorId: 'conv-coord-a',
        title: 'Task Alpha Active',
        status: 'active',
        issueRef: '#39',
        summary: longSummary,
        threadIds: ['pt-aaaa1111-thr-001', 'pt-aaaa1111-thr-003'],
        threadLinks: {
          'pt-aaaa1111-thr-001': { state: 'linked', updatedAt: '2026-11-30T01:00:00.000Z' },
          'pt-aaaa1111-thr-003': { state: 'linked', updatedAt: '2026-11-30T01:00:00.000Z' },
        },
        createdAt: '2026-11-30T01:00:00.000Z',
        updatedAt: '2026-11-30T01:20:00.000Z',
        statusUpdatedAt: '2026-11-30T01:00:00.000Z',
      },
      [taskA2ArchKey]: {
        taskKey: taskA2ArchKey,
        id: 'tsk-002',
        localId: 'tsk-002',
        projectSeq: 2,
        workspaceKey: keyA,
        projectId: 'proj-a',
        coordinatorId: 'conv-coord-a',
        title: 'Task Alpha Archived',
        status: 'archived',
        issueRef: '#38',
        summary: 'Archived task summary',
        threadIds: [],
        threadLinks: {},
        createdAt: '2026-11-29T10:00:00.000Z',
        updatedAt: '2026-11-29T12:00:00.000Z',
        statusUpdatedAt: '2026-11-29T12:00:00.000Z',
        archivedAt: '2026-11-29T12:00:00.000Z',
      },
      [taskB1Key]: {
        taskKey: taskB1Key,
        id: 'tsk-001',
        localId: 'tsk-001',
        projectSeq: 1,
        workspaceKey: keyB,
        projectId: 'proj-b',
        coordinatorId: 'conv-coord-b',
        title: 'Task Beta Active',
        status: 'active',
        issueRef: '#99',
        summary: 'Beta task',
        threadIds: ['pt-bbbb2222-thr-001'],
        threadLinks: {
          'pt-bbbb2222-thr-001': { state: 'linked', updatedAt: '2026-11-30T01:00:00.000Z' },
        },
        createdAt: '2026-11-30T01:00:00.000Z',
        updatedAt: '2026-11-30T01:00:00.000Z',
        statusUpdatedAt: '2026-11-30T01:00:00.000Z',
      },
    },
    decisions: {},
    dismissedAutoDecisions: {},
    inFlightAutoDecisions: {},
    watchdogState: {},
  });

  // Start Sidecar HTTP server with tight sync budget (250ms) so we can verify both normal and timeout degraded states
  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
    syncBudgetMs: 250,
    cwd: REPO_ROOT,
  });

  // 1. Static HTML boot meta & headers reflect rev 30
  const pageRes = await sidecar.request('/');
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get('x-pt-api-revision'), '37');
  const metaMatch = pageRes.text.match(/<meta\s+name="pt-client-boot"\s+content="([^"]+)">/i);
  assert.ok(metaMatch);
  const bootMeta = JSON.parse(
    metaMatch[1]
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&'),
  );
  assert.equal(bootMeta.apiRevision, 37);

  // 2. GET /api/state (live + degraded timeout parity)
  const stateLive = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-a`,
  );
  assert.equal(stateLive.status, 200);
  assert.equal(stateLive.json.serverInfo.apiRevision, 37);
  assert.equal(stateLive.json.serverInfo.capabilities.length, 47);
  assert.equal(stateLive.json.serverInfo.capabilities.includes('coordinator_tasks'), true);
  assert.equal(stateLive.json.serverInfo.capabilities.includes('coordinator_task_archive_threads'), true);
  assert.equal(stateLive.json.archivedTasksCount, 1);
  assert.ok(stateLive.json.tasksDigest);
  assert.equal(stateLive.json.tasks.length, 1, '/api/state must omit archived tasks');
  assert.equal(stateLive.json.tasks[0].taskKey, taskA1Key);
  assert.equal(stateLive.json.tasks[0].localId, 'tsk-001');
  assert.ok(stateLive.json.tasks[0].summary.length <= 200, '/api/state task summary must be compact <= 200');
  assert.equal('threads' in stateLive.json.tasks[0], false, '/api/state task item must not embed thread records');
  assert.equal(stateLive.json.tasks[0].counts.running, 1);
  assert.equal(stateLive.json.tasks[0].counts.archived, 1);
  const stateThr1 = stateLive.json.threads.find((th) => th.threadId === 'pt-aaaa1111-thr-001');
  assert.equal(stateThr1.taskId, taskA1Key);
  assert.equal(stateThr1.taskLocalId, 'tsk-001');
  assert.equal('taskPrompt' in stateThr1, false);

  // Trigger sync_timeout fallback via slow LS
  ls.setDelayMs(450);
  const stateDegraded = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-a`,
  );
  ls.setDelayMs(0);
  assert.equal(stateDegraded.status, 200);
  assert.equal(stateDegraded.json.degraded, true);
  assert.equal(stateDegraded.json.degradedReason, 'sync_timeout');
  assert.equal(stateDegraded.json.serverInfo.apiRevision, 37);
  assert.equal(stateDegraded.json.serverInfo.capabilities.length, 47);
  assert.equal(stateDegraded.json.serverInfo.capabilities.includes('coordinator_tasks'), true);
  assert.equal(stateDegraded.json.serverInfo.capabilities.includes('coordinator_task_archive_threads'), true);
  assert.deepEqual(stateDegraded.json.tasks, stateLive.json.tasks);
  assert.equal(stateDegraded.json.tasksDigest, stateLive.json.tasksDigest);
  assert.equal(stateDegraded.json.archivedTasksCount, stateLive.json.archivedTasksCount);

  // 3. GET /api/tasks (filtering, includeArchived=0/1, taskId detail with active+archived threads, valid file:// URI, and fail-closed rejections)
  const tasksDefault = await sidecar.request(
    `/api/tasks?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-a`,
  );
  assert.equal(tasksDefault.json.ok, true);
  assert.equal(tasksDefault.json.serverInfo.apiRevision, 37);
  assert.equal(tasksDefault.json.total, 1);
  assert.equal(tasksDefault.json.archivedTasksCount, 1);
  assert.equal(tasksDefault.json.tasks[0].localId, 'tsk-001');

  const tasksExplicitFalse = await sidecar.request(
    `/api/tasks?workspace=${encodeURIComponent(repoA)}&includeArchived=0`,
  );
  assert.equal(tasksExplicitFalse.json.total, 1, 'includeArchived=0 must NOT be coerced to true');

  const tasksWithArch = await sidecar.request(
    `/api/tasks?workspace=${encodeURIComponent(repoA)}&includeArchived=1`,
  );
  assert.equal(tasksWithArch.json.ok, true);
  assert.equal(tasksWithArch.json.total, 2);
  assert.deepEqual(
    tasksWithArch.json.tasks.map((x) => x.localId),
    ['tsk-001', 'tsk-002'],
  );

  const tasksOnlyArchStatus = await sidecar.request(
    `/api/tasks?workspace=${encodeURIComponent(repoA)}&status=archived`,
  );
  assert.equal(tasksOnlyArchStatus.json.total, 1);
  assert.equal(tasksOnlyArchStatus.json.tasks[0].localId, 'tsk-002');

  const tasksDetail = await sidecar.request(
    `/api/tasks?workspace=${encodeURIComponent(repoA)}&taskId=tsk-001`,
  );
  assert.equal(tasksDetail.json.ok, true);
  assert.equal(tasksDetail.json.task.localId, 'tsk-001');
  assert.equal(tasksDetail.json.task.summary, longSummary, 'taskId detail preserves full summary');
  assert.deepEqual(
    tasksDetail.json.task.threads.map((th) => th.threadId).sort(),
    ['pt-aaaa1111-thr-001', 'pt-aaaa1111-thr-003'],
    'GET /api/tasks?taskId=... must include both active and archived linked threads',
  );
  assert.equal(
    tasksDetail.json.task.threads.every((th) => !('taskPrompt' in th)),
    true,
    'GET /api/tasks?taskId=... must return compact thread summaries',
  );

  // Valid file:// URI accepted
  const repoAFileUri = pathToFileURL(repoA).href;
  const tasksFileUri = await sidecar.request(
    `/api/tasks?workspace=${encodeURIComponent(repoAFileUri)}&coordinatorId=conv-coord-a`,
  );
  assert.equal(tasksFileUri.json.ok, true);
  assert.equal(tasksFileUri.json.total, 1);

  // GET /api/tasks fail-closed security rejections
  const getRejects = [
    ['/api/tasks?workspace=.', 'relative dot'],
    ['/api/tasks?workspace=relative%2Fsub', 'relative path'],
    [`/api/tasks?workspace=${encodeURIComponent(`${repoAFileUri}?bad=1`)}`, 'file URI query'],
    [`/api/tasks?workspace=${encodeURIComponent(`${repoAFileUri}#frag`)}`, 'file URI fragment'],
    ['/api/tasks?taskId=tsk-001', 'unscoped taskId lookup'],
    [`/api/tasks?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-retired-a`, 'retired coordinatorId'],
    [`/api/tasks?workspace=${encodeURIComponent(repoA)}&conversationId=conv-coord-retired-a`, 'retired conversationId'],
    [`/api/tasks?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-b`, 'cross-project coordinatorId'],
    [`/api/tasks?workspace=${encodeURIComponent(repoA)}&projectId=proj-b`, 'cross-project projectId'],
    [`/api/tasks?workspace=${encodeURIComponent(repoA)}&conversationId=conv-worker-b1`, 'cross-project conversationId'],
    [`/api/tasks?workspace=${encodeURIComponent(repoA)}&taskId=${encodeURIComponent(taskB1Key)}`, 'cross-project taskId'],
  ];
  for (const [url, label] of getRejects) {
    const r = await sidecar.request(url);
    assert.equal(r.json.ok, false, `GET ${label} must fail closed`);
    assert.ok(r.json.statusCode >= 400 && r.json.statusCode < 500, `GET ${label} must return 4xx statusCode`);
    assert.equal(r.json.serverInfo.apiRevision, 37);
  }

  // 4. POST /api/task_action is strictly POST-only (GET -> 405, _get -> 404)
  const getTaskAction = await sidecar.request(
    `/api/task_action?action=task_create&workspace=${encodeURIComponent(repoA)}&title=Bypass`,
  );
  assert.equal(getTaskAction.status, 405, 'GET /api/task_action must return 405 Method Not Allowed');
  const putTaskAction = await sidecar.request('/api/task_action', {
    method: 'PUT',
    body: { action: 'task_create', workspace: repoA, title: 'Bypass' },
  });
  assert.equal(putTaskAction.status, 405, 'PUT /api/task_action must return 405 Method Not Allowed');
  const getFallbackTaskAction = await sidecar.request(
    `/api/task_action_get?action=task_create&workspace=${encodeURIComponent(repoA)}&title=Bypass`,
  );
  assert.equal(getFallbackTaskAction.status, 404, '/api/task_action_get must not exist');

  // 5. POST /api/task_action security rejections (empty scope, '.', file: ?/#, worker impersonation, retired coord, cross-project)
  const postRejects = [
    [{ action: 'task_create', title: 'No scope' }, 'empty scope'],
    [{ action: 'task_create', workspaceKey: '*', title: 'Wildcard' }, 'wildcard scope'],
    [{ action: 'task_create', workspaceKey: '__proto__', title: 'Proto' }, 'proto scope'],
    [{ action: 'task_create', workspace: '.', coordinatorId: 'conv-coord-a', title: 'Dot path' }, 'relative dot workspace'],
    [{ action: 'task_create', workspaceKey: '.', coordinatorId: 'conv-coord-a', title: 'Dot key' }, 'relative dot workspaceKey'],
    [{ action: 'task_create', workspace: `${repoAFileUri}?x=1`, coordinatorId: 'conv-coord-a', title: 'Query URI' }, 'file URI with query'],
    [{ action: 'task_create', workspace: `${repoAFileUri}#h`, coordinatorId: 'conv-coord-a', title: 'Frag URI' }, 'file URI with fragment'],
    [{ action: 'task_create', workspace: repoA, coordinatorId: 'conv-worker-a1', title: 'Worker as coord' }, 'worker impersonating coordinatorId'],
    [{ action: 'task_create', workspace: repoA, conversationId: 'conv-worker-a1', title: 'Worker conv' }, 'worker conversationId in POST'],
    [{ action: 'task_create', conversationId: 'conv-worker-a1', title: 'Worker only' }, 'bare worker conversationId'],
    [{ action: 'task_create', workspace: repoUnbound, conversationId: 'conv-worker-unbound', title: 'Unbound worker' }, 'unbound worker'],
    [{ action: 'task_create', workspace: repoUnbound, title: 'No coordinator bound' }, 'unbound workspace'],
    [{ action: 'task_create', workspace: repoA, coordinatorId: 'conv-coord-retired-a', title: 'Retired coord' }, 'retired coordinatorId'],
    [{ action: 'task_create', workspace: repoA, conversationId: 'conv-coord-retired-a', title: 'Retired conv' }, 'retired conversationId'],
    [{ action: 'task_update', workspace: repoA, coordinatorId: 'conv-coord-a', taskId: taskB1Key, title: 'Hijack B' }, 'cross-project taskId'],
    [{ action: 'task_create', workspace: repoA, coordinatorId: 'conv-coord-a', title: 'Cross thread', threadId: 'pt-bbbb2222-thr-001' }, 'cross-project threadId in create'],
    [{ action: 'task_link_thread', workspace: repoA, coordinatorId: 'conv-coord-a', taskId: taskA1Key, threadId: 'pt-bbbb2222-thr-001' }, 'cross-project threadId in link'],
    [{ action: 'task_unlink_thread', workspace: repoA, coordinatorId: 'conv-coord-a', taskId: taskA1Key, threadId: 'pt-bbbb2222-thr-001' }, 'cross-project threadId in unlink'],
    [{ action: 'task_create', workspace: repoA, projectId: 'proj-b', coordinatorId: 'conv-coord-a', title: 'Proj mismatch' }, 'cross-project projectId'],
    [{ action: 'task_create', workspace: repoA, workspaceKey: keyB, coordinatorId: 'conv-coord-a', title: 'Key mismatch' }, 'cross-project workspaceKey'],
  ];
  for (const [body, label] of postRejects) {
    const r = await sidecar.request('/api/task_action', { method: 'POST', body });
    assert.equal(r.json.ok, false, `POST ${label} must fail closed`);
    assert.equal(r.json.action, body.action, `POST ${label} error response must echo action`);
    assert.ok(r.json.statusCode >= 400 && r.json.statusCode < 500, `POST ${label} must return 4xx statusCode`);
    assert.equal(r.json.serverInfo.apiRevision, 37);
  }

  // Also test rejectWorkerTarget: true when a coordinator slot itself points to a worker conversationId
  store.mutateRegistry((freshReg) => {
    freshReg.coordinators[keyUnbound] = {
      key: keyUnbound,
      conversationId: 'conv-worker-unbound',
      workspacePath: repoUnbound,
      repoRoot: repoUnbound,
    };
  });
  const rejectWorkerSlot = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_create',
      workspace: repoUnbound,
      title: 'Should reject worker target slot',
    },
  });
  assert.equal(rejectWorkerSlot.json.ok, false);
  assert.equal(rejectWorkerSlot.json.statusCode, 403);
  assert.match(rejectWorkerSlot.json.error, /Worker Thread|worker thread/i);
  store.mutateRegistry((freshReg) => {
    delete freshReg.coordinators[keyUnbound];
  });

  // 6. All 7 canonical TASK_ACTION_SET actions + unprefixed aliases (including `list`)
  const createRes = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_create',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      title: 'Stage 2 HTTP Task',
      issueRef: '#39',
      summary: 'Created via HTTP POST',
    },
  });
  assert.equal(createRes.json.ok, true);
  assert.equal(createRes.json.action, 'task_create');
  assert.equal(createRes.json.task.localId, 'tsk-003');
  assert.equal(createRes.json.serverInfo.apiRevision, 37);
  const task3Id = createRes.json.task.localId;

  const updateRes = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_update',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: task3Id,
      title: 'Stage 2 HTTP Task Updated',
      status: 'blocked',
      summary: 'Blocked waiting on review',
    },
  });
  assert.equal(updateRes.json.ok, true);
  assert.equal(updateRes.json.action, 'task_update');
  assert.equal(updateRes.json.task.status, 'blocked');
  assert.equal(updateRes.json.serverInfo.apiRevision, 37);

  // Link the dirty, unmerged worktree thread thr-002 to tsk-003
  const linkRes = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_link_thread',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: task3Id,
      threadId: 'thr-002',
    },
  });
  assert.equal(linkRes.json.ok, true);
  assert.equal(linkRes.json.action, 'task_link_thread');
  assert.deepEqual(linkRes.json.linkedThreadLocalIds, ['thr-002']);
  assert.equal(linkRes.json.serverInfo.apiRevision, 37);

  const completeRes = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_complete',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: task3Id,
      summary: 'Completed task 3',
    },
  });
  assert.equal(completeRes.json.ok, true);
  assert.equal(completeRes.json.action, 'task_complete');
  assert.equal(completeRes.json.task.status, 'completed');
  assert.equal(completeRes.json.remainingActiveCount, 1);
  assert.equal(completeRes.json.serverInfo.apiRevision, 37);

  // Archive task while dirty/unmerged worktree thread thr-002 is still linked -> MUST NOT delete worktree!
  const archiveRes = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_archive',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: task3Id,
    },
  });
  assert.equal(archiveRes.json.ok, true);
  assert.equal(archiveRes.json.action, 'task_archive');
  assert.equal(archiveRes.json.task.status, 'archived');
  assert.equal(archiveRes.json.remainingActiveCount, 1);
  assert.equal(archiveRes.json.remainingActiveThreads[0].localId, 'thr-002');
  assert.equal(archiveRes.json.serverInfo.apiRevision, 37);
  assert.equal(existsSync(dirtyWt), true, 'Archiving task MUST NOT delete dirty/unmerged worktree directory');
  assert.equal(
    readFileSync(join(dirtyWt, 'dirty-untracked.txt'), 'utf8'),
    'keep me intact\n',
    'Archiving task MUST NOT modify dirty files in worktree',
  );
  const regAfterArch = store.loadRegistry({ bypassCache: true });
  assert.equal(regAfterArch.threads['pt-aaaa1111-thr-002'].archived, false);

  const reopenRes = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_reopen',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: task3Id,
    },
  });
  assert.equal(reopenRes.json.ok, true);
  assert.equal(reopenRes.json.action, 'task_reopen');
  assert.equal(reopenRes.json.task.status, 'active');
  assert.equal(reopenRes.json.serverInfo.apiRevision, 37);

  const unlinkRes = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_unlink_thread',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: task3Id,
      threadId: 'thr-002',
    },
  });
  assert.equal(unlinkRes.json.ok, true);
  assert.equal(unlinkRes.json.action, 'task_unlink_thread');
  assert.deepEqual(unlinkRes.json.unlinkedThreadLocalIds, ['thr-002']);
  assert.equal(unlinkRes.json.serverInfo.apiRevision, 37);

  // Unprefixed action aliases (create, update, list, link_thread, unlink_thread, complete, archive)
  const aliasCreate = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'create',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      title: 'Alias Task',
    },
  });
  assert.equal(aliasCreate.json.ok, true);
  assert.equal(aliasCreate.json.action, 'create');
  const aliasTaskId = aliasCreate.json.task.localId;

  const aliasUpdate = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'update',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: aliasTaskId,
      summary: 'Alias updated',
    },
  });
  assert.equal(aliasUpdate.json.ok, true);
  assert.equal(aliasUpdate.json.action, 'update');

  const aliasList = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'list',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
    },
  });
  assert.equal(aliasList.json.ok, true);
  assert.equal(aliasList.json.action, 'list');
  assert.equal(aliasList.json.tasks.some((x) => x.localId === aliasTaskId), true);
  assert.equal(aliasList.json.serverInfo.apiRevision, 37);

  const aliasLink = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'link_thread',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: aliasTaskId,
      threadId: 'thr-002',
    },
  });
  assert.equal(aliasLink.json.ok, true);
  assert.equal(aliasLink.json.action, 'link_thread');

  const aliasComplete = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'complete',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: aliasTaskId,
    },
  });
  assert.equal(aliasComplete.json.ok, true);
  assert.equal(aliasComplete.json.action, 'complete');
  assert.equal(aliasComplete.json.task.status, 'completed');

  const aliasArchive = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'archive',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: aliasTaskId,
    },
  });
  assert.equal(aliasArchive.json.ok, true);
  assert.equal(aliasArchive.json.action, 'archive');
  assert.equal(aliasArchive.json.task.status, 'archived');
  assert.equal(existsSync(dirtyWt), true, 'Alias archive MUST NOT delete dirty worktree');

  const aliasUnlink = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'unlink_thread',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: aliasTaskId,
      threadId: 'thr-002',
    },
  });
  assert.equal(aliasUnlink.json.ok, true);
  assert.equal(aliasUnlink.json.action, 'unlink_thread');

  // 7. POST /api/dispatch with taskId: valid bind + fail-fast rejections before worktree/conversation creation
  const worktreesBaseA = join(env.tempRoot, '.worktrees', 'repo-a');
  const beforeWtEntries = readdirSync(worktreesBaseA).sort();
  const beforeCreateCalls = ls.createCalls.length;

  for (const [badBody, label] of [
    [
      {
        workspace: repoA,
        coordinatorId: 'conv-coord-a',
        title: 'Cross task dispatch',
        taskPrompt: 'Should fail fast',
        taskId: taskB1Key,
      },
      'cross-project taskId',
    ],
    [
      {
        workspace: repoA,
        coordinatorId: 'conv-coord-a',
        title: 'Missing task dispatch',
        taskPrompt: 'Should fail fast',
        taskId: 'tsk-999',
      },
      'missing taskId',
    ],
    [
      {
        workspace: repoA,
        coordinatorId: 'conv-coord-a',
        title: 'Archived task dispatch',
        taskPrompt: 'Should fail fast',
        taskId: 'tsk-002',
      },
      'archived taskId',
    ],
    [
      {
        workspace: '.',
        coordinatorId: 'conv-coord-a',
        title: 'Dot path task dispatch',
        taskPrompt: 'Should fail fast',
        taskId: 'tsk-001',
      },
      'relative dot workspace',
    ],
  ]) {
    const errDisp = await sidecar.request('/api/dispatch', {
      method: 'POST',
      body: badBody,
    });
    assert.equal(errDisp.json.ok, false, `POST /api/dispatch (${label}) must fail fast`);
    assert.ok(
      errDisp.json.statusCode >= 400 && errDisp.json.statusCode < 500,
      `POST /api/dispatch (${label}) must return 4xx statusCode (got ${errDisp.json.statusCode})`,
    );
    assert.equal(errDisp.json.serverInfo.apiRevision, 37);
  }
  assert.equal(ls.createCalls.length, beforeCreateCalls, 'Fail-fast dispatch MUST NOT call LS CreateConversation');
  assert.deepEqual(
    readdirSync(worktreesBaseA).sort(),
    beforeWtEntries,
    'Fail-fast dispatch MUST NOT leak any orphan Git worktree',
  );

  // Valid task-bound dispatch via POST /api/dispatch
  const okDisp = await sidecar.request('/api/dispatch', {
    method: 'POST',
    body: {
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      title: 'Bound via Sidecar dispatch',
      taskPrompt: 'Implement Stage 2 HTTP feature',
      taskId: 'tsk-001',
      createWorktree: false,
    },
  });
  assert.equal(okDisp.json.ok, true, JSON.stringify(okDisp.json));
  assert.equal(okDisp.json.serverInfo.apiRevision, 37);
  assert.equal(okDisp.json.thread.taskId, taskA1Key);
  assert.equal(okDisp.json.thread.taskLocalId, 'tsk-001');
  assert.equal(ls.createCalls.length, beforeCreateCalls + 1);
  assert.equal(
    [...ls.sendCalls, ...ls.createCalls].some((c) => JSON.stringify(c).includes('tsk-001')),
    true,
  );

  // Clean up test worktree before tempRoot removal
  execFileSync('git', ['worktree', 'remove', '--force', dirtyWt], { cwd: repoA, stdio: 'ignore' });
});

test('POST /api/task_action archiveThreads=true safely archives idle/clean-merged worktrees, preserves dirty/unmerged, skips running/bg-task threads, and keeps default archiveThreads=false container-only', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-arch-threads-');
  const repoA = join(env.tempRoot, 'repo-a');
  const repoB = join(env.tempRoot, 'repo-b');
  initGitRepo(repoA);
  initGitRepo(repoB);

  // 1. Clean & merged worktree (MUST be safely removed + branch deleted)
  const cleanWt = join(env.tempRoot, '.worktrees', 'repo-a', 'thr-101');
  mkdirSync(dirname(cleanWt), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-101-clean', cleanWt, 'main'], {
    cwd: repoA,
    stdio: 'ignore',
  });
  writeFileSync(join(cleanWt, 'clean-merged.txt'), 'merged cleanly\n', 'utf8');
  execFileSync('git', ['add', 'clean-merged.txt'], { cwd: cleanWt, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'clean work'], { cwd: cleanWt, stdio: 'ignore' });
  execFileSync('git', ['merge', '--no-ff', 'thread/thr-101-clean', '-m', 'merge clean branch'], {
    cwd: repoA,
    stdio: 'ignore',
  });

  // 2. Dirty & unmerged worktree (MUST archive thread record ONLY, keeping directory & branch intact)
  const dirtyWt = join(env.tempRoot, '.worktrees', 'repo-a', 'thr-102');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-102-dirty', dirtyWt, 'main'], {
    cwd: repoA,
    stdio: 'ignore',
  });
  writeFileSync(join(dirtyWt, 'unmerged.txt'), 'not merged yet\n', 'utf8');
  execFileSync('git', ['add', 'unmerged.txt'], { cwd: dirtyWt, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'unmerged commit'], { cwd: dirtyWt, stdio: 'ignore' });
  writeFileSync(join(dirtyWt, 'dirty.txt'), 'uncommitted change\n', 'utf8');

  // 3. Running worktree (MUST be skipped strictly and never archived or deleted)
  const runningWt = join(env.tempRoot, '.worktrees', 'repo-a', 'thr-104');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-104-run', runningWt, 'main'], {
    cwd: repoA,
    stdio: 'ignore',
  });

  t.after(() => {
    for (const wt of [cleanWt, dirtyWt, runningWt]) {
      try {
        if (existsSync(wt)) {
          execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: repoA, stdio: 'ignore' });
        }
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  // Transcript with a live pending background task for conv-bg-a6 (even though cached registry claims IDLE)
  const bgLogDir = join(env.appDataDir, 'brain', 'conv-bg-a6', '.system_generated', 'logs');
  mkdirSync(bgLogDir, { recursive: true });
  const nowIso = new Date().toISOString();
  writeFileSync(
    join(bgLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Run long test', created_at: nowIso }),
      JSON.stringify({
        step_index: 1,
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: conv-bg-a6/task-1\nRunning tests...',
        created_at: nowIso,
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const ls = await startMockLs(t, {
    projects: { 'proj-a': 'Project Alpha', 'proj-b': 'Project Beta' },
    conversations: {
      'conv-coord-a': {
        id: 'conv-coord-a',
        metadata: { projectId: 'proj-a' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      'conv-coord-b': {
        id: 'conv-coord-b',
        metadata: { projectId: 'proj-b' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      'conv-clean-a1': {
        id: 'conv-clean-a1',
        metadata: { projectId: 'proj-a' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      'conv-dirty-a2': {
        id: 'conv-dirty-a2',
        metadata: { projectId: 'proj-a' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      'conv-ro-a3': {
        id: 'conv-ro-a3',
        metadata: { projectId: 'proj-a' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      'conv-run-a4': {
        id: 'conv-run-a4',
        metadata: { projectId: 'proj-a' },
        state: { runState: 'RUN_STATE_RUNNING' },
      },
      'conv-live-run-a5': {
        id: 'conv-live-run-a5',
        metadata: { projectId: 'proj-a' },
        // Registry appears IDLE, but live LS reports RUNNING -> MUST skip
        state: { runState: 'RUN_STATE_RUNNING' },
      },
      'conv-bg-a6': {
        id: 'conv-bg-a6',
        metadata: { projectId: 'proj-a' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      'conv-default-a7': {
        id: 'conv-default-a7',
        metadata: { projectId: 'proj-a' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
    },
  });

  process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  const store = await import('../lib/store.mjs');
  const keyA = store.normalizeKey(repoA);
  const keyB = store.normalizeKey(repoB);

  const taskDefaultKey = 'pt-aaaa1111-tsk-001';
  const taskArchiveAllKey = 'pt-aaaa1111-tsk-002';
  const taskBKey = 'pt-bbbb2222-tsk-001';

  store.saveRegistry({
    version: 1,
    seq: 8,
    decisionSeq: 0,
    projectSeqs: { [keyA]: 7, [keyB]: 1 },
    taskSeqs: { [keyA]: 2, [keyB]: 1 },
    coordinators: {
      [keyA]: {
        key: keyA,
        conversationId: 'conv-coord-a',
        retiredCoordinatorIds: ['conv-coord-retired'],
        projectId: 'proj-a',
        workspacePath: repoA,
        repoRoot: repoA,
        defaultBranch: 'main',
      },
      [keyB]: {
        key: keyB,
        conversationId: 'conv-coord-b',
        projectId: 'proj-b',
        workspacePath: repoB,
        repoRoot: repoB,
        defaultBranch: 'main',
      },
    },
    threads: {
      'pt-aaaa1111-thr-001': {
        threadId: 'pt-aaaa1111-thr-001',
        localId: 'thr-001',
        displayId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        worktreePath: cleanWt,
        branch: 'thread/thr-101-clean',
        baseRef: 'main',
        conversationId: 'conv-clean-a1',
        coordinatorId: 'conv-coord-a',
        projectId: 'proj-a',
        taskId: taskArchiveAllKey,
        taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
        title: 'Clean merged worktree thread',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      'pt-aaaa1111-thr-002': {
        threadId: 'pt-aaaa1111-thr-002',
        localId: 'thr-002',
        displayId: 'thr-002',
        projectSeq: 2,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        worktreePath: dirtyWt,
        branch: 'thread/thr-102-dirty',
        baseRef: 'main',
        conversationId: 'conv-dirty-a2',
        coordinatorId: 'conv-coord-a',
        projectId: 'proj-a',
        taskId: taskArchiveAllKey,
        taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
        title: 'Dirty unmerged worktree thread',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      'pt-aaaa1111-thr-003': {
        threadId: 'pt-aaaa1111-thr-003',
        localId: 'thr-003',
        displayId: 'thr-003',
        projectSeq: 3,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: 'conv-ro-a3',
        coordinatorId: 'conv-coord-a',
        projectId: 'proj-a',
        taskId: taskArchiveAllKey,
        taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
        title: 'Read-only idle thread',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      'pt-aaaa1111-thr-004': {
        threadId: 'pt-aaaa1111-thr-004',
        localId: 'thr-004',
        displayId: 'thr-004',
        projectSeq: 4,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        worktreePath: runningWt,
        branch: 'thread/thr-104-run',
        baseRef: 'main',
        conversationId: 'conv-run-a4',
        coordinatorId: 'conv-coord-a',
        projectId: 'proj-a',
        taskId: taskArchiveAllKey,
        taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
        title: 'Running thread in registry',
        runState: 'RUN_STATE_RUNNING',
        bucket: 'working',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      'pt-aaaa1111-thr-005': {
        threadId: 'pt-aaaa1111-thr-005',
        localId: 'thr-005',
        displayId: 'thr-005',
        projectSeq: 5,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: 'conv-live-run-a5',
        coordinatorId: 'conv-coord-a',
        projectId: 'proj-a',
        taskId: taskArchiveAllKey,
        taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
        title: 'Live LS running thread',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      'pt-aaaa1111-thr-006': {
        threadId: 'pt-aaaa1111-thr-006',
        localId: 'thr-006',
        displayId: 'thr-006',
        projectSeq: 6,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: 'conv-bg-a6',
        coordinatorId: 'conv-coord-a',
        projectId: 'proj-a',
        taskId: taskArchiveAllKey,
        taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
        title: 'Pending bg-task thread',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      'pt-aaaa1111-thr-007': {
        threadId: 'pt-aaaa1111-thr-007',
        localId: 'thr-007',
        displayId: 'thr-007',
        projectSeq: 7,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: 'conv-default-a7',
        coordinatorId: 'conv-coord-a',
        projectId: 'proj-a',
        taskId: taskDefaultKey,
        taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
        title: 'Container-only task thread',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      'pt-bbbb2222-thr-001': {
        threadId: 'pt-bbbb2222-thr-001',
        localId: 'thr-001',
        displayId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyB,
        workspacePath: repoB,
        repoRoot: repoB,
        conversationId: 'conv-worker-b1',
        coordinatorId: 'conv-coord-b',
        projectId: 'proj-b',
        taskId: taskBKey,
        taskLinkUpdatedAt: '2026-12-01T00:00:00.000Z',
        title: 'Thread in B',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    },
    tasks: {
      [taskDefaultKey]: {
        taskKey: taskDefaultKey,
        id: 'tsk-001',
        localId: 'tsk-001',
        projectSeq: 1,
        workspaceKey: keyA,
        projectId: 'proj-a',
        coordinatorId: 'conv-coord-a',
        title: 'Container-Only Task',
        status: 'active',
        threadIds: ['pt-aaaa1111-thr-007'],
        threadLinks: {
          'pt-aaaa1111-thr-007': { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' },
        },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        statusUpdatedAt: '2026-12-01T00:00:00.000Z',
      },
      [taskArchiveAllKey]: {
        taskKey: taskArchiveAllKey,
        id: 'tsk-002',
        localId: 'tsk-002',
        projectSeq: 2,
        workspaceKey: keyA,
        projectId: 'proj-a',
        coordinatorId: 'conv-coord-a',
        title: 'Archive With Threads Task',
        status: 'active',
        threadIds: [
          'pt-aaaa1111-thr-001',
          'pt-aaaa1111-thr-002',
          'pt-aaaa1111-thr-003',
          'pt-aaaa1111-thr-004',
          'pt-aaaa1111-thr-005',
          'pt-aaaa1111-thr-006',
        ],
        threadLinks: {
          'pt-aaaa1111-thr-001': { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' },
          'pt-aaaa1111-thr-002': { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' },
          'pt-aaaa1111-thr-003': { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' },
          'pt-aaaa1111-thr-004': { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' },
          'pt-aaaa1111-thr-005': { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' },
          'pt-aaaa1111-thr-006': { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' },
        },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        statusUpdatedAt: '2026-12-01T00:00:00.000Z',
      },
      [taskBKey]: {
        taskKey: taskBKey,
        id: 'tsk-001',
        localId: 'tsk-001',
        projectSeq: 1,
        workspaceKey: keyB,
        projectId: 'proj-b',
        coordinatorId: 'conv-coord-b',
        title: 'Task B',
        status: 'active',
        threadIds: ['pt-bbbb2222-thr-001'],
        threadLinks: {
          'pt-bbbb2222-thr-001': { state: 'linked', updatedAt: '2026-12-01T00:00:00.000Z' },
        },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        statusUpdatedAt: '2026-12-01T00:00:00.000Z',
      },
    },
    decisions: {},
    dismissedAutoDecisions: {},
    inFlightAutoDecisions: {},
    watchdogState: {},
  });

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
    cwd: REPO_ROOT,
  });

  // A. Fail-closed checks with archiveThreads: true (cross-project, retired coord, worker session)
  for (const [body, label] of [
    [
      {
        action: 'archive',
        workspace: repoA,
        coordinatorId: 'conv-coord-a',
        taskId: taskBKey,
        archiveThreads: true,
      },
      'cross-project task',
    ],
    [
      {
        action: 'archive',
        workspace: repoA,
        coordinatorId: 'conv-coord-retired',
        taskId: 'tsk-002',
        archiveThreads: true,
      },
      'retired coordinator',
    ],
    [
      {
        action: 'archive',
        workspace: repoA,
        coordinatorId: 'conv-ro-a3',
        taskId: 'tsk-002',
        archiveThreads: true,
      },
      'worker impersonating coordinator',
    ],
  ]) {
    const rej = await sidecar.request('/api/task_action', { method: 'POST', body });
    assert.equal(rej.json.ok, false, `archiveThreads=true ${label} must fail closed`);
    assert.ok(rej.json.statusCode >= 400 && rej.json.statusCode < 500);
    assert.equal(rej.json.serverInfo.apiRevision, 37);
  }
  const regAfterFailClosed = store.loadRegistry({ bypassCache: true });
  assert.equal(regAfterFailClosed.tasks[taskBKey].status, 'active');
  assert.equal(regAfterFailClosed.threads['pt-bbbb2222-thr-001'].archived, false);
  assert.equal(regAfterFailClosed.threads['pt-aaaa1111-thr-001'].archived, false);

  // B. Default archiveThreads: false keeps container-only archive behavior
  const defaultRes = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_archive',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-001',
      archiveThreads: false,
    },
  });
  assert.equal(defaultRes.json.ok, true);
  assert.equal(defaultRes.json.action, 'task_archive');
  assert.equal(defaultRes.json.task.status, 'archived');
  assert.equal(defaultRes.json.archiveThreads, undefined);
  assert.equal(defaultRes.json.threadArchiveSummary, undefined);
  assert.equal(defaultRes.json.serverInfo.apiRevision, 37);
  assert.equal(store.loadRegistry({ bypassCache: true }).threads['pt-aaaa1111-thr-007'].archived, false);

  // C. archiveThreads: true archives idle readonly + clean merged worktree, preserves dirty/unmerged worktree, skips running/live-running/bg-task threads
  const withThreadsRes = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'archive',
      workspace: repoA,
      coordinatorId: 'conv-coord-a',
      taskId: 'tsk-002',
      archiveThreads: true,
    },
  });
  assert.equal(withThreadsRes.json.ok, true, JSON.stringify(withThreadsRes.json));
  assert.equal(withThreadsRes.json.action, 'archive');
  assert.equal(withThreadsRes.json.archiveThreads, true);
  assert.equal(withThreadsRes.json.task.status, 'archived');
  assert.equal(withThreadsRes.json.serverInfo.apiRevision, 37);

  const summary = withThreadsRes.json.threadArchiveSummary;
  assert.ok(summary);
  assert.deepEqual(summary.archivedThreadIds.sort(), ['thr-001', 'thr-002', 'thr-003']);
  assert.deepEqual(summary.skippedRunningThreadIds.sort(), ['thr-004', 'thr-005', 'thr-006']);
  assert.deepEqual(summary.failedThreads, []);
  assert.equal(summary.worktreeRemovedCount, 1);
  assert.equal(summary.worktreePreservedCount, 1);

  // Clean merged worktree directory & branch must be removed
  assert.equal(existsSync(cleanWt), false, 'Clean merged worktree directory must be removed');
  const branchesAfter = execFileSync('git', ['branch', '--list'], { cwd: repoA, encoding: 'utf8' });
  assert.equal(branchesAfter.includes('thread/thr-101-clean'), false, 'Clean merged branch must be deleted');

  // Dirty/unmerged worktree directory & branch must remain intact
  assert.equal(existsSync(dirtyWt), true, 'Dirty/unmerged worktree directory must be preserved');
  assert.equal(readFileSync(join(dirtyWt, 'dirty.txt'), 'utf8'), 'uncommitted change\n');
  assert.equal(branchesAfter.includes('thread/thr-102-dirty'), true, 'Unmerged branch must be preserved');

  // Running worktree & threads must remain untouched and unarchived
  assert.equal(existsSync(runningWt), true, 'Running thread worktree must remain untouched');
  const regFinal = store.loadRegistry({ bypassCache: true });
  assert.equal(regFinal.threads['pt-aaaa1111-thr-001'].archived, true);
  assert.equal(regFinal.threads['pt-aaaa1111-thr-002'].archived, true);
  assert.equal(regFinal.threads['pt-aaaa1111-thr-003'].archived, true);
  assert.equal(regFinal.threads['pt-aaaa1111-thr-004'].archived, false);
  assert.equal(regFinal.threads['pt-aaaa1111-thr-005'].archived, false);
  assert.equal(regFinal.threads['pt-aaaa1111-thr-006'].archived, false);
  assert.equal(withThreadsRes.json.remainingActiveCount, 3);
});

test('POST /api/task_action archiveThreads=true Fail-Closed on LS timeout/500/unspecified runState and accurate canceled->resumed idle vs running handling ([P1-1][P1-2])', async (t) => {
  const env = createTempEnv(t, 'pt-tasks-p1-probe-');
  const repoA = join(env.tempRoot, 'repo-probe');
  initGitRepo(repoA);

  const makeCleanMergedWt = (name) => {
    const wt = join(env.tempRoot, '.worktrees', 'repo-probe', name);
    mkdirSync(dirname(wt), { recursive: true });
    const branch = `thread/${name}`;
    execFileSync('git', ['worktree', 'add', '-b', branch, wt, 'main'], {
      cwd: repoA,
      stdio: 'ignore',
    });
    writeFileSync(join(wt, `${name}.txt`), `${name}\n`, 'utf8');
    execFileSync('git', ['add', `${name}.txt`], { cwd: wt, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', `work ${name}`], { cwd: wt, stdio: 'ignore' });
    execFileSync('git', ['merge', '--no-ff', branch, '-m', `merge ${name}`], {
      cwd: repoA,
      stdio: 'ignore',
    });
    return { wt, branch };
  };

  const wtTimeout = makeCleanMergedWt('thr-201-timeout');
  const wt500 = makeCleanMergedWt('thr-202-http500');
  const wtUnspec = makeCleanMergedWt('thr-203-unspec');
  const wt404 = makeCleanMergedWt('thr-204-notfound');
  const wtCancelResumedIdle = makeCleanMergedWt('thr-205-cancel-idle');
  const wtCancelResumedRun = makeCleanMergedWt('thr-206-cancel-run');

  t.after(() => {
    for (const wt of [
      wtTimeout.wt,
      wt500.wt,
      wtUnspec.wt,
      wt404.wt,
      wtCancelResumedIdle.wt,
      wtCancelResumedRun.wt,
    ]) {
      try {
        if (existsSync(wt)) {
          execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: repoA, stdio: 'ignore' });
        }
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  const nowMs = Date.now();
  const tOld = new Date(nowMs - 60000).toISOString();
  const tCancel = new Date(nowMs - 40000).toISOString();
  const tResumedUser = new Date(nowMs - 20000).toISOString();
  const tResumedDone = new Date(nowMs - 10000).toISOString();
  const tRecentCancel = new Date(nowMs - 2000).toISOString();
  const tBeforeRecentCancel = new Date(nowMs - 3000).toISOString();

  // Transcript for conv-cancel-resumed-idle: canceled earlier, resumed in native session, and finished (now RUN_STATE_IDLE)
  const dirCancelIdle = join(env.appDataDir, 'brain', 'conv-cancel-resumed-idle', '.system_generated', 'logs');
  mkdirSync(dirCancelIdle, { recursive: true });
  writeFileSync(
    join(dirCancelIdle, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'initial task', created_at: tOld }),
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'resumed follow-up', created_at: tResumedUser }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'Resumed turn completed.', created_at: tResumedDone }),
    ].join('\n') + '\n',
    'utf8',
  );

  // Transcript for conv-cancel-resumed-run: canceled earlier, resumed with background task + interim planner summary;
  // registry cached RUN_STATE_IDLE, but live LS reports RUN_STATE_RUNNING so peekLiveActivity MUST receive RUN_STATE_RUNNING
  // first (clearOnFinalSummary: false) and detect the active turn / background task!
  const dirCancelRun = join(env.appDataDir, 'brain', 'conv-cancel-resumed-run', '.system_generated', 'logs');
  mkdirSync(dirCancelRun, { recursive: true });
  writeFileSync(
    join(dirCancelRun, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'initial task', created_at: tOld }),
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'resumed long work', created_at: tResumedUser }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: conv-cancel-resumed-run/task-1\nStill running',
        created_at: tResumedUser,
      }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Interim note', created_at: tResumedDone }),
    ].join('\n') + '\n',
    'utf8',
  );

  const ls = await startMockLs(t, {
    projects: { 'proj-probe': 'Project Probe' },
    conversations: {
      'conv-coord-p': {
        id: 'conv-coord-p',
        metadata: { projectId: 'proj-probe' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      'conv-timeout': {
        __delayMs: 2200,
        id: 'conv-timeout',
        metadata: { projectId: 'proj-probe' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      'conv-500': {
        __status: 500,
        __rawBody: { error: 'mock 500 error' },
      },
      'conv-missing-rs': {
        id: 'conv-missing-rs',
        metadata: { projectId: 'proj-probe' },
        state: {},
      },
      'conv-unspec-rs': {
        id: 'conv-unspec-rs',
        metadata: { projectId: 'proj-probe' },
        state: { runState: 'RUN_STATE_UNSPECIFIED' },
      },
      // conv-404 intentionally omitted -> HTTP 404
      'conv-ls-archived': {
        id: 'conv-ls-archived',
        metadata: { projectId: 'proj-probe' },
        annotations: { archived: true },
        state: {},
      },
      'conv-cancel-resumed-idle': {
        id: 'conv-cancel-resumed-idle',
        metadata: { projectId: 'proj-probe' },
        state: { runState: 'RUN_STATE_IDLE', updateTime: tResumedDone },
      },
      'conv-cancel-resumed-run': {
        id: 'conv-cancel-resumed-run',
        metadata: { projectId: 'proj-probe' },
        state: { runState: 'RUN_STATE_RUNNING', updateTime: tResumedDone },
      },
      'conv-cancel-stale-run': {
        id: 'conv-cancel-stale-run',
        metadata: { projectId: 'proj-probe' },
        state: { runState: 'RUN_STATE_RUNNING', updateTime: tBeforeRecentCancel },
      },
      'conv-unconsumed-pending': {
        id: 'conv-unconsumed-pending',
        metadata: { projectId: 'proj-probe' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
    },
  });

  process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  const store = await import('../lib/store.mjs');
  const keyP = store.normalizeKey(repoA);
  const taskKey = 'pt-pppp1111-tsk-001';

  const makeThread = (seq, id, lid, extra) => ({
    threadId: id,
    localId: lid,
    displayId: lid,
    projectSeq: seq,
    workspaceKey: keyP,
    workspacePath: repoA,
    repoRoot: repoA,
    coordinatorId: 'conv-coord-p',
    projectId: 'proj-probe',
    taskId: taskKey,
    taskLinkUpdatedAt: tOld,
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    createdAt: tOld,
    ...extra,
  });

  const ids = [
    ['pt-pppp1111-thr-001', 'thr-001', { title: 'Timeout', conversationId: 'conv-timeout', worktreePath: wtTimeout.wt, branch: wtTimeout.branch, baseRef: 'main' }],
    ['pt-pppp1111-thr-002', 'thr-002', { title: 'HTTP 500', conversationId: 'conv-500', worktreePath: wt500.wt, branch: wt500.branch, baseRef: 'main' }],
    ['pt-pppp1111-thr-003', 'thr-003', { title: 'Missing runState', conversationId: 'conv-missing-rs' }],
    ['pt-pppp1111-thr-004', 'thr-004', { title: 'Unspecified runState', conversationId: 'conv-unspec-rs', worktreePath: wtUnspec.wt, branch: wtUnspec.branch, baseRef: 'main' }],
    ['pt-pppp1111-thr-005', 'thr-005', { title: '404 Missing Conv', conversationId: 'conv-404', worktreePath: wt404.wt, branch: wt404.branch, baseRef: 'main' }],
    ['pt-pppp1111-thr-006', 'thr-006', { title: 'LS Archived Conv', conversationId: 'conv-ls-archived' }],
    ['pt-pppp1111-thr-007', 'thr-007', { title: 'Canceled Resumed Idle', conversationId: 'conv-cancel-resumed-idle', canceledAt: tCancel, canceledStepIndex: 0, worktreePath: wtCancelResumedIdle.wt, branch: wtCancelResumedIdle.branch, baseRef: 'main' }],
    ['pt-pppp1111-thr-008', 'thr-008', { title: 'Canceled Resumed Running', conversationId: 'conv-cancel-resumed-run', canceledAt: tCancel, canceledStepIndex: 0, worktreePath: wtCancelResumedRun.wt, branch: wtCancelResumedRun.branch, baseRef: 'main' }],
    ['pt-pppp1111-thr-009', 'thr-009', { title: 'Canceled Stale Running', conversationId: 'conv-cancel-stale-run', canceledAt: tRecentCancel, canceledStepIndex: 0 }],
    ['pt-pppp1111-thr-010', 'thr-010', { title: 'Unconsumed Pending', conversationId: 'conv-unconsumed-pending', pendingUserMessages: [{ id: 'pm-1', text: 'Not in transcript yet', createdAt: tResumedDone }] }],
  ];

  const threadsMap = {};
  const linksMap = {};
  ids.forEach(([id, lid, extra], idx) => {
    threadsMap[id] = makeThread(idx + 1, id, lid, extra);
    linksMap[id] = { state: 'linked', updatedAt: tOld };
  });

  store.saveRegistry({
    version: 1,
    seq: ids.length,
    decisionSeq: 0,
    projectSeqs: { [keyP]: ids.length },
    taskSeqs: { [keyP]: 1 },
    coordinators: {
      [keyP]: {
        key: keyP,
        conversationId: 'conv-coord-p',
        projectId: 'proj-probe',
        workspacePath: repoA,
        repoRoot: repoA,
        defaultBranch: 'main',
      },
    },
    threads: threadsMap,
    tasks: {
      [taskKey]: {
        taskKey,
        id: 'tsk-001',
        localId: 'tsk-001',
        projectSeq: 1,
        workspaceKey: keyP,
        projectId: 'proj-probe',
        coordinatorId: 'conv-coord-p',
        title: 'Fail-Closed Probe & Cancel Resume Task',
        status: 'active',
        threadIds: ids.map(([id]) => id),
        threadLinks: linksMap,
        createdAt: tOld,
        updatedAt: tOld,
        statusUpdatedAt: tOld,
      },
    },
    decisions: {},
    dismissedAutoDecisions: {},
    inFlightAutoDecisions: {},
    watchdogState: {},
  });

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
    cwd: REPO_ROOT,
  });

  const res = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_archive',
      workspace: repoA,
      coordinatorId: 'conv-coord-p',
      taskId: 'tsk-001',
      archiveThreads: true,
    },
  });
  assert.equal(res.json.ok, true, JSON.stringify(res.json));
  assert.equal(res.json.task.status, 'archived');

  const summary = res.json.threadArchiveSummary;
  assert.deepEqual(
    summary.archivedThreadIds.sort(),
    ['thr-005', 'thr-006', 'thr-007', 'thr-009'],
    JSON.stringify(summary),
  );
  assert.deepEqual(
    summary.skippedRunningThreadIds.sort(),
    ['thr-008', 'thr-010'],
    JSON.stringify(summary),
  );
  assert.deepEqual(
    summary.failedThreads.map((f) => f.threadId).sort(),
    ['thr-001', 'thr-002', 'thr-003', 'thr-004'],
    JSON.stringify(summary),
  );
  assert.equal(summary.worktreeRemovedCount, 2);
  assert.equal(summary.worktreePreservedCount, 0);

  // Fail-closed / running worktrees MUST NOT be deleted or archived
  assert.equal(existsSync(wtTimeout.wt), true);
  assert.equal(existsSync(wt500.wt), true);
  assert.equal(existsSync(wtUnspec.wt), true);
  assert.equal(existsSync(wtCancelResumedRun.wt), true);

  // Safe clean merged worktrees for 404 & canceled->resumed->idle MUST be removed
  assert.equal(existsSync(wt404.wt), false);
  assert.equal(existsSync(wtCancelResumedIdle.wt), false);

  const regAfter = store.loadRegistry({ bypassCache: true });
  for (const id of ['pt-pppp1111-thr-001', 'pt-pppp1111-thr-002', 'pt-pppp1111-thr-003', 'pt-pppp1111-thr-004', 'pt-pppp1111-thr-008', 'pt-pppp1111-thr-010']) {
    assert.equal(regAfter.threads[id].archived, false, `${id} must stay unarchived`);
  }
  for (const id of ['pt-pppp1111-thr-005', 'pt-pppp1111-thr-006', 'pt-pppp1111-thr-007', 'pt-pppp1111-thr-009']) {
    assert.equal(regAfter.threads[id].archived, true, `${id} must be archived`);
  }
});

test('Issue #76 Phase 1 Sidecar HTTP API: /api/tasks & /api/task_action labels CRUD, fail-closed 400, and /api/state archivedTasksDigest parity (rev 37)', async (t) => {
  const env = createTempEnv(t, 'pt-sidecar-labels-');
  const repoA = join(env.tempRoot, 'repo-labels-http');
  initGitRepo(repoA);

  const ls = await startMockLs(t, {
    projects: { 'proj-lbl-http': 'Labels Project' },
    conversations: {
      'conv-coord-lbl-http': {
        id: 'conv-coord-lbl-http',
        metadata: { projectId: 'proj-lbl-http' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
      'conv-lbl-worker': {
        id: 'conv-lbl-worker',
        metadata: { projectId: 'proj-lbl-http' },
        state: { runState: 'RUN_STATE_IDLE' },
      },
    },
  });

  process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  const store = await import('../lib/store.mjs');
  const keyA = store.normalizeKey(repoA);
  store.saveRegistry({
    version: 1,
    seq: 1,
    decisionSeq: 0,
    projectSeqs: { [keyA]: 1 },
    taskSeqs: { [keyA]: 0 },
    coordinators: {
      [keyA]: {
        key: keyA,
        conversationId: 'conv-coord-lbl-http',
        projectId: 'proj-lbl-http',
        workspacePath: repoA,
        repoRoot: repoA,
        defaultBranch: 'main',
      },
    },
    threads: {
      'pt-lbl00001-thr-001': {
        threadId: 'pt-lbl00001-thr-001',
        localId: 'thr-001',
        displayId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: 'conv-lbl-worker',
        coordinatorId: 'conv-coord-lbl-http',
        projectId: 'proj-lbl-http',
        title: 'Active worker for degraded parity',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    },
    tasks: {},
    decisions: {},
    dismissedAutoDecisions: {},
    inFlightAutoDecisions: {},
    watchdogState: {},
  });

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
    syncBudgetMs: 120,
    cwd: REPO_ROOT,
  });

  // 1. Create with labels + issueRef preservation & JSON-string array parsing
  const create1 = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_create',
      workspace: repoA,
      coordinatorId: 'conv-coord-lbl-http',
      title: 'HTTP Labels Task 1',
      issueRef: 'https://github.com/agy-plugins/APT/issues/76',
      labels: ['  v2.8.0  ', 'V2.8.0', 'Backend', ''],
    },
  });
  assert.equal(create1.status, 200);
  assert.equal(create1.json.ok, true);
  assert.equal(create1.json.serverInfo.apiRevision, 37);
  assert.equal(create1.json.serverInfo.capabilities.length, 47);
  assert.deepEqual(create1.json.task.labels, ['v2.8.0', 'Backend']);
  assert.equal(create1.json.task.issueRef, 'https://github.com/agy-plugins/APT/issues/76');

  const create2 = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'create',
      workspace: repoA,
      coordinatorId: 'conv-coord-lbl-http',
      title: 'HTTP Labels Task 2',
      labels: '["API","Phase-1"]',
    },
  });
  assert.equal(create2.json.ok, true);
  assert.deepEqual(create2.json.task.labels, ['API', 'Phase-1']);

  // 2. Fail-closed 400 invalid_request on bad labels
  for (const badLabels of [
    'not-an-array',
    null,
    123,
    ['ok', 42],
    ['bad\nline'],
    ['bad\rline'],
    ['bad\0byte'],
    ['x'.repeat(33)],
    Array.from({ length: 13 }, (_, i) => `l-${i}`),
  ]) {
    const badCreate = await sidecar.request('/api/task_action', {
      method: 'POST',
      body: {
        action: 'task_create',
        workspace: repoA,
        coordinatorId: 'conv-coord-lbl-http',
        title: 'Should reject invalid labels',
        labels: badLabels,
      },
    });
    assert.equal(badCreate.json.ok, false);
    assert.equal(badCreate.json.statusCode, 400);
    assert.equal(badCreate.json.errorCode, 'invalid_request');
    assert.match(badCreate.json.error, /Invalid labels/);
  }

  // 3. Update omitting labels keeps existing; updating labels updates; [] clears
  const updTitle = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_update',
      workspace: repoA,
      coordinatorId: 'conv-coord-lbl-http',
      taskId: create1.json.task.localId,
      title: 'HTTP Labels Task 1 Renamed',
    },
  });
  assert.equal(updTitle.json.ok, true);
  assert.deepEqual(updTitle.json.task.labels, ['v2.8.0', 'Backend']);
  assert.equal(updTitle.json.task.issueRef, 'https://github.com/agy-plugins/APT/issues/76');

  const updBeforeNeg = updTitle.json.task;
  for (const [badUpdateLabels, desc] of [
    [null, 'null'],
    ['not-an-array', 'plain string'],
    ['{"labels":["a"]}', 'JSON object string'],
    ['"just-a-string"', 'JSON string literal'],
    ['[123, true]', 'JSON array of non-strings'],
    ['[bad', 'malformed JSON array string'],
    [['not found retired forbidden archived ' + 'x'.repeat(10)], 'overlong label with keyword substrings'],
  ]) {
    const updBad = await sidecar.request('/api/task_action', {
      method: 'POST',
      body: {
        action: 'task_update',
        workspace: repoA,
        coordinatorId: 'conv-coord-lbl-http',
        taskId: create1.json.task.localId,
        labels: badUpdateLabels,
      },
    });
    assert.equal(updBad.json.ok, false, `task_update(${desc}) must fail closed`);
    assert.equal(updBad.json.statusCode, 400, `task_update(${desc}) must return 400`);
    assert.equal(updBad.json.errorCode, 'invalid_request', `task_update(${desc}) errorCode must be invalid_request`);
  }
  const verifyAfterNeg = await sidecar.request(
    `/api/tasks?workspace=${encodeURIComponent(repoA)}&taskId=${encodeURIComponent(create1.json.task.localId)}`,
  );
  assert.deepEqual(verifyAfterNeg.json.task.labels, updBeforeNeg.labels);
  assert.equal(verifyAfterNeg.json.task.updatedAt, updBeforeNeg.updatedAt, 'rejected task_update must not mutate updatedAt');

  // 4. GET /api/tasks + optional ?label= / ?query= filtering
  const listRes = await sidecar.request(
    `/api/tasks?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-lbl-http`,
  );
  assert.equal(listRes.json.ok, true);
  assert.equal(listRes.json.archivedTasksDigest, '0:empty');
  assert.equal(listRes.json.tasks.length, 2);
  const t1Listed = listRes.json.tasks.find((x) => x.localId === create1.json.task.localId);
  assert.deepEqual(t1Listed.labels, ['v2.8.0', 'Backend']);

  const filterLabel = await sidecar.request(
    `/api/tasks?workspace=${encodeURIComponent(repoA)}&label=BACKEND`,
  );
  assert.equal(filterLabel.json.total, 1);
  assert.equal(filterLabel.json.tasks[0].localId, create1.json.task.localId);

  const filterQuery = await sidecar.request(
    `/api/tasks?workspace=${encodeURIComponent(repoA)}&query=Phase-1`,
  );
  assert.equal(filterQuery.json.total, 1);
  assert.equal(filterQuery.json.tasks[0].localId, create2.json.task.localId);

  // 5. Archive task 2 & verify /api/state (live & degraded) archivedTasksDigest updates on in-place edit
  await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_archive',
      workspace: repoA,
      coordinatorId: 'conv-coord-lbl-http',
      taskId: create2.json.task.localId,
    },
  });

  const state0 = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-lbl-http`,
  );
  assert.notEqual(state0.json.degraded, true);
  assert.equal(state0.json.archivedTasksCount, 1);
  assert.notEqual(state0.json.archivedTasksDigest, '0:empty');
  assert.deepEqual(state0.json.tasks[0].labels, ['v2.8.0', 'Backend']);

  // Edit archived task's labels in-place -> archivedTasksCount stays 1, archivedTasksDigest changes on both live & degraded!
  await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_update',
      workspace: repoA,
      coordinatorId: 'conv-coord-lbl-http',
      taskId: create2.json.task.localId,
      labels: ['API', 'Phase-1', 'Updated'],
      summary: 'Archived edited in-place',
    },
  });

  const state1 = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-lbl-http`,
  );
  assert.notEqual(state1.json.degraded, true);
  assert.equal(state1.json.archivedTasksCount, 1);
  assert.notEqual(state1.json.archivedTasksDigest, state0.json.archivedTasksDigest);

  // Clear labels via []
  const clearRes = await sidecar.request('/api/task_action', {
    method: 'POST',
    body: {
      action: 'task_update',
      workspace: repoA,
      coordinatorId: 'conv-coord-lbl-http',
      taskId: create2.json.task.localId,
      labels: [],
    },
  });
  assert.equal(clearRes.json.ok, true);
  assert.deepEqual(clearRes.json.task.labels, []);

  const state2 = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-lbl-http`,
  );
  assert.notEqual(state2.json.degraded, true, 'live state2 comparison baseline must not be degraded');
  assert.notEqual(state2.json.archivedTasksDigest, state1.json.archivedTasksDigest);

  // archivedOnly=1 contract: omit archivedTasksDigest so it never overwrites normal cache with '0:empty'
  const archOnlyState = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-lbl-http&archivedOnly=1`,
  );
  assert.equal(archOnlyState.status, 200);
  assert.equal('archivedTasksDigest' in archOnlyState.json, false);

  // Verify degraded sync_timeout snapshot returns exact same archivedTasksCount, archivedTasksDigest & labels
  ls.setDelayMs(450);
  const state2Degraded = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-lbl-http`,
  );
  ls.setDelayMs(0);
  assert.equal(state2Degraded.json.degraded, true);
  assert.equal(state2Degraded.json.archivedTasksCount, 1);
  assert.equal(state2Degraded.json.archivedTasksDigest, state2.json.archivedTasksDigest);
  assert.deepEqual(state2Degraded.json.tasks[0].labels, ['v2.8.0', 'Backend']);
});

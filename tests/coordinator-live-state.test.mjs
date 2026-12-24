import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { resetDbPerfStats } from '../lib/db.mjs';
import { resetLsEndpointCache } from '../lib/ls-client.mjs';
import {
  buildCachedStateSnapshot,
  getCachedCoordinatorLiveState,
  getStorePerfCounters,
  invalidateCoordinatorLiveCache,
  normalizeKey,
  probeCoordinatorLiveState,
  recordCoordinatorCancelWatermark,
  resetCoordinatorLiveCache,
  resetStorePerfCaches,
  saveRegistry,
  syncThreads,
} from '../lib/store.mjs';
import { peekLiveActivity, resetTranscriptCaches } from '../lib/transcript.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = resolve(THIS_DIR, '..');

function createIsolatedEnv(t, prefix = 'pt-coord-live-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const brainDir = join(appDataDir, 'brain');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  t.after(() => {
    resetStorePerfCaches();
    resetTranscriptCaches();
    resetLsEndpointCache();
    removeTestTempDir(tempRoot);
  });
  return { tempRoot, geminiDir, appDataDir, stateDir, brainDir };
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetLsEndpointCache();
    resetStorePerfCaches();
    resetTranscriptCaches();
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function writeTranscript(brainDir, conversationId, entries) {
  const dir = join(brainDir, conversationId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'transcript.jsonl'),
    `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`,
    'utf8',
  );
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function startMockLs(t, { conversations = {}, defaultDelayMs = 0 } = {}) {
  let delayMs = Number(defaultDelayMs) || 0;
  const getConvCalls = [];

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
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      res.setHeader('Content-Type', 'application/json');

      if (path.endsWith('/GetConversation')) {
        const cid = String(body.conversationId || body.id || '');
        getConvCalls.push({ cid, at: Date.now() });
        const conv = conversations[cid] || null;
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        if (Number(conv.__delayMs) > 0) {
          await new Promise((r) => setTimeout(r, Number(conv.__delayMs)));
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (path.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.end(JSON.stringify({ generatorMetadata: [] }));
        return;
      }
      if (path.endsWith('/GetCascadeModelConfigData')) {
        res.end(JSON.stringify({ clientModelConfigs: [] }));
        return;
      }
      if (path.endsWith('/ReadProject')) {
        res.end(JSON.stringify({}));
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
          // Ignore close errors
        }
      });
      resolveFn({
        address: `127.0.0.1:${addr.port}`,
        getConvCalls,
        clearCalls() {
          getConvCalls.length = 0;
        },
        setDelayMs(nextMs) {
          delayMs = Number(nextMs) || 0;
        },
      });
    });
  });
}

async function startSidecarServer(t, { tempRoot, geminiDir, appDataDir, lsAddress, syncBudgetMs = 250 }) {
  const sdkStub = join(tempRoot, 'sidecar-sdk-stub.mjs');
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
await import(pathToFileURL(${JSON.stringify(join(WORKTREE_ROOT, 'sidecars/threads/main.mjs'))}).href);

const routes = globalThis.__PT_ROUTES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  const route = routes.find((r) => r.path === u.pathname && r.method === method);
  if (!route) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
    return;
  }
  const data = Object.fromEntries(u.searchParams.entries());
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
    cwd: WORKTREE_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'test-coord-live-csrf',
        PROJECT_THREADS_PLUGIN_ROOT: WORKTREE_ROOT,
        APT_STATE_SYNC_BUDGET_MS: String(syncBudgetMs),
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
      rejectFn(new Error(`Sidecar server timeout: stdout=${outBuf} stderr=${errBuf}`));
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
    async getJson(path) {
      const res = await fetch(`${baseUrl}${path}`);
      return { status: res.status, json: await res.json() };
    },
  };
}

test('probeCoordinatorLiveState: running state (update_steps + tool), idle state clearing, label cap <= 120, and unbound null', async (t) => {
  const env = createIsolatedEnv(t, 'pt-coord-live-states-');
  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
    },
    async () => {
      // 1. Unbound coordinator -> null
      assert.equal(await probeCoordinatorLiveState(''), null);
      assert.equal(await probeCoordinatorLiveState('   '), null);
      assert.equal(await probeCoordinatorLiveState(null), null);

      const coordId = 'conv-coord-live-001';
      const stepIso = '2026-12-03T09:15:30.000Z';
      writeTranscript(env.brainDir, coordId, [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Please coordinate tsk-023' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'update_steps',
              args: {
                steps: [
                  { title: '查阅项目记忆', status: 'done' },
                  { title: '实现后端实时探针', status: 'in_progress' },
                  { title: '运行单测校验', status: 'pending' },
                ],
              },
            },
            {
              name: 'call_mcp_tool',
              args: { ServerName: 'apt_coordinator', ToolName: 'dispatch_thread' },
            },
          ],
        },
      ]);

      // 2. Running state with update_steps + activeTool
      let mockRunState = 'RUN_STATE_RUNNING';
      const liveRunning = await probeCoordinatorLiveState(coordId, {
        forceRefresh: true,
        getConversation: async () => ({
          conversation: {
            id: coordId,
            state: { runState: mockRunState, updateTime: stepIso },
          },
        }),
      });
      assert.deepEqual(liveRunning, {
        conversationId: coordId,
        runState: 'RUN_STATE_RUNNING',
        isRunning: true,
        activeTool: 'dispatch_thread',
        activeToolLabel: liveRunning.activeToolLabel,
        currentStepTitle: '实现后端实时探针',
        stepsDone: 1,
        stepsTotal: 3,
        stepsPercent: 33,
        updatedAt: stepIso,
      });
      assert.ok(liveRunning.activeToolLabel.includes('dispatch_thread'));
      assert.ok(liveRunning.activeToolLabel.length > 0 && liveRunning.activeToolLabel.length <= 120);

      // 3. Very long tool label is capped <= 120 chars
      const longFocusCoord = 'conv-coord-long-tool';
      writeTranscript(env.brainDir, longFocusCoord, [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Long tool check' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'update_focus',
              args: { focus: `Investigating ${'x'.repeat(240)}` },
            },
          ],
        },
      ]);
      const longLabelState = await probeCoordinatorLiveState(longFocusCoord, {
        forceRefresh: true,
        getConversation: async () => ({
          conversation: {
            id: longFocusCoord,
            state: { runState: 'RUN_STATE_RUNNING', updateTime: stepIso },
          },
        }),
      });
      assert.equal(longLabelState.isRunning, true);
      assert.ok(longLabelState.activeToolLabel.length <= 120);
      assert.ok(longLabelState.activeToolLabel.endsWith('…'));

      // 4. Idle state clears activeTool and activeToolLabel even when transcript has tool calls
      mockRunState = 'RUN_STATE_IDLE';
      writeTranscript(env.brainDir, coordId, [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Please coordinate tsk-023' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'update_steps',
              args: {
                steps: [
                  { title: '查阅项目记忆', status: 'done' },
                  { title: '实现后端实时探针', status: 'done' },
                  { title: '运行单测校验', status: 'done' },
                ],
              },
            },
            {
              name: 'call_mcp_tool',
              args: { ServerName: 'apt_coordinator', ToolName: 'dispatch_thread' },
            },
          ],
        },
        { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'All tasks finished.' },
      ]);
      const liveIdle = await probeCoordinatorLiveState(coordId, {
        forceRefresh: true,
        getConversation: async () => ({
          conversation: {
            id: coordId,
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-03T09:18:00.000Z' },
          },
        }),
      });
      assert.equal(liveIdle.isRunning, false);
      assert.equal(liveIdle.runState, 'RUN_STATE_IDLE');
      assert.equal(liveIdle.activeTool, '');
      assert.equal(liveIdle.activeToolLabel, '');
      assert.equal(liveIdle.currentStepTitle, '');
      assert.equal(liveIdle.stepsDone, 3);
      assert.equal(liveIdle.stepsTotal, 3);
      assert.equal(liveIdle.stepsPercent, 100);

      // 4b. Idle state with unfinished in_progress step in transcript MUST also clear currentStepTitle
      const unfinishedIdleCoord = 'conv-coord-unfinished-idle';
      writeTranscript(env.brainDir, unfinishedIdleCoord, [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run check' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'update_steps',
              args: {
                steps: [
                  { title: '步骤一', status: 'done' },
                  { title: '遗留执行中步骤', status: 'in_progress' },
                ],
              },
            },
            { name: 'read_file', args: { Path: '/repo/lib/store.mjs', StartLine: 1, EndLine: 20 } },
          ],
        },
      ]);
      const unfinishedIdleState = await probeCoordinatorLiveState(unfinishedIdleCoord, {
        forceRefresh: true,
        getConversation: async () => ({
          conversation: {
            id: unfinishedIdleCoord,
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-03T09:19:00.000Z' },
          },
        }),
      });
      assert.equal(unfinishedIdleState.isRunning, false);
      assert.equal(unfinishedIdleState.activeTool, '');
      assert.equal(unfinishedIdleState.activeToolLabel, '');
      assert.equal(unfinishedIdleState.currentStepTitle, '');
      assert.equal(unfinishedIdleState.stepsDone, 1);
      assert.equal(unfinishedIdleState.stepsTotal, 2);
      assert.equal(unfinishedIdleState.stepsPercent, 50);

      // 4c. RUN_STATE_IDLE + active background task stays running and preserves active tool & currentStepTitle
      const bgIdleCoord = 'conv-coord-bg-task-idle';
      writeTranscript(env.brainDir, bgIdleCoord, [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run background suite' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'update_steps',
              args: {
                steps: [
                  { title: '准备环境', status: 'done' },
                  { title: '等待后台单测完成', status: 'in_progress' },
                ],
              },
            },
            {
              name: 'run_command',
              args: { CommandLine: 'node --test', toolSummary: 'Full regression suite' },
            },
          ],
        },
        {
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          content: 'OK',
        },
        {
          step_index: 3,
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${bgIdleCoord}/task-1`,
        },
      ]);
      const bgIdleState = await probeCoordinatorLiveState(bgIdleCoord, {
        forceRefresh: true,
        getConversation: async () => ({
          conversation: {
            id: bgIdleCoord,
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-03T09:20:00.000Z' },
          },
        }),
      });
      assert.equal(bgIdleState.runState, 'RUN_STATE_IDLE');
      assert.equal(bgIdleState.isRunning, true);
      assert.equal(bgIdleState.activeTool, 'Full regression suite');
      assert.ok(bgIdleState.activeToolLabel.includes('Full regression suite'));
      assert.equal(bgIdleState.currentStepTitle, '等待后台单测完成');
      assert.equal(bgIdleState.stepsDone, 1);
      assert.equal(bgIdleState.stepsTotal, 2);
      assert.equal(bgIdleState.stepsPercent, 50);

      // 4d. Multi-turn update_steps isolation: Turn 2 without update_steps does not inherit Turn 1 steps
      const multiTurnCoord = 'conv-coord-multi-turn';
      writeTranscript(env.brainDir, multiTurnCoord, [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Turn 1 task' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'update_steps',
              args: {
                steps: [
                  { title: '旧轮次步骤1', status: 'done' },
                  { title: '旧轮次步骤2', status: 'in_progress' },
                  { title: '旧轮次步骤3', status: 'pending' },
                ],
              },
            },
          ],
        },
        { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Turn 1 done' },
        { step_index: 3, type: 'USER_INPUT', status: 'DONE', content: 'Turn 2 task' },
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'read_file', args: { Path: '/repo/lib/store.mjs', StartLine: 10, EndLine: 30 } },
          ],
        },
      ]);
      const turn2BeforeSteps = await probeCoordinatorLiveState(multiTurnCoord, {
        forceRefresh: true,
        getConversation: async () => ({
          conversation: {
            id: multiTurnCoord,
            state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-03T09:21:00.000Z' },
          },
        }),
      });
      assert.equal(turn2BeforeSteps.isRunning, true);
      assert.equal(turn2BeforeSteps.activeTool, 'store.mjs:10-30');
      assert.equal(turn2BeforeSteps.currentStepTitle, '');
      assert.equal(turn2BeforeSteps.stepsDone, 0);
      assert.equal(turn2BeforeSteps.stepsTotal, 0);
      assert.equal(turn2BeforeSteps.stepsPercent, null);

      writeTranscript(env.brainDir, multiTurnCoord, [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Turn 1 task' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'update_steps',
              args: {
                steps: [
                  { title: '旧轮次步骤1', status: 'done' },
                  { title: '旧轮次步骤2', status: 'in_progress' },
                  { title: '旧轮次步骤3', status: 'pending' },
                ],
              },
            },
          ],
        },
        { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Turn 1 done' },
        { step_index: 3, type: 'USER_INPUT', status: 'DONE', content: 'Turn 2 task' },
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'update_steps',
              args: {
                steps: [
                  { title: '新轮次定位', status: 'done' },
                  { title: '新轮次修复', status: 'in_progress' },
                ],
              },
            },
          ],
        },
      ]);
      const turn2WithSteps = await probeCoordinatorLiveState(multiTurnCoord, {
        forceRefresh: true,
        getConversation: async () => ({
          conversation: {
            id: multiTurnCoord,
            state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-03T09:22:00.000Z' },
          },
        }),
      });
      assert.equal(turn2WithSteps.currentStepTitle, '新轮次修复');
      assert.equal(turn2WithSteps.stepsDone, 1);
      assert.equal(turn2WithSteps.stepsTotal, 2);
      assert.equal(turn2WithSteps.stepsPercent, 50);

      // 5. Running state without update_steps yields null stepsPercent and 0/0 counts
      const noStepsCoord = 'conv-coord-no-steps';
      const noStepsState = await probeCoordinatorLiveState(noStepsCoord, {
        forceRefresh: true,
        getConversation: async () => ({
          conversation: {
            id: noStepsCoord,
            state: { runState: 'RUN_STATE_RUNNING' },
          },
        }),
      });
      assert.equal(noStepsState.isRunning, true);
      assert.equal(noStepsState.currentStepTitle, '');
      assert.equal(noStepsState.stepsDone, 0);
      assert.equal(noStepsState.stepsTotal, 0);
      assert.equal(noStepsState.stepsPercent, null);
      assert.ok(!Number.isNaN(Date.parse(noStepsState.updatedAt)));
    },
  );
});

test('probeCoordinatorLiveState: 1200ms TTL cache, single-flight coalescing, 64-entry LRU eviction, and resetCoordinatorLiveCache', async (t) => {
  const env = createIsolatedEnv(t, 'pt-coord-live-cache-');
  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
    },
    async () => {
      resetCoordinatorLiveCache();
      const coordId = 'conv-coord-singleflight';
      let rpcCount = 0;
      const baseNow = 1_764_750_000_000;

      const delayedGetConv = async (cid) => {
        rpcCount += 1;
        await new Promise((r) => setTimeout(r, 40));
        return {
          conversation: {
            id: cid,
            state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-03T10:00:00.000Z' },
          },
        };
      };

      // 1. Concurrent single-flight coalescing: 8 concurrent probes -> 1 RPC call
      const batch = await Promise.all(
        Array.from({ length: 8 }, () =>
          probeCoordinatorLiveState(coordId, {
            nowMs: baseNow,
            getConversation: delayedGetConv,
          }),
        ),
      );
      assert.equal(rpcCount, 1, 'Concurrent calls must coalesce into 1 single-flight RPC');
      assert.equal(batch.length, 8);
      for (const item of batch) {
        assert.equal(item.conversationId, coordId);
        assert.equal(item.isRunning, true);
      }

      // 2. Cache hit within 1200ms TTL (default TTL = 1200ms)
      batch[0].activeTool = 'mutated-externally';
      const withinTtl = await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 1199,
        getConversation: delayedGetConv,
      });
      assert.equal(rpcCount, 1, 'Call within 1200ms TTL must hit in-memory cache');
      assert.equal(withinTtl.activeTool, '', 'Cache must return cloned object isolated from caller mutation');

      // 3. Cache miss at >= 1200ms TTL & clock-rollback guard (nowMs < checkedAt)
      const afterTtl = await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 1200,
        getConversation: delayedGetConv,
      });
      assert.equal(rpcCount, 2, 'Call at >= 1200ms must trigger fresh probe');
      assert.equal(afterTtl.conversationId, coordId);

      const clockRollback = await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 1100, // earlier than checkedAt (baseNow + 1200)
        getConversation: delayedGetConv,
      });
      assert.equal(rpcCount, 3, 'Clock rollback must bypass TTL cache hit');
      assert.equal(clockRollback.conversationId, coordId);
      assert.equal(
        getCachedCoordinatorLiveState(coordId, { nowMs: baseNow + 1000 }),
        null,
        'getCachedCoordinatorLiveState must reject and purge on clock rollback',
      );

      // 4. Explicit resetCoordinatorLiveCache clears cache even at same timestamp
      resetCoordinatorLiveCache();
      await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 1200,
        getConversation: delayedGetConv,
      });
      assert.equal(rpcCount, 4);

      // 5. 64-entry LRU eviction: insert 65 IDs -> oldest ID evicted while newest 64 remain cached
      resetCoordinatorLiveCache();
      let lruRpcCount = 0;
      const fastGetConv = async (cid) => {
        lruRpcCount += 1;
        return {
          conversation: {
            id: cid,
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-03T10:00:00.000Z' },
          },
        };
      };
      for (let i = 1; i <= 65; i += 1) {
        await probeCoordinatorLiveState(`conv-lru-coord-${String(i).padStart(2, '0')}`, {
          nowMs: baseNow,
          getConversation: fastGetConv,
        });
      }
      assert.equal(lruRpcCount, 65);

      // ID #02..#65 should still hit cache
      await probeCoordinatorLiveState('conv-lru-coord-02', {
        nowMs: baseNow + 100,
        getConversation: fastGetConv,
      });
      await probeCoordinatorLiveState('conv-lru-coord-65', {
        nowMs: baseNow + 100,
        getConversation: fastGetConv,
      });
      assert.equal(lruRpcCount, 65, 'Newest 64 entries must stay cached');

      // ID #01 was evicted -> triggers fresh RPC
      await probeCoordinatorLiveState('conv-lru-coord-01', {
        nowMs: baseNow + 100,
        getConversation: fastGetConv,
      });
      assert.equal(lruRpcCount, 66, 'Oldest entry #01 beyond 64 cap must be evicted');
    },
  );
});

test('probeCoordinatorLiveState: 450ms soft timeout & error graceful degradation returns last safe state or null', async (t) => {
  const env = createIsolatedEnv(t, 'pt-coord-live-timeout-');
  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
    },
    async () => {
      resetCoordinatorLiveCache();
      const coordId = 'conv-coord-timeout-01';
      writeTranscript(env.brainDir, coordId, [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Check timeout degradation' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            {
              name: 'update_steps',
              args: { steps: [{ title: '巡检中', status: 'in_progress' }] },
            },
            { name: 'read_file', args: { Path: '/repo/lib/store.mjs', StartLine: 1, EndLine: 50 } },
          ],
        },
      ]);

      // 1. Cold start + hanging getConversation (> 450ms default soft timeout) -> returns null in ~450ms
      const t0 = Date.now();
      const coldTimedOut = await probeCoordinatorLiveState(coordId, {
        getConversation: () => new Promise((r) => setTimeout(() => r({ conversation: { id: coordId } }), 2500)),
      });
      const elapsedCold = Date.now() - t0;
      assert.equal(coldTimedOut, null);
      assert.ok(elapsedCold < 900, `Expected 450ms soft timeout on cold hang, got ${elapsedCold}ms`);

      // 2. Cold start + sync/async error -> returns null without throwing
      const coldErr = await probeCoordinatorLiveState(coordId, {
        getConversation: async () => {
          throw new Error('connect ECONNREFUSED 127.0.0.1:9999');
        },
      });
      assert.equal(coldErr, null);

      // 3. Populate warm cache -> after TTL expires, timeout & transient error fall back to last safe state
      const baseNow = 1_764_751_000_000;
      const warm = await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow,
        getConversation: async () => ({
          conversation: {
            id: coordId,
            state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-03T11:00:00.000Z' },
          },
        }),
      });
      assert.equal(warm.isRunning, true);
      assert.equal(warm.currentStepTitle, '巡检中');
      assert.equal(warm.activeTool, 'store.mjs:1-50');

      const warmFallbackOnTimeout = await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 2000,
        timeoutMs: 60,
        getConversation: () => new Promise((r) => setTimeout(() => r({ conversation: { id: coordId } }), 2000)),
      });
      assert.deepEqual(warmFallbackOnTimeout, warm);

      const warmFallbackOnTransientErr = await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 2000,
        getConversation: async () => {
          throw new Error('HTTP 503 Service Unavailable');
        },
      });
      assert.deepEqual(warmFallbackOnTransientErr, warm);

      // 3b. Bounded staleness cap (COORDINATOR_LIVE_STALE_MAX_MS = 15_000 & custom staleMaxAgeMs):
      //     within 15_000ms cache remains valid; beyond max age, timeout/error purges cache and returns null
      assert.deepEqual(
        getCachedCoordinatorLiveState(coordId, { nowMs: baseNow + 15_000 }),
        warm,
      );
      const overAgeCustom = await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 2001,
        staleMaxAgeMs: 2000,
        timeoutMs: 60,
        getConversation: () => new Promise((r) => setTimeout(() => r({ conversation: { id: coordId } }), 2000)),
      });
      assert.equal(overAgeCustom, null, 'Over-age cache must return null on timeout instead of permanent fake-live');
      assert.equal(
        getCachedCoordinatorLiveState(coordId, { nowMs: baseNow + 2001, staleMaxAgeMs: 60_000 }),
        null,
        'Over-age timeout must purge the stale entry from cache',
      );

      // Repopulate cache (bypass failure backoff) and verify default 15_000ms cap + getCachedCoordinatorLiveState expiry
      const warm2 = await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 3000,
        forceRefresh: true,
        getConversation: async () => ({
          conversation: {
            id: coordId,
            state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-03T11:05:00.000Z' },
          },
        }),
      });
      assert.equal(warm2.isRunning, true);
      assert.equal(
        getCachedCoordinatorLiveState(coordId, { nowMs: baseNow + 3000 + 15_001 }),
        null,
        'Default 15_000ms staleness cap must expire over-age cached state',
      );

      // Repopulate once more for default 15_000ms timeout eviction + 404 eviction check
      await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 3000,
        forceRefresh: true,
        getConversation: async () => ({
          conversation: {
            id: coordId,
            state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-03T11:05:00.000Z' },
          },
        }),
      });
      const overDefaultMaxOnTimeout = await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 3000 + 15_001,
        timeoutMs: 60,
        getConversation: () => new Promise((r) => setTimeout(() => r({ conversation: { id: coordId } }), 2000)),
      });
      assert.equal(overDefaultMaxOnTimeout, null);

      // Repopulate before 404 test
      await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 4000,
        forceRefresh: true,
        getConversation: async () => ({
          conversation: {
            id: coordId,
            state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-03T11:06:00.000Z' },
          },
        }),
      });

      // 4. Explicit HTTP 404 clears cached safe state and returns null
      const notFoundRes = await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 5500,
        getConversation: async () => {
          throw new Error('GetConversation failed (HTTP 404): not found');
        },
      });
      assert.equal(notFoundRes, null);
      const after404Err = await probeCoordinatorLiveState(coordId, {
        nowMs: baseNow + 5500,
        getConversation: async () => {
          throw new Error('HTTP 503 Service Unavailable');
        },
      });
      assert.equal(after404Err, null, '404 must invalidate stale safe state');
    },
  );
});

test('syncThreads, buildCachedStateSnapshot (0 LS RPC / 0 full-snapshot SQL I/O), and Sidecar /api/state E2E', async (t) => {
  const env = createIsolatedEnv(t, 'pt-coord-live-e2e-');
  const repoA = join(env.tempRoot, 'repo-alpha');
  const repoUnbound = join(env.tempRoot, 'repo-unbound');
  initGitRepo(repoA);
  initGitRepo(repoUnbound);

  const coordId = 'conv-coord-e2e-001';
  const workerConvId = 'conv-worker-e2e-001';
  writeTranscript(env.brainDir, coordId, [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Coordinate release tasks' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [
        {
          name: 'update_steps',
          args: {
            steps: [
              { title: '拆解子线程', status: 'done' },
              { title: '汇总测试结果', status: 'in_progress' },
            ],
          },
        },
        { name: 'edit_file', args: { Path: join(repoA, 'lib', 'store.mjs') } },
      ],
    },
  ]);

  const ls = await startMockLs(t, {
    conversations: {
      [coordId]: {
        id: coordId,
        metadata: { projectId: 'proj-alpha' },
        state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-03T12:00:00.000Z' },
        __delayMs: 60,
      },
      [workerConvId]: {
        id: workerConvId,
        metadata: { projectId: 'proj-alpha' },
        state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-03T12:00:00.000Z' },
        __delayMs: 60,
      },
    },
  });

  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: 'test-e2e-csrf',
    },
    async () => {
      const keyA = normalizeKey(repoA);
      const nowIso = '2026-12-03T12:00:00.000Z';
      saveRegistry({
        version: 1,
        seq: 1,
        decisionSeq: 0,
        projectSeqs: { [keyA]: 1 },
        taskSeqs: {},
        coordinators: {
          [keyA]: {
            key: keyA,
            conversationId: coordId,
            projectId: 'proj-alpha',
            workspacePath: repoA,
            repoRoot: repoA,
            title: '[Coordinator] Alpha',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        },
        threads: {
          'pt-e2e-thr-001': {
            threadId: 'pt-e2e-thr-001',
            localId: 'thr-001',
            projectSeq: 1,
            workspaceKey: keyA,
            workspacePath: repoA,
            repoRoot: repoA,
            conversationId: workerConvId,
            coordinatorId: coordId,
            projectId: 'proj-alpha',
            title: 'Worker thread 1',
            runState: 'RUN_STATE_RUNNING',
            bucket: 'working',
            archived: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        },
        tasks: {},
        decisions: {},
        dismissedAutoDecisions: {},
        inFlightAutoDecisions: {},
        watchdogState: {},
      });

      // 1. Cold buildCachedStateSnapshot makes 0 LS RPCs & 0 full snapshot SQL reads/writes -> null coordinatorLive
      resetStorePerfCaches();
      resetDbPerfStats();
      ls.clearCalls();
      const coldCached = buildCachedStateSnapshot({
        workspacePath: repoA,
        coordinatorId: coordId,
        compact: true,
      });
      const coldPerf = getStorePerfCounters();
      assert.equal(ls.getConvCalls.length, 0, 'buildCachedStateSnapshot must issue 0 LS RPCs');
      assert.equal(coldCached.coordinatorLive, null);
      assert.equal(coldPerf.dbFullSnapshotReads, 0);
      assert.equal(coldPerf.dbFullSnapshotWrites, 0);

      // 2. syncThreads probes coordinatorLive in parallel with zero full snapshot SQL reads/writes
      resetStorePerfCaches();
      resetDbPerfStats();
      ls.clearCalls();
      const liveSnap = await syncThreads({
        workspacePath: repoA,
        coordinatorId: coordId,
        compact: true,
      });
      const syncPerf = getStorePerfCounters();
      assert.equal(syncPerf.dbFullSnapshotReads, 0, 'syncThreads must perform 0 full snapshot reads');
      assert.equal(syncPerf.dbFullSnapshotWrites, 0, 'syncThreads must perform 0 full snapshot writes');
      assert.ok(liveSnap.coordinatorLive);
      assert.equal(liveSnap.coordinatorLive.conversationId, coordId);
      assert.equal(liveSnap.coordinatorLive.isRunning, true);
      assert.equal(liveSnap.coordinatorLive.runState, 'RUN_STATE_RUNNING');
      assert.equal(liveSnap.coordinatorLive.activeTool, 'store.mjs');
      assert.ok(liveSnap.coordinatorLive.activeToolLabel.includes('store.mjs'));
      assert.equal(liveSnap.coordinatorLive.currentStepTitle, '汇总测试结果');
      assert.equal(liveSnap.coordinatorLive.stepsDone, 1);
      assert.equal(liveSnap.coordinatorLive.stepsTotal, 2);
      assert.equal(liveSnap.coordinatorLive.stepsPercent, 50);

      // 3. Warm buildCachedStateSnapshot synchronously reads cached coordinatorLive with 0 LS RPCs & 0 SQL full snapshots
      resetDbPerfStats();
      ls.clearCalls();
      const warmCached = buildCachedStateSnapshot({
        workspacePath: repoA,
        coordinatorId: coordId,
        compact: true,
      });
      const warmPerf = getStorePerfCounters();
      assert.equal(ls.getConvCalls.length, 0, 'Warm buildCachedStateSnapshot must issue 0 LS RPCs');
      assert.deepEqual(warmCached.coordinatorLive, liveSnap.coordinatorLive);
      assert.equal(warmPerf.dbFullSnapshotReads, 0);
      assert.equal(warmPerf.dbFullSnapshotWrites, 0);

      // 4. Unbound workspace & allWorkspaces return coordinatorLive: null
      const unboundSnap = await syncThreads({ workspacePath: repoUnbound, compact: true });
      assert.equal(unboundSnap.coordinatorLive, null);
      const allSnap = await syncThreads({ allWorkspaces: true, compact: true });
      assert.equal(allSnap.coordinatorLive, null);
      const allCached = buildCachedStateSnapshot({ allWorkspaces: true, compact: true });
      assert.equal(allCached.coordinatorLive, null);
    },
  );

  // 5. Real Sidecar HTTP /api/state E2E (live + degraded sync_timeout + unbound)
  // Use generous cold-start budget (3000ms) so parallel test suite load never flakes into sync_timeout
  const sidecar = await startSidecarServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
    syncBudgetMs: 3000,
  });

  const liveHttp = await sidecar.getJson(
    `/api/state?workspace=${encodeURIComponent(repoA)}&coordinatorId=${encodeURIComponent(coordId)}`,
  );
  assert.equal(liveHttp.status, 200);
  assert.equal(Boolean(liveHttp.json.degraded), false, 'Live /api/state must complete within budget without degrading');
  assert.equal(liveHttp.json.serverInfo.apiRevision, 48);
  assert.equal(liveHttp.json.serverInfo.capabilities.length, 59);
  assert.equal(liveHttp.json.coordinatorLive.conversationId, coordId);
  assert.equal(liveHttp.json.coordinatorLive.isRunning, true);
  assert.equal(liveHttp.json.coordinatorLive.currentStepTitle, '汇总测试结果');
  assert.equal(liveHttp.json.coordinatorLive.stepsDone, 1);
  assert.equal(liveHttp.json.coordinatorLive.stepsTotal, 2);
  assert.equal(liveHttp.json.coordinatorLive.stepsPercent, 50);

  // Trigger sync_timeout fallback -> degraded /api/state preserves cached coordinatorLive
  ls.setDelayMs(3300);
  const degradedHttp = await sidecar.getJson(
    `/api/state?workspace=${encodeURIComponent(repoA)}&coordinatorId=${encodeURIComponent(coordId)}`,
  );
  ls.setDelayMs(0);
  assert.equal(degradedHttp.status, 200);
  assert.equal(degradedHttp.json.degraded, true);
  assert.equal(degradedHttp.json.degradedReason, 'sync_timeout');
  assert.deepEqual(degradedHttp.json.coordinatorLive, liveHttp.json.coordinatorLive);

  const unboundHttp = await sidecar.getJson(
    `/api/state?workspace=${encodeURIComponent(repoUnbound)}`,
  );
  assert.equal(unboundHttp.status, 200);
  assert.equal(Boolean(unboundHttp.json.degraded), false);
  assert.equal(unboundHttp.json.coordinatorLive, null);
});

test('probeCoordinatorLiveState ignores passive schedule timer on RUN_STATE_IDLE while keeping active blocking bg_task running', async (t) => {
  const env = createIsolatedEnv(t, 'pt-coord-sched-');
  const coordPassive = 'coord-passive-sched-1';
  const coordBlocking = 'coord-blocking-bg-1';
  const nowIso = new Date().toISOString();

  writeTranscript(env.brainDir, coordPassive, [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Poll workers</USER_REQUEST>', created_at: nowIso },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ id: 'tc-s1', name: 'schedule', args: { DurationSeconds: 1800, Prompt: 'Wait', TimerCondition: 'never' } }],
      created_at: nowIso,
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: timer-idle-1\nTask Description: Timer: 1800s',
      created_at: nowIso,
    },
  ]);

  writeTranscript(env.brainDir, coordBlocking, [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Run build</USER_REQUEST>', created_at: nowIso },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ id: 'tc-b1', name: 'run_command', args: { CommandLine: 'npm run build', WaitMsBeforeAsync: 500 } }],
      created_at: nowIso,
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: cmd-real-1\nTask Description: npm run build',
      created_at: nowIso,
    },
  ]);

  const ls = await startMockLs(t, {
    conversations: {
      [coordPassive]: { id: coordPassive, state: { runState: 'RUN_STATE_IDLE', updateTime: nowIso } },
      [coordBlocking]: { id: coordBlocking, state: { runState: 'RUN_STATE_IDLE', updateTime: nowIso } },
    },
  });

  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
    },
    async () => {
      const passiveLive = await probeCoordinatorLiveState(coordPassive, { forceRefresh: true, timeoutMs: 2000 });
      assert.ok(passiveLive);
      assert.equal(passiveLive.runState, 'RUN_STATE_IDLE');
      assert.equal(passiveLive.isRunning, false, 'Passive schedule timer must NOT lock RUN_STATE_IDLE coordinator');
      const passivePeek = peekLiveActivity(coordPassive, { runState: 'RUN_STATE_IDLE' });
      assert.equal(passivePeek.hasPendingTimer, true);
      assert.equal(passivePeek.hasBlockingBgTask, false);

      const blockingLive = await probeCoordinatorLiveState(coordBlocking, { forceRefresh: true, timeoutMs: 2000 });
      assert.ok(blockingLive);
      assert.equal(blockingLive.runState, 'RUN_STATE_IDLE');
      assert.equal(blockingLive.isRunning, true, 'Real blocking background task MUST keep RUN_STATE_IDLE busy');
      const blockingPeek = peekLiveActivity(coordBlocking, { runState: 'RUN_STATE_IDLE' });
      assert.equal(blockingPeek.hasBlockingBgTask, true);
    },
  );
});

test('thr-1038 P2-1 & P2-2: invalidateCoordinatorLiveCache bumps generation against stale in-flight write-back and watermark clamps clock rollback', async (t) => {
  const env = createIsolatedEnv(t, 'pt-coord-gen-');
  const coordGen = 'coord-gen-race-1';
  const coordClock = 'coord-clock-rollback-1';
  const baseMs = 1_800_000_000_000;

  writeTranscript(env.brainDir, coordGen, [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Work</USER_REQUEST>', created_at: new Date(baseMs).toISOString() },
  ]);

  let resolveStaleProbe;
  const staleProbeGate = new Promise((r) => {
    resolveStaleProbe = r;
  });

  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
    },
    async () => {
      // 1. P2-1: Non-forced probe started BEFORE invalidateCoordinatorLiveCache must not overwrite cache after resolving later
      let callIdx = 0;
      const stalePromise = probeCoordinatorLiveState(coordGen, {
        nowMs: baseMs,
        getConversation: async () => {
          callIdx++;
          await staleProbeGate;
          return {
            conversation: {
              id: coordGen,
              state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date(baseMs).toISOString() },
            },
          };
        },
      });

      // Cancel / invalidate while first probe is still in flight
      invalidateCoordinatorLiveCache(coordGen);

      const postCancelIdle = await probeCoordinatorLiveState(coordGen, {
        forceRefresh: true,
        nowMs: baseMs + 100,
        getConversation: async () => ({
          conversation: {
            id: coordGen,
            state: { runState: 'RUN_STATE_IDLE', updateTime: new Date(baseMs + 100).toISOString() },
          },
        }),
      });
      assert.equal(postCancelIdle.runState, 'RUN_STATE_IDLE');
      assert.equal(postCancelIdle.isRunning, false);

      // Now let stale probe resolve with RUNNING -> cache MUST still hold IDLE (gen blocked stale write-back)
      resolveStaleProbe();
      await stalePromise;
      const afterStaleCached = getCachedCoordinatorLiveState(coordGen, { nowMs: baseMs + 150 });
      assert.ok(afterStaleCached);
      assert.equal(afterStaleCached.runState, 'RUN_STATE_IDLE', 'Stale in-flight probe must not overwrite invalidated cache');
      assert.equal(afterStaleCached.isRunning, false);
      assert.equal(callIdx, 1);

      // 2. P2-2: Clock rollback clamp: watermark recorded at future t0 is clamped on read at rolled-back t1
      recordCoordinatorCancelWatermark(coordClock, {
        canceledAt: new Date(baseMs).toISOString(),
        bgTasksKilledAt: new Date(baseMs).toISOString(),
        nowMs: baseMs,
      });

      const rolledBackNow = baseMs - 3_600_000; // 1h earlier due to NTP step back
      const newTaskAt = new Date(rolledBackNow + 5_000).toISOString();
      writeTranscript(env.brainDir, coordClock, [
        { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Fresh task after clock rollback</USER_REQUEST>', created_at: new Date(rolledBackNow + 1000).toISOString() },
        { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ id: 'tc-clk', name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 500 } }], created_at: newTaskAt },
        { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${coordClock}/task-2`, created_at: newTaskAt },
      ]);

      const liveAfterRollback = await probeCoordinatorLiveState(coordClock, {
        forceRefresh: true,
        nowMs: rolledBackNow + 10_000,
        getConversation: async () => ({
          conversation: {
            id: coordClock,
            state: { runState: 'RUN_STATE_IDLE', updateTime: newTaskAt },
          },
        }),
      });
      assert.ok(liveAfterRollback);
      assert.equal(liveAfterRollback.isRunning, true, 'Clamped future watermark must NOT suppress genuine new bg task after clock rollback');
    },
  );
});

test('Static invariants: strict LF, zero U+00B7, rev 38 / 48 capabilities, and zero execFileSync in main.mjs', () => {
  for (const rel of [
    'lib/store.mjs',
    'sidecars/threads/main.mjs',
    'tests/coordinator-live-state.test.mjs',
  ]) {
    const raw = readFileSync(join(WORKTREE_ROOT, rel), 'utf8');
    assert.equal(raw.includes('\r'), false, `${rel} must use strict LF line endings`);
    assert.equal(raw.includes('\u00B7'), false, `${rel} must not contain U+00B7`);
  }
  const mainSrc = readFileSync(join(WORKTREE_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/);
  assert.match(mainSrc, /const\s+SERVER_API_REVISION\s*=\s*48\s*;/);
});

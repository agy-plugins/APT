import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  extractThreadCompletion,
  parseThreadTranscript,
  peekLiveActivity,
  resolvePendingBgMaxAgeMs,
  scanPendingBackgroundTasks,
} from '../lib/transcript.mjs';
import {
  loadRegistry,
  normalizeKey,
  saveRegistry,
  saveSettings,
  syncCompletionToCoordinator,
  syncThreads,
} from '../lib/store.mjs';
import { evaluateThreadWatchdogState, patrolProjectScope, WATCHDOG_DEFAULTS } from '../lib/watchdog.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOK_HANDLER_PATH = join(REPO_ROOT, 'scripts', 'hook-handler.mjs');

function createTempEnv(t, prefix = 'pt-bg-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;

  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function writeMockAgentApiScript(dir, name, jsBody) {
  const jsPath = join(dir, `${name}.mjs`);
  writeFileSync(jsPath, jsBody, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = join(dir, name);
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
  chmodSync(shPath, 0o755);
  return shPath;
}

function writeTranscript(appDataDir, convId, steps) {
  const txDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  const txPath = join(txDir, 'transcript.jsonl');
  writeFileSync(txPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  return txPath;
}

test('ignores quoted background task output in completed DONE commands and read_file steps (thr-016 reproduction)', (t) => {
  const { appDataDir } = createTempEnv(t, 'pt-bg-thr016-');
  const convId = 'a6c8eb63-a3fe-454b-b0c6-9a825be6b7d1';
  const nowIso = new Date().toISOString();

  const steps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: nowIso,
      content: '<USER_REQUEST>\n# Worker Thread Assignment: [thr-016] Investigate callback routing\n</USER_REQUEST>',
    },
    {
      step_index: 25,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: nowIso,
      tool_calls: [
        { name: 'read_file', args: { Path: '"C:\\repo\\lib\\transcript.mjs"' } },
      ],
    },
    {
      step_index: 26,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: [
        'Created At: 2026-11-28T11:58:05+08:00',
        'Completed At: 2026-11-28T11:58:05+08:00',
        'Showing lines 430-455 of 1304',
        '439: const bgMatch = nextStep.content.match(',
        '440:   /Tool is running as a background task with task id:\\s*([^\\r\\n]+)/i,',
        '441: );',
      ].join('\n'),
    },
    {
      step_index: 39,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: nowIso,
      tool_calls: [
        {
          name: 'run_command',
          args: {
            CommandLine: '"node -e ..."' ,
            toolSummary: '"Check thr-015 turn history and coordinator conversation files"',
          },
        },
      ],
    },
    {
      step_index: 42,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: [
        'Created At: 2026-11-28T11:58:33+08:00',
        'Completed At: 2026-11-28T11:58:41+08:00',
        'Command exited with code 0.',
        '',
        'Command output:',
        '371 step: 371 GENERIC 2026-11-28T03:54:52Z Created At: 2026-11-28T11:54:52+08:00 Tool is running as a background task with task id: a00572bd-bc45-4b80-afb2-c7e6c3557630/task-371 Task Description: cd "C:\\Users\\25103\\IdeaProj',
      ].join('\n'),
    },
    {
      step_index: 43,
      type: 'GENERIC',
      created_at: nowIso,
      // Synthetic step omitting status, but containing raw cat output with synchronous completion markers
      content: [
        'Created At: 2026-11-28T11:58:42+08:00',
        'Completed At: 2026-11-28T11:58:43+08:00',
        'Command exited with code 0.',
        'Tool is running as a background task with task id: a00572bd-bc45-4b80-afb2-c7e6c3557630/task-999',
      ].join('\n'),
    },
    {
      step_index: 74,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: nowIso,
      content: [
        '### Thread Summary',
        '- **Root Cause**: `syncCompletionToCoordinator()` routes via `t.coordinatorId || coord?.conversationId`.',
      ].join('\n'),
    },
  ];

  writeTranscript(appDataDir, convId, steps);

  assert.deepEqual(scanPendingBackgroundTasks(steps, 0, { conversationId: convId }), []);

  const act = peekLiveActivity(convId, { runState: 'RUN_STATE_IDLE' });
  assert.equal(act.hasPendingBgTask, false);
  assert.equal(act.pendingBgTaskSummary, '');
  assert.equal(act.lastStepIndex, 74);
  assert.match(act.lastSummary, /\*\*Root Cause\*\*:/);

  const comp = extractThreadCompletion(convId);
  assert.equal(comp.waitingOnBackgroundTask, false);
  assert.equal(comp.stepIndex, 74);
  assert.match(comp.fullReport, /### Thread Summary/);

  const parsed = parseThreadTranscript(convId);
  const traceItems = parsed.items.filter((it) => it.kind === 'trace');
  const checkCall = traceItems
    .flatMap((tr) => tr.entries.filter((e) => e.kind === 'tool'))
    .find((c) => c.target.includes('Check thr-015'));
  assert.ok(checkCall, 'expected Check thr-015 tool call in timeline');
  assert.equal(checkCall.running, false);
  assert.equal(checkCall.done, true);

  const finalReply = parsed.items.find((it) => it.id === 'step-74');
  assert.ok(finalReply);
  assert.equal(finalReply.isFinalReply, true);
  assert.equal(finalReply.showFooter, true);
});

test('preserves genuine pending background tasks while waiting, then clears upon completion', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-bg-real-');
  const convId = 'conv-real-bg-0000001';
  const coordId = 'conv-coord-bg-000001';
  const nowIso = new Date().toISOString();

  const initialSteps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: nowIso,
      content: '<USER_REQUEST>Run integration suite</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: nowIso,
      tool_calls: [
        {
          name: 'run_command',
          args: {
            CommandLine: '"npm test"',
            toolSummary: '"Run integration test suite"',
          },
        },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: nowIso,
      content: [
        `Created At: ${nowIso}`,
        `Tool is running as a background task with task id: ${convId}/task-2`,
        'Task Description: npm test',
      ].join('\n'),
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: nowIso,
      content: 'Launched the integration test suite in the background and waiting for it to finish.',
    },
  ];
  writeTranscript(appDataDir, convId, initialSteps);

  const actWaiting = peekLiveActivity(convId, { runState: 'RUN_STATE_IDLE' });
  assert.equal(actWaiting.hasPendingBgTask, true);
  assert.equal(actWaiting.pendingBgTaskSummary, 'Run integration test suite');

  const compWaiting = extractThreadCompletion(convId);
  assert.equal(compWaiting.waitingOnBackgroundTask, true);
  assert.deepEqual(compWaiting.pendingTaskIds, [`${convId}/task-2`]);

  const reg = loadRegistry();
  reg.coordinators['__test__'] = {
    key: '__test__',
    conversationId: coordId,
    workspacePath: '',
    title: '[Coordinator] BG Test',
  };
  reg.threads['thr-201'] = {
    threadId: 'thr-201',
    conversationId: convId,
    coordinatorId: coordId,
    workspaceKey: '__test__',
    title: 'Run tests',
    model: 'pro',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  saveRegistry(reg);

  const syncBlocked = await syncCompletionToCoordinator({ threadId: 'thr-201', force: false });
  assert.equal(syncBlocked.synced, false);
  assert.equal(syncBlocked.reason, 'waiting_on_background_task');

  // Background task finishes and agent writes final Thread Summary
  const completedSteps = [
    ...initialSteps,
    {
      step_index: 4,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: new Date(Date.now() + 2000).toISOString(),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=${convId}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "${convId}/task-2" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(Date.now() + 3000).toISOString(),
      content: '### Thread Summary\nAll 42 integration tests passed.',
    },
  ];
  writeTranscript(appDataDir, convId, completedSteps);

  const actDone = peekLiveActivity(convId, { runState: 'RUN_STATE_IDLE' });
  assert.equal(actDone.hasPendingBgTask, false);
  assert.equal(actDone.lastStepIndex, 5);
  assert.match(actDone.lastSummary, /All 42 integration tests passed/);

  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:59997';
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApiScript(
    tempRoot,
    'ok-bg-api',
    `process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: 'ok' } } }));`,
  );

  const syncOk = await syncCompletionToCoordinator({ threadId: 'thr-201', force: false, timeoutMs: 5000 });
  assert.equal(syncOk.ok, true);
  assert.equal(syncOk.synced, true);
  const regAfter = loadRegistry();
  assert.equal(regAfter.threads['thr-201'].hasPendingBgTask, false);
  assert.equal(regAfter.threads['thr-201'].activeTool, '');
  assert.equal(regAfter.threads['thr-201'].bucket, 'waiting');
});

test('handles IsDaemon, manage_task status/cancel, and orphaned tasks superseded by Thread Summary', (t) => {
  const { appDataDir } = createTempEnv(t, 'pt-bg-edge-');
  const convId = 'conv-edge-bg-000001';
  const nowIso = new Date().toISOString();

  // 1. IsDaemon: true never blocks
  const daemonSteps = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"npm run dev"', IsDaemon: true, toolSummary: '"Start dev server"' } },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: nowIso,
      content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${convId}/task-2`,
    },
  ];
  assert.deepEqual(scanPendingBackgroundTasks(daemonSteps, 0, { conversationId: convId }), []);

  // 2. manage_task status DONE and "cannot kill task ... task is not running" clear pending tasks
  const manageDoneSteps = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"sleep 5"', toolSummary: '"Run build"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: nowIso,
      content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${convId}/task-2`,
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'manage_task', args: { Action: '"status"', TaskId: `"${convId}/task-2"` } }],
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Created At: ${nowIso}\nCompleted At: ${nowIso}\nTask: ${convId}/task-2\nStatus: DONE\n`,
    },
  ];
  assert.deepEqual(scanPendingBackgroundTasks(manageDoneSteps, 0, { conversationId: convId }), []);

  // 3. Orphaned real task followed by final ### Thread Summary clears when idle/completed, stays active while running
  const orphanSteps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: nowIso,
      content: '<USER_REQUEST>Investigate issue</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"node server.js"', toolSummary: '"Start helper"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: nowIso,
      content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${convId}/task-2`,
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: nowIso,
      content: '### Thread Summary\nCompleted investigation and committed fix.',
    },
  ];
  writeTranscript(appDataDir, convId, orphanSteps);

  const runningAct = peekLiveActivity(convId, { runState: 'RUN_STATE_RUNNING' });
  assert.equal(runningAct.hasPendingBgTask, true);

  const idleAct = peekLiveActivity(convId, { runState: 'RUN_STATE_IDLE' });
  assert.equal(idleAct.hasPendingBgTask, false);
  assert.equal(extractThreadCompletion(convId).waitingOnBackgroundTask, false);
});

test('syncThreads clears stale persisted hasPendingBgTask/activeTool and reconciles missed callback when IDLE', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-bg-sync-');
  const convId = 'a6c8eb63-a3fe-454b-b0c6-9a825be6b999';
  const coordId = 'conv-coord-recover-01';
  const nowIso = new Date().toISOString();
  const completedAgo = new Date(Date.now() - 15000).toISOString();

  writeTranscript(appDataDir, convId, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: completedAgo,
      content: '<USER_REQUEST>\n# Worker Thread Assignment: [thr-016] Investigate bug\n</USER_REQUEST>',
    },
    {
      step_index: 39,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: completedAgo,
      tool_calls: [
        {
          name: 'run_command',
          args: {
            CommandLine: '"node -e ..."' ,
            toolSummary: '"Check thr-015 turn history and coordinator conversation files"',
          },
        },
      ],
    },
    {
      step_index: 42,
      type: 'GENERIC',
      status: 'DONE',
      created_at: completedAgo,
      content: [
        'Created At: 2026-11-28T11:58:33+08:00',
        'Completed At: 2026-11-28T11:58:41+08:00',
        'Command exited with code 0.',
        '371 step: 371 GENERIC 2026-11-28T03:54:52Z Tool is running as a background task with task id: a00572bd-bc45-4b80-afb2-c7e6c3557630/task-371 Task Description: foo',
      ].join('\n'),
    },
    {
      step_index: 74,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: completedAgo,
      content: '### Thread Summary\n- **Root Cause**: Fixed callback routing analysis.',
    },
  ]);

  const sendLog = join(tempRoot, 'recover-send.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApiScript(
    tempRoot,
    'recover-api',
    `import { appendFileSync } from 'node:fs';
     appendFileSync(${JSON.stringify(sendLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
     process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: 'ok' } } }));`,
  );

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.end(JSON.stringify({
          conversation: {
            id: payload.conversationId,
            state: { runState: 'RUN_STATE_IDLE', updateTime: completedAgo },
          },
        }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
        res.end(JSON.stringify({
          generatorMetadata: [{
            chatModel: {
              model: 'MODEL_PLACEHOLDER_M531',
              responseModel: 'gemini-4-hydrogen-tiered-xhigh',
              modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
            },
          }],
        }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        res.end(JSON.stringify({ clientModelConfigs: [] }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${server.address().port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
  t.after(() => new Promise((r) => server.close(r)));

  const reg = loadRegistry();
  reg.coordinators['__test__'] = {
    key: '__test__',
    conversationId: coordId,
    workspacePath: '',
    title: '[Coordinator] Test',
  };
  reg.threads['thr-016'] = {
    threadId: 'thr-016',
    conversationId: convId,
    coordinatorId: coordId,
    workspaceKey: '__test__',
    title: 'Investigate callback routing',
    model: 'pro',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    lastSummary: '# Worker Thread Assignment: [thr-016] Investigate bug',
    lastCompletedAt: completedAgo,
    notifiedCoordinatorAt: '',
    hasPendingBgTask: true,
    activeTool: 'Check thr-015 turn history and coordinator conversation files',
    activeToolObj: { category: 'cmd', target: 'Check thr-015 turn history and coordinator conversation files' },
    bucket: 'working',
    waitingReason: '',
    createdAt: '2020-01-01T00:00:00Z',
    updatedAt: nowIso,
  };
  saveRegistry(reg);

  const snap = await syncThreads({ allWorkspaces: true });
  const th = snap.threads.find((x) => x.threadId === 'thr-016');
  assert.equal(th.hasPendingBgTask, false);
  assert.equal(th.activeTool, '');
  assert.equal(th.activeToolObj, null);
  assert.equal(th.bucket, 'waiting');
  assert.equal(th.waitingReason, 'review');
  assert.match(th.lastSummary, /\*\*Root Cause\*\*:/);

  const persisted = loadRegistry().threads['thr-016'];
  assert.equal(persisted.hasPendingBgTask, false);
  assert.equal(persisted.activeTool, '');
  assert.equal(persisted.bucket, 'waiting');
  assert.equal(persisted.lastSyncedStepIndex, 74);
  assert.ok(persisted.pushedToCoordinatorAt);
  assert.ok(persisted.notifiedCoordinatorAt);

  // Subsequent sync must not duplicate callback delivery
  await syncThreads({ allWorkspaces: true });
  const deliveries = readFileSync(sendLog, 'utf8').trim().split(/\r?\n/);
  assert.equal(deliveries.length, 1);
});

test('tracks async browser subagent wait across Stop hook, watchdog, idle reply, and multi-turn send_message continuation', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createTempEnv(t, 'pt-subagent-stop-');
  const convId = 'conv-worker-browser-001';
  const coordId = 'conv-coord-browser-001';
  const subId = '0d725f56-1100-455a-9cff-a804e1a68d75';
  const t0 = new Date(Date.now() - 120_000).toISOString();
  const t1 = new Date(Date.now() - 110_000).toISOString();
  const t2 = new Date(Date.now() - 60_000).toISOString();
  const t3 = new Date(Date.now() - 40_000).toISOString();
  const t4 = new Date(Date.now() - 20_000).toISOString();
  const t5 = new Date(Date.now() - 10_000).toISOString();

  const sendLog = join(tempRoot, 'coord-send.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:59996';
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-subagent';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApiScript(
    tempRoot,
    'subagent-coord-api',
    `import { appendFileSync } from 'node:fs';
     appendFileSync(${JSON.stringify(sendLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
     process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: 'ok' } } }));`,
  );

  const runStopHook = (txPath) => {
    const res = spawnSync(process.execPath, [HOOK_HANDLER_PATH, 'Stop'], {
      cwd: REPO_ROOT,
      env: buildTestChildEnv(
        {
          ANTIGRAVITY_GEMINI_DIR: geminiDir,
          ANTIGRAVITY_APP_DATA_DIR: appDataDir,
          ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
          ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
          ANTIGRAVITY_AGENTAPI_EXE: process.env.ANTIGRAVITY_AGENTAPI_EXE,
        },
        { tempRoot },
      ),
      input: JSON.stringify({
        hookEventName: 'Stop',
        conversationId: convId,
        transcriptPath: txPath,
        terminationReason: 'NO_TOOL_CALL',
      }),
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `Stop hook failed: ${res.stderr}`);
    return JSON.parse(res.stdout.trim() || '{}');
  };

  // 1. invoke_subagent(TypeName: "browser") returns status: "DONE" with conversationId; parent ends turn waiting for reply
  const waitTurn1Steps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: t0,
      content: '<USER_REQUEST>\n# 子线程任务分配: [thr-609] 核验 Web 控制台\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t0,
      tool_calls: [
        {
          name: 'invoke_subagent',
          args: {
            TypeName: '"browser"',
            Role: '"Web Settings Inspector"',
            Prompt: '"Inspect dashboard"',
          },
        },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: t1,
      content: [
        `Created At: ${t1}`,
        `Completed At: ${t1}`,
        'Created the following subagent:',
        '{',
        `  "conversationId":  "${subId}",`,
        `  "logAbsoluteUri":  "file:///C:/tmp/${subId}/transcript.jsonl"`,
        '}',
        'The subagent will send you a message when it has completed its task or requires guidance. There is no need to poll for its response.',
      ].join('\n'),
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t1,
      content: '已启动浏览器子代理检查页面，等待子代理返回结果。',
    },
  ];
  const txPath = writeTranscript(appDataDir, convId, waitTurn1Steps);

  const scanned1 = scanPendingBackgroundTasks(waitTurn1Steps, 45 * 60 * 1000, {
    conversationId: convId,
    clearOnFinalSummary: true,
  });
  assert.equal(scanned1.length, 1);
  assert.equal(scanned1[0].taskId, subId);
  assert.equal(scanned1[0].kind, 'subagent');
  assert.equal(scanned1[0].subagentType, 'browser');
  assert.equal(scanned1[0].summary, 'browser: Web Settings Inspector');

  const act1 = peekLiveActivity(convId, { runState: 'RUN_STATE_IDLE' });
  assert.equal(act1.hasPendingBgTask, true);
  assert.equal(act1.pendingBgTaskSummary, 'browser: Web Settings Inspector');
  assert.equal(act1.activeToolObj?.category, 'other');
  assert.equal(act1.activeToolObj?.target, 'browser: Web Settings Inspector');

  const comp1 = extractThreadCompletion(convId, txPath);
  assert.equal(comp1.waitingOnBackgroundTask, true);
  assert.deepEqual(comp1.pendingTaskIds, [subId]);

  const parsedWaiting = parseThreadTranscript(convId);
  const subToolEntryWaiting = parsedWaiting.items
    .filter((it) => it.kind === 'trace')
    .flatMap((tr) => tr.entries.filter((e) => e.kind === 'tool'))
    .find((e) => e.name === 'invoke_subagent');
  assert.ok(subToolEntryWaiting);
  assert.equal(subToolEntryWaiting.running, true);
  const interimAssistant = parsedWaiting.items.find((it) => it.id === 'step-3');
  assert.ok(interimAssistant);
  assert.equal(interimAssistant.isFinalReply, false);
  assert.equal(interimAssistant.showFooter, false);

  const reg = loadRegistry();
  reg.coordinators['__subagent_test__'] = {
    key: '__subagent_test__',
    conversationId: coordId,
    workspacePath: '',
    title: '[Coordinator] Browser Subagent Test',
  };
  reg.threads['thr-609'] = {
    threadId: 'thr-609',
    conversationId: convId,
    coordinatorId: coordId,
    workspaceKey: '__subagent_test__',
    title: '核验 Web 控制台',
    model: 'pro',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: t0,
    updatedAt: t1,
  };
  saveRegistry(reg);

  const stopOut1 = runStopHook(txPath);
  assert.equal(stopOut1.decision, 'stop');
  const regAfterWait1 = loadRegistry({ bypassCache: true });
  assert.equal(regAfterWait1.threads['thr-609'].pushedToCoordinatorAt || '', '');
  assert.equal(regAfterWait1.threads['thr-609'].lastCompletedAt || '', '');

  // Watchdog treats RUN_STATE_IDLE + liveHasPendingBgTask=true as verified bg wait (no false state_mismatch),
  // and still alerts with no_progress_bg_task once bgTaskThresholdMin elapses.
  const nowMs = Date.parse(t1);
  const wdWatching = evaluateThreadWatchdogState({
    thread: { ...regAfterWait1.threads['thr-609'], runState: 'RUN_STATE_IDLE', hasPendingBgTask: true },
    signals: {
      runState: 'RUN_STATE_IDLE',
      updatedAt: t1,
      bucket: 'working',
      toolStepCount: act1.toolStepCount,
      liveHasPendingBgTask: true,
      storedHasPendingBgTask: true,
      needsUserAction: false,
      activeTool: act1.activeTool,
      transcriptStat: { exists: true, size: 1200, mtimeMs: nowMs },
      completion: comp1,
      liveAct: act1,
    },
    prevEntry: null,
    config: WATCHDOG_DEFAULTS,
    nowMs: nowMs + 5 * 60_000,
  });
  assert.equal(wdWatching.stalled, false);
  assert.equal(wdWatching.skipReason, 'within_threshold');

  const wdStalledBg = evaluateThreadWatchdogState({
    thread: { ...regAfterWait1.threads['thr-609'], runState: 'RUN_STATE_IDLE', hasPendingBgTask: true },
    signals: {
      runState: 'RUN_STATE_IDLE',
      updatedAt: t1,
      bucket: 'working',
      toolStepCount: act1.toolStepCount,
      liveHasPendingBgTask: true,
      storedHasPendingBgTask: true,
      needsUserAction: false,
      activeTool: act1.activeTool,
      transcriptStat: { exists: true, size: 1200, mtimeMs: nowMs },
      completion: comp1,
      liveAct: act1,
    },
    prevEntry: wdWatching.entry,
    config: WATCHDOG_DEFAULTS,
    nowMs: nowMs + (WATCHDOG_DEFAULTS.bgTaskThresholdMin + 2) * 60_000,
  });
  assert.equal(wdStalledBg.stalled, true);
  assert.equal(wdStalledBg.entry?.stallReason, 'no_progress_bg_task');

  // 2. [BROWSER_HOST_FACTS] + [Message] sender=<subId> clears pending state even when browser subagent stays idle (not killed)
  const reply1Steps = [
    ...waitTurn1Steps,
    {
      step_index: 4,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: t2,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${t2} sender=system priority=MESSAGE_PRIORITY_LOW content=[BROWSER_HOST_FACTS subagent=${subId}] Host-observed facts.\nvisited_origins: https://example.com\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: t2,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${t2} sender=${subId} priority=MESSAGE_PRIORITY_HIGH content=COMPLETED / TASK_COMPLETED\n\nObserved page state ok.\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t3,
      content: '### 线程总结\n已完成首次页面核验。',
    },
  ];
  writeTranscript(appDataDir, convId, reply1Steps);

  const actDone1 = peekLiveActivity(convId, { runState: 'RUN_STATE_IDLE' });
  assert.equal(actDone1.hasPendingBgTask, false);
  const compDone1 = extractThreadCompletion(convId, txPath);
  assert.equal(compDone1.waitingOnBackgroundTask, false);
  assert.equal(compDone1.stepIndex, 6);

  const parsedDone1 = parseThreadTranscript(convId);
  const subToolEntryDone = parsedDone1.items
    .filter((it) => it.kind === 'trace')
    .flatMap((tr) => tr.entries.filter((e) => e.kind === 'tool'))
    .find((e) => e.name === 'invoke_subagent');
  assert.equal(subToolEntryDone?.running, false);
  assert.equal(subToolEntryDone?.done, true);
  const subReplyCard = parsedDone1.items.find((it) => it.kind === 'task_result' && it.taskId === subId);
  assert.ok(subReplyCard, 'subagent reply should render as task_result instead of user bubble');

  const stopOutDone1 = runStopHook(txPath);
  assert.equal(stopOutDone1.decision, 'stop');
  const regAfterDone1 = loadRegistry({ bypassCache: true });
  assert.equal(regAfterDone1.threads['thr-609'].lastSyncedStepIndex, 6);
  assert.ok(regAfterDone1.threads['thr-609'].pushedToCoordinatorAt);

  // 3. Follow-up send_message to the same idle subagent re-enters pending state, then clears on second reply
  const followUpPendingSteps = [
    ...reply1Steps,
    {
      step_index: 7,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: t4,
      content: '<USER_REQUEST>\n请让同一个浏览器子代理继续点击下一页检查明细\n</USER_REQUEST>',
    },
    {
      step_index: 8,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t4,
      tool_calls: [
        {
          name: 'send_message',
          args: {
            Recipient: JSON.stringify(subId),
            Message: '"Click Next and report page 2."',
          },
        },
      ],
    },
    {
      step_index: 9,
      type: 'GENERIC',
      status: 'DONE',
      created_at: t4,
      content: `Created At: ${t4}\nCompleted At: ${t4}\nMessage sent to "${subId}".`,
    },
    {
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t4,
      content: '已向同一个浏览器子代理发送续聊指令，等待第 2 页结果。',
    },
  ];
  writeTranscript(appDataDir, convId, followUpPendingSteps);

  const actFollowWait = peekLiveActivity(convId, { runState: 'RUN_STATE_IDLE' });
  assert.equal(actFollowWait.hasPendingBgTask, true);
  assert.equal(actFollowWait.pendingBgTaskSummary, 'browser: Web Settings Inspector');
  const compFollowWait = extractThreadCompletion(convId, txPath);
  assert.equal(compFollowWait.waitingOnBackgroundTask, true);
  assert.deepEqual(compFollowWait.pendingTaskIds, [subId]);

  const stopOutFollowWait = runStopHook(txPath);
  assert.equal(stopOutFollowWait.decision, 'stop');
  assert.equal(loadRegistry({ bypassCache: true }).threads['thr-609'].lastSyncedStepIndex, 6);

  // Second reply from the same subagent clears pending state again and allows Stop hook to sync Turn 2
  const followUpDoneSteps = [
    ...followUpPendingSteps,
    {
      step_index: 11,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: t5,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${t5} sender=${subId} priority=MESSAGE_PRIORITY_HIGH content=COMPLETED / TASK_COMPLETED\n\nPage 2 verified.\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 12,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: t5,
      content: '### 线程总结\n已完成第 2 页复核。',
    },
  ];
  writeTranscript(appDataDir, convId, followUpDoneSteps);

  const actFollowDone = peekLiveActivity(convId, { runState: 'RUN_STATE_IDLE' });
  assert.equal(actFollowDone.hasPendingBgTask, false);
  const stopOutFollowDone = runStopHook(txPath);
  assert.equal(stopOutFollowDone.decision, 'stop');
  assert.equal(loadRegistry({ bypassCache: true }).threads['thr-609'].lastSyncedStepIndex, 12);

  const deliveries = readFileSync(sendLog, 'utf8').trim().split(/\r?\n/);
  assert.equal(deliveries.length, 2, 'Stop hook must deliver exactly twice (after reply 1 and reply 2, never while waiting)');
});

test('handles manage_subagents kill/kill_all, multi-subagent concurrency, failed calls, and tail-truncated send_message safely', () => {
  const convId = 'conv-subagent-matrix-01';
  const sub1 = '11111111-1111-4111-8111-111111111111';
  const sub2 = '22222222-2222-4222-8222-222222222222';
  const parentId = '99999999-9999-4999-8999-999999999999';
  const nowIso = new Date().toISOString();

  // 1. Multi-subagent concurrency: 1 replies while 1 waits -> stays pending; both reply -> clears
  const multiSteps = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [
        { name: 'invoke_subagent', args: { TypeName: 'browser', Role: 'Tab A' } },
        { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Repo B' } },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Created the following subagent:\n{"conversationId":"${sub1}"}`,
    },
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Created the following subagent:\n{"conversationId":"${sub2}"}`,
    },
  ];
  const pendingBoth = scanPendingBackgroundTasks(multiSteps, 45 * 60 * 1000, { conversationId: convId });
  assert.deepEqual(pendingBoth.map((x) => x.taskId), [sub1, sub2]);

  const multiOneReplied = [
    ...multiSteps,
    {
      step_index: 4,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: nowIso,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=${sub1} priority=MESSAGE_PRIORITY_HIGH content=Tab A done\n</SYSTEM_MESSAGE>`,
    },
  ];
  const pendingOne = scanPendingBackgroundTasks(multiOneReplied, 45 * 60 * 1000, { conversationId: convId });
  assert.deepEqual(pendingOne.map((x) => x.taskId), [sub2]);

  const multiAllReplied = [
    ...multiOneReplied,
    {
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: nowIso,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=${sub2} priority=MESSAGE_PRIORITY_HIGH content=Repo B done\n</SYSTEM_MESSAGE>`,
    },
  ];
  assert.deepEqual(scanPendingBackgroundTasks(multiAllReplied, 45 * 60 * 1000, { conversationId: convId }), []);

  // 2. manage_subagents kill & kill_all (kill_all clears subagents without wiping active run_command bg task)
  const killByIdSteps = [
    ...multiSteps,
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [
        {
          name: 'manage_subagents',
          args: { Action: '"kill"', ConversationIds: JSON.stringify([sub1]) },
        },
      ],
    },
    {
      step_index: 5,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: 'Successfully killed 1 subagent(s) and their descendants.',
    },
  ];
  assert.deepEqual(
    scanPendingBackgroundTasks(killByIdSteps, 45 * 60 * 1000, { conversationId: convId }).map((x) => x.taskId),
    [sub2],
  );

  const killAllPreservesBgCmdSteps = [
    ...multiSteps,
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"node long.mjs"', toolSummary: '"Long job"' } },
        { name: 'schedule', args: { DurationSeconds: 180, IsDaemon: false, Prompt: '"Remind follow-up"' } },
      ],
    },
    {
      step_index: 5,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: nowIso,
      content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${convId}/task-5`,
    },
    {
      step_index: 6,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: nowIso,
      content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${convId}/task-7`,
    },
    {
      step_index: 7,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [{ name: 'manage_subagents', args: { Action: '"kill_all"' } }],
    },
    {
      step_index: 8,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: 'Successfully killed 2 subagent(s) and their descendants.',
    },
  ];
  assert.deepEqual(
    scanPendingBackgroundTasks(killAllPreservesBgCmdSteps, 45 * 60 * 1000, { conversationId: convId }).map(
      (x) => x.taskId,
    ),
    [`${convId}/task-5`, `${convId}/task-7`],
  );

  // [Notice] All your subagents and background tasks have been stopped clears all pending items
  const noticeStoppedSteps = [
    ...killAllPreservesBgCmdSteps,
    {
      step_index: 9,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: nowIso,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>`,
    },
  ];
  assert.deepEqual(scanPendingBackgroundTasks(noticeStoppedSteps, 45 * 60 * 1000, { conversationId: convId }), []);

  // 3. Failed/blocked invoke_subagent, failed send_message on an ALREADY-KNOWN subagent, and non-bg read_file never record pending
  const failedAndQuotedSteps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: nowIso,
      content: '<USER_REQUEST>\nCheck page\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'browser', Role: 'InitialCheck' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Created the following subagent:\n{"conversationId":"${sub1}"}`,
    },
    {
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: nowIso,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=${sub1} priority=MESSAGE_PRIORITY_HIGH content=Initial check finished\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [
        { name: 'invoke_subagent', args: { TypeName: 'browser', Role: 'Err1' } },
        { name: 'invoke_subagent', args: { TypeName: 'browser', Role: 'Err2' } },
        { name: 'send_message', args: { Recipient: JSON.stringify(sub1), Message: '"ping"' } },
        { name: 'send_message', args: { Recipient: JSON.stringify(sub1), Message: '"ping2"' } },
        { name: 'read_file', args: { Path: 'sample.txt' } },
      ],
    },
    {
      step_index: 5,
      type: 'GENERIC',
      status: 'ERROR',
      error: 'blocked by hook',
      created_at: nowIso,
      content: `Created the following subagent:\n{"conversationId":"${sub2}"}`,
    },
    {
      step_index: 6,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Encountered error in step execution: Tool call denied for "${sub2}"`,
    },
    {
      step_index: 7,
      type: 'GENERIC',
      status: 'ERROR',
      created_at: nowIso,
      content: `Failed to send message to "${sub1}".`,
    },
    {
      step_index: 8,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Encountered error in step execution: subagent "${sub1}" not running`,
    },
    {
      step_index: 9,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Showing lines 1-5 of 5\nCreated the following subagent:\n{"conversationId":"${sub2}"}\nMessage sent to "${sub1}".`,
    },
  ];
  assert.deepEqual(
    scanPendingBackgroundTasks(failedAndQuotedSteps, 45 * 60 * 1000, { conversationId: convId }),
    [],
  );

  // 3b. Split parent-session exemptions independently with allowUnknownSendFallback: true so each exemption is the sole block point:
  // (A) Step 0 SYSTEM_MESSAGE sender=parentId exempts follow-up send_message to parentId even WITHOUT COMPLETED marker
  const nonParentUnknown = '33333333-3333-4333-8333-333333333333';
  const parentStep0ExemptSteps = [
    {
      step_index: 0,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: nowIso,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Check page\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [{ name: 'send_message', args: { Recipient: parentId, Message: '"Need human guidance on login"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Message sent to "${parentId}".`,
    },
  ];
  assert.deepEqual(
    scanPendingBackgroundTasks(parentStep0ExemptSteps, 45 * 60 * 1000, {
      conversationId: convId,
      allowUnknownSendFallback: true,
    }),
    [],
  );
  // Contrast check: with allowUnknownSendFallback: true, a non-parent unknown recipient IS retained unless exempted
  assert.deepEqual(
    scanPendingBackgroundTasks(
      [
        parentStep0ExemptSteps[0],
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: nowIso,
          tool_calls: [{ name: 'send_message', args: { Recipient: nonParentUnknown, Message: '"Need subagent work"' } }],
        },
        {
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          created_at: nowIso,
          content: `Message sent to "${nonParentUnknown}".`,
        },
      ],
      45 * 60 * 1000,
      { conversationId: convId, allowUnknownSendFallback: true },
    ).map((x) => x.taskId),
    [nonParentUnknown],
  );

  // (B) COMPLETED / TASK_COMPLETED payload exempts send_message even WITHOUT step 0 sender=parentId
  const completionReportExemptSteps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: nowIso,
      content: '<USER_REQUEST>\nVerify report back\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [
        { name: 'send_message', args: { Recipient: sub2, Message: '"COMPLETED / TASK_COMPLETED\\nVerified OK"' } },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Message sent to "${sub2}".`,
    },
  ];
  assert.deepEqual(
    scanPendingBackgroundTasks(completionReportExemptSteps, 45 * 60 * 1000, {
      conversationId: convId,
      allowUnknownSendFallback: true,
    }),
    [],
  );

  // 3c. Orphan GENERIC (!call) cases: genuine orphan start tracked, quoted output & parent send ignored
  const orphanStartSteps = [
    {
      step_index: 1,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Created At: ${nowIso}\nCompleted At: ${nowIso}\nCreated the following subagent:\n{"conversationId":"${sub1}"}`,
    },
  ];
  assert.deepEqual(
    scanPendingBackgroundTasks(orphanStartSteps, 45 * 60 * 1000, { conversationId: convId }).map((x) => x.taskId),
    [sub1],
  );

  const orphanQuotedAndParentSteps = [
    {
      step_index: 0,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: nowIso,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Task\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 1,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Showing lines 1-5 of 5\nCreated the following subagent:\n{"conversationId":"${sub1}"}`,
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Command exited with code 0.\nCreated the following subagent:\n{"conversationId":"${sub2}"}`,
    },
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Message sent to "${parentId}".`,
    },
  ];
  assert.deepEqual(
    scanPendingBackgroundTasks(orphanQuotedAndParentSteps, 45 * 60 * 1000, { conversationId: convId }),
    [],
  );

  // 4. Tail-truncated partial slice (step_index > 0) keeps known/recent send_message up to 2m,
  //    while full transcript starting at step_index 0 rejects unknown non-subagent send_message
  const tailOnlySendSteps = [
    {
      step_index: 48,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [{ name: 'send_message', args: { Recipient: sub1, Message: '"Please check tab 2"' } }],
    },
    {
      step_index: 49,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Created At: ${nowIso}\nCompleted At: ${nowIso}\nMessage sent to "${sub1}".`,
    },
  ];
  const tailPending = scanPendingBackgroundTasks(tailOnlySendSteps, 45 * 60 * 1000, { conversationId: convId });
  assert.equal(tailPending.length, 1);
  assert.equal(tailPending[0].taskId, sub1);

  const staleIso = new Date(Date.now() - 4 * 60_000).toISOString();
  const staleTailOnlySendSteps = [
    {
      step_index: 48,
      type: 'PLANNER_RESPONSE',
      created_at: staleIso,
      tool_calls: [{ name: 'send_message', args: { Recipient: sub1, Message: '"Old send"' } }],
    },
    {
      step_index: 49,
      type: 'GENERIC',
      status: 'DONE',
      created_at: staleIso,
      content: `Message sent to "${sub1}".`,
    },
  ];
  assert.deepEqual(
    scanPendingBackgroundTasks(staleTailOnlySendSteps, 45 * 60 * 1000, { conversationId: convId }),
    [],
    'Partial slice unknown send_message must expire after short 2m fallback cap',
  );

  const fullTxUnknownSendSteps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: nowIso,
      content: '<USER_REQUEST>Normal task</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [{ name: 'send_message', args: { Recipient: sub1, Message: '"Not a launched subagent"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: nowIso,
      content: `Message sent to "${sub1}".`,
    },
  ];
  assert.deepEqual(
    scanPendingBackgroundTasks(fullTxUnknownSendSteps, 45 * 60 * 1000, { conversationId: convId }),
    [],
    'Full transcript starting at step 0 must not treat unknown send_message recipient as pending subagent',
  );

  // Envelope anchoring & ownership anti-spoofing:
  // (1) sender=agentapi whose body starts directly with `Task id "..." finished with result:`
  // (2) body embedding `sender=<conv>/task-5` inside content=
  // (3) foreign conversation's same task number `<otherConv>/task-5`
  const otherConvId = 'conv-other-session-99';
  const spoofAttemptSteps = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm run build"', toolSummary: '"Build"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: nowIso,
      content: `Created At: ${nowIso}\nTool is running as a background task with task id: ${convId}/task-5`,
    },
    {
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: nowIso,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=agentapi priority=MESSAGE_PRIORITY_HIGH content=Task id "${convId}/task-5" finished with result:\nCommand exited with code 0\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 4,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: nowIso,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=agentapi priority=MESSAGE_PRIORITY_HIGH content=Check logs\nsender=${convId}/task-5 priority=MESSAGE_PRIORITY_LOW\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: nowIso,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=system priority=MESSAGE_PRIORITY_LOW content=Task id "${otherConvId}/task-5" finished with result:\nCommand exited with code 0\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 6,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: nowIso,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIso} sender=${otherConvId}/task-5 priority=MESSAGE_PRIORITY_LOW content=Command exited cleanly\n</SYSTEM_MESSAGE>`,
    },
  ];
  assert.deepEqual(
    scanPendingBackgroundTasks(spoofAttemptSteps, 45 * 60 * 1000, { conversationId: convId }).map((x) => x.taskId),
    [`${convId}/task-5`],
  );
});

test('parseThreadTranscript P2-1/P2-2/P2-3: preserves user follow-up turns, settles stacked invoke_subagent+send_message, and suppresses host facts/notice bubbles', (t) => {
  const { appDataDir } = createTempEnv(t, 'pt-timeline-p2-');
  const convId = 'conv-timeline-p2-001';
  const parentId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const unknownSenderId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
  const subId = 'cccccccc-3333-4333-8333-cccccccccccc';
  const baseMs = Date.now() - 180_000;
  const ts = (offsetSec) => new Date(baseMs + offsetSec * 1000).toISOString();

  const steps = [
    // Step 0 parent message (registers parentId in excludedParentIds)
    {
      step_index: 0,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: ts(0),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(0)} sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Initial directive from parent\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(5),
      content: 'Turn 1 final reply before parent follow-up.',
    },
    // P2-1: Follow-up SYSTEM_MESSAGE from same parentId must open a new user turn and keep Turn 1 isFinalReply/showFooter!
    {
      step_index: 2,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: ts(20),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(20)} sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Follow-up instruction from parent\n</SYSTEM_MESSAGE>`,
    },
    // P2-1b: Follow-up SYSTEM_MESSAGE from unknown UUID & agentapi also stay user turns
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(25),
      content: 'Turn 2 reply before unknown sender.',
    },
    {
      step_index: 4,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: ts(30),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(30)} sender=${unknownSenderId} priority=MESSAGE_PRIORITY_HIGH content=External peer follow-up\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(35),
      content: 'Turn 3 reply before agentapi.',
    },
    {
      step_index: 6,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: ts(40),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(40)} sender=agentapi priority=MESSAGE_PRIORITY_HIGH content=Coordinator message via agentapi\n</SYSTEM_MESSAGE>`,
    },
    // P2-2: invoke_subagent followed by pre-reply send_message
    {
      step_index: 7,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(50),
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"browser"', Role: '"Inspector"' } }],
    },
    {
      step_index: 8,
      type: 'GENERIC',
      status: 'DONE',
      created_at: ts(51),
      content: `Created the following subagent:\n{"conversationId":"${subId}"}`,
    },
    {
      step_index: 9,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(60),
      tool_calls: [{ name: 'send_message', args: { Recipient: JSON.stringify(subId), Message: '"Also check modal"' } }],
    },
    {
      step_index: 10,
      type: 'GENERIC',
      status: 'DONE',
      created_at: ts(61),
      content: `Message sent to "${subId}".`,
    },
  ];
  writeTranscript(appDataDir, convId, steps);

  // While subagent is still waiting, both stacked entries must be running: true
  const waitingParsed = parseThreadTranscript(convId);
  const waitingTools = waitingParsed.items
    .filter((it) => it.kind === 'trace')
    .flatMap((tr) => tr.entries.filter((e) => e.kind === 'tool'));
  const invokeWait = waitingTools.find((e) => e.name === 'invoke_subagent');
  const sendWait = waitingTools.find((e) => e.name === 'send_message');
  assert.equal(invokeWait?.running, true);
  assert.equal(sendWait?.running, true);

  // Check P2-1 turn classification & Turn 1/2/3 isFinalReply/showFooter preservation before adding reply
  const repliesBefore = waitingParsed.items.filter((it) => it.kind === 'assistant');
  const turn1ReplyBefore = repliesBefore.find((it) => it.text?.includes('Turn 1 final reply'));
  const turn2ReplyBefore = repliesBefore.find((it) => it.text?.includes('Turn 2 reply'));
  const turn3ReplyBefore = repliesBefore.find((it) => it.text?.includes('Turn 3 reply'));
  assert.equal(turn1ReplyBefore?.isFinalReply, true, 'Parent follow-up must not steal Turn 1 isFinalReply');
  assert.equal(turn1ReplyBefore?.showFooter, true, 'Parent follow-up must preserve Turn 1 showFooter');
  assert.equal(turn2ReplyBefore?.isFinalReply, true, 'Unknown UUID follow-up must not steal Turn 2 isFinalReply');
  assert.equal(turn2ReplyBefore?.showFooter, true, 'Unknown UUID follow-up must preserve Turn 2 showFooter');
  assert.equal(turn3ReplyBefore?.isFinalReply, true, 'agentapi follow-up must not steal Turn 3 isFinalReply');
  assert.equal(turn3ReplyBefore?.showFooter, true, 'agentapi follow-up must preserve Turn 3 showFooter');
  assert.equal(waitingParsed.items.filter((it) => it.kind === 'task_result').length, 0);
  const userTexts = waitingParsed.items.filter((it) => it.kind === 'user').map((it) => it.text);
  assert.ok(userTexts.some((txt) => txt.includes('Follow-up instruction from parent')));
  assert.ok(userTexts.some((txt) => txt.includes('External peer follow-up')));
  assert.ok(userTexts.some((txt) => txt.includes('Coordinator message via agentapi')));

  // P2-3 + P2-2 + P3-3 settlement: append BROWSER_HOST_FACTS (both newline & single-line <SYSTEM_MESSAGE> wrappers + omitted sender), subagent reply, and Notice
  writeTranscript(appDataDir, convId, [
    ...steps,
    {
      step_index: 11,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: ts(70),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(70)} sender=system priority=MESSAGE_PRIORITY_LOW content=[BROWSER_HOST_FACTS subagent=${subId}] Visited https://example.com\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 12,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: ts(70),
      content: `<SYSTEM_MESSAGE>[Message] timestamp=${ts(70)} priority=MESSAGE_PRIORITY_LOW content=[BROWSER_HOST_FACTS subagent=${subId}] Single-line host wrapper</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 13,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: ts(71),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(71)} sender=${subId} priority=MESSAGE_PRIORITY_HIGH content=Modal verified.\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 14,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: ts(80),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${ts(80)} sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped.\n</SYSTEM_MESSAGE>`,
    },
    {
      step_index: 15,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(85),
      content: 'All done cleanly.',
    },
  ]);

  const settledParsed = parseThreadTranscript(convId);
  const settledTools = settledParsed.items
    .filter((it) => it.kind === 'trace')
    .flatMap((tr) => tr.entries.filter((e) => e.kind === 'tool'));
  const invokeSettled = settledTools.find((e) => e.name === 'invoke_subagent');
  const sendSettled = settledTools.find((e) => e.name === 'send_message');
  assert.equal(invokeSettled?.running, false, 'Original invoke_subagent must settle to running=false');
  assert.equal(invokeSettled?.done, true, 'Original invoke_subagent must settle to done=true');
  assert.equal(sendSettled?.running, false, 'Follow-up send_message must settle to running=false');
  assert.equal(sendSettled?.done, true, 'Follow-up send_message must settle to done=true');

  const settledUserBubbles = settledParsed.items.filter((it) => it.kind === 'user');
  assert.equal(
    settledUserBubbles.filter((it) => /\[BROWSER_HOST_FACTS|\[Notice\]/.test(it.text || '')).length,
    0,
    'System host facts (newline & same-line) and Notice must never render as pseudo-user bubbles',
  );
  const subTaskResult = settledParsed.items.find((it) => it.kind === 'task_result' && it.taskId === subId);
  assert.ok(subTaskResult, 'Known subagent reply renders as task_result');
  for (const snippet of ['Turn 1 final reply', 'Turn 2 reply', 'Turn 3 reply']) {
    const replyItem = settledParsed.items.find((it) => it.kind === 'assistant' && it.text?.includes(snippet));
    assert.equal(replyItem?.isFinalReply, true, `${snippet} keeps isFinalReply=true`);
    assert.equal(replyItem?.showFooter, true, `${snippet} keeps showFooter=true`);
  }
});

test('recovers >160KB tail-truncated multi-turn subagent identity via full transcript fallback and ignores >160KB unknown recipients', (t) => {
  const { appDataDir } = createTempEnv(t, 'pt-tail-recover-');
  const convId = 'conv-tail-recovery-01';
  const knownSub = 'dddddddd-4444-4444-8444-dddddddddddd';
  const strangerUuid = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';
  const oldIso = new Date(Date.now() - 8 * 60_000).toISOString();
  const tailSendIso = new Date(Date.now() - 5 * 60_000).toISOString(); // older than 2m fallback cap!
  const filler = 'x'.repeat(4096);

  const steps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: oldIso,
      content: '<USER_REQUEST>Long session</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: oldIso,
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"browser"', Role: '"Portal Reader"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: oldIso,
      content: `Created the following subagent:\n{"conversationId":"${knownSub}"}`,
    },
    {
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: oldIso,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${oldIso} sender=${knownSub} priority=MESSAGE_PRIORITY_HIGH content=First reply\n</SYSTEM_MESSAGE>`,
    },
  ];
  for (let idx = 4; idx < 52; idx++) {
    steps.push({
      step_index: idx,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: oldIso,
      content: `Step ${idx} work: ${filler}`,
    });
  }
  steps.push(
    {
      step_index: 52,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: tailSendIso,
      tool_calls: [
        { name: 'send_message', args: { Recipient: JSON.stringify(knownSub), Message: '"Continue page 2"' } },
        { name: 'send_message', args: { Recipient: JSON.stringify(strangerUuid), Message: '"Unrelated UUID"' } },
      ],
    },
    {
      step_index: 53,
      type: 'GENERIC',
      status: 'DONE',
      created_at: tailSendIso,
      content: `Message sent to "${knownSub}".`,
    },
    {
      step_index: 54,
      type: 'GENERIC',
      status: 'DONE',
      created_at: tailSendIso,
      content: `Message sent to "${strangerUuid}".`,
    },
  );
  const txPath = writeTranscript(appDataDir, convId, steps);

  const live = peekLiveActivity(convId, { runState: 'RUN_STATE_IDLE' });
  assert.equal(live.hasPendingBgTask, true);
  assert.equal(live.pendingBgTaskSummary, 'browser: Portal Reader');
  const comp = extractThreadCompletion(convId, txPath);
  assert.equal(comp.waitingOnBackgroundTask, true);
  assert.deepEqual(comp.pendingTaskIds, [knownSub]);

  // P3-5: Once the tail-window send_message settles in the tail (replied/stopped),
  // pre-TTL pendingMap no longer holds any `isUnknownRecipient`, so NO full-file recovery read occurs.
  const preTailProbeConv = 'conv-tail-no-reread-02';
  const preTailOnlySub = '12121212-1212-4121-8121-121212121212';
  const tailSettledSub = '34343434-3434-4343-8343-343434343434';
  const noRereadSteps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: oldIso,
      content: '<USER_REQUEST>Tail optimization check</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: oldIso,
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"PreTailMarker"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: oldIso,
      content: `Created the following subagent:\n{"conversationId":"${preTailOnlySub}"}`,
    },
  ];
  for (let idx = 3; idx < 51; idx++) {
    noRereadSteps.push({
      step_index: idx,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: oldIso,
      content: `Step ${idx} padding: ${filler}`,
    });
  }
  noRereadSteps.push(
    {
      step_index: 51,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: tailSendIso,
      tool_calls: [{ name: 'send_message', args: { Recipient: JSON.stringify(tailSettledSub), Message: '"Finish"' } }],
    },
    {
      step_index: 52,
      type: 'GENERIC',
      status: 'DONE',
      created_at: tailSendIso,
      content: `Message sent to "${tailSettledSub}".`,
    },
    {
      step_index: 53,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: nowIsoFromOffset(60),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${nowIsoFromOffset(60)} sender=${tailSettledSub} priority=MESSAGE_PRIORITY_HIGH content=Tail settled\n</SYSTEM_MESSAGE>`,
    },
  );
  function nowIsoFromOffset(secAgo) {
    return new Date(Date.now() - secAgo * 1000).toISOString();
  }
  const noRereadPath = writeTranscript(appDataDir, preTailProbeConv, noRereadSteps);
  // Because tailSettledSub already replied inside the tail, full transcript is NOT re-read, so preTailOnlySub is not resurfaced.
  assert.equal(peekLiveActivity(preTailProbeConv, { runState: 'RUN_STATE_IDLE' }).hasPendingBgTask, false);
  assert.equal(extractThreadCompletion(preTailProbeConv, noRereadPath).waitingOnBackgroundTask, false);
});

test('watchdog end-to-end: resolvePendingBgMaxAgeMs + real scanPendingBackgroundTasks drive evaluateThreadWatchdogState, patrolProjectScope & Stop hook past bgTaskThresholdMin (default 20m and custom 60m)', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createTempEnv(t, 'pt-wd-bg-e2e-');
  assert.equal(resolvePendingBgMaxAgeMs(), 45 * 60_000);
  assert.equal(resolvePendingBgMaxAgeMs(20), 45 * 60_000);
  assert.equal(resolvePendingBgMaxAgeMs(60), 75 * 60_000);
  assert.equal(resolvePendingBgMaxAgeMs(120), 135 * 60_000);
  const repoDir = join(tempRoot, 'demo-repo');
  const wk = normalizeKey(repoDir);
  const coordConv = 'conv-coord-wd-bg';
  const thrConv = 'conv-thr-wd-bg';
  const subId = 'ffffffff-6666-4666-8666-ffffffffffff';
  const baseMs = Date.now();
  const launchMs = baseMs - 22 * 60_000;
  const launchIso = new Date(launchMs).toISOString();

  const txSteps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: launchIso,
      content: '<USER_REQUEST>Run long browser audit</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: launchIso,
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"browser"', Role: '"Slow Audit"' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: launchIso,
      content: `Created the following subagent:\n{"conversationId":"${subId}"}`,
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: launchIso,
      content: 'Waiting on Slow Audit subagent.',
    },
  ];
  const txPath = writeTranscript(appDataDir, thrConv, txSteps);
  utimesSync(txPath, new Date(launchMs), new Date(launchMs));

  // 1. Direct scanPendingBackgroundTasks -> evaluateThreadWatchdogState
  const maxAgeDefault = Math.max(45 * 60_000, (WATCHDOG_DEFAULTS.bgTaskThresholdMin + 15) * 60_000);
  const realPending = scanPendingBackgroundTasks(txSteps, maxAgeDefault, { conversationId: thrConv, nowMs: baseMs });
  assert.equal(realPending.length, 1);
  assert.equal(realPending[0].taskId, subId);

  const comp22 = extractThreadCompletion(thrConv, txPath, { maxAgeMs: maxAgeDefault, nowMs: baseMs });
  const live22 = peekLiveActivity(thrConv, { runState: 'RUN_STATE_IDLE', maxAgeMs: maxAgeDefault, nowMs: baseMs });
  assert.equal(live22.hasPendingBgTask, true);

  const wdThread = {
    threadId: 'thr-wd-direct',
    conversationId: thrConv,
    status: 'running',
    runState: 'RUN_STATE_IDLE',
    hasPendingBgTask: true,
    updatedAt: launchIso,
    createdAt: launchIso,
  };
  const wdSignals22 = {
    runState: 'RUN_STATE_IDLE',
    updatedAt: launchIso,
    bucket: 'working',
    toolStepCount: live22.toolStepCount,
    liveHasPendingBgTask: live22.hasPendingBgTask,
    storedHasPendingBgTask: realPending.length > 0,
    needsUserAction: false,
    activeTool: live22.activeTool,
    transcriptStat: { exists: true, size: 900, mtimeMs: launchMs },
    completion: comp22,
    liveAct: live22,
  };
  const wdBaseline = evaluateThreadWatchdogState({
    thread: wdThread,
    signals: wdSignals22,
    prevEntry: null,
    config: WATCHDOG_DEFAULTS,
    nowMs: launchMs + 5 * 60_000,
  });
  assert.equal(wdBaseline.stalled, false);
  const startedWd = evaluateThreadWatchdogState({
    thread: wdThread,
    signals: wdSignals22,
    prevEntry: wdBaseline.entry,
    config: WATCHDOG_DEFAULTS,
    nowMs: baseMs,
  });
  assert.equal(startedWd.stalled, true);
  assert.equal(startedWd.entry?.stallReason, 'no_progress_bg_task');

  // 2. Real patrolProjectScope end-to-end (custom bgTaskThresholdMin: 60 -> 55m pending without stall, 62m stalled with no_progress_bg_task)
  mkdirSync(repoDir, { recursive: true });
  const customLaunchMs = baseMs - 55 * 60_000;
  const customLaunchIso = new Date(customLaunchMs).toISOString();
  const customSteps = txSteps.map((s) => ({ ...s, created_at: customLaunchIso }));
  const customTxPath = writeTranscript(appDataDir, thrConv, customSteps);
  utimesSync(customTxPath, new Date(customLaunchMs), new Date(customLaunchMs));

  const reg = loadRegistry();
  reg.coordinators[wk] = {
    key: wk,
    conversationId: coordConv,
    workspacePath: repoDir,
    repoRoot: repoDir,
    projectId: '',
    title: '[Coordinator] WdBgTest',
    directiveVersion: 25,
    rebindSeq: 0,
    boundAt: customLaunchIso,
    updatedAt: customLaunchIso,
  };
  reg.threads['thr-wd-bg'] = {
    id: 'thr-wd-bg',
    threadId: 'thr-wd-bg',
    projectSeq: 1,
    localId: '#1',
    title: 'Browser BG watchdog',
    conversationId: thrConv,
    coordinatorId: coordConv,
    workspaceKey: wk,
    workspacePath: repoDir,
    repoRoot: repoDir,
    runState: 'RUN_STATE_IDLE',
    bucket: 'working',
    hasPendingBgTask: true,
    archived: false,
    createdAt: customLaunchIso,
    updatedAt: customLaunchIso,
  };
  saveRegistry(reg);

  saveSettings({
    scope: 'project',
    section: 'watchdog',
    workspaceKey: wk,
    watchdog: { bgTaskThresholdMin: 60 },
  });

  const sentAlerts = [];
  const clock = { ms: baseMs };
  const patrolDeps = {
    now: () => clock.ms,
    getConversation: async (cid) => ({
      conversation: {
        id: cid,
        state: { runState: 'RUN_STATE_IDLE', updateTime: customLaunchIso },
      },
    }),
    invokeAgentApiSend: async (args) => {
      sentAlerts.push(args);
      return { queued: true };
    },
  };

  // At 55m elapsed (< 60m custom bgTaskThresholdMin), default 45m scan TTL would have expired!
  // With watchdog maxAgeMs >= bgTaskThresholdMin + 15m, thread stays pending & healthy (not stalled yet)
  const patrolAt55 = await patrolProjectScope(wk, { manual: true, deps: patrolDeps });
  assert.equal(patrolAt55.checkedCount, 1);
  assert.equal(patrolAt55.stalledCount, 0);
  const midThread = loadRegistry({ bypassCache: true }).threads['thr-wd-bg'];
  assert.equal(midThread.hasPendingBgTask, true, 'At 55m (< 60m threshold), subagent must still be pending');

  // At 62m elapsed (> 60m custom threshold), still pending -> triggers no_progress_bg_task alert!
  clock.ms = customLaunchMs + 62 * 60_000;
  const patrolAt62 = await patrolProjectScope(wk, { manual: true, deps: patrolDeps });
  assert.equal(patrolAt62.stalledCount, 1);
  assert.equal(patrolAt62.alertedCount, 1);
  assert.equal(patrolAt62.results[0].stallReason, 'no_progress_bg_task');
  assert.equal(sentAlerts.length, 1);
  assert.match(sentAlerts[0].message, /\[THREAD_STALL_ALERT\]/);

  // 3. Stop hook reads project bgTaskThresholdMin (60 -> 75m maxAgeMs) so a 55m pending subagent (> 45m default)
  //    still suppresses premature completion sync & lastCompletedAt overwrite.
  const stopRes = spawnSync(process.execPath, [HOOK_HANDLER_PATH, 'Stop'], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      },
      { tempRoot },
    ),
    input: JSON.stringify({
      hookEventName: 'Stop',
      conversationId: thrConv,
      transcriptPath: customTxPath,
      terminationReason: 'NO_TOOL_CALL',
    }),
    encoding: 'utf8',
  });
  assert.equal(stopRes.status, 0, `Stop hook failed: ${stopRes.stderr}`);
  assert.equal(JSON.parse(stopRes.stdout.trim() || '{}').decision, 'stop');
  const afterStopThread = loadRegistry({ bypassCache: true }).threads['thr-wd-bg'];
  assert.equal(afterStopThread.lastCompletedAt || '', '', 'Stop hook must honor 60m bgTaskThresholdMin -> 75m maxAgeMs');
  assert.equal(afterStopThread.pushedToCoordinatorAt || '', '', 'Stop hook must not sync completion while subagent is within custom 75m TTL');
});

test('schedule timer lifecycle: TimerCondition any/senderId early wakeup, DurationSeconds + 30s expiry, and passive timer separation in peekLiveActivity', (t) => {
  const { appDataDir } = createTempEnv(t, 'pt-sched-');
  const writeSteps = (cid, entries) => {
    const dir = join(appDataDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'transcript.jsonl'),
      `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf8',
    );
  };

  // 1. TimerCondition: "any" clears immediately on subsequent USER_INPUT wakeup and never locks idle coordinator
  const convAny = 'conv-sched-any';
  const baseMs = 1_770_000_000_000;
  const isoAt = (offsetMs) => new Date(baseMs + offsetMs).toISOString();
  const schedStepsAny = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Wait for worker</USER_REQUEST>', created_at: isoAt(0) },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          id: 'tc-sched-1',
          name: 'schedule',
          args: { DurationSeconds: 600, Prompt: 'Check worker progress', TimerCondition: 'any' },
        },
      ],
      created_at: isoAt(1000),
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: timer-any-1\nTask Description: Timer: 600s',
      created_at: isoAt(2000),
    },
  ];
  writeSteps(convAny, schedStepsAny);

  const activeAny = scanPendingBackgroundTasks(schedStepsAny, undefined, { nowMs: baseMs + 10_000 });
  assert.equal(activeAny.length, 1);
  assert.equal(activeAny[0].isScheduleTimer, true);
  assert.equal(activeAny[0].durationMs, 600_000);
  assert.equal(activeAny[0].timerCondition, 'any');

  const livePassive = peekLiveActivity(convAny, { runState: 'RUN_STATE_IDLE', nowMs: baseMs + 10_000 });
  assert.equal(livePassive.hasPendingTimer, true);
  assert.equal(livePassive.hasBlockingBgTask, false, 'Passive schedule timer must NOT count as blocking bg task');
  assert.equal(livePassive.hasPendingBgTask, true);

  // Wakeup USER_INPUT clears TimerCondition: "any" immediately
  const schedStepsAfterWakeup = [
    ...schedStepsAny,
    { step_index: 3, type: 'USER_INPUT', content: '<USER_REQUEST>Follow-up wakeup</USER_REQUEST>', created_at: isoAt(5000) },
  ];
  writeSteps(convAny, schedStepsAfterWakeup);
  assert.equal(scanPendingBackgroundTasks(schedStepsAfterWakeup, undefined, { nowMs: baseMs + 10_000 }).length, 0);
  const parsedWakeup = parseThreadTranscript(convAny);
  const schedToolItem = parsedWakeup.items.find((x) => x.kind === 'trace')?.entries?.find((e) => e.name === 'schedule');
  assert.ok(schedToolItem);
  assert.equal(schedToolItem.running, false);
  assert.equal(schedToolItem.done, true);

  // 2. TimerCondition: "<senderId>" ignores unrelated sender and clears on matching sender
  const convSender = 'conv-sched-sender';
  const senderSteps = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Await worker B</USER_REQUEST>', created_at: isoAt(0) },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          id: 'tc-sched-2',
          name: 'schedule',
          args: { DurationSeconds: 600, Prompt: 'Check sender', TimerCondition: 'agent-worker-2' },
        },
      ],
      created_at: isoAt(1000),
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: timer-sender-1\nTask Description: Timer: 600s',
      created_at: isoAt(2000),
    },
    {
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      content: '[Message] timestamp=2026-01-01T00:00:05Z sender=parent/agent-other content=Unrelated progress',
      created_at: isoAt(5000),
    },
  ];
  writeSteps(convSender, senderSteps);
  assert.equal(scanPendingBackgroundTasks(senderSteps, undefined, { nowMs: baseMs + 10_000 }).length, 1);

  const senderMatchedSteps = [
    ...senderSteps,
    {
      step_index: 4,
      type: 'SYSTEM_MESSAGE',
      content: '[Message] timestamp=2026-01-01T00:00:08Z sender=parent/agent-worker-2 content=Worker done',
      created_at: isoAt(8000),
    },
  ];
  writeSteps(convSender, senderMatchedSteps);
  assert.equal(scanPendingBackgroundTasks(senderMatchedSteps, undefined, { nowMs: baseMs + 10_000 }).length, 0);

  // 3. DurationSeconds exact TTL (DurationSeconds * 1000 + 30_000, capped by DEFAULT_PENDING_BG_MAX_AGE_MS)
  const convTtl = 'conv-sched-ttl';
  const ttlSteps = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Short wait</USER_REQUEST>', created_at: isoAt(0) },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          id: 'tc-sched-3',
          name: 'schedule',
          args: { DurationSeconds: 10, Prompt: 'Short timer', TimerCondition: 'never' },
        },
      ],
      created_at: isoAt(1000),
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: timer-short-1\nTask Description: Timer: 10s',
      created_at: isoAt(2000),
    },
  ];
  writeSteps(convTtl, ttlSteps);
  assert.equal(scanPendingBackgroundTasks(ttlSteps, undefined, { nowMs: baseMs + 2_000 + 20_000 }).length, 1);
  assert.equal(scanPendingBackgroundTasks(ttlSteps, undefined, { nowMs: baseMs + 2_000 + 41_000 }).length, 0);
});

test('modified .mjs files preserve LF line endings', () => {
  for (const rel of ['../lib/transcript.mjs', '../lib/watchdog.mjs', '../lib/store.mjs', '../scripts/hook-handler.mjs', './pending-bg-task.test.mjs', './directive-v22-coordinator-boundary.test.mjs']) {
    const bytes = readFileSync(new URL(rel, import.meta.url));
    assert.ok(!bytes.includes(Buffer.from('\r')), `${rel} must use LF line endings`);
  }
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  acquireScopedOperationLockInDb,
  closeStoreDb,
  openStoreDb,
  updateThreadFieldsOptimistic,
  upsertCoordinator,
  upsertDecisionInDb,
  upsertTaskInDb,
  upsertThreadInDb,
} from '../lib/db.mjs';
import { resetLsEndpointCache } from '../lib/ls-client.mjs';
import { resetCodexEventsCache } from '../lib/engines/codex-events.mjs';
import { normalizeKey, resetCoordinatorLiveCache, resetStorePerfCaches } from '../lib/store.mjs';
import { parseThreadTranscript, getTranscriptCacheStats, loadTranscriptSteps, resetTranscriptCaches } from '../lib/transcript.mjs';
import { isCodexThreadProcessRunning } from '../lib/engines/codex-engine.mjs';
import { createRemoteGateway } from '../lib/remote/gateway.mjs';

function setupV1Env(t, { projectCount = 2 } = {}) {
  const tempRoot = makeTestTempDir('pt-remote-v1-');
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const convDir = join(appDataDir, 'brain');
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(convDir, { recursive: true });

  const prev = {
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    APT_SIDECAR_NO_AUTOSTART: process.env.APT_SIDECAR_NO_AUTOSTART,
  };
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  process.env.APT_SIDECAR_NO_AUTOSTART = '1';
  resetLsEndpointCache();
  resetStorePerfCaches();
  resetCoordinatorLiveCache();

  const db = openStoreDb(stateDir);
  const projects = [];
  const baseTs = Date.now() - 60_000;

  for (let i = 0; i < projectCount; i++) {
    const repoDir = join(tempRoot, `repo-${i + 1}`);
    mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    writeFileSync(join(repoDir, 'README.md'), `# Project ${i + 1}\n`, 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const scopeKey = normalizeKey(repoDir);
    const coordId = `coord-v1-${i + 1}`;
    const updatedAt = new Date(baseTs + (projectCount - i) * 1000).toISOString();
    upsertCoordinator(db, scopeKey, {
      key: scopeKey,
      conversationId: coordId,
      projectId: `proj-v1-${i + 1}`,
      projectName: `Project ${i + 1}`,
      workspacePath: repoDir,
      repoRoot: repoDir,
      defaultBranch: 'main',
      title: `[Coordinator] Project ${i + 1}`,
      boundAt: updatedAt,
      createdAt: updatedAt,
      updatedAt,
    });

    const taskKey = `tsk-v1-${i + 1}`;
    const dossierRel = `.agents/tasks/tsk-001.md`;
    mkdirSync(join(repoDir, '.agents', 'tasks'), { recursive: true });
    writeFileSync(
      join(repoDir, dossierRel),
      `# [tsk-001] Task ${i + 1}\n\n## 待办事项\n- [ ] Open item A${i + 1}\n- [x] Done item B${i + 1}\n`,
      'utf8',
    );
    upsertTaskInDb(db, taskKey, {
      taskKey,
      id: 'tsk-001',
      localId: 'tsk-001',
      projectSeq: 1,
      workspaceKey: scopeKey,
      projectId: `proj-v1-${i + 1}`,
      coordinatorId: coordId,
      title: `Task ${i + 1}`,
      status: 'active',
      briefPath: dossierRel,
      createdAt: updatedAt,
      updatedAt,
      statusUpdatedAt: updatedAt,
    });

    upsertThreadInDb(db, {
      threadId: `thr-v1-${i + 1}`,
      localId: 'thr-001',
      projectSeq: 1,
      workspaceKey: scopeKey,
      projectId: `proj-v1-${i + 1}`,
      coordinatorId: coordId,
      conversationId: `conv-v1-${i + 1}`,
      title: `Worker ${i + 1}`,
      engine: 'codex',
      runState: i === 0 ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
      taskId: taskKey,
      archived: false,
      createdAt: updatedAt,
      updatedAt,
    });

    upsertDecisionInDb(db, {
      id: `dec-${100 + i}`,
      workspaceKey: scopeKey,
      projectId: `proj-v1-${i + 1}`,
      coordinatorId: coordId,
      threadId: `thr-v1-${i + 1}`,
      source: 'coordinator',
      title: `Decision ${i + 1}`,
      summary: `Confirm plan ${i + 1}`,
      status: 'pending',
      options: [
        { id: 'opt-approve', label: 'Approve', action: 'send_coordinator', message: 'Proceed' },
        { id: 'opt-dismiss', label: 'Dismiss', action: 'dismiss' },
      ],
      createdAt: updatedAt,
      updatedAt,
    });

    projects.push({ repoDir, scopeKey, coordId, taskKey });
  }

  // Write sample transcript.jsonl for Project 1 Coordinator
  const coord1TxDir = join(convDir, projects[0].coordId, '.system_generated', 'logs');
  mkdirSync(coord1TxDir, { recursive: true });
  writeFileSync(
    join(coord1TxDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: 'Start project 1',
        created_at: new Date(baseTs + 1000).toISOString(),
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        content: 'Analyzing repository structure now.',
        created_at: new Date(baseTs + 2000).toISOString(),
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  t.after(() => {
    try {
      closeStoreDb(stateDir, { checkpoint: '' });
    } catch {
      // Ignore close errors
    }
    resetLsEndpointCache();
    resetStorePerfCaches();
    resetCoordinatorLiveCache();
    resetTranscriptCaches();
    resetCodexEventsCache();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, stateDir, convDir, projects, db };
}

function callJson({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const bodyBuf =
      body === null || body === undefined
        ? null
        : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(bodyBuf ? { 'Content-Type': 'application/json', 'Content-Length': String(bodyBuf.length) } : {}),
          ...headers,
        },
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          resolvePromise({
            status: res.statusCode,
            headers: res.headers,
            rawBytes: buf.length,
            json: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    req.on('error', rejectPromise);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

test('/_r/api/v1 summary, projects (bounded top-3 + active probe), decisions, tasks, messages, and LS-offline 503 matrix', async (t) => {
  const { stateDir, projects } = setupV1Env(t, { projectCount: 5 });

  let lsOnline = false;
  const probedIds = [];
  const dispatchedCalls = [];
  const decisionCalls = [];
  const todoAdvanceCalls = [];

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      probeLsOnline: async () => lsOnline,
      probeCoordinatorLiveState: async (cid) => {
        probedIds.push(cid);
        return {
          conversationId: cid,
          runState: 'RUN_STATE_IDLE',
          isRunning: false,
          stepsDone: 2,
          stepsTotal: 4,
          stepsPercent: 50,
        };
      },
      dispatchThread: async (opts) => {
        dispatchedCalls.push(opts);
        return { threadId: `thr-dispatched-${dispatchedCalls.length}`, engine: opts.engine };
      },
      executeDecisionAction: async (opts) => {
        decisionCalls.push(opts);
        return { ok: true, action: opts.action || 'dismiss', decisionId: opts.decisionId };
      },
      executeTaskTodosAction: async (opts) => {
        todoAdvanceCalls.push(opts);
        return { ok: true, action: opts.action, sentCount: opts.items?.length || 1 };
      },
      executeTaskDossierAction: async (opts) => {
        todoAdvanceCalls.push(opts);
        return { ok: true, action: opts.action, sentCount: 1 };
      },
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({
    hostName: 'Test-Host',
    origin: addr.origin,
    apiRev: 41,
    role: 'control',
  });
  const authRes = gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: 'iOS App' });
  const authHeaders = { Authorization: `Bearer ${authRes.token}` };

  // 1. Authenticated /health + /auth/session + /auth/devices
  const health = await callJson({ port: addr.port, path: '/_r/api/v1/health', headers: authHeaders });
  assert.equal(health.status, 200);
  assert.equal(health.json.lsOnline, false);
  assert.equal(health.json.role, 'control');
  assert.equal(health.json.deviceId, authRes.device.id);

  const session = await callJson({ port: addr.port, path: '/_r/api/v1/auth/session', headers: authHeaders });
  assert.equal(session.status, 200);
  assert.equal(session.json.authMode, 'bearer');
  assert.equal(session.json.csrfToken, undefined);

  const devices = await callJson({ port: addr.port, path: '/_r/api/v1/auth/devices', headers: authHeaders });
  assert.equal(devices.status, 200);
  assert.equal(devices.json.devices.length, 1);

  // 2. /summary aggregates all 5 projects
  const summary = await callJson({ port: addr.port, path: '/_r/api/v1/summary', headers: authHeaders });
  assert.equal(summary.status, 200);
  assert.equal(summary.json.projectCount, 5);
  assert.equal(summary.json.activeThreadCount, 5);
  assert.equal(summary.json.runningThreadCount, 1);
  assert.equal(summary.json.pendingDecisionCount, 5);
  assert.equal(summary.json.openTodoCount, 5);

  // 3. /projects probes ONLY activeCoordinatorId + top 3 recent when LS is online (avoids cold-start stampede)
  lsOnline = true;
  probedIds.length = 0;
  const projectsRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/projects?activeCoordinatorId=${encodeURIComponent(projects[4].coordId)}`,
    headers: authHeaders,
  });
  assert.equal(projectsRes.status, 200);
  assert.equal(projectsRes.json.projects.length, 5);
  assert.equal(probedIds.length, 4, 'Must probe only activeCoordinatorId + top 3 most recent projects');
  assert.ok(probedIds.includes(projects[4].coordId));
  assert.equal(probedIds.includes(projects[3].coordId), false);

  // 4. /tasks cross-project & /decisions cross-project
  const tasksRes = await callJson({ port: addr.port, path: '/_r/api/v1/tasks', headers: authHeaders });
  assert.equal(tasksRes.status, 200);
  assert.equal(tasksRes.json.total, 5);

  const decRes = await callJson({ port: addr.port, path: '/_r/api/v1/decisions', headers: authHeaders });
  assert.equal(decRes.status, 200);
  assert.equal(decRes.json.total, 5);
  assert.equal(decRes.json.decisions[0].canSendToCoordinator, true);

  // 5. /coordinator/messages reads transcript.jsonl
  const msgsRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${encodeURIComponent(projects[0].coordId)}`,
    headers: authHeaders,
  });
  assert.equal(msgsRes.status, 200);
  assert.ok(msgsRes.json.items.length >= 2);
  assert.equal(msgsRes.json.waitingForUserLocked, false);

  // 6. LS offline 503 matrix
  lsOnline = false;

  // Decisions: send_coordinator -> 503 LS_OFFLINE; dismiss -> 200
  const decSendOffline = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/decisions/resolve',
    headers: authHeaders,
    body: { decisionId: 'dec-100', optionId: 'opt-approve' },
  });
  assert.equal(decSendOffline.status, 503);
  assert.equal(decSendOffline.json.code, 'LS_OFFLINE');

  const decDismissOffline = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/decisions/resolve',
    headers: authHeaders,
    body: { decisionId: 'dec-100', action: 'dismiss' },
  });
  assert.equal(decDismissOffline.status, 200);

  // Dispatch: Antigravity offline -> 503 LS_OFFLINE; Codex & Claude offline -> 200
  const dispatchAgyOffline = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/dispatch',
    headers: authHeaders,
    body: {
      coordinatorId: projects[0].coordId,
      title: 'AGY Task',
      taskPrompt: 'Do work',
      engine: 'antigravity',
    },
  });
  assert.equal(dispatchAgyOffline.status, 503);
  assert.equal(dispatchAgyOffline.json.code, 'LS_OFFLINE');

  const dispatchCodexOffline = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/dispatch',
    headers: authHeaders,
    body: {
      coordinatorId: projects[0].coordId,
      title: 'Codex Task',
      taskPrompt: 'Do work',
      engine: 'codex',
    },
  });
  assert.equal(dispatchCodexOffline.status, 200);
  assert.equal(dispatchCodexOffline.json.engine, 'codex');

  // Todos advance offline -> 503 LS_OFFLINE; online -> 200
  const todosOffline = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/todos/advance',
    headers: authHeaders,
    body: {
      coordinatorId: projects[0].coordId,
      taskId: 'tsk-001',
      todoIndices: [0],
    },
  });
  assert.equal(todosOffline.status, 503);
  assert.equal(todosOffline.json.code, 'LS_OFFLINE');

  lsOnline = true;
  const todosOnline = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/todos/advance',
    headers: authHeaders,
    body: {
      coordinatorId: projects[0].coordId,
      taskId: 'tsk-001',
      todoIndices: [0],
      note: '/plan',
    },
  });
  assert.equal(todosOnline.status, 200);
  assert.equal(todoAdvanceCalls.length, 1);
});

test('/_r/api/v1/coordinator/send enforces 409 waiting/busy guards, cancel_and_send, 60s SQLite idempotency, forbids customAgentSpec, and verifies transcript on timeout', async (t) => {
  const { stateDir, convDir, projects } = setupV1Env(t, { projectCount: 1 });
  const coordId = projects[0].coordId;

  let lsOnline = true;
  let mockRunState = 'RUN_STATE_WAITING_FOR_USER';
  const sendCalls = [];
  const cancelCalls = [];
  let sendBehavior = 'resolve'; // 'resolve' | 'timeout_landed' | 'timeout_lost'

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      probeLsOnline: async () => lsOnline,
      probeCoordinatorLiveState: async (cid) => ({
        conversationId: cid,
        runState: mockRunState,
        isRunning: mockRunState === 'RUN_STATE_RUNNING',
      }),
      cancelCascadeInvocation: async (cid, opts) => {
        cancelCalls.push({ cid, opts });
        mockRunState = 'RUN_STATE_IDLE';
        return { ok: true };
      },
      sendUserCascadeMessage: async (cid, message, opts) => {
        sendCalls.push({ cid, message, opts });
        if (sendBehavior === 'timeout_landed') {
          const txLogDir = join(convDir, coordId, '.system_generated', 'logs');
          mkdirSync(txLogDir, { recursive: true });
          writeFileSync(
            join(txLogDir, 'transcript.jsonl'),
            JSON.stringify({
              step_index: 99,
              type: 'USER_INPUT',
              content: message,
              created_at: new Date().toISOString(),
            }) + '\n',
            { flag: 'a', encoding: 'utf8' },
          );
          const err = new Error('RPC timed out');
          err.isTimeout = true;
          err.code = 'ETIMEDOUT';
          throw err;
        }
        if (sendBehavior === 'timeout_lost') {
          const err = new Error('RPC timed out without landing');
          err.isTimeout = true;
          err.code = 'ETIMEDOUT';
          throw err;
        }
        return { ok: true };
      },
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({
    hostName: 'Test-Host',
    origin: addr.origin,
    apiRev: 41,
    role: 'control',
  });
  const authRes = gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: 'iPhone' });
  const authHeaders = { Authorization: `Bearer ${authRes.token}` };

  // 1. Rejects customAgentSpec and model switch fields (403)
  for (const badBody of [
    { coordinatorId: coordId, clientRequestId: 'r-1', message: 'hi', customAgentSpec: { role: 'x' } },
    { coordinatorId: coordId, clientRequestId: 'r-2', message: 'hi', model: 'MODEL_PLACEHOLDER_M26' },
    { coordinatorId: coordId, clientRequestId: 'r-3', message: 'hi', cascadeConfig: {} },
  ]) {
    const res = await callJson({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/coordinator/send',
      headers: authHeaders,
      body: badBody,
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'FORBIDDEN_COORDINATOR_OVERRIDE');
  }

  // 2. Requires valid clientRequestId
  const missingReqId = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: authHeaders,
    body: { coordinatorId: coordId, message: 'hi' },
  });
  assert.equal(missingReqId.status, 400);
  assert.equal(missingReqId.json.code, 'INVALID_CLIENT_REQUEST_ID');

  // 3. WAITING_FOR_USER -> 409 COORDINATOR_WAITING_FOR_USER + requiresDesktopApproval: true
  const waitingRes = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: authHeaders,
    body: { coordinatorId: coordId, clientRequestId: 'req-wait-1', message: 'Continue' },
  });
  assert.equal(waitingRes.status, 409);
  assert.equal(waitingRes.json.code, 'COORDINATOR_WAITING_FOR_USER');
  assert.equal(waitingRes.json.requiresDesktopApproval, true);
  assert.equal(sendCalls.length, 0);

  // 4. RUNNING -> 409 COORDINATOR_BUSY + recommendedAction: cancel_and_send
  mockRunState = 'RUN_STATE_RUNNING';
  const busyRes = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: authHeaders,
    body: { coordinatorId: coordId, clientRequestId: 'req-busy-1', message: 'New goal' },
  });
  assert.equal(busyRes.status, 409);
  assert.equal(busyRes.json.code, 'COORDINATOR_BUSY');
  assert.equal(busyRes.json.recommendedAction, 'cancel_and_send');
  assert.equal(sendCalls.length, 0);

  // 5. Same clientRequestId retried with forceMode='cancel_and_send' succeeds, cancels first, never passes customAgentSpec!
  const cancelAndSendRes = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: authHeaders,
    body: {
      coordinatorId: coordId,
      clientRequestId: 'req-busy-1',
      message: 'New goal',
      forceMode: 'cancel_and_send',
    },
  });
  assert.equal(cancelAndSendRes.status, 200);
  assert.equal(cancelAndSendRes.json.sent, true);
  assert.equal(cancelAndSendRes.json.deduplicated, false);
  assert.equal(cancelCalls.length, 1);
  assert.equal(sendCalls.length, 1);
  assert.equal('customAgentSpec' in (sendCalls[0].opts || {}), false);

  // 6. 60-second SQLite in_flight_locks idempotency replay
  const replayRes = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: authHeaders,
    body: {
      coordinatorId: coordId,
      clientRequestId: 'req-busy-1',
      message: 'New goal',
    },
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.json.deduplicated, true);
  assert.equal(replayRes.json.idempotentReplay, true);
  assert.equal(sendCalls.length, 1, 'Idempotent replay must NOT resend to LS');

  // 7. Timeout fallback checks transcript.jsonl: if landed -> 200 verifiedViaTranscript; if not landed -> 504
  mockRunState = 'RUN_STATE_IDLE';
  sendBehavior = 'timeout_landed';
  const landedOnTimeout = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: authHeaders,
    body: {
      coordinatorId: coordId,
      clientRequestId: 'req-timeout-landed',
      message: 'Landed despite RPC timeout',
    },
  });
  assert.equal(landedOnTimeout.status, 200);
  assert.equal(landedOnTimeout.json.verifiedViaTranscript, true);

  sendBehavior = 'timeout_lost';
  const lostOnTimeout = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: authHeaders,
    body: {
      coordinatorId: coordId,
      clientRequestId: 'req-timeout-lost',
      message: 'Never landed message',
    },
  });
  assert.equal(lostOnTimeout.status, 504);
  assert.equal(lostOnTimeout.json.verifiedDelivered, false);

  // 8. /coordinator/cancel offline 503 vs online 200
  lsOnline = false;
  const cancelOffline = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/cancel',
    headers: authHeaders,
    body: { coordinatorId: coordId },
  });
  assert.equal(cancelOffline.status, 503);
  assert.equal(cancelOffline.json.code, 'LS_OFFLINE');

  lsOnline = true;
  const cancelOnline = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/cancel',
    headers: authHeaders,
    body: { coordinatorId: coordId },
  });
  assert.equal(cancelOnline.status, 200);
  assert.equal(cancelOnline.json.canceled, true);
});

test('Red-team v1 hardening: P1-2 forceMode matrix, P2-3 idempotency sig conflict, P2-4 strict transcript baseline/eq, P2-5 readonly devices, P2-10 client-locked redeem', async (t) => {
  const { stateDir, convDir, projects } = setupV1Env(t, { projectCount: 1 });
  const coordId = projects[0].coordId;

  let lsOnline = true;
  let liveObj = { conversationId: coordId, runState: 'RUN_STATE_WAITING_FOR_USER', isRunning: false };
  let sendBehavior = 'resolve'; // 'resolve' | 'timeout_substring' | 'timeout_old_continue'
  let loadTranscriptCall = 0;
  let throwOnBaselineLoad = false;
  const sendCalls = [];
  const cancelCalls = [];

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      probeLsOnline: async () => lsOnline,
      probeCoordinatorLiveState: async () => liveObj,
      cancelCascadeInvocation: async (cid) => {
        cancelCalls.push(cid);
        liveObj = { conversationId: cid, runState: 'RUN_STATE_IDLE', isRunning: false };
        return { ok: true };
      },
      sendUserCascadeMessage: async (cid, msg) => {
        sendCalls.push({ cid, msg });
        if (sendBehavior === 'timeout_substring') {
          const txLogDir = join(convDir, coordId, '.system_generated', 'logs');
          mkdirSync(txLogDir, { recursive: true });
          writeFileSync(
            join(txLogDir, 'transcript.jsonl'),
            JSON.stringify({
              step_index: 50,
              type: 'USER_INPUT',
              content: `Do NOT ${msg} yet`,
              created_at: new Date().toISOString(),
            }) + '\n',
            { flag: 'a', encoding: 'utf8' },
          );
          const err = new Error('RPC timeout');
          err.isTimeout = true;
          throw err;
        }
        if (sendBehavior === 'timeout_old_continue') {
          const err = new Error('RPC timeout');
          err.isTimeout = true;
          throw err;
        }
        return { ok: true };
      },
      loadTranscriptSteps: (opts) => {
        loadTranscriptCall += 1;
        if (throwOnBaselineLoad && loadTranscriptCall === 1) {
          throw new Error('EACCES reading baseline transcript');
        }
        if (throwOnBaselineLoad && loadTranscriptCall > 1) {
          return {
            stamp: 'mock-after',
            truncatedByTail: false,
            steps: [
              {
                step_index: 5,
                type: 'USER_INPUT',
                content: 'Continue',
                created_at: new Date().toISOString(),
              },
            ],
          };
        }
        const txFile = join(convDir, opts.conversationId, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const txt = readFileSync(txFile, 'utf8');
          const steps = txt.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
          return { stamp: `s:${steps.length}`, truncatedByTail: false, steps };
        } catch {
          return { stamp: '', steps: [] };
        }
      },
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  // P2-10: X-APT-Remote-Client locks clientMode in /auth/redeem
  const pWebConflict = gateway.authStore.createPairingSession({ hostName: 'H', origin: addr.origin, apiRev: 41, role: 'control' });
  const webBearerConflict = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: { 'X-APT-Remote-Client': 'web' },
    body: { pairToken: pWebConflict.pairToken, clientMode: 'bearer', deviceName: 'EvilWeb' },
  });
  assert.equal(webBearerConflict.status, 400);
  assert.equal(webBearerConflict.json.token, undefined);

  const iosCookieConflict = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: { 'X-APT-Remote-Client': 'ios' },
    body: { pairToken: pWebConflict.pairToken, clientMode: 'cookie', deviceName: 'EviliOS' },
  });
  assert.equal(iosCookieConflict.status, 400);

  // Pair one control (Bearer) and one readonly (Bearer)
  const ctrlRedeem = gateway.authStore.redeemPairing({
    pairToken: pWebConflict.pairToken,
    deviceName: 'Control iPad',
    remoteIp: '100.64.0.10',
    userAgent: 'APT-Control/1.0',
  });
  const pRo = gateway.authStore.createPairingSession({ hostName: 'H', origin: addr.origin, apiRev: 41, role: 'readonly' });
  const roRedeem = gateway.authStore.redeemPairing({
    pairToken: pRo.pairToken,
    deviceName: 'Readonly Viewer',
    remoteIp: '100.64.0.20',
    userAgent: 'APT-Viewer/1.0',
  });
  const ctrlHdrs = { Authorization: `Bearer ${ctrlRedeem.token}` };
  const roHdrs = { Authorization: `Bearer ${roRedeem.token}` };

  // P2-5: Readonly GET /_r/api/v1/auth/devices returns ONLY self, hiding sibling IPs/UAs
  const roDevs = await callJson({ port: addr.port, path: '/_r/api/v1/auth/devices', headers: roHdrs });
  assert.equal(roDevs.status, 200);
  assert.equal(roDevs.json.devices.length, 1);
  assert.equal(roDevs.json.devices[0].id, roRedeem.device.id);
  const ctrlDevs = await callJson({ port: addr.port, path: '/_r/api/v1/auth/devices', headers: ctrlHdrs });
  assert.equal(ctrlDevs.json.devices.length, 2);

  // P1-2: WAITING_FOR_USER blocks send_anyway & cancel_and_send; RUNNING blocks send_anyway; UNKNOWN allows send_anyway
  for (const fm of ['none', 'send_anyway', 'cancel_and_send']) {
    const res = await callJson({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/coordinator/send',
      headers: ctrlHdrs,
      body: { coordinatorId: coordId, clientRequestId: `wait-${fm}`, message: 'Hi', forceMode: fm },
    });
    assert.equal(res.status, 409, `WAITING_FOR_USER must block forceMode=${fm}`);
    assert.equal(res.json.code, 'COORDINATOR_WAITING_FOR_USER');
    assert.equal(res.json.requiresDesktopApproval, true);
  }
  assert.equal(cancelCalls.length, 0);
  assert.equal(sendCalls.length, 0);

  liveObj = { conversationId: coordId, runState: 'RUN_STATE_RUNNING', isRunning: true };
  const runningSendAnyway = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHdrs,
    body: { coordinatorId: coordId, clientRequestId: 'run-anyway', message: 'Hi', forceMode: 'send_anyway' },
  });
  assert.equal(runningSendAnyway.status, 409, 'Known RUNNING state must reject send_anyway');
  assert.equal(runningSendAnyway.json.code, 'COORDINATOR_BUSY');
  assert.equal(sendCalls.length, 0);

  liveObj = null; // UNKNOWN live state
  const unknownSendAnyway = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHdrs,
    body: { coordinatorId: coordId, clientRequestId: 'unk-anyway', message: 'Proceed unknown', forceMode: 'send_anyway' },
  });
  assert.equal(unknownSendAnyway.status, 200);
  assert.equal(unknownSendAnyway.json.sent, true);

  // P2-3: Reusing same clientRequestId with different message during cooldown returns 409 IDEMPOTENCY_KEY_CONFLICT while preserving original cooldown
  const sigConflict = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHdrs,
    body: { coordinatorId: coordId, clientRequestId: 'unk-anyway', message: 'Mutated different message!' },
  });
  assert.equal(sigConflict.status, 409);
  assert.equal(sigConflict.json.code, 'IDEMPOTENCY_KEY_CONFLICT');

  const sigSameReplay = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHdrs,
    body: { coordinatorId: coordId, clientRequestId: 'unk-anyway', message: 'Proceed unknown' },
  });
  assert.equal(sigSameReplay.status, 200);
  assert.equal(sigSameReplay.json.idempotentReplay, true);

  // P2-4: Substring match rejected + baseline failure fails closed (504)
  liveObj = { conversationId: coordId, runState: 'RUN_STATE_IDLE', isRunning: false };
  sendBehavior = 'timeout_substring';
  const substrRes = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHdrs,
    body: { coordinatorId: coordId, clientRequestId: 'req-substr', message: 'Continue' },
  });
  assert.equal(substrRes.status, 504, 'Substring in transcript must NOT be accepted as full-message match');
  assert.equal(substrRes.json.verifiedDelivered, false);

  loadTranscriptCall = 0;
  throwOnBaselineLoad = true;
  sendBehavior = 'timeout_old_continue';
  const baseFailRes = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHdrs,
    body: { coordinatorId: coordId, clientRequestId: 'req-base-fail', message: 'Continue' },
  });
  assert.equal(baseFailRes.status, 504, 'Unavailable baseline must fail closed on timeout');
  assert.equal(baseFailRes.json.verifiedDelivered, false);

  // P2-3 active in-flight lock signature conflict vs duplicate in-flight check
  const inflightMsg = 'Original inflight message';
  const expectedSig = createHash('sha256').update(`${coordId}\0${inflightMsg}`, 'utf8').digest('hex').slice(0, 24);
  acquireScopedOperationLockInDb(openStoreDb(stateDir), {
    lockKind: 'remote_coord_send',
    lockKey: `${coordId}:inflight-1`,
    ownerPid: process.pid,
    claimToken: 'active-claim-1',
    meta: { sig: expectedSig },
    ttlMs: 30_000,
    pidGraceMs: 0,
  });

  const activeDupRes = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHdrs,
    body: { coordinatorId: coordId, clientRequestId: 'inflight-1', message: inflightMsg },
  });
  assert.equal(activeDupRes.status, 409);
  assert.equal(activeDupRes.json.code, 'DUPLICATE_IN_FLIGHT');

  const activeConflictRes = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHdrs,
    body: { coordinatorId: coordId, clientRequestId: 'inflight-1', message: 'Different inflight message' },
  });
  assert.equal(activeConflictRes.status, 409);
  assert.equal(activeConflictRes.json.code, 'IDEMPOTENCY_KEY_CONFLICT');
});

test('Real checkLsOnline() probes GetCascadeModelConfigData with CSRF headers (HTTP 200 online vs HTTP 501 / unreachable fallback)', async (t) => {
  const { stateDir, projects } = setupV1Env(t, { projectCount: 1 });
  const csrfToken = 'csrf-e2e-probe-token-9527';
  let mockStatusCode = 200;
  const mockRequests = [];

  const mockLs = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      mockRequests.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        raw,
      });
      res.setHeader('Content-Type', 'application/json');
      if (
        req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData' &&
        mockStatusCode === 200
      ) {
        res.statusCode = 200;
        res.end(JSON.stringify({ clientModelConfigs: [] }));
        return;
      }
      res.statusCode = mockStatusCode === 200 ? 501 : mockStatusCode;
      res.end(JSON.stringify({ code: 'unimplemented', message: 'method not implemented' }));
    });
  });

  await new Promise((resolvePromise) => {
    mockLs.listen(0, '127.0.0.1', () => {
      t.after(() => {
        try {
          mockLs.closeAllConnections?.();
          mockLs.close();
        } catch {
          // Ignore close error
        }
      });
      resolvePromise();
    });
  });
  const mockPort = mockLs.address().port;

  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${mockPort}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = csrfToken;
  resetLsEndpointCache();

  // Omit probeLsOnline and resolveLsEndpoint to exercise the real checkLsOnline() -> connectPost() path
  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({
    hostName: 'Test-Host',
    origin: addr.origin,
    apiRev: 44,
    role: 'control',
  });
  const authRes = gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: 'iPhone E2E' });
  const authHeaders = { Authorization: `Bearer ${authRes.token}` };

  // 1. Mock LS returns HTTP 200 -> /summary & /decisions report lsOnline: true and executable: true
  const summaryOnline = await callJson({ port: addr.port, path: '/_r/api/v1/summary', headers: authHeaders });
  assert.equal(summaryOnline.status, 200);
  assert.equal(summaryOnline.json.lsOnline, true);

  assert.equal(mockRequests.length, 1);
  assert.equal(mockRequests[0].method, 'POST');
  assert.equal(mockRequests[0].url, '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData');
  assert.equal(mockRequests[0].headers['connect-protocol-version'], '1');
  assert.equal(mockRequests[0].headers['x-antigravity-csrf-token'], csrfToken);
  assert.equal(mockRequests[0].headers['x-codeium-csrf-token'], csrfToken);

  const decOnline = await callJson({ port: addr.port, path: '/_r/api/v1/decisions', headers: authHeaders });
  assert.equal(decOnline.status, 200);
  assert.equal(decOnline.json.lsOnline, true);
  assert.equal(decOnline.json.decisions.length, 1);
  assert.equal(decOnline.json.decisions[0].canSendToCoordinator, true);
  const approveOnline = decOnline.json.decisions[0].options.find((o) => o.id === 'opt-approve');
  assert.ok(approveOnline);
  assert.equal(approveOnline.action, 'send_coordinator');
  assert.equal(approveOnline.requiresLsOnline, true);
  assert.equal(approveOnline.executable, true);

  // 2. Mock LS switches to HTTP 501 -> forced probe fails (503 LS_OFFLINE) & fallback degrades cleanly
  mockStatusCode = 501;
  const resolveOffline = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/decisions/resolve',
    headers: authHeaders,
    body: { decisionId: 'dec-100', optionId: 'opt-approve' },
  });
  assert.equal(resolveOffline.status, 503);
  assert.equal(resolveOffline.json.code, 'LS_OFFLINE');
  assert.ok(mockRequests.length >= 2);
  assert.equal(
    mockRequests[mockRequests.length - 1].url,
    '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData',
  );
  assert.equal(mockRequests[mockRequests.length - 1].headers['x-antigravity-csrf-token'], csrfToken);

  const summaryOffline = await callJson({ port: addr.port, path: '/_r/api/v1/summary', headers: authHeaders });
  assert.equal(summaryOffline.status, 200);
  assert.equal(summaryOffline.json.lsOnline, false);

  const decOffline = await callJson({ port: addr.port, path: '/_r/api/v1/decisions', headers: authHeaders });
  assert.equal(decOffline.status, 200);
  assert.equal(decOffline.json.lsOnline, false);
  assert.equal(decOffline.json.decisions[0].canSendToCoordinator, false);
  const approveOffline = decOffline.json.decisions[0].options.find((o) => o.id === 'opt-approve');
  const dismissOffline = decOffline.json.decisions[0].options.find((o) => o.id === 'opt-dismiss');
  assert.equal(approveOffline.executable, false);
  assert.equal(dismissOffline.requiresLsOnline, false);
  assert.equal(dismissOffline.executable, true);

  await gateway.stop();

  // 3. Cold-start gateway with HTTP 501 (without prior forced probe) -> lsOnline: false & executable: false
  const gateway501 = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
  });
  const addr501 = await gateway501.start();
  t.after(() => gateway501.stop());

  const summaryCold501 = await callJson({ port: addr501.port, path: '/_r/api/v1/summary', headers: authHeaders });
  assert.equal(summaryCold501.status, 200);
  assert.equal(summaryCold501.json.lsOnline, false);

  const decCold501 = await callJson({ port: addr501.port, path: '/_r/api/v1/decisions', headers: authHeaders });
  assert.equal(decCold501.status, 200);
  assert.equal(decCold501.json.lsOnline, false);
  assert.equal(decCold501.json.decisions[0].options.find((o) => o.id === 'opt-approve').executable, false);

  await gateway501.stop();

  // 4. Unreachable port fallback (closed Mock LS port) -> lsOnline: false & 503 LS_OFFLINE
  await new Promise((resolveClose) => {
    mockLs.closeAllConnections?.();
    mockLs.close(() => resolveClose());
  });
  const gatewayClosed = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
  });
  const addrClosed = await gatewayClosed.start();
  t.after(() => gatewayClosed.stop());

  const summaryUnreachable = await callJson({
    port: addrClosed.port,
    path: '/_r/api/v1/summary',
    headers: authHeaders,
  });
  assert.equal(summaryUnreachable.status, 200);
  assert.equal(summaryUnreachable.json.lsOnline, false);

  const dispatchAgyUnreachable = await callJson({
    port: addrClosed.port,
    method: 'POST',
    path: '/_r/api/v1/dispatch',
    headers: authHeaders,
    body: {
      coordinatorId: projects[0].coordId,
      title: 'Unreachable LS Dispatch',
      taskPrompt: 'Should fail closed with 503',
      engine: 'antigravity',
    },
  });
  assert.equal(dispatchAgyUnreachable.status, 503);
  assert.equal(dispatchAgyUnreachable.json.code, 'LS_OFFLINE');
});

test('cancel_and_send invalidates probe cache on RUN_STATE_IDLE without 409 CANCEL_CONFIRMATION_FAILED, preserves WAITING_FOR_USER & RUNNING guards, coalesces concurrent checkLsOnline RPCs, and omits items on compact/ios', async (t) => {
  const { stateDir, convDir, projects, db } = setupV1Env(t, { projectCount: 1 });
  const coordId = projects[0].coordId;
  const thrConvId = 'conv-v1-1';
  const nowIso = new Date().toISOString();

  // Populate multi-message transcripts for coordinator and thread
  const buildTranscriptLines = (count) => {
    const entries = [];
    for (let i = 0; i < count; i++) {
      entries.push({
        step_index: i * 2,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>Prompt #${i + 1}: verify payload deduplication & gzip ratio</USER_REQUEST>`,
        created_at: new Date(Date.now() - (count - i) * 5000).toISOString(),
      });
      entries.push({
        step_index: i * 2 + 1,
        type: 'PLANNER_RESPONSE',
        content: `Response #${i + 1}: structured output summary ${'abcdefghij'.repeat(6)}`,
        created_at: new Date(Date.now() - (count - i) * 5000 + 1000).toISOString(),
      });
    }
    return `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
  };

  for (const cid of [coordId, thrConvId]) {
    const txDir = join(convDir, cid, '.system_generated', 'logs');
    mkdirSync(txDir, { recursive: true });
    writeFileSync(join(txDir, 'transcript.jsonl'), buildTranscriptLines(8), 'utf8');
  }
  upsertThreadInDb(db, {
    threadId: 'thr-v1-agy',
    localId: 'thr-002',
    projectSeq: 2,
    workspaceKey: projects[0].scopeKey,
    projectId: 'proj-v1-1',
    coordinatorId: coordId,
    conversationId: thrConvId,
    title: 'AGY Worker',
    engine: 'antigravity',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  let lsProbeCount = 0;
  let lsServerRunState = 'RUN_STATE_IDLE';
  let cancelCalled = 0;
  let sentCount = 0;
  let sendFailMode = false;

  // Real HTTP mock LS for GetCascadeModelConfigData so real checkLsOnline() runs single-flight + 3s TTL
  const lsServer = http.createServer((req, res) => {
    req.resume();
    if (String(req.url || '').includes('GetCascadeModelConfigData')) {
      lsProbeCount++;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ clientModelConfigs: [] }));
      }, 40);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolveListen) => lsServer.listen(0, '127.0.0.1', resolveListen));
  t.after(() => {
    try {
      lsServer.closeAllConnections?.();
      lsServer.close();
    } catch {
      // ignore
    }
  });
  const lsAddr = `127.0.0.1:${lsServer.address().port}`;
  process.env.ANTIGRAVITY_LS_ADDRESS = lsAddr;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-token';
  resetLsEndpointCache();

  let probeCallCount = 0;
  let invalidatedCount = 0;
  let watermarkRecordCount = 0;
  let allowTransitionToIdleOnCancel = true;
  let stalePostCancelIsRunning = false;
  let cachedLive = { conversationId: coordId, runState: 'RUN_STATE_RUNNING', isRunning: true, hasBlockingBgTask: true };

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      resolveLsEndpoint: () => ({ address: lsAddr, csrfToken: 'test-csrf-token' }),
      getCachedCoordinatorLiveState: () => cachedLive,
      probeCoordinatorLiveState: async (_cid, opts = {}) => {
        probeCallCount++;
        if (opts.forceRefresh) {
          // Real store watermark effect: when bgTasksKilledAt is provided after cancel,
          // historical residual bg tasks are filtered out so RUN_STATE_IDLE returns isRunning=false;
          // when omitted (if caller failed to pass watermark), stale residual would still keep isRunning=true.
          const bgClearedByWatermark = Boolean(opts.bgTasksKilledAt) || !stalePostCancelIsRunning;
          cachedLive = {
            conversationId: coordId,
            runState: lsServerRunState,
            isRunning:
              lsServerRunState === 'RUN_STATE_RUNNING' ||
              (lsServerRunState === 'RUN_STATE_IDLE' && !bgClearedByWatermark),
          };
        }
        return cachedLive;
      },
      invalidateCoordinatorLiveCache: () => {
        invalidatedCount++;
        cachedLive = null;
        return true;
      },
      recordCoordinatorCancelWatermark: () => {
        watermarkRecordCount++;
      },
      cancelCascadeInvocation: async () => {
        cancelCalled++;
        if (allowTransitionToIdleOnCancel && lsServerRunState === 'RUN_STATE_RUNNING') {
          lsServerRunState = 'RUN_STATE_IDLE';
        }
      },
      sendUserCascadeMessage: async () => {
        if (sendFailMode) throw new Error('send boom');
        sentCount++;
        return { ok: true };
      },
      resolveTranscriptPathForWait: () => null,
      waitForTranscriptBaseline: async () => ({ matched: false }),
      checkTranscriptStepRecorded: () => true,
      upsertPendingCoordinatorMessage: () => ({ id: 'pend-v1-1' }),
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({
    hostName: 'Test-Host',
    origin: addr.origin,
    apiRev: 44,
    role: 'control',
  });
  const authRes = gateway.authStore.redeemPairing({
    pairToken: pair.pairToken,
    deviceName: 'iPhone SingleFlight',
  });
  const token = authRes.token;
  const iosHeaders = { Authorization: `Bearer ${token}`, 'X-APT-Remote-Client': 'ios' };
  const webHeaders = { Authorization: `Bearer ${token}` };

  // 1. Concurrent checkLsOnline() coalesces 5 simultaneous read requests into 1 RPC
  lsProbeCount = 0;
  const concurrent = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      callJson({
        port: addr.port,
        path: idx % 2 === 0 ? '/_r/api/v1/summary' : '/_r/api/v1/projects',
        headers: iosHeaders,
      }),
    ),
  );
  for (const res of concurrent) {
    assert.equal(res.status, 200);
    assert.equal(res.json.lsOnline, true);
  }
  assert.equal(lsProbeCount, 1, '5 concurrent checkLsOnline() calls must coalesce into 1 LS RPC');

  // Within 3000ms cache TTL, another /summary reuses cached online=true (0 extra RPCs)
  const warmSummary = await callJson({ port: addr.port, path: '/_r/api/v1/summary', headers: iosHeaders });
  assert.equal(warmSummary.status, 200);
  assert.equal(lsProbeCount, 1, 'Subsequent /summary within 3000ms TTL must reuse cache');

  // 2. Payload dedup: X-APT-Remote-Client: ios & ?compact=1 return messages ONLY (no items); legacy returns both
  const legacyCoordMsg = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=50`,
    headers: webHeaders,
  });
  assert.equal(legacyCoordMsg.status, 200);
  assert.ok(Array.isArray(legacyCoordMsg.json.items));
  assert.ok(Array.isArray(legacyCoordMsg.json.messages));
  assert.equal(legacyCoordMsg.json.items.length, 16);

  const iosCoordMsg = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=50`,
    headers: iosHeaders,
  });
  assert.equal(iosCoordMsg.status, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(iosCoordMsg.json, 'items'), false);
  assert.equal(iosCoordMsg.json.messages.length, 16);

  const compactQueryCoordMsg = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=50&compact=1`,
    headers: webHeaders,
  });
  assert.equal(compactQueryCoordMsg.status, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(compactQueryCoordMsg.json, 'items'), false);
  assert.equal(compactQueryCoordMsg.json.messages.length, 16);

  const iosThrMsg = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?threadId=thr-v1-agy&coordinatorId=${coordId}&limit=50`,
    headers: iosHeaders,
  });
  assert.equal(iosThrMsg.status, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(iosThrMsg.json, 'items'), false);
  assert.equal(iosThrMsg.json.messages.length, 16);

  // 3. cancel_and_send invalidates stale cache and does NOT fail 409 CANCEL_CONFIRMATION_FAILED when LS runState transitions to RUN_STATE_IDLE
  // Even if post-cancel live snapshot still reports stale isRunning=true on RUN_STATE_IDLE, api-v1 lets it proceed after cancel + watermark!
  lsServerRunState = 'RUN_STATE_RUNNING';
  allowTransitionToIdleOnCancel = true;
  stalePostCancelIsRunning = true;
  cachedLive = { conversationId: coordId, runState: 'RUN_STATE_RUNNING', isRunning: true, hasBlockingBgTask: true };
  const cancelAndSendOk = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: iosHeaders,
    body: {
      coordinatorId: coordId,
      message: 'Recover and continue',
      forceMode: 'cancel_and_send',
      clientRequestId: 'req-cancel-idle-ok-1',
      timeoutMs: 2500,
    },
  });
  stalePostCancelIsRunning = false;
  assert.equal(cancelAndSendOk.status, 200, `Expected 200 on RUN_STATE_IDLE after cancel, got: ${JSON.stringify(cancelAndSendOk.json)}`);
  assert.ok(invalidatedCount >= 1);
  assert.ok(watermarkRecordCount >= 1);
  assert.equal(cancelCalled, 1);
  assert.equal(sentCount, 1);

  // Explicit POST /_r/api/v1/coordinator/cancel invalidates cache & records watermark
  const beforeInv = invalidatedCount;
  const beforeWm = watermarkRecordCount;
  const cancelEndpoint = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/cancel',
    headers: iosHeaders,
    body: { coordinatorId: coordId },
  });
  assert.equal(cancelEndpoint.status, 200);
  assert.ok(invalidatedCount > beforeInv);
  assert.ok(watermarkRecordCount > beforeWm);

  // Safety guard preserved: RUN_STATE_WAITING_FOR_USER refuses cancel_and_send (409 COORDINATOR_WAITING_FOR_USER)
  lsServerRunState = 'RUN_STATE_WAITING_FOR_USER';
  cachedLive = { conversationId: coordId, runState: 'RUN_STATE_WAITING_FOR_USER', isRunning: false };
  const waitingBlocked = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: iosHeaders,
    body: {
      coordinatorId: coordId,
      message: 'Must not bypass waiting',
      forceMode: 'cancel_and_send',
      clientRequestId: 'req-waiting-block-2',
    },
  });
  assert.equal(waitingBlocked.status, 409);
  assert.equal(waitingBlocked.json.code, 'COORDINATOR_WAITING_FOR_USER');

  // Safety guard preserved: genuine RUN_STATE_RUNNING refusing to stop after cancel -> 409 CANCEL_CONFIRMATION_FAILED
  lsServerRunState = 'RUN_STATE_RUNNING';
  allowTransitionToIdleOnCancel = false;
  cachedLive = { conversationId: coordId, runState: 'RUN_STATE_RUNNING', isRunning: true };
  const runningBlocked = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: iosHeaders,
    body: {
      coordinatorId: coordId,
      message: 'LS stuck running',
      forceMode: 'cancel_and_send',
      clientRequestId: 'req-running-block-3',
    },
  });
  assert.equal(runningBlocked.status, 409);
  assert.equal(runningBlocked.json.code, 'CANCEL_CONFIRMATION_FAILED');
});

test('thr-1038 P2-8/P2-9: checkLsOnline coalesces rejected/failing probes cleanly and monotonic seq prevents stale non-force overwrite of newer force probe', async (t) => {
  const { stateDir, projects } = setupV1Env(t, { projectCount: 1 });
  const coordId = projects[0].coordId;

  let mode = 'reject_slow'; // 'reject_slow' | 'race_stale_false_vs_force_true' | 'online'
  let probeSeq = 0;
  let releaseSlowReject;
  let releaseSlowStaleFalse;

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      lsProbeOverrideTtlMs: 3000,
      probeLsOnline: async ({ force }) => {
        probeSeq++;
        if (mode === 'reject_slow') {
          await new Promise((r) => {
            releaseSlowReject = r;
          });
          throw new Error('Injected LS socket hangup');
        }
        if (mode === 'race_stale_false_vs_force_true') {
          if (!force) {
            await new Promise((r) => {
              releaseSlowStaleFalse = r;
            });
            return false;
          }
          return true;
        }
        return true;
      },
      probeCoordinatorLiveState: async (cid) => ({
        conversationId: cid,
        runState: 'RUN_STATE_IDLE',
        isRunning: false,
      }),
      sendUserCascadeMessage: async () => ({ ok: true }),
      resolveTranscriptPathForWait: () => null,
      waitForTranscriptBaseline: async () => ({ matched: false }),
      checkTranscriptStepRecorded: () => true,
      upsertPendingCoordinatorMessage: () => ({ id: 'pend-seq-1' }),
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({
    hostName: 'Race-Host',
    origin: addr.origin,
    apiRev: 44,
    role: 'control',
  });
  const token = gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: 'Race Client' }).token;
  const headers = { Authorization: `Bearer ${token}`, 'X-APT-Remote-Client': 'ios' };

  // 1. 4 concurrent read probes when underlying probe rejects -> coalesces to 1 call, all 4 get lsOnline=false, inFlight clears
  probeSeq = 0;
  mode = 'reject_slow';
  const failBatch = Promise.all(
    Array.from({ length: 4 }, () => callJson({ port: addr.port, path: '/_r/api/v1/projects', headers })),
  );
  await new Promise((r) => setTimeout(r, 30));
  releaseSlowReject();
  const failRes = await failBatch;
  for (const r of failRes) {
    assert.equal(r.status, 200);
    assert.equal(r.json.lsOnline, false);
  }
  assert.equal(probeSeq, 1, '4 concurrent rejected probes must coalesce into 1 call');

  // 2. Race: slow non-force probe starts (returns false late) while force=true write probe runs and resolves true first;
  // Wait for slow false probe to settle, then read /summary within 3s TTL -> MUST NOT see stale false!
  // Force expiration of prev failure cache by starting fresh gateway or direct dispatch trigger:
  // Wait: lsProbeOverrideTtlMs cached `false` for 3000ms from test 1, wait - force:true bypasses cache and resets lsProbeCache to true!
  mode = 'race_stale_false_vs_force_true';
  // First trigger a force:true via coordinator/send (which uses checkLsOnline({ force: true })) after resetting TTL?
  // Better yet: test in fresh sub-phase with clean cache: create second gateway without prior reject cache
  await gateway.stop();

  let seq2 = 0;
  let releaseNonForceFalse;
  let nonForceStarted;
  const nonForceStartedPromise = new Promise((r) => {
    nonForceStarted = r;
  });
  const gw2 = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      lsProbeOverrideTtlMs: 3000,
      probeLsOnline: async ({ force }) => {
        seq2++;
        if (!force) {
          nonForceStarted();
          await new Promise((r) => {
            releaseNonForceFalse = r;
          });
          return false;
        }
        return true;
      },
      probeCoordinatorLiveState: async (cid) => ({
        conversationId: cid,
        runState: 'RUN_STATE_IDLE',
        isRunning: false,
      }),
      sendUserCascadeMessage: async () => ({ ok: true }),
      resolveTranscriptPathForWait: () => null,
      waitForTranscriptBaseline: async () => ({ matched: false }),
      checkTranscriptStepRecorded: () => true,
      upsertPendingCoordinatorMessage: () => ({ id: 'pend-seq-2' }),
    },
  });
  const addr2 = await gw2.start();
  t.after(() => gw2.stop());
  const pair2 = gw2.authStore.createPairingSession({ hostName: 'SeqHost', origin: addr2.origin, apiRev: 44, role: 'control' });
  const hdr2 = { Authorization: `Bearer ${gw2.authStore.redeemPairing({ pairToken: pair2.pairToken, deviceName: 'SeqDev' }).token}`, 'X-APT-Remote-Client': 'ios' };

  const slowRead = callJson({ port: addr2.port, path: '/_r/api/v1/summary', headers: hdr2 });
  await nonForceStartedPromise;

  // Newer force:true probe runs and finishes FIRST with online=true (higher seq!)
  const fastForceWrite = await callJson({
    port: addr2.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: hdr2,
    body: { coordinatorId: coordId, message: 'Write guard ok', clientRequestId: 'req-seq-force-1' },
  });
  assert.equal(fastForceWrite.status, 200);

  // Now older slowRead settles with false (lower seq) -> lsProbeCache MUST preserve online=true from force probe!
  releaseNonForceFalse();
  await slowRead;

  const cachedReadAfterRace = await callJson({ port: addr2.port, path: '/_r/api/v1/summary', headers: hdr2 });
  assert.equal(cachedReadAfterRace.status, 200);
  assert.equal(cachedReadAfterRace.json.lsOnline, true, 'Older non-force probe must NEVER overwrite newer force probe result in lsProbeCache');
  assert.equal(seq2, 2);
});

test('tsk-091 Stream A: coordinator pendingUserMessages optimistic merge + disk dedup + sinceStamp >99.5% bandwidth shortcut across coordinator and worker threads', async (t) => {
  const { stateDir, convDir, projects, db } = setupV1Env(t, { projectCount: 1 });
  const repoDir = projects[0].repoDir;
  const scopeKey = projects[0].scopeKey;
  const coordId = projects[0].coordId;
  const agyThreadId = 'thr-v1-agy-stamp';
  const agyConvId = 'conv-v1-agy-stamp';
  const codexThreadId = 'thr-v1-codex-stamp';
  const nowIso = new Date().toISOString();

  // Workspace file and PNG fixture for attachment optimistic merge + flush dedup test
  writeFileSync(join(repoDir, 'notes.md'), '# Notes\nPending check.\n', 'utf8');
  const pngBuf = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
    0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
    0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82,
  ]);
  const pngDataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;

  // Populate a large coordinator transcript (~200 KB compact payload, matching real mlb baseline) so bandwidth savings > 99.5%
  const coordTxDir = join(convDir, coordId, '.system_generated', 'logs');
  mkdirSync(coordTxDir, { recursive: true });
  const coordEntries = [];
  for (let i = 0; i < 40; i++) {
    coordEntries.push({
      step_index: i * 2,
      type: 'USER_INPUT',
      content: `<USER_REQUEST>Turn ${i + 1}: analyze module ${i + 1}</USER_REQUEST>`,
      created_at: new Date(Date.now() - (40 - i) * 10_000).toISOString(),
    });
    coordEntries.push({
      step_index: i * 2 + 1,
      type: 'PLANNER_RESPONSE',
      content: `Detailed analysis output #${i + 1}: ` + 'x'.repeat(5000),
      created_at: new Date(Date.now() - (40 - i) * 10_000 + 1000).toISOString(),
    });
  }
  const coordTxFile = join(coordTxDir, 'transcript.jsonl');
  const coordFullFile = join(coordTxDir, 'transcript_full.jsonl');
  writeFileSync(coordTxFile, `${coordEntries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

  // Setup real AGY and Codex worker threads in Step 6 below so Steps 1-5 measure baseline sideThreads overhead accurately
  let lsOnline = true;
  let codexMockAlive = false;
  let mockLiveState = {
    conversationId: coordId,
    runState: 'RUN_STATE_IDLE',
    isRunning: false,
    activeToolLabel: '',
    currentStepTitle: '',
  };
  let parseTranscriptCalls = 0;

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      probeLsOnline: async () => lsOnline,
      isCodexThreadProcessRunning: () => codexMockAlive,
      probeCoordinatorLiveState: async (cid) =>
        cid === coordId
          ? { ...mockLiveState }
          : { conversationId: cid, runState: 'RUN_STATE_IDLE', isRunning: false },
      getCachedCoordinatorLiveState: (cid) =>
        cid === coordId
          ? { ...mockLiveState }
          : { conversationId: cid, runState: 'RUN_STATE_IDLE', isRunning: false },
      parseThreadTranscript: (cid, pending, opts) => {
        parseTranscriptCalls += 1;
        return parseThreadTranscript(cid, pending, opts);
      },
      sendUserCascadeMessage: async () => ({ ok: true }),
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({
    hostName: 'Stamp-Host',
    origin: addr.origin,
    apiRev: 44,
    role: 'control',
  });
  const token = gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: 'iOS Stamp' }).token;
  const iosHeaders = { Authorization: `Bearer ${token}`, 'X-APT-Remote-Client': 'ios' };
  const webHeaders = { Authorization: `Bearer ${token}` };

  // 1. Initial GET /coordinator/messages returns full compact payload with stamp & unchanged=false
  const fullCoordRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1`,
    headers: iosHeaders,
  });
  assert.equal(fullCoordRes.status, 200);
  assert.equal(fullCoordRes.json.unchanged, false);
  assert.match(fullCoordRes.json.stamp, /^m1_[a-f0-9]{24}$/);
  assert.equal(fullCoordRes.json.messages.length, 80);
  assert.equal('items' in fullCoordRes.json, false);
  assert.ok(fullCoordRes.rawBytes > 190_000, `Expected >190KB full payload, got ${fullCoordRes.rawBytes}`);
  assert.equal(parseTranscriptCalls, 1);
  const stamp1 = fullCoordRes.json.stamp;

  // 2. Poll with sinceStamp=stamp1 when file & pending unchanged -> <1KB, >99.5% savings, skips transcript parsing
  const hitCoordRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stamp1}`,
    headers: iosHeaders,
  });
  assert.equal(hitCoordRes.status, 200);
  assert.equal(hitCoordRes.json.ok, true);
  assert.equal(hitCoordRes.json.unchanged, true);
  assert.equal(hitCoordRes.json.stamp, stamp1);
  assert.equal('messages' in hitCoordRes.json, false);
  assert.equal('items' in hitCoordRes.json, false);
  assert.ok(hitCoordRes.rawBytes < 1024, `Expected unchanged payload < 1KB, got ${hitCoordRes.rawBytes}`);
  const savingsRatio = 1 - hitCoordRes.rawBytes / fullCoordRes.rawBytes;
  assert.ok(savingsRatio > 0.995, `Expected >99.5% byte savings, got ${(savingsRatio * 100).toFixed(2)}%`);
  assert.equal(parseTranscriptCalls, 1, 'sinceStamp hit must skip parseThreadTranscript completely');

  // Even when liveState & lsOnline change WITHOUT transcript or sideThreads changing, sinceStamp still hits (<512B, omits sideThreads) and returns live updates!
  lsOnline = false;
  mockLiveState = {
    conversationId: coordId,
    runState: 'RUN_STATE_RUNNING',
    isRunning: true,
    activeToolLabel: 'Searching codebase',
    currentStepTitle: 'Verify stamp decoupling',
  };
  const liveOnlyHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stamp1}`,
    headers: iosHeaders,
  });
  assert.equal(liveOnlyHit.status, 200);
  assert.equal(liveOnlyHit.json.unchanged, true);
  assert.equal(liveOnlyHit.json.lsOnline, false);
  assert.equal(liveOnlyHit.json.liveState.isRunning, true);
  assert.equal(liveOnlyHit.json.liveState.activeToolLabel, 'Searching codebase');
  assert.equal(liveOnlyHit.json.liveState.currentStepTitle, 'Verify stamp decoupling');
  assert.equal('sideThreads' in liveOnlyHit.json, false);
  assert.ok(liveOnlyHit.rawBytes < 512, `Expected liveOnlyHit < 512B, got ${liveOnlyHit.rawBytes}`);
  assert.equal(parseTranscriptCalls, 1);

  // Changing sideThreads WITHOUT changing transcript invalidates stamp1 -> delivers updated slim sideThreads, then subsequent hit omits sideThreads!
  upsertThreadInDb(db, {
    threadId: 'thr-v1-1',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: scopeKey,
    projectId: 'proj-v1-1',
    coordinatorId: coordId,
    conversationId: 'conv-v1-1',
    title: 'Worker 1',
    engine: 'codex',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: nowIso,
    updatedAt: new Date(Date.now() + 1000).toISOString(),
  });
  upsertThreadInDb(db, {
    threadId: 'thr-v1-2',
    localId: 'thr-002',
    projectSeq: 2,
    workspaceKey: scopeKey,
    projectId: 'proj-v1-1',
    coordinatorId: coordId,
    conversationId: 'conv-v1-2',
    title: 'Worker 2',
    engine: 'antigravity',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    createdAt: nowIso,
    updatedAt: new Date(Date.now() + 2000).toISOString(),
  });
  upsertThreadInDb(db, {
    threadId: 'thr-v1-3',
    localId: 'thr-003',
    projectSeq: 3,
    workspaceKey: scopeKey,
    projectId: 'proj-v1-1',
    coordinatorId: coordId,
    conversationId: 'conv-v1-3',
    title: 'Worker 3',
    engine: 'claude',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: nowIso,
    updatedAt: new Date(Date.now() + 3000).toISOString(),
  });
  const sideThreadsMiss = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stamp1}`,
    headers: iosHeaders,
  });
  assert.equal(sideThreadsMiss.status, 200);
  assert.equal(sideThreadsMiss.json.unchanged, false);
  assert.notEqual(sideThreadsMiss.json.stamp, stamp1);
  assert.equal(sideThreadsMiss.json.sideThreads.length, 3);
  for (const stItem of sideThreadsMiss.json.sideThreads) {
    assert.equal('runState' in stItem, false);
    assert.equal('bucket' in stItem, false);
    assert.equal('updatedAt' in stItem, false);
  }
  assert.equal(
    sideThreadsMiss.json.sideThreads.find((s) => s.threadId === 'thr-v1-1')?.status,
    'idle',
  );
  assert.equal(parseTranscriptCalls, 2);

  const stampAfterThreads = sideThreadsMiss.json.stamp;
  const sideThreadsHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stampAfterThreads}`,
    headers: iosHeaders,
  });
  assert.equal(sideThreadsHit.status, 200);
  assert.equal(sideThreadsHit.json.unchanged, true);
  assert.equal('sideThreads' in sideThreadsHit.json, false);
  assert.ok(sideThreadsHit.rawBytes < 450, `Expected unchanged payload < 450B with 3 sideThreads, got ${sideThreadsHit.rawBytes}`);
  assert.ok(1 - sideThreadsHit.rawBytes / fullCoordRes.rawBytes > 0.997);
  assert.equal(parseTranscriptCalls, 2);

  // 3. POST /coordinator/send before LS flushes to transcript.jsonl -> immediately visible as pending + stamp changes
  lsOnline = true;
  mockLiveState = {
    conversationId: coordId,
    runState: 'RUN_STATE_IDLE',
    isRunning: false,
    activeToolLabel: '',
    currentStepTitle: '',
  };
  const sendRes = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: iosHeaders,
    body: {
      coordinatorId: coordId,
      clientRequestId: 'req-optimistic-1',
      message: 'Please inspect notes and screenshot',
      attachments: [
        { kind: 'workspace_file', path: 'notes.md' },
        { kind: 'image', name: 'snap.png', mimeType: 'image/png', dataUrl: pngDataUrl },
      ],
    },
  });
  assert.equal(sendRes.status, 200);
  assert.equal(sendRes.json.sent, true);

  const afterSendCoordRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stampAfterThreads}`,
    headers: iosHeaders,
  });
  assert.equal(afterSendCoordRes.status, 200);
  assert.equal(afterSendCoordRes.json.unchanged, false, 'New pending message must invalidate old sinceStamp');
  assert.notEqual(afterSendCoordRes.json.stamp, stampAfterThreads);
  assert.equal(parseTranscriptCalls, 3);
  const pendingLast = afterSendCoordRes.json.messages.at(-1);
  assert.equal(pendingLast.kind, 'user');
  assert.equal(pendingLast.pending, true);
  assert.equal(pendingLast.text, 'Please inspect notes and screenshot');
  assert.equal(pendingLast.attachments.length, 2);
  assert.equal(pendingLast.attachments[0].kind, 'workspace_file');
  assert.equal(pendingLast.attachments[0].path, 'notes.md');
  assert.equal(pendingLast.attachments[1].kind, 'image');
  assert.equal('dataBase64' in pendingLast.attachments[1], false);
  const stamp2 = afterSendCoordRes.json.stamp;

  // Coordinator branch of /thread/messages also sees the pending message
  const coordViaThreadEndpoint = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${encodeURIComponent(coordId)}&limit=80&compact=1`,
    headers: iosHeaders,
  });
  assert.equal(coordViaThreadEndpoint.status, 200);
  assert.equal(coordViaThreadEndpoint.json.messages.at(-1).pending, true);
  assert.equal(coordViaThreadEndpoint.json.messages.at(-1).text, 'Please inspect notes and screenshot');
  const coordThreadStamp = coordViaThreadEndpoint.json.stamp;

  const coordViaThreadHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${encodeURIComponent(coordId)}&limit=80&compact=1&sinceStamp=${coordThreadStamp}`,
    headers: iosHeaders,
  });
  assert.equal(coordViaThreadHit.status, 200);
  assert.equal(coordViaThreadHit.json.unchanged, true);
  assert.ok(coordViaThreadHit.rawBytes < 1024);

  // Repeat poll with stamp2 while still unflushed -> unchanged: true
  const whilePendingHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stamp2}`,
    headers: iosHeaders,
  });
  assert.equal(whilePendingHit.status, 200);
  assert.equal(whilePendingHit.json.unchanged, true);
  assert.equal(whilePendingHit.json.stamp, stamp2);

  // 4. Simulate LS flushing the message to transcript.jsonl -> zero duplicate bubble & pending pruned cleanly
  const uploadDir = join(convDir, coordId, '.user_uploaded');
  mkdirSync(uploadDir, { recursive: true });
  const uploadedPngPath = join(uploadDir, 'snap_flushed.png');
  writeFileSync(uploadedPngPath, pngBuf);
  const flushedStep = {
    step_index: 80,
    type: 'USER_INPUT',
    content: '<USER_REQUEST>Please inspect notes and screenshot\n\n[Attached Workspace File: notes.md] (Please read this file inside the current workspace/worktree.)</USER_REQUEST>',
    media: [{ mimeType: 'image/png', uri: `file:///${uploadedPngPath.replace(/\\/g, '/')}`, description: 'snap.png' }],
    created_at: new Date().toISOString(),
  };
  writeFileSync(coordTxFile, `${JSON.stringify(flushedStep)}\n`, { flag: 'a', encoding: 'utf8' });

  const afterFlushRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stamp2}`,
    headers: iosHeaders,
  });
  assert.equal(afterFlushRes.status, 200);
  assert.equal(afterFlushRes.json.unchanged, false);
  assert.notEqual(afterFlushRes.json.stamp, stamp2);
  const matchingUserMsgs = afterFlushRes.json.messages.filter(
    (m) => m.kind === 'user' && m.text === 'Please inspect notes and screenshot',
  );
  assert.equal(matchingUserMsgs.length, 1, 'Flushed message must deduplicate to strictly 1 user bubble');
  assert.equal(Boolean(matchingUserMsgs[0].pending), false);
  const stamp3 = afterFlushRes.json.stamp;

  // Immediate poll with stamp3 must hit unchanged=true (proving pruned pending matches next pre-parse stamp)
  const postFlushHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stamp3}`,
    headers: iosHeaders,
  });
  assert.equal(postFlushHit.status, 200);
  assert.equal(postFlushHit.json.unchanged, true);
  assert.equal(postFlushHit.json.stamp, stamp3);

  // 5. limit / beforeIndex / compact / transcript_full.jsonl invalidation
  const limitChanged = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=10&compact=1&sinceStamp=${stamp3}`,
    headers: iosHeaders,
  });
  assert.equal(limitChanged.json.unchanged, false);
  assert.equal(limitChanged.json.messages.length, 10);
  assert.notEqual(limitChanged.json.stamp, stamp3);

  const nonCompactChanged = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=0&sinceStamp=${stamp3}`,
    headers: webHeaders,
  });
  assert.equal(nonCompactChanged.json.unchanged, false);
  assert.ok(Array.isArray(nonCompactChanged.json.items));

  const beforeIdx50 = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=20&compact=1&beforeIndex=50&sinceStamp=${stamp3}`,
    headers: iosHeaders,
  });
  assert.equal(beforeIdx50.json.unchanged, false);
  assert.notEqual(beforeIdx50.json.stamp, stamp3);
  assert.equal(beforeIdx50.json.messages.length, 20);
  assert.equal(beforeIdx50.json.hasMore, true);
  assert.equal(beforeIdx50.json.messages[0].text, 'Turn 16: analyze module 16');
  assert.ok(beforeIdx50.json.messages[19].text.startsWith('Detailed analysis output #25:'));

  const beforeIdx50Hit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=20&compact=1&beforeIndex=50&sinceStamp=${beforeIdx50.json.stamp}`,
    headers: iosHeaders,
  });
  assert.equal(beforeIdx50Hit.json.unchanged, true);

  const beforeIdx30 = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=20&compact=1&beforeIndex=30&sinceStamp=${beforeIdx50.json.stamp}`,
    headers: iosHeaders,
  });
  assert.equal(beforeIdx30.json.unchanged, false);
  assert.equal(beforeIdx30.json.messages.length, 20);
  assert.equal(beforeIdx30.json.hasMore, true);
  assert.equal(beforeIdx30.json.messages[0].text, 'Turn 6: analyze module 6');
  assert.ok(beforeIdx30.json.messages[19].text.startsWith('Detailed analysis output #15:'));

  const beforeIdx15 = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=20&compact=1&beforeIndex=15&sinceStamp=${beforeIdx30.json.stamp}`,
    headers: iosHeaders,
  });
  assert.equal(beforeIdx15.json.unchanged, false);
  assert.equal(beforeIdx15.json.messages.length, 15);
  assert.equal(beforeIdx15.json.hasMore, false);
  assert.equal(beforeIdx15.json.messages[0].text, 'Turn 1: analyze module 1');

  const badBeforeIdx = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=20&beforeIndex=-1`,
    headers: iosHeaders,
  });
  assert.equal(badBeforeIdx.status, 400);
  assert.equal(badBeforeIdx.json.errorCode, 'invalid_request');

  writeFileSync(coordFullFile, `${JSON.stringify({ step_index: 80, type: 'USER_INPUT', content: 'full' })}\n`, 'utf8');
  const fullChanged = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stamp3}`,
    headers: iosHeaders,
  });
  assert.equal(fullChanged.json.unchanged, false);

  // 6. Real /_r/api/v1/thread/messages sinceStamp shortcut & invalidation for AGY and Codex worker threads
  upsertThreadInDb(db, {
    threadId: agyThreadId,
    localId: 'thr-002',
    projectSeq: 2,
    workspaceKey: scopeKey,
    projectId: 'proj-v1-1',
    coordinatorId: coordId,
    conversationId: agyConvId,
    title: 'AGY Stamp Worker',
    engine: 'antigravity',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const agyTxDir = join(convDir, agyConvId, '.system_generated', 'logs');
  mkdirSync(agyTxDir, { recursive: true });
  const agyTxFile = join(agyTxDir, 'transcript.jsonl');
  writeFileSync(
    agyTxFile,
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: 'Initial worker prompt',
        created_at: nowIso,
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        content: 'Initial worker reply ' + 'y'.repeat(1500),
        created_at: nowIso,
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  upsertThreadInDb(db, {
    threadId: codexThreadId,
    localId: 'thr-003',
    projectSeq: 3,
    workspaceKey: scopeKey,
    projectId: 'proj-v1-1',
    coordinatorId: coordId,
    conversationId: '33333333-3333-4333-8333-333333333333',
    title: 'Codex Stamp Worker',
    engine: 'codex',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const codexEventsDir = join(stateDir, 'codex-runs', codexThreadId);
  mkdirSync(codexEventsDir, { recursive: true });
  const codexEventsFile = join(codexEventsDir, 'events.jsonl');
  writeFileSync(
    codexEventsFile,
    [
      JSON.stringify({ type: 'pt.turn_input', ts: nowIso, text: 'Codex task 1' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Codex reply 1' } }),
      JSON.stringify({ type: 'turn.completed', ts: nowIso }),
    ].join('\n') + '\n',
    'utf8',
  );

  lsOnline = false; // Skip live LS TCP connect to 127.0.0.1:1 while still testing full disk stat + store.mjs path
  for (const workerCase of [
    {
      threadId: agyThreadId,
      localId: 'thr-002',
      projectSeq: 2,
      conversationId: agyConvId,
      engine: 'antigravity',
      expectedInitialRunning: true,
      nextRunState: 'RUN_STATE_IDLE',
      expectedNextRunning: false,
      appendFn: () =>
        writeFileSync(
          agyTxFile,
          `${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'Worker follow-up step', created_at: new Date().toISOString() })}\n`,
          { flag: 'a', encoding: 'utf8' },
        ),
      expectedNewText: 'Worker follow-up step',
    },
    {
      threadId: codexThreadId,
      localId: 'thr-003',
      projectSeq: 3,
      conversationId: '33333333-3333-4333-8333-333333333333',
      engine: 'codex',
      expectedInitialRunning: false, // codex syncStatus sees no live child PID
      nextRunState: 'RUN_STATE_RUNNING',
      nextActiveTool: 'Running codex step',
      expectedNextRunning: true,
      appendFn: () =>
        writeFileSync(
          codexEventsFile,
          `${JSON.stringify({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'Codex reply 2' } })}\n`,
          { flag: 'a', encoding: 'utf8' },
        ),
      expectedNewText: 'Codex reply 2',
    },
  ]) {
    const thrFirst = await callJson({
      port: addr.port,
      path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${workerCase.threadId}&limit=80&compact=1`,
      headers: iosHeaders,
    });
    assert.equal(thrFirst.status, 200);
    assert.equal(thrFirst.json.unchanged, false);
    assert.match(thrFirst.json.stamp, /^m1_[a-f0-9]{24}$/);
    assert.equal(thrFirst.json.liveState.isRunning, workerCase.expectedInitialRunning);
    const wStamp = thrFirst.json.stamp;

    // Update runState in SQLite without changing disk transcript/events -> sinceStamp hits AND returns updated liveState
    if (workerCase.engine === 'codex') {
      codexMockAlive = true;
    }
    updateThreadFieldsOptimistic(
      db,
      workerCase.threadId,
      (cur) => ({
        ...cur,
        runState: workerCase.nextRunState,
        ...(workerCase.nextActiveTool ? { activeTool: workerCase.nextActiveTool } : { activeTool: '' }),
      }),
      { nowIso: new Date(Date.now() + 2000).toISOString() },
    );
    const thrHit = await callJson({
      port: addr.port,
      path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${workerCase.threadId}&limit=80&compact=1&sinceStamp=${wStamp}`,
      headers: iosHeaders,
    });
    assert.equal(thrHit.status, 200);
    assert.equal(thrHit.json.unchanged, true);
    assert.equal(thrHit.json.stamp, wStamp);
    assert.equal('messages' in thrHit.json, false);
    assert.equal('items' in thrHit.json, false);
    assert.ok(thrHit.rawBytes < 1024);
    assert.equal(thrHit.json.liveState.isRunning, workerCase.expectedNextRunning);
    if (workerCase.nextActiveTool) {
      assert.equal(thrHit.json.liveState.activeToolLabel, workerCase.nextActiveTool);
    }

    // Append new message to disk -> same sinceStamp misses and delivers new message
    workerCase.appendFn();
    const thrAfterAppend = await callJson({
      port: addr.port,
      path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${workerCase.threadId}&limit=80&compact=1&sinceStamp=${wStamp}`,
      headers: iosHeaders,
    });
    assert.equal(thrAfterAppend.status, 200);
    assert.equal(thrAfterAppend.json.unchanged, false);
    assert.notEqual(thrAfterAppend.json.stamp, wStamp);
    assert.ok(
      thrAfterAppend.json.messages.some((m) => String(m.text || '').includes(workerCase.expectedNewText)),
      `Expected ${workerCase.expectedNewText} after disk append`,
    );
  }
});

test('tsk-091 Stream A: coordinatorPendingMessages bounded LRU (64 convs x 16 msgs) and 90_000ms TTL expiration', async (t) => {
  const { tempRoot, stateDir, db } = setupV1Env(t, { projectCount: 1 });
  let mockNow = 1_700_000_000_000;

  // Register 65 coordinators to verify default max 64 LRU eviction
  const coordIds = [];
  for (let i = 1; i <= 65; i++) {
    const cid = `coord-lru-${String(i).padStart(2, '0')}`;
    const sk = normalizeKey(join(tempRoot, `lru-repo-${i}`));
    upsertCoordinator(db, sk, {
      key: sk,
      conversationId: cid,
      projectId: `proj-lru-${i}`,
      projectName: `LRU ${i}`,
      workspacePath: join(tempRoot, `lru-repo-${i}`),
      repoRoot: join(tempRoot, `lru-repo-${i}`),
      defaultBranch: 'main',
      title: `[Coordinator] LRU ${i}`,
      boundAt: new Date(mockNow).toISOString(),
      createdAt: new Date(mockNow).toISOString(),
      updatedAt: new Date(mockNow).toISOString(),
    });
    coordIds.push(cid);
  }

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      nowFn: () => mockNow,
      probeLsOnline: async () => true,
      probeCoordinatorLiveState: async (cid) => ({
        conversationId: cid,
        runState: 'RUN_STATE_IDLE',
        isRunning: false,
      }),
      sendUserCascadeMessage: async () => ({ ok: true }),
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({
    hostName: 'LRU-Host',
    origin: addr.origin,
    apiRev: 44,
    role: 'control',
  });
  const token = gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: 'iPhone LRU' }).token;
  const headers = { Authorization: `Bearer ${token}`, 'X-APT-Remote-Client': 'ios' };

  // Fill 64 conversations
  for (let i = 0; i < 64; i++) {
    const res = await callJson({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/coordinator/send',
      headers,
      body: {
        coordinatorId: coordIds[i],
        clientRequestId: `lru-init-${i}`,
        message: `Pending for conv ${i + 1}`,
      },
    });
    assert.equal(res.status, 200);
  }

  // Touch coord-lru-01 via GET so coord-lru-02 becomes the least-recently-used conversation
  const touchFirst = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordIds[0]}&compact=1`,
    headers,
  });
  assert.equal(touchFirst.json.messages.length, 1);

  // Adding 65th conversation must evict coord-lru-02 while preserving coord-lru-01
  const send65 = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers,
    body: {
      coordinatorId: coordIds[64],
      clientRequestId: 'lru-init-64',
      message: 'Pending for conv 65',
    },
  });
  assert.equal(send65.status, 200);

  const checkFirst = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordIds[0]}&compact=1`,
    headers,
  });
  assert.equal(checkFirst.json.messages.length, 1, 'Touched LRU entry coord-lru-01 must be retained');

  const checkSecond = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordIds[1]}&compact=1`,
    headers,
  });
  assert.equal(checkSecond.json.messages.length, 0, 'Least-recently-used coord-lru-02 must be evicted at cap 64');

  const check65 = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordIds[64]}&compact=1`,
    headers,
  });
  assert.equal(check65.json.messages.length, 1);

  // Send 17 more messages to coord-lru-01 (18 total) -> bounded at 16 newest messages
  for (let m = 2; m <= 18; m++) {
    const r = await callJson({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/coordinator/send',
      headers,
      body: {
        coordinatorId: coordIds[0],
        clientRequestId: `lru-cap-${m}`,
        message: `Burst msg #${m}`,
      },
    });
    assert.equal(r.status, 200);
  }
  const burstRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordIds[0]}&compact=1`,
    headers,
  });
  assert.equal(burstRes.status, 200);
  assert.equal(burstRes.json.messages.length, 16, 'Per-conversation pending list must be capped at 16');
  assert.equal(burstRes.json.messages[0].text, 'Burst msg #3');
  assert.equal(burstRes.json.messages[15].text, 'Burst msg #18');
  const beforeExpireStamp = burstRes.json.stamp;

  // Advance clock by 90_000ms -> all pending entries expire & sinceStamp invalidates
  mockNow += 90_000;
  const expiredRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordIds[0]}&compact=1&sinceStamp=${beforeExpireStamp}`,
    headers,
  });
  assert.equal(expiredRes.status, 200);
  assert.equal(expiredRes.json.unchanged, false, 'TTL expiry must invalidate sinceStamp');
  assert.equal(expiredRes.json.messages.length, 0, 'Expired pending entries must be purged');
  assert.notEqual(expiredRes.json.stamp, beforeExpireStamp);
});

test('tsk-091 thr-1077 P0/P1/P2 fixes: unchanged control fields, consecutive identical & pure-image dedup, readonly & CLI orphan convergence, probe->stat TOCTOU, and worker stamps', async (t) => {
  const { convDir, stateDir, db, projects } = setupV1Env(t, { projectCount: 1 });
  const scopeKey = projects[0].scopeKey;
  const coordId = projects[0].coordId;
  const nowIso = new Date().toISOString();
  const coordTxDir = join(convDir, coordId, '.system_generated', 'logs');
  mkdirSync(coordTxDir, { recursive: true });
  const coordTxFile = join(coordTxDir, 'transcript.jsonl');

  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const histPngPath = join(convDir, coordId, '.system_generated', 'uploads', 'hist_img.png');
  mkdirSync(join(convDir, coordId, '.system_generated', 'uploads'), { recursive: true });
  writeFileSync(histPngPath, pngBytes);

  // History already has "1" (step-0) and pure-image attachment (step-2)
  writeFileSync(
    coordTxFile,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>1</USER_REQUEST>', created_at: nowIso }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Ack first 1', created_at: nowIso }),
      JSON.stringify({
        step_index: 2,
        type: 'USER_INPUT',
        content: '',
        media: [{ mimeType: 'image/png', uri: `file:///${histPngPath.replace(/\\/g, '/')}`, description: 'hist_img.png' }],
        created_at: nowIso,
      }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Ack historical image', created_at: nowIso }),
    ].join('\n') + '\n',
    'utf8',
  );

  // Worker threads: Antigravity + Codex
  const agyThreadId = 'thr-fix-agy';
  const agyConvId = '55555555-5555-4555-8555-555555555555';
  upsertThreadInDb(db, {
    threadId: agyThreadId,
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: scopeKey,
    projectId: 'proj-v1-1',
    coordinatorId: coordId,
    conversationId: agyConvId,
    title: 'AGY Live Ctrl',
    engine: 'antigravity',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'waiting',
    waitingReason: 'user_input',
    archived: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const agyTxDir = join(convDir, agyConvId, '.system_generated', 'logs');
  mkdirSync(agyTxDir, { recursive: true });
  const agyTxFile = join(agyTxDir, 'transcript.jsonl');
  writeFileSync(
    agyTxFile,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Worker s0', created_at: nowIso }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Worker a1', created_at: nowIso }),
      JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: 'Worker s2', created_at: nowIso }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Worker a3', created_at: nowIso }),
    ].join('\n') + '\n',
    'utf8',
  );

  const codexThreadId = 'thr-fix-codex';
  upsertThreadInDb(db, {
    threadId: codexThreadId,
    localId: 'thr-002',
    projectSeq: 2,
    workspaceKey: scopeKey,
    projectId: 'proj-v1-1',
    coordinatorId: coordId,
    conversationId: '66666666-6666-4666-8666-666666666666',
    title: 'Codex Orphan',
    engine: 'codex',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    codex: { turnSeq: 1, pid: 999999 },
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const codexEventsDir = join(stateDir, 'codex-runs', codexThreadId);
  mkdirSync(codexEventsDir, { recursive: true });
  writeFileSync(
    join(codexEventsDir, 'events.jsonl'),
    [
      JSON.stringify({ type: 'pt.turn_input', ts: nowIso, text: 'Run task' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Done task' } }),
      JSON.stringify({ type: 'turn.completed', ts: nowIso }),
    ].join('\n') + '\n',
    'utf8',
  );

  let coordProbeState = {
    conversationId: coordId,
    runState: 'RUN_STATE_RUNNING',
    isRunning: true,
    activeToolLabel: 'Running analysis',
  };
  let workerProbeState = {
    conversationId: agyConvId,
    runState: 'RUN_STATE_RUNNING',
    isRunning: true,
    activeToolLabel: 'ReadFile',
  };
  let coordProbeCalls = [];
  let onNextCoordProbeAppendStep = false;
  let codexProcessAlive = true;

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      probeLsOnline: async () => true,
      probeCoordinatorLiveState: async (cid, opts = {}) => {
        if (cid === coordId) {
          coordProbeCalls.push({ forceRefresh: Boolean(opts.forceRefresh) });
          if (onNextCoordProbeAppendStep) {
            onNextCoordProbeAppendStep = false;
            writeFileSync(
              coordTxFile,
              `${JSON.stringify({
                step_index: 99,
                type: 'PLANNER_RESPONSE',
                content: 'Probe-settled final answer',
                created_at: new Date().toISOString(),
              })}\n`,
              { flag: 'a', encoding: 'utf8' },
            );
            coordProbeState = {
              conversationId: coordId,
              runState: 'RUN_STATE_IDLE',
              isRunning: false,
              activeToolLabel: '',
            };
          }
          return { ...coordProbeState };
        }
        if (cid === agyConvId) {
          return { ...workerProbeState };
        }
        return { conversationId: cid, runState: 'RUN_STATE_IDLE', isRunning: false };
      },
      getCachedCoordinatorLiveState: (cid) =>
        cid === coordId ? { ...coordProbeState } : { ...workerProbeState },
      sendUserCascadeMessage: async () => ({ ok: true }),
      isCodexThreadProcessRunning: () => codexProcessAlive,
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const ctrlPair = gateway.authStore.createPairingSession({
    hostName: 'Fix-Host',
    origin: addr.origin,
    apiRev: 44,
    role: 'control',
  });
  const ctrlHeaders = {
    Authorization: `Bearer ${gateway.authStore.redeemPairing({ pairToken: ctrlPair.pairToken, deviceName: 'Ctrl' }).token}`,
    'X-APT-Remote-Client': 'ios',
  };
  const roPair = gateway.authStore.createPairingSession({
    hostName: 'Fix-Host',
    origin: addr.origin,
    apiRev: 44,
    role: 'readonly',
  });
  const roHeaders = {
    Authorization: `Bearer ${gateway.authStore.redeemPairing({ pairToken: roPair.pairToken, deviceName: 'Ro' }).token}`,
    'X-APT-Remote-Client': 'ios',
  };

  // [P0-1] & [P1-2] unchanged=true carries status, runState, waitingForUserLocked, activeActivity across transitions & readonly
  const coordInit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1`,
    headers: ctrlHeaders,
  });
  assert.equal(coordInit.json.unchanged, false);
  const coordStamp0 = coordInit.json.stamp;

  coordProbeState = {
    conversationId: coordId,
    runState: 'RUN_STATE_WAITING_FOR_USER',
    isRunning: false,
    activeToolLabel: '',
  };
  const coordWaitHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1&refresh=1&sinceStamp=${coordStamp0}`,
    headers: roHeaders,
  });
  assert.equal(coordWaitHit.json.unchanged, true);
  assert.equal(coordWaitHit.json.status, 'waiting');
  assert.equal(coordWaitHit.json.runState, 'RUN_STATE_WAITING_FOR_USER');
  assert.equal(coordWaitHit.json.waitingForUserLocked, true);
  assert.equal(coordWaitHit.json.activeActivity, '');
  assert.equal(coordProbeCalls[coordProbeCalls.length - 1].forceRefresh, false, 'readonly must never pass forceRefresh=true');

  // Same check via /thread/messages?threadId=<coordId>
  const coordViaThrInit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${coordId}&limit=80&compact=1`,
    headers: roHeaders,
  });
  assert.equal(coordViaThrInit.json.unchanged, false);

  coordProbeState = {
    conversationId: coordId,
    runState: 'RUN_STATE_RUNNING',
    isRunning: true,
    activeToolLabel: 'Searching logs',
  };
  const coordViaThrHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${coordId}&limit=80&compact=1&sinceStamp=${coordViaThrInit.json.stamp}`,
    headers: roHeaders,
  });
  assert.equal(coordViaThrHit.json.unchanged, true);
  assert.equal(coordViaThrHit.json.status, 'running');
  assert.equal(coordViaThrHit.json.runState, 'RUN_STATE_RUNNING');
  assert.equal(coordViaThrHit.json.waitingForUserLocked, false);
  assert.equal(coordViaThrHit.json.activeActivity, 'Searching logs');

  // AGY worker thread: RUNNING -> WAITING_FOR_USER -> IDLE (overriding stale bucket='waiting') with readonly token
  const agyInit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${agyThreadId}&compact=1`,
    headers: roHeaders,
  });
  const agyStamp0 = agyInit.json.stamp;

  workerProbeState = {
    conversationId: agyConvId,
    runState: 'RUN_STATE_WAITING_FOR_USER',
    isRunning: false,
    activeToolLabel: '',
  };
  const agyWaitHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${agyThreadId}&compact=1&sinceStamp=${agyStamp0}`,
    headers: roHeaders,
  });
  assert.equal(agyWaitHit.json.unchanged, true);
  assert.equal(agyWaitHit.json.status, 'waiting');
  assert.equal(agyWaitHit.json.runState, 'RUN_STATE_WAITING_FOR_USER');
  assert.equal(agyWaitHit.json.waitingForUserLocked, true);
  assert.equal(agyWaitHit.json.activeActivity, '');

  workerProbeState = {
    conversationId: agyConvId,
    runState: 'RUN_STATE_IDLE',
    isRunning: false,
    activeToolLabel: '',
  };
  const agyIdleHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${agyThreadId}&compact=1&sinceStamp=${agyStamp0}`,
    headers: roHeaders,
  });
  assert.equal(agyIdleHit.json.unchanged, true);
  assert.equal(agyIdleHit.json.status, 'idle');
  assert.equal(agyIdleHit.json.runState, 'RUN_STATE_IDLE');
  assert.equal(agyIdleHit.json.waitingForUserLocked, false);

  // [P1-4] Worker thread beforeIndex slicing
  const agyPage = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${agyThreadId}&limit=2&beforeIndex=3&compact=1`,
    headers: roHeaders,
  });
  assert.equal(agyPage.status, 200);
  assert.equal(agyPage.json.messages.length, 2);
  assert.equal(agyPage.json.messages[0].text, 'Worker a1');
  assert.equal(agyPage.json.messages[1].text, 'Worker s2');
  assert.equal(agyPage.json.hasMore, true);

  const agyPageStart = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${agyThreadId}&limit=2&beforeIndex=1&compact=1`,
    headers: roHeaders,
  });
  assert.equal(agyPageStart.json.messages.length, 1);
  assert.equal(agyPageStart.json.messages[0].text, 'Worker s0');
  assert.equal(agyPageStart.json.hasMore, false);

  // [P1-2] Codex orphan exit bypasses sinceStamp once to converge RUN_STATE_IDLE
  const codexAliveSeed = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${codexThreadId}&compact=1`,
    headers: ctrlHeaders,
  });
  assert.equal(codexAliveSeed.status, 200);
  // Restore RUNNING in SQLite to simulate a CLI child that was alive when stamp was issued and then exited
  updateThreadFieldsOptimistic(
    db,
    codexThreadId,
    (cur) => ({ ...cur, runState: 'RUN_STATE_RUNNING' }),
    { nowIso: new Date().toISOString() },
  );
  const codexRunningHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${codexThreadId}&compact=1&sinceStamp=${codexAliveSeed.json.stamp}`,
    headers: ctrlHeaders,
  });
  assert.equal(codexRunningHit.json.unchanged, true);
  assert.equal(codexRunningHit.json.status, 'running');

  codexProcessAlive = false;
  const codexExitConverge = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${codexThreadId}&compact=1&sinceStamp=${codexAliveSeed.json.stamp}`,
    headers: ctrlHeaders,
  });
  assert.equal(codexExitConverge.json.unchanged, false, 'Dead CLI process must bypass sinceStamp so syncStatus runs');
  assert.equal(codexExitConverge.json.runState, 'RUN_STATE_IDLE');
  assert.equal(codexExitConverge.json.liveState.isRunning, false);
  assert.equal(codexExitConverge.json.waitingForUserLocked, false);
  assert.equal(codexExitConverge.json.bucket, 'waiting');
  assert.equal(codexExitConverge.json.status, 'waiting');

  // [P1-1] Rapid consecutive "1", "1" & repeat pure-image send with historical matches already on disk
  coordProbeState = {
    conversationId: coordId,
    runState: 'RUN_STATE_IDLE',
    isRunning: false,
    activeToolLabel: '',
  };
  for (const [reqId, body] of [
    ['req-one-1', { coordinatorId: coordId, clientRequestId: 'req-one-1', message: '1' }],
    ['req-one-2', { coordinatorId: coordId, clientRequestId: 'req-one-2', message: '1' }],
    [
      'req-img-2',
      {
        coordinatorId: coordId,
        clientRequestId: 'req-img-2',
        message: '',
        attachments: [{ kind: 'image', name: 'new_img.png', mimeType: 'image/png', dataBase64: pngBytes.toString('base64') }],
      },
    ],
  ]) {
    const r = await callJson({ port: addr.port, method: 'POST', path: '/_r/api/v1/coordinator/send', headers: ctrlHeaders, body });
    assert.equal(r.status, 200, `Failed sending ${reqId}`);
  }

  const allPendingRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1`,
    headers: ctrlHeaders,
  });
  const onesBeforeFlush = allPendingRes.json.messages.filter((m) => m.kind === 'user' && m.text === '1');
  const imgsBeforeFlush = allPendingRes.json.messages.filter(
    (m) => m.kind === 'user' && Array.isArray(m.attachments) && m.attachments.some((a) => a.category === 'image' || a.isImage),
  );
  assert.equal(onesBeforeFlush.length, 3, 'Historical "1" must not swallow 2 new pending "1" sends');
  assert.equal(onesBeforeFlush.filter((m) => m.pending === true).length, 2);
  assert.equal(imgsBeforeFlush.length, 2, 'Historical pure image must not swallow new pure-image send');
  assert.equal(imgsBeforeFlush.filter((m) => m.pending === true).length, 1);

  // Flush ONLY first "1" -> second "1" stays visible across multiple GET polls
  writeFileSync(
    coordTxFile,
    `${JSON.stringify({ step_index: 4, type: 'USER_INPUT', content: '<USER_REQUEST>1</USER_REQUEST>', created_at: new Date().toISOString() })}\n`,
    { flag: 'a', encoding: 'utf8' },
  );
  const partialPass1 = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1`,
    headers: ctrlHeaders,
  });
  const onesPass1 = partialPass1.json.messages.filter((m) => m.kind === 'user' && m.text === '1');
  assert.equal(onesPass1.length, 3);
  assert.equal(onesPass1.filter((m) => m.pending === true).length, 1, 'Pass 1 must keep second "1" pending');

  // Pass 2 (still before req-one-2 flushes) -> consumedStepIndices prevents step-4 from swallowing second "1"
  const partialPass2 = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1`,
    headers: ctrlHeaders,
  });
  const onesPass2 = partialPass2.json.messages.filter((m) => m.kind === 'user' && m.text === '1');
  assert.equal(onesPass2.length, 3);
  assert.equal(onesPass2.filter((m) => m.pending === true).length, 1, 'Pass 2 must NOT lose remaining pending "1"');
  const midStamp = partialPass2.json.stamp;

  // Flush second "1" + pure image -> zero pending left, exact counts preserved
  const newPngPath = join(convDir, coordId, '.system_generated', 'uploads', 'new_img.png');
  writeFileSync(newPngPath, pngBytes);
  writeFileSync(
    coordTxFile,
    [
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', content: '<USER_REQUEST>1</USER_REQUEST>', created_at: new Date().toISOString() }),
      JSON.stringify({
        step_index: 6,
        type: 'USER_INPUT',
        content: '',
        media: [{ mimeType: 'image/png', uri: `file:///${newPngPath.replace(/\\/g, '/')}`, description: 'new_img.png' }],
        created_at: new Date().toISOString(),
      }),
    ].join('\n') + '\n',
    { flag: 'a', encoding: 'utf8' },
  );
  const allFlushedRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1&sinceStamp=${midStamp}`,
    headers: ctrlHeaders,
  });
  assert.equal(allFlushedRes.json.unchanged, false);
  const onesFinal = allFlushedRes.json.messages.filter((m) => m.kind === 'user' && m.text === '1');
  const imgsFinal = allFlushedRes.json.messages.filter(
    (m) => m.kind === 'user' && Array.isArray(m.attachments) && m.attachments.some((a) => a.category === 'image' || a.isImage),
  );
  assert.equal(onesFinal.length, 3);
  assert.equal(onesFinal.filter((m) => m.pending === true).length, 0);
  assert.equal(imgsFinal.length, 2);
  assert.equal(imgsFinal.filter((m) => m.pending === true).length, 0);
  const preToctouStamp = allFlushedRes.json.stamp;

  // [P1-3] TOCTOU check: transcript updated DURING probeCoordinatorLiveState must be returned immediately
  onNextCoordProbeAppendStep = true;
  const toctouRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1&sinceStamp=${preToctouStamp}`,
    headers: ctrlHeaders,
  });
  assert.equal(toctouRes.json.unchanged, false, 'File written during probeCoordinatorLiveState must bust sinceStamp in same poll');
  assert.ok(toctouRes.json.messages.some((m) => String(m.text || '').includes('Probe-settled final answer')));

  // [P2-2] Worker thread turnSeq / canceledAt / pending quote content invalidates stamp
  updateThreadFieldsOptimistic(
    db,
    agyThreadId,
    (cur) => ({
      ...cur,
      pendingUserMessages: [{ id: 'pm-q', text: 'check quote', quotes: [{ label: 'Q', text: 'alpha' }], createdAt: nowIso }],
    }),
    { nowIso: new Date().toISOString() },
  );
  const quoteRes1 = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${agyThreadId}&compact=1`,
    headers: ctrlHeaders,
  });
  updateThreadFieldsOptimistic(
    db,
    agyThreadId,
    (cur) => ({
      ...cur,
      pendingUserMessages: [{ id: 'pm-q', text: 'check quote', quotes: [{ label: 'Q', text: 'beta' }], createdAt: nowIso }],
    }),
    { nowIso: new Date().toISOString() },
  );
  const quoteRes2 = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${agyThreadId}&compact=1&sinceStamp=${quoteRes1.json.stamp}`,
    headers: ctrlHeaders,
  });
  assert.equal(quoteRes2.json.unchanged, false, 'Pending quote text change must invalidate worker stamp');

  updateThreadFieldsOptimistic(
    db,
    agyThreadId,
    (cur) => ({ ...cur, canceledAt: new Date().toISOString(), pendingUserMessages: [] }),
    { nowIso: new Date().toISOString() },
  );
  const canceledHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${agyThreadId}&compact=1&sinceStamp=${quoteRes2.json.stamp}`,
    headers: ctrlHeaders,
  });
  assert.equal(canceledHit.json.unchanged, false, 'canceledAt change must invalidate worker stamp');

  // Verify turnSeq change on Codex thread invalidates stamp too
  updateThreadFieldsOptimistic(
    db,
    codexThreadId,
    (cur) => ({ ...cur, codex: { ...(cur.codex || {}), turnSeq: 2 } }),
    { nowIso: new Date().toISOString() },
  );
  const codexTurnSeqRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${codexThreadId}&compact=1&sinceStamp=${codexAliveSeed.json.stamp}`,
    headers: ctrlHeaders,
  });
  assert.equal(codexTurnSeqRes.json.unchanged, false, 'Codex turnSeq increment must invalidate stamp');
});

test('tsk-091 R2 fixes (thr-1084 / thr-1085): concurrent awaits + consumed TTL, verifiedViaTranscript stepIdx, >4MB bounded tail/beforeIndex, and zero-statSync skipEventsLoad', async (t) => {
  const { convDir, stateDir, db, projects } = setupV1Env(t, { projectCount: 1 });
  const { scopeKey, coordId } = projects[0];
  let mockNow = 1_700_000_000_000;
  const nowIso = new Date(mockNow).toISOString();

  // Coord A: concurrent /send across await + verifiedViaTranscript + TTL retention
  const coordTxDir = join(convDir, coordId, '.system_generated', 'logs');
  mkdirSync(coordTxDir, { recursive: true });
  const coordTxFile = join(coordTxDir, 'transcript.jsonl');
  writeFileSync(
    coordTxFile,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>1</USER_REQUEST>', created_at: nowIso }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Hist reply', created_at: nowIso }),
    ].join('\n') + '\n',
    'utf8',
  );

  // Coord B (2nd project) with >4.8MB transcript + 220KB trailing non-USER_INPUT steps + transcript_full.jsonl
  const repoB = join(convDir, 'repo-big-tail');
  mkdirSync(repoB, { recursive: true });
  const scopeKeyB = normalizeKey(repoB);
  const coordIdB = 'coord-v1-big-tail-2';
  upsertCoordinator(db, scopeKeyB, {
    key: scopeKeyB,
    conversationId: coordIdB,
    projectId: 'proj-v1-big',
    projectName: 'Big Tail Project',
    workspacePath: repoB,
    repoRoot: repoB,
    defaultBranch: 'main',
    title: '[Coordinator] Big Tail Project',
    boundAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const bigTxDir = join(convDir, coordIdB, '.system_generated', 'logs');
  mkdirSync(bigTxDir, { recursive: true });
  const bigTxFile = join(bigTxDir, 'transcript.jsonl');
  const bigFullFile = join(bigTxDir, 'transcript_full.jsonl');
  const bigChunks = [];
  const bigPad = 'b'.repeat(9800);
  // 480 turns * ~10KB = ~4.8MB (> 4MB LARGE_TIMELINE_TAIL_THRESHOLD_BYTES), step_index 0..959
  for (let i = 0; i < 480; i++) {
    bigChunks.push(
      JSON.stringify({
        step_index: i * 2,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>BigTurn ${i}</USER_REQUEST>`,
        created_at: new Date(mockNow - (500 - i) * 1000).toISOString(),
      }),
    );
    bigChunks.push(
      JSON.stringify({
        step_index: i * 2 + 1,
        type: 'PLANNER_RESPONSE',
        content: `BigReply ${i}: ${bigPad}`,
        created_at: new Date(mockNow - (500 - i) * 1000 + 500).toISOString(),
      }),
    );
  }
  // Append ~220KB of trailing GENERIC tool outputs with ZERO USER_INPUT in the trailing >128KB tail
  const genericPad = 'g'.repeat(5500);
  for (let j = 0; j < 40; j++) {
    bigChunks.push(
      JSON.stringify({
        step_index: 960 + j,
        type: 'GENERIC',
        content: `ToolDone ${j}: ${genericPad}`,
        created_at: new Date(mockNow - 5000 + j * 10).toISOString(),
      }),
    );
  }
  writeFileSync(bigTxFile, `${bigChunks.join('\n')}\n`, 'utf8');
  writeFileSync(
    bigFullFile,
    `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'BigTurn 0 full' })}\n`,
    'utf8',
  );

  // Worker AGY (>4.5MB) and Codex (MCP-style without activeCodexChildren)
  const bigWorkerId = 'thr-r2-big-agy';
  const bigWorkerConv = '77777777-7777-4777-8777-777777777777';
  upsertThreadInDb(db, {
    threadId: bigWorkerId,
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: scopeKeyB,
    projectId: 'proj-v1-big',
    coordinatorId: coordIdB,
    conversationId: bigWorkerConv,
    title: 'Big Worker AGY',
    engine: 'antigravity',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const bigWDir = join(convDir, bigWorkerConv, '.system_generated', 'logs');
  mkdirSync(bigWDir, { recursive: true });
  writeFileSync(join(bigWDir, 'transcript.jsonl'), `${bigChunks.slice(0, 960).join('\n')}\n`, 'utf8');

  const mcpCodexId = 'thr-r2-mcp-codex';
  upsertThreadInDb(db, {
    threadId: mcpCodexId,
    localId: 'thr-002',
    projectSeq: 2,
    workspaceKey: scopeKey,
    projectId: 'proj-v1-1',
    coordinatorId: coordId,
    conversationId: '88888888-8888-4888-8888-888888888888',
    title: 'MCP Codex Worker',
    engine: 'codex',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    codex: { turnSeq: 1, pid: process.pid },
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const mcpCodexDir = join(stateDir, 'codex-runs', mcpCodexId);
  mkdirSync(mcpCodexDir, { recursive: true });
  writeFileSync(
    join(mcpCodexDir, 'events.jsonl'),
    [
      JSON.stringify({ type: 'pt.turn_input', ts: nowIso, text: 'Run MCP codex' }),
      JSON.stringify({ type: 'thread.started', thread_id: 'mc1' }),
    ].join('\n') + '\n',
    'utf8',
  );

  const sendGates = new Map();
  const observedLoadTailBytes = [];
  const observedParseOpts = [];
  const observedCliChecks = [];

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      nowFn: () => mockNow,
      probeLsOnline: async () => true,
      probeCoordinatorLiveState: async (cid) => ({
        conversationId: cid,
        runState: 'RUN_STATE_IDLE',
        isRunning: false,
      }),
      getCachedCoordinatorLiveState: (cid) => ({
        conversationId: cid,
        runState: 'RUN_STATE_IDLE',
        isRunning: false,
      }),
      loadTranscriptSteps: (opts) => {
        observedLoadTailBytes.push(opts.tailBytes);
        return loadTranscriptSteps(opts);
      },
      parseThreadTranscript: (cid, pending, opts) => {
        observedParseOpts.push({ cid, maxItems: opts?.maxItems, sliceTailItems: opts?.sliceTailItems });
        return parseThreadTranscript(cid, pending, opts);
      },
      sendUserCascadeMessage: async (_cid, msg) => {
        const key = String(msg).trim();
        const gates = sendGates.get(key);
        if (gates && gates.length > 0) {
          const handler = gates.shift();
          return await handler();
        }
        return { ok: true };
      },
      isCodexThreadProcessRunning: (thr, opts = {}) => {
        observedCliChecks.push({ threadId: thr.threadId, skipEventsLoad: Boolean(opts.skipEventsLoad) });
        return isCodexThreadProcessRunning(thr, opts);
      },
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({
    hostName: 'R2-Host',
    origin: addr.origin,
    apiRev: 44,
    role: 'control',
  });
  const headers = {
    Authorization: `Bearer ${gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: 'R2 Client' }).token}`,
    'X-APT-Remote-Client': 'ios',
  };

  // 1. [thr-1084 P1-R2-1a] Concurrent identical "1" sends + intermediate GET flushing first ("remaining.length === 0")
  let releaseC1;
  let releaseC2;
  sendGates.set('1', [
    () => new Promise((r) => { releaseC1 = () => r({ ok: true }); }),
    () => new Promise((r) => { releaseC2 = () => r({ ok: true }); }),
  ]);
  const pSend1 = callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers,
    body: { coordinatorId: coordId, clientRequestId: 'r2-c1', message: '1' },
  });
  const pSend2 = callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers,
    body: { coordinatorId: coordId, clientRequestId: 'r2-c2', message: '1' },
  });
  // Let both requests enter sendUserCascadeMessage (holding identical baselineUserIdx=0)
  for (let k = 0; k < 5 && (!releaseC1 || !releaseC2); k++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(typeof releaseC1, 'function');
  assert.equal(typeof releaseC2, 'function');

  // Request #1 finishes after writing step-2 ("1")
  writeFileSync(
    coordTxFile,
    `${JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>1</USER_REQUEST>', created_at: new Date(mockNow).toISOString() })}\n`,
    { flag: 'a', encoding: 'utf8' },
  );
  releaseC1();
  const rSend1 = await pSend1;
  assert.equal(rSend1.status, 200);

  // Intermediate GET runs before #2 finishes -> flushes pm1 ("remaining.length === 0"), must keep step-2 in consumedStepIndices!
  const midGet = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1`,
    headers,
  });
  assert.equal(midGet.json.messages.filter((m) => m.kind === 'user' && m.text === '1').length, 2);

  // Now #2 finishes BEFORE step-3 reaches disk
  releaseC2();
  const rSend2 = await pSend2;
  assert.equal(rSend2.status, 200);

  const afterC2Get = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1`,
    headers,
  });
  const onesAfterRace = afterC2Get.json.messages.filter((m) => m.kind === 'user' && m.text === '1');
  assert.equal(onesAfterRace.length, 3, 'step-2 already consumed by r2-c1 must NEVER swallow concurrent r2-c2');
  assert.equal(onesAfterRace.filter((m) => m.pending === true).length, 1);

  // Flush step-3 -> cleans queue; advance clock by 90s -> consumedStepIndices expires with zero leak
  writeFileSync(
    coordTxFile,
    `${JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: '<USER_REQUEST>1</USER_REQUEST>', created_at: new Date(mockNow).toISOString() })}\n`,
    { flag: 'a', encoding: 'utf8' },
  );
  await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1`,
    headers,
  });

  // 2. [thr-1084 P1-R2-1b] Timeout verifiedViaTranscript records step_index so concurrent peer is not swallowed
  let releaseTimeoutGate;
  let releasePeerGate;
  sendGates.set('wait-dedup', [
    () =>
      new Promise((_resolve, reject) => {
        releaseTimeoutGate = () => {
          mockNow += 6000;
          writeFileSync(
            coordTxFile,
            `${JSON.stringify({ step_index: 4, type: 'USER_INPUT', content: '<USER_REQUEST>wait-dedup</USER_REQUEST>', created_at: new Date(mockNow).toISOString() })}\n`,
            { flag: 'a', encoding: 'utf8' },
          );
          const err = new Error('LS RPC timed out');
          err.isTimeout = true;
          reject(err);
        };
      }),
    () => new Promise((r) => { releasePeerGate = () => r({ ok: true }); }),
  ]);
  const pTimeout = callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers,
    body: { coordinatorId: coordId, clientRequestId: 'r2-timeout', message: 'wait-dedup' },
  });
  const pPeer = callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers,
    body: { coordinatorId: coordId, clientRequestId: 'r2-peer', message: 'wait-dedup' },
  });
  for (let k = 0; k < 5 && (!releaseTimeoutGate || !releasePeerGate); k++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  releaseTimeoutGate();
  const rTimeout = await pTimeout;
  assert.equal(rTimeout.status, 200);
  assert.equal(rTimeout.json.verifiedViaTranscript, true);

  releasePeerGate();
  const rPeer = await pPeer;
  assert.equal(rPeer.status, 200);

  const afterVerifiedGet = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1`,
    headers,
  });
  const waitDedupMsgs = afterVerifiedGet.json.messages.filter((m) => m.kind === 'user' && m.text === 'wait-dedup');
  assert.equal(waitDedupMsgs.length, 2, 'verifiedViaTranscript step-4 must NOT swallow concurrent peer');
  assert.equal(waitDedupMsgs.filter((m) => m.pending === true).length, 1);

  mockNow += 90_000;
  const postTtlGet = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&compact=1`,
    headers,
  });
  assert.equal(postTtlGet.json.messages.filter((m) => m.pending === true).length, 0);

  // 3. [thr-1085 P1-1 & P1-2] >4MB transcript with 220KB trailing GENERIC steps: zero tailBytes=0 & zero maxItems=0
  resetTranscriptCaches();
  observedLoadTailBytes.length = 0;
  observedParseOpts.length = 0;

  const bigFirstScreen = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordIdB}&limit=50&compact=1`,
    headers,
  });
  assert.equal(bigFirstScreen.status, 200);
  assert.equal(bigFirstScreen.json.messages.length, 50);
  assert.equal(observedParseOpts[0].maxItems, 50);
  assert.equal(observedParseOpts[0].sliceTailItems, true);
  let stats = getTranscriptCacheStats();
  assert.equal(stats.fullTranscript, 0, 'First screen on >4MB file must never write fullTranscriptCache');
  const tailTotal = bigFirstScreen.json.totalItems;

  const bigHistoryPage = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordIdB}&limit=20&beforeIndex=40&compact=1`,
    headers,
  });
  assert.equal(bigHistoryPage.status, 200);
  assert.equal(bigHistoryPage.json.messages.length, 20);
  assert.equal(bigHistoryPage.json.hasMore, true);
  assert.equal(bigHistoryPage.json.totalItems, tailTotal, 'beforeIndex must share tail window coordinates');
  assert.ok(observedParseOpts[1].maxItems > 0, 'beforeIndex must NEVER pass maxItems=0');
  assert.equal(observedParseOpts[1].sliceTailItems, false);
  stats = getTranscriptCacheStats();
  assert.equal(stats.fullTranscript, 0, 'beforeIndex must NEVER pollute fullTranscriptCache');
  assert.equal(stats.timeline, 1, 'beforeIndex must reuse existing ${cid}\\0tail cache without splitting');

  // Verify worker AGY >4MB beforeIndex also preserves bounded tail cache & zero fullTranscriptCache
  const workerBigPage = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKeyB)}&threadId=${bigWorkerId}&limit=20&beforeIndex=40&compact=1`,
    headers,
  });
  assert.equal(workerBigPage.status, 200);
  assert.equal(workerBigPage.json.messages.length, 20);
  assert.equal(workerBigPage.json.hasMore, true);
  assert.equal(getTranscriptCacheStats().fullTranscript, 0);

  // POST /coordinator/send on Coord B (last 220KB has ZERO USER_INPUT): must NEVER fall back to tailBytes=0
  const bigSendRes = await callJson({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers,
    body: { coordinatorId: coordIdB, clientRequestId: 'r2-big-tail-1', message: 'Tail baseline test' },
  });
  assert.equal(bigSendRes.status, 200);
  assert.ok(observedLoadTailBytes.length >= 1);
  assert.equal(
    observedLoadTailBytes.some((tb) => !tb || tb === 0),
    false,
    `Must NEVER call loadTranscriptSteps with tailBytes=0, saw: ${JSON.stringify(observedLoadTailBytes)}`,
  );

  const bigAfterSend = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordIdB}&limit=50&compact=1`,
    headers,
  });
  assert.equal(
    bigAfterSend.json.messages.filter((m) => m.kind === 'user' && m.text === 'Tail baseline test' && m.pending).length,
    1,
  );
  writeFileSync(
    bigTxFile,
    `${JSON.stringify({ step_index: 1000, type: 'USER_INPUT', content: '<USER_REQUEST>Tail baseline test</USER_REQUEST>', created_at: new Date(mockNow).toISOString() })}\n`,
    { flag: 'a', encoding: 'utf8' },
  );
  const bigAfterFlush = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordIdB}&limit=50&compact=1`,
    headers,
  });
  const tailTestMsgs = bigAfterFlush.json.messages.filter((m) => m.kind === 'user' && m.text === 'Tail baseline test');
  assert.equal(tailTestMsgs.length, 1);
  assert.equal(Boolean(tailTestMsgs[0].pending), false);

  // 4. [thr-1085 P2-1] MCP-dispatched Codex thread sinceStamp hit uses skipEventsLoad=true (zero statSync)
  const mcpInit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${mcpCodexId}&compact=1`,
    headers,
  });
  assert.equal(mcpInit.status, 200);
  assert.equal(mcpInit.json.status, 'running');
  observedCliChecks.length = 0;

  const mcpHit = await callJson({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(scopeKey)}&threadId=${mcpCodexId}&compact=1&sinceStamp=${mcpInit.json.stamp}`,
    headers,
  });
  assert.equal(mcpHit.status, 200);
  assert.equal(mcpHit.json.unchanged, true);
  assert.equal(mcpHit.json.status, 'running');
  assert.deepEqual(observedCliChecks, [{ threadId: mcpCodexId, skipEventsLoad: true }]);

  // Also test real isCodexThreadProcessRunning with skipEventsLoad=true skips events.jsonl read/stat completely
  assert.equal(
    isCodexThreadProcessRunning(
      { threadId: 'thr-missing-events-file', codex: { turnSeq: 1, pid: process.pid } },
      { isPidAliveFn: () => true, skipEventsLoad: true },
    ),
    true,
  );
});

test('tsk-091 R3 P2: sideThreads digest in coordinator stamp + unchanged omits sideThreads (<450B even with 8 long-title threads)', async (t) => {
  const { convDir, stateDir, db, projects } = setupV1Env(t, { projectCount: 1 });
  const { scopeKey, coordId } = projects[0];
  const nowMs = Date.now();
  const coordTxDir = join(convDir, coordId, '.system_generated', 'logs');
  mkdirSync(coordTxDir, { recursive: true });
  const bigPad = 'z'.repeat(4800);
  const entries = [];
  for (let i = 0; i < 40; i++) {
    entries.push({
      step_index: i * 2,
      type: 'USER_INPUT',
      content: `<USER_REQUEST>Turn ${i}</USER_REQUEST>`,
      created_at: new Date(nowMs - (50 - i) * 1000).toISOString(),
    });
    entries.push({
      step_index: i * 2 + 1,
      type: 'PLANNER_RESPONSE',
      content: `Reply ${i}: ${bigPad}`,
      created_at: new Date(nowMs - (50 - i) * 1000 + 200).toISOString(),
    });
  }
  writeFileSync(join(coordTxDir, 'transcript.jsonl'), `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

  // Create 8 active worker threads each with a 100-byte long title (overwrite/replace thr-v1-1 + add thr-002..thr-008)
  for (let i = 1; i <= 8; i++) {
    const tid = i === 1 ? 'thr-v1-1' : `thr-long-${i}`;
    const longTitle = `Worker-${String(i).padStart(2, '0')}-` + 'X'.repeat(100 - 10);
    assert.equal(Buffer.byteLength(longTitle, 'utf8'), 100);
    upsertThreadInDb(db, {
      threadId: tid,
      localId: `thr-${String(i).padStart(3, '0')}`,
      projectSeq: i,
      workspaceKey: scopeKey,
      projectId: 'proj-v1-1',
      coordinatorId: coordId,
      conversationId: `conv-long-${i}`,
      title: longTitle,
      engine: i % 2 === 0 ? 'codex' : 'antigravity',
      runState: i === 2 ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
      archived: false,
      createdAt: new Date(nowMs - 10_000).toISOString(),
      updatedAt: new Date(nowMs + i * 100).toISOString(),
    });
  }

  let parseCalls = 0;
  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      probeLsOnline: async () => true,
      probeCoordinatorLiveState: async (cid) => ({
        conversationId: cid,
        runState: 'RUN_STATE_IDLE',
        isRunning: false,
      }),
      parseThreadTranscript: (cid, pending, opts) => {
        parseCalls += 1;
        return parseThreadTranscript(cid, pending, opts);
      },
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({
    hostName: 'R3-Host',
    origin: addr.origin,
    apiRev: 44,
    role: 'control',
  });
  const headers = {
    Authorization: `Bearer ${gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: 'R3 iOS' }).token}`,
    'X-APT-Remote-Client': 'ios',
  };

  // 1. Initial pull returns all 8 long-title sideThreads (compact schema)
  const initRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1`,
    headers,
  });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.unchanged, false);
  assert.equal(initRes.json.sideThreads.length, 8);
  assert.equal(initRes.json.sideThreads[0].title.length, 100);
  const stampA = initRes.json.stamp;

  // 2. Poll with sinceStamp=stampA -> unchanged=true, strictly omits sideThreads, < 450 bytes, > 99.7% savings!
  const hitRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stampA}`,
    headers,
  });
  assert.equal(hitRes.status, 200);
  assert.equal(hitRes.json.unchanged, true);
  assert.equal('sideThreads' in hitRes.json, false, 'unchanged: true must omit sideThreads');
  assert.ok(hitRes.rawBytes < 450, `Expected unchanged payload < 450B even with 8 long-title threads, got ${hitRes.rawBytes}`);
  assert.ok(hitRes.rawBytes < 512);
  const ratio = 1 - hitRes.rawBytes / initRes.rawBytes;
  assert.ok(ratio > 0.997, `Expected > 99.7% savings, got ${(ratio * 100).toFixed(2)}%`);
  assert.equal(parseCalls, 1);

  // 3. Mutate one worker thread status without touching transcript -> same stampA immediately misses and pushes updated sideThreads!
  updateThreadFieldsOptimistic(
    db,
    'thr-long-2',
    (cur) => ({ ...cur, runState: 'RUN_STATE_IDLE', bucket: 'waiting' }),
    { nowIso: new Date(nowMs + 5000).toISOString() },
  );
  const statusChangedMiss = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stampA}`,
    headers,
  });
  assert.equal(statusChangedMiss.status, 200);
  assert.equal(statusChangedMiss.json.unchanged, false);
  assert.notEqual(statusChangedMiss.json.stamp, stampA);
  assert.equal(statusChangedMiss.json.sideThreads.find((s) => s.threadId === 'thr-long-2')?.status, 'waiting');
  const stampB = statusChangedMiss.json.stamp;

  // 4. Subsequent poll with new stampB -> hits unchanged: true (<450B, omits sideThreads) again
  const hitAfterRes = await callJson({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=80&compact=1&sinceStamp=${stampB}`,
    headers,
  });
  assert.equal(hitAfterRes.status, 200);
  assert.equal(hitAfterRes.json.unchanged, true);
  assert.equal('sideThreads' in hitAfterRes.json, false);
  assert.ok(hitAfterRes.rawBytes < 450);
  console.error(`R3 8-long-title-threads unchanged rawBytes=${hitRes.rawBytes} vs full=${initRes.rawBytes} (${(ratio * 100).toFixed(2)}% savings)`);
});

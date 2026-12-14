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
  upsertCoordinator,
  upsertDecisionInDb,
  upsertTaskInDb,
  upsertThreadInDb,
} from '../lib/db.mjs';
import { resetLsEndpointCache } from '../lib/ls-client.mjs';
import { normalizeKey, resetCoordinatorLiveCache, resetStorePerfCaches } from '../lib/store.mjs';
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
          const text = Buffer.concat(chunks).toString('utf8');
          resolvePromise({
            status: res.statusCode,
            headers: res.headers,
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

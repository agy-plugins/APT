import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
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

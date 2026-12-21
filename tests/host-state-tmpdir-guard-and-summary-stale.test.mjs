import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { upsertCoordinator, upsertTaskInDb, upsertThreadInDb, closeStoreDb, openStoreDb, queryAllCoordinators, queryCoordinatorByConversationId, queryCoordinatorByScope, readRegistrySnapshotFromDb } from '../lib/db.mjs';
import {
  assertNoMisspelledStateDirEnv,
  getAppDataDir,
  getGeminiDir,
  isPathUnderOsTmpdir,
  resetLsEndpointCache,
} from '../lib/ls-client.mjs';
import { createRemoteGateway } from '../lib/remote/gateway.mjs';
import { normalizeKey, resetCoordinatorLiveCache, resetStorePerfCaches } from '../lib/store.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';

const REPO_ROOT = join(import.meta.dirname, '..');
const LS_CLIENT_URL = pathToFileURL(join(REPO_ROOT, 'lib', 'ls-client.mjs')).href;
const STORE_URL = pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href;
const TASKS_URL = pathToFileURL(join(REPO_ROOT, 'lib', 'tasks.mjs')).href;

function runIsolatedSubprocess(script, { tempRoot, extraEnv = {} }) {
  const env = buildTestChildEnv(
    {
      APT_FORBID_DEFAULT_HOST_STATE_DIR: '0',
      ANTIGRAVITY_GEMINI_DIR: undefined,
      ANTIGRAVITY_APP_DATA_DIR: undefined,
      ANTIGRAVITY_HOME: undefined,
      APT_STATE_DIR: undefined,
      APT_APPDATA_DIR: undefined,
      PROJECT_THREADS_STATE_DIR: undefined,
      PROJECT_THREADS_APPDATA_DIR: undefined,
      APT_ALLOW_TMPDIR_IN_HOST_STATE: undefined,
      NODE_TEST_CONTEXT: undefined,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ...extraEnv,
    },
    { tempRoot, isolateChildTmp: false },
  );
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill error
      }
    }, 15_000);
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: null, stdout, stderr, error });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code, stdout, stderr, error: null });
    });
  });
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

test('ls-client fails closed on misspelled isolation env vars without valid overrides, while allowing valid configs and non-isolation env vars', async (t) => {
  const tempRoot = makeTestTempDir('pt-misspelled-env-');
  t.after(() => removeTestTempDir(tempRoot));

  const fakeHome = join(tempRoot, 'fake-home');
  const wrongTarget = join(tempRoot, 'wrong-isolated');
  const validAppData = join(tempRoot, 'valid-appdata');
  const validGemini = join(tempRoot, 'valid-gemini');
  mkdirSync(fakeHome, { recursive: true });

  // 1. Misspelled env vars without ANTIGRAVITY_GEMINI_DIR / ANTIGRAVITY_APP_DATA_DIR must throw fail-closed
  const badKeys = [
    'ANTIGRAVITY_HOME',
    'APT_STATE_DIR',
    'PROJECT_THREADS_APPDATA_DIR',
    'PROJECT_THREADS_STATE_DIR',
    'APT_APPDATA_DIR',
    'ANTIGRAVITY_STATE_DIR',
    'ANTIGRAVITY_APPDATA_DIR',
  ];
  for (const key of badKeys) {
    assert.throws(
      () =>
        assertNoMisspelledStateDirEnv(
          { [key]: wrongTarget, APT_FORBID_DEFAULT_HOST_STATE_DIR: '1' },
          'test-case',
        ),
      (err) => err?.code === 'MISSPELLED_ISOLATION_ENV_VAR' && err.message.includes(key),
      `${key} without valid isolation var must throw MISSPELLED_ISOLATION_ENV_VAR`,
    );
    assert.throws(
      () => getAppDataDir({ [key]: wrongTarget, APT_FORBID_DEFAULT_HOST_STATE_DIR: '1' }, fakeHome),
      (err) => err?.code === 'MISSPELLED_ISOLATION_ENV_VAR',
    );
    assert.throws(
      () => getGeminiDir({ [key]: wrongTarget, APT_FORBID_DEFAULT_HOST_STATE_DIR: '1' }, fakeHome),
      (err) => err?.code === 'MISSPELLED_ISOLATION_ENV_VAR',
    );
  }

  // 2. Valid isolation overrides coexist safely even if legacy test harnesses also set APT_STATE_DIR / PROJECT_THREADS_STATE_DIR
  assert.equal(
    getAppDataDir({ ANTIGRAVITY_APP_DATA_DIR: validAppData, APT_STATE_DIR: wrongTarget }, fakeHome),
    validAppData,
  );
  assert.equal(
    getGeminiDir({ ANTIGRAVITY_GEMINI_DIR: validGemini, PROJECT_THREADS_STATE_DIR: wrongTarget }, fakeHome),
    validGemini,
  );

  // 3. Real production / non-isolation env vars never false-trigger
  assert.equal(
    getAppDataDir(
      {
        ANTIGRAVITY_USER_DATA_DIR: join(tempRoot, 'ide-user-data'),
        APT_STATE_ROOT: join(tempRoot, 'custom-root'),
        APT_PLUGIN_ROOT: REPO_ROOT,
      },
      fakeHome,
    ),
    join(fakeHome, '.gemini', 'antigravity'),
  );

  // 3b. Windows \\?\C:\... prefix normalization and real process.env case-insensitive lookup without Object.entries(process.env)
  const lsClientSrc = readFileSync(join(REPO_ROOT, 'lib', 'ls-client.mjs'), 'utf8');
  const lsClientNoComments = lsClientSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.match(lsClientNoComments, /env !== process\.env && process\.platform === 'win32'/);
  assert.doesNotMatch(lsClientNoComments, /Object\.(?:entries|keys)\(process\.env\)/);
  assert.doesNotMatch(lsClientNoComments, /assertNoMisspelledStateDirEnv[\s\S]{0,120}getAppDataDir\(/);
  if (process.platform === 'win32') {
    assert.equal(
      getAppDataDir({ antigravity_app_data_dir: validAppData }, fakeHome),
      validAppData,
      'Custom mock env objects on win32 still resolve case-insensitively',
    );
  }

  // 4. Guarded mode (APT_FORBID_DEFAULT_HOST_STATE_DIR=1): getStateDir() fails closed and leaves fakeHome untouched
  const subGuarded = await runIsolatedSubprocess(
    `
    import { getStateDir } from ${JSON.stringify(LS_CLIENT_URL)};
    try {
      getStateDir();
      process.exit(0);
    } catch (err) {
      console.error(err.code + ': ' + err.message);
      process.exit(2);
    }
    `,
    {
      tempRoot,
      extraEnv: {
        APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        ANTIGRAVITY_HOME: wrongTarget,
      },
    },
  );
  assert.equal(subGuarded.exitCode, 2);
  assert.match(subGuarded.stderr, /MISSPELLED_ISOLATION_ENV_VAR/);
  assert.match(subGuarded.stderr, /ANTIGRAVITY_HOME/);
  assert.equal(existsSync(join(fakeHome, '.gemini')), false, 'Must not touch default host .gemini dir');

  // 5. Production mode (NODE_TEST_CONTEXT cleared + APT_FORBID_DEFAULT_HOST_STATE_DIR=0) with ANTIGRAVITY_HOME:
  //    MUST NOT throw and must warn at most ONCE to stderr while falling back cleanly.
  const subProd = await runIsolatedSubprocess(
    `
    import assert from 'node:assert/strict';
    import { getAppDataDir, getGeminiDir, getStateDir } from ${JSON.stringify(LS_CLIENT_URL)};
    const d1 = getAppDataDir();
    const d2 = getGeminiDir();
    const s1 = getStateDir();
    const s2 = getStateDir();
    assert.equal(s1, s2);
    process.stdout.write(JSON.stringify({ d1, d2, s1 }));
    `,
    {
      tempRoot,
      extraEnv: {
        APT_FORBID_DEFAULT_HOST_STATE_DIR: '0',
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        ANTIGRAVITY_HOME: wrongTarget,
      },
    },
  );
  assert.equal(subProd.exitCode, 0, `Production startup must not abort; stderr=${subProd.stderr}`);
  const prodOut = JSON.parse(subProd.stdout);
  assert.equal(prodOut.s1, join(fakeHome, '.gemini', 'antigravity', 'apt'));
  const warnMatches = subProd.stderr.match(/MISSPELLED_ISOLATION_ENV_VAR/g) || [];
  assert.equal(warnMatches.length, 1, `Expected 1 deduplicated warning, got: ${subProd.stderr}`);
  rmSync(join(fakeHome, '.gemini'), { recursive: true, force: true });
});

test('initCoordinator, dispatchThread, and manageTasks refuse os.tmpdir() workspaces on default host state dir unless opted in or isolated', async (t) => {
  const tempRoot = makeTestTempDir('pt-tmpdir-write-guard-');
  t.after(() => removeTestTempDir(tempRoot));

  const fakeHome = join(tempRoot, 'fake-home');
  const simTmp = join(tempRoot, 'sim-sys-tmp');
  const tmpRepo = join(simTmp, 'diag-l2', 'repo');
  const siblingNonTmp = join(tempRoot, 'sim-sys-tmp-sibling', 'repo');
  const isoGemini = join(tempRoot, 'iso-gemini');
  const isoAppData = join(isoGemini, 'antigravity');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(tmpRepo, { recursive: true });
  mkdirSync(siblingNonTmp, { recursive: true });
  mkdirSync(join(isoGemini, 'config'), { recursive: true });
  const tmpChecklistFile = join(tmpRepo, 'checklist.md');
  writeFileSync(tmpChecklistFile, '# Checklist\n- [ ] Temp item 1\n', 'utf8');

  const fakeHostDb = join(fakeHome, '.gemini', 'antigravity', 'apt', 'apt.db');

  // Start a lightweight mock LS server so opt-in & isolated dispatchThread can complete cleanly
  let lsConvSeq = 0;
  const mockLs = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const p = String(req.url || '').split('?')[0];
      res.setHeader('Content-Type', 'application/json');
      if (p.endsWith('/GetCascadeModelConfigData')) {
        res.end(
          JSON.stringify({
            clientModelConfigs: [
              { label: 'Gemini 3 Flash', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M18' } },
            ],
          }),
        );
        return;
      }
      if (p.endsWith('/CreateConversation')) {
        lsConvSeq += 1;
        res.end(JSON.stringify({ conversation: { id: `conv-mock-${lsConvSeq}` } }));
        return;
      }
      if (p.endsWith('/GetConversation')) {
        res.end(
          JSON.stringify({
            conversation: {
              id: 'conv-host-rebind-01',
              annotations: { title: 'Rebind Target', tags: [] },
              metadata: { projectId: '', environmentId: '' },
            },
          }),
        );
        return;
      }
      if (p.endsWith('/GetAllCascadeTrajectories')) {
        res.end(JSON.stringify({ trajectorySummaries: {} }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolvePromise) => mockLs.listen(0, '127.0.0.1', resolvePromise));
  t.after(() => mockLs.close());
  const lsAddr = `127.0.0.1:${mockLs.address().port}`;

  // 1. Pure path helper boundary checks (including Windows \\?\C:\... extended drive prefix & cache reset)
  assert.equal(isPathUnderOsTmpdir(tmpRepo, simTmp), true);
  assert.equal(isPathUnderOsTmpdir(simTmp, simTmp), true);
  assert.equal(isPathUnderOsTmpdir(pathToFileURL(tmpRepo).href, simTmp), true);
  if (process.platform === 'win32') {
    assert.equal(isPathUnderOsTmpdir(`\\\\?\\${tmpRepo}`, simTmp), true);
    assert.equal(isPathUnderOsTmpdir(`\\\\?\\${siblingNonTmp}`, simTmp), false);
  }
  assert.equal(isPathUnderOsTmpdir(siblingNonTmp, simTmp), false);
  assert.equal(isPathUnderOsTmpdir('project:11111111-2222-3333-4444-555555555555', simTmp), false);
  assert.equal(isPathUnderOsTmpdir('conv:11111111-2222-3333-4444-555555555555', simTmp), false);

  // 2. Default host state dir + os.tmpdir() workspace -> blocked across initCoordinator, rebindCoordinator, dispatchThread, manageTasks, executeTaskAction
  const blockScript = `
    import assert from 'node:assert/strict';
    import { pathToFileURL } from 'node:url';
    import { dispatchThread, executeTaskAction, executeTaskDossierAction, executeTaskTodosAction, initCoordinator, manageTasks, rebindCoordinator } from ${JSON.stringify(STORE_URL)};

    const tmpRepo = ${JSON.stringify(tmpRepo)};
    const tmpChecklistFile = ${JSON.stringify(tmpChecklistFile)};
    const checks = [
      ['initCoordinator', () => initCoordinator({ workspacePath: tmpRepo, conversationId: 'conv-host-block-01' })],
      ['initCoordinator(file://)', () => initCoordinator({ workspacePath: pathToFileURL(tmpRepo).href, conversationId: 'conv-host-block-02' })],
      ['rebindCoordinator', () => rebindCoordinator({ workspacePath: tmpRepo, newCoordinatorId: 'conv-host-rebind-01' })],
      ['dispatchThread', () => dispatchThread({ workspacePath: tmpRepo, coordinatorId: 'conv-host-block-01', title: 'W1', taskPrompt: 'Test prompt', createWorktree: false })],
      ['manageTasks(create)', () => manageTasks({ action: 'create', workspacePath: tmpRepo, title: 'Diag Task' })],
      ['executeTaskAction(task_create)', () => executeTaskAction({ action: 'task_create', workspacePath: tmpRepo, title: 'Diag Task' })],
      ['executeTaskDossierAction(add_todo)', () => executeTaskDossierAction({ action: 'add_todo', workspacePath: tmpRepo, taskId: 'tsk-001', text: 'bad' })],
      ['executeTaskTodosAction(mount_checklist_doc)', () => executeTaskTodosAction({ action: 'mount_checklist_doc', workspacePath: tmpRepo, filePath: tmpChecklistFile })],
    ];
    for (const [label, fn] of checks) {
      await assert.rejects(
        fn,
        (err) => err?.code === 'TMPDIR_WORKSPACE_IN_HOST_STATE_FORBIDDEN',
        label + ' must reject with TMPDIR_WORKSPACE_IN_HOST_STATE_FORBIDDEN',
      );
    }
    process.stdout.write('BLOCKED_ALL_OK\\n');
  `;
  const blockedRes = await runIsolatedSubprocess(blockScript, {
    tempRoot,
    extraEnv: {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      TEMP: simTmp,
      TMP: simTmp,
      TMPDIR: simTmp,
      ANTIGRAVITY_LS_ADDRESS: lsAddr,
    },
  });
  assert.equal(blockedRes.exitCode, 0, `stderr=${blockedRes.stderr}`);
  assert.match(blockedRes.stdout, /BLOCKED_ALL_OK/);
  assert.equal(existsSync(fakeHostDb), false, 'Blocked tmpdir writes must not create default host apt.db');

  // 3. Opt-in escape APT_ALLOW_TMPDIR_IN_HOST_STATE=1 allows writing into host state dir (incl. task, dossier todo, checklist mount, rebind)
  const optInScript = `
    import assert from 'node:assert/strict';
    import { closeStoreDb } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'db.mjs')).href)};
    import { dispatchThread, executeTaskDossierAction, executeTaskTodosAction, initCoordinator, manageTasks, rebindCoordinator } from ${JSON.stringify(STORE_URL)};

    const tmpRepo = ${JSON.stringify(tmpRepo)};
    const tmpChecklistFile = ${JSON.stringify(tmpChecklistFile)};
    const coord = await initCoordinator({ workspacePath: tmpRepo, conversationId: 'conv-host-optin-01' });
    assert.equal(coord.conversationId, 'conv-host-optin-01');
    const created = await manageTasks({ action: 'create', workspacePath: tmpRepo, coordinatorId: 'conv-host-optin-01', title: 'OptIn Task' });
    assert.equal(created.ok, true);
    const todoAdded = await executeTaskDossierAction({
      action: 'add_todo',
      workspacePath: tmpRepo,
      coordinatorId: 'conv-host-optin-01',
      taskId: 'tsk-001',
      text: 'Cleanup target todo',
    });
    assert.equal(todoAdded.ok, true);
    const mounted = await executeTaskTodosAction({
      action: 'mount_checklist_doc',
      workspacePath: tmpRepo,
      coordinatorId: 'conv-host-optin-01',
      filePath: tmpChecklistFile,
    });
    assert.equal(mounted.ok, true);
    const thr = await dispatchThread({
      workspacePath: tmpRepo,
      coordinatorId: 'conv-host-optin-01',
      title: 'OptIn Worker',
      taskPrompt: 'Run task',
      createWorktree: false,
      engine: 'antigravity',
    });
    assert.ok(thr.threadId);
    const linked = await manageTasks({
      action: 'link_thread',
      workspacePath: tmpRepo,
      coordinatorId: 'conv-host-optin-01',
      taskId: 'tsk-001',
      threadId: thr.threadId,
    });
    assert.equal(linked.ok, true);
    const rebound = await rebindCoordinator({
      workspacePath: tmpRepo,
      coordinatorId: 'conv-host-optin-01',
      newCoordinatorId: 'conv-host-rebind-01',
    });
    assert.equal(rebound.coordinatorId, 'conv-host-rebind-01');
    closeStoreDb();
    process.stdout.write('OPTIN_OK\\n');
  `;
  const optInRes = await runIsolatedSubprocess(optInScript, {
    tempRoot,
    extraEnv: {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      TEMP: simTmp,
      TMP: simTmp,
      TMPDIR: simTmp,
      APT_ALLOW_TMPDIR_IN_HOST_STATE: '1',
      ANTIGRAVITY_LS_ADDRESS: lsAddr,
      ANTIGRAVITY_CSRF_TOKEN: 'mock-csrf',
    },
  });
  assert.equal(optInRes.exitCode, 0, `stderr=${optInRes.stderr}`);
  assert.match(optInRes.stdout, /OPTIN_OK/);
  assert.equal(existsSync(fakeHostDb), true);

  // 3b. Without APT_ALLOW_TMPDIR_IN_HOST_STATE, cleanup/archive/complete/unlink/delete_todo/unmount_checklist_doc on historical Temp scope STILL SUCCEED,
  //     while create / add_todo / reopen / mount_checklist_doc remain blocked!
  const cleanupOnHostScript = `
    import assert from 'node:assert/strict';
    import { closeStoreDb } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'db.mjs')).href)};
    import { executeTaskAction, executeTaskDossierAction, executeTaskTodosAction, manageTasks } from ${JSON.stringify(STORE_URL)};

    const tmpRepo = ${JSON.stringify(tmpRepo)};
    const tmpChecklistFile = ${JSON.stringify(tmpChecklistFile)};
    const coordId = 'conv-host-rebind-01';

    const unmountRes = await executeTaskTodosAction({
      action: 'unmount_checklist_doc',
      workspacePath: tmpRepo,
      coordinatorId: coordId,
      filePath: tmpChecklistFile,
    });
    assert.equal(unmountRes.ok, true);

    await assert.rejects(
      () => executeTaskTodosAction({ action: 'mount_checklist_doc', workspacePath: tmpRepo, coordinatorId: coordId, filePath: tmpChecklistFile }),
      (err) => err?.code === 'TMPDIR_WORKSPACE_IN_HOST_STATE_FORBIDDEN',
    );

    const delTodo = await executeTaskDossierAction({
      action: 'delete_todo',
      workspacePath: tmpRepo,
      coordinatorId: coordId,
      taskId: 'tsk-001',
      todoIndex: 0,
    });
    assert.equal(delTodo.ok, true);

    const unlinkRes = await manageTasks({
      action: 'unlink_thread',
      workspacePath: tmpRepo,
      coordinatorId: coordId,
      taskId: 'tsk-001',
      threadId: 'thr-001',
    });
    assert.equal(unlinkRes.ok, true);

    const archRes = await executeTaskAction({
      action: 'task_archive',
      workspacePath: tmpRepo,
      coordinatorId: coordId,
      taskId: 'tsk-001',
    });
    assert.equal(archRes.ok, true);
    assert.equal(archRes.task.status, 'archived');

    await assert.rejects(
      () => executeTaskAction({ action: 'task_reopen', workspacePath: tmpRepo, coordinatorId: coordId, taskId: 'tsk-001' }),
      (err) => err?.code === 'TMPDIR_WORKSPACE_IN_HOST_STATE_FORBIDDEN',
    );
    await assert.rejects(
      () => manageTasks({ action: 'create', workspacePath: tmpRepo, coordinatorId: coordId, title: 'Blocked Create' }),
      (err) => err?.code === 'TMPDIR_WORKSPACE_IN_HOST_STATE_FORBIDDEN',
    );
    closeStoreDb();
    process.stdout.write('CLEANUP_ALLOW_OK\\n');
  `;
  const cleanupRes = await runIsolatedSubprocess(cleanupOnHostScript, {
    tempRoot,
    extraEnv: {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      TEMP: simTmp,
      TMP: simTmp,
      TMPDIR: simTmp,
      ANTIGRAVITY_LS_ADDRESS: lsAddr,
    },
  });
  assert.equal(cleanupRes.exitCode, 0, `stderr=${cleanupRes.stderr}`);
  assert.match(cleanupRes.stdout, /CLEANUP_ALLOW_OK/);

  // Clean fakeHostDb before next check
  rmSync(join(fakeHome, '.gemini'), { recursive: true, force: true });

  // 4. Isolated stateDir (ANTIGRAVITY_GEMINI_DIR + ANTIGRAVITY_APP_DATA_DIR) allows os.tmpdir() workspace even without APT_ALLOW_TMPDIR_IN_HOST_STATE
  const isolatedRes = await runIsolatedSubprocess(optInScript, {
    tempRoot,
    extraEnv: {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      TEMP: simTmp,
      TMP: simTmp,
      TMPDIR: simTmp,
      APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
      ANTIGRAVITY_GEMINI_DIR: isoGemini,
      ANTIGRAVITY_APP_DATA_DIR: isoAppData,
      ANTIGRAVITY_LS_ADDRESS: lsAddr,
      ANTIGRAVITY_CSRF_TOKEN: 'mock-csrf',
    },
  });
  assert.equal(isolatedRes.exitCode, 0, `stderr=${isolatedRes.stderr}`);
  assert.match(isolatedRes.stdout, /OPTIN_OK/);
  assert.equal(existsSync(fakeHostDb), false, 'Isolated test must not create default host apt.db');
  assert.equal(existsSync(join(isoAppData, 'apt', 'apt.db')), true);
});

test('db hydrateCoordinatorRow protects primary key from _aptOmitCoordFields stripping and never records key as omitted', (t) => {
  const tempRoot = makeTestTempDir('pt-db-key-protect-');
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const prev = {
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
  };
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;

  t.after(() => {
    closeStoreDb();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  const db = openStoreDb(stateDir);
  const ghostWs = join(tempRoot, 'ghost-repo');
  const scopeKey = normalizeKey(ghostWs);
  const now = new Date().toISOString();

  upsertCoordinator(db, scopeKey, {
    key: scopeKey,
    conversationId: 'conv-ghost-key-01',
    projectId: '',
    projectName: 'TempRepo',
    workspacePath: ghostWs,
    repoRoot: ghostWs,
    defaultBranch: 'main',
    title: '[Coordinator] Coord',
    createdAt: now,
    updatedAt: now,
  });

  // Simulate legacy corrupted extra_json with `_aptOmitCoordFields: ["key", "projectName"]`
  const curRow = db.prepare('SELECT extra_json FROM coordinators WHERE scope_key = ?').get(scopeKey);
  const meta = JSON.parse(curRow.extra_json || '{}');
  meta._aptOmitCoordFields = ['key', 'projectName'];
  db.prepare('UPDATE coordinators SET extra_json = ? WHERE scope_key = ?').run(JSON.stringify(meta), scopeKey);

  const thrSeedRes = upsertThreadInDb(db, {
    threadId: 'thr-ghost-run-01',
    localId: 'thr-001',
    displayId: 'thr-001',
    projectSeq: 1,
    workspaceKey: scopeKey,
    workspacePath: ghostWs,
    repoRoot: ghostWs,
    coordinatorId: 'conv-ghost-key-01',
    conversationId: 'conv-thr-ghost-01',
    title: 'Ghost Worker',
    taskPrompt: 'Prompt',
    archived: false,
    runState: 'RUN_STATE_RUNNING',
    createdAt: now,
    updatedAt: now,
  });
  assert.equal(thrSeedRes.ok, true);

  const allCoords = queryAllCoordinators(db);
  assert.equal(allCoords[scopeKey]?.key, scopeKey, 'queryAllCoordinators must preserve c.key');
  assert.equal('projectName' in allCoords[scopeKey], false, 'Non-key omitted field may still be omitted');

  const byScope = queryCoordinatorByScope(db, scopeKey);
  assert.equal(byScope?.key, scopeKey, 'queryCoordinatorByScope must preserve c.key');

  const byConv = queryCoordinatorByConversationId(db, 'conv-ghost-key-01');
  assert.equal(byConv?.coordinator?.key, scopeKey, 'queryCoordinatorByConversationId must preserve c.key');

  const snap = readRegistrySnapshotFromDb(db);
  assert.equal(snap.coordinators[scopeKey]?.key, scopeKey, 'readRegistrySnapshotFromDb must preserve c.key');

  // Verify upsertCoordinator without `.key` on input object never writes `'key'` into `_aptOmitCoordFields`
  const cleanWs = join(tempRoot, 'clean-repo');
  const cleanKey = normalizeKey(cleanWs);
  upsertCoordinator(db, cleanKey, {
    conversationId: 'conv-clean-nokey-01',
    workspacePath: cleanWs,
    repoRoot: cleanWs,
    title: '[Coordinator] Clean',
    createdAt: now,
    updatedAt: now,
  });
  assert.equal(thrSeedRes.ok, true);
  const cleanRow = db.prepare('SELECT extra_json FROM coordinators WHERE scope_key = ?').get(cleanKey);
  const cleanMeta = JSON.parse(cleanRow.extra_json || '{}');
  const omitList = Array.isArray(cleanMeta._aptOmitCoordFields) ? cleanMeta._aptOmitCoordFields : [];
  assert.equal(omitList.includes('key'), false, 'collectCoordinatorOmittedFields must never emit key');
  assert.equal(queryCoordinatorByScope(db, cleanKey)?.key, cleanKey);
});

test('/_r/api/v1/summary & /_r/api/v1/projects expose workspaceExists & stale accurately without deleting DB records', async (t) => {
  const tempRoot = makeTestTempDir('pt-summary-stale-');
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const simTmpDir = join(tempRoot, 'sim-os-tmp');
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(simTmpDir, { recursive: true });

  const healthyRepo = join(tempRoot, 'healthy-repo');
  const tmpExistingRepo = join(simTmpDir, 'diag-l2', 'repo');
  const tmpMissingRepo = join(simTmpDir, 'pt-verify-r2b', 'repo');
  const tmpStrippedKeyRepo = join(simTmpDir, 'apt-rev-e2e', 'repo');
  const missingRealRepo = join(tempRoot, 'unmounted-drive-repo');
  mkdirSync(healthyRepo, { recursive: true });
  mkdirSync(tmpExistingRepo, { recursive: true });

  const prev = {
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    TMPDIR: process.env.TMPDIR,
  };
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  process.env.TEMP = simTmpDir;
  process.env.TMP = simTmpDir;
  process.env.TMPDIR = simTmpDir;
  resetLsEndpointCache();
  resetStorePerfCaches();
  resetCoordinatorLiveCache();

  t.after(() => {
    closeStoreDb();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetLsEndpointCache();
    resetStorePerfCaches();
    resetCoordinatorLiveCache();
    removeTestTempDir(tempRoot);
  });

  // Verify os.tmpdir() reflects simTmpDir in this test process
  assert.equal(normalizeKey(tmpdir()), normalizeKey(simTmpDir));

  const db = openStoreDb(stateDir);
  const baseTs = Date.now() - 30_000;
  const seedCoord = (idx, { key, coordId, projectId = '', projectName = '', workspacePath = '', repoRoot = '' }) => {
    const ts = new Date(baseTs + idx * 1000).toISOString();
    upsertCoordinator(db, key, {
      key,
      conversationId: coordId,
      projectId,
      projectName,
      workspacePath,
      repoRoot,
      defaultBranch: 'main',
      title: `[Coordinator] ${projectName || 'Coord'}`,
      boundAt: ts,
      createdAt: ts,
      updatedAt: ts,
    });
  };

  const healthyKey = normalizeKey(healthyRepo);
  const tmpExistKey = normalizeKey(tmpExistingRepo);
  const tmpMissingKey = normalizeKey(tmpMissingRepo);
  const tmpStrippedKey = normalizeKey(tmpStrippedKeyRepo);
  const missingRealKey = normalizeKey(missingRealRepo);
  const projOnlyKey = 'project:36f40df5-57ab-48a3-b684-e6d3b968f514';
  const convOnlyKey = 'conv:23b851d5-4c9a-4f2f-8111-bd15dd2dce6b';

  seedCoord(7, { key: healthyKey, coordId: 'c-healthy', projectName: 'APT', workspacePath: healthyRepo, repoRoot: healthyRepo });
  seedCoord(6, { key: tmpExistKey, coordId: 'c-tmp-exist', workspacePath: tmpExistingRepo, repoRoot: tmpExistingRepo });
  seedCoord(5, { key: tmpMissingKey, coordId: 'c-tmp-miss', workspacePath: tmpMissingRepo, repoRoot: tmpMissingRepo });
  seedCoord(4, { key: tmpStrippedKey, coordId: 'c-tmp-strip', workspacePath: tmpStrippedKeyRepo, repoRoot: tmpStrippedKeyRepo });
  seedCoord(3, { key: missingRealKey, coordId: 'c-real-miss', projectName: 'Unmounted', workspacePath: missingRealRepo, repoRoot: missingRealRepo });
  seedCoord(2, { key: projOnlyKey, coordId: 'c-proj-only', projectId: '36f40df5-57ab-48a3-b684-e6d3b968f514', projectName: 'Home' });
  seedCoord(1, { key: convOnlyKey, coordId: 'c-conv-only', projectName: 'Standalone Session' });

  // Inject legacy `_aptOmitCoordFields: ["key"]` on tmpStrippedKey + active RUN_STATE_RUNNING thread
  db.prepare('UPDATE coordinators SET extra_json = ? WHERE scope_key = ?').run(
    JSON.stringify({ _aptOmitCoordFields: ['key'] }),
    tmpStrippedKey,
  );
  const ghostSeedRes = upsertThreadInDb(db, {
    threadId: 'thr-legacy-ghost-1',
    localId: 'thr-001',
    displayId: 'thr-001',
    projectSeq: 1,
    workspaceKey: tmpStrippedKey,
    workspacePath: tmpStrippedKeyRepo,
    repoRoot: tmpStrippedKeyRepo,
    coordinatorId: 'c-tmp-strip',
    conversationId: 'conv-legacy-ghost-thr-1',
    title: 'Stuck Ghost Thread',
    taskPrompt: 'Legacy',
    archived: false,
    runState: 'RUN_STATE_RUNNING',
    createdAt: new Date(baseTs).toISOString(),
    updatedAt: new Date(baseTs).toISOString(),
  });
  assert.equal(ghostSeedRes.ok, true);

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      probeLsOnline: async () => false,
      probeCoordinatorLiveState: async () => null,
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({
    hostName: 'Test-Host',
    origin: addr.origin,
    apiRev: 45,
    role: 'control',
  });
  const token = gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: 'iOS App' }).token;
  const authHeaders = { Authorization: `Bearer ${token}`, 'X-APT-Remote-Client': 'ios' };

  const summary = await callJson({ port: addr.port, path: '/_r/api/v1/summary', headers: authHeaders });
  assert.equal(summary.status, 200);
  assert.equal(summary.json.projectCount, 7, 'Legacy key-stripped coordinator must remain visible in /summary');
  assert.equal(summary.json.projects.length, 7);

  const projectsRes = await callJson({ port: addr.port, path: '/_r/api/v1/projects', headers: authHeaders });
  assert.equal(projectsRes.status, 200);
  assert.equal(projectsRes.json.projects.length, 7);

  for (const payload of [summary.json.projects, projectsRes.json.projects]) {
    const byKey = new Map(payload.map((p) => [p.scopeKey, p]));

    assert.equal(byKey.get(healthyKey).workspaceExists, true);
    assert.equal(byKey.get(healthyKey).stale, false);

    assert.equal(byKey.get(tmpExistKey).workspaceExists, true);
    assert.equal(byKey.get(tmpExistKey).stale, true);

    assert.equal(byKey.get(tmpMissingKey).workspaceExists, false);
    assert.equal(byKey.get(tmpMissingKey).stale, true);

    assert.equal(byKey.get(tmpStrippedKey).workspaceExists, false);
    assert.equal(byKey.get(tmpStrippedKey).stale, true);
    assert.equal(byKey.get(tmpStrippedKey).runningThreadCount, 1);

    assert.equal(byKey.get(missingRealKey).workspaceExists, false);
    assert.equal(byKey.get(missingRealKey).stale, true);

    assert.equal(byKey.get(projOnlyKey).workspaceExists, true);
    assert.equal(byKey.get(projOnlyKey).stale, false);

    assert.equal(byKey.get(convOnlyKey).workspaceExists, true);
    assert.equal(byKey.get(convOnlyKey).stale, false);
  }

  // Verify read endpoints never silently delete DB rows
  assert.equal(Object.keys(queryAllCoordinators(db)).length, 7);
});

test('/_r/api/v1/summary & /_r/api/v1/projects async health probe supports TTL caching, single-flight, slow-drive timeout fallback, zero ghost realpath, and UNC/device safety', async (t) => {
  const tempRoot = makeTestTempDir('pt-summary-async-cache-');
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const simTmpDir = join(tempRoot, 'sim-os-tmp');
  const healthyRepo = join(tempRoot, 'healthy-async-repo');
  const missingGhostRepo = join(simTmpDir, 'ghost-deleted', 'repo');
  const slowMappedRepo = 'Z:\\offline-mapped\\slow-repo';
  const uncRepo = '\\\\unc-host\\share\\repo';
  const devRepo = '\\\\.\\pipe\\apt-dev-pipe';

  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(simTmpDir, { recursive: true });
  mkdirSync(healthyRepo, { recursive: true });

  const prev = {
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    TMPDIR: process.env.TMPDIR,
  };
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  process.env.TEMP = simTmpDir;
  process.env.TMP = simTmpDir;
  process.env.TMPDIR = simTmpDir;
  resetLsEndpointCache();
  resetStorePerfCaches();
  resetCoordinatorLiveCache();

  t.after(() => {
    closeStoreDb();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetLsEndpointCache();
    resetStorePerfCaches();
    resetCoordinatorLiveCache();
    removeTestTempDir(tempRoot);
  });

  const db = openStoreDb(stateDir);
  const ts = new Date(Date.now() - 5000).toISOString();
  const seed = (key, coordId, workspacePath) => {
    upsertCoordinator(db, key, {
      key,
      conversationId: coordId,
      projectName: coordId,
      workspacePath,
      repoRoot: workspacePath,
      defaultBranch: 'main',
      title: `[Coordinator] ${coordId}`,
      boundAt: ts,
      createdAt: ts,
      updatedAt: ts,
    });
  };
  const healthyKey = normalizeKey(healthyRepo);
  const ghostKey = normalizeKey(missingGhostRepo);
  const slowKey = normalizeKey(slowMappedRepo);
  seed(healthyKey, 'c-async-healthy', healthyRepo);
  seed(ghostKey, 'c-async-ghost', missingGhostRepo);
  seed(slowKey, 'c-async-slow', slowMappedRepo);
  seed(uncRepo, 'c-async-unc', uncRepo);
  seed(devRepo, 'c-async-dev', devRepo);

  // Seed unarchived active tasks with roadmapSummary on slow/ghost/UNC/device scopes
  // to assert zero sync lstatSync and accurate in-memory openTodoCount fallback.
  const seedActiveTask = (taskKey, scopeKey, coordId, total, done) => {
    upsertTaskInDb(db, taskKey, {
      taskKey,
      id: 'tsk-001',
      localId: 'tsk-001',
      projectSeq: 1,
      workspaceKey: scopeKey,
      coordinatorId: coordId,
      title: `Task ${coordId}`,
      status: 'active',
      roadmapSummary: { total, done },
      createdAt: ts,
      updatedAt: ts,
      statusUpdatedAt: ts,
    });
  };
  seedActiveTask('tsk-async-slow-1', slowKey, 'c-async-slow', 5, 2);
  seedActiveTask('tsk-async-ghost-1', ghostKey, 'c-async-ghost', 4, 1);
  seedActiveTask('tsk-async-unc-1', uncRepo, 'c-async-unc', 3, 0);
  seedActiveTask('tsk-async-dev-1', devRepo, 'c-async-dev', 2, 1);

  const statCounts = new Map();
  const realpathCounts = new Map();
  let releaseSlowStat = null;
  let slowShouldRejectMissing = true;
  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      probeLsOnline: async () => false,
      probeCoordinatorLiveState: async () => null,
      workspaceHealthTtlMs: 10_000,
      workspaceHealthTimeoutMs: 120,
      workspaceStat: async (p) => {
        const k = normalizeKey(p);
        statCounts.set(k, (statCounts.get(k) || 0) + 1);
        if (k === slowKey) {
          await new Promise((resolvePromise) => {
            releaseSlowStat = resolvePromise;
            const timer = setTimeout(resolvePromise, 2000);
            if (typeof timer.unref === 'function') timer.unref();
          });
          if (slowShouldRejectMissing) {
            const err = new Error('ENOENT');
            err.code = 'ENOENT';
            throw err;
          }
          return { isDirectory: () => true };
        }
        if (k === healthyKey) return { isDirectory: () => true };
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
      workspaceRealpath: async (p) => {
        const k = normalizeKey(p);
        realpathCounts.set(k, (realpathCounts.get(k) || 0) + 1);
        return p;
      },
    },
  });
  const addr = await gateway.start();
  t.after(() => {
    if (releaseSlowStat) releaseSlowStat();
    return gateway.stop();
  });

  const pair = gateway.authStore.createPairingSession({
    hostName: 'Async-Host',
    origin: addr.origin,
    apiRev: 45,
    role: 'control',
  });
  const token = gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: 'iOS App' }).token;
  const authHeaders = { Authorization: `Bearer ${token}`, 'X-APT-Remote-Client': 'ios' };

  // Concurrent burst on cold cache -> Single-Flight coalescing + slow drive bounded by 120ms timeout (<< 2000ms)
  const startedAt = Date.now();
  const [rSummary, rProjects] = await Promise.all([
    callJson({ port: addr.port, path: '/_r/api/v1/summary', headers: authHeaders }),
    callJson({ port: addr.port, path: '/_r/api/v1/projects', headers: authHeaders }),
  ]);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(rSummary.status, 200);
  assert.equal(rProjects.status, 200);
  assert.ok(elapsedMs < 1000, `Slow mapped drive probe must time out quickly, took ${elapsedMs}ms`);

  // Check Single-Flight: each probeable path had stat called AT MOST ONCE across concurrent /summary + /projects
  assert.equal(statCounts.get(healthyKey), 1);
  assert.equal(statCounts.get(ghostKey), 1);
  assert.equal(statCounts.get(slowKey), 1);
  // Missing ghost dir must trigger ZERO realpath calls; UNC/device paths must trigger ZERO stat/realpath calls
  assert.equal(realpathCounts.get(ghostKey) || 0, 0);
  assert.equal(statCounts.get(normalizeKey(uncRepo)) || 0, 0);
  assert.equal(statCounts.get(normalizeKey(devRepo)) || 0, 0);

  const byKey = new Map(rSummary.json.projects.map((p) => [p.scopeKey, p]));
  assert.deepEqual(
    {
      workspaceExists: byKey.get(healthyKey).workspaceExists,
      stale: byKey.get(healthyKey).stale,
      probeTimedOut: byKey.get(healthyKey).probeTimedOut,
    },
    { workspaceExists: true, stale: false, probeTimedOut: false },
  );
  assert.deepEqual(
    {
      workspaceExists: byKey.get(ghostKey).workspaceExists,
      stale: byKey.get(ghostKey).stale,
      probeTimedOut: byKey.get(ghostKey).probeTimedOut,
      openTodoCount: byKey.get(ghostKey).openTodoCount,
    },
    { workspaceExists: false, stale: true, probeTimedOut: false, openTodoCount: 3 },
  );
  // Slow drive timeout returns conservative { workspaceExists: true, stale: false, probeTimedOut: true } + memory openTodoCount
  assert.deepEqual(
    {
      workspaceExists: byKey.get(slowKey).workspaceExists,
      stale: byKey.get(slowKey).stale,
      probeTimedOut: byKey.get(slowKey).probeTimedOut,
      openTodoCount: byKey.get(slowKey).openTodoCount,
    },
    { workspaceExists: true, stale: false, probeTimedOut: true, openTodoCount: 3 },
  );
  assert.deepEqual(
    {
      workspaceExists: byKey.get(uncRepo).workspaceExists,
      stale: byKey.get(uncRepo).stale,
      openTodoCount: byKey.get(uncRepo).openTodoCount,
    },
    { workspaceExists: false, stale: true, openTodoCount: 3 },
  );
  assert.deepEqual(
    {
      workspaceExists: byKey.get(devRepo).workspaceExists,
      stale: byKey.get(devRepo).stale,
      openTodoCount: byKey.get(devRepo).openTodoCount,
    },
    { workspaceExists: false, stale: true, openTodoCount: 1 },
  );

  // While slow stat is still in-flight, another poll hits inFlight immediately with ZERO new stat calls
  const midPoll = await callJson({ port: addr.port, path: '/_r/api/v1/summary', headers: authHeaders });
  assert.equal(midPoll.status, 200);
  assert.equal(statCounts.get(slowKey), 1);
  assert.equal(new Map(midPoll.json.projects.map((p) => [p.scopeKey, p])).get(slowKey).probeTimedOut, true);

  // Release slow rawProbe (resolving as ENOENT missing): rawProbe backfills 12s LRU cache asynchronously
  assert.ok(releaseSlowStat, 'releaseSlowStat must be set');
  releaseSlowStat();
  await new Promise((r) => setTimeout(r, 30));

  const backfilledSummary = await callJson({ port: addr.port, path: '/_r/api/v1/summary', headers: authHeaders });
  assert.equal(backfilledSummary.status, 200);
  assert.equal(statCounts.get(healthyKey), 1);
  assert.equal(statCounts.get(ghostKey), 1);
  assert.equal(statCounts.get(slowKey), 1, 'Backfilled slow probe must hit 12s cache without re-probing');
  const slowAfter = new Map(backfilledSummary.json.projects.map((p) => [p.scopeKey, p])).get(slowKey);
  assert.deepEqual(
    { workspaceExists: slowAfter.workspaceExists, stale: slowAfter.stale, probeTimedOut: slowAfter.probeTimedOut },
    { workspaceExists: false, stale: true, probeTimedOut: false },
  );

  // Subprocess proof with node:module register() spy on node:fs for lib/tasks.mjs:
  // /_r/api/v1/summary on slow-timed-out + UNC + ghost scopes with active tasks performs ZERO sync lstatSync on those paths.
  const gatewayUrl = pathToFileURL(join(REPO_ROOT, 'lib', 'remote', 'gateway.mjs')).href;
  const zeroLstatScript = `
    import assert from 'node:assert/strict';
    import { register } from 'node:module';
    import http from 'node:http';

    globalThis.__ptTaskLstatPaths = [];
    const loaderSrc = \`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === 'node:fs' && context.parentURL && context.parentURL.endsWith('/lib/tasks.mjs')) {
          return { shortCircuit: true, url: 'pt-mock-fs:tasks' };
        }
        return nextResolve(specifier, context);
      }
      export async function load(url, context, nextLoad) {
        if (url === 'pt-mock-fs:tasks') {
          return {
            format: 'module',
            shortCircuit: true,
            source: \\\`
              import * as realFs from 'node:fs';
              export const {
                closeSync,
                existsSync,
                mkdirSync,
                openSync,
                readdirSync,
                readFileSync,
                readSync,
                realpathSync,
                renameSync,
                statSync,
                unlinkSync,
                writeFileSync,
              } = realFs;
              export function lstatSync(p, ...rest) {
                globalThis.__ptTaskLstatPaths.push(String(p || ''));
                return realFs.lstatSync(p, ...rest);
              }
            \\\`,
          };
        }
        return nextLoad(url, context);
      }
    \`;
    register('data:text/javascript,' + encodeURIComponent(loaderSrc));
    const { createRemoteGateway } = await import(${JSON.stringify(gatewayUrl)});
    const gw = createRemoteGateway({
      stateDir: ${JSON.stringify(stateDir)},
      host: '127.0.0.1',
      port: 0,
      allowInsecureLoopbackHttp: true,
      allowRewrittenLocalHost: true,
      apiV1Deps: {
        probeLsOnline: async () => false,
        probeCoordinatorLiveState: async () => null,
        workspaceHealthTtlMs: 10_000,
        workspaceHealthTimeoutMs: 60,
        workspaceStat: async (p) => {
          const s = String(p || '').toLowerCase();
          if (s.includes('slow-repo')) {
            await new Promise((r) => setTimeout(r, 500));
            return { isDirectory: () => true };
          }
          if (s.includes('healthy-async-repo')) return { isDirectory: () => true };
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
        workspaceRealpath: async (p) => p,
      },
    });
    const a = await gw.start();
    const pairRes = gw.authStore.createPairingSession({ hostName: 'SpyHost', origin: a.origin, apiRev: 45, role: 'control' });
    const tok = gw.authStore.redeemPairing({ pairToken: pairRes.pairToken, deviceName: 'SpyDev' }).token;
    const sumRes = await new Promise((resolvePromise, rejectPromise) => {
      const req = http.request({
        host: '127.0.0.1',
        port: a.port,
        method: 'GET',
        path: '/_r/api/v1/summary',
        headers: { Host: '127.0.0.1:' + a.port, Authorization: 'Bearer ' + tok, 'X-APT-Remote-Client': 'ios' },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolvePromise({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', rejectPromise);
      req.end();
    });
    assert.equal(sumRes.status, 200);
    const forbiddenHits = globalThis.__ptTaskLstatPaths.filter((p) =>
      /slow-repo|ghost-deleted|unc-host|apt-dev-pipe/i.test(p),
    );
    assert.deepEqual(forbiddenHits, [], 'tasks.mjs must perform ZERO sync lstatSync on timed-out/missing/UNC/device workspaces');
    await gw.stop();
    process.stdout.write('ZERO_LSTAT_OK\\n');
  `;
  const zeroLstatSub = await runIsolatedSubprocess(zeroLstatScript, {
    tempRoot,
    extraEnv: {
      APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      TEMP: simTmpDir,
      TMP: simTmpDir,
      TMPDIR: simTmpDir,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
    },
  });
  assert.equal(zeroLstatSub.exitCode, 0, `stderr=${zeroLstatSub.stderr}`);
  assert.match(zeroLstatSub.stdout, /ZERO_LSTAT_OK/);
});

test('static hygiene checks for modified modules and new test file', () => {
  const checkedRelPaths = [
    'lib/ls-client.mjs',
    'lib/store.mjs',
    'lib/tasks.mjs',
    'lib/db.mjs',
    'lib/remote/api-v1.mjs',
    'tests/host-state-tmpdir-guard-and-summary-stale.test.mjs',
  ];
  for (const rel of checkedRelPaths) {
    const abs = join(REPO_ROOT, rel);
    const buf = readFileSync(abs);
    assert.equal(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${rel} must not contain BOM`);
    assert.equal(buf.includes(13), false, `${rel} must use strict LF line endings`);
    const text = buf.toString('utf8');
    assert.equal(text.includes('\u00B7'), false, `${rel} must not contain U+00B7`);
    assert.equal(text.includes('\u25C6'), false, `${rel} must not contain U+25C6`);
  }

  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs'), 'utf8');
  const topLines = mainSrc.split('\n').slice(0, 60).join('\n');
  assert.equal(/lib\/remote\//.test(topLines), false, 'main.mjs must have zero top-level static imports from lib/remote/*');
  const apiV1Src = readFileSync(join(REPO_ROOT, 'lib', 'remote', 'api-v1.mjs'), 'utf8');
  assert.equal(/\bstatSync\b|\brealpathSync\b/.test(apiV1Src), false, 'api-v1.mjs must not perform sync statSync/realpathSync');
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 58);
});

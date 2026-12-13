import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const THIS_DIR = dirname(THIS_FILE);
const REPO_ROOT = resolve(THIS_DIR, '..');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const STORE_MJS_PATH = join(REPO_ROOT, 'lib', 'store.mjs');
const LS_CLIENT_MJS_PATH = join(REPO_ROOT, 'lib', 'ls-client.mjs');
const DB_MJS_PATH = join(REPO_ROOT, 'lib', 'db.mjs');
const MEMORY_MJS_PATH = join(REPO_ROOT, 'lib', 'memory.mjs');

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function toAgyFolderUri(dirPath) {
  const href = pathToFileURL(resolve(dirPath)).href;
  return href.replace(/^file:\/\/\/([A-Za-z]):/i, (_, d) => `file:///${d.toLowerCase()}%3A`);
}

function writeAgyProjectConfig(projectsDir, projectId, { name = '', folders = [], useDirectFolderUris = false } = {}) {
  mkdirSync(projectsDir, { recursive: true });
  const filePath = join(projectsDir, `${projectId}.json`);
  const resources = folders.map((entry) => {
    const uri = typeof entry === 'string' ? toAgyFolderUri(entry) : toAgyFolderUri(entry.path);
    const isGit = typeof entry === 'object' && Boolean(entry.git);
    return isGit
      ? { gitFolder: { folderUri: uri, defaultBranch: 'main' } }
      : { folder: { folderUri: uri } };
  });
  const doc = {
    id: projectId,
    name,
    isWorkspaceOnly: false,
    projectResources: { resources },
    ...(useDirectFolderUris ? { folderUris: folders.map((f) => toAgyFolderUri(typeof f === 'string' ? f : f.path)) } : {}),
  };
  writeFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  return filePath;
}

function createIsolatedEnv(t, prefix = 'pt-folder-mount-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const projectsDir = join(geminiDir, 'config', 'projects');

  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  t.after(() => {
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, projectsDir };
}

async function importIsolatedModules(env, { lsAddress = '127.0.0.1:1', csrfToken = 'offline-csrf' } = {}) {
  const prev = {
    APT_STATE_DIR: process.env.APT_STATE_DIR,
    APT_FORBID_DEFAULT_HOST_STATE_DIR: process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR,
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    PT_DISABLE_AUTO_WATCHDOG: process.env.PT_DISABLE_AUTO_WATCHDOG,
  };

  process.env.APT_STATE_DIR = env.stateDir;
  process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
  process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = lsAddress;
  process.env.ANTIGRAVITY_CSRF_TOKEN = csrfToken;
  process.env.PT_DISABLE_AUTO_WATCHDOG = '1';

  const bust = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const lsMod = await import(`${pathToFileURL(LS_CLIENT_MJS_PATH).href}?t=${bust}`);
  const dbMod = await import(pathToFileURL(DB_MJS_PATH).href);
  const storeMod = await import(`${pathToFileURL(STORE_MJS_PATH).href}?t=${bust}`);
  const memoryMod = await import(`${pathToFileURL(MEMORY_MJS_PATH).href}?t=${bust}`);

  lsMod.resetLsEndpointCache();
  lsMod.resetProjectMetadataCache();
  lsMod.resetModelConfigCache();

  const restore = () => {
    try {
      lsMod.resetProjectMetadataCache();
      lsMod.resetLsEndpointCache();
      lsMod.resetModelConfigCache();
      dbMod.closeStoreDb?.(env.stateDir);
      dbMod.closeStoreDb?.();
    } catch {
      // Ignore close cleanup errors
    }
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  return { lsMod, dbMod, storeMod, memoryMod, restore };
}

async function startSidecarHttpServer(t, env, { lsAddress = '127.0.0.1:1' } = {}) {
  const sdkStub = join(env.tempRoot, 'sdk-stub.mjs');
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

  const loader = join(env.tempRoot, 'sdk-loader.mjs');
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

  const driver = join(env.tempRoot, 'sidecar-driver.mjs');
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
  if (!samePathRoutes.length) {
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
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8').trim();
    if (rawBody) {
      data = { ...data, ...JSON.parse(rawBody) };
    }
  }
  const result = await route.handler(data, { method, path: u.pathname });
  if (result && typeof result === 'object' && 'body' in result && result.init) {
    res.statusCode = Number(result.init.status) || 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(String(result.body ?? ''));
    return;
  }
  const status = Number(result?.statusCode) >= 400 ? Number(result.statusCode) : 200;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(result));
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ port: addr.port }) + '\\n');
});
`,
    'utf8',
  );

  const child = spawn(process.execPath, [driver], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv({
      APT_STATE_DIR: env.stateDir,
      APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'offline-csrf',
      PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      PT_DISABLE_AUTO_WATCHDOG: '1',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(() => {
    try {
      child.kill();
    } catch {
      // Ignore cleanup errors
    }
  });

  const port = await new Promise((resolvePort, rejectPort) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      rejectPort(new Error(`Sidecar startup timeout: stdout=${stdout} stderr=${stderr}`));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const line = stdout.split(/\r?\n/).find((l) => l.includes('"port"'));
      if (line) {
        clearTimeout(timer);
        resolvePort(JSON.parse(line).port);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectPort(new Error(`Sidecar exited prematurely (${code}): ${stderr}`));
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async getJson(pathname, queryObj = {}) {
      const qs = new URLSearchParams(queryObj);
      const res = await fetch(`${this.baseUrl}${pathname}?${qs}`);
      const json = await res.json();
      return { status: res.status, json };
    },
    async postJson(pathname, body = {}) {
      const res = await fetch(`${this.baseUrl}${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      return { status: res.status, json };
    },
  };
}

test('Group 1 (tsk-085): workspace-less project:<pid> coordinator (mlb) with later mounted non-git folder (Pictures) resolves across all scope, cache, settings, and HTTP task/todo/dossier routes', async (t) => {
  const env = createIsolatedEnv(t, 'pt-grp1-mlb-');
  const picturesDir = join(env.tempRoot, 'Pictures');
  const picturesSubDir = join(picturesDir, 'albums', '2026');
  const secondMountDir = join(env.tempRoot, 'WhenCloudsClear_7th');
  mkdirSync(picturesSubDir, { recursive: true });
  mkdirSync(secondMountDir, { recursive: true });

  const mlbPid = '30e04c22-1111-4444-8888-aaaaaaaaaaaa';
  const mlbScopeKey = `project:${mlbPid}`;
  const coordConvId = 'conv-coord-mlb-001';
  const thr040ConvId = 'conv-worker-mlb-040';

  const cfgPath = writeAgyProjectConfig(env.projectsDir, mlbPid, {
    name: 'mlb',
    folders: [picturesDir, secondMountDir],
  });

  const { lsMod, storeMod, memoryMod, restore } = await importIsolatedModules(env);
  t.after(restore);

  const reg = storeMod.loadRegistry({ bypassCache: true });
  reg.coordinators[mlbScopeKey] = {
    key: mlbScopeKey,
    conversationId: coordConvId,
    projectId: mlbPid,
    projectName: 'mlb',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] mlb',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  reg.threads['pt-mlb-040'] = {
    threadId: 'pt-mlb-040',
    localId: 'thr-040',
    projectSeq: 40,
    workspaceKey: mlbScopeKey,
    workspacePath: '',
    repoRoot: '',
    projectId: mlbPid,
    coordinatorId: coordConvId,
    conversationId: thr040ConvId,
    title: 'Investigate mlb media pipeline',
    status: 'IDLE',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
  };
  storeMod.saveRegistry(reg);

  // Seed workspace-less memory & task + dossier under <stateDir>
  const memPath = memoryMod.ensureProjectMemoryFile('', 'mlb', mlbScopeKey);
  assert.ok(memPath.includes('memories'), 'Workspace-less project memory must live under stateDir/memories');
  memoryMod.writeMemoryFileAtomic(memPath, '# mlb Memory\n\n- Keep project:<pid> continuity.\n');

  const taskCreated = await storeMod.manageTasks({
    action: 'create',
    workspaceKey: mlbScopeKey,
    coordinatorId: coordConvId,
    projectId: mlbPid,
    title: 'MLB mounted folder continuity',
    threadIds: ['pt-mlb-040'],
  });
  assert.equal(taskCreated.ok, true);
  const taskLocalId = taskCreated.task.localId;

  const initDossier = await storeMod.executeTaskDossierAction({
    action: 'init',
    workspaceKey: mlbScopeKey,
    coordinatorId: coordConvId,
    projectId: mlbPid,
    taskId: taskLocalId,
  });
  assert.equal(initDossier.ok, true);
  assert.ok(initDossier.dossier.absPath.includes('task-dossiers'));

  const addTodoRes = await storeMod.executeTaskDossierAction({
    action: 'add_todo',
    workspaceKey: mlbScopeKey,
    coordinatorId: coordConvId,
    projectId: mlbPid,
    taskId: taskLocalId,
    text: 'Verify mlb Pictures mount continuity',
    position: 'bottom',
  });
  assert.equal(addTodoRes.ok, true);

  // Verify sync metadata disk cache + mtime:size invalidation + explicit projectsDir injection
  const customProjectsDir = join(env.tempRoot, 'custom-projects');
  const dynamicMountDir = join(env.tempRoot, 'DynamicMount');
  mkdirSync(dynamicMountDir, { recursive: true });
  const customCfgPath = writeAgyProjectConfig(customProjectsDir, mlbPid, {
    name: 'mlb',
    folders: [picturesDir],
  });
  const metaInitial = lsMod.getProjectMetadataSync(mlbPid, { projectsDir: customProjectsDir });
  assert.equal(metaInitial.found, true);
  assert.equal(metaInitial.folderUris.length, 1);

  writeAgyProjectConfig(customProjectsDir, mlbPid, {
    name: 'mlb-renamed',
    folders: [picturesDir, dynamicMountDir],
  });
  const futureTime = new Date(Date.now() + 5000);
  utimesSync(customCfgPath, futureTime, futureTime);
  const metaUpdated = lsMod.getProjectMetadataSync(mlbPid, { projectsDir: customProjectsDir });
  assert.equal(metaUpdated.name, 'mlb-renamed');
  assert.equal(metaUpdated.folderUris.length, 2);
  const resolvedWithCustomDir = await storeMod.resolveProjectScope({
    workspacePath: dynamicMountDir,
    projectsDir: customProjectsDir,
  });
  assert.equal(resolvedWithCustomDir.scopeKey, mlbScopeKey);

  // Also test the default <geminiDir>/config/projects path across all caller combinations
  const picturesUri = toAgyFolderUri(picturesDir);
  const callerInputs = [
    { label: 'thr-040 + file:// Pictures', workspacePath: picturesUri, conversationId: thr040ConvId },
    { label: 'coord + OS Pictures', workspacePath: picturesDir, coordinatorId: coordConvId },
    { label: 'pure OS Pictures (no convId/projectId)', workspacePath: picturesDir },
    { label: 'pure file:// Pictures (no convId/projectId)', workspacePath: picturesUri },
    { label: 'non-git subdir inside Pictures', workspacePath: picturesSubDir },
    { label: 'second mounted folder', workspacePath: secondMountDir },
  ];

  for (const input of callerInputs) {
    const scope = await storeMod.resolveProjectScope(input);
    assert.equal(scope.scopeKey, mlbScopeKey, `resolveProjectScope failed for ${input.label}`);
    assert.equal(scope.scopeKind, 'project', `scopeKind failed for ${input.label}`);
    assert.equal(scope.baseDir, '', `baseDir must remain empty for project:* scope (${input.label})`);
    assert.equal(scope.projectId, mlbPid, `projectId failed for ${input.label}`);
    assert.equal(scope.projectName, 'mlb', `projectName failed for ${input.label}`);
    assert.equal(scope.scopeTitle, 'mlb', `scopeTitle must stay mlb, not Pictures (${input.label})`);

    const fast = storeMod.resolveFastKnownDecisionScopeSync(input);
    assert.ok(fast, `resolveFastKnownDecisionScopeSync must hit for ${input.label}`);
    assert.equal(fast.scopeKey, mlbScopeKey, `fast scopeKey failed for ${input.label}`);
    assert.equal(fast.baseDir, '', `fast baseDir must remain empty (${input.label})`);
    assert.equal(fast.projectName, 'mlb', `fast projectName failed for ${input.label}`);

    const snap = storeMod.buildCachedStateSnapshot({ ...input, compact: false });
    assert.equal(snap.scopeKey, mlbScopeKey, `buildCachedStateSnapshot scopeKey failed for ${input.label}`);
    assert.equal(snap.scopeKind, 'project');
    assert.equal(snap.hasWorkspace, false);
    assert.equal(snap.scopeTitle, 'mlb');
    assert.equal(snap.coordinator?.conversationId, coordConvId);
    assert.ok(snap.threads.some((th) => th.localId === 'thr-040'), `Missing thr-040 in ${input.label}`);
    assert.ok(snap.tasks.some((tk) => tk.localId === taskLocalId), `Missing task in ${input.label}`);
    assert.ok(
      snap.memory?.content?.includes('Keep project:<pid> continuity'),
      `Memory must not break for ${input.label}`,
    );
  }

  // saveSettingsWithFastResponse must persist under project:<pid>, never d:\pictures
  const saveProjRes = await storeMod.saveSettingsWithFastResponse({
    scope: 'project',
    workspacePath: picturesUri,
    worktreeModel: 'gemini-4-pro-mlb',
  });
  assert.equal(saveProjRes.ok, true);
  assert.equal(saveProjRes.scopeKey, mlbScopeKey);
  assert.equal(saveProjRes.projectName, 'mlb');
  const settingsAfterSave = storeMod.loadSettings();
  assert.equal(settingsAfterSave.projects[mlbScopeKey]?.worktreeModel, 'gemini-4-pro-mlb');
  assert.equal(settingsAfterSave.projects[storeMod.normalizeKey(picturesDir)], undefined);

  const saveGlobalRes = await storeMod.saveSettingsWithFastResponse({
    scope: 'global',
    workspacePath: picturesDir,
    readOnlyModel: 'pro',
  });
  assert.equal(saveGlobalRes.ok, true);
  assert.equal(saveGlobalRes.scopeKey, mlbScopeKey);

  // Verify real Sidecar HTTP endpoints end-to-end
  const server = await startSidecarHttpServer(t, env);
  for (const q of [
    { workspace: picturesUri, conversationId: thr040ConvId },
    { workspace: picturesUri },
    { workspace: picturesUri, snapshotOnly: '1' },
  ]) {
    const stateRes = await server.getJson('/api/state', q);
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.scopeKey, mlbScopeKey);
    assert.equal(stateRes.json.projectName, 'mlb');
    assert.equal(stateRes.json.scopeTitle, 'mlb');
    assert.equal(stateRes.json.coordinator?.conversationId, coordConvId);
    assert.ok(stateRes.json.threads.some((th) => th.localId === 'thr-040'));
    assert.ok(stateRes.json.tasks.some((tk) => tk.localId === taskLocalId));
  }

  for (const q of [
    { workspace: picturesUri, workspaceKey: mlbScopeKey, coordinatorId: coordConvId },
    { workspace: picturesUri },
  ]) {
    const todosRes = await server.getJson('/api/task_todos', q);
    assert.equal(todosRes.status, 200);
    assert.equal(todosRes.json.ok, true);
    assert.equal(todosRes.json.scopeKey, mlbScopeKey);
    assert.ok(
      todosRes.json.sources.some((s) =>
        s.todos.some((td) => td.text.includes('Verify mlb Pictures mount continuity')),
      ),
    );

    const tasksRes = await server.getJson('/api/tasks', q);
    assert.equal(tasksRes.status, 200);
    assert.equal(tasksRes.json.ok, true);
    assert.equal(tasksRes.json.scopeKey, mlbScopeKey);
    assert.ok(tasksRes.json.tasks.some((tk) => tk.localId === taskLocalId));

    const dossierRes = await server.getJson('/api/task_dossier', {
      ...q,
      taskId: taskLocalId,
    });
    assert.equal(dossierRes.status, 200);
    assert.equal(dossierRes.json.ok, true);
    assert.ok(dossierRes.json.dossier.content.includes('Verify mlb Pictures mount continuity'));
  }

  const settingsGetRes = await server.getJson('/api/settings', { workspace: picturesUri });
  assert.equal(settingsGetRes.status, 200);
  assert.equal(settingsGetRes.json.ok, true);
  assert.equal(settingsGetRes.json.scopeKey, mlbScopeKey);
  assert.equal(settingsGetRes.json.projectName, 'mlb');

  assert.ok(cfgPath.endsWith(`${mlbPid}.json`));
});

test('Group 2 (tsk-085): multi-folder project (noopy+noopy-web) converges second folder and clean subdirs to bound coordinator while blocking nested .git and independent coordinators', async (t) => {
  const env = createIsolatedEnv(t, 'pt-grp2-multifolder-');
  const noopyDir = join(env.tempRoot, 'noopy');
  const noopyWebDir = join(env.tempRoot, 'noopy-web');
  const noopyWebSubdir = join(noopyWebDir, 'src', 'components');
  const nestedSubRepo = join(noopyWebDir, 'vendor', 'sub-repo');
  const independentOtherDir = join(env.tempRoot, 'standalone-sub');

  initGitRepo(noopyDir);
  initGitRepo(noopyWebDir);
  mkdirSync(noopyWebSubdir, { recursive: true });
  initGitRepo(nestedSubRepo);
  initGitRepo(independentOtherDir);

  const pidNoopy = 'pid-noopy-multi-001';
  const keyNoopy = resolve(noopyDir);
  const noopyCfgPath = writeAgyProjectConfig(env.projectsDir, pidNoopy, {
    name: 'noopy+noopy-web',
    folders: [
      { path: noopyDir, git: true },
      { path: noopyWebDir, git: true },
    ],
  });

  const { lsMod, storeMod, restore } = await importIsolatedModules(env);
  t.after(restore);

  const normNoopyKey = storeMod.normalizeKey(keyNoopy);
  const normIndependentKey = storeMod.normalizeKey(independentOtherDir);
  const normNestedKey = storeMod.normalizeKey(nestedSubRepo);

  await storeMod.initCoordinator({
    workspacePath: noopyDir,
    coordinatorId: 'conv-coord-noopy',
    projectId: pidNoopy,
    title: 'noopy',
  });
  await storeMod.initCoordinator({
    workspacePath: independentOtherDir,
    coordinatorId: 'conv-coord-independent',
    title: 'standalone-sub',
  });

  // Even if independentOtherDir is later added to noopy's folderUris, its independent coordinator must never be hijacked
  writeAgyProjectConfig(env.projectsDir, pidNoopy, {
    name: 'noopy+noopy-web',
    folders: [
      { path: noopyDir, git: true },
      { path: noopyWebDir, git: true },
      { path: independentOtherDir, git: true },
    ],
  });
  const futureNoopyTime = new Date(Date.now() + 5000);
  utimesSync(noopyCfgPath, futureNoopyTime, futureNoopyTime);

  // 2a. Switching window to second folder (and clean non-git subdir inside it) resolves back to first folder coordinator
  for (const targetPath of [noopyWebDir, toAgyFolderUri(noopyWebDir), noopyWebSubdir]) {
    const scope = await storeMod.resolveProjectScope({ workspacePath: targetPath });
    assert.equal(scope.scopeKey, normNoopyKey);
    assert.equal(scope.scopeKind, 'workspace');
    assert.equal(storeMod.normalizeKey(scope.baseDir), normNoopyKey);
    assert.equal(scope.projectId, pidNoopy);
    assert.equal(scope.projectName, 'noopy+noopy-web');

    const fast = storeMod.resolveFastKnownDecisionScopeSync({ workspacePath: targetPath });
    assert.ok(fast);
    assert.equal(fast.scopeKey, normNoopyKey);
    assert.equal(storeMod.normalizeKey(fast.baseDir), normNoopyKey);

    const snap = storeMod.buildCachedStateSnapshot({ workspacePath: targetPath });
    assert.equal(snap.scopeKey, normNoopyKey);
    assert.equal(snap.coordinator?.conversationId, 'conv-coord-noopy');
    assert.equal(snap.projectName, 'noopy+noopy-web');
  }

  // 2b. Nested independent .git repository inside second folder MUST NOT merge into noopy
  const nestedScope = await storeMod.resolveProjectScope({ workspacePath: nestedSubRepo });
  assert.equal(nestedScope.scopeKey, normNestedKey);
  assert.equal(storeMod.resolveFastKnownDecisionScopeSync({ workspacePath: nestedSubRepo }), null);
  const nestedSnap = storeMod.buildCachedStateSnapshot({ workspacePath: nestedSubRepo });
  assert.equal(nestedSnap.scopeKey, normNestedKey);
  assert.equal(nestedSnap.coordinator, null);

  // 2c. Directory already bound to an independent coordinator MUST NOT be hijacked even if listed in folderUris
  const indepScope = await storeMod.resolveProjectScope({ workspacePath: independentOtherDir });
  assert.equal(indepScope.scopeKey, normIndependentKey);
  const indepSnap = storeMod.buildCachedStateSnapshot({ workspacePath: independentOtherDir });
  assert.equal(indepSnap.scopeKey, normIndependentKey);
  assert.equal(indepSnap.coordinator?.conversationId, 'conv-coord-independent');

  // 2d. Linked git worktree of second folder (noopy-web) converges back to noopy
  const noopyWebWorktree = join(env.tempRoot, 'wt-noopy-web');
  execFileSync('git', ['worktree', 'add', '-b', 'feat/second-folder-wt', noopyWebWorktree], {
    cwd: noopyWebDir,
    stdio: 'ignore',
  });
  const wtScope = await storeMod.resolveProjectScope({ workspacePath: noopyWebWorktree });
  assert.equal(wtScope.scopeKey, normNoopyKey);
  assert.equal(storeMod.normalizeKey(wtScope.baseDir), normNoopyKey);
  const wtFast = storeMod.resolveFastKnownDecisionScopeSync({ workspacePath: noopyWebWorktree });
  assert.equal(wtFast?.scopeKey, normNoopyKey);
  const wtSnap = storeMod.buildCachedStateSnapshot({ workspacePath: noopyWebWorktree });
  assert.equal(wtSnap.scopeKey, normNoopyKey);

  // 2e. Also verify project:<pid> bound multi-folder project resolves both folder 1 and folder 2 cleanly
  const pidMultiNoDir = 'pid-multi-nodir-002';
  const multiDirA = join(env.tempRoot, 'multi-a');
  const multiDirB = join(env.tempRoot, 'multi-b');
  initGitRepo(multiDirA);
  initGitRepo(multiDirB);
  writeAgyProjectConfig(env.projectsDir, pidMultiNoDir, {
    name: 'dual-proj',
    folders: [
      { path: multiDirA, git: true },
      { path: multiDirB, git: true },
    ],
  });
  const reg2 = storeMod.loadRegistry({ bypassCache: true });
  reg2.coordinators[`project:${pidMultiNoDir}`] = {
    key: `project:${pidMultiNoDir}`,
    conversationId: 'conv-coord-dual-nodir',
    projectId: pidMultiNoDir,
    projectName: 'dual-proj',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] dual-proj',
  };
  storeMod.saveRegistry(reg2);
  const scopeDualB = await storeMod.resolveProjectScope({ workspacePath: multiDirB });
  assert.equal(scopeDualB.scopeKey, `project:${pidMultiNoDir}`);
  assert.equal(scopeDualB.projectName, 'dual-proj');
});

test('Group 3 (tsk-085): shared folder mounted by >= 2 registered projects fails closed without disambiguation and resolves unambiguously with projectId or conversationId', async (t) => {
  const env = createIsolatedEnv(t, 'pt-grp3-shared-');
  const sharedDir = join(env.tempRoot, 'shared-common');
  mkdirSync(sharedDir, { recursive: true });

  const pidA = 'proj-shared-alpha-001';
  const pidB = 'proj-shared-beta-002';
  const keyA = `project:${pidA}`;
  const keyB = `project:${pidB}`;
  const coordA = 'conv-coord-shared-a';
  const coordB = 'conv-coord-shared-b';
  const thrA = 'conv-thr-shared-a';
  const thrB = 'conv-thr-shared-b';

  writeAgyProjectConfig(env.projectsDir, pidA, { name: 'Alpha', folders: [sharedDir] });
  writeAgyProjectConfig(env.projectsDir, pidB, { name: 'Beta', folders: [sharedDir] });

  const { lsMod, storeMod, restore } = await importIsolatedModules(env);
  t.after(restore);

  const reg = storeMod.loadRegistry({ bypassCache: true });
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: coordA,
    projectId: pidA,
    projectName: 'Alpha',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] Alpha',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: coordB,
    projectId: pidB,
    projectName: 'Beta',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] Beta',
  };
  reg.threads['pt-shared-a'] = {
    threadId: 'pt-shared-a',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: keyA,
    projectId: pidA,
    coordinatorId: coordA,
    conversationId: thrA,
    title: 'Alpha shared task',
    status: 'IDLE',
    archived: false,
  };
  reg.threads['pt-shared-b'] = {
    threadId: 'pt-shared-b',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: keyB,
    projectId: pidB,
    coordinatorId: coordB,
    conversationId: thrB,
    title: 'Beta shared task',
    status: 'IDLE',
    archived: false,
  };
  storeMod.saveRegistry(reg);

  const normSharedKey = storeMod.normalizeKey(sharedDir);

  // 3a. Ambiguous pure workspacePath -> MUST Fail-Closed (stay unbound, never guess Alpha or Beta)
  const ambigScope = await storeMod.resolveProjectScope({ workspacePath: sharedDir });
  assert.equal(ambigScope.scopeKey, normSharedKey);
  assert.equal(ambigScope.projectId, '');
  assert.equal(storeMod.resolveFastKnownDecisionScopeSync({ workspacePath: sharedDir }), null);
  const ambigSnap = storeMod.buildCachedStateSnapshot({ workspacePath: sharedDir });
  assert.equal(ambigSnap.scopeKey, normSharedKey);
  assert.equal(ambigSnap.coordinator, null);
  assert.deepEqual(ambigSnap.threads, []);

  // 3b. Explicit projectId -> uniquely disambiguates
  const byProjA = await storeMod.resolveProjectScope({ workspacePath: sharedDir, projectId: pidA });
  assert.equal(byProjA.scopeKey, keyA);
  const fastProjB = storeMod.resolveFastKnownDecisionScopeSync({ workspacePath: sharedDir, projectId: pidB });
  assert.equal(fastProjB?.scopeKey, keyB);
  const snapProjB = storeMod.buildCachedStateSnapshot({ workspacePath: sharedDir, projectId: pidB });
  assert.equal(snapProjB.scopeKey, keyB);
  assert.equal(snapProjB.coordinator?.conversationId, coordB);

  // 3c. Registered conversationId (without projectId) -> uniquely disambiguates
  const byConvB = await storeMod.resolveProjectScope({ workspacePath: sharedDir, conversationId: thrB });
  assert.equal(byConvB.scopeKey, keyB);
  const fastConvA = storeMod.resolveFastKnownDecisionScopeSync({ workspacePath: sharedDir, conversationId: thrA });
  assert.equal(fastConvA?.scopeKey, keyA);

  // 3d. Conflicting projectId vs conversationId -> MUST Fail-Closed
  const conflictScope = await storeMod.resolveProjectScope({
    workspacePath: sharedDir,
    projectId: pidA,
    conversationId: coordB,
  });
  assert.equal(conflictScope.scopeKey, normSharedKey);
  assert.equal(storeMod.resolveFastKnownDecisionScopeSync({
    workspacePath: sharedDir,
    projectId: pidA,
    conversationId: coordB,
  }), null);
  const conflictSnap = storeMod.buildCachedStateSnapshot({
    workspacePath: sharedDir,
    projectId: pidA,
    conversationId: coordB,
  });
  assert.equal(conflictSnap.scopeKey, '');

  // 3e. Unregistered conversationId whose LS GetConversation reports projectId uniquely disambiguates sharedDir
  const unregConvInB = 'conv-unregistered-in-beta';
  const mockLs = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.endsWith('/GetConversation')) {
        const cid = String(body.conversationId || '').trim();
        if (cid === unregConvInB) {
          res.end(
            JSON.stringify({
              conversation: {
                id: cid,
                metadata: { projectId: pidB },
                annotations: { title: 'Fresh Beta Chat' },
              },
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  t.after(() => {
    try {
      mockLs.closeAllConnections?.();
    } catch {
      // Ignore close errors
    }
    return new Promise((r) => mockLs.close(() => r()));
  });
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${mockLs.address().port}`;
  lsMod.resetLsEndpointCache();

  const byUnregMetaB = await storeMod.resolveProjectScope({
    workspacePath: sharedDir,
    conversationId: unregConvInB,
  });
  assert.equal(byUnregMetaB.scopeKey, keyB);
  assert.equal(byUnregMetaB.projectId, pidB);
});

test('Group 4 (tsk-085): unrelated directories (unboundDir / repoB) and forged workspaceKey remain strictly Fail-Closed with isForeignConv and HTTP 403', async (t) => {
  const env = createIsolatedEnv(t, 'pt-grp4-failclosed-');
  const picturesDir = join(env.tempRoot, 'Pictures');
  const unboundDir = join(env.tempRoot, 'unbound-dir');
  const repoA = join(env.tempRoot, 'repo-a');
  const repoB = join(env.tempRoot, 'repo-b');
  mkdirSync(picturesDir, { recursive: true });
  mkdirSync(unboundDir, { recursive: true });
  initGitRepo(repoA);
  initGitRepo(repoB);

  const mlbPid = '30e04c22-failclosed-0001';
  const mlbKey = `project:${mlbPid}`;
  const repoAPid = 'proj-repo-a-0002';

  writeAgyProjectConfig(env.projectsDir, mlbPid, { name: 'mlb', folders: [picturesDir] });
  writeAgyProjectConfig(env.projectsDir, repoAPid, {
    name: 'RepoA',
    folders: [{ path: repoA, git: true }],
  });

  const { lsMod, storeMod, restore } = await importIsolatedModules(env);
  t.after(restore);

  const normRepoA = storeMod.normalizeKey(repoA);
  const normRepoB = storeMod.normalizeKey(repoB);
  const normUnbound = storeMod.normalizeKey(unboundDir);

  const reg = storeMod.loadRegistry({ bypassCache: true });
  reg.coordinators[mlbKey] = {
    key: mlbKey,
    conversationId: 'conv-coord-mlb-fc',
    projectId: mlbPid,
    projectName: 'mlb',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] mlb',
  };
  reg.coordinators[normRepoA] = {
    key: normRepoA,
    conversationId: 'conv-coord-a',
    projectId: repoAPid,
    projectName: 'RepoA',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] RepoA',
  };
  reg.threads['pt-a-1'] = {
    threadId: 'pt-a-1',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: normRepoA,
    workspacePath: repoA,
    repoRoot: repoA,
    projectId: repoAPid,
    coordinatorId: 'conv-coord-a',
    conversationId: 'conv-worker-a',
    title: 'RepoA worker',
    status: 'IDLE',
    archived: false,
  };
  reg.threads['pt-mlb-040'] = {
    threadId: 'pt-mlb-040',
    localId: 'thr-040',
    projectSeq: 40,
    workspaceKey: mlbKey,
    projectId: mlbPid,
    coordinatorId: 'conv-coord-mlb-fc',
    conversationId: 'conv-thr-040-fc',
    title: 'MLB thread',
    status: 'IDLE',
    archived: false,
  };
  storeMod.saveRegistry(reg);

  // Direct store checks: unboundDir + conv-worker-a, repoB + conv-coord-a, unboundDir + conv-thr-040
  const sUnboundWorkerA = await storeMod.resolveProjectScope({
    workspacePath: unboundDir,
    conversationId: 'conv-worker-a',
  });
  assert.equal(sUnboundWorkerA.scopeKey, normUnbound);
  assert.equal(sUnboundWorkerA.projectId, '', 'Foreign worker conv must not leak projectId onto unboundDir');

  const sRepoBCoordA = await storeMod.resolveProjectScope({
    workspacePath: repoB,
    conversationId: 'conv-coord-a',
  });
  assert.equal(sRepoBCoordA.scopeKey, normRepoB);
  assert.equal(sRepoBCoordA.projectId, '', 'Foreign coordinator conv must not leak projectId onto repoB');

  const snapConflict1 = storeMod.buildCachedStateSnapshot({
    workspacePath: unboundDir,
    conversationId: 'conv-worker-a',
  });
  assert.equal(snapConflict1.scopeKey, '', 'Degraded snapshot must fail closed on foreign conv');

  const snapConflict2 = storeMod.buildCachedStateSnapshot({
    workspacePath: repoB,
    coordinatorId: 'conv-coord-a',
  });
  assert.equal(snapConflict2.scopeKey, '', 'Degraded snapshot must fail closed on foreign coordinator');

  // Direct HTTP 403 Cross-project access denied checks
  const server = await startSidecarHttpServer(t, env);
  const crossProjectQueries = [
    { workspace: toAgyFolderUri(unboundDir), conversationId: 'conv-worker-a' },
    { workspace: toAgyFolderUri(unboundDir), conversationId: 'conv-thr-040-fc' },
    { workspace: toAgyFolderUri(repoB), conversationId: 'conv-coord-a' },
    { workspace: toAgyFolderUri(repoB), coordinatorId: 'conv-coord-a' },
    { workspace: toAgyFolderUri(unboundDir), workspaceKey: mlbKey, coordinatorId: 'conv-coord-mlb-fc' },
    { workspace: toAgyFolderUri(picturesDir), conversationId: 'conv-coord-a' },
  ];

  for (const q of crossProjectQueries) {
    for (const endpoint of ['/api/task_todos', '/api/tasks']) {
      const res = await server.getJson(endpoint, q);
      assert.equal(res.status, 403, `${endpoint} must return 403 for ${JSON.stringify(q)}`);
      assert.equal(res.json.ok, false);
      assert.match(
        String(res.json.error || ''),
        /Cross-project access denied/i,
        `${endpoint} must return Cross-project access denied for ${JSON.stringify(q)}`,
      );
    }
  }
});

test('Static hygiene (tsk-085): modified .mjs files have strict LF, zero BOM, zero U+00B7, zero U+25C6', () => {
  for (const rel of [
    'lib/ls-client.mjs',
    'lib/store.mjs',
    'lib/tasks.mjs',
    'tests/project-folder-mount-scope.test.mjs',
  ]) {
    const abs = join(REPO_ROOT, rel);
    const buf = readFileSync(abs);
    const txt = buf.toString('utf8');
    assert.equal(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${rel} must have zero BOM`);
    assert.equal(txt.includes('\r'), false, `${rel} must use strict LF line endings`);
    assert.equal(txt.includes('\u00B7'), false, `${rel} must not contain U+00B7`);
    assert.equal(txt.includes('\u25C6'), false, `${rel} must not contain U+25C6`);
  }
});

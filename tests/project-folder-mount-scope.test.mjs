import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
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

test('Security R1-A (P2-3 & P2-5): project metadata disk cache hardening rejects path traversal, malformed/array/non-string/oversized JSON, directory/symlink files, and clears cache on delete or reset', async (t) => {
  const env = createIsolatedEnv(t, 'pt-r1-diskcache-');
  const validFolder = join(env.tempRoot, 'valid-folder');
  const outsideSecret = join(env.tempRoot, 'outside-secret');
  mkdirSync(validFolder, { recursive: true });
  mkdirSync(outsideSecret, { recursive: true });
  writeFileSync(
    join(env.tempRoot, 'gemini', 'config', 'escape.json'),
    JSON.stringify({ id: '../escape', name: 'EscapedSecret' }),
    'utf8',
  );
  mkdirSync(join(env.projectsDir, 'a'), { recursive: true });
  writeFileSync(
    join(env.projectsDir, 'a', 'b.json'),
    JSON.stringify({ id: 'a/b', name: 'NestedSlash' }),
    'utf8',
  );
  // Real on-disk .hidden.json fixture ensures whitelist rejects leading dot rather than passing via ENOENT
  writeFileSync(
    join(env.projectsDir, '.hidden.json'),
    JSON.stringify({
      id: '.hidden',
      name: 'HiddenSecret',
      folderUris: [toAgyFolderUri(validFolder)],
    }),
    'utf8',
  );

  const { lsMod, restore } = await importIsolatedModules(env);
  t.after(restore);

  // 1. Illegal projectId traversal and leading-dot IDs must be rejected synchronously & asynchronously
  for (const badId of ['../escape', '..\\escape', 'a/b', 'a\\b', '.hidden', '.']) {
    const syncBad = lsMod.getProjectMetadataSync(badId, { projectsDir: env.projectsDir });
    assert.equal(syncBad.found, false, `Sync must reject illegal projectId ${badId}`);
    assert.equal(syncBad.ok, false);
    assert.equal(syncBad.name, '');
    assert.equal(syncBad.source, '');
    assert.deepEqual(syncBad.folderUris, []);

    const asyncBad = await lsMod.getProjectMetadata(badId, { projectsDir: env.projectsDir });
    assert.equal(asyncBad.found, false, `Async must reject illegal projectId ${badId}`);
    assert.equal(asyncBad.ok, false);
    assert.equal(asyncBad.name, '');
    assert.equal(asyncBad.source, '');
    assert.deepEqual(asyncBad.folderUris, []);
  }

  // 2. Cache hit -> corrupt malformed JSON -> array JSON -> non-string folderUris -> delete -> resetProjectMetadataCache
  const pid = 'pid-disk-harden-001';
  const cfgPath = join(env.projectsDir, `${pid}.json`);
  const validUri = toAgyFolderUri(validFolder);
  writeFileSync(
    cfgPath,
    JSON.stringify({
      id: pid,
      name: 'InitialName',
      folderUris: [123, null, { uri: 'bad' }, validUri, '   '],
    }),
    'utf8',
  );
  const meta1 = lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir });
  assert.equal(meta1.found, true);
  assert.equal(meta1.name, 'InitialName');
  assert.deepEqual(meta1.folderUris, [validUri], 'extractProjectFolderUris must keep string URIs only');

  // Populate memory cache via async path as well
  const metaAsync1 = await lsMod.getProjectMetadata(pid, { projectsDir: env.projectsDir });
  assert.equal(metaAsync1.found, true);
  assert.equal(metaAsync1.name, 'InitialName');

  // Corrupt into malformed JSON -> cached slot must be purged and return found: false
  writeFileSync(cfgPath, '{ malformed json :::', 'utf8');
  const t1 = new Date(Date.now() + 2000);
  utimesSync(cfgPath, t1, t1);
  const corruptSync = lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir });
  assert.equal(corruptSync.found, false);
  assert.equal(corruptSync.name, '');
  const corruptAsync = await lsMod.getProjectMetadata(pid, { projectsDir: env.projectsDir });
  assert.equal(corruptAsync.found, false);

  // Restore valid, verify read, then overwrite with JSON Array -> rejected
  writeFileSync(cfgPath, JSON.stringify({ id: pid, name: 'BeforeArray', folderUris: [validUri] }), 'utf8');
  const t2 = new Date(Date.now() + 4000);
  utimesSync(cfgPath, t2, t2);
  assert.equal(lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir }).name, 'BeforeArray');

  writeFileSync(cfgPath, JSON.stringify([{ id: pid, name: 'ArrayBad' }]), 'utf8');
  const t3 = new Date(Date.now() + 6000);
  utimesSync(cfgPath, t3, t3);
  assert.equal(lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir }).found, false);

  // Restore valid, cache in both sync & async caches, then DELETE file -> stale cache MUST invalidate
  writeFileSync(cfgPath, JSON.stringify({ id: pid, name: 'BeforeDelete', folderUris: [validUri] }), 'utf8');
  const t4 = new Date(Date.now() + 8000);
  utimesSync(cfgPath, t4, t4);
  assert.equal((await lsMod.getProjectMetadata(pid, { projectsDir: env.projectsDir })).name, 'BeforeDelete');
  assert.equal(lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir }).name, 'BeforeDelete');

  unlinkSync(cfgPath);
  const afterDeleteSync = lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir });
  assert.equal(afterDeleteSync.found, false, 'Deleted project config must invalidate sync disk cache');
  const afterDeleteAsync = await lsMod.getProjectMetadata(pid, { projectsDir: env.projectsDir });
  assert.equal(afterDeleteAsync.found, false, 'Deleted project config must invalidate async cache');

  // Oversized (> 1 MB) JSON file must be rejected
  writeFileSync(
    cfgPath,
    JSON.stringify({ id: pid, name: 'TooBig', pad: 'x'.repeat(1024 * 1024 + 128) }),
    'utf8',
  );
  const t5 = new Date(Date.now() + 10000);
  utimesSync(cfgPath, t5, t5);
  assert.equal(lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir }).found, false);
  unlinkSync(cfgPath);

  // Directory at <pid>.json path rejected via !st.isFile()
  mkdirSync(cfgPath, { recursive: true });
  assert.equal(lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir }).found, false);
  rmSync(cfgPath, { recursive: true, force: true });

  // File symlink at <pid>.json rejected via lstatSync().isSymbolicLink() when OS allows creating file symlinks
  const targetExternalJson = join(outsideSecret, 'ext-proj.json');
  writeFileSync(targetExternalJson, JSON.stringify({ id: pid, name: 'SymlinkSecret' }), 'utf8');
  let createdFileSym = false;
  try {
    symlinkSync(targetExternalJson, cfgPath, 'file');
    createdFileSym = true;
  } catch {
    // Windows without Developer Mode may return EPERM for file symlinks
  }
  if (createdFileSym) {
    assert.equal(
      lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir }).found,
      false,
      'File symlink project config must be rejected by sync metadata reader',
    );
    assert.equal(
      (await lsMod.getProjectMetadata(pid, { projectsDir: env.projectsDir })).found,
      false,
      'File symlink project config must be rejected by async metadata reader',
    );
    unlinkSync(cfgPath);
  }

  // resetProjectMetadataCache() clears all cached state even while disk file still exists
  writeFileSync(cfgPath, JSON.stringify({ id: pid, name: 'ResetCheck', folderUris: [validUri] }), 'utf8');
  assert.equal(lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir }).name, 'ResetCheck');
  assert.equal(
    lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir, allowCachedOnly: true }).found,
    true,
  );
  lsMod.resetProjectMetadataCache();
  assert.equal(
    lsMod.getProjectMetadataSync(pid, { projectsDir: env.projectsDir, allowCachedOnly: true }).found,
    false,
  );
  unlinkSync(cfgPath);
});

test('Security R1-B (P1-1, P1-3, P2-1, P2-4, P2-5): symlink escape/symmetry, foreign unregistered conv projectId, linked worktree claim guard, and non-path baseDir invariant', async (t) => {
  const env = createIsolatedEnv(t, 'pt-r1-isolation-');
  const picturesDir = join(env.tempRoot, 'Pictures');
  const outsideDir = join(env.tempRoot, 'outside-escape');
  const extPicturesLink = join(env.tempRoot, 'ext-pictures-link');
  const mainMountedRepo = join(env.tempRoot, 'mounted-main-repo');
  const nestedSubRepo = join(picturesDir, 'nested-repo');
  const sharedDir = join(env.tempRoot, 'shared-r1');
  const staleThreadDir = join(env.tempRoot, 'stale-historical-dir');
  mkdirSync(picturesDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(sharedDir, { recursive: true });
  mkdirSync(staleThreadDir, { recursive: true });
  initGitRepo(mainMountedRepo);
  initGitRepo(nestedSubRepo);

  const picturesEscapeLink = join(picturesDir, 'link-escape');
  let createdInternalEscape = false;
  let createdExtLink = false;
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    symlinkSync(outsideDir, picturesEscapeLink, dirLinkType);
    createdInternalEscape = true;
  } catch {
    // Ignore if OS forbids junction/dir symlink
  }
  try {
    symlinkSync(picturesDir, extPicturesLink, dirLinkType);
    createdExtLink = true;
  } catch {
    // Ignore if OS forbids junction/dir symlink
  }

  const mlbPid = 'pid-mlb-r1-001';
  const mlbKey = `project:${mlbPid}`;
  const otherUnregPid = 'pid-foreign-unreg-999';
  const p21Pid = 'pid-p21-nonpath-002';
  const p21Key = `project:${p21Pid}`;
  const convOnlyKey = 'conv:conv-coord-convonly-003';
  const sharedPidA = 'pid-shared-r1-a';
  const sharedPidB = 'pid-shared-r1-b';

  writeAgyProjectConfig(env.projectsDir, mlbPid, {
    name: 'mlb',
    folders: [picturesDir, { path: mainMountedRepo, git: true }],
  });
  writeAgyProjectConfig(env.projectsDir, sharedPidA, { name: 'SharedA', folders: [sharedDir] });
  writeAgyProjectConfig(env.projectsDir, sharedPidB, { name: 'SharedB', folders: [sharedDir] });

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
        if (cid === 'conv-unreg-foreign') {
          res.end(
            JSON.stringify({
              conversation: {
                id: cid,
                metadata: { projectId: otherUnregPid },
                annotations: { title: 'Unregistered Foreign Chat' },
              },
            }),
          );
          return;
        }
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
  const mockLsAddr = `127.0.0.1:${mockLs.address().port}`;

  const { storeMod, restore } = await importIsolatedModules(env, { lsAddress: mockLsAddr });
  t.after(restore);

  const normMainRepo = storeMod.normalizeKey(mainMountedRepo);
  const reg = storeMod.loadRegistry({ bypassCache: true });
  reg.coordinators[mlbKey] = {
    key: mlbKey,
    conversationId: 'conv-coord-mlb-r1',
    projectId: mlbPid,
    projectName: 'mlb',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] mlb',
  };
  // P1-3: independent path claim (thread) on mainMountedRepo without a coordinator
  reg.threads['pt-indep-main'] = {
    threadId: 'pt-indep-main',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: normMainRepo,
    workspacePath: mainMountedRepo,
    repoRoot: mainMountedRepo,
    title: 'Standalone thread claiming mainRepo',
    status: 'IDLE',
    archived: false,
  };
  // P2-1: project:* & conv:* coordinators (workspacePath='') with stale workspacePath on historical threads
  reg.coordinators[p21Key] = {
    key: p21Key,
    conversationId: 'conv-coord-p21',
    projectId: p21Pid,
    projectName: 'P21Proj',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] P21Proj',
  };
  reg.threads['pt-p21-stale'] = {
    threadId: 'pt-p21-stale',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: p21Key,
    workspacePath: staleThreadDir,
    repoRoot: staleThreadDir,
    projectId: p21Pid,
    title: 'Historical thread with stale dir',
    status: 'IDLE',
    archived: false,
  };
  reg.coordinators[convOnlyKey] = {
    key: convOnlyKey,
    conversationId: 'conv-coord-convonly-003',
    projectId: 'pid-convonly-p21',
    projectName: 'ConvOnly',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] ConvOnly',
  };
  reg.threads['pt-convonly-stale'] = {
    threadId: 'pt-convonly-stale',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: convOnlyKey,
    workspacePath: staleThreadDir,
    repoRoot: staleThreadDir,
    projectId: 'pid-convonly-p21',
    title: 'Historical conv thread with stale dir',
    status: 'IDLE',
    archived: false,
  };
  storeMod.saveRegistry(reg);

  // Also test P2-1 when knownCoord omits projectId while scopeThreads has it
  const regNoCoordPidKey = 'project:pid-thread-only-004';
  const reg2 = storeMod.loadRegistry({ bypassCache: true });
  reg2.threads['pt-thread-only-pid'] = {
    threadId: 'pt-thread-only-pid',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: regNoCoordPidKey,
    workspacePath: staleThreadDir,
    repoRoot: staleThreadDir,
    projectId: 'pid-thread-only-004',
    title: 'Thread only projectId',
    status: 'IDLE',
    archived: false,
  };
  // Shared coordinators
  reg2.coordinators[`project:${sharedPidA}`] = {
    key: `project:${sharedPidA}`,
    conversationId: 'conv-coord-shared-r1-a',
    projectId: sharedPidA,
    projectName: 'SharedA',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] SharedA',
  };
  reg2.coordinators[`project:${sharedPidB}`] = {
    key: `project:${sharedPidB}`,
    conversationId: 'conv-coord-shared-r1-b',
    projectId: sharedPidB,
    projectName: 'SharedB',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] SharedB',
  };
  storeMod.saveRegistry(reg2);

  // P2-4 symlink escape inside Pictures MUST be blocked across full, fast, and snapshot paths
  if (createdInternalEscape) {
    const escScope = await storeMod.resolveProjectScope({ workspacePath: picturesEscapeLink });
    assert.notEqual(escScope.scopeKey, mlbKey, 'Pictures/link -> outsideDir must NOT resolve into mlb');
    assert.equal(
      storeMod.resolveFastKnownDecisionScopeSync({ workspacePath: picturesEscapeLink }),
      null,
      'Fast path must reject Pictures/link -> outsideDir',
    );
    assert.equal(
      storeMod.resolveFastKnownDecisionScopeSync({
        workspaceKey: mlbKey,
        workspacePath: picturesEscapeLink,
      }),
      null,
      'Explicit workspaceKey + Pictures/link -> outsideDir must fail closed',
    );
    const escSnap = storeMod.buildCachedStateSnapshot({ workspacePath: picturesEscapeLink });
    assert.notEqual(escSnap.scopeKey, mlbKey);
    assert.equal(escSnap.coordinator, null);
  }

  // P2-4 symmetry: external symlink pointing INTO mounted Pictures resolves identically across full & fast paths
  if (createdExtLink) {
    const extFull = await storeMod.resolveProjectScope({ workspacePath: extPicturesLink });
    assert.equal(extFull.scopeKey, mlbKey);
    const extFastDirect = storeMod.resolveFastKnownDecisionScopeSync({
      workspaceKey: mlbKey,
      workspacePath: extPicturesLink,
    });
    assert.equal(extFastDirect?.scopeKey, mlbKey, 'tryFastResolveKnownScopeFromKey must support external symlink into mounted folderUris');
    const extFast = storeMod.resolveFastKnownDecisionScopeSync({ workspacePath: extPicturesLink });
    assert.equal(extFast?.scopeKey, mlbKey);
  }

  // Also nested .git inside mounted folder stays rejected by fast path + full path
  assert.equal(
    storeMod.resolveFastKnownDecisionScopeSync({ workspaceKey: mlbKey, workspacePath: nestedSubRepo }),
    null,
  );

  // P1-1: unregistered conversation belonging to another projectId MUST NOT fall back to realCoords (mlb)
  const unregForeignScope = await storeMod.resolveProjectScope({
    workspacePath: picturesDir,
    conversationId: 'conv-unreg-foreign',
  });
  assert.notEqual(
    unregForeignScope.scopeKey,
    mlbKey,
    'P1-1: unregistered conv with foreign convMeta.projectId must NOT fall back to mlb',
  );
  assert.equal(unregForeignScope.scopeKey, storeMod.normalizeKey(picturesDir));

  // P1-3: external linked worktree of mainMountedRepo (which has an independent claim in reg.threads) must NOT hijack mainMountedRepo into mlb
  const extWt = join(env.tempRoot, 'ext-linked-wt');
  execFileSync('git', ['worktree', 'add', '-b', 'wt/independent-claim', extWt], {
    cwd: mainMountedRepo,
    stdio: 'ignore',
  });
  const wtScope = await storeMod.resolveProjectScope({ workspacePath: extWt });
  assert.notEqual(wtScope.scopeKey, mlbKey, 'P1-3: linked worktree must NOT hijack main repo with independent thread claim');
  assert.equal(
    storeMod.resolveFastKnownDecisionScopeSync({ workspaceKey: mlbKey, workspacePath: extWt }),
    null,
    'P1-3: tryFastResolveKnownScopeFromKey must reject linked worktree when mainRepo has independent claim',
  );
  const wtSnap = storeMod.buildCachedStateSnapshot({ workspacePath: extWt });
  assert.notEqual(wtSnap.scopeKey, mlbKey);

  // P2-1: project:* & conv:* scopes NEVER inherit baseDir from historical scopeThreads
  for (const k of [p21Key, convOnlyKey, regNoCoordPidKey]) {
    const fastNonPath = storeMod.resolveFastKnownDecisionScopeSync({ workspaceKey: k });
    assert.ok(fastNonPath, `Non-path key ${k} should fast resolve`);
    assert.equal(fastNonPath.baseDir, '', `P2-1: ${k} fast baseDir must stay empty despite stale thread paths`);
  }
  for (const snapInput of [
    { expectedKey: p21Key, args: { projectId: p21Pid } },
    { expectedKey: convOnlyKey, args: { coordinatorId: 'conv-coord-convonly-003' } },
    { expectedKey: regNoCoordPidKey, args: { projectId: 'pid-thread-only-004' } },
  ]) {
    const snapNonPath = storeMod.buildCachedStateSnapshot(snapInput.args);
    assert.equal(snapNonPath.scopeKey, snapInput.expectedKey);
    assert.equal(snapNonPath.hasWorkspace, false, `P2-1: ${snapInput.expectedKey} snapshot hasWorkspace must be false`);
    assert.equal(snapNonPath.workspacePath, '', `P2-1: ${snapInput.expectedKey} snapshot workspacePath must be empty`);
  }
  const fastThreadOnlyPid = storeMod.resolveFastKnownDecisionScopeSync({
    workspaceKey: regNoCoordPidKey,
  });
  assert.equal(fastThreadOnlyPid?.projectId, 'pid-thread-only-004', 'P2-1: fast scope must recover scopeProjId when knownCoord is absent');
});

test('Security R1-C (P1-2 & P2-5): saveSettingsWithFastResponse refuses conflicting projectId and ignores ambient host conversationId as shared-folder write anchor', async (t) => {
  const env = createIsolatedEnv(t, 'pt-r1-settings-');
  const picturesDir = join(env.tempRoot, 'Pictures');
  const sharedDir = join(env.tempRoot, 'SharedSettings');
  const repoA = join(env.tempRoot, 'repo-a-settings');
  mkdirSync(picturesDir, { recursive: true });
  mkdirSync(sharedDir, { recursive: true });
  initGitRepo(repoA);

  const mlbPid = 'pid-mlb-settings-001';
  const mlbKey = `project:${mlbPid}`;
  const repoAPid = 'pid-repo-a-settings-002';
  const sharedPidA = 'pid-shared-set-a';
  const sharedPidB = 'pid-shared-set-b';
  const sharedKeyB = `project:${sharedPidB}`;

  writeAgyProjectConfig(env.projectsDir, mlbPid, { name: 'mlb', folders: [picturesDir] });
  writeAgyProjectConfig(env.projectsDir, sharedPidA, { name: 'SharedA', folders: [sharedDir] });
  writeAgyProjectConfig(env.projectsDir, sharedPidB, { name: 'SharedB', folders: [sharedDir] });

  const { lsMod, storeMod, restore } = await importIsolatedModules(env);
  t.after(restore);

  const normRepoA = storeMod.normalizeKey(repoA);
  const reg = storeMod.loadRegistry({ bypassCache: true });
  reg.coordinators[mlbKey] = {
    key: mlbKey,
    conversationId: 'conv-coord-mlb-set',
    projectId: mlbPid,
    projectName: 'mlb',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] mlb',
  };
  reg.coordinators[normRepoA] = {
    key: normRepoA,
    conversationId: 'conv-coord-repo-a-set',
    projectId: repoAPid,
    projectName: 'RepoA',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] RepoA',
  };
  reg.coordinators[`project:${sharedPidA}`] = {
    key: `project:${sharedPidA}`,
    conversationId: 'conv-coord-shared-set-a',
    projectId: sharedPidA,
    projectName: 'SharedA',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] SharedA',
  };
  reg.coordinators[sharedKeyB] = {
    key: sharedKeyB,
    conversationId: 'conv-coord-shared-set-b',
    projectId: sharedPidB,
    projectName: 'SharedB',
    workspacePath: '',
    repoRoot: '',
    title: '[Coordinator] SharedB',
  };
  storeMod.saveRegistry(reg);

  // 1. Conflicting explicit projectId on mounted Pictures MUST fail closed (never strip projectId to merge into mlb!)
  const conflictMounted = await storeMod.saveSettingsWithFastResponse({
    scope: 'project',
    workspacePath: picturesDir,
    projectId: 'pid-wrong-project-999',
    worktreeModel: 'must-not-write-mlb',
  });
  assert.equal(conflictMounted.ok, false);
  assert.equal(conflictMounted.statusCode, 403);
  assert.equal(conflictMounted.errorCode, 'forbidden_cross_project');

  // 2. Conflicting explicit projectId on bound repoA MUST fail closed
  const conflictBoundRepo = await storeMod.saveSettingsWithFastResponse({
    scope: 'project',
    workspacePath: repoA,
    projectId: 'pid-wrong-project-999',
    worktreeModel: 'must-not-write-repoa',
  });
  assert.equal(conflictBoundRepo.ok, false);
  assert.equal(conflictBoundRepo.statusCode, 403);
  assert.equal(conflictBoundRepo.errorCode, 'forbidden_cross_project');

  // 3. Shared folder with ONLY ambient host conversationId (no workspaceKey/coordinatorId/projectId) MUST NOT hijack SharedB
  const sharedAmbientHostRes = await storeMod.saveSettingsWithFastResponse({
    scope: 'project',
    workspacePath: sharedDir,
    conversationId: 'conv-coord-shared-set-b',
    worktreeModel: 'must-not-hijack-shared-b',
  });
  assert.notEqual(sharedAmbientHostRes.scopeKey, sharedKeyB);

  // 4. Shared folder with consistent explicit coordinatorId + projectId succeeds on SharedB
  const sharedExplicitRes = await storeMod.saveSettingsWithFastResponse({
    scope: 'project',
    workspacePath: sharedDir,
    coordinatorId: 'conv-coord-shared-set-b',
    projectId: sharedPidB,
    worktreeModel: 'allowed-shared-b',
  });
  assert.equal(sharedExplicitRes.ok, true);
  assert.equal(sharedExplicitRes.scopeKey, sharedKeyB);

  const unboundFallbackDir = join(env.tempRoot, 'unbound-settings-fallback');
  mkdirSync(unboundFallbackDir, { recursive: true });

  // 4b. hasExplicitWs async fallback (L6612-L6620) MUST reject foreign coordinatorId via 403
  const conflictAsyncFallback = await storeMod.saveSettingsWithFastResponse({
    scope: 'project',
    workspacePath: unboundFallbackDir,
    coordinatorId: 'conv-coord-shared-set-b',
    worktreeModel: 'must-not-write-unbound-foreign-coord',
  });
  assert.equal(conflictAsyncFallback.ok, false);
  assert.equal(conflictAsyncFallback.statusCode, 403);
  assert.equal(conflictAsyncFallback.errorCode, 'forbidden_cross_project');

  // 4c. !hasExplicitWs branch (L6628-L6644 & exit guard) MUST reject conflicting projectId on repo & project:* scopes via 403
  const conflictNoWsRepo = await storeMod.saveSettingsWithFastResponse({
    scope: 'project',
    coordinatorId: 'conv-coord-repo-a-set',
    projectId: 'pid-wrong-project-999',
    worktreeModel: 'must-not-write-nows-repo',
  });
  assert.equal(conflictNoWsRepo.ok, false);
  assert.equal(conflictNoWsRepo.statusCode, 403);
  assert.equal(conflictNoWsRepo.errorCode, 'forbidden_cross_project');

  const conflictNoWsProj = await storeMod.saveSettingsWithFastResponse({
    scope: 'project',
    coordinatorId: 'conv-coord-shared-set-b',
    projectId: 'pid-wrong-project-999',
    worktreeModel: 'must-not-write-nows-sharedb',
  });
  assert.equal(conflictNoWsProj.ok, false);
  assert.equal(conflictNoWsProj.statusCode, 403);
  assert.equal(conflictNoWsProj.errorCode, 'forbidden_cross_project');

  // 5. No-workspace + unregistered conversationId forwards custom projectsDir cleanly through resolveProjectScope (L6634) & getEffectiveSettings
  const customProjectsDir = join(env.tempRoot, 'custom-set-projects');
  const customOnlyPid = 'pid-custom-only-nows';
  const customOnlyKey = `project:${customOnlyPid}`;
  writeAgyProjectConfig(customProjectsDir, customOnlyPid, {
    name: 'mlb-custom-dir',
    folders: [picturesDir],
  });
  const customLs = http.createServer((req, res) => {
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
      if (req.url?.endsWith('/GetConversation') && body.conversationId === 'conv-unreg-custom-dir') {
        res.end(
          JSON.stringify({
            conversation: {
              id: 'conv-unreg-custom-dir',
              metadata: { projectId: customOnlyPid },
              annotations: { title: 'Custom Dir Session' },
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise((r) => customLs.listen(0, '127.0.0.1', r));
  t.after(() => {
    try {
      customLs.closeAllConnections?.();
    } catch {
      // Ignore close errors
    }
    return new Promise((r) => customLs.close(() => r()));
  });
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${customLs.address().port}`;
  lsMod.resetLsEndpointCache();

  const noWsSave = await storeMod.saveSettingsWithFastResponse(
    {
      scope: 'project',
      conversationId: 'conv-unreg-custom-dir',
      worktreeModel: 'mlb-custom-model',
    },
    { projectsDir: customProjectsDir },
  );
  assert.equal(noWsSave.ok, true);
  assert.equal(noWsSave.scopeKey, customOnlyKey);
  assert.equal(noWsSave.projectName, 'mlb-custom-dir');

  const finalSettings = storeMod.loadSettings();
  assert.equal(finalSettings.projects[customOnlyKey]?.worktreeModel, 'mlb-custom-model');
  assert.equal(finalSettings.projects[sharedKeyB]?.worktreeModel, 'allowed-shared-b');
  assert.equal(finalSettings.projects[normRepoA]?.worktreeModel, undefined);
  assert.equal(finalSettings.projects[storeMod.normalizeKey(picturesDir)], undefined);
  assert.equal(finalSettings.projects[storeMod.normalizeKey(unboundFallbackDir)], undefined);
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

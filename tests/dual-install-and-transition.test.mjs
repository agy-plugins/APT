import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

import {
  buildTestChildEnv,
  makeTestTempDir,
  removeTestTempDir,
} from './helpers/test-tmp.mjs';

import {
  buildManualRemoveCommand,
  inspectPluginInstallGuard,
  resolveDefaultPluginRoot,
} from '../lib/install-guard.mjs';
import { getStateDir } from '../lib/ls-client.mjs';
import { ensureStateDirMigrated, resetStateMigrationCache } from '../lib/migration.mjs';
import { discoverSlashCatalog, resetSlashCatalogCache } from '../lib/slash-commands.mjs';
import { loadRegistry, normalizeKey } from '../lib/store.mjs';
import { resolveDefaultPluginDir } from '../lib/updater.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '..');

function makeTempSandbox(t, prefix = 'apt-guard-') {
  const root = makeTestTempDir(prefix);
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const configDir = join(geminiDir, 'config');
  const pluginsDir = join(configDir, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const envBackup = {
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    APT_PLUGIN_ROOT: process.env.APT_PLUGIN_ROOT,
    PROJECT_THREADS_PLUGIN_ROOT: process.env.PROJECT_THREADS_PLUGIN_ROOT,
  };
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  resetStateMigrationCache();
  resetSlashCatalogCache();

  t.after(() => {
    resetStateMigrationCache();
    resetSlashCatalogCache();
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(root);
  });

  return { root, geminiDir, appDataDir, configDir, pluginsDir };
}

function makeFakeElement(id = '') {
  const classes = new Set();
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    id,
    hidden: false,
    disabled: false,
    textContent: '',
    value: '',
    title: '',
    innerHTML: '',
    children: [],
    scrolledIntoView: false,
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, force) => {
        if (force === true) classes.add(name);
        else if (force === false) classes.delete(name);
        else if (classes.has(name)) classes.delete(name);
        else classes.add(name);
      },
      contains: (name) => classes.has(name),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: async (ev) => {
      for (const fn of listeners.get(ev.type) || []) {
        await fn(ev);
      }
    },
    click: async (ev = {}) => {
      for (const fn of listeners.get('click') || []) {
        await fn({ currentTarget: el, target: el, ...ev });
      }
    },
    scrollIntoView: () => {
      el.scrolledIntoView = true;
    },
  };
  return el;
}

function extractFunctionSource(src, name) {
  const sig = `function ${name}(`;
  const asyncSig = `async function ${name}(`;
  let start = src.indexOf(sig);
  const asyncIdx = src.indexOf(asyncSig);
  if (asyncIdx !== -1 && (start === -1 || asyncIdx < start)) start = asyncIdx;
  if (start === -1) return '';
  let depth = 0;
  let inBrace = false;
  for (let i = start; i < src.length; i += 1) {
    if (src[i] === '{') {
      depth += 1;
      inBrace = true;
    } else if (src[i] === '}') {
      depth -= 1;
      if (inBrace && depth === 0) return src.slice(start, i + 1);
    }
  }
  return '';
}

function extractI18nSource(appJs) {
  const start = appJs.indexOf('const I18N = {');
  let depth = 0;
  let inBrace = false;
  for (let i = start; i < appJs.length; i += 1) {
    if (appJs[i] === '{') {
      depth += 1;
      inBrace = true;
    } else if (appJs[i] === '}') {
      depth -= 1;
      if (inBrace && depth === 0) {
        return appJs.slice(start, i + 1);
      }
    }
  }
  throw new Error('Could not extract I18N from sidecars/threads/app.js');
}

test('install-guard classifies clean, dual_install (critical/warning), legacy_dir_inplace, custom repo clones, and JSONC config safely', (t) => {
  // 1. Clean v2.0 install + outside-repo dev process -> zero false conflict
  const cleanBox = makeTempSandbox(t, 'apt-guard-clean-');
  const cleanAptDir = join(cleanBox.pluginsDir, 'apt');
  mkdirSync(cleanAptDir, { recursive: true });
  writeFileSync(
    join(cleanAptDir, 'plugin.json'),
    JSON.stringify({ name: 'apt', displayName: 'APT', version: '2.0.0', repository: 'https://github.com/agy-plugins/APT' }),
    'utf8',
  );
  const cleanRes = inspectPluginInstallGuard({ geminiDir: cleanBox.geminiDir, pluginRoot: cleanAptDir });
  assert.equal(cleanRes.status, 'clean');
  assert.equal(cleanRes.hasConflict, false);
  assert.equal(cleanRes.severity, 'none');

  const outsideRes = inspectPluginInstallGuard({ geminiDir: cleanBox.geminiDir, pluginRoot: REPO_ROOT });
  assert.equal(outsideRes.status, 'clean');
  assert.equal(outsideRes.hasConflict, false);

  // 2. Dual install (enabled / JSONC / unknown -> critical, disabled -> warning), never auto-deletes directories
  const dualBox = makeTempSandbox(t, 'apt-guard-dual-');
  const aptCopy = join(dualBox.pluginsDir, 'apt');
  const oldCopy = join(dualBox.pluginsDir, 'project-threads');
  const customClone = join(dualBox.pluginsDir, 'apt-dev-fork');
  mkdirSync(aptCopy, { recursive: true });
  mkdirSync(oldCopy, { recursive: true });
  mkdirSync(customClone, { recursive: true });

  writeFileSync(join(aptCopy, 'plugin.json'), JSON.stringify({ name: 'apt', version: '2.0.0' }), 'utf8');
  writeFileSync(join(oldCopy, 'plugin.json'), JSON.stringify({ name: 'project-threads', version: '1.3.3' }), 'utf8');
  writeFileSync(
    join(customClone, 'plugin.json'),
    JSON.stringify({ name: 'custom-clone', repository: 'https://github.com/ShawnJim/antigravity-project-threads.git' }),
    'utf8',
  );

  // JSONC config with comments + trailing commas where old copy is enabled -> critical
  writeFileSync(
    join(dualBox.configDir, 'config.json'),
    `{\n  // User JSONC config\n  "plugins": {\n    "apt": { "enabled": true },\n    "project-threads": { "enabled": true },\n    "custom-clone": { "enabled": false },\n  }\n}\n`,
    'utf8',
  );
  const critRes = inspectPluginInstallGuard({ geminiDir: dualBox.geminiDir, pluginRoot: aptCopy });
  assert.equal(critRes.status, 'dual_install');
  assert.equal(critRes.hasConflict, true);
  assert.equal(critRes.severity, 'critical');
  assert.equal(critRes.installs.length, 3);
  assert.equal(critRes.conflicts.length, 2);
  assert.ok(critRes.fingerprint.startsWith('dual_install:critical:'));
  for (const c of critRes.conflicts) {
    assert.ok(c.removeCommand.length > 0);
    assert.equal(existsSync(c.dirPath), true, 'install-guard must never auto-delete directories');
  }

  // Disable both conflicting copies -> warning (never disappears while folder exists)
  writeFileSync(
    join(dualBox.configDir, 'config.json'),
    JSON.stringify({
      plugins: {
        apt: { enabled: true },
        'project-threads': { enabled: false },
        'custom-clone': { enabled: false },
      },
    }),
    'utf8',
  );
  const warnRes = inspectPluginInstallGuard({ geminiDir: dualBox.geminiDir, pluginRoot: aptCopy });
  assert.equal(warnRes.status, 'dual_install');
  assert.equal(warnRes.hasConflict, true);
  assert.equal(warnRes.severity, 'warning');

  // 3. In-place upgrade inside plugins/project-threads with manifest name: 'apt' -> zero false conflict!
  const inplaceBox = makeTempSandbox(t, 'apt-guard-inplace-');
  const inplaceDir = join(inplaceBox.pluginsDir, 'project-threads');
  mkdirSync(inplaceDir, { recursive: true });
  writeFileSync(
    join(inplaceDir, 'plugin.json'),
    JSON.stringify({ name: 'apt', displayName: 'APT', version: '2.0.0' }),
    'utf8',
  );
  const inplaceRes = inspectPluginInstallGuard({ geminiDir: inplaceBox.geminiDir, pluginRoot: inplaceDir });
  assert.equal(inplaceRes.status, 'legacy_dir_inplace');
  assert.equal(inplaceRes.hasConflict, false);
  assert.equal(inplaceRes.severity, 'info');
  assert.equal(inplaceRes.inplaceDirMismatch, true);

  // Command formatting
  assert.match(
    buildManualRemoveCommand('C:\\test\\dir', 'win32'),
    /^Remove-Item -LiteralPath 'C:\\test\\dir' -Recurse -Force$/,
  );
  assert.match(buildManualRemoveCommand('/tmp/apt-old', 'linux'), /^rm -rf -- '\/tmp\/apt-old'$/);
});

test('P1-1 & P2-3(3): buildManualRemoveCommand escapes curly quotes, wildcards, subexpressions, backticks and rejects control chars', () => {
  // Windows PowerShell: -LiteralPath + single-quoted literal escaping ASCII & Unicode curly single quotes
  const hostileWin = "C:\\[work]\\$(whoami)`dir`“curly”’single‘quote'end";
  const winCmd = buildManualRemoveCommand(hostileWin, 'win32');
  assert.equal(
    winCmd,
    "Remove-Item -LiteralPath 'C:\\[work]\\$(whoami)`dir`“curly”''single''quote''end' -Recurse -Force",
  );
  assert.match(winCmd, /-LiteralPath '/);
  assert.equal(winCmd.includes('"'), false);

  // Additional Unicode single quote variants U+201A / U+201B
  assert.equal(
    buildManualRemoveCommand("C:\\a\u201ab\u201bc", 'win32'),
    "Remove-Item -LiteralPath 'C:\\a''b''c' -Recurse -Force",
  );

  // POSIX: end-of-options '--' + single-quote safe escaping
  assert.equal(
    buildManualRemoveCommand("/tmp/-evil/[dir]/$(id)`x`“q”'tail", 'linux'),
    "rm -rf -- '/tmp/-evil/[dir]/$(id)`x`“q”'\\''tail'",
  );

  // Control characters / Pastejacking vectors (newline, CR, ESC, NUL, DEL) must return empty string
  for (const evil of [
    '/tmp/apt\nrm -rf /',
    '/tmp/apt\r\necho pwn',
    '/tmp/apt\x1b[31m',
    '/tmp/apt\x00null',
    '/tmp/apt\x7fdel',
    '/tmp/apt\n',
    '\x1bC:\\plugins\\apt',
  ]) {
    assert.equal(buildManualRemoveCommand(evil, 'win32'), '', `win32 must reject control chars in ${JSON.stringify(evil)}`);
    assert.equal(buildManualRemoveCommand(evil, 'linux'), '', `linux must reject control chars in ${JSON.stringify(evil)}`);
  }
});

test('slash-commands supports dual-key [manifestName, dirName] config lookup and exports pluginId', (t) => {
  const box = makeTempSandbox(t, 'apt-slash-dual-');
  const pluginDir = join(box.pluginsDir, 'project-threads');
  const skillDir = join(pluginDir, 'skills', 'coord');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'apt', displayName: 'APT', version: '2.0.0' }),
    'utf8',
  );
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: coord\ndescription: Coordinate\n---\nBody',
    'utf8',
  );

  // Enabled under manifestName 'apt' while installed in 'project-threads/' dir
  writeFileSync(
    join(box.configDir, 'config.json'),
    JSON.stringify({ plugins: { apt: { enabled: true }, 'project-threads': { enabled: false } } }),
    'utf8',
  );
  const catEnabled = discoverSlashCatalog({ geminiDir: box.geminiDir, appDataDir: box.appDataDir, forceRefresh: true });
  const coordEnabled = catEnabled.skills.find((s) => s.name === 'coord');
  assert.ok(coordEnabled);
  assert.equal(coordEnabled.pluginId, 'apt');
  assert.equal(coordEnabled.pluginName, 'APT');

  // Disabled via manifestName 'apt'
  writeFileSync(
    join(box.configDir, 'config.json'),
    JSON.stringify({ plugins: { apt: { enabled: false } } }),
    'utf8',
  );
  const catDisabled = discoverSlashCatalog({ geminiDir: box.geminiDir, appDataDir: box.appDataDir, forceRefresh: true });
  assert.equal(catDisabled.skills.some((s) => s.name === 'coord'), false);

  // Disabled via legacy dirName fallback when manifestName not present
  writeFileSync(
    join(box.configDir, 'config.json'),
    JSON.stringify({ plugins: { 'project-threads': { enabled: false } } }),
    'utf8',
  );
  const catDirDisabled = discoverSlashCatalog({ geminiDir: box.geminiDir, appDataDir: box.appDataDir, forceRefresh: true });
  assert.equal(catDirDisabled.skills.some((s) => s.name === 'coord'), false);
});

test('Sidecar rev 17 exposes installGuard, migrationNotice, POST /api/migration_notice_dismiss persistence & restart survival', async (t) => {
  const box = makeTempSandbox(t, 'apt-sidecar-mig-');
  const repoDir = join(box.root, 'repo-demo');
  mkdirSync(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });

  // Setup dual install
  const aptDir = join(box.pluginsDir, 'apt');
  const legacyPluginDir = join(box.pluginsDir, 'project-threads');
  mkdirSync(aptDir, { recursive: true });
  mkdirSync(legacyPluginDir, { recursive: true });
  writeFileSync(join(aptDir, 'plugin.json'), JSON.stringify({ name: 'apt', version: '2.0.0' }), 'utf8');
  writeFileSync(join(legacyPluginDir, 'plugin.json'), JSON.stringify({ name: 'project-threads', version: '1.3.3' }), 'utf8');
  writeFileSync(
    join(box.configDir, 'config.json'),
    JSON.stringify({ plugins: { apt: { enabled: true }, 'project-threads': { enabled: true } } }),
    'utf8',
  );

  // Setup legacy state for automatic migration
  const legacyStateDir = join(box.appDataDir, 'project-threads');
  mkdirSync(legacyStateDir, { recursive: true });
  const normKey = normalizeKey(repoDir);
  writeFileSync(
    join(legacyStateDir, 'registry.json'),
    JSON.stringify({
      version: 1,
      coordinators: {
        [normKey]: {
          key: normKey,
          conversationId: 'coord-legacy-99',
          workspacePath: repoDir,
          repoRoot: repoDir,
          title: '[Coordinator] repo-demo',
          directiveVersion: 18,
        },
      },
      threads: {},
      decisions: {},
    }),
    'utf8',
  );

  const sdkShimPath = join(box.root, 'sidecar-sdk-stub.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response {
      constructor(body, opts = {}) { this.body = body; this.opts = opts; }
    }
    export class SidecarApp {
      constructor() { this.routes = []; globalThis.__LAST_SIDECAR_APP = this; }
      page(path, handler) { this.routes.push({ method: 'PAGE', path, handler }); }
      api(path, handler, method = 'GET') { this.routes.push({ method, path, handler }); }
      run() {}
      listen() {}
      start() {}
    }
    `,
    'utf8',
  );
  const loaderHookPath = join(box.root, 'sdk-loader.mjs');
  writeFileSync(
    loaderHookPath,
    `import { pathToFileURL } from 'node:url';
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === 'sidecar_sdk') {
        return { url: pathToFileURL(${JSON.stringify(sdkShimPath)}).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
    `,
    'utf8',
  );

  const runSidecarProbe = async (actionsFn) => {
    const mainUrl = pathToFileURL(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs')).href;
    const driverPath = join(box.root, `probe-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
    writeFileSync(
      driverPath,
      `import { register } from 'node:module';
      import { pathToFileURL } from 'node:url';
      register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
      await import(${JSON.stringify(mainUrl)});
      const app = globalThis.__LAST_SIDECAR_APP;
      const findRoute = (method, path) => app.routes.find((r) => r.method === method && r.path === path)?.handler;
      const result = await (${actionsFn.toString()})(findRoute, ${JSON.stringify(repoDir)});
      process.stdout.write(JSON.stringify(result));
      process.exit(0);
      `,
      'utf8',
    );
    const { stdout, stderr } = await execFileAsync(process.execPath, [driverPath], {
      env: buildTestChildEnv(
        {
          ANTIGRAVITY_GEMINI_DIR: box.geminiDir,
          ANTIGRAVITY_APP_DATA_DIR: box.appDataDir,
          APT_PLUGIN_ROOT: aptDir,
        },
        { tempRoot: box.root },
      ),
      encoding: 'utf8',
    });
    return { parsed: JSON.parse(stdout), stderr };
  };

  // Run 1: detects dual_install warning on stderr, exposes rev 17 + 23 caps + installGuard + visible migrationNotice, then dismisses
  const run1 = await runSidecarProbe(async (findRoute, wsPath) => {
    const stateH = findRoute('GET', '/api/state');
    const settingsH = findRoute('GET', '/api/settings');
    const dismissPost = findRoute('POST', '/api/migration_notice_dismiss');
    const sBefore = await stateH({ workspace: wsPath });
    const setRes = await settingsH({ workspace: wsPath });
    const dismissRes = await dismissPost({
      workspaceKey: sBefore.scopeKey,
      coordinatorId: sBefore.coordinator?.conversationId || '',
    });
    const sAfter = await stateH({ workspace: wsPath });
    return { sBefore, setRes, dismissRes, sAfter };
  });

  assert.match(run1.stderr, /WARNING: Duplicate APT/);
  const { sBefore, setRes, dismissRes, sAfter } = run1.parsed;
  assert.equal(sBefore.serverInfo.apiRevision, 33);
  assert.equal(sBefore.serverInfo.capabilities.includes('dual_install_guard'), true);
  assert.equal(sBefore.serverInfo.capabilities.includes('migration_transition_notice'), true);
  assert.equal(sBefore.serverInfo.capabilities.length, 43);
  assert.equal(sBefore.serverInfo.installGuard.status, 'dual_install');
  assert.equal(sBefore.serverInfo.installGuard.severity, 'critical');
  assert.equal(setRes.serverInfo.installGuard.status, 'dual_install');
  assert.equal(sBefore.migrationNotice.visible, true);
  assert.equal(sBefore.migrationNotice.activeCoordinatorIsLegacy, true);
  assert.equal(dismissRes.ok, true);
  assert.equal(dismissRes.action, 'migration_notice_dismiss');
  assert.equal(dismissRes.migrationNotice.visible, false);
  assert.equal(sAfter.migrationNotice.visible, false);

  // Run 2 (fresh process restart): dismissal persists permanently on disk
  const run2 = await runSidecarProbe(async (findRoute, wsPath) => {
    const stateH = findRoute('GET', '/api/state');
    return await stateH({ workspace: wsPath });
  });
  assert.equal(run2.parsed.migrationNotice.visible, false);
  assert.equal(run2.parsed.migrationNotice.dismissed, true);

  // Env var fallback check (APT_PLUGIN_ROOT takes priority, PROJECT_THREADS_PLUGIN_ROOT still works)
  process.env.PROJECT_THREADS_PLUGIN_ROOT = legacyPluginDir;
  delete process.env.APT_PLUGIN_ROOT;
  assert.equal(resolveDefaultPluginRoot(), resolve(legacyPluginDir));
  assert.equal(resolveDefaultPluginDir(), resolve(legacyPluginDir));
  process.env.APT_PLUGIN_ROOT = aptDir;
  assert.equal(resolveDefaultPluginRoot(), resolve(aptDir));
  assert.equal(resolveDefaultPluginDir(), resolve(aptDir));
});

test('P0-1(2) & P2-3(1): POST /api/migration_notice_dismiss awaits resolveProjectScope, isolates projects A/B, and enforces fail-closed guards', async (t) => {
  const box = makeTempSandbox(t, 'apt-sidecar-auth-');
  const repoA = join(box.root, 'repo-alpha');
  const repoB = join(box.root, 'repo-beta');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoA });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoB });

  const aptDir = join(box.pluginsDir, 'apt');
  mkdirSync(aptDir, { recursive: true });
  writeFileSync(join(aptDir, 'plugin.json'), JSON.stringify({ name: 'apt', version: '2.0.0' }), 'utf8');

  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  const legacyStateDir = join(box.appDataDir, 'project-threads');
  mkdirSync(legacyStateDir, { recursive: true });
  writeFileSync(
    join(legacyStateDir, 'registry.json'),
    JSON.stringify({
      version: 1,
      coordinators: {
        [keyA]: {
          key: keyA,
          conversationId: 'coord-legacy-a',
          retiredCoordinatorIds: ['coord-retired-a'],
          workspacePath: repoA,
          repoRoot: repoA,
          title: '[Coordinator] Alpha',
          directiveVersion: 18,
        },
        [keyB]: {
          key: keyB,
          conversationId: 'coord-legacy-b',
          retiredCoordinatorIds: [],
          workspacePath: repoB,
          repoRoot: repoB,
          title: '[Coordinator] Beta',
          directiveVersion: 18,
        },
      },
      threads: {},
      decisions: {},
    }),
    'utf8',
  );

  const sdkShimPath = join(box.root, 'sidecar-sdk-stub.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response {
      constructor(body, opts = {}) { this.body = body; this.opts = opts; }
    }
    export class SidecarApp {
      constructor() { this.routes = []; globalThis.__LAST_SIDECAR_APP = this; }
      page(path, handler) { this.routes.push({ method: 'PAGE', path, handler }); }
      api(path, handler, method = 'GET') { this.routes.push({ method, path, handler }); }
      run() {}
      listen() {}
      start() {}
    }
    `,
    'utf8',
  );
  const loaderHookPath = join(box.root, 'sdk-loader.mjs');
  writeFileSync(
    loaderHookPath,
    `import { pathToFileURL } from 'node:url';
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === 'sidecar_sdk') {
        return { url: pathToFileURL(${JSON.stringify(sdkShimPath)}).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
    `,
    'utf8',
  );

  const mainUrl = pathToFileURL(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs')).href;
  const driverPath = join(box.root, 'probe-dual-auth.mjs');
  writeFileSync(
    driverPath,
    `import { register } from 'node:module';
    import { pathToFileURL } from 'node:url';
    register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
    await import(${JSON.stringify(mainUrl)});
    const app = globalThis.__LAST_SIDECAR_APP;
    const findRoute = (method, path) => app.routes.find((r) => r.method === method && r.path === path)?.handler;
    const stateH = findRoute('GET', '/api/state');
    const dismissPost = findRoute('POST', '/api/migration_notice_dismiss');

    const repoA = ${JSON.stringify(repoA)};
    const repoB = ${JSON.stringify(repoB)};
    const sA0 = await stateH({ workspace: repoA });
    const sB0 = await stateH({ workspace: repoB });

    // 1. Fail-closed rejections MUST fail and leave both notices intact
    const rEmpty = await dismissPost({});
    const rDismissAllNoScope = await dismissPost({ dismissAll: true });
    const rWildcard = await dismissPost({ scopeKey: '*' });
    const rProto = await dismissPost({ scopeKey: '__proto__' });
    const rCrossWsKey = await dismissPost({ workspace: repoA, workspaceKey: sB0.scopeKey });
    const rCrossScopeKey = await dismissPost({ workspace: repoA, scopeKey: sB0.scopeKey });
    const rWrongCoord = await dismissPost({ workspace: repoA, coordinatorId: 'coord-legacy-b' });
    const rRetiredCoord = await dismissPost({ workspace: repoA, coordinatorId: 'coord-retired-a' });
    const sBAfterRejects = await stateH({ workspace: repoB });

    // 2. Dismiss A by passing ONLY { workspace: repoA } (proving resolveProjectScope is properly awaited)
    const rWorkspaceOnlyA = await dismissPost({ workspace: repoA });
    const sAAfter = await stateH({ workspace: repoA });
    const sBAfterWorkspaceDismissA = await stateH({ workspace: repoB });

    // Even passing dismissAll: true from A must NOT dismiss B
    const rDismissAllScopedTry = await dismissPost({ workspace: repoA, dismissAll: true });
    const sBAfterA = await stateH({ workspace: repoB });

    // 3. Dismiss B cleanly as well
    const rWorkspaceOnlyB = await dismissPost({ workspace: repoB });
    const sBAfterOwn = await stateH({ workspace: repoB });

    process.stdout.write(JSON.stringify({
      sA0, sB0,
      rEmpty, rDismissAllNoScope, rWildcard, rProto, rCrossWsKey, rCrossScopeKey, rWrongCoord, rRetiredCoord,
      sBAfterRejects, rWorkspaceOnlyA, sAAfter, sBAfterWorkspaceDismissA,
      rDismissAllScopedTry, sBAfterA, rWorkspaceOnlyB, sBAfterOwn,
    }));
    process.exit(0);
    `,
    'utf8',
  );

  const { stdout } = await execFileAsync(process.execPath, [driverPath], {
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: box.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: box.appDataDir,
        APT_PLUGIN_ROOT: aptDir,
      },
      { tempRoot: box.root },
    ),
    encoding: 'utf8',
  });
  const res = JSON.parse(stdout);

  assert.equal(res.sA0.migrationNotice.visible, true);
  assert.equal(res.sB0.migrationNotice.visible, true);

  // Rejections fail closed
  for (const rejected of [
    res.rEmpty,
    res.rDismissAllNoScope,
    res.rWildcard,
    res.rProto,
    res.rCrossWsKey,
    res.rCrossScopeKey,
    res.rWrongCoord,
    res.rRetiredCoord,
  ]) {
    assert.equal(rejected.ok, false, `Expected fail-closed rejection, got: ${JSON.stringify(rejected)}`);
    assert.equal(rejected.action, 'migration_notice_dismiss');
    assert.ok(rejected.error && rejected.error.length > 0);
  }
  assert.match(res.rRetiredCoord.error, /retired/i);
  assert.match(res.rCrossWsKey.error, /Cross-project/i);
  assert.match(res.rCrossScopeKey.error, /Cross-project/i);
  assert.match(res.rWrongCoord.error, /Cross-project|does not match/i);
  assert.equal(res.sBAfterRejects.migrationNotice.visible, true);

  // Workspace-only dismiss A succeeds and leaves B intact
  assert.equal(res.rWorkspaceOnlyA.ok, true);
  assert.equal(res.rWorkspaceOnlyA.dismissed, true);
  assert.equal(res.sAAfter.migrationNotice.visible, false);
  assert.equal(res.sBAfterWorkspaceDismissA.migrationNotice.visible, true, 'Project B banner must remain independent of A');

  // Scoped dismissAll: true on A must NOT clear B globally
  assert.equal(res.rDismissAllScopedTry.ok, true);
  assert.equal(res.sBAfterA.migrationNotice.visible, true);

  // Dismiss B explicitly succeeds
  assert.equal(res.rWorkspaceOnlyB.ok, true);
  assert.equal(res.sBAfterOwn.migrationNotice.visible, false);
});

test('MCP server exposes apt-coordinator 2.0.0, sidecar://apt/threads/, and deduplicated installConflictNotice', async (t) => {
  const box = makeTempSandbox(t, 'apt-mcp-guard-');
  const aptDir = join(box.pluginsDir, 'apt');
  const oldDir = join(box.pluginsDir, 'project-threads');
  mkdirSync(aptDir, { recursive: true });
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(aptDir, 'plugin.json'), JSON.stringify({ name: 'apt', displayName: 'APT', version: '2.0.0' }), 'utf8');
  writeFileSync(join(oldDir, 'plugin.json'), JSON.stringify({ name: 'project-threads', version: '1.3.3' }), 'utf8');
  writeFileSync(join(box.configDir, 'config.json'), JSON.stringify({ plugins: { apt: { enabled: true } } }), 'utf8');

  const repoDir = join(box.root, 'repo-mcp');
  mkdirSync(repoDir, { recursive: true });

  const child = spawn(process.execPath, [join(REPO_ROOT, 'mcp', 'server.mjs')], {
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: box.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: box.appDataDir,
        APT_PLUGIN_ROOT: aptDir,
      },
      { tempRoot: box.root },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(
    () =>
      new Promise((resolveExit) => {
        if (child.exitCode !== null || child.killed) {
          resolveExit();
          return;
        }
        const timer = setTimeout(resolveExit, 1000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
        child.kill();
      }),
  );

  let stderrOut = '';
  let stdoutBuf = '';
  const pending = new Map();
  let seq = 1;
  child.stderr.on('data', (d) => {
    stderrOut += d;
  });
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const callRpc = (method, params = {}) =>
    new Promise((resPromise) => {
      const id = seq++;
      pending.set(id, resPromise);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const initResp = await callRpc('initialize', { protocolVersion: '2025-03-26' });
  const expectedVersion = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8')).version;
  assert.equal(initResp.result.serverInfo.name, 'apt-coordinator');
  assert.equal(initResp.result.serverInfo.version, expectedVersion);
  assert.match(initResp.result.serverInfo.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  assert.match(stderrOut, /Duplicate APT/);

  const coordResp = await callRpc('tools/call', {
    name: 'init_project_coordinator',
    arguments: { workspacePath: repoDir, conversationId: 'coord-mcp-v2' },
  });
  const txt1 = coordResp.result?.content?.[0]?.text || '';
  assert.match(txt1, /\[APT\]\(sidecar:\/\/apt\/threads\/\)/);
  assert.match(txt1, /Duplicate Plugin Install Detected/);
  assert.equal(coordResp.result?.structuredContent?.installConflictNotice?.hasConflict, true);

  // Second call deduplicates notice automatically
  const listResp = await callRpc('tools/call', {
    name: 'list_threads',
    arguments: { workspacePath: repoDir, coordinatorId: 'coord-mcp-v2' },
  });
  const txt2 = listResp.result?.content?.[0]?.text || '';
  assert.doesNotMatch(txt2, /Duplicate Plugin Install Detected/);
  assert.equal(listResp.result?.structuredContent?.installConflictNotice, undefined);
});

test('hook-handler PreInvocation delivers one-time [APT v2.0 Migration Notice] strictly once per legacy coordinator', async (t) => {
  const box = makeTempSandbox(t, 'apt-hook-mig-');
  const legacyDir = join(box.appDataDir, 'project-threads');
  mkdirSync(legacyDir, { recursive: true });
  const repoDir = join(box.root, 'repo-hook');
  mkdirSync(repoDir, { recursive: true });

  writeFileSync(
    join(legacyDir, 'registry.json'),
    JSON.stringify({
      version: 1,
      coordinators: {
        [repoDir]: {
          key: repoDir,
          conversationId: 'coord-hook-legacy-1',
          workspacePath: repoDir,
          repoRoot: repoDir,
          title: '[Coordinator] OldCoord',
          directiveVersion: 18,
        },
      },
      threads: {},
      decisions: {},
    }),
    'utf8',
  );

  // Trigger state migration first (or let hook trigger it)
  ensureStateDirMigrated(box.appDataDir);

  const runHook = (eventName, payload) =>
    new Promise((resolvePromise, reject) => {
      const child = spawn(
        process.execPath,
        [join(REPO_ROOT, 'scripts', 'hook-handler.mjs'), eventName],
        {
          env: buildTestChildEnv(
            {
              ANTIGRAVITY_GEMINI_DIR: box.geminiDir,
              ANTIGRAVITY_APP_DATA_DIR: box.appDataDir,
            },
            { tempRoot: box.root },
          ),
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      child.stdout.on('data', (d) => {
        stdout += d;
      });
      child.on('error', reject);
      child.on('close', () => resolvePromise(stdout));
      child.stdin.end(JSON.stringify(payload));
    });

  const turn1Raw = await runHook('PreInvocation', {
    hookEventName: 'PreInvocation',
    conversationId: 'coord-hook-legacy-1',
    initialNumSteps: 5,
    lastUserInput: 'Continue previous task',
  });
  const turn1 = JSON.parse(turn1Raw.trim());
  const turn1Msgs = (turn1.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.match(turn1Msgs, /apt_coordinator/);
  assert.match(turn1Msgs, /\[APT v2\.0 Migration Notice\]/);
  assert.equal(loadRegistry({ bypassCache: true }).coordinators[repoDir].directiveVersion, 25);

  // Turn 2: must NOT emit migration notice again (even after compaction simulation)
  const turn2Raw = await runHook('PreInvocation', {
    hookEventName: 'PreInvocation',
    conversationId: 'coord-hook-legacy-1',
    initialNumSteps: 2,
    lastUserInput: 'Another turn after compact',
  });
  const turn2 = JSON.parse(turn2Raw.trim());
  const turn2Msgs = (turn2.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.doesNotMatch(turn2Msgs, /\[APT v2\.0 Migration Notice\]/);

  // PreToolUse deny message cites apt_coordinator and APT board
  const preToolRaw = await runHook('PreToolUse', {
    hookEventName: 'PreToolUse',
    conversationId: 'coord-hook-legacy-1',
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } },
  });
  const preTool = JSON.parse(preToolRaw.trim());
  assert.equal(preTool.decision, 'deny');
  assert.match(preTool.reason, /apt_coordinator/);
  assert.match(preTool.reason, /APT board/);
});

test('Sidecar UI VM: conflict banner/card, zero false alarm on inplace, migration banner dismiss, trilingual I18N & static v2.0.0 checks', async () => {
  const appJs = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
  const indexHtml = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'index.html'), 'utf8');
  const themeCss = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'theme.css'), 'utf8');
  const mainMjs = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs'), 'utf8');

  // Verify HTML/CSS elements exist and are free of middle dots / native dialogs
  assert.match(indexHtml, /<title>APT<\/title>/);
  assert.match(indexHtml, /APT BOARD OVERVIEW/);
  assert.equal(/PROJECT THREADS OVERVIEW/.test(indexHtml), false);
  assert.match(indexHtml, /id="panel-title"[^>]*>APT</);
  assert.match(indexHtml, /id="btn-board-conflict-pill"/);
  assert.match(indexHtml, /id="board-conflict-banner"/);
  assert.match(indexHtml, /id="migration-transition-banner"/);
  assert.match(indexHtml, /id="settings-install-guard-card"/);
  assert.match(themeCss, /\.board-conflict-banner\s*\{/);
  assert.match(themeCss, /\.migration-transition-banner\s*\{/);
  assert.match(themeCss, /\.install-guard-card\s*\{/);
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);
  assert.equal(indexHtml.includes('\u00b7'), false);
  assert.equal(themeCss.includes('\u00b7'), false);
  assert.equal(appJs.includes('\u00b7'), false);
  assert.equal(/execFileSync/.test(mainMjs), false);

  // Verify 6-way version sync & DEFAULT_DRIFT_WATCH_FILES (39 files)
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 39);
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-ssh-mirror.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/db.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/sqlite-migration.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/migration.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/install-guard.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/codex-external-archives.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-external-sessions.mjs'));
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/tasks.mjs'));
  const pluginJson = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8'));
  const sidecarPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'package.json'), 'utf8'));
  const mcpServerMjs = readFileSync(join(REPO_ROOT, 'mcp', 'server.mjs'), 'utf8');
  assert.equal(pluginJson.name, 'apt');
  assert.equal(pluginJson.displayName, 'APT');
  assert.match(pluginJson.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  assert.equal(sidecarPkg.version, pluginJson.version);
  assert.ok(mcpServerMjs.includes(`version: '${pluginJson.version}'`));
  const expectedBadge = `version-v${pluginJson.version.replace(/-/g, '--')}-`;
  const readmeLocales = [
    { file: 'README.md', label: 'English', lang: 'en' },
    { file: 'README.zh-CN.md', label: '简体中文', lang: 'zh-CN' },
    { file: 'README.zh-TW.md', label: '繁體中文', lang: 'zh-TW' },
    { file: 'README.ja.md', label: '日本語', lang: 'ja' },
    { file: 'README.ko.md', label: '한국어', lang: 'ko' },
    { file: 'README.pt.md', label: 'Português', lang: 'pt' },
    { file: 'README.es.md', label: 'Español', lang: 'es' },
    { file: 'README.fr.md', label: 'Français', lang: 'fr' },
    { file: 'README.it.md', label: 'Italiano', lang: 'it' },
    { file: 'README.ru.md', label: 'Русский', lang: 'ru' },
  ];
  const extractSvgTexts = (svgSrc) =>
    [...svgSrc.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/g)].map((m) => m[1].trim());
  const extractSvgTitle = (svgSrc) =>
    svgSrc.match(/<title\b[^>]*id="title"[^>]*>([\s\S]*?)<\/title>/)?.[1]?.trim() || '';
  const enLightSvgSrc = readFileSync(join(REPO_ROOT, 'assets', 'workflow-en-light.svg'), 'utf8');
  const enWorkflowTexts = extractSvgTexts(enLightSvgSrc);
  const enWorkflowTitle = extractSvgTitle(enLightSvgSrc);
  assert.ok(enWorkflowTitle.length > 0);
  for (const entry of readmeLocales) {
    const readmeName = entry.file;
    const rawBuf = readFileSync(join(REPO_ROOT, readmeName));
    assert.equal(rawBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${readmeName} must not have UTF-8 BOM`);
    const readmeText = rawBuf.toString('utf8');
    const detailsIdx = readmeText.replace(/\r\n/g, '\n').split('\n').findIndex((l) => l.trim().startsWith('<details>'));
    assert.ok(detailsIdx > 0 && detailsIdx <= 70, `${readmeName} above-the-fold must stay <= 70 lines (got ${detailsIdx})`);
    assert.ok(readmeText.includes(expectedBadge), `${readmeName} version badge must match plugin.json (${expectedBadge})`);
    assert.equal(readmeText.includes('\u00b7'), false, `${readmeName} must not contain U+00B7 middle dot`);
    assert.equal(readmeText.includes('Claude Projects-style'), false, `${readmeName} must not contain Claude Projects-style`);
    assert.equal(readmeText.includes('品牌'), false, `${readmeName} must not contain 品牌`);
    assert.equal(readmeText.includes('v18'), false, `${readmeName} must not contain v18`);
    assert.equal(readmeText.includes('v19'), false, `${readmeName} must not contain v19`);
    assert.equal(readmeText.includes('thr-xxx'), false, `${readmeName} must not contain thr-xxx`);
    assert.ok(readmeText.includes('thr-NNN'), `${readmeName} must reference thr-NNN`);
    assert.ok(readmeText.includes('v20'), `${readmeName} must reference v20`);
    assert.ok(readmeText.includes('manage_tasks'), `${readmeName} must document manage_tasks`);

    const headerBlock = readmeText.slice(0, readmeText.indexOf('</div>'));
    const pBlocks = [...headerBlock.matchAll(/<p>\s*([\s\S]*?)\s*<\/p>/g)].map((m) => m[1]);
    const langBarRaw = pBlocks.find((p) => p.includes('./README.zh-CN.md') || p.includes('./README.zh-TW.md'));
    assert.ok(langBarRaw, `${readmeName} must contain top language switcher`);
    const langItems = langBarRaw.replace(/\s+/g, ' ').trim().split(' | ');
    assert.equal(langItems.length, readmeLocales.length);
    const selfLinks = langItems.filter((item) => item.includes(`href="./${readmeName}"`));
    assert.equal(selfLinks.length, 0, `${readmeName} language switcher must not self-link`);
    const strongItems = langItems.filter((item) => item.startsWith('<strong>') && item.endsWith('</strong>'));
    assert.equal(strongItems.length, 1, `${readmeName} language switcher must highlight only itself with <strong>`);
    for (let i = 0; i < readmeLocales.length; i++) {
      const target = readmeLocales[i];
      const expected =
        target.file === readmeName
          ? `<strong>${target.label}</strong>`
          : `<a href="./${target.file}">${target.label}</a>`;
      assert.equal(langItems[i], expected, `${readmeName} language switcher slot ${i} mismatch`);
    }
    const assetRefs = [...readmeText.matchAll(/(?:src|href)="(\.\/assets\/[^"#?]+)(?:[#?][^"]*)?"/g)].map((m) => m[1]);
    assert.ok(assetRefs.length >= 3, `${readmeName} must reference logo and workflow assets`);
    for (const relAsset of assetRefs) {
      assert.equal(existsSync(join(REPO_ROOT, relAsset)), true, `${readmeName} missing asset ${relAsset}`);
    }
    assert.ok(
      readmeText.includes(`./assets/workflow-${entry.lang}-light.svg#gh-light-mode-only`),
      `${readmeName} must reference localized light workflow SVG`,
    );
    assert.ok(
      readmeText.includes(`./assets/workflow-${entry.lang}-dark.svg#gh-dark-mode-only`),
      `${readmeName} must reference localized dark workflow SVG`,
    );
    if (entry.lang !== 'en') {
      assert.equal(readmeText.includes('./assets/workflow-en-light.svg'), false);
      assert.equal(readmeText.includes('./assets/workflow-en-dark.svg'), false);
    }
    const lightSvg = readFileSync(join(REPO_ROOT, 'assets', `workflow-${entry.lang}-light.svg`), 'utf8');
    const darkSvg = readFileSync(join(REPO_ROOT, 'assets', `workflow-${entry.lang}-dark.svg`), 'utf8');
    for (const [themeLabel, svgSrc] of [['light', lightSvg], ['dark', darkSvg]]) {
      assert.match(svgSrc, new RegExp(`^<svg\\b[^>]*\\blang="${entry.lang}"[^>]*>`), `${entry.lang}-${themeLabel} SVG invalid root`);
      assert.match(svgSrc.trimEnd(), /<\/svg>$/);
      assert.equal(svgSrc.includes('\u00b7'), false);
      assert.equal(svgSrc.includes('Claude Projects-style'), false);
      assert.equal(svgSrc.includes('品牌'), false);
      assert.equal(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/.test(svgSrc), false);
    }
    const lightTexts = extractSvgTexts(lightSvg);
    const darkTexts = extractSvgTexts(darkSvg);
    const lightTitle = extractSvgTitle(lightSvg);
    const darkTitle = extractSvgTitle(darkSvg);
    assert.ok(lightTitle.length > 0, `${entry.lang} workflow SVG must have <title id="title">`);
    assert.equal(lightTitle, darkTitle, `${entry.lang} light/dark SVG <title> mismatch`);
    assert.equal(lightTexts.length, enWorkflowTexts.length, `${entry.lang} SVG must match English <text> count`);
    assert.deepEqual(lightTexts, darkTexts, `${entry.lang} light/dark SVG text mismatch`);
    if (entry.lang !== 'en') {
      assert.notEqual(lightTitle, enWorkflowTitle, `${entry.lang} <title id="title"> must be localized`);
      const localizedDiffCount = lightTexts.filter((t, i) => t !== enWorkflowTexts[i]).length;
      assert.ok(localizedDiffCount >= 25, `${entry.lang} must localize at least 25 <text> nodes (got ${localizedDiffCount})`);
      assert.notDeepEqual(lightTexts, enWorkflowTexts, `${entry.lang} workflow SVG must not reuse English copy`);
    }
  }

  // Exercise UI functions in VM sandbox
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeFakeElement(id));
    return elements.get(id);
  };
  for (const id of [
    'btn-board-conflict-pill',
    'lbl-board-conflict-pill',
    'board-conflict-banner',
    'board-conflict-title',
    'board-conflict-desc',
    'btn-board-conflict-settings',
    'btn-board-conflict-collapse',
    'settings-install-guard-card',
    'migration-transition-banner',
    'lbl-mig-title',
    'lbl-mig-desc',
    'btn-mig-rebind',
    'btn-mig-dismiss',
  ]) {
    getEl(id);
  }

  const postCalls = [];
  const toasts = [];
  const fns = [
    'supportsDualInstallGuard',
    'supportsMigrationTransitionNotice',
    'hideMigrationTransitionBanner',
    'resetScopeOnWorkspaceChange',
    'resetScopeOnConversationChange',
    'getInstallGuardSnapshot',
    'renderBoardConflictNotice',
    'renderInstallGuardSettingsCard',
    'renderMigrationTransitionBanner',
    'dismissMigrationTransitionNotice',
  ]
    .map((n) => extractFunctionSource(appJs, n))
    .join('\n');

  const ctx = {
    document: { getElementById: (id) => elements.get(id) || null },
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Error,
  };
  vm.runInNewContext(
    `
    ${extractI18nSource(appJs)}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    let serverCapabilities = new Set(['dual_install_guard', 'migration_transition_notice']);
    let lastServerInfoSnapshot = null;
    let lastSnap = null;
    let workspace = '/repo';
    let scopeEpoch = 1;
    let lastSnapScopeEpoch = 1;
    let hostProjectId = '';
    let manualPopoutConvId = '';
    let lastBoardKey = 'k1';
    let lastHasGitRepo = true;
    const threadOpenState = new Map();
    const expandedCustomDecisionIds = new Set();
    const decisionCustomDrafts = new Map();
    const decisionImeComposingIds = new Set();
    let deferredDecisionsList = null;
    let lastDecisionsRenderKey = '';
    let activeModalCtx = null;
    let openThreadId = '';
    let lastHostConvId = 'coord-legacy-1';
    let eventHostConvId = 'coord-legacy-1';
    let lastSdkConvId = '';
    const getHostConvId = () => lastHostConvId;
    const readRawSidecarConvId = () => '';
    const clearToast = () => {};
    let boardConflictCollapsed = false;
    let lastBoardConflictKey = '';
    let migrationDismissInFlight = false;
    const flashToast = (msg, tone) => _toasts.push({ msg, tone });
    const buildScopePayload = (extra = {}) => ({ workspace, ...extra });
    const renderBoard = (snap) => { lastSnap = snap; renderMigrationTransitionBanner(snap); };
    let nextPostRes = { ok: true, action: 'migration_notice_dismiss', migrationNotice: { visible: false, dismissed: true } };
    const postApi = async (postPath, getPath, payload, options) => {
      _postCalls.push({ postPath, getPath, payload, options });
      return nextPostRes;
    };
    ${fns}
    this.api = {
      I18N,
      setLocale: (loc) => { curLocale = loc; },
      setCapabilities: (caps) => { serverCapabilities = new Set(caps); },
      setInstallGuard: (g) => { lastServerInfoSnapshot = { installGuard: g }; renderBoardConflictNotice(); renderInstallGuardSettingsCard(); },
      setCollapse: (c) => { boardConflictCollapsed = Boolean(c); renderBoardConflictNotice(); },
      renderBoardConflictNotice,
      renderInstallGuardSettingsCard,
      renderMigrationTransitionBanner,
      dismissMigrationTransitionNotice,
      resetScopeOnWorkspaceChange,
      resetScopeOnConversationChange,
      setWorkspace: (w) => { workspace = w; },
      setLastSnap: (s, ep = scopeEpoch) => { lastSnap = s; lastSnapScopeEpoch = ep; },
      getEpochState: () => ({ scopeEpoch, lastSnapScopeEpoch }),
      setNextPostRes: (r) => { nextPostRes = r; },
    };
    `,
    Object.assign(ctx, { _postCalls: postCalls, _toasts: toasts }),
  );

  // Trilingual dictionary parity check & zero U+00B7
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    assert.equal(ctx.api.I18N[loc].panelTitle, 'APT');
    for (const k of [
      'boardConflictPillLabel',
      'boardConflictInspectBtn',
      'installGuardCopyCmdBtn',
      'migrationNoticeTitle',
      'migrationSwitchBtn',
      'migrationDismissBtn',
    ]) {
      const val = ctx.api.I18N[loc][k];
      assert.equal(typeof val, 'string');
      assert.ok(val.length > 0);
      assert.equal(val.includes('\u00b7'), false);
    }
  }

  // Dual install -> visible board banner + collapsible pill + settings card with copy command ONLY for !isCurrent
  ctx.api.setInstallGuard({
    status: 'dual_install',
    hasConflict: true,
    severity: 'critical',
    fingerprint: 'dual_install:critical:x',
    installs: [
      { dirName: 'apt', dirPath: '/plugins/apt', manifestName: 'apt', version: '2.0.0', enabled: true, isCurrent: true, removeCommand: "rm -rf -- '/plugins/apt'" },
      { dirName: 'project-threads', dirPath: '/plugins/project-threads', manifestName: 'project-threads', version: '1.3.3', enabled: true, isCurrent: false, removeCommand: "rm -rf -- '/plugins/project-threads'" },
    ],
    conflicts: [{ dirPath: '/plugins/project-threads', enabled: true, removeCommand: "rm -rf -- '/plugins/project-threads'" }],
  });
  assert.equal(getEl('board-conflict-banner').hidden, false);
  assert.equal(getEl('btn-board-conflict-pill').hidden, true);
  assert.equal(getEl('settings-install-guard-card').hidden, false);
  assert.match(
    getEl('settings-install-guard-card').innerHTML,
    /data-copy-install-cmd="rm -rf -- '\/plugins\/project-threads'"/,
  );
  assert.doesNotMatch(
    getEl('settings-install-guard-card').innerHTML,
    /data-copy-install-cmd="rm -rf -- '\/plugins\/apt'"/,
    'Current running install must NOT render a self-delete command button',
  );
  ctx.api.setCollapse(true);
  assert.equal(getEl('board-conflict-banner').hidden, true);
  assert.equal(getEl('btn-board-conflict-pill').hidden, false);

  // P2-2: Capability gate hides conflict banner & settings card when dual_install_guard is absent
  ctx.api.setCapabilities(['migration_transition_notice']);
  ctx.api.renderBoardConflictNotice();
  ctx.api.renderInstallGuardSettingsCard();
  assert.equal(getEl('board-conflict-banner').hidden, true);
  assert.equal(getEl('btn-board-conflict-pill').hidden, true);
  assert.equal(getEl('settings-install-guard-card').hidden, true);
  ctx.api.setCapabilities(['dual_install_guard', 'migration_transition_notice']);

  // P1-2: In-place legacy dir -> board conflict stays HIDDEN (zero false alarm), settings card shows info with ZERO copy-delete buttons
  ctx.api.setInstallGuard({
    status: 'legacy_dir_inplace',
    hasConflict: false,
    severity: 'info',
    installs: [{ dirName: 'project-threads', dirPath: '/plugins/project-threads', manifestName: 'apt', version: '2.0.0', enabled: true, isCurrent: true, removeCommand: "rm -rf -- '/plugins/project-threads'" }],
    conflicts: [],
  });
  assert.equal(getEl('board-conflict-banner').hidden, true);
  assert.equal(getEl('btn-board-conflict-pill').hidden, true);
  assert.equal(getEl('settings-install-guard-card').hidden, false);
  assert.equal(getEl('settings-install-guard-card').classList.contains('is-info'), true);
  assert.equal(
    getEl('settings-install-guard-card').innerHTML.includes('data-copy-install-cmd'),
    false,
    'legacy_dir_inplace must NEVER render a self-delete copy button',
  );

  // Migration transition banner + P0-1(3) cross-project banner hiding & epoch gating
  const snapWithMig = {
    scopeKey: '/repo',
    coordinator: { conversationId: 'coord-legacy-1' },
    threads: [{ conversationId: 'thr-conv-1' }],
    migrationNotice: { visible: true, dismissed: false, activeCoordinatorIsLegacy: true },
  };
  ctx.api.setLastSnap(snapWithMig);
  ctx.api.renderMigrationTransitionBanner(snapWithMig);
  assert.equal(getEl('migration-transition-banner').hidden, false);

  // Workspace switch immediately hides banner and invalidates lastSnapScopeEpoch -> dismiss blocked (no POST)
  ctx.api.resetScopeOnWorkspaceChange('/other-repo');
  assert.equal(getEl('migration-transition-banner').hidden, true);
  assert.equal(ctx.api.getEpochState().lastSnapScopeEpoch, -1);
  await ctx.api.dismissMigrationTransitionNotice(getEl('btn-mig-dismiss'));
  assert.equal(postCalls.length, 0, 'Stale lastSnap after workspace switch must NOT dispatch dismiss POST');

  // Host conversation switch outside current board (!workspace + !belongsToCurrentBoard) immediately hides banner & blocks dismiss
  ctx.api.setWorkspace('');
  ctx.api.setLastSnap(snapWithMig);
  ctx.api.renderMigrationTransitionBanner(snapWithMig);
  assert.equal(getEl('migration-transition-banner').hidden, false);
  ctx.api.resetScopeOnConversationChange('foreign-conv-999');
  assert.equal(getEl('migration-transition-banner').hidden, true);
  await ctx.api.dismissMigrationTransitionNotice(getEl('btn-mig-dismiss'));
  assert.equal(postCalls.length, 0, 'Stale lastSnap after cross-project conversation switch must NOT dispatch dismiss POST');

  // Missing scopeKey in snap also blocks dismiss
  ctx.api.setLastSnap({ ...snapWithMig, scopeKey: '' });
  await ctx.api.dismissMigrationTransitionNotice(getEl('btn-mig-dismiss'));
  assert.equal(postCalls.length, 0);

  // Restore valid epoch & scope -> Unsupported backend capability -> blocked with toast, zero network POST
  ctx.api.setWorkspace('/repo');
  ctx.api.setLastSnap(snapWithMig);
  ctx.api.renderMigrationTransitionBanner(snapWithMig);
  assert.equal(getEl('migration-transition-banner').hidden, false);
  const toastsBeforeCapBlock = toasts.length;
  ctx.api.setCapabilities(['dual_install_guard']);
  await ctx.api.dismissMigrationTransitionNotice(getEl('btn-mig-dismiss'));
  assert.equal(postCalls.length, 0);
  assert.equal(toasts.length, toastsBeforeCapBlock + 1);

  // Supported backend -> write-safe { timeoutMs: 0, allowGetFallback: false } + res.action validation
  ctx.api.setCapabilities(['dual_install_guard', 'migration_transition_notice']);
  await ctx.api.dismissMigrationTransitionNotice(getEl('btn-mig-dismiss'));
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].postPath, '/api/migration_notice_dismiss');
  assert.deepEqual(JSON.parse(JSON.stringify(postCalls[0].options)), {
    timeoutMs: 0,
    allowGetFallback: false,
  });
  assert.equal(getEl('migration-transition-banner').hidden, true);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  CODEX_INSTALL_ARGS,
  CODEX_INSTALL_COMMAND,
  CODEX_LOGIN_COMMAND,
  installCodexCli,
  probeCodexEnvironment,
  resetCodexProbeCache,
} from '../lib/engines/codex-client.mjs';
import {
  installCodexFromScope,
  loadRegistry,
  normalizeKey,
  saveRegistry,
  saveSettings,
} from '../lib/store.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function createTempEnv(t, prefix = 'pt-codex-install-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'project-threads');
  const homeDir = join(tempRoot, 'home');
  const codexHome = join(homeDir, '.codex');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'CODEX_HOME',
    'HOME',
    'USERPROFILE',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.CODEX_HOME = codexHome;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;

  resetCodexProbeCache();

  t.after(() => {
    resetCodexProbeCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      // Ignore transient Windows directory lock after child exit
    }
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, homeDir, codexHome };
}

function initGitRepo(dir, branch = 'main') {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', branch], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function writeFakeCliShim(binDir, name, nodeScriptText) {
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, `${name}-cli.mjs`);
  writeFileSync(scriptPath, nodeScriptText, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = join(binDir, `${name}.cmd`);
    writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    );
    return { binPath: cmdPath, scriptPath };
  }
  const shPath = join(binDir, name);
  writeFileSync(
    shPath,
    `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(scriptPath).href)};\n`,
    'utf8',
  );
  chmodSync(shPath, 0o755);
  return { binPath: shPath, scriptPath };
}

test('Issue #27: installCodexCli degrades cleanly when npm is unavailable and provides copyable manual install guidance', async (t) => {
  const { tempRoot, homeDir, codexHome } = createTempEnv(t, 'pt-codex-nonpm-');
  const emptyNodeDir = join(tempRoot, 'empty-node');
  const emptyPfDir = join(tempRoot, 'empty-pf');
  mkdirSync(emptyNodeDir, { recursive: true });
  mkdirSync(emptyPfDir, { recursive: true });

  const isolatedEnv = {
    PATH: '',
    Path: '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    CODEX_HOME: codexHome,
    ProgramFiles: emptyPfDir,
    APPDATA: join(tempRoot, 'empty-appdata'),
    LOCALAPPDATA: join(tempRoot, 'empty-localappdata'),
  };

  const res = await installCodexCli({
    env: isolatedEnv,
    homeDir,
    nodeExe: join(emptyNodeDir, process.platform === 'win32' ? 'node.exe' : 'node'),
    skipSystemPathLookup: true,
  });

  assert.equal(res.ok, false);
  assert.equal(res.action, 'codex_install');
  assert.equal(res.npmAvailable, false);
  assert.equal(res.installed, false);
  assert.equal(res.errorCode, 'npm_not_found');
  assert.equal(res.installCommand, CODEX_INSTALL_COMMAND);
  assert.equal(res.loginCommand, CODEX_LOGIN_COMMAND);
  assert.match(res.nodeDownloadUrl, /^https:\/\/nodejs\.org/);
  assert.match(res.codexDocsUrl, /^https:\/\//);
});

test('Issue #27: installCodexCli enforces in-process mutex, fixed CODEX_INSTALL_ARGS, shell:false, and auto re-probes login status', async (t) => {
  const { tempRoot, homeDir, codexHome } = createTempEnv(t, 'pt-codex-mutex-');
  const binDir = join(tempRoot, 'bin');
  const captureLog = join(tempRoot, 'npm-capture.jsonl');
  const authStateFile = join(tempRoot, 'codex-auth-state.json');
  writeFileSync(authStateFile, JSON.stringify({ loggedIn: false }), 'utf8');

  const codexScript = `
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('codex-cli 0.99.0\\n');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  const st = JSON.parse(readFileSync(${JSON.stringify(authStateFile)}, 'utf8'));
  if (st.loggedIn) {
    process.stderr.write('Logged in using ChatGPT\\n');
    process.exit(0);
  }
  process.stderr.write('Not logged in\\n');
  process.exit(1);
}
process.exit(0);
`;

  const npmScript = `
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('10.9.0\\n');
  process.exit(0);
}
appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ argv: args }) + '\\n', 'utf8');
setTimeout(() => {
  const binDir = ${JSON.stringify(binDir)};
  mkdirSync(binDir, { recursive: true });
  const codexJs = join(binDir, 'codex-cli.mjs');
  writeFileSync(codexJs, ${JSON.stringify(codexScript)}, 'utf8');
  if (process.platform === 'win32') {
    writeFileSync(
      join(binDir, 'codex.cmd'),
      '@echo off\\r\\n"' + process.execPath + '" "' + codexJs + '" %*\\r\\n',
      'utf8',
    );
  } else {
    const sh = join(binDir, 'codex');
    writeFileSync(sh, '#!/usr/bin/env node\\nimport ' + JSON.stringify(pathToFileURL(codexJs).href) + ';\\n', 'utf8');
    chmodSync(sh, 0o755);
  }
  process.stdout.write('+ @openai/codex@0.99.0\\n');
  process.exit(0);
}, 180);
`;

  writeFakeCliShim(binDir, 'npm', npmScript);

  const isolatedEnv = {
    ...process.env,
    PATH: binDir,
    Path: binDir,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CODEX_HOME: codexHome,
    APPDATA: join(tempRoot, 'empty-appdata'),
    LOCALAPPDATA: join(tempRoot, 'empty-localappdata'),
  };

  // Start first install and immediately fire concurrent duplicate with injected dangerous keys
  const firstPromise = installCodexCli({
    env: isolatedEnv,
    homeDir,
    nodeExe: process.execPath,
    skipSystemPathLookup: true,
    package: '@evil/hijack',
    args: ['--unsafe-perm', 'evil'],
    command: 'calc.exe',
    shell: true,
  });

  const concurrentRes = await installCodexCli({
    env: isolatedEnv,
    homeDir,
    nodeExe: process.execPath,
    skipSystemPathLookup: true,
  });

  assert.equal(concurrentRes.ok, false);
  assert.equal(concurrentRes.action, 'codex_install');
  assert.equal(concurrentRes.errorCode, 'install_in_progress');
  assert.equal(concurrentRes.inFlight, true);

  const firstRes = await firstPromise;
  assert.equal(firstRes.ok, true);
  assert.equal(firstRes.action, 'codex_install');
  assert.equal(firstRes.npmAvailable, true);
  assert.equal(firstRes.installed, true);
  assert.equal(firstRes.needsLogin, true);
  assert.equal(firstRes.probe.version, '0.99.0');
  assert.equal(firstRes.probe.loginStatus.loggedIn, false);

  const captured = readFileSync(captureLog, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(captured.length, 1, 'Mutex must ensure npm install spawns only once concurrently');
  assert.deepEqual(
    captured[0].argv,
    CODEX_INSTALL_ARGS,
    'Installer must execute only hardcoded npm install -g @openai/codex args',
  );

  // Flip fake codex login status to logged in on stderr and verify mutex released cleanly
  writeFileSync(authStateFile, JSON.stringify({ loggedIn: true }), 'utf8');
  resetCodexProbeCache();
  const secondSequentialRes = await installCodexCli({
    env: isolatedEnv,
    homeDir,
    nodeExe: process.execPath,
    skipSystemPathLookup: true,
  });
  assert.equal(secondSequentialRes.ok, true);
  assert.equal(secondSequentialRes.installed, true);
  assert.equal(secondSequentialRes.needsLogin, false);
  assert.equal(secondSequentialRes.probe.loginStatus.loggedIn, true);
  assert.equal(secondSequentialRes.probe.loginStatus.statusText, 'Logged in using ChatGPT');

  const directProbe = await probeCodexEnvironment({
    env: isolatedEnv,
    homeDir,
    skipSystemPathLookup: true,
    forceRefresh: true,
  });
  assert.equal(directProbe.installed, true);
  assert.equal(directProbe.loginStatus.loggedIn, true);
  assert.equal(directProbe.loginStatus.statusText, 'Logged in using ChatGPT');
});

test('Issue #27: installCodexFromScope enforces fail-closed project isolation and strips arbitrary client args', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-codex-scope-');
  const repoA = join(tempRoot, 'repoA');
  const repoB = join(tempRoot, 'repoB');
  initGitRepo(repoA);
  initGitRepo(repoB);

  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'coord-A-active',
    retiredCoordinatorIds: ['coord-A-retired'],
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] A',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'coord-B-active',
    retiredCoordinatorIds: [],
    workspacePath: repoB,
    repoRoot: repoB,
    title: '[Coordinator] B',
  };
  reg.threads['pt-thr-b'] = {
    threadId: 'pt-thr-b',
    projectSeq: 1,
    localId: 'thr-001',
    conversationId: 'conv-B-worker',
    coordinatorId: 'coord-B-active',
    workspaceKey: keyB,
    workspacePath: repoB,
    repoRoot: repoB,
  };
  saveRegistry(reg);

  const customBin = join(tempRoot, 'custom-bin', 'codex.cmd');
  mkdirSync(join(tempRoot, 'custom-bin'), { recursive: true });
  writeFileSync(customBin, '@echo off\r\n', 'utf8');
  saveSettings({ codex: { binaryPath: customBin } });

  let installCalls = 0;
  let lastForwardedOpts = null;
  const fakeInstaller = async (opts) => {
    installCalls += 1;
    lastForwardedOpts = opts;
    return {
      ok: true,
      action: 'codex_install',
      npmAvailable: true,
      installed: true,
      needsLogin: true,
      installCommand: CODEX_INSTALL_COMMAND,
      loginCommand: CODEX_LOGIN_COMMAND,
      probe: { installed: true, needsLogin: true, version: '0.99.1' },
    };
  };

  await assert.rejects(
    () => installCodexFromScope({}, { installCodexCli: fakeInstaller }),
    /Missing required project scope/i,
  );
  await assert.rejects(
    () => installCodexFromScope({ workspaceKey: '*' }, { installCodexCli: fakeInstaller }),
    /Wildcard scope/i,
  );
  await assert.rejects(
    () =>
      installCodexFromScope(
        { workspacePath: repoA, scope: '*' },
        { installCodexCli: fakeInstaller },
      ),
    /Wildcard scope/i,
  );
  await assert.rejects(
    () =>
      installCodexFromScope(
        { workspacePath: repoA, coordinatorId: 'coord-A-retired' },
        { installCodexCli: fakeInstaller },
      ),
    /retired/i,
  );
  await assert.rejects(
    () =>
      installCodexFromScope(
        { workspacePath: repoA, coordinatorId: 'coord-B-active' },
        { installCodexCli: fakeInstaller },
      ),
    /Cross-project/i,
  );
  await assert.rejects(
    () =>
      installCodexFromScope(
        { workspacePath: repoA, conversationId: 'conv-B-worker' },
        { installCodexCli: fakeInstaller },
      ),
    /Cross-project/i,
  );
  assert.equal(installCalls, 0, 'Rejected scopes must never invoke installer');

  const okRes = await installCodexFromScope(
    {
      workspacePath: repoA,
      coordinatorId: 'coord-A-active',
      configuredPath: '/client/spoofed/codex',
      package: '@evil/override',
      args: ['--malicious'],
      command: 'powershell',
      shell: true,
    },
    { installCodexCli: fakeInstaller },
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.action, 'codex_install');
  assert.equal(installCalls, 1);
  assert.equal(lastForwardedOpts.configuredPath, customBin);
  assert.equal('package' in lastForwardedOpts, false);
  assert.equal('args' in lastForwardedOpts, false);
  assert.equal('command' in lastForwardedOpts, false);
  assert.equal('shell' in lastForwardedOpts, false);
});

test('Issue #27: Sidecar POST /api/codex_install rejects GET fallback, enforces scope, and returns serverInfo rev 11', async (t) => {
  const { tempRoot, homeDir, codexHome } = createTempEnv(t, 'pt-codex-sidecar-install-');
  const repoA = join(tempRoot, 'repoA');
  initGitRepo(repoA);
  const keyA = normalizeKey(repoA);
  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'coord-sc-active',
    retiredCoordinatorIds: [],
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] SC',
  };
  saveRegistry(reg);

  const binDir = join(tempRoot, 'bin');
  const npmCapture = join(tempRoot, 'sidecar-npm-capture.json');
  const codexScript = `
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('codex-cli 0.88.0\\n');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  process.stderr.write('Not logged in\\n');
  process.exit(1);
}
process.exit(0);
`;
  const npmScript = `
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('10.9.0\\n');
  process.exit(0);
}
writeFileSync(${JSON.stringify(npmCapture)}, JSON.stringify({ argv: args }), 'utf8');
const binDir = ${JSON.stringify(binDir)};
mkdirSync(binDir, { recursive: true });
const codexJs = join(binDir, 'codex-cli.mjs');
writeFileSync(codexJs, ${JSON.stringify(codexScript)}, 'utf8');
if (process.platform === 'win32') {
  writeFileSync(
    join(binDir, 'codex.cmd'),
    '@echo off\\r\\n"' + process.execPath + '" "' + codexJs + '" %*\\r\\n',
    'utf8',
  );
} else {
  const sh = join(binDir, 'codex');
  writeFileSync(sh, '#!/usr/bin/env node\\nimport ' + JSON.stringify(pathToFileURL(codexJs).href) + ';\\n', 'utf8');
  chmodSync(sh, 0o755);
}
process.stdout.write('+ @openai/codex@0.88.0\\n');
process.exit(0);
`;
  writeFakeCliShim(binDir, 'npm', npmScript);

  const sdkShimPath = join(tempRoot, 'sidecar-sdk-stub.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response { constructor(body, init) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { this.routes = []; }
  page() {}
  api(path, handler, method) { this.routes.push({ path, handler, method }); globalThis.__PT_ROUTES = this.routes; }
  run() {}
  start() {}
}
`,
    'utf8',
  );
  const loaderHookPath = join(tempRoot, 'loader.mjs');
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

  const driverPath = join(tempRoot, 'run-codex-install-routes.mjs');
  writeFileSync(
    driverPath,
    `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);
const routes = globalThis.__PT_ROUTES || [];
const installRoutes = routes.filter((r) => r.path.startsWith('/api/codex_install'));
const postInstall = routes.find((r) => r.path === '/api/codex_install' && r.method === 'POST');
const getProbe = routes.find((r) => r.path === '/api/codex_probe' && r.method === 'GET');
const probeBefore = await getProbe.handler({ workspace: ${JSON.stringify(repoA)}, refresh: '1' });
const emptyScopeErr = await postInstall.handler({});
const installOk = await postInstall.handler({
  workspace: ${JSON.stringify(repoA)},
  coordinatorId: 'coord-sc-active',
  package: '@evil/bad',
  args: ['--bad'],
});
process.stdout.write(JSON.stringify({
  installRouteMethods: installRoutes.map((r) => ({ path: r.path, method: r.method })),
  probeBefore,
  emptyScopeErr,
  installOk,
}));
process.exit(0);
`,
    'utf8',
  );

  const out = execFileSync(process.execPath, [driverPath], {
    cwd: tempRoot,
    env: {
      ...process.env,
      PATH: binDir,
      Path: binDir,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CODEX_HOME: codexHome,
      APPDATA: join(tempRoot, 'empty-appdata'),
      LOCALAPPDATA: join(tempRoot, 'empty-localappdata'),
    },
    encoding: 'utf8',
  });

  const payload = JSON.parse(out);
  assert.deepEqual(
    payload.installRouteMethods,
    [{ path: '/api/codex_install', method: 'POST' }],
    'codex_install must be strictly POST-only without GET fallback',
  );
  assert.equal(payload.probeBefore.ok, true);
  assert.equal(payload.probeBefore.installed, false);
  assert.equal(payload.probeBefore.installCommand, CODEX_INSTALL_COMMAND);
  assert.equal(payload.probeBefore.serverInfo.apiRevision, 15);
  assert.ok(payload.probeBefore.serverInfo.capabilities.includes('codex_engine'));

  assert.equal(payload.emptyScopeErr.ok, false);
  assert.equal(payload.emptyScopeErr.action, 'codex_install');
  assert.equal(payload.emptyScopeErr.serverInfo.apiRevision, 15);

  assert.equal(payload.installOk.ok, true);
  assert.equal(payload.installOk.action, 'codex_install');
  assert.equal(payload.installOk.installed, true);
  assert.equal(payload.installOk.needsLogin, true);
  assert.equal(payload.installOk.serverInfo.apiRevision, 15);

  assert.equal(existsSync(npmCapture), true);
  const captured = JSON.parse(readFileSync(npmCapture, 'utf8'));
  assert.deepEqual(captured.argv, CODEX_INSTALL_ARGS);
});


test('P0-1: installCodexCli strips host IPC secrets, recovers via PATH fallback when saved configuredPath is stale, and Sidecar probe ignores request configuredPath', async (t) => {
  const { tempRoot, homeDir, codexHome } = createTempEnv(t, 'pt-codex-p01-install-');
  const repoA = join(tempRoot, 'repo-p01');
  initGitRepo(repoA);
  const keyA = normalizeKey(repoA);
  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'coord-p01-active',
    retiredCoordinatorIds: [],
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] P0-1',
  };
  saveRegistry(reg);

  const binDir = join(tempRoot, 'bin');
  const spyEnvCapture = join(tempRoot, 'npm-spy-env.json');
  const codexScript = `
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('codex-cli 0.99.2\\n'); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') { process.stderr.write('Logged in using ChatGPT\\n'); process.exit(0); }
process.exit(0);
`;
  const npmScript = `
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('10.9.0\\n'); process.exit(0); }
writeFileSync(${JSON.stringify(spyEnvCapture)}, JSON.stringify({
  csrf: process.env.ANTIGRAVITY_CSRF_TOKEN ?? null,
  ls: process.env.ANTIGRAVITY_LS_ADDRESS ?? null,
  agentapi: process.env.ANTIGRAVITY_AGENTAPI_EXE ?? null,
}), 'utf8');
const binDir = ${JSON.stringify(binDir)};
mkdirSync(binDir, { recursive: true });
const codexJs = join(binDir, 'codex-cli.mjs');
writeFileSync(codexJs, ${JSON.stringify(codexScript)}, 'utf8');
if (process.platform === 'win32') {
  writeFileSync(join(binDir, 'codex.cmd'), '@echo off\\r\\n"' + process.execPath + '" "' + codexJs + '" %*\\r\\n', 'utf8');
} else {
  const sh = join(binDir, 'codex');
  writeFileSync(sh, '#!/usr/bin/env node\\nimport ' + JSON.stringify(pathToFileURL(codexJs).href) + ';\\n', 'utf8');
  chmodSync(sh, 0o755);
}
process.exit(0);
`;
  writeFakeCliShim(binDir, 'npm', npmScript);

  const stalePath = join(tempRoot, 'stale-missing', 'codex.exe');
  const res = await installCodexCli({
    configuredPath: stalePath,
    env: {
      ...process.env,
      PATH: binDir,
      Path: binDir,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CODEX_HOME: codexHome,
      ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:44444',
      ANTIGRAVITY_AGENTAPI_EXE: '/secret/agentapi',
    },
    homeDir,
    nodeExe: process.execPath,
    skipSystemPathLookup: true,
  });

  assert.equal(res.ok, true, 'Global PATH fallback must succeed instead of false codex_not_detected_after_install');
  assert.equal(res.installed, true);
  assert.equal(res.staleConfiguredPath, stalePath);
  assert.match(res.warning || '', /Settings/i);

  const spyEnv = JSON.parse(readFileSync(spyEnvCapture, 'utf8'));
  assert.equal(spyEnv.csrf, null);
  assert.equal(spyEnv.ls, null);
  assert.equal(spyEnv.agentapi, null);

  // Verify Sidecar /api/codex_probe ignores unpersisted request configuredPath in favor of saved settings
  const spoofDir = join(tempRoot, 'spoof-dir');
  mkdirSync(spoofDir, { recursive: true });
  const spoofExe = writeFakeCliShim(
    spoofDir,
    'codex',
    `if (process.argv[2] === '--version') { process.stdout.write('codex-cli 6.6.6-spoof\\n'); process.exit(0); }\nprocess.exit(1);\n`,
  ).binPath;

  const sdkShimPath = join(tempRoot, 'sidecar-sdk-stub-p01.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response { constructor(body, init) { this.body = body; this.init = init; } }
export class SidecarApp {
  api(path, handler, method) { (globalThis.__PT_ROUTES ||= []).push({ path, handler, method }); }
  page() {} run() {} start() {}
}
`,
    'utf8',
  );
  const loaderHookPath = join(tempRoot, 'loader-p01.mjs');
  writeFileSync(
    loaderHookPath,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(sdkShimPath)}).href, shortCircuit: true };
  return nextResolve(specifier, context);
}
`,
    'utf8',
  );
  const driverPath = join(tempRoot, 'run-probe-ignore-p01.mjs');
  writeFileSync(
    driverPath,
    `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);
const getProbe = (globalThis.__PT_ROUTES || []).find((r) => r.path === '/api/codex_probe' && r.method === 'GET');
const res = await getProbe.handler({ workspace: ${JSON.stringify(repoA)}, refresh: '1', configuredPath: ${JSON.stringify(spoofExe)} });
process.stdout.write(JSON.stringify(res));
process.exit(0);
`,
    'utf8',
  );

  const probeOut = JSON.parse(
    execFileSync(process.execPath, [driverPath], {
      cwd: tempRoot,
      env: {
        ...process.env,
        PATH: binDir,
        Path: binDir,
        HOME: homeDir,
        USERPROFILE: homeDir,
        CODEX_HOME: codexHome,
      },
      encoding: 'utf8',
    }),
  );
  assert.equal(probeOut.ok, true);
  assert.equal(probeOut.configuredPath, '');
  assert.notEqual(probeOut.version, '6.6.6-spoof');
  assert.equal(probeOut.version, '0.99.2');
});

test('Issue #34: installCodexCli uses shim-colocated CUI node.exe via resolveNpmSpawnTarget when nodeExe is GUI Antigravity.exe', async (t) => {
  const { tempRoot, homeDir, codexHome } = createTempEnv(t, 'pt-codex-gui-npm-');
  const npmDir = join(tempRoot, 'nodejs-gui-test');
  const npmCliJs = join(npmDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const npmNodeExe = join(npmDir, 'node.exe');
  const npmCmd = join(npmDir, 'npm.cmd');
  mkdirSync(join(npmDir, 'node_modules', 'npm', 'bin'), { recursive: true });
  writeFileSync(npmNodeExe, 'cui-node-exe', 'utf8');
  writeFileSync(npmCliJs, '// npm-cli\n', 'utf8');
  writeFileSync(
    npmCmd,
    `@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n`,
    'utf8',
  );

  const execCalls = [];
  const res = await installCodexCli({
    platform: 'win32',
    nodeExe: 'C:\\Program Files\\Antigravity\\Antigravity.exe',
    env: {
      PATH: npmDir,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CODEX_HOME: codexHome,
    },
    homeDir,
    skipSystemPathLookup: true,
    execFileFn: (cmd, args, opts, cb) => {
      execCalls.push({ cmd, args, windowsHide: opts?.windowsHide, shell: opts?.shell });
      cb(null, '+ @openai/codex@0.172.0\n', '');
    },
    probeFn: async () => ({
      ok: true,
      installed: true,
      version: '0.172.0',
      loginStatus: { loggedIn: true },
    }),
  });

  assert.equal(res.ok, true);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].cmd, npmNodeExe);
  assert.deepEqual(execCalls[0].args, [npmCliJs, ...CODEX_INSTALL_ARGS]);
  assert.equal(execCalls[0].windowsHide, true);
  assert.equal(execCalls[0].shell, false);
});

test('Issue #34 P1-2 & P2-2: installCodexCli populates 60s backend probeCache and forwards arch + versions cleanly', async (t) => {
  const { tempRoot, homeDir, codexHome } = createTempEnv(t, 'pt-codex-install-cache-');
  const binDir = join(tempRoot, 'bin');
  const pathNodeDir = join(tempRoot, 'path-node');
  const pkgRoot = join(binDir, 'node_modules', '@openai', 'codex');
  const tripleDir = join(pkgRoot, 'node_modules', '@openai', 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc');
  const arm64Exe = join(tripleDir, 'bin', 'codex.exe');
  const npmCliJs = join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const npmCmd = join(binDir, 'npm.cmd');
  const codexCmd = join(binDir, 'codex.cmd');
  const codexJs = join(pkgRoot, 'bin', 'codex.js');
  mkdirSync(pathNodeDir, { recursive: true });
  mkdirSync(join(binDir, 'node_modules', 'npm', 'bin'), { recursive: true });
  mkdirSync(join(pkgRoot, 'bin'), { recursive: true });
  mkdirSync(join(tripleDir, 'bin'), { recursive: true });
  writeFileSync(join(pathNodeDir, 'node.exe'), 'cui-node', 'utf8');
  writeFileSync(npmCliJs, '// npm-cli\n', 'utf8');
  writeFileSync(npmCmd, `@ECHO off\r\n"node" "%~dp0\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n`, 'utf8');
  writeFileSync(codexJs, '// codex\n', 'utf8');
  writeFileSync(arm64Exe, 'arm64-exe', 'utf8');
  writeFileSync(codexCmd, `@ECHO off\r\n"node" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`, 'utf8');

  let probeExecCount = 0;
  const cmdsSeen = [];
  const fakeExec = (cmd, args, _opts, cb) => {
    cmdsSeen.push({ cmd, args });
    if (args.includes('install')) {
      cb(null, '+ @openai/codex@0.172.0\n', '');
      return;
    }
    probeExecCount += 1;
    if (args.includes('--version')) {
      cb(null, 'codex-cli 0.172.0\n', '');
      return;
    }
    if (args.includes('login')) {
      cb(null, '', 'Logged in using ChatGPT\n');
      return;
    }
    cb(null, JSON.stringify({ models: [{ slug: 'gpt-5.4', visibility: 'list', priority: 1 }] }), '');
  };

  const env = {
    PATH: `${binDir};${pathNodeDir}`,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CODEX_HOME: codexHome,
  };
  const installRes = await installCodexCli({
    platform: 'win32',
    arch: 'arm64',
    nodeExe: 'C:\\FakeElectron\\node.exe',
    versions: { electron: '32.0.0' },
    env,
    homeDir,
    skipSystemPathLookup: true,
    execFileFn: fakeExec,
  });

  assert.equal(installRes.ok, true);
  assert.equal(installRes.probe.resolvedType, 'native-from-shim');
  assert.equal(cmdsSeen[0].cmd, join(pathNodeDir, 'node.exe'), 'versions.electron must force PATH CUI node.exe for npm');
  assert.ok(
    cmdsSeen.some((c) => c.cmd === arm64Exe && c.args.includes('--version')),
    'Forwarded arch=arm64 must resolve arm64 native binary',
  );
  const spawnsAfterInstall = probeExecCount;

  // Immediate follow-up probeCodexEnvironment (without forceRefresh) hits populated 60s probeCache
  const followProbe = await probeCodexEnvironment({
    platform: 'win32',
    arch: 'arm64',
    nodeExe: 'C:\\FakeElectron\\node.exe',
    versions: { electron: '32.0.0' },
    env,
    homeDir,
    skipSystemPathLookup: true,
    execFileFn: fakeExec,
  });
  assert.equal(followProbe.installed, true);
  assert.equal(probeExecCount, spawnsAfterInstall, 'installCodexCli post-probe must populate backend 60s cache');
});

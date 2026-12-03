import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  buildTestChildEnv,
  makeTestTempDir,
  removeTestTempDir,
} from './helpers/test-tmp.mjs';

import {
  CANONICAL_APT_REPO_SLUG,
  DEFAULT_REPO_URL,
  detectAgyNode,
  detectGit,
  detectRuntime,
  inspectInstallGuard,
  inspectTargetDir,
  parseCliArgs,
  resolveAptPaths,
  runCli,
  validateSafePathOption,
} from '../packages/apt-cli/lib/core.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_DIR = join(REPO_ROOT, 'packages', 'apt-cli');
const CLI_BIN = join(CLI_DIR, 'bin', 'apt.mjs');
const CLI_CORE = join(CLI_DIR, 'lib', 'core.mjs');
const CLI_PKG = join(CLI_DIR, 'package.json');
const CLI_README = join(CLI_DIR, 'README.md');
const WORKFLOW_FILE = join(REPO_ROOT, '.github', 'workflows', 'publish-cli.yml');

function makeCliSandbox(t, prefix = 'apt-cli-test-') {
  const root = makeTestTempDir(prefix);
  const homeDir = join(root, 'home');
  const geminiDir = join(homeDir, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const pluginsDir = join(geminiDir, 'config', 'plugins');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(homeDir, { recursive: true });

  const env = buildTestChildEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
      APT_LANG: 'en',
    },
    { tempRoot: root },
  );

  t.after(() => {
    removeTestTempDir(root);
  });

  return { root, homeDir, geminiDir, appDataDir, pluginsDir, stateDir, env };
}

function gitSync(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writePluginManifest(dir, overrides = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify(
      {
        name: 'apt',
        displayName: 'APT',
        version: '2.4.1',
        repository: 'https://github.com/agy-plugins/APT',
        ...overrides,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
}

function createLocalBareAptRepo(rootDir) {
  const bareRepo = join(rootDir, 'remote-apt.git');
  const upstreamWork = join(rootDir, 'upstream-work');

  mkdirSync(bareRepo, { recursive: true });
  gitSync(['init', '--bare', '-b', 'main'], bareRepo);

  mkdirSync(upstreamWork, { recursive: true });
  gitSync(['init', '-b', 'main'], upstreamWork);
  gitSync(['config', 'user.email', 'ci@example.com'], upstreamWork);
  gitSync(['config', 'user.name', 'CI Bot'], upstreamWork);
  gitSync(['remote', 'add', 'origin', bareRepo], upstreamWork);

  writePluginManifest(upstreamWork, { version: '2.4.1' });
  writeFileSync(join(upstreamWork, 'README.md'), '# APT v2.4.1\n', 'utf8');
  gitSync(['add', '.'], upstreamWork);
  gitSync(['commit', '-m', 'chore(release): v2.4.1'], upstreamWork);
  gitSync(['tag', 'v2.4.1'], upstreamWork);
  gitSync(['tag', 'stable'], upstreamWork);
  gitSync(['push', '-u', 'origin', 'main', '--tags'], upstreamWork);

  gitSync(['checkout', '-b', 'dev'], upstreamWork);
  writePluginManifest(upstreamWork, { version: '2.5.0-rc.1' });
  writeFileSync(join(upstreamWork, 'DEV_FEATURE.md'), 'Dev preview\n', 'utf8');
  gitSync(['add', '.'], upstreamWork);
  gitSync(['commit', '-m', 'feat: v2.5.0-rc.1 preview'], upstreamWork);
  gitSync(['tag', 'v2.5.0-rc.1'], upstreamWork);
  gitSync(['push', '-u', 'origin', 'dev', '--tags'], upstreamWork);

  return { bareRepo, upstreamWork };
}

function runCliSubprocess(args, env) {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
  });
  return {
    exitCode: typeof res.status === 'number' ? res.status : 1,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
  };
}

test('1. Cross-platform path resolution across Windows, macOS, Linux, env overrides, and --dir', (t) => {
  const box = makeCliSandbox(t, 'apt-cli-paths-');

  // Windows defaults
  const winPaths = resolveAptPaths({
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    env: {},
  });
  assert.equal(winPaths.geminiDir, 'C:\\Users\\alice\\.gemini');
  assert.equal(winPaths.canonicalPluginDir, 'C:\\Users\\alice\\.gemini\\config\\plugins\\apt');
  assert.equal(winPaths.legacyPluginDir, 'C:\\Users\\alice\\.gemini\\config\\plugins\\project-threads');
  assert.equal(winPaths.targetDir, winPaths.canonicalPluginDir);
  assert.equal(winPaths.customTargetDir, false);
  assert.equal(winPaths.settingsPath, 'C:\\Users\\alice\\.gemini\\antigravity\\apt\\settings.json');

  // macOS defaults
  const macPaths = resolveAptPaths({
    platform: 'darwin',
    homeDir: '/Users/alice',
    env: {},
  });
  assert.equal(macPaths.geminiDir, '/Users/alice/.gemini');
  assert.equal(macPaths.canonicalPluginDir, '/Users/alice/.gemini/config/plugins/apt');
  assert.equal(macPaths.legacyPluginDir, '/Users/alice/.gemini/config/plugins/project-threads');
  assert.equal(macPaths.settingsPath, '/Users/alice/.gemini/antigravity/apt/settings.json');

  // Linux defaults
  const linuxPaths = resolveAptPaths({
    platform: 'linux',
    homeDir: '/home/bob',
    env: {},
  });
  assert.equal(linuxPaths.geminiDir, '/home/bob/.gemini');
  assert.equal(linuxPaths.canonicalPluginDir, '/home/bob/.gemini/config/plugins/apt');
  assert.equal(linuxPaths.settingsPath, '/home/bob/.gemini/antigravity/apt/settings.json');

  // ANTIGRAVITY_GEMINI_DIR override
  const geminiOverride = resolveAptPaths({
    platform: 'linux',
    homeDir: '/home/bob',
    env: { ANTIGRAVITY_GEMINI_DIR: '/var/lib/custom-gemini' },
  });
  assert.equal(geminiOverride.geminiDir, '/var/lib/custom-gemini');
  assert.equal(geminiOverride.canonicalPluginDir, '/var/lib/custom-gemini/config/plugins/apt');
  assert.equal(geminiOverride.appDataDir, '/var/lib/custom-gemini/antigravity');
  assert.equal(geminiOverride.settingsPath, '/var/lib/custom-gemini/antigravity/apt/settings.json');

  // ANTIGRAVITY_APP_DATA_DIR override ending in /antigravity
  const appDataOverride = resolveAptPaths({
    platform: 'darwin',
    homeDir: '/Users/alice',
    env: { ANTIGRAVITY_APP_DATA_DIR: '/opt/ag/state/antigravity' },
  });
  assert.equal(appDataOverride.geminiDir, '/opt/ag/state');
  assert.equal(appDataOverride.canonicalPluginDir, '/opt/ag/state/config/plugins/apt');
  assert.equal(appDataOverride.settingsPath, '/opt/ag/state/antigravity/apt/settings.json');

  // --dir custom target override
  const customDir = join(box.root, 'custom-plugin-target');
  const dirOverride = resolveAptPaths({
    env: { ANTIGRAVITY_GEMINI_DIR: box.geminiDir, ANTIGRAVITY_APP_DATA_DIR: box.appDataDir },
    homeDir: box.homeDir,
    dir: customDir,
  });
  assert.equal(dirOverride.targetDir, resolve(customDir));
  assert.equal(dirOverride.customTargetDir, true);
  assert.equal(dirOverride.canonicalPluginDir, join(box.pluginsDir, 'apt'));
});

test('2. Dual-install state machine (clean, legacy_dir_inplace, dual_install, non-APT conflict, symlink/junction deduplication) never deletes or overwrites', (t) => {
  // 2a. Clean uninitialized directory
  const cleanBox = makeCliSandbox(t, 'apt-cli-guard-clean-');
  const cleanPaths = resolveAptPaths({ env: cleanBox.env, homeDir: cleanBox.homeDir });
  const cleanGuard = inspectInstallGuard({ paths: cleanPaths });
  assert.equal(cleanGuard.status, 'clean');
  assert.equal(cleanGuard.hasConflict, false);
  assert.equal(cleanGuard.installs.length, 0);

  // 2b. Legacy directory upgraded in-place (project-threads dir with manifest name === "apt")
  const legacyInplaceBox = makeCliSandbox(t, 'apt-cli-guard-inplace-');
  const legacyDir = join(legacyInplaceBox.pluginsDir, 'project-threads');
  writePluginManifest(legacyDir, { name: 'apt', version: '2.4.1' });
  const inplacePaths = resolveAptPaths({ env: legacyInplaceBox.env, homeDir: legacyInplaceBox.homeDir });
  const inplaceGuard = inspectInstallGuard({ paths: inplacePaths });
  assert.equal(inplaceGuard.status, 'legacy_dir_inplace');
  assert.equal(inplaceGuard.hasConflict, false);
  assert.equal(inplaceGuard.installs.length, 1);

  // Install must refuse creating a second copy in apt/ when legacy_dir_inplace exists
  const inplaceInstallRes = runCli(['install', '--json', '--dir', inplacePaths.canonicalPluginDir], {
    env: legacyInplaceBox.env,
    homeDir: legacyInplaceBox.homeDir,
    gitInfo: { available: true, inPath: true, binary: 'git', version: '2.47.0', detectedFallbackPath: '', hintDirs: [] },
  });
  assert.equal(inplaceInstallRes.exitCode, 1);
  assert.equal(inplaceInstallRes.payload.errorCode, 'LEGACY_INSTALL_EXISTS');

  const defaultInplaceInstallRes = runCli(['install', '--json'], {
    env: legacyInplaceBox.env,
    homeDir: legacyInplaceBox.homeDir,
    gitInfo: { available: true, inPath: true, binary: 'git', version: '2.47.0', detectedFallbackPath: '', hintDirs: [] },
  });
  assert.equal(defaultInplaceInstallRes.exitCode, 1);
  assert.equal(defaultInplaceInstallRes.payload.errorCode, 'LEGACY_INSTALL_EXISTS');
  assert.equal(existsSync(legacyDir), true);
  assert.equal(existsSync(join(legacyDir, 'plugin.json')), true);
  assert.equal(existsSync(inplacePaths.canonicalPluginDir), false);

  // 2c. True dual_install (two separate physical directories + JSONC config)
  const dualBox = makeCliSandbox(t, 'apt-cli-guard-dual-');
  const dualAptDir = join(dualBox.pluginsDir, 'apt');
  const dualLegacyDir = join(dualBox.pluginsDir, 'project-threads');
  writePluginManifest(dualAptDir, { name: 'apt', version: '2.4.1' });
  writePluginManifest(dualLegacyDir, { name: 'project-threads', version: '1.1.0' });
  writeFileSync(join(dualAptDir, 'keep-apt.txt'), 'apt-sentinel', 'utf8');
  writeFileSync(join(dualLegacyDir, 'keep-legacy.txt'), 'legacy-sentinel', 'utf8');
  mkdirSync(join(dualBox.geminiDir, 'config'), { recursive: true });
  writeFileSync(
    join(dualBox.geminiDir, 'config', 'config.json'),
    '// JSONC comment\n{ "plugins": { "apt": { "enabled": true, }, "project-threads": { "enabled": true } } }\n',
    'utf8',
  );
  const dualPaths = resolveAptPaths({ env: dualBox.env, homeDir: dualBox.homeDir });
  const dualGuard = inspectInstallGuard({ paths: dualPaths });
  assert.equal(dualGuard.status, 'dual_install');
  assert.equal(dualGuard.hasConflict, true);
  assert.equal(dualGuard.severity, 'critical');
  assert.equal(dualGuard.installs.length, 2);
  assert.ok(dualGuard.conflicts[0].removeCommand.includes('project-threads'));

  const dualInstallRes = runCli(['install', '--json'], {
    env: dualBox.env,
    homeDir: dualBox.homeDir,
    gitInfo: { available: true, inPath: true, binary: 'git', version: '2.47.0', detectedFallbackPath: '', hintDirs: [] },
  });
  assert.equal(dualInstallRes.exitCode, 1);
  assert.equal(dualInstallRes.payload.errorCode, 'DUAL_INSTALL_CONFLICT');
  assert.equal(readFileSync(join(dualAptDir, 'keep-apt.txt'), 'utf8'), 'apt-sentinel');
  assert.equal(readFileSync(join(dualLegacyDir, 'keep-legacy.txt'), 'utf8'), 'legacy-sentinel');

  // 2d. Symlink / Junction deduplication via realpathSync (must NOT report dual_install)
  const symBox = makeCliSandbox(t, 'apt-cli-guard-sym-');
  const symAptDir = join(symBox.pluginsDir, 'apt');
  const symLegacyDir = join(symBox.pluginsDir, 'project-threads');
  writePluginManifest(symAptDir, { name: 'apt', version: '2.4.1' });
  symlinkSync(symAptDir, symLegacyDir, process.platform === 'win32' ? 'junction' : 'dir');
  const symPaths = resolveAptPaths({ env: symBox.env, homeDir: symBox.homeDir });
  const symGuard = inspectInstallGuard({ paths: symPaths });
  assert.equal(symGuard.status, 'clean');
  assert.equal(symGuard.hasConflict, false);
  assert.equal(symGuard.installs.length, 1);
  assert.equal(symGuard.installs[0].dirName, 'apt');
  assert.equal(symGuard.installs[0].aliases.length, 1);

  // 2e. Existing apt installation + non-APT non-empty target conflict (never overwrite)
  const nonAptBox = makeCliSandbox(t, 'apt-cli-guard-nonapt-');
  const nonAptDir = join(nonAptBox.pluginsDir, 'apt');
  mkdirSync(nonAptDir, { recursive: true });
  writeFileSync(join(nonAptDir, 'user-notes.txt'), 'do-not-delete', 'utf8');
  const nonAptPaths = resolveAptPaths({ env: nonAptBox.env, homeDir: nonAptBox.homeDir });
  const targetCheck = inspectTargetDir(nonAptPaths.targetDir);
  assert.equal(targetCheck.state, 'non_apt_non_empty');

  const conflictRes = runCli(['install', '--json'], {
    env: nonAptBox.env,
    homeDir: nonAptBox.homeDir,
    gitInfo: { available: true, inPath: true, binary: 'git', version: '2.47.0', detectedFallbackPath: '', hintDirs: [] },
  });
  assert.equal(conflictRes.exitCode, 1);
  assert.equal(conflictRes.payload.errorCode, 'TARGET_CONFLICT');
  assert.equal(readFileSync(join(nonAptDir, 'user-notes.txt'), 'utf8'), 'do-not-delete');
});

test('3. install --dry-run creates nothing and real bare-repo install supports stable/dev channels and git pull --ff-only', (t) => {
  // 3a. --dry-run via real CLI subprocess
  const dryBox = makeCliSandbox(t, 'apt-cli-dryrun-');
  const dryRes = runCliSubprocess(['install', '--channel', 'dev', '--dry-run', '--json'], dryBox.env);
  assert.equal(dryRes.exitCode, 0, dryRes.stderr);
  const dryPayload = JSON.parse(dryRes.stdout);
  assert.equal(dryPayload.ok, true);
  assert.equal(dryPayload.dryRun, true);
  assert.equal(dryPayload.channel, 'dev');
  assert.equal(dryPayload.branch, 'dev');
  assert.equal(dryPayload.plan.repoUrl, DEFAULT_REPO_URL);
  assert.deepEqual(dryPayload.plan.args, [
    'clone',
    '--branch',
    'dev',
    '--',
    DEFAULT_REPO_URL,
    join(dryBox.pluginsDir, 'apt'),
  ]);
  assert.equal(existsSync(dryBox.pluginsDir), false, '--dry-run must not create pluginsDir');
  assert.equal(existsSync(join(dryBox.pluginsDir, 'apt')), false, '--dry-run must not create targetDir');

  // 3b. End-to-end install (stable -> main) against a local bare Git repo + ff-only update
  const stableBox = makeCliSandbox(t, 'apt-cli-e2e-stable-');
  const { bareRepo, upstreamWork } = createLocalBareAptRepo(stableBox.root);

  const installStable = runCli(['install', '--channel', 'stable', '--lang', 'en'], {
    env: stableBox.env,
    homeDir: stableBox.homeDir,
    repoUrl: bareRepo,
  });
  assert.equal(installStable.exitCode, 0, installStable.stderr);
  assert.equal(installStable.payload.ok, true);
  assert.equal(installStable.payload.branch, 'main');
  assert.equal(installStable.payload.installed.state, 'apt_git');
  assert.equal(installStable.payload.installed.plugin.version, '2.4.1');
  assert.equal(installStable.payload.installed.git.branch, 'main');
  assert.match(installStable.stdout, /Next 3 steps to activate APT:/);
  assert.match(installStable.stdout, /\/coord/);

  // Push a fast-forward update to upstream main and verify cloned install supports git pull --ff-only
  gitSync(['checkout', 'main'], upstreamWork);
  writePluginManifest(upstreamWork, { version: '2.4.2' });
  gitSync(['add', 'plugin.json'], upstreamWork);
  gitSync(['commit', '-m', 'chore(release): v2.4.2'], upstreamWork);
  gitSync(['push', 'origin', 'main'], upstreamWork);

  const installedAptDir = join(stableBox.pluginsDir, 'apt');
  gitSync(['pull', '--ff-only', 'origin', 'main'], installedAptDir);
  const updatedManifest = JSON.parse(readFileSync(join(installedAptDir, 'plugin.json'), 'utf8'));
  assert.equal(updatedManifest.version, '2.4.2');

  // Re-running install on already-installed directory must refuse overwrite
  const reinstall = runCli(['install', '--channel', 'stable', '--json'], {
    env: stableBox.env,
    homeDir: stableBox.homeDir,
    repoUrl: bareRepo,
  });
  assert.equal(reinstall.exitCode, 1);
  assert.equal(reinstall.payload.errorCode, 'ALREADY_INSTALLED');
  assert.equal(JSON.parse(readFileSync(join(installedAptDir, 'plugin.json'), 'utf8')).version, '2.4.2');

  // 3c. End-to-end install (dev -> dev) in Chinese
  const devBox = makeCliSandbox(t, 'apt-cli-e2e-dev-');
  const devRepo = createLocalBareAptRepo(devBox.root).bareRepo;
  const installDev = runCli(['install', '--channel', 'dev', '--lang', 'zh'], {
    env: devBox.env,
    homeDir: devBox.homeDir,
    repoUrl: devRepo,
  });
  assert.equal(installDev.exitCode, 0, installDev.stderr);
  assert.equal(installDev.payload.branch, 'dev');
  assert.equal(installDev.payload.installed.plugin.version, '2.5.0-rc.1');
  assert.equal(installDev.payload.installed.git.branch, 'dev');
  assert.match(installDev.stdout, /APT 安装完成/);
  assert.match(installDev.stdout, /\/coord/);
});

test('4. doctor validates healthy, missing git, Node 20 + agy-node fallback, Node 20 without agy-node, dual_install, and --json', (t) => {
  // 4a. Healthy environment via real CLI subprocess --json
  const healthyBox = makeCliSandbox(t, 'apt-cli-doc-ok-');
  const docOkSub = runCliSubprocess(['doctor', '--json'], healthyBox.env);
  assert.equal(docOkSub.exitCode, 0, docOkSub.stderr);
  const docOkJson = JSON.parse(docOkSub.stdout);
  assert.equal(docOkJson.ok, true);
  assert.equal(docOkJson.command, 'doctor');
  assert.equal(Array.isArray(docOkJson.checks), true);
  assert.equal(docOkJson.checks.find((c) => c.id === 'git')?.status, 'pass');
  assert.equal(docOkJson.checks.find((c) => c.id === 'runtime')?.status, 'pass');
  assert.equal(docOkJson.checks.find((c) => c.id === 'install_guard')?.status, 'pass');

  // 4b. Missing git returns exit code 1
  const missingGitEnv = {
    ANTIGRAVITY_GEMINI_DIR: healthyBox.geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: healthyBox.appDataDir,
    APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
    PATH: '',
  };
  const noGitInfo = detectGit({
    env: missingGitEnv,
    platform: 'win32',
    execRunner: () => ({ ok: false, code: 1, stdout: '', stderr: 'not found', error: 'ENOENT' }),
  });
  assert.equal(noGitInfo.available, false);
  const docNoGit = runCli(['doctor', '--json'], {
    env: missingGitEnv,
    homeDir: healthyBox.homeDir,
    gitInfo: noGitInfo,
  });
  assert.equal(docNoGit.exitCode, 1);
  assert.equal(docNoGit.payload.ok, false);
  assert.equal(docNoGit.payload.checks.find((c) => c.id === 'git')?.blocking, true);

  // 4c. Node 20.18.0 + agy-node fallback found -> exit code 0 with warning
  const agyBox = makeCliSandbox(t, 'apt-cli-doc-agynode-');
  const envWithAgyNode = {
    ...agyBox.env,
    ANTIGRAVITY_AGY_NODE: process.execPath,
  };
  const rtWithAgy = detectRuntime({
    env: envWithAgyNode,
    homeDir: agyBox.homeDir,
    nodeVersion: '20.18.0',
    sqliteAvailable: false,
  });
  assert.equal(rtWithAgy.nodeReady, false);
  assert.equal(rtWithAgy.agyNode.found, true);
  assert.equal(rtWithAgy.agyNode.usable, true);
  assert.equal(rtWithAgy.ready, true);

  const docAgy = runCli(['doctor', '--json'], {
    env: envWithAgyNode,
    homeDir: agyBox.homeDir,
    nodeVersion: '20.18.0',
    sqliteAvailable: false,
  });
  assert.equal(docAgy.exitCode, 0);
  assert.equal(docAgy.payload.ok, true);
  assert.equal(docAgy.payload.checks.find((c) => c.id === 'runtime')?.status, 'warn');
  assert.equal(docAgy.payload.runtime.agyNode.usable, true);

  // 4d. Node 20.18.0 + no agy-node found -> blocking exit code 1 with upgrade/Antigravity guidance
  const cleanNode20Env = {
    ANTIGRAVITY_GEMINI_DIR: agyBox.geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: agyBox.appDataDir,
    APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
    PATH: '',
  };
  const docNoAgy = runCli(['doctor', '--lang', 'zh'], {
    env: cleanNode20Env,
    homeDir: agyBox.homeDir,
    nodeVersion: '20.18.0',
    sqliteAvailable: false,
    gitInfo: { available: true, inPath: true, binary: 'git', version: '2.47.0', detectedFallbackPath: '', hintDirs: [] },
  });
  assert.equal(docNoAgy.exitCode, 1);
  assert.equal(docNoAgy.payload.ok, false);
  assert.equal(docNoAgy.payload.checks.find((c) => c.id === 'runtime')?.blocking, true);
  assert.match(docNoAgy.stderr, /agy-node/);
  assert.match(docNoAgy.stderr, /22\.13\.0/);

  // Ensure cross-platform agy-node candidate discovery works cleanly for macOS/Linux mocks
  const linuxAgy = detectAgyNode({
    platform: 'linux',
    homeDir: '/home/tester',
    env: { XDG_CONFIG_HOME: '/home/tester/.cfg' },
    fsOps: {
      existsSync: (p) => p === '/home/tester/.cfg/Antigravity/bin/agy-node',
      lstatSync: () => ({ isDirectory: () => false }),
      realpathSync: (p) => p,
    },
    execRunner: () => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify({ version: '22.15.0', ok: true, sqliteOk: true }),
      stderr: '',
      error: '',
    }),
  });
  assert.equal(linuxAgy.found, true);
  assert.equal(linuxAgy.path, '/home/tester/.cfg/Antigravity/bin/agy-node');

  // 4e. dual_install -> blocking exit code 1
  const dualDocBox = makeCliSandbox(t, 'apt-cli-doc-dual-');
  writePluginManifest(join(dualDocBox.pluginsDir, 'apt'), { name: 'apt', version: '2.4.1' });
  writePluginManifest(join(dualDocBox.pluginsDir, 'project-threads'), { name: 'project-threads', version: '1.1.0' });
  const docDual = runCliSubprocess(['doctor', '--json'], dualDocBox.env);
  assert.equal(docDual.exitCode, 1);
  const dualDocJson = JSON.parse(docDual.stdout);
  assert.equal(dualDocJson.ok, false);
  assert.equal(dualDocJson.guard.status, 'dual_install');
  assert.equal(dualDocJson.checks.find((c) => c.id === 'install_guard')?.blocking, true);
});

test('5. status inspects installed repo, settings updateChannel, legacy_dir_inplace, uninstalled state, and --json', (t) => {
  // 5a. Installed repo + saved updateChannel: "dev"
  const stBox = makeCliSandbox(t, 'apt-cli-status-');
  const { bareRepo } = createLocalBareAptRepo(stBox.root);
  const installed = runCli(['install', '--channel', 'stable'], {
    env: stBox.env,
    homeDir: stBox.homeDir,
    repoUrl: bareRepo,
  });
  assert.equal(installed.exitCode, 0);

  mkdirSync(stBox.stateDir, { recursive: true });
  writeFileSync(
    join(stBox.stateDir, 'settings.json'),
    JSON.stringify({ updateChannel: 'dev' }, null, 2) + '\n',
    'utf8',
  );

  const statusInstalled = runCliSubprocess(['status', '--json'], stBox.env);
  assert.equal(statusInstalled.exitCode, 0, statusInstalled.stderr);
  const stJson = JSON.parse(statusInstalled.stdout);
  assert.equal(stJson.ok, true);
  assert.equal(stJson.command, 'status');
  assert.equal(stJson.installed, true);
  assert.equal(stJson.targetState, 'apt_git');
  assert.equal(stJson.plugin.name, 'apt');
  assert.equal(stJson.plugin.version, '2.4.1');
  assert.equal(stJson.git.isGitRepo, true);
  assert.equal(stJson.git.branch, 'main');
  assert.match(stJson.git.shortSha, /^[0-9a-f]{7,}$/i);
  assert.equal(stJson.settings.updateChannel, 'dev');
  assert.equal(stJson.channel, 'dev');
  assert.equal(stJson.channelSource, 'settings');
  assert.equal(stJson.guard.status, 'clean');

  // 5b. Corrupt settings.json is handled read-only without crashing
  writeFileSync(join(stBox.stateDir, 'settings.json'), '{bad json', 'utf8');
  const statusCorruptSettings = runCliSubprocess(['status', '--json'], stBox.env);
  assert.equal(statusCorruptSettings.exitCode, 0);
  const stCorruptJson = JSON.parse(statusCorruptSettings.stdout);
  assert.equal(stCorruptJson.settings.updateChannel, null);
  assert.ok(stCorruptJson.settings.rawError.length > 0);
  assert.equal(stCorruptJson.channel, 'stable');
  assert.equal(stCorruptJson.channelSource, 'git_branch');

  // 5c. legacy_dir_inplace detection via status
  const legacyBox = makeCliSandbox(t, 'apt-cli-status-legacy-');
  const legacyPluginDir = join(legacyBox.pluginsDir, 'project-threads');
  writePluginManifest(legacyPluginDir, { name: 'apt', version: '2.4.0' });
  const statusLegacy = runCliSubprocess(['status', '--json'], legacyBox.env);
  assert.equal(statusLegacy.exitCode, 0);
  const legacyJson = JSON.parse(statusLegacy.stdout);
  assert.equal(legacyJson.installed, true);
  assert.equal(legacyJson.installLocation, legacyPluginDir);
  assert.equal(legacyJson.guard.status, 'legacy_dir_inplace');
  assert.equal(legacyJson.plugin.version, '2.4.0');

  // 5d. Uninstalled state
  const emptyBox = makeCliSandbox(t, 'apt-cli-status-empty-');
  const statusEmpty = runCliSubprocess(['status', '--json'], emptyBox.env);
  assert.equal(statusEmpty.exitCode, 0);
  const emptyJson = JSON.parse(statusEmpty.stdout);
  assert.equal(emptyJson.installed, false);
  assert.equal(emptyJson.targetState, 'absent');
  assert.equal(emptyJson.guard.status, 'clean');
});

test('6. Argument validation, injection safety, host-dir guard, zero cross-boundary imports, OIDC workflow, zero U+00B7, and strict LF', (t) => {
  const box = makeCliSandbox(t, 'apt-cli-sec-');

  // 6a. Help & version flags
  const helpRes = runCliSubprocess(['--help'], box.env);
  assert.equal(helpRes.exitCode, 0);
  assert.match(helpRes.stdout, /install/i);
  assert.match(helpRes.stdout, /doctor/i);
  assert.match(helpRes.stdout, /status/i);

  const verRes = runCliSubprocess(['--version', '--json'], box.env);
  assert.equal(verRes.exitCode, 0);
  const verJson = JSON.parse(verRes.stdout);
  assert.equal(verJson.ok, true);
  assert.equal(verJson.version, '0.1.0');

  // 6b. Invalid options, unknown command, and leading-dash option injection rejections
  const badChannel = runCliSubprocess(['install', '--channel', 'nightly', '--json'], box.env);
  assert.equal(badChannel.exitCode, 1);
  assert.equal(JSON.parse(badChannel.stdout).errorCode, 'INVALID_CHANNEL');

  const badCmd = runCliSubprocess(['unknown-cmd'], box.env);
  assert.equal(badCmd.exitCode, 1);

  const badFlag = runCliSubprocess(['doctor', '--unknown-flag'], box.env);
  assert.equal(badFlag.exitCode, 1);

  const dashDir = runCliSubprocess(['install', '--dir', '-uexec=id', '--json'], box.env);
  assert.equal(dashDir.exitCode, 1);
  assert.equal(JSON.parse(dashDir.stdout).errorCode, 'INVALID_DIR');

  const doubleDashDir = parseCliArgs(['install', '--dir=--upload-pack=evil']);
  assert.equal(doubleDashDir.ok, false);
  assert.equal(doubleDashDir.errorCode, 'INVALID_DIR');

  assert.equal(validateSafePathOption('-foo').ok, false);
  assert.equal(validateSafePathOption('bad\npath').ok, false);
  assert.equal(validateSafePathOption('').ok, false);

  const badLang = runCliSubprocess(['status', '--lang', 'fr'], box.env);
  assert.equal(badLang.exitCode, 1);

  // 6c. Fail-closed host directory guard when APT_FORBID_DEFAULT_HOST_STATE_DIR=1 without isolated env
  const unisolatedEnv = buildTestChildEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: undefined,
      ANTIGRAVITY_APP_DATA_DIR: undefined,
      APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
    },
    { tempRoot: box.root },
  );
  const guardedRes = runCliSubprocess(['status'], unisolatedEnv);
  assert.notEqual(guardedRes.exitCode, 0);
  assert.match(guardedRes.stderr, /FORBIDDEN_HOST_STATE_DIR_IN_TEST/);

  // 6d. Static hygiene & isolation assertions
  const pkgJson = JSON.parse(readFileSync(CLI_PKG, 'utf8'));
  assert.equal(pkgJson.type, 'module');
  assert.deepEqual(pkgJson.dependencies, {});
  assert.equal(pkgJson.engines?.node, '>=18.0.0');
  assert.equal(pkgJson.publishConfig?.access, 'public');
  assert.equal(pkgJson.publishConfig?.provenance, true);
  assert.equal(pkgJson.repository?.directory, 'packages/apt-cli');
  assert.ok(pkgJson.repository?.url.includes(CANONICAL_APT_REPO_SLUG));

  const coreSrc = readFileSync(CLI_CORE, 'utf8');
  const binSrc = readFileSync(CLI_BIN, 'utf8');
  const readmeSrc = readFileSync(CLI_README, 'utf8');
  const testSrc = readFileSync(join(REPO_ROOT, 'tests', 'cli-npx-installer.test.mjs'), 'utf8');
  const workflowSrc = readFileSync(WORKFLOW_FILE, 'utf8');

  // Zero cross-boundary imports from root ../../lib/* and zero shell: true / exec()
  for (const [label, src] of [
    ['packages/apt-cli/lib/core.mjs', coreSrc],
    ['packages/apt-cli/bin/apt.mjs', binSrc],
  ]) {
    assert.equal(/\.\.\/\.\.\/lib/i.test(src), false, `${label} must be 100% self-contained`);
    assert.equal(/shell\s*:\s*true/.test(src), false, `${label} must never pass shell: true`);
    assert.equal(/\b(?:exec|execSync)\s*\(/.test(src), false, `${label} must never call exec or execSync`);
    assert.equal(src.includes('import.meta.dirname'), false, `${label} must remain Node >= 18 compatible`);
  }
  assert.equal(binSrc.startsWith('#!/usr/bin/env node\n'), true, 'bin/apt.mjs must start with node shebang');
  assert.equal(coreSrc.includes('shell: false'), true);

  // OIDC Trusted Publishing workflow assertions
  assert.match(workflowSrc, /id-token:\s*write/);
  assert.match(workflowSrc, /contents:\s*read/);
  assert.match(workflowSrc, /node-version:\s*['"]?24['"]?/);
  assert.match(workflowSrc, /npm publish --provenance --access public/);
  assert.match(workflowSrc, /cli-v\*/);
  assert.equal(workflowSrc.includes('NPM_' + 'TOKEN'), false, 'OIDC workflow must never use long-lived npm token secret');
  assert.equal(workflowSrc.includes('NODE_AUTH_' + 'TOKEN'), false, 'OIDC workflow must not override NODE_AUTH_TOKEN');

  // Strict LF on all touched .mjs files & zero U+00B7 middle dot across all new files
  for (const [label, filePath] of [
    ['packages/apt-cli/bin/apt.mjs', CLI_BIN],
    ['packages/apt-cli/lib/core.mjs', CLI_CORE],
    ['tests/cli-npx-installer.test.mjs', join(REPO_ROOT, 'tests', 'cli-npx-installer.test.mjs')],
  ]) {
    const rawBytes = readFileSync(filePath);
    assert.equal(rawBytes.includes(Buffer.from('\r\n')), false, `${label} must use strict LF line endings`);
  }

  for (const [label, src] of [
    ['packages/apt-cli/bin/apt.mjs', binSrc],
    ['packages/apt-cli/lib/core.mjs', coreSrc],
    ['packages/apt-cli/package.json', readFileSync(CLI_PKG, 'utf8')],
    ['packages/apt-cli/README.md', readmeSrc],
    ['.github/workflows/publish-cli.yml', workflowSrc],
    ['tests/cli-npx-installer.test.mjs', testSrc],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${label} must never contain U+00B7 middle dot`);
  }
});

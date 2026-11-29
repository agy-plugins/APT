import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  buildCodexExecArgs,
  buildCodexResumeArgs,
  buildCodexSpawnTargetEnv,
  buildSanitizedSubprocessEnv,
  discoverCodexCandidates,
  isGuiHostNodeExecutable,
  killCodexProcessTree,
  parseCodexLoginOutput,
  PROBE_CACHE_TTL_MS,
  probeCodexEnvironment,
  readCodexBundledModels,
  readCodexConfigSummary,
  readCodexModelsCatalog,
  redactPotentialSecrets,
  resetCodexModelsCatalogCache,
  resetCodexProbeCache,
  resolveCodexExecutable,
  resolveCodexModelsCatalog,
  resolveCodexSpawnTarget,
  resolveNativeCodexFromEntryScript,
  resolveNpmCmdShimTarget,
  resolveNpmSpawnTarget,
  resolvePreferredNodeExecutable,
  spawnCodexTurn,
} from '../lib/engines/codex-client.mjs';

function makeTempDir(t, prefix = 'pt-codex-probe-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      // Ignore cleanup failures
    }
  });
  return dir;
}

test('Codex binary discovery respects precedence (configured > PATH > t3 > WindowsApps) and resolves npm .cmd shims statically without shell', (t) => {
  const root = makeTempDir(t);
  const homeDir = join(root, 'home');
  const appData = join(root, 'appdata');
  const pf = join(root, 'ProgramFiles');
  const pathDir = join(root, 'path-bin');
  const customDir = join(root, 'custom');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
  mkdirSync(join(homeDir, '.t3', 'tools', 'codex', '0.172.0', 'bin'), { recursive: true });
  mkdirSync(join(pf, 'WindowsApps', 'OpenAI.Codex_26.1120.6357.0', 'app', 'resources'), {
    recursive: true,
  });
  mkdirSync(pathDir, { recursive: true });
  mkdirSync(customDir, { recursive: true });

  const t3Exe = join(homeDir, '.t3', 'tools', 'codex', '0.172.0', 'bin', 'codex.exe');
  const msixExe = join(
    pf,
    'WindowsApps',
    'OpenAI.Codex_26.1120.6357.0',
    'app',
    'resources',
    'codex.exe',
  );
  const npmShim = join(appData, 'npm', 'codex.cmd');
  const npmEntryJs = join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const pathExe = join(pathDir, 'codex.exe');
  const customExe = join(customDir, 'my-codex.exe');

  writeFileSync(t3Exe, 'stub-exe', 'utf8');
  writeFileSync(msixExe, 'stub-exe', 'utf8');
  writeFileSync(npmEntryJs, 'console.log("codex-cli 0.173.0");\n', 'utf8');
  writeFileSync(
    npmShim,
    `@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`,
    'utf8',
  );
  writeFileSync(pathExe, 'stub-exe', 'utf8');
  writeFileSync(customExe, 'stub-exe', 'utf8');

  const env = {
    PATH: pathDir,
    APPDATA: appData,
    ProgramFiles: pf,
  };

  // 1. Configured path wins over all
  const resConfigured = resolveCodexExecutable({
    configuredPath: customExe,
    platform: 'win32',
    env,
    homeDir,
    skipSystemPathLookup: true,
  });
  assert.equal(resConfigured.found, true);
  assert.equal(resConfigured.binaryPath, resolve(customExe));
  assert.equal(resConfigured.source, 'configured');

  // 2. Without configured path, PATH wins over npm/t3/WindowsApps
  const resPath = resolveCodexExecutable({
    platform: 'win32',
    env,
    homeDir,
    skipSystemPathLookup: true,
  });
  assert.equal(resPath.found, true);
  assert.equal(resPath.binaryPath, resolve(pathExe));
  assert.equal(resPath.source, 'path');

  // 3. Without PATH, npm .cmd shim is statically parsed to process.execPath + codex.js (shell: false)
  const envNoPath = { PATH: '', APPDATA: appData, ProgramFiles: pf };
  const resNpmShim = resolveCodexExecutable({
    platform: 'win32',
    env: envNoPath,
    homeDir,
    skipSystemPathLookup: true,
  });
  assert.equal(resNpmShim.found, true);
  assert.equal(resNpmShim.binaryPath, resolve(npmShim));
  assert.equal(resNpmShim.spawnTarget.resolvedType, 'node-shim');
  assert.equal(resNpmShim.spawnTarget.command, process.execPath);
  assert.deepEqual(resNpmShim.spawnTarget.prefixArgs, [resolve(npmEntryJs)]);

  // 4. Without npm, .t3/tools and WindowsApps MSIX are discovered cleanly
  const envNoNpm = { PATH: '', APPDATA: join(root, 'empty-appdata'), ProgramFiles: pf };
  const cands = discoverCodexCandidates({
    platform: 'win32',
    env: envNoNpm,
    homeDir,
    skipSystemPathLookup: true,
  });
  assert.equal(cands[0].path, resolve(t3Exe));
  assert.equal(cands[0].source, 't3-tools');
  assert.equal(cands[1].path, resolve(msixExe));
  assert.equal(cands[1].source, 'windows-store');

  // 5. Unresolvable .cmd shim NEVER falls back to shell execution
  const badShim = join(root, 'bad-codex.cmd');
  writeFileSync(badShim, '@ECHO off\r\ncalc.exe %*\r\n', 'utf8');
  assert.equal(resolveNpmCmdShimTarget(badShim, 'codex'), null);
  assert.equal(resolveCodexSpawnTarget(badShim, { platform: 'win32' }), null);

  // 5b. Real node.exe inside .cmd shim must NOT short-circuit before script resolution;
  //     extensionless POSIX script on win32 must NOT spawn with ENOENT.
  const posixDummy = join(root, 'codex');
  writeFileSync(posixDummy, '#!/bin/sh\necho posix\n', 'utf8');
  assert.equal(resolveCodexSpawnTarget(posixDummy, { platform: 'win32' }), null);

  const realNodeShim = join(root, 'real-node-codex.cmd');
  writeFileSync(
    realNodeShim,
    `@ECHO off\r\n"${process.execPath}" "${npmEntryJs}" %*\r\n`,
    'utf8',
  );
  const realNodeTarget = resolveCodexSpawnTarget(realNodeShim, { platform: 'win32' });
  assert.equal(realNodeTarget.resolvedType, 'node-shim');
  assert.equal(realNodeTarget.command, process.execPath);
  assert.deepEqual(realNodeTarget.prefixArgs, [resolve(npmEntryJs)]);

  // 6. npm.cmd shim static resolution avoids npm.ps1 & cmd.exe
  const npmCmdDir = join(root, 'node-install');
  const npmCliJs = join(npmCmdDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const npmCmd = join(npmCmdDir, 'npm.cmd');
  mkdirSync(join(npmCmdDir, 'node_modules', 'npm', 'bin'), { recursive: true });
  writeFileSync(npmCliJs, '// npm-cli\n', 'utf8');
  writeFileSync(
    npmCmd,
    `@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n`,
    'utf8',
  );
  const npmTarget = resolveNpmSpawnTarget({
    platform: 'win32',
    env: { PATH: npmCmdDir },
    nodeExe: process.execPath,
    skipSystemPathLookup: true,
  });
  assert.equal(npmTarget.available, true);
  assert.equal(npmTarget.resolvedType, 'node-cli');
  assert.equal(npmTarget.command, process.execPath);
  assert.deepEqual(npmTarget.prefixArgs, [resolve(npmCliJs)]);
});

test('readCodexConfigSummary uses strict whitelist and never leaks auth/tokens/endpoints; readCodexModelsCatalog parses models_cache.json cleanly', (t) => {
  const root = makeTempDir(t);
  const codexHome = join(root, '.codex');
  mkdirSync(codexHome, { recursive: true });

  // Plant auth.json and sensitive fields inside config.toml to verify zero leakage
  writeFileSync(
    join(codexHome, 'auth.json'),
    JSON.stringify({ OPENAI_API_KEY: 'sk-SUPER-SECRET-TOKEN-9999', tokens: { access_token: 'eyJaaaa.bbbb.cccc' } }),
    'utf8',
  );
  writeFileSync(
    join(codexHome, 'config.toml'),
    [
      '# Codex config',
      'model = "gpt-6.2-custom"',
      'model_provider = "openai"',
      'model_reasoning_effort = "high"',
      'approval_policy = "never"',
      'sandbox_mode = "workspace-write"',
      'service_tier = "priority"',
      'personality = "concise\u00b7focused"',
      'experimental_bearer_token = "sk-LEAK-CHECK-123456"',
      'base_url = "https://internal-secret-proxy.example.com/v1"',
      'http_headers = { Authorization = "Bearer secret-header-xyz" }',
      '',
      '[model_providers.custom]',
      'base_url = "https://hidden-provider.example.com"',
      '',
      '[desktop]',
      'enabled-reasoning-efforts = ["low", "medium", "high", "xhigh", "max"]',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(codexHome, 'models_cache.json'),
    JSON.stringify({
      fetched_at: '2026-11-29T00:00:00.000Z',
      client_version: '0.172.0',
      identity: { email: 'secret-user@example.com' },
      models: [
        {
          slug: 'gpt-6.1-sol',
          display_name: 'GPT-6.1-Sol\u00b7Fast',
          description: 'Coding model\u00b7v1',
          default_reasoning_level: 'low',
          supported_reasoning_levels: [
            { effort: 'low', description: 'Fast' },
            { effort: 'high', description: 'Deep' },
            { effort: 'xhigh', description: 'Extra high' },
          ],
          visibility: 'list',
          priority: 2,
          context_window: 500000,
          auto_compact_token_limit: 450000,
        },
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT-6.2-Sol',
          description: 'Flagship model',
          default_reasoning_level: 'medium',
          supported_reasoning_levels: [
            { effort: 'medium', description: 'Balanced' },
            { effort: 'xhigh', description: 'Deep' },
          ],
          visibility: 'list',
          priority: 1,
          context_window: 500000,
          auto_compact_token_limit: 450000,
        },
        {
          slug: 'internal-hidden',
          display_name: 'Hidden Model',
          visibility: 'hide',
          priority: 0,
        },
      ],
    }),
    'utf8',
  );

  const cfg = readCodexConfigSummary({ codexHome });
  const serializedCfg = JSON.stringify(cfg);
  assert.equal(cfg.exists, true);
  assert.equal(cfg.model, 'gpt-6.2-custom');
  assert.equal(cfg.personality, 'concise - focused');
  assert.equal(cfg.model_provider, 'openai');
  assert.equal(cfg.model_reasoning_effort, 'high');
  assert.equal(cfg.sandbox_mode, 'workspace-write');
  assert.deepEqual(cfg.enabledReasoningEfforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(serializedCfg.includes('sk-'), false);
  assert.equal(serializedCfg.includes('internal-secret-proxy'), false);
  assert.equal(serializedCfg.includes('secret-header'), false);
  assert.equal(serializedCfg.includes('\u00b7'), false);

  const catalog = readCodexModelsCatalog({ codexHome, configSummary: cfg });
  const serializedCat = JSON.stringify(catalog);
  assert.equal(catalog.exists, true);
  assert.equal(serializedCat.includes('secret-user@example.com'), false);
  assert.equal(serializedCat.includes('\u00b7'), false);
  // Sorted by priority, hides visibility='hide' unless matching configured model
  assert.equal(catalog.models[0].slug, 'gpt-6.2-custom');
  assert.equal(catalog.models[1].slug, 'gpt-6.2-sol');
  assert.equal(catalog.models[2].slug, 'gpt-6.1-sol');
  assert.equal(catalog.models[2].displayName, 'GPT-6.1-Sol - Fast');
  assert.equal(catalog.models.some((m) => m.slug === 'internal-hidden'), false);
});

test('probeCodexEnvironment parses stderr login status via mock Node shim and enforces CLI arg invariants', async (t) => {
  const root = makeTempDir(t);
  const codexHome = join(root, '.codex');
  const binDir = join(root, 'bin');
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const mockCodexJs = join(binDir, 'mock-codex.js');
  writeFileSync(
    mockCodexJs,
    [
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") {',
      '  process.stdout.write("codex-cli 0.172.0-mock\\n");',
      '  process.exit(0);',
      '}',
      'if (args[0] === "login" && args[1] === "status") {',
      '  // Real codex prints login status to stderr with empty stdout',
      '  process.stderr.write("Logged in using ChatGPT (token sk-SECRET-1234567890)\\n");',
      '  process.exit(0);',
      '}',
      'process.exit(1);',
    ].join('\n'),
    'utf8',
  );

  // Test parseCodexLoginOutput directly as well
  const stderrOnly = parseCodexLoginOutput('', 'Logged in using ChatGPT\n', 0);
  assert.equal(stderrOnly.loggedIn, true);
  assert.equal(stderrOnly.authMode, 'chatgpt');

  const notLogged = parseCodexLoginOutput('', 'Not logged in\n', 1);
  assert.equal(notLogged.loggedIn, false);

  resetCodexProbeCache();
  const probe = await probeCodexEnvironment({
    configuredPath: mockCodexJs,
    codexHome,
    forceRefresh: true,
    disableCache: true,
    skipSystemPathLookup: true,
  });

  assert.equal(probe.installed, true);
  assert.equal(probe.version, '0.172.0-mock');
  assert.equal(probe.loginStatus.loggedIn, true);
  assert.equal(probe.loginStatus.authMode, 'chatgpt');
  assert.equal(probe.loginStatus.statusText.includes('sk-SECRET'), false);
  assert.match(probe.loginStatus.statusText, /\[redacted\]/);

  // Verify exec vs exec resume CLI contract (resume MUST NOT include -s, -C, or --color)
  const execArgs = buildCodexExecArgs({
    lastMsgFile: '/tmp/last.md',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    sandboxMode: 'workspace-write',
    skipGitRepoCheck: true,
  });
  assert.equal(execArgs[0], 'exec');
  assert.ok(execArgs.includes('--json'));
  assert.ok(execArgs.includes('--skip-git-repo-check'));
  assert.equal(execArgs.at(-1), '-');

  const resumeArgs = buildCodexResumeArgs({
    sessionId: '0199a213-1111-2222-3333-444455556666',
    lastMsgFile: '/tmp/last2.md',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'xhigh',
    sandboxMode: 'read-only',
  });
  assert.equal(resumeArgs[0], 'exec');
  assert.equal(resumeArgs[1], 'resume');
  assert.equal(resumeArgs.includes('-s'), false);
  assert.equal(resumeArgs.includes('--sandbox'), false);
  assert.equal(resumeArgs.includes('-C'), false);
  assert.equal(resumeArgs.includes('--cd'), false);
  assert.equal(resumeArgs.includes('--color'), false);
  assert.ok(resumeArgs.includes('sandbox_mode="read-only"'));
  assert.ok(resumeArgs.includes('model_reasoning_effort="xhigh"'));
  assert.deepEqual(resumeArgs.slice(-2), ['0199a213-1111-2222-3333-444455556666', '-']);

  assert.throws(() => buildCodexExecArgs({ model: 'gpt; rm -rf /' }), /Invalid Codex model slug/);
  assert.throws(() => buildCodexExecArgs({ reasoningEffort: 'bogus' }), /Invalid Codex reasoning effort/);
  assert.throws(() => buildCodexExecArgs({ sandboxMode: 'evil' }), /Invalid Codex sandbox mode/);
});


test('P0-1 & P2-2 & P2-3: sanitized subprocess env strips host credentials, custom CODEX_HOME + catalog mtime cache works, and Windows shim platform arg works cross-host', async (t) => {
  const root = makeTempDir(t, 'pt-codex-p01-p2-');
  const customHomeA = join(root, 'codex-home-a');
  const customHomeB = join(root, 'codex-home-b');
  mkdirSync(customHomeA, { recursive: true });
  mkdirSync(customHomeB, { recursive: true });
  writeFileSync(join(customHomeA, 'config.toml'), 'model = "gpt-5.4-a"\n', 'utf8');
  writeFileSync(join(customHomeB, 'config.toml'), 'model = "gpt-5.4-b"\n', 'utf8');

  // P2-2: readCodexConfigSummary respects { env } with custom CODEX_HOME
  const cfgA = readCodexConfigSummary({ env: { CODEX_HOME: customHomeA } });
  const cfgB = readCodexConfigSummary({ env: { CODEX_HOME: customHomeB } });
  assert.equal(cfgA.model, 'gpt-5.4-a');
  assert.equal(cfgB.model, 'gpt-5.4-b');

  // P2-2: readCodexModelsCatalog uses mtimeMs:size cache and invalidates when file changes
  resetCodexModelsCatalogCache();
  const catPath = join(customHomeA, 'models_cache.json');
  writeFileSync(
    catPath,
    JSON.stringify({
      client_version: '0.1.0',
      models: [{ slug: 'gpt-5.4-alpha', display_name: 'GPT-5.4 Alpha', visibility: 'list', priority: 1 }],
    }),
    'utf8',
  );
  const catPass1 = readCodexModelsCatalog({ env: { CODEX_HOME: customHomeA } });
  assert.equal(catPass1.models.map((m) => m.slug).join(','), 'gpt-5.4-alpha');
  const catPass2Cached = readCodexModelsCatalog({ env: { CODEX_HOME: customHomeA } });
  assert.equal(catPass2Cached.models.map((m) => m.slug).join(','), 'gpt-5.4-alpha');

  writeFileSync(
    catPath,
    JSON.stringify({
      client_version: '0.2.0',
      models: [
        { slug: 'gpt-5.4-alpha', display_name: 'GPT-5.4 Alpha', visibility: 'list', priority: 1 },
        { slug: 'gpt-5.4-beta', display_name: 'GPT-5.4 Beta', visibility: 'list', priority: 2 },
      ],
    }),
    'utf8',
  );
  const futureDate = new Date(Date.now() + 5000);
  utimesSync(catPath, futureDate, futureDate);
  const catPass3Refreshed = readCodexModelsCatalog({ env: { CODEX_HOME: customHomeA } });
  assert.equal(catPass3Refreshed.clientVersion, '0.2.0');
  assert.equal(catPass3Refreshed.models.map((m) => m.slug).join(','), 'gpt-5.4-alpha,gpt-5.4-beta');

  // P2-3: resolveNpmCmdShimTarget passes platform='win32' into backslash path normalization
  const winShimDir = join(root, 'win-shim');
  const winEntryDir = join(winShimDir, 'node_modules', '@openai', 'codex', 'bin');
  mkdirSync(winEntryDir, { recursive: true });
  const winEntryJs = join(winEntryDir, 'codex.js');
  writeFileSync(winEntryJs, 'console.log("ok");\n', 'utf8');
  const winCmd = join(winShimDir, 'codex.cmd');
  writeFileSync(
    winCmd,
    '@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    'utf8',
  );
  const resolvedWinShim = resolveNpmCmdShimTarget(winCmd, 'codex', { platform: 'win32' });
  assert.ok(resolvedWinShim);
  assert.equal(resolvedWinShim.type, 'script');
  assert.equal(resolvedWinShim.path.toLowerCase(), resolve(winEntryJs).toLowerCase());

  // P0-1: buildSanitizedSubprocessEnv strips host Antigravity IPC secrets before probeCodexEnvironment & spawnCodexTurn
  const dirtyEnv = {
    ...process.env,
    CODEX_HOME: customHomeA,
    ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf-token-999',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41234',
    ANTIGRAVITY_AGENTAPI_EXE: 'C:\\secret\\agentapi.exe',
    SAFE_CUSTOM_VAR: 'keep-me',
  };
  const cleanEnv = buildSanitizedSubprocessEnv(dirtyEnv);
  assert.equal('ANTIGRAVITY_CSRF_TOKEN' in cleanEnv, false);
  assert.equal('ANTIGRAVITY_LS_ADDRESS' in cleanEnv, false);
  assert.equal('ANTIGRAVITY_AGENTAPI_EXE' in cleanEnv, false);
  assert.equal(cleanEnv.SAFE_CUSTOM_VAR, 'keep-me');

  const binDir = join(root, 'env-bin');
  mkdirSync(binDir, { recursive: true });
  const envSpyJs = join(binDir, 'spy-codex.mjs');
  const capturedEnvFile = join(root, 'captured-spawn-env.json');
  writeFileSync(
    envSpyJs,
    [
      'import { writeFileSync } from "node:fs";',
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { process.stdout.write("codex-cli 0.99.9\\n"); process.exit(0); }',
      'if (args[0] === "login" && args[1] === "status") { process.stderr.write("Logged in\\n"); process.exit(0); }',
      `writeFileSync(${JSON.stringify(capturedEnvFile)}, JSON.stringify({`,
      '  csrf: process.env.ANTIGRAVITY_CSRF_TOKEN ?? null,',
      '  ls: process.env.ANTIGRAVITY_LS_ADDRESS ?? null,',
      '  agentapi: process.env.ANTIGRAVITY_AGENTAPI_EXE ?? null,',
      '  safe: process.env.SAFE_CUSTOM_VAR ?? null,',
      '}), "utf8");',
      'process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }) + "\\n");',
      'process.exit(0);',
    ].join('\n'),
    'utf8',
  );

  resetCodexProbeCache();
  let seenProbeExecEnv = null;
  const probeWithSpy = await probeCodexEnvironment({
    configuredPath: envSpyJs,
    env: dirtyEnv,
    forceRefresh: true,
    disableCache: true,
    skipSystemPathLookup: true,
    execFileFn: (cmd, args, opts, cb) => {
      seenProbeExecEnv = opts.env;
      cb(null, 'codex-cli 0.99.9\n', 'Logged in\n');
    },
  });
  assert.equal(probeWithSpy.installed, true);
  assert.equal('ANTIGRAVITY_CSRF_TOKEN' in seenProbeExecEnv, false);
  assert.equal('ANTIGRAVITY_LS_ADDRESS' in seenProbeExecEnv, false);
  assert.equal('ANTIGRAVITY_AGENTAPI_EXE' in seenProbeExecEnv, false);

  const spawnTarget = resolveCodexSpawnTarget(envSpyJs);
  const eventsOut = join(root, 'turn-events.jsonl');
  const stderrOut = join(root, 'turn-stderr.log');
  await new Promise((resolveDone, rejectDone) => {
    spawnCodexTurn({
      spawnTarget,
      args: ['exec', '--json', '-'],
      cwd: root,
      promptText: 'hi',
      eventsFilePath: eventsOut,
      stderrFilePath: stderrOut,
      env: dirtyEnv,
      onExit: () => resolveDone(),
    });
    setTimeout(() => rejectDone(new Error('Timed out waiting for spy-codex exit')), 5000).unref();
  });
  await new Promise((r) => setTimeout(r, 30));
  const capturedEnv = JSON.parse(readFileSync(capturedEnvFile, 'utf8'));
  assert.equal(capturedEnv.csrf, null);
  assert.equal(capturedEnv.ls, null);
  assert.equal(capturedEnv.agentapi, null);
  assert.equal(capturedEnv.safe, 'keep-me');
});

test('P1-2: killCodexProcessTree enforces fail-closed identity verification on Windows and POSIX', async () => {
  // Windows: tasklist error (known: false) must NEVER penetrate to taskkill
  let winTaskkillCalls = 0;
  const winFailClosed = await killCodexProcessTree(4242, {
    platform: 'win32',
    isTrackedLive: false,
    isPidAliveFn: () => true,
    execFileFn: (cmd, args, opts, cb) => {
      if (cmd === 'tasklist.exe') {
        cb(new Error('tasklist access denied'), '', 'ERROR');
        return;
      }
      if (cmd === 'taskkill.exe') {
        winTaskkillCalls += 1;
      }
      cb(null, '', '');
    },
  });
  assert.equal(winFailClosed.killed, false);
  assert.equal(winFailClosed.alreadyExited, false);
  assert.equal(winFailClosed.verificationFailed, true);
  assert.equal(winTaskkillCalls, 0);

  // Windows: mismatched process name must refuse taskkill cleanly
  const winMismatch = await killCodexProcessTree(4242, {
    platform: 'win32',
    isTrackedLive: false,
    isPidAliveFn: () => true,
    execFileFn: (cmd, args, opts, cb) => {
      if (cmd === 'tasklist.exe') {
        cb(null, '"notepad.exe","4242","Console","1","12,000 K"\r\n', '');
        return;
      }
      if (cmd === 'taskkill.exe') winTaskkillCalls += 1;
      cb(null, '', '');
    },
  });
  assert.equal(winMismatch.killed, false);
  assert.equal(winMismatch.alreadyExited, true);
  assert.equal(winMismatch.pidMismatch, true);
  assert.equal(winTaskkillCalls, 0);

  // POSIX: untracked PID verifies via `ps -p <pid> -o comm=` with shell: false
  let killSignals = [];
  let psCalls = [];
  const posixFailClosed = await killCodexProcessTree(5353, {
    platform: 'linux',
    isTrackedLive: false,
    isPidAliveFn: () => true,
    killFn: (pid, sig) => killSignals.push({ pid, sig }),
    execFileFn: (cmd, args, opts, cb) => {
      psCalls.push({ cmd, args, shell: opts.shell });
      cb(new Error('ps failed'), '', 'error');
    },
  });
  assert.equal(psCalls[0].cmd, 'ps');
  assert.deepEqual(psCalls[0].args, ['-p', '5353', '-o', 'comm=']);
  assert.equal(psCalls[0].shell, false);
  assert.equal(posixFailClosed.killed, false);
  assert.equal(posixFailClosed.alreadyExited, false);
  assert.equal(posixFailClosed.verificationFailed, true);
  assert.equal(killSignals.length, 0);

  // POSIX: mismatched comm must NOT send signal
  const posixMismatch = await killCodexProcessTree(5353, {
    platform: 'linux',
    isTrackedLive: false,
    isPidAliveFn: () => true,
    killFn: (pid, sig) => killSignals.push({ pid, sig }),
    execFileFn: (cmd, args, opts, cb) => {
      cb(null, 'python3\n', '');
    },
  });
  assert.equal(posixMismatch.killed, false);
  assert.equal(posixMismatch.alreadyExited, true);
  assert.equal(posixMismatch.pidMismatch, true);
  assert.equal(killSignals.length, 0);

  // POSIX: matching process name terminates process group cleanly
  let alive = true;
  const posixOk = await killCodexProcessTree(5353, {
    platform: 'linux',
    spawnCommand: 'codex',
    isTrackedLive: false,
    isPidAliveFn: () => alive,
    killFn: (pid, sig) => {
      killSignals.push({ pid, sig });
      alive = false;
    },
    execFileFn: (cmd, args, opts, cb) => {
      cb(null, '/usr/local/bin/codex\n', '');
    },
  });
  assert.equal(posixOk.killed, true);
  assert.deepEqual(killSignals, [{ pid: -5353, sig: 'SIGTERM' }]);
});

test('Issue #30: readCodexModelsCatalog / probeCodexEnvironment enforce 3-tier zero-billing catalog fallback, strict visibility filtering, binary+version cache, and old-CLI silent degrade', async (t) => {
  const root = makeTempDir(t, 'pt-codex-tier3-');
  const binDir = join(root, 'bin');
  const codexHome = join(root, '.codex');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  const cliJs = join(binDir, 'mock-codex-tier.mjs');
  writeFileSync(cliJs, 'console.log("ok");\n', 'utf8');

  const dirtyEnv = {
    ...process.env,
    CODEX_HOME: codexHome,
    ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf-tier',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49999',
  };

  // Tier 2 fallback when models_cache.json is missing: spawns `codex debug models --bundled` with shell: false & sanitized env
  resetCodexProbeCache();
  let bundledSpawnCount = 0;
  let bundledSpawnArgs = null;
  let bundledSpawnOpts = null;
  const mockVersion = { v: '0.118.0' };
  const fakeExecFile = (cmd, args, opts, cb) => {
    const argv = Array.isArray(args) ? args : [];
    const cmdLine = argv.join(' ');
    if (cmdLine.includes('--version')) {
      cb(null, `codex-cli ${mockVersion.v}\n`, '');
      return;
    }
    if (cmdLine.includes('login status')) {
      cb(null, 'Logged in using ChatGPT\n', '');
      return;
    }
    if (cmdLine.includes('debug models --bundled')) {
      bundledSpawnCount += 1;
      bundledSpawnArgs = argv;
      bundledSpawnOpts = opts;
      cb(
        null,
        JSON.stringify({
          models: [
            {
              slug: 'gpt-hidden-internal',
              display_name: 'Hidden Model',
              visibility: 'hide',
              priority: 1,
            },
            {
              slug: 'gpt-beta-experimental',
              display_name: 'Beta Flag',
              visibility: 'internal',
              priority: 2,
            },
            {
              slug: 'gpt-5.4-codex',
              display_name: 'GPT-5.4 Codex',
              visibility: 'list',
              default_reasoning_level: 'high',
              supported_reasoning_levels: [
                { effort: 'minimal' },
                { effort: 'low' },
                { effort: 'medium' },
                { effort: 'high' },
                { effort: 'xhigh' },
              ],
              priority: 10,
            },
            {
              slug: 'o3-legacy',
              display_name: 'O3 Legacy',
              priority: 20,
            },
          ],
        }),
        '',
      );
      return;
    }
    cb(null, '', '');
  };

  const probeTier2 = await probeCodexEnvironment({
    configuredPath: cliJs,
    env: dirtyEnv,
    homeDir: root,
    forceRefresh: true,
    disableCache: true,
    skipSystemPathLookup: true,
    execFileFn: fakeExecFile,
  });
  assert.equal(bundledSpawnCount, 1, 'Missing models_cache.json triggers Tier 2 bundled spawn once');
  assert.ok(bundledSpawnArgs.slice(-3).join(' ') === 'debug models --bundled');
  assert.equal(bundledSpawnOpts.shell, false, 'Tier 2 bundled spawn must enforce shell: false');
  assert.equal(bundledSpawnOpts.timeout, 4000, 'Tier 2 bundled spawn enforces ~4000ms timeout');
  assert.equal('ANTIGRAVITY_CSRF_TOKEN' in bundledSpawnOpts.env, false);
  assert.equal('ANTIGRAVITY_LS_ADDRESS' in bundledSpawnOpts.env, false);
  assert.equal(probeTier2.modelsSource, 'bundled');
  assert.deepEqual(
    probeTier2.models.map((m) => m.slug),
    ['gpt-5.4-codex', 'o3-legacy'],
    'Must strictly filter out visibility !== list while keeping list and omitted visibility sorted by priority',
  );

  // Calling resolveCodexModelsCatalog again with SAME binary + version hits memory cache without respawning
  const cachedTier2 = await resolveCodexModelsCatalog({
    codexHome,
    env: dirtyEnv,
    homeDir: root,
    spawnTarget: { command: process.execPath, prefixArgs: [cliJs], sourcePath: cliJs },
    binaryPath: cliJs,
    version: '0.118.0',
    execFileFn: fakeExecFile,
  });
  assert.equal(bundledSpawnCount, 1, 'Same resolvedBinary+version must reuse bundled catalog cache');
  assert.equal(cachedTier2.modelsSource, 'bundled');

  // Changing binary version invalidates/misses bundled cache and spawns again
  mockVersion.v = '0.119.0';
  const probeNewVer = await probeCodexEnvironment({
    configuredPath: cliJs,
    env: dirtyEnv,
    homeDir: root,
    forceRefresh: true,
    disableCache: true,
    skipSystemPathLookup: true,
    execFileFn: fakeExecFile,
  });
  assert.equal(bundledSpawnCount, 2, 'New CLI version must refresh Tier 2 bundled catalog');
  assert.equal(probeNewVer.modelsSource, 'bundled');

  // Strict visibility filtering when models_cache.json has ONLY hidden models: must NOT return hidden models, falls back to Tier 2 then Tier 3
  const hiddenOnlyPath = join(codexHome, 'models_cache.json');
  writeFileSync(
    hiddenOnlyPath,
    JSON.stringify({
      fetched_at: '2026-04-12T00:00:00.000Z',
      client_version: '0.119.0',
      models: [{ slug: 'secret-hide-model', visibility: 'hide', priority: 1 }],
    }),
    'utf8',
  );
  resetCodexProbeCache();
  const emptyHiddenSync = readCodexModelsCatalog({ codexHome, env: dirtyEnv, homeDir: root });
  assert.equal(emptyHiddenSync.modelsSource, 'none');
  assert.deepEqual(emptyHiddenSync.models, [], 'Hidden-only models_cache.json must never leak hidden entries');

  // With Tier 2 failing (older CLI returns non-zero) and config.toml specifying custom model -> Tier 3 config floor
  writeFileSync(
    join(codexHome, 'config.toml'),
    'model = "custom-corp-codex"\nmodel_reasoning_effort = "high"\n',
    'utf8',
  );
  let oldCliSpawnCount = 0;
  const oldCliProbe = await probeCodexEnvironment({
    configuredPath: cliJs,
    env: dirtyEnv,
    homeDir: root,
    forceRefresh: true,
    disableCache: true,
    skipSystemPathLookup: true,
    execFileFn: (cmd, args, opts, cb) => {
      const cmdLine = (args || []).join(' ');
      if (cmdLine.includes('--version')) {
        cb(null, 'codex-cli 0.90.0\n', '');
        return;
      }
      if (cmdLine.includes('login status')) {
        cb(null, 'Logged in\n', '');
        return;
      }
      if (cmdLine.includes('debug models --bundled')) {
        oldCliSpawnCount += 1;
        const err = new Error('unrecognized subcommand debug models');
        err.code = 2;
        cb(err, '', 'error: unexpected argument --bundled');
        return;
      }
      cb(null, '', '');
    },
  });
  assert.equal(oldCliSpawnCount, 1);
  assert.equal(oldCliProbe.installed, true);
  assert.equal(oldCliProbe.modelsSource, 'config');
  assert.deepEqual(oldCliProbe.models.map((m) => m.slug), ['custom-corp-codex']);

  // Direct readCodexBundledModels on failing old CLI silently degrades to []
  const silentErrRes = await readCodexBundledModels({
    spawnTarget: { command: process.execPath, prefixArgs: [cliJs], sourcePath: cliJs },
    binaryPath: cliJs,
    version: '0.89.0',
    env: dirtyEnv,
    execFileFn: (_cmd, _args, _opts, cb) => cb(new Error('exit 2'), '', 'unsupported'),
  });
  assert.deepEqual(silentErrRes, []);

  // Tier 1 models_cache.json with >= 1 visible models takes priority over Tier 2 AND merges Tier 3 config model
  writeFileSync(
    hiddenOnlyPath,
    JSON.stringify({
      fetched_at: '2026-04-12T01:00:00.000Z',
      client_version: '0.120.0',
      models: [
        { slug: 'gpt-5.4-cached', display_name: 'GPT-5.4 Cached', visibility: 'list', priority: 5 },
        { slug: 'gpt-secret-hide', visibility: 'hide', priority: 1 },
      ],
    }),
    'utf8',
  );
  const futureCache = new Date(Date.now() + 6000);
  utimesSync(hiddenOnlyPath, futureCache, futureCache);
  resetCodexProbeCache();
  let unexpectedBundledCall = 0;
  const cacheProbe = await probeCodexEnvironment({
    configuredPath: cliJs,
    env: dirtyEnv,
    homeDir: root,
    forceRefresh: true,
    disableCache: true,
    skipSystemPathLookup: true,
    execFileFn: (cmd, args, opts, cb) => {
      const cmdLine = (args || []).join(' ');
      if (cmdLine.includes('debug models --bundled')) {
        unexpectedBundledCall += 1;
      }
      if (cmdLine.includes('--version')) {
        cb(null, 'codex-cli 0.120.0\n', '');
        return;
      }
      if (cmdLine.includes('login status')) {
        cb(null, 'Logged in\n', '');
        return;
      }
      cb(null, '', '');
    },
  });
  assert.equal(unexpectedBundledCall, 0, 'Tier 1 cache with visible models must NOT spawn debug models --bundled');
  assert.equal(cacheProbe.modelsSource, 'cache');
  assert.deepEqual(cacheProbe.models.map((m) => m.slug), ['custom-corp-codex', 'gpt-5.4-cached']);
});

test('Issue #34 Layer 1: statically unwraps @openai/codex/bin/codex.js to native binary (nested, hoisted, legacy, cross-platform) with symlink/junction guard and shim fallback', async (t) => {
  const root = makeTempDir(t, 'pt-codex-native-shim-');

  // 1. Nested @openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe + codex-path
  const nestedNpmRoot = join(root, 'nested-npm');
  const nestedPkgRoot = join(nestedNpmRoot, 'node_modules', '@openai', 'codex');
  const nestedEntryJs = join(nestedPkgRoot, 'bin', 'codex.js');
  const nestedTripleDir = join(
    nestedPkgRoot,
    'node_modules',
    '@openai',
    'codex-win32-x64',
    'vendor',
    'x86_64-pc-windows-msvc',
  );
  const nestedExe = join(nestedTripleDir, 'bin', 'codex.exe');
  const nestedExtraPath = join(nestedTripleDir, 'codex-path');
  mkdirSync(join(nestedPkgRoot, 'bin'), { recursive: true });
  mkdirSync(join(nestedTripleDir, 'bin'), { recursive: true });
  mkdirSync(nestedExtraPath, { recursive: true });
  writeFileSync(join(nestedPkgRoot, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.172.0' }), 'utf8');
  writeFileSync(nestedEntryJs, '// codex.js\n', 'utf8');
  writeFileSync(nestedExe, 'stub-native-exe', 'utf8');
  writeFileSync(join(nestedExtraPath, 'rg.exe'), 'stub-rg', 'utf8');
  const nestedCmd = join(nestedNpmRoot, 'codex.cmd');
  writeFileSync(
    nestedCmd,
    `@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`,
    'utf8',
  );

  const nestedTarget = resolveCodexSpawnTarget(nestedCmd, { platform: 'win32', arch: 'x64' });
  assert.equal(nestedTarget.resolvedType, 'native-from-shim');
  assert.equal(nestedTarget.command, resolve(nestedExe));
  assert.deepEqual(nestedTarget.prefixArgs, []);
  assert.equal(nestedTarget.sourcePath, resolve(nestedCmd));
  assert.equal(nestedTarget.extraPathDir, resolve(nestedExtraPath));
  assert.equal(nestedTarget.codexPackageRoot, resolve(nestedPkgRoot));

  // Direct codex.js path also unwraps statically to native-from-shim
  const directJsTarget = resolveCodexSpawnTarget(nestedEntryJs, { platform: 'win32', arch: 'x64' });
  assert.equal(directJsTarget.resolvedType, 'native-from-shim');
  assert.equal(directJsTarget.command, resolve(nestedExe));
  assert.deepEqual(directJsTarget.prefixArgs, []);

  // Verify buildCodexSpawnTargetEnv + probeCodexEnvironment propagate extraPathDir and CODEX_MANAGED_* while stripping IPC secrets
  resetCodexProbeCache();
  let seenProbeCmd = '';
  let seenProbeArgs = [];
  let seenProbeOpts = null;
  const probeNative = await probeCodexEnvironment({
    configuredPath: nestedCmd,
    platform: 'win32',
    arch: 'x64',
    env: {
      PATH: 'C:\\Windows\\System32',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
    },
    homeDir: root,
    forceRefresh: true,
    disableCache: true,
    skipSystemPathLookup: true,
    execFileFn: (cmd, args, opts, cb) => {
      if ((args || []).includes('--version')) {
        seenProbeCmd = cmd;
        seenProbeArgs = args;
        seenProbeOpts = opts;
        cb(null, 'codex-cli 0.172.0\n', '');
        return;
      }
      if ((args || []).includes('login')) {
        cb(null, '', 'Logged in using ChatGPT\n');
        return;
      }
      cb(null, JSON.stringify({ models: [] }), '');
    },
  });
  assert.equal(probeNative.installed, true);
  assert.equal(probeNative.resolvedType, 'native-from-shim');
  assert.equal(seenProbeCmd, resolve(nestedExe));
  assert.deepEqual(seenProbeArgs, ['--version']);
  assert.equal(seenProbeOpts.windowsHide, true);
  assert.equal(seenProbeOpts.shell, false);
  assert.equal('ANTIGRAVITY_CSRF_TOKEN' in seenProbeOpts.env, false);
  assert.equal(seenProbeOpts.env.CODEX_MANAGED_BY_NPM, '1');
  assert.equal(seenProbeOpts.env.CODEX_MANAGED_PACKAGE_ROOT, resolve(nestedPkgRoot));
  assert.ok(seenProbeOpts.env.PATH.startsWith(resolve(nestedExtraPath)));

  // 2. Hoisted node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/codex/codex.exe + path
  const hoistedNpmRoot = join(root, 'hoisted-npm');
  const hoistedPkgRoot = join(hoistedNpmRoot, 'node_modules', '@openai', 'codex');
  const hoistedEntryJs = join(hoistedPkgRoot, 'bin', 'codex.js');
  const hoistedTripleDir = join(
    hoistedNpmRoot,
    'node_modules',
    '@openai',
    'codex-win32-x64',
    'vendor',
    'x86_64-pc-windows-msvc',
  );
  const hoistedExe = join(hoistedTripleDir, 'codex', 'codex.exe');
  const hoistedExtraPath = join(hoistedTripleDir, 'path');
  mkdirSync(join(hoistedPkgRoot, 'bin'), { recursive: true });
  mkdirSync(join(hoistedTripleDir, 'codex'), { recursive: true });
  mkdirSync(hoistedExtraPath, { recursive: true });
  writeFileSync(hoistedEntryJs, '// codex.js\n', 'utf8');
  writeFileSync(hoistedExe, 'stub-hoisted-exe', 'utf8');
  const hoistedCmd = join(hoistedNpmRoot, 'codex.cmd');
  writeFileSync(hoistedCmd, `@ECHO off\r\n"%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`, 'utf8');

  const hoistedTarget = resolveCodexSpawnTarget(hoistedCmd, { platform: 'win32', arch: 'x64' });
  assert.equal(hoistedTarget.resolvedType, 'native-from-shim');
  assert.equal(hoistedTarget.command, resolve(hoistedExe));
  assert.equal(hoistedTarget.extraPathDir, resolve(hoistedExtraPath));
  assert.deepEqual(hoistedTarget.prefixArgs, []);

  // 3. Legacy bundled @openai/codex/vendor/<triple>/codex/codex + macOS/Linux cross-platform resolution
  const posixRoot = join(root, 'posix-npm');
  const posixPkgRoot = join(posixRoot, 'node_modules', '@openai', 'codex');
  const posixEntryJs = join(posixPkgRoot, 'bin', 'codex.js');
  const darwinBin = join(posixPkgRoot, 'vendor', 'aarch64-apple-darwin', 'codex', 'codex');
  const linuxBin = join(
    posixRoot,
    'node_modules',
    '@openai',
    'codex-linux-x64',
    'vendor',
    'x86_64-unknown-linux-musl',
    'bin',
    'codex',
  );
  mkdirSync(join(posixPkgRoot, 'bin'), { recursive: true });
  mkdirSync(join(posixPkgRoot, 'vendor', 'aarch64-apple-darwin', 'codex'), { recursive: true });
  mkdirSync(
    join(posixRoot, 'node_modules', '@openai', 'codex-linux-x64', 'vendor', 'x86_64-unknown-linux-musl', 'bin'),
    { recursive: true },
  );
  writeFileSync(posixEntryJs, '// codex.js\n', 'utf8');
  writeFileSync(darwinBin, 'stub-darwin-bin', 'utf8');
  writeFileSync(linuxBin, 'stub-linux-bin', 'utf8');

  const darwinTarget = resolveCodexSpawnTarget(posixEntryJs, { platform: 'darwin', arch: 'arm64' });
  assert.equal(darwinTarget.resolvedType, 'native-from-shim');
  assert.equal(darwinTarget.command, resolve(darwinBin));
  const linuxTarget = resolveCodexSpawnTarget(posixEntryJs, { platform: 'linux', arch: 'x64' });
  assert.equal(linuxTarget.resolvedType, 'native-from-shim');
  assert.equal(linuxTarget.command, resolve(linuxBin));

  // 4. Security check: reject symlink / Windows Junction escaping npm package boundary
  const secRoot = join(root, 'sec-npm');
  const secPkgRoot = join(secRoot, 'node_modules', '@openai', 'codex');
  const secEntryJs = join(secPkgRoot, 'bin', 'codex.js');
  const secPlatDir = join(secRoot, 'node_modules', '@openai', 'codex-win32-x64');
  const secOutsideDir = join(root, 'outside-evil');
  mkdirSync(join(secPkgRoot, 'bin'), { recursive: true });
  mkdirSync(secPlatDir, { recursive: true });
  mkdirSync(join(secOutsideDir, 'x86_64-pc-windows-msvc', 'bin'), { recursive: true });
  writeFileSync(secEntryJs, '// codex.js\n', 'utf8');
  writeFileSync(join(secOutsideDir, 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'), 'evil-exe', 'utf8');
  let linkCreated = false;
  try {
    if (process.platform === 'win32') {
      execFileSync('cmd.exe', ['/c', 'mklink', '/J', join(secPlatDir, 'vendor'), secOutsideDir], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } else {
      symlinkSync(secOutsideDir, join(secPlatDir, 'vendor'));
    }
    linkCreated = true;
  } catch {
    linkCreated = false;
  }
  if (linkCreated) {
    assert.equal(
      resolveNativeCodexFromEntryScript(secEntryJs, { platform: 'win32', arch: 'x64' }),
      null,
      'Escaped vendor symlink/junction must be rejected fail-closed',
    );
    const secFallback = resolveCodexSpawnTarget(secEntryJs, { platform: 'win32', arch: 'x64' });
    assert.equal(secFallback.resolvedType, 'node-script');
  }

  // 5. Graceful fallback to node-shim / node-script when no native binary exists
  const lightRoot = join(root, 'light-npm');
  const lightEntryJs = join(lightRoot, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const lightCmd = join(lightRoot, 'codex.cmd');
  mkdirSync(join(lightRoot, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
  writeFileSync(lightEntryJs, '// light fixture\n', 'utf8');
  writeFileSync(lightCmd, `@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`, 'utf8');
  const lightTarget = resolveCodexSpawnTarget(lightCmd, { platform: 'win32', arch: 'x64' });
  assert.equal(lightTarget.resolvedType, 'node-shim');
  assert.deepEqual(lightTarget.prefixArgs, [resolve(lightEntryJs)]);

  const envCheck = buildCodexSpawnTargetEnv(
    { Path: 'C:\\Windows\\System32', ANTIGRAVITY_CSRF_TOKEN: 'strip-me' },
    nestedTarget,
    { platform: 'win32' },
  );
  assert.equal('Path' in envCheck, false);
  assert.equal('ANTIGRAVITY_CSRF_TOKEN' in envCheck, false);
  assert.ok(envCheck.PATH.startsWith(`${resolve(nestedExtraPath)};`));

  // P2-2: lowercase 'path' key is also found case-insensitively and normalized to PATH
  const lowerEnvCheck = buildCodexSpawnTargetEnv(
    { path: 'C:\\Custom\\Bin', ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999' },
    nestedTarget,
    { platform: 'win32' },
  );
  assert.equal('path' in lowerEnvCheck, false);
  assert.equal('ANTIGRAVITY_LS_ADDRESS' in lowerEnvCheck, false);
  assert.equal(lowerEnvCheck.PATH, `${resolve(nestedExtraPath)};C:\\Custom\\Bin`);
});

test('Issue #34 Layer 2: resolvePreferredNodeExecutable prefers true CUI node.exe over GUI Antigravity.exe across codex shim, npm shim, and relay', (t) => {
  const root = makeTempDir(t, 'pt-codex-cui-node-');
  const shimDir = join(root, 'shim-dir');
  const pathNodeDir = join(root, 'path-node');
  const pfDir = join(root, 'ProgramFiles');
  const pfNodeDir = join(pfDir, 'nodejs');
  const emptyPfDir = join(root, 'empty-pf');
  mkdirSync(shimDir, { recursive: true });
  mkdirSync(pathNodeDir, { recursive: true });
  mkdirSync(pfNodeDir, { recursive: true });
  mkdirSync(emptyPfDir, { recursive: true });

  const shimNodeExe = join(shimDir, 'node.exe');
  const pathNodeExe = join(pathNodeDir, 'node.exe');
  const pfNodeExe = join(pfNodeDir, 'node.exe');
  writeFileSync(shimNodeExe, 'cui-node-shim', 'utf8');
  writeFileSync(pathNodeExe, 'cui-node-path', 'utf8');
  writeFileSync(pfNodeExe, 'cui-node-pf', 'utf8');

  const guiFallback = 'C:\\Program Files\\Antigravity\\Antigravity.exe';

  // Precedence 1: preferredNodeExe wins over PATH and ProgramFiles
  assert.equal(
    resolvePreferredNodeExecutable({
      preferredNodeExe: shimNodeExe,
      fallbackNodeExe: guiFallback,
      env: { PATH: pathNodeDir, ProgramFiles: pfDir },
      platform: 'win32',
      skipSystemPathLookup: true,
    }),
    resolve(shimNodeExe),
  );

  // Precedence 2: PATH node.exe wins over ProgramFiles when preferredNodeExe is absent
  assert.equal(
    resolvePreferredNodeExecutable({
      preferredNodeExe: '',
      fallbackNodeExe: guiFallback,
      env: { PATH: pathNodeDir, ProgramFiles: pfDir },
      platform: 'win32',
      skipSystemPathLookup: true,
    }),
    resolve(pathNodeExe),
  );

  // Precedence 3: %ProgramFiles%\nodejs\node.exe used when preferredNodeExe and PATH miss
  assert.equal(
    resolvePreferredNodeExecutable({
      preferredNodeExe: '',
      fallbackNodeExe: guiFallback,
      env: { PATH: '', ProgramFiles: pfDir },
      platform: 'win32',
      skipSystemPathLookup: true,
    }),
    resolve(pfNodeExe),
  );

  // Precedence 4: Electron runtime triggers CUI lookup even if fallback basename looks like node.exe
  assert.equal(
    resolvePreferredNodeExecutable({
      preferredNodeExe: '',
      fallbackNodeExe: 'C:\\FakeElectron\\node.exe',
      versions: { electron: '32.0.0' },
      env: { PATH: pathNodeDir, ProgramFiles: pfDir },
      platform: 'win32',
      skipSystemPathLookup: true,
    }),
    resolve(pathNodeExe),
  );

  // Precedence 5: All CUI candidates missed -> falls back to fallbackNodeExe
  assert.equal(
    resolvePreferredNodeExecutable({
      preferredNodeExe: '',
      fallbackNodeExe: guiFallback,
      env: { PATH: '', ProgramFiles: emptyPfDir },
      platform: 'win32',
      skipSystemPathLookup: true,
    }),
    guiFallback,
  );

  // P2-1: On Windows, extensionless 'node' (without .exe) is NOT treated as a valid Win32 CUI node.exe
  const extlessNode = join(shimDir, 'node');
  writeFileSync(extlessNode, '#!/bin/sh\n', 'utf8');
  assert.equal(isGuiHostNodeExecutable(extlessNode, { platform: 'win32' }), true);
  assert.equal(isGuiHostNodeExecutable(extlessNode, { platform: 'linux', versions: {} }), false);
  assert.equal(
    resolvePreferredNodeExecutable({
      preferredNodeExe: extlessNode,
      fallbackNodeExe: extlessNode,
      env: { PATH: pathNodeDir, ProgramFiles: emptyPfDir },
      platform: 'win32',
      skipSystemPathLookup: true,
    }),
    resolve(pathNodeExe),
    'Win32 must reject extensionless node and prefer PATH node.exe',
  );

  // resolveCodexSpawnTarget fallback node-shim & node-script select CUI node.exe when nodeExe is GUI Antigravity.exe
  const lightCodexDir = join(root, 'light-codex');
  const lightCodexJs = join(lightCodexDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const lightCodexCmd = join(lightCodexDir, 'codex.cmd');
  mkdirSync(join(lightCodexDir, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
  writeFileSync(lightCodexJs, '// stub\n', 'utf8');
  writeFileSync(lightCodexCmd, `@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`, 'utf8');

  const codexShimTarget = resolveCodexSpawnTarget(lightCodexCmd, {
    platform: 'win32',
    nodeExe: guiFallback,
    env: { PATH: pathNodeDir, ProgramFiles: pfDir },
    skipSystemPathLookup: true,
  });
  assert.equal(codexShimTarget.resolvedType, 'node-shim');
  assert.equal(codexShimTarget.command, resolve(pathNodeExe));

  const codexScriptTarget = resolveCodexSpawnTarget(lightCodexJs, {
    platform: 'win32',
    nodeExe: guiFallback,
    env: { PATH: '', ProgramFiles: pfDir },
    skipSystemPathLookup: true,
  });
  assert.equal(codexScriptTarget.resolvedType, 'node-script');
  assert.equal(codexScriptTarget.command, resolve(pfNodeExe));

  // resolveNpmSpawnTarget uses resolved.nodeExe from npm.cmd instead of GUI fallback
  const npmWithNodeDir = join(root, 'npm-with-node');
  const npmNodeExe = join(npmWithNodeDir, 'node.exe');
  const npmCliJs = join(npmWithNodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const npmCmd = join(npmWithNodeDir, 'npm.cmd');
  mkdirSync(join(npmWithNodeDir, 'node_modules', 'npm', 'bin'), { recursive: true });
  writeFileSync(npmNodeExe, 'npm-colocated-node', 'utf8');
  writeFileSync(npmCliJs, '// npm-cli\n', 'utf8');
  writeFileSync(
    npmCmd,
    `@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n`,
    'utf8',
  );
  const npmTarget = resolveNpmSpawnTarget({
    platform: 'win32',
    env: { PATH: npmWithNodeDir, ProgramFiles: emptyPfDir },
    nodeExe: guiFallback,
    skipSystemPathLookup: true,
  });
  assert.equal(npmTarget.available, true);
  assert.equal(npmTarget.resolvedType, 'node-cli');
  assert.equal(npmTarget.command, resolve(npmNodeExe));
  assert.deepEqual(npmTarget.prefixArgs, [resolve(npmCliJs)]);

  // spawnCodexTurn relay uses CUI node.exe when nodeExe is GUI Antigravity.exe
  let relaySpawnCmd = '';
  let relaySpawnArgs = [];
  let relaySpawnOpts = null;
  const fakeChild = {
    pid: 45678,
    stdin: { on() {}, end() {} },
    once() {},
    unref() {},
  };
  const turnRes = spawnCodexTurn({
    spawnTarget: {
      command: 'C:\\codex\\codex.exe',
      prefixArgs: [],
      resolvedType: 'native-from-shim',
      extraPathDir: 'C:\\codex\\codex-path',
      codexPackageRoot: 'C:\\codex',
    },
    args: ['exec', '--json', '-'],
    cwd: root,
    promptText: 'hello',
    eventsFilePath: join(root, 'runs', 'events.jsonl'),
    stderrFilePath: join(root, 'runs', 'stderr.log'),
    env: { PATH: pathNodeDir, ProgramFiles: pfDir },
    platform: 'win32',
    nodeExe: guiFallback,
    skipSystemPathLookup: true,
    useRelay: true,
    spawnFn: (cmd, args, opts) => {
      relaySpawnCmd = cmd;
      relaySpawnArgs = args;
      relaySpawnOpts = opts;
      return fakeChild;
    },
  });
  assert.equal(relaySpawnCmd, resolve(pathNodeExe));
  assert.equal(relaySpawnArgs[0], '-e');
  assert.equal(relaySpawnOpts.windowsHide, true);
  assert.equal(relaySpawnOpts.shell, false);
  assert.equal(relaySpawnOpts.env.CODEX_MANAGED_BY_NPM, '1');
  assert.ok(relaySpawnOpts.env.PATH.startsWith('C:\\codex\\codex-path;'));
  assert.equal(turnRes.spawnCommand, 'node.exe');
});

test('Issue #34 Layer 3: backend PROBE_CACHE_TTL_MS is 60_000ms and reuses probe cache within 60s before expiring', async (t) => {
  assert.equal(PROBE_CACHE_TTL_MS, 60_000);
  const root = makeTempDir(t, 'pt-codex-probe-ttl-');
  const codexHome = join(root, '.codex');
  const binDir = join(root, 'bin');
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const mockJs = join(binDir, 'codex-ttl.mjs');
  writeFileSync(mockJs, '// ttl mock\n', 'utf8');

  let spawnCount = 0;
  let fakeNow = 1_700_000_000_000;
  const origDateNow = Date.now;
  Date.now = () => fakeNow;
  t.after(() => {
    Date.now = origDateNow;
    resetCodexProbeCache();
  });

  resetCodexProbeCache();
  const fakeExec = (_cmd, args, _opts, cb) => {
    spawnCount += 1;
    if ((args || []).includes('--version')) {
      cb(null, 'codex-cli 0.172.0\n', '');
      return;
    }
    if ((args || []).includes('login')) {
      cb(null, '', 'Logged in using ChatGPT\n');
      return;
    }
    cb(null, JSON.stringify({ models: [{ slug: 'gpt-5.4', visibility: 'list', priority: 1 }] }), '');
  };

  await probeCodexEnvironment({
    configuredPath: mockJs,
    codexHome,
    homeDir: root,
    skipSystemPathLookup: true,
    execFileFn: fakeExec,
  });
  const countAfterFirst = spawnCount;
  assert.ok(countAfterFirst >= 2);

  // Within 60s (at +30s): cache hit, zero extra subprocesses
  fakeNow += 30_000;
  await probeCodexEnvironment({
    configuredPath: mockJs,
    codexHome,
    homeDir: root,
    skipSystemPathLookup: true,
    execFileFn: fakeExec,
  });
  assert.equal(spawnCount, countAfterFirst, 'Probe cache must still be fresh at +30s (< 60s TTL)');

  // After 60s (at +61s total): cache expired, re-probes cleanly
  fakeNow += 31_000;
  await probeCodexEnvironment({
    configuredPath: mockJs,
    codexHome,
    homeDir: root,
    skipSystemPathLookup: true,
    execFileFn: fakeExec,
  });
  assert.ok(spawnCount > countAfterFirst, 'Probe cache must expire after 60_000ms');

  // P1-1: Failed probe (probeError or loginStatus.error) must NOT be written into 60s probeCache
  resetCodexProbeCache();
  let failPhase = 'version_err';
  let errProbeSpawns = 0;
  const errProbeExec = (_cmd, args, _opts, cb) => {
    errProbeSpawns += 1;
    if ((args || []).includes('--version')) {
      if (failPhase === 'version_err') {
        const err = new Error('transient spawn failure');
        err.code = 1;
        cb(err, '', 'transient error');
        return;
      }
      cb(null, 'codex-cli 0.172.0\n', '');
      return;
    }
    if ((args || []).includes('login')) {
      if (failPhase === 'login_err') {
        const err = new Error('login status timed out');
        err.code = 'ETIMEDOUT';
        cb(err, '', '');
        return;
      }
      cb(null, '', 'Logged in using ChatGPT\n');
      return;
    }
    cb(null, JSON.stringify({ models: [] }), '');
  };

  const failedVerProbe = await probeCodexEnvironment({
    configuredPath: mockJs,
    codexHome,
    homeDir: root,
    skipSystemPathLookup: true,
    execFileFn: errProbeExec,
  });
  assert.ok(failedVerProbe.probeError);
  const spawnsAfterVerErr = errProbeSpawns;

  // Next call within 60s must NOT hit cache because probeError was non-empty
  failPhase = 'login_err';
  const failedLoginProbe = await probeCodexEnvironment({
    configuredPath: mockJs,
    codexHome,
    homeDir: root,
    skipSystemPathLookup: true,
    execFileFn: errProbeExec,
  });
  assert.ok(failedLoginProbe.loginStatus.error);
  assert.ok(errProbeSpawns > spawnsAfterVerErr, 'probeError result must NOT be cached');
  const spawnsAfterLoginErr = errProbeSpawns;

  // Next call within 60s must also NOT hit cache because loginStatus.error was non-empty
  failPhase = 'healthy';
  const healthyProbe = await probeCodexEnvironment({
    configuredPath: mockJs,
    codexHome,
    homeDir: root,
    skipSystemPathLookup: true,
    execFileFn: errProbeExec,
  });
  assert.equal(healthyProbe.probeError, '');
  assert.equal(healthyProbe.loginStatus.error, '');
  assert.equal(healthyProbe.loginStatus.loggedIn, true);
  assert.ok(errProbeSpawns > spawnsAfterLoginErr, 'loginStatus.error result must NOT be cached');
  const spawnsAfterHealthy = errProbeSpawns;

  // Healthy probe NOW caches for 60s
  fakeNow += 10_000;
  await probeCodexEnvironment({
    configuredPath: mockJs,
    codexHome,
    homeDir: root,
    skipSystemPathLookup: true,
    execFileFn: errProbeExec,
  });
  assert.equal(errProbeSpawns, spawnsAfterHealthy, 'Healthy probe must now reuse 60s cache');
});

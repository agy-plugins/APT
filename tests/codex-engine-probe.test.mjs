import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  buildCodexExecArgs,
  buildCodexResumeArgs,
  discoverCodexCandidates,
  parseCodexLoginOutput,
  probeCodexEnvironment,
  readCodexConfigSummary,
  readCodexModelsCatalog,
  resetCodexProbeCache,
  resolveCodexExecutable,
  resolveCodexSpawnTarget,
  resolveNpmCmdShimTarget,
  resolveNpmSpawnTarget,
} from '../lib/engines/codex-client.mjs';

function makeTempDir(t, prefix = 'pt-codex-probe-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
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

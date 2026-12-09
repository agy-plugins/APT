import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  buildClaudeExecArgs,
  buildClaudeResumeArgs,
  buildClaudeSpawnTargetEnv,
  buildClaudeStreamJsonUserMessage,
  CLAUDE_BUILTIN_MODELS,
  CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE,
  CLAUDE_DOCS_URL,
  CLAUDE_EFFORT_SET,
  CLAUDE_INSTALL_COMMANDS,
  CLAUDE_LOGIN_COMMAND,
  CLAUDE_PERMISSION_MODE_SET,
  CLAUDE_READONLY_TOOLS,
  CLAUDE_WORKTREE_PERMISSION_MODES,
  discoverClaudeCandidates,
  formatClaudeModelDisplay,
  isNative1MClaudeModelSlug,
  killClaudeProcessTree,
  parseClaudeAuthStatusOutput,
  parseClaudeModelAndEffort,
  probeClaudeEnvironment,
  readClaudeSettingsSummary,
  resetClaudeProbeCache,
  resolveClaudeCompactLimit,
  resolveClaudeExecutable,
  resolveClaudeModelsCatalog,
  resolveClaudeSpawnTarget,
  spawnClaudeTurn,
  validateClaudeEffort,
  validateClaudeModelSlug,
  validateClaudePermissionMode,
  validateClaudeSessionId,
} from '../lib/engines/claude-client.mjs';
import {
  getEngineCapabilities,
  getThreadEngineType,
  normalizeEngineType,
  VALID_ENGINE_TYPES,
} from '../lib/engines/index.mjs';

function makeTempDir(t, prefix = 'pt-claude-client-') {
  const dir = makeTestTempDir(prefix);
  t.after(() => {
    resetClaudeProbeCache();
    removeTestTempDir(dir);
  });
  return dir;
}

test('engines/index exposes claude engine aliases, capabilities, and claude-client constants/validators', () => {
  assert.deepEqual(VALID_ENGINE_TYPES, ['antigravity', 'codex', 'claude']);
  assert.equal(normalizeEngineType('claude'), 'claude');
  assert.equal(normalizeEngineType('CLAUDE-CODE'), 'claude');
  assert.equal(normalizeEngineType('claude_code'), 'claude');
  assert.equal(normalizeEngineType('claude-cli'), 'claude');
  assert.throws(() => normalizeEngineType('unknown-engine'), /antigravity.*codex.*claude/i);

  assert.equal(getThreadEngineType('claude-code'), 'claude');
  assert.equal(getThreadEngineType({ conversationId: 'claude:thr-123' }), 'claude');
  assert.deepEqual(getEngineCapabilities({ engine: 'claude', conversationId: 'claude:thr-123' }), {
    openInMain: false,
    inlinePreview: true,
    followUp: true,
    cancel: true,
  });

  assert.equal(CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE, 'bypassPermissions');
  assert.equal(CLAUDE_READONLY_TOOLS, 'Read,Grep,Glob');
  assert.equal(CLAUDE_LOGIN_COMMAND, 'claude auth login');
  assert.match(CLAUDE_DOCS_URL, /^https:\/\/docs\.anthropic\.com\//);
  assert.ok(CLAUDE_INSTALL_COMMANDS.win32.includes('claude.ai/install.ps1'));
  assert.ok(CLAUDE_INSTALL_COMMANDS.win32Winget.includes('Anthropic.ClaudeCode'));
  assert.ok(CLAUDE_INSTALL_COMMANDS.posix.includes('claude.ai/install.sh'));
  assert.ok(CLAUDE_INSTALL_COMMANDS.npm.includes('@anthropic-ai/claude-code'));
  assert.ok(CLAUDE_BUILTIN_MODELS.length >= 3);
  assert.deepEqual([...CLAUDE_EFFORT_SET], ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(
    [...CLAUDE_WORKTREE_PERMISSION_MODES],
    ['bypassPermissions', 'acceptEdits', 'auto'],
  );
  assert.equal(CLAUDE_PERMISSION_MODE_SET.has('dontAsk'), true);

  assert.equal(validateClaudeModelSlug('claude-sonnet-4-6[1m]'), 'claude-sonnet-4-6[1m]');
  assert.throws(() => validateClaudeModelSlug('bad model!'), /Invalid Claude model slug/);
  assert.equal(validateClaudeEffort('HIGH'), 'high');
  assert.equal(validateClaudeEffort(''), '');
  assert.throws(() => validateClaudeEffort('turbo'), /Invalid Claude reasoning effort/);
  assert.equal(validateClaudePermissionMode(''), 'bypassPermissions');
  assert.equal(validateClaudePermissionMode('acceptEdits'), 'acceptEdits');
  assert.throws(() => validateClaudePermissionMode('rootAccess'), /Invalid Claude permission mode/);
  assert.equal(validateClaudeSessionId('sess-abcd-123456'), 'sess-abcd-123456');
  assert.throws(() => validateClaudeSessionId('bad/id'), /Invalid Claude session ID/);

  assert.deepEqual(parseClaudeModelAndEffort('claude-opus-4-6@max'), {
    model: 'claude-opus-4-6',
    effort: 'max',
  });
  assert.equal(resolveClaudeCompactLimit('sonnet[1m]'), 1_000_000);
  assert.equal(resolveClaudeCompactLimit('claude-sonnet-4-6'), 200_000);
  assert.match(formatClaudeModelDisplay('claude-sonnet-4-6', 'high'), /Claude Sonnet 4\.6 \(High\)/);
});

test('buildClaudeExecArgs and buildClaudeResumeArgs strictly lock dontAsk + Read,Grep,Glob + isolated settings/MCP in readonly/review modes', () => {
  for (const spec of [
    { threadType: 'readonly', createWorktree: false, permissionMode: 'bypassPermissions' },
    { threadType: 'review', createWorktree: false, permissionMode: 'auto' },
    { threadType: 'worktree', createWorktree: false, isWorktree: false, permissionMode: 'bypassPermissions' },
    { threadType: 'worktree', createWorktree: true, isWorktree: false, permissionMode: 'bypassPermissions' },
  ]) {
    const execArgs = buildClaudeExecArgs({
      ...spec,
      model: 'sonnet',
      effort: 'high',
      ephemeral: true,
    });
    assert.deepEqual(execArgs.slice(0, 4), ['-p', '--output-format', 'stream-json', '--verbose']);
    const pmIdx = execArgs.indexOf('--permission-mode');
    assert.equal(execArgs[pmIdx + 1], 'dontAsk', 'Read-only/review MUST lock dontAsk');
    const toolsIdx = execArgs.indexOf('--tools');
    assert.equal(execArgs[toolsIdx + 1], 'Read,Grep,Glob');
    const ssIdx = execArgs.indexOf('--setting-sources');
    assert.notEqual(ssIdx, -1, 'Read-only/review MUST pass --setting-sources');
    assert.equal(execArgs[ssIdx + 1], 'user');
    assert.ok(execArgs.includes('--strict-mcp-config'), 'Read-only/review MUST pass --strict-mcp-config');
    assert.equal(execArgs.includes('--mcp-config'), false, 'Read-only/review MUST NOT pass --mcp-config');
    const disIdx = execArgs.indexOf('--disallowedTools');
    assert.notEqual(disIdx, -1, 'Read-only/review MUST pass --disallowedTools');
    assert.equal(execArgs[disIdx + 1], 'mcp__*');
    assert.ok(execArgs.includes('--no-session-persistence'));

    const resumeArgs = buildClaudeResumeArgs({
      sessionId: 'sess-readonly-001',
      ...spec,
      model: 'opus',
      effort: 'max',
      hasImageAttachments: true,
    });
    assert.ok(resumeArgs.includes('--input-format'));
    assert.equal(resumeArgs[resumeArgs.indexOf('--input-format') + 1], 'stream-json');
    assert.equal(resumeArgs[resumeArgs.indexOf('--resume') + 1], 'sess-readonly-001');
    assert.equal(resumeArgs[resumeArgs.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.equal(resumeArgs[resumeArgs.indexOf('--tools') + 1], 'Read,Grep,Glob');
    assert.equal(resumeArgs[resumeArgs.indexOf('--setting-sources') + 1], 'user');
    assert.ok(resumeArgs.includes('--strict-mcp-config'));
    assert.equal(resumeArgs.includes('--mcp-config'), false);
    assert.equal(resumeArgs[resumeArgs.indexOf('--disallowedTools') + 1], 'mcp__*');
  }

  // Omitting isWorktree MUST fail closed to read-only dontAsk even when threadType='worktree' & createWorktree=true
  const omittedWorktreeArgs = buildClaudeExecArgs({
    threadType: 'worktree',
    createWorktree: true,
    model: 'claude-sonnet-4-6',
    permissionMode: 'bypassPermissions',
  });
  assert.equal(omittedWorktreeArgs[omittedWorktreeArgs.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(omittedWorktreeArgs[omittedWorktreeArgs.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(omittedWorktreeArgs.includes('--strict-mcp-config'), true);

  const wtDefaultArgs = buildClaudeExecArgs({
    threadType: 'worktree',
    createWorktree: true,
    isWorktree: true,
    model: 'claude-sonnet-4-6',
  });
  assert.equal(wtDefaultArgs[wtDefaultArgs.indexOf('--permission-mode') + 1], 'bypassPermissions');
  assert.equal(wtDefaultArgs.includes('--tools'), false);
  assert.equal(wtDefaultArgs.includes('--setting-sources'), false);
  assert.equal(wtDefaultArgs.includes('--strict-mcp-config'), false);
  assert.equal(wtDefaultArgs.includes('--disallowedTools'), false);
  assert.equal(wtDefaultArgs.includes('--effort'), false);
  assert.equal(wtDefaultArgs.includes('--no-session-persistence'), false);

  const wtAutoArgs = buildClaudeExecArgs({
    threadType: 'worktree',
    createWorktree: true,
    isWorktree: true,
    permissionMode: 'auto',
  });
  assert.equal(wtAutoArgs[wtAutoArgs.indexOf('--permission-mode') + 1], 'auto');
  assert.throws(
    () =>
      buildClaudeExecArgs({
        threadType: 'worktree',
        createWorktree: true,
        isWorktree: true,
        permissionMode: 'dontAsk',
      }),
    /Invalid Claude worktree permission mode/,
  );

  const streamLine = buildClaudeStreamJsonUserMessage({
    text: 'Check this screenshot',
    images: [{ mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' }],
  });
  assert.equal(streamLine.endsWith('\n'), true);
  const parsedLine = JSON.parse(streamLine);
  assert.equal(parsedLine.type, 'user');
  assert.equal(parsedLine.message.content[0].type, 'image');
  assert.equal(parsedLine.message.content[0].source.media_type, 'image/png');
  assert.equal(parsedLine.message.content[1].type, 'text');
  assert.equal(parsedLine.message.content[1].text, 'Check this screenshot');
});

test('buildClaudeSpawnTargetEnv strips CLAUDECODE* and Antigravity IPC secrets while preserving API/Cloud/Proxy vars', () => {
  const cleaned = buildClaudeSpawnTargetEnv(
    {
      PATH: '/usr/bin',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:12345',
      ANTIGRAVITY_AGENTAPI_EXE: 'C:\\bin\\agentapi.exe',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_CHILD_SESSION: 'parent-sess',
      ANTHROPIC_API_KEY: 'sk-ant-test',
      ANTHROPIC_BASE_URL: 'https://proxy.example.com',
      CLAUDE_CONFIG_DIR: '/custom/.claude',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '0',
      CLAUDE_CODE_USE_FOUNDRY: '0',
      CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost',
    },
    null,
    { platform: 'win32' },
  );

  assert.equal('ANTIGRAVITY_CSRF_TOKEN' in cleaned, false);
  assert.equal('ANTIGRAVITY_LS_ADDRESS' in cleaned, false);
  assert.equal('ANTIGRAVITY_AGENTAPI_EXE' in cleaned, false);
  assert.equal('CLAUDECODE' in cleaned, false);
  assert.equal('CLAUDE_CODE_ENTRYPOINT' in cleaned, false);
  assert.equal('CLAUDE_CODE_CHILD_SESSION' in cleaned, false);

  assert.equal(cleaned.ANTHROPIC_API_KEY, 'sk-ant-test');
  assert.equal(cleaned.ANTHROPIC_BASE_URL, 'https://proxy.example.com');
  assert.equal(cleaned.CLAUDE_CONFIG_DIR, '/custom/.claude');
  assert.equal(cleaned.CLAUDE_CODE_USE_BEDROCK, '1');
  assert.equal(cleaned.CLAUDE_CODE_GIT_BASH_PATH, 'C:\\Git\\bin\\bash.exe');
  assert.equal(cleaned.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(cleaned.NO_PROXY, 'localhost');
});

test('resolveClaudeSpawnTarget & discoverClaudeCandidates unwrap .cmd npm shims safely and reject .ps1/.sh fail-closed', (t) => {
  const root = makeTempDir(t, 'pt-claude-shim-');
  const npmDir = join(root, 'npm-bin');
  const pkgBinDir = join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code');
  mkdirSync(pkgBinDir, { recursive: true });
  const cliJs = join(pkgBinDir, 'cli.js');
  writeFileSync(cliJs, '#!/usr/bin/env node\nconsole.log("claude 2.1.0");\n', 'utf8');

  const cmdShim = join(npmDir, 'claude.cmd');
  writeFileSync(
    cmdShim,
    '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n',
    'utf8',
  );
  const ps1Shim = join(npmDir, 'claude.ps1');
  writeFileSync(ps1Shim, 'Write-Host "nope"\n', 'utf8');
  const shShim = join(npmDir, 'claude.sh');
  writeFileSync(shShim, '#!/bin/sh\necho nope\n', 'utf8');
  const isolatedBrokenDir = join(root, 'isolated-broken');
  mkdirSync(isolatedBrokenDir, { recursive: true });
  const brokenCmd = join(isolatedBrokenDir, 'broken.cmd');
  writeFileSync(brokenCmd, '@ECHO off\r\necho dynamic %PATH%\r\n', 'utf8');

  assert.equal(resolveClaudeSpawnTarget(ps1Shim, { platform: 'win32' }), null);
  assert.equal(resolveClaudeSpawnTarget(shShim, { platform: 'win32' }), null);
  assert.equal(resolveClaudeSpawnTarget(brokenCmd, { platform: 'win32' }), null);

  const resolvedWin = resolveClaudeSpawnTarget(cmdShim, {
    platform: 'win32',
    skipSystemPathLookup: true,
    nodeExe: process.execPath,
  });
  assert.ok(resolvedWin);
  assert.equal(resolvedWin.resolvedType, 'node-shim');
  assert.equal(resolvedWin.scriptPath.toLowerCase(), cliJs.toLowerCase());

  // Rejection of ps1 configuredPath + preference of valid .cmd on PATH
  const ps1Result = resolveClaudeExecutable({
    configuredPath: ps1Shim,
    platform: 'win32',
    env: { PATH: '' },
    homeDir: join(root, 'empty-home'),
    skipSystemPathLookup: true,
  });
  assert.equal(ps1Result.found, false);
  assert.ok(ps1Result.unresolvableShims.includes(ps1Shim));

  const pathDisc = discoverClaudeCandidates({
    platform: 'win32',
    env: { PATH: npmDir, APPDATA: '', LOCALAPPDATA: '', USERPROFILE: join(root, 'empty-home') },
    homeDir: join(root, 'empty-home'),
    skipSystemPathLookup: true,
  });
  assert.ok(Array.isArray(pathDisc));
  assert.ok(pathDisc.some((c) => c.path.toLowerCase() === cmdShim.toLowerCase()));
});

test('probeClaudeEnvironment, readClaudeSettingsSummary, resolveClaudeModelsCatalog, parseClaudeAuthStatusOutput use 60s TTL cache and detect auth/config', async (t) => {
  const root = makeTempDir(t, 'pt-claude-probe-');
  const claudeDir = join(root, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(
    join(claudeDir, 'settings.json'),
    JSON.stringify({
      model: 'claude-opus-4-6[1m]',
      env: {
        ANTHROPIC_MODEL: 'claude-sonnet-4-6',
      },
    }),
    'utf8',
  );

  const mockCli = join(root, 'mock-claude.mjs');
  const countFile = join(root, 'calls.log');
  writeFileSync(
    mockCli,
    [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(countFile)}, process.argv.slice(2).join(" ") + "\\n");`,
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { process.stdout.write("2.1.78 (Claude Code)\\n"); }',
      'else if (args[0] === "auth" && args[1] === "status") {',
      '  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "oauth_token", email: "dev@example.com" }) + "\\n");',
      '}',
    ].join('\n'),
    'utf8',
  );

  const summary = readClaudeSettingsSummary({ claudeConfigDir: claudeDir });
  assert.equal(summary.model, 'claude-opus-4-6[1m]');

  const catalog = resolveClaudeModelsCatalog({ claudeConfigDir: claudeDir, configSummary: summary });
  assert.ok(catalog.models.some((m) => m.slug === 'claude-opus-4-6[1m]' && m.contextWindow === 1_000_000));
  assert.ok(catalog.models.some((m) => m.slug === 'sonnet'));

  assert.deepEqual(
    parseClaudeAuthStatusOutput('{"loggedIn":true,"authMethod":"claude.ai"}', '', 0, {}),
    { loggedIn: true, authMode: 'claude.ai', statusText: 'Logged in (claude.ai)' },
  );
  assert.deepEqual(
    parseClaudeAuthStatusOutput('', 'not logged in', 1, { ANTHROPIC_API_KEY: 'sk-ant-1' }),
    { loggedIn: true, authMode: 'api_key', statusText: 'Authenticated via ANTHROPIC_API_KEY' },
  );

  const envClean = { PATH: root, SYSTEMROOT: process.env.SYSTEMROOT || '', CLAUDE_CONFIG_DIR: claudeDir };
  const p1 = await probeClaudeEnvironment({
    configuredPath: mockCli,
    env: envClean,
    homeDir: root,
    claudeConfigDir: claudeDir,
    skipSystemPathLookup: true,
  });
  assert.equal(p1.installed, true);
  assert.equal(p1.version, '2.1.78');
  assert.equal(p1.loginStatus.loggedIn, true);
  assert.equal(p1.loginStatus.authMode, 'oauth_token');

  // Cached hit does not re-execute child script
  const p2 = await probeClaudeEnvironment({
    configuredPath: mockCli,
    env: envClean,
    homeDir: root,
    claudeConfigDir: claudeDir,
    skipSystemPathLookup: true,
  });
  assert.equal(p2.checkedAt, p1.checkedAt);
  const callsAfterCache = readFileSync(countFile, 'utf8').trim().split('\n');
  assert.equal(callsAfterCache.length, 2);

  resetClaudeProbeCache();
  await probeClaudeEnvironment({
    configuredPath: mockCli,
    env: envClean,
    homeDir: root,
    claudeConfigDir: claudeDir,
    skipSystemPathLookup: true,
  });
  const callsAfterReset = readFileSync(countFile, 'utf8').trim().split('\n');
  assert.equal(callsAfterReset.length, 4);
});

test('spawnClaudeTurn delivers multiline UTF-8 stdin and stream-json images cleanly, strips CLAUDECODE, and killClaudeProcessTree terminates cleanly', async (t) => {
  const root = makeTempDir(t, 'pt-claude-spawn-');
  const captureScript = join(root, 'mock-claude-turn.mjs');
  const seenFile = join(root, 'seen-stdin.json');
  writeFileSync(
    captureScript,
    [
      'import { writeFileSync } from "node:fs";',
      'let input = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (c) => { input += c; });',
      'process.stdin.on("end", () => {',
      `  writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({ input, envHasClaudeCode: "CLAUDECODE" in process.env, args: process.argv.slice(2) }));`,
      '  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-mock-1001", model: "claude-sonnet-4-6" }));',
      '  console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "sess-mock-1001", result: "Done" }));',
      '});',
    ].join('\n'),
    'utf8',
  );

  const runDir = join(root, 'run');
  mkdirSync(runDir, { recursive: true });
  const eventsPath = join(runDir, 'events.jsonl');
  const stderrPath = join(runDir, 'stderr.log');
  const target = resolveClaudeSpawnTarget(captureScript, { skipSystemPathLookup: true });

  await new Promise((resolveDone) => {
    spawnClaudeTurn({
      spawnTarget: target,
      args: buildClaudeExecArgs({ hasImageAttachments: true }),
      cwd: root,
      promptText: 'Line 1 "quoted"\nLine 2 $variable 中文校验',
      images: [{ mimeType: 'image/jpeg', dataBase64: '/9j/4AAQ' }],
      inputFormat: 'stream-json',
      eventsFilePath: eventsPath,
      stderrFilePath: stderrPath,
      env: { ...process.env, CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' },
      skipSystemPathLookup: true,
      onExit: () => resolveDone(),
    });
  });

  const captured = JSON.parse(readFileSync(seenFile, 'utf8'));
  assert.equal(captured.envHasClaudeCode, false);
  const ndjsonLine = JSON.parse(captured.input.trim());
  assert.equal(ndjsonLine.type, 'user');
  assert.equal(ndjsonLine.message.content[0].source.media_type, 'image/jpeg');
  assert.equal(ndjsonLine.message.content[1].text, 'Line 1 "quoted"\nLine 2 $variable 中文校验');

  const eventsLines = readFileSync(eventsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(eventsLines.some((e) => e.type === 'system' && e.session_id === 'sess-mock-1001'));
  assert.ok(eventsLines.some((e) => e.type === 'result' && e.session_id === 'sess-mock-1001'));

  // Spawn long-running mock process & test killClaudeProcessTree
  const sleeperScript = join(root, 'sleeper.mjs');
  writeFileSync(sleeperScript, 'setTimeout(() => {}, 30000);\n', 'utf8');
  const sleeperTarget = resolveClaudeSpawnTarget(sleeperScript, { skipSystemPathLookup: true });
  const events2 = join(runDir, 'events2.jsonl');
  const stderr2 = join(runDir, 'stderr2.log');
  let exitSignalObserved = false;
  const spawned = spawnClaudeTurn({
    spawnTarget: sleeperTarget,
    args: ['-p', '--output-format', 'stream-json', '--verbose'],
    cwd: root,
    promptText: 'wait',
    eventsFilePath: events2,
    stderrFilePath: stderr2,
    skipSystemPathLookup: true,
    onExit: () => {
      exitSignalObserved = true;
    },
  });
  assert.ok(spawned.pid > 0);
  const killRes = await killClaudeProcessTree(spawned.pid, {
    spawnCommand: sleeperTarget.command,
    isTrackedLive: true,
  });
  assert.equal(killRes.killed, true);
  assert.ok(typeof exitSignalObserved === 'boolean');
  assert.equal(existsSync(dirname(events2)), true);
});

test('Issue #85: built-in opus[1m]/sonnet[1m] catalog entries, native 1M model detection, and display formatting', (t) => {
  const builtinSlugs = CLAUDE_BUILTIN_MODELS.map((m) => m.slug);
  assert.deepEqual(builtinSlugs, ['sonnet', 'sonnet[1m]', 'opus', 'opus[1m]', 'haiku']);
  const sonnet1m = CLAUDE_BUILTIN_MODELS.find((m) => m.slug === 'sonnet[1m]');
  const opus1m = CLAUDE_BUILTIN_MODELS.find((m) => m.slug === 'opus[1m]');
  assert.equal(sonnet1m?.contextWindow, 1_000_000);
  assert.equal(sonnet1m?.displayName, 'Claude Sonnet (1M)');
  assert.equal(sonnet1m?.visibility, 'list');
  assert.equal(opus1m?.contextWindow, 1_000_000);
  assert.equal(opus1m?.displayName, 'Claude Opus (1M)');
  assert.equal(opus1m?.visibility, 'list');

  assert.deepEqual(parseClaudeModelAndEffort('opus[1m]@max'), {
    model: 'opus[1m]',
    effort: 'max',
  });
  assert.deepEqual(parseClaudeModelAndEffort('sonnet[1m]@xhigh'), {
    model: 'sonnet[1m]',
    effort: 'xhigh',
  });

  // Consistent display formatting with or without catalogModels
  assert.equal(
    formatClaudeModelDisplay('opus[1m]', 'high', CLAUDE_BUILTIN_MODELS),
    'Claude Opus (1M) (High)',
  );
  assert.equal(formatClaudeModelDisplay('opus[1m]', 'high'), 'Claude Opus (1M) (High)');
  assert.equal(
    formatClaudeModelDisplay('sonnet[1m]', '', CLAUDE_BUILTIN_MODELS),
    'Claude Sonnet (1M)',
  );
  assert.equal(formatClaudeModelDisplay('sonnet[1m]'), 'Claude Sonnet (1M)');
  assert.equal(formatClaudeModelDisplay('OPUS[1M]', 'high'), 'Claude Opus (1M) (High)');
  assert.equal(formatClaudeModelDisplay('Sonnet[1M]'), 'Claude Sonnet (1M)');
  assert.equal(formatClaudeModelDisplay('claude-opus-5-5', 'high'), 'Claude Opus 5.5 (High)');
  assert.equal(formatClaudeModelDisplay('claude-opus-5'), 'Claude Opus 5');
  assert.equal(formatClaudeModelDisplay('claude-opus-4-7'), 'Claude Opus 4.7');
  assert.equal(formatClaudeModelDisplay('claude-opus-4-20250514'), 'Claude Opus 4');

  // Native 1M model families (Opus 4.7+, Opus 5+, Sonnet 5+), explicit [1m], 8-digit dates, Vertex @, and case variants
  for (const slug1m of [
    'opus[1m]',
    'sonnet[1m]',
    'OPUS[1M]',
    'Sonnet[1M]',
    'claude-opus-4-6[1m]',
    'claude-sonnet-4-6[1m]',
    'claude-opus-4-7',
    'CLAUDE-OPUS-4-7',
    'claude-opus-4-7-20260601',
    'claude-opus-4-7@20260501',
    'claude-opus-4-8',
    'claude-opus-4-10',
    'claude-opus-5',
    'claude-opus-5-0',
    'claude-opus-5-20261201',
    'claude-opus-5-5',
    'Claude-Opus-5-5',
    'claude-sonnet-5',
    'claude-sonnet-5-0',
    'claude-sonnet-5-0@20260901',
    'claude-sonnet-5-5',
    'us.anthropic.claude-opus-4-7-v1:0',
    'claude:claude-opus-5-5',
  ]) {
    assert.equal(isNative1MClaudeModelSlug(slug1m), true, `${slug1m} should be detected as 1M`);
    assert.equal(
      resolveClaudeCompactLimit(slug1m, CLAUDE_BUILTIN_MODELS),
      1_000_000,
      `${slug1m} should resolve to 1_000_000`,
    );
  }

  // Strict 200k boundaries: Haiku series, <=4.6 Opus, 4.x Sonnet without [1m], bare aliases, 8-digit dates, Vertex @, case variants
  for (const slug200k of [
    '',
    'opus',
    'sonnet',
    'haiku',
    'Haiku',
    'claude-haiku-4-5',
    'claude-haiku-5-0',
    'CLAUDE-HAIKU-5-0',
    'claude-opus-4-6',
    'claude-opus-4-6-20260205',
    'claude-opus-4-6@20260205',
    'claude-opus-4-5',
    'claude-opus-4-20250514',
    'claude-sonnet-4-20250514',
    'claude-sonnet-4-6',
    'CLAUDE-SONNET-4-6',
    'claude-sonnet-4-5',
    'claude-3-5-sonnet-20241022',
  ]) {
    assert.equal(isNative1MClaudeModelSlug(slug200k), false, `${slug200k} must stay non-1M`);
    assert.equal(
      resolveClaudeCompactLimit(slug200k, CLAUDE_BUILTIN_MODELS),
      200_000,
      `${slug200k} must stay 200_000`,
    );
  }

  // Combined candidate list: either configured [1m] or resolved native 1M promotes to 1_000_000
  assert.equal(
    resolveClaudeCompactLimit(['claude-opus-5-5', 'opus'], CLAUDE_BUILTIN_MODELS),
    1_000_000,
  );
  assert.equal(
    resolveClaudeCompactLimit(['claude-opus-4-6', 'opus[1m]'], CLAUDE_BUILTIN_MODELS),
    1_000_000,
  );
  assert.equal(
    resolveClaudeCompactLimit(['claude-opus-4-6', 'opus'], CLAUDE_BUILTIN_MODELS),
    200_000,
  );

  // Settings catalog detects native 1M model without duplicating builtin [1m] entries
  const root = makeTempDir(t, 'pt-claude-catalog-1m-');
  const claudeDir = join(root, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(
    join(claudeDir, 'settings.json'),
    JSON.stringify({ model: 'claude-opus-5-5' }),
    'utf8',
  );
  const nativeCatalog = resolveClaudeModelsCatalog({ claudeConfigDir: claudeDir });
  assert.ok(
    nativeCatalog.models.some((m) => m.slug === 'claude-opus-5-5' && m.contextWindow === 1_000_000),
  );
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ model: 'opus[1m]' }), 'utf8');
  const builtinMatchCatalog = resolveClaudeModelsCatalog({ claudeConfigDir: claudeDir });
  assert.equal(
    builtinMatchCatalog.models.filter((m) => m.slug === 'opus[1m]').length,
    1,
    'settings.json opus[1m] must not duplicate builtin opus[1m]',
  );
});

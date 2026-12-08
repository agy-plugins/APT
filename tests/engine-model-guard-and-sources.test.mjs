import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  buildTestChildEnv,
  makeTestTempDir,
  removeTestTempDir,
} from './helpers/test-tmp.mjs';
import {
  CODEX_EFFORT_SET,
  resetCodexProbeCache,
  validateCodexEffort,
} from '../lib/engines/codex-client.mjs';
import { parseCodexModelAndEffort } from '../lib/engines/index.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  dispatchThread,
  loadRegistry,
  normalizeKey,
  saveRegistry,
  saveSettings,
  sendThreadMessage,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function setupIsolatedEnv(t, prefix = 'pt-thr472-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const codexHome = join(tempRoot, '.codex');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'CODEX_HOME',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.CODEX_HOME = codexHome;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  resetLsEndpointCache();
  resetModelConfigCache();
  resetTranscriptCaches();
  resetCodexProbeCache();

  t.after(() => {
    resetLsEndpointCache();
    resetModelConfigCache();
    resetTranscriptCaches();
    resetCodexProbeCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, codexHome };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

async function startMockLs(t, { withCatalog = true, generatorMetadataByCascade = null } = {}) {
  let convSeq = 0;
  const createRequests = [];
  const sendRequests = [];
  const catalogItems = [
    {
      label: 'Gemini 4 Hydrogen (XHigh)',
      modelId: 'gemini-4-hydrogen-xhigh',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M528' },
      quotaInfo: { remainingFraction: 0.9 },
    },
    {
      label: 'Claude Opus 4.6 (Thinking)',
      modelId: 'claude-opus-4-6-thinking',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M40' },
      quotaInfo: { remainingFraction: 0.9 },
    },
    {
      label: 'Gemini 4 Neon (Low)',
      modelId: 'gemini-4-neon-low',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M534' },
      quotaInfo: { remainingFraction: 0.9 },
    },
    {
      label: 'Gemini 3.8 Flash (Medium)',
      modelId: 'gemini-3.8-flash-medium',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M319' },
      quotaInfo: { remainingFraction: 0.9 },
    },
  ];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        res.end(JSON.stringify({ clientModelConfigs: withCatalog ? catalogItems : [] }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
        const list = generatorMetadataByCascade?.get(payload.cascadeId) || [];
        res.end(JSON.stringify({ generatorMetadata: list }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        convSeq += 1;
        createRequests.push(payload);
        res.end(
          JSON.stringify({
            conversation: {
              id: `conv-mock-${convSeq}`,
              state: { runState: 'RUN_STATE_RUNNING' },
            },
          }),
        );
        return;
      }
      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        res.end(JSON.stringify({}));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.end(
          JSON.stringify({
            conversation: {
              id: payload.conversationId,
              state: { runState: 'RUN_STATE_RUNNING' },
            },
          }),
        );
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
        sendRequests.push(payload);
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const addr = server.address();
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-thr472';
  return {
    address: `127.0.0.1:${addr.port}`,
    csrfToken: 'csrf-thr472',
    createRequests,
    sendRequests,
  };
}

function createFakeCodexDeps(baseTempRoot, { modelsCatalog = [] } = {}) {
  let pidSeq = 91000;
  const spawnedExecs = [];
  const binDir = join(baseTempRoot, 'fake-codex-bin');
  mkdirSync(binDir, { recursive: true });
  const fakeBin = join(binDir, 'codex.exe');
  writeFileSync(fakeBin, 'stub', 'utf8');

  return {
    spawnedExecs,
    deps: {
      resolveCodexExecutable: () => ({
        found: true,
        binaryPath: fakeBin,
        source: 'configured',
        spawnTarget: { command: fakeBin, prefixArgs: [], resolvedType: 'native_binary' },
      }),
      isPidAlive: () => false,
      killCodexProcessTree: () => ({ ok: true }),
      spawnCodexTurn: ({ args, cwd, promptText, onExit }) => {
        pidSeq += 1;
        spawnedExecs.push({ args, cwd, promptText });
        setTimeout(() => onExit?.({ code: 0, signal: '' }), 25);
        return {
          pid: pidSeq,
          pidStartedAt: new Date().toISOString(),
          spawnCommand: fakeBin,
        };
      },
      execFileFn: (cmd, args, opts, cb) => {
        const callback = typeof opts === 'function' ? opts : cb;
        if (Array.isArray(args) && args.includes('--bundled')) {
          callback?.(null, JSON.stringify({ models: modelsCatalog }), '');
          return;
        }
        callback?.(null, '', '');
      },
    },
  };
}

function callMcpBatch(env, lsInfo, requests) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['mcp/server.mjs'], {
      cwd: REPO_ROOT,
      env: buildTestChildEnv(
        {
          ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
          ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
          CODEX_HOME: env.codexHome,
          ...(lsInfo
            ? {
                ANTIGRAVITY_LS_ADDRESS: lsInfo.address,
                ANTIGRAVITY_CSRF_TOKEN: lsInfo.csrfToken,
              }
            : {}),
        },
        { tempRoot: env.tempRoot },
      ),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      try {
        assert.equal(code, 0, `MCP stderr: ${stderr}`);
        resolvePromise(
          stdout
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line)),
        );
      } catch (err) {
        rejectPromise(err);
      }
    });
    child.stdin.end(`${requests.map((r) => JSON.stringify(r)).join('\n')}\n`);
  });
}

async function waitForCondition(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

test('Task 1 & 3.2: four-surface engine/model discipline, DIRECTIVE_VERSION=21 re-injection, and reasoningEffort max/ultra schema parity', async (t) => {
  const hookMjs = readFileSync(join(REPO_ROOT, 'scripts/hook-handler.mjs'), 'utf8');
  const rulesMd = readFileSync(join(REPO_ROOT, 'rules/AGENTS.md'), 'utf8');
  const skillMd = readFileSync(join(REPO_ROOT, 'skills/coord/SKILL.md'), 'utf8');
  const serverMjs = readFileSync(join(REPO_ROOT, 'mcp/server.mjs'), 'utf8');

  // 1. hook-handler.mjs source & DIRECTIVE_VERSION=24
  assert.match(hookMjs, /const\s+DIRECTIVE_VERSION\s*=\s*24\s*;/);
  const omitPairs =
    hookMjs.match(
      /omit BOTH \\?`engine\\?` and \\?`model\\?` by default so the user's configured per-mode Settings apply automatically/g,
    ) || [];
  assert.ok(omitPairs.length >= 3, 'readonly, review, worktree bullets must require omitting BOTH engine and model');
  assert.match(
    hookMjs,
    /NEVER pass `engine`, `model`, `reasoningEffort`, or `sandboxMode` unless the USER explicitly requests a specific override in chat \(even for cross-model code reviews, pass only `threadType: "review"` and let Settings pick the engine & model\)/,
  );

  // 2. rules/AGENTS.md removes ambiguous subject & bans self-initiated overrides
  assert.doesNotMatch(rulesMd, /only when explicitly dispatching via the external Codex CLI engine/);
  assert.match(rulesMd, /omitted `engine` and `model` for code reviews \/ cross-reviews/i);
  assert.match(rulesMd, /Omit BOTH `engine` and `model`.*NEVER pass `engine`, `model`, `reasoningEffort`, or `sandboxMode` unless the \*\*user explicitly requests\*\*/i);

  // 3. skills/coord/SKILL.md alignment
  const skillPairs = skillMd.match(/Omit BOTH `engine` and `model`/g) || [];
  assert.ok(skillPairs.length >= 4, 'SKILL.md must require omitting BOTH engine and model across all modes + engine section');
  assert.match(skillMd, /NEVER pass `engine`, `model`, `reasoningEffort`, or `sandboxMode` on your own initiative.*user explicitly requests/i);

  // 4. Hook PreInvocation upgrades v20 coordinator to v21 and injects strict directive
  const env = setupIsolatedEnv(t, 'pt-thr472-hook-');
  const ws = join(env.tempRoot, 'hook-repo');
  const reg = loadRegistry();
  reg.coordinators['__v20_upgrade__'] = {
    key: '__v20_upgrade__',
    conversationId: 'conv-v20-coord',
    workspacePath: ws,
    repoRoot: ws,
    title: '[Coordinator] UpgradeV21',
    directiveVersion: 20,
  };
  saveRegistry(reg);

  const hookRes = spawnSync(process.execPath, ['scripts/hook-handler.mjs', 'PreInvocation'], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
        CODEX_HOME: env.codexHome,
      },
      { tempRoot: env.tempRoot },
    ),
    input: JSON.stringify({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-v20-coord',
      initialNumSteps: 7,
    }),
    encoding: 'utf8',
  });
  assert.equal(hookRes.status, 0);
  const hookOut = JSON.parse(hookRes.stdout.trim());
  const injected = hookOut?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(injected, /omit BOTH `engine` and `model` by default/i);
  assert.match(injected, /NEVER pass `engine`, `model`, `reasoningEffort`, or `sandboxMode` unless the USER explicitly requests/i);
  assert.equal(loadRegistry({ bypassCache: true }).coordinators['__v20_upgrade__'].directiveVersion, 24);

  // 5. MCP tools/list exposes tightened descriptions and max/ultra reasoningEffort enum on both tools
  assert.equal(CODEX_EFFORT_SET.has('max'), true);
  assert.equal(CODEX_EFFORT_SET.has('ultra'), true);
  assert.equal(validateCodexEffort('max'), 'max');
  assert.equal(validateCodexEffort('ULTRA'), 'ultra');
  assert.match(serverMjs, /MUST be omitted by default/);

  const msgs = await callMcpBatch(env, null, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ]);
  const tools = msgs.find((m) => m.id === 2)?.result?.tools || [];
  const dispatchSchema = tools.find((x) => x.name === 'dispatch_thread')?.inputSchema?.properties;
  const sendSchema = tools.find((x) => x.name === 'send_thread_message')?.inputSchema?.properties;
  assert.ok(dispatchSchema && sendSchema);
  assert.match(dispatchSchema.engine.description, /user explicitly requests/i);
  assert.match(dispatchSchema.model.description, /user explicitly requests/i);
  assert.match(dispatchSchema.reasoningEffort.description, /user explicitly requests/i);
  assert.match(dispatchSchema.sandboxMode.description, /user explicitly requests/i);
  assert.deepEqual(dispatchSchema.reasoningEffort.enum, [
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
  ]);
  assert.deepEqual(sendSchema.reasoningEffort.enum, [
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
  ]);
});

test('Task 2: dispatch_thread tracks engineSource & modelSource accurately across fallback, global, project, codex_config, and emits override warnings', async (t) => {
  const env = setupIsolatedEnv(t, 'pt-thr472-src-');
  const repoRoot = join(env.tempRoot, 'demo-repo');
  initGitRepo(repoRoot);
  const wk = normalizeKey(repoRoot);
  const genMetaByCascade = new Map([
    [
      'conv-coord-472',
      [
        {
          stepIndices: [1],
          chatModel: {
            model: 'MODEL_PLACEHOLDER_M528',
            responseModel: 'gemini-4-hydrogen-xhigh',
            modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
          },
        },
      ],
    ],
  ]);
  const ls = await startMockLs(t, { withCatalog: true, generatorMetadataByCascade: genMetaByCascade });

  const reg = loadRegistry();
  reg.coordinators[wk] = {
    key: wk,
    conversationId: 'conv-coord-472',
    workspacePath: repoRoot,
    repoRoot,
    defaultBranch: 'main',
    title: '[Coordinator] SourceCheck',
  };
  saveRegistry(reg);

  const callMcpDispatch = async (id, args) => {
    const out = await callMcpBatch(env, ls, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'dispatch_thread', arguments: args } },
    ]);
    return out.find((m) => m.id === id)?.result;
  };

  // Scenario 1: No settings.json -> default_fallback for both engine and model (even with live coordinator!)
  const resFallback = await callMcpDispatch(10, {
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Fallback check',
    taskPrompt: 'Inspect',
    createWorktree: false,
  });
  assert.equal(resFallback.structuredContent.engineSource, 'default_fallback');
  assert.equal(resFallback.structuredContent.modelSource, 'default_fallback');
  assert.equal(resFallback.structuredContent.settingsOverride, undefined);
  assert.match(resFallback.content[0].text, /Engine:\s*`antigravity`\s*\(source:\s*`default_fallback`\)/);
  assert.match(resFallback.content[0].text, /\(source:\s*`default_fallback`\)\s*\|\s*Type:/);
  assert.doesNotMatch(resFallback.content[0].text, /WARNING — Caller Override/i);

  // Scenario 2a: Global settings sets ONLY worktreeModel (no engine) -> engine stays default_fallback, model is settings_global
  saveSettings({ scope: 'global', worktreeModel: 'claude-opus-4-6-thinking' });
  const resGlobalModelOnly = await callMcpDispatch(11, {
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Global model only',
    taskPrompt: 'Edit',
    createWorktree: true,
  });
  assert.equal(resGlobalModelOnly.structuredContent.engineSource, 'default_fallback');
  assert.equal(resGlobalModelOnly.structuredContent.modelSource, 'settings_global');
  assert.doesNotMatch(resGlobalModelOnly.content[0].text, /WARNING — Caller Override/i);

  // Scenario 2b: Global settings explicitly sets engine + model
  saveSettings({
    scope: 'global',
    worktreeModel: 'claude-opus-4-6-thinking',
    codex: { defaultEngines: { worktree: 'antigravity' } },
  });
  const resGlobalBoth = await callMcpDispatch(12, {
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Global both',
    taskPrompt: 'Edit',
    createWorktree: false,
    threadType: 'worktree',
  });
  assert.equal(resGlobalBoth.structuredContent.engineSource, 'settings_global');
  assert.equal(resGlobalBoth.structuredContent.modelSource, 'settings_global');

  // Scenario 3: Project settings override
  saveSettings({
    scope: 'project',
    workspaceKey: wk,
    worktreeModel: 'gemini-3.8-flash-medium',
    codex: { defaultEngines: { worktree: 'antigravity' } },
  });
  const resProject = await callMcpDispatch(13, {
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Project override settings',
    taskPrompt: 'Edit',
    createWorktree: false,
    threadType: 'worktree',
  });
  assert.equal(resProject.structuredContent.engineSource, 'settings_project');
  assert.equal(resProject.structuredContent.modelSource, 'settings_project');
  assert.doesNotMatch(resProject.content[0].text, /WARNING — Caller Override/i);

  // Scenario 4a: Caller override model differing from project setting -> prominent warning showing override & Settings default
  const resCallerModelWarn = await callMcpDispatch(14, {
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Caller overrides model',
    taskPrompt: 'Edit',
    createWorktree: false,
    threadType: 'worktree',
    model: 'gemini-4-neon-low',
  });
  assert.equal(resCallerModelWarn.structuredContent.engineSource, 'settings_project');
  assert.equal(resCallerModelWarn.structuredContent.modelSource, 'caller_override');
  assert.equal(resCallerModelWarn.structuredContent.settingsOverride?.modelOverridden, true);
  assert.match(resCallerModelWarn.content[0].text, /WARNING — Caller Override Applied/);
  assert.match(resCallerModelWarn.content[0].text, /Model overridden:.*gemini-4-neon-low.*gemini-3\.8-flash-medium.*settings_project/);

  // Scenario 4b: Caller passing equivalent concrete model enum matching project setting -> NO false override warning
  saveSettings({
    scope: 'project',
    workspaceKey: wk,
    worktreeModel: 'MODEL_PLACEHOLDER_M528',
  });
  const resCallerSameEnum = await callMcpDispatch(15, {
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Caller same concrete model via ID',
    taskPrompt: 'Edit',
    createWorktree: false,
    threadType: 'worktree',
    model: 'gemini-4-hydrogen-xhigh',
  });
  assert.equal(resCallerSameEnum.structuredContent.modelSource, 'caller_override');
  assert.equal(resCallerSameEnum.structuredContent.settingsOverride, undefined);
  assert.doesNotMatch(resCallerSameEnum.content[0].text, /WARNING — Caller Override/i);

  // Scenario 4c: Reset global settings back to defaults -> returns to default_fallback
  saveSettings({ scope: 'project', workspaceKey: wk, section: 'all', reset: true });
  saveSettings({ scope: 'global', section: 'all', reset: true });
  const resAfterReset = await callMcpDispatch(16, {
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Post reset fallback',
    taskPrompt: 'Edit',
    createWorktree: false,
    threadType: 'worktree',
  });
  assert.equal(resAfterReset.structuredContent.engineSource, 'default_fallback');
  assert.equal(resAfterReset.structuredContent.modelSource, 'default_fallback');

  // Scenario 4d: Caller forces model='flash' when fallback is inherit (live coordinator Gemini 4 Hydrogen) -> warns!
  const resOverrideInherit = await callMcpDispatch(17, {
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Override inherit fallback',
    taskPrompt: 'Check',
    createWorktree: false,
    model: 'flash',
  });
  assert.equal(resOverrideInherit.structuredContent.modelSource, 'caller_override');
  assert.equal(resOverrideInherit.structuredContent.settingsOverride?.modelOverridden, true);
  assert.match(resOverrideInherit.content[0].text, /WARNING — Caller Override Applied/);
  assert.match(resOverrideInherit.content[0].text, /inherit.*gemini-4-hydrogen-xhigh/);

  // Scenario 5: Codex path (codex_config, settings_global, settings_project, caller_override, default_fallback, cross-engine)
  const fakeCodex = createFakeCodexDeps(env.tempRoot, {
    modelsCatalog: [
      { slug: 'gpt-5.4', displayName: 'GPT-5.4', defaultReasoningLevel: 'medium' },
      { slug: 'gpt-5.4-mini', displayName: 'GPT-5.4-Mini', defaultReasoningLevel: 'medium' },
    ],
  });

  // 5a. Codex default_fallback (no config.toml model, no settings model, caller overrides engine='codex')
  const cxFallback = await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Codex no config fallback',
    taskPrompt: 'Check',
    createWorktree: false,
    engine: 'codex',
    codexDeps: fakeCodex.deps,
  });
  assert.equal(cxFallback.engineSource, 'caller_override');
  assert.equal(cxFallback.modelSource, 'default_fallback');
  assert.equal(cxFallback.settingsOverride?.engineOverridden, true);
  assert.equal(cxFallback.settingsOverride?.engine?.overrideValue, 'codex');
  assert.equal(cxFallback.settingsOverride?.engine?.settingsValue, 'antigravity');
  assert.equal(cxFallback.settingsOverride?.modelOverridden, false);

  // 5b. Codex codex_config source ($CODEX_HOME/config.toml sets model)
  writeFileSync(join(env.codexHome, 'config.toml'), 'model = "gpt-5.4"\nmodel_reasoning_effort = "low"\n', 'utf8');
  const cxConfig = await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Codex config.toml floor',
    taskPrompt: 'Check',
    createWorktree: false,
    engine: 'codex',
    codexDeps: fakeCodex.deps,
  });
  assert.equal(cxConfig.model, 'gpt-5.4');
  assert.equal(cxConfig.modelSource, 'codex_config');

  // 5c. Codex settings_global + cross-engine override warning when caller also passes explicit model
  saveSettings({
    scope: 'global',
    reviewModel: 'claude-opus-4-6-thinking',
    codex: {
      defaultEngines: { review: 'antigravity', readonly: 'codex' },
      modeModels: { readonly: { model: 'gpt-5.4', reasoningEffort: 'high' } },
    },
  });
  const cxGlobalRo = await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Codex global readonly',
    taskPrompt: 'Inspect',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: fakeCodex.deps,
  });
  assert.equal(cxGlobalRo.engineSource, 'settings_global');
  assert.equal(cxGlobalRo.modelSource, 'settings_global');
  assert.equal(cxGlobalRo.settingsOverride, undefined);

  // 5d. Codex caller_override model differing from settings_global
  const cxOverrideModel = await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Codex override model',
    taskPrompt: 'Inspect',
    threadType: 'readonly',
    createWorktree: false,
    model: 'gpt-5.4-mini',
    codexDeps: fakeCodex.deps,
  });
  assert.equal(cxOverrideModel.engineSource, 'settings_global');
  assert.equal(cxOverrideModel.modelSource, 'caller_override');
  assert.equal(cxOverrideModel.settingsOverride?.modelOverridden, true);
  assert.equal(cxOverrideModel.settingsOverride?.model?.overrideValue, 'gpt-5.4-mini');
  assert.equal(cxOverrideModel.settingsOverride?.model?.settingsValue, 'gpt-5.4');

  // 5e. Cross-engine override on review (Settings: antigravity + claude-opus-4-6-thinking -> Caller: codex + gpt-5.4)
  const cxCrossReview = await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Cross engine review override',
    taskPrompt: 'Review',
    threadType: 'review',
    createWorktree: false,
    engine: 'codex',
    model: 'gpt-5.4',
    codexDeps: fakeCodex.deps,
  });
  assert.equal(cxCrossReview.engineSource, 'caller_override');
  assert.equal(cxCrossReview.modelSource, 'caller_override');
  assert.equal(cxCrossReview.settingsOverride?.engineOverridden, true);
  assert.equal(cxCrossReview.settingsOverride?.modelOverridden, true);
  assert.equal(cxCrossReview.settingsOverride?.model?.settingsValue, 'claude-opus-4-6-thinking');
  assert.equal(cxCrossReview.settingsOverride?.model?.settingsEngine, 'antigravity');

  // 5f. Project-level Codex override
  saveSettings({
    scope: 'project',
    workspaceKey: wk,
    codex: {
      defaultEngines: { readonly: 'codex' },
      modeModels: { readonly: { model: 'gpt-5.4-mini', reasoningEffort: 'max' } },
    },
  });
  const cxProjRo = await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-472',
    title: 'Codex project readonly',
    taskPrompt: 'Inspect',
    threadType: 'readonly',
    createWorktree: false,
    codexDeps: fakeCodex.deps,
  });
  assert.equal(cxProjRo.engineSource, 'settings_project');
  assert.equal(cxProjRo.modelSource, 'settings_project');
  assert.equal(cxProjRo.codex.model, 'gpt-5.4-mini');
  assert.equal(cxProjRo.codex.reasoningEffort, 'max');
});

test('Task 3.1 & 3.2: codex-engine normalizes "default" / " DEFAULT " as omitted model, and max/ultra effort works end-to-end', async (t) => {
  // 1. Direct parseCodexModelAndEffort checks
  assert.deepEqual(parseCodexModelAndEffort('default', ''), { model: '', reasoningEffort: '' });
  assert.deepEqual(parseCodexModelAndEffort(' DEFAULT ', ''), { model: '', reasoningEffort: '' });
  assert.deepEqual(parseCodexModelAndEffort('codex: DEFAULT ', ''), { model: '', reasoningEffort: '' });
  assert.deepEqual(parseCodexModelAndEffort('default@max', ''), { model: '', reasoningEffort: 'max' });
  assert.deepEqual(parseCodexModelAndEffort('gpt-5.4@ultra', ''), { model: 'gpt-5.4', reasoningEffort: 'ultra' });

  // 2. End-to-end dispatchThread + sendThreadMessage with ' DEFAULT ' model and max/ultra reasoningEffort
  const env = setupIsolatedEnv(t, 'pt-thr472-edge-');
  const repoRoot = join(env.tempRoot, 'edge-repo');
  initGitRepo(repoRoot);
  const wk = normalizeKey(repoRoot);
  const reg = loadRegistry();
  reg.coordinators[wk] = {
    key: wk,
    conversationId: 'conv-coord-edge',
    workspacePath: repoRoot,
    repoRoot,
    defaultBranch: 'main',
    title: '[Coordinator] Edge',
  };
  saveRegistry(reg);

  saveSettings({
    scope: 'global',
    codex: {
      defaultEngines: { readonly: 'codex' },
      modeModels: { readonly: { model: 'gpt-5.4', reasoningEffort: 'high' } },
    },
  });
  const fakeCodex = createFakeCodexDeps(env.tempRoot, {
    modelsCatalog: [{ slug: 'gpt-5.4', displayName: 'GPT-5.4', defaultReasoningLevel: 'medium' }],
  });

  const thr = await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-edge',
    title: 'Default token fallback',
    taskPrompt: 'Inspect',
    threadType: 'readonly',
    createWorktree: false,
    model: ' DEFAULT ',
    reasoningEffort: 'max',
    codexDeps: fakeCodex.deps,
  });
  assert.equal(thr.model, 'gpt-5.4');
  assert.equal(thr.modelSource, 'settings_global');
  assert.equal(thr.codex.reasoningEffort, 'max');
  assert.ok(fakeCodex.spawnedExecs.at(-1).args.includes('model_reasoning_effort="max"'));

  // Wait for simulated turn 1 onExit to mark thread idle before sendThreadMessage
  await waitForCondition(() => {
    const cur = loadRegistry({ bypassCache: true }).threads[thr.threadId];
    return cur?.runState === 'RUN_STATE_IDLE';
  });

  const follow = await sendThreadMessage({
    threadId: thr.threadId,
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-edge',
    message: 'Re-run at ultra',
    reasoningEffort: 'ultra',
    requireScope: true,
    codexDeps: fakeCodex.deps,
  });
  assert.equal(follow.ok, true);
  assert.equal(follow.thread.codex.reasoningEffort, 'ultra');
  assert.ok(fakeCodex.spawnedExecs.at(-1).args.includes('model_reasoning_effort="ultra"'));
  await waitForCondition(() => {
    const cur = loadRegistry({ bypassCache: true }).threads[thr.threadId];
    return cur?.runState === 'RUN_STATE_IDLE';
  });
});

test('Task 3.3: Sidecar submitSettingsSave uses { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true } without GET replay on 404/405', async () => {
  const appJs = readFileSync(join(REPO_ROOT, 'sidecars/threads/app.js'), 'utf8');
  const saveStart = appJs.indexOf('async function submitSettingsSave(');
  const saveEnd = appJs.indexOf('async function loadSelectableModels(', saveStart);
  assert.ok(saveStart !== -1 && saveEnd > saveStart);
  const saveFnSrc = appJs.slice(saveStart, saveEnd);
  assert.match(
    saveFnSrc,
    /postApi\(\s*['"]\/api\/settings_save['"]\s*,\s*['"]\/api\/settings_save_get['"]\s*,\s*payload\s*,\s*\{\s*timeoutMs:\s*0\s*,\s*allowGetFallback:\s*false\s*,\s*expectServerInfo:\s*true\s*\}\s*,?\s*\)/,
  );

  // Runtime VM test verifying postApi is invoked with { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true }
  // and HTTP 404/405 does NOT fall back to _get
  const constStart = appJs.indexOf('const EXPECTED_SERVER_API_REVISION');
  const constEnd = appJs.indexOf('const params =', constStart);
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const apiStart = appJs.indexOf('function createApiError(');
  const apiEnd = appJs.indexOf('// ---------- Rich Markdown', apiStart);
  const fetchCalls = [];
  const makeEl = (id) => ({ id, hidden: true, disabled: false, textContent: '', value: '' });
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  const ctx = {
    console,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Math,
    JSON,
    doFetch: async (url, opts = {}) => {
      fetchCalls.push({ url: String(url), method: opts.method || 'GET', hasSignal: 'signal' in opts });
      return {
        ok: false,
        status: 405,
        headers: { get: () => 'text/plain' },
        text: async () => 'Method Not Allowed',
      };
    },
    document: { getElementById: getEl, activeElement: null },
    flashToast: () => {},
    applyLocale: () => {},
    esc: (s) => String(s ?? ''),
    syncHostConversationScope: async () => false,
    buildScopePayload: (extra = {}) => ({ workspace: '/demo/repo', ...extra }),
    populateDispatchModelSelect: () => {},
    renderSettingsScreen: () => {},
    syncSettingsActionState: () => {},
    readSettingsSlotValue: () => 'inherit',
    loadSettingsData: async () => true,
  };

  vm.runInNewContext(
    `
    ${appJs.slice(constStart, constEnd)}
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    let settingsSaving = false;
    let settingsScope = 'global';
    let loadedSettingsData = { scopeKey: '/demo/repo' };
    let activeScopeKey = '/demo/repo';
    let settingsDirtyByUser = false;
    let sidecarFetchSupportsSignal = null;
    let backendVersionMismatch = null;
    let serverCapabilities = new Set();
    const elBtnSettingsSave = document.getElementById('btn-settings-save');
    const elBtnSettingsReset = document.getElementById('btn-settings-reset');
    const elSettingsErr = document.getElementById('settings-err');
    ${appJs.slice(apiStart, apiEnd)}
    ${saveFnSrc}
    this.submitSettingsSave = submitSettingsSave;
    `,
    ctx,
  );

  await ctx.submitSettingsSave(false);
  assert.equal(fetchCalls.length, 1, 'HTTP 405 must NOT fall back to /api/settings_save_get');
  assert.equal(fetchCalls[0].url, '/api/settings_save');
  assert.equal(fetchCalls[0].method, 'POST');
  assert.equal(fetchCalls[0].hasSignal, false, 'timeoutMs: 0 must not attach short AbortSignal');
});

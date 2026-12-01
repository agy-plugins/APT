import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  WORKER_UPDATE_STEPS_AGENT_SPEC,
  buildModelConfigLookup,
  buildSendUserCascadeMessagePayload,
  extractModelInfoFromGeneratorMetadata,
  extractSelectableModels,
  hasConcretePlannerConfig,
  isCustomAgentSpecRejectionError,
  isEmptyPromptRejectionError,
  isExplicitEmptyPromptRejectionError,
  isModelRejectionError,
  resetLsEndpointCache,
  resetModelConfigCache,
  sendUserCascadeMessage,
} from '../lib/ls-client.mjs';
import {
  addDecision,
  createAndRebindCoordinator,
  dispatchThread,
  executeDecisionAction,
  getThreadMessages,
  loadRegistry,
  normalizeKey,
  requestBatchArchiveWorktreesToCoordinator,
  saveRegistry,
  saveSettings,
  sendThreadMessage,
  syncCompletionToCoordinator,
  syncThreads,
} from '../lib/store.mjs';
import { triggerWatchdogPatrol } from '../lib/watchdog.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const SAMPLE_CATALOG = {
  clientModelConfigs: [
    {
      label: 'Gemini 4 Hydrogen (XHigh)',
      modelId: 'gemini-4-hydrogen-xhigh',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M528' },
      quotaInfo: { remainingFraction: 0.9 },
    },
    {
      label: 'Gemini 4 Neon (Low)',
      modelId: 'gemini-4-neon-low',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M534' },
      quotaInfo: { remainingFraction: 0.95 },
    },
    {
      label: 'Claude Opus 4.6 (Thinking)',
      modelId: 'claude-opus-4-6-thinking',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M401' },
      quotaInfo: { remainingFraction: 0.85 },
    },
    {
      label: 'OpenAI o3-pro',
      modelId: 'OpenAI/o3-pro',
    },
  ],
  defaultOverrideModelConfig: {
    modelOrAlias: { model: 'MODEL_PLACEHOLDER_M528' },
  },
};

function createTempEnv(t, prefix = 'pt-surface-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  resetLsEndpointCache();
  resetModelConfigCache();

  t.after(() => {
    resetLsEndpointCache();
    resetModelConfigCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function writeMockAgentApi(tempRoot, logFile) {
  const scriptPath = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    scriptPath,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ response: { sendMessage: { ok: true } } }));
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdPath = join(tempRoot, 'agentapi.cmd');
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = join(tempRoot, 'agentapi');
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
    encoding: 'utf8',
    mode: 0o755,
  });
  return shPath;
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# Surface Test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

function startMockLs(t, handlers = {}) {
  const requests = [];
  const createRequests = [];
  const sendRequests = [];
  const deleteRequests = [];
  const updateRequests = [];
  const genMetaByCascade = handlers.generatorMetadataByCascade || new Map();

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const payload = raw ? JSON.parse(raw) : {};
      requests.push({ url: req.url, payload });
      res.setHeader('Content-Type', 'application/json');

      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        if (typeof handlers.onGetModelConfig === 'function') {
          handlers.onGetModelConfig(req, res, payload);
          return;
        }
        res.end(JSON.stringify(SAMPLE_CATALOG));
        return;
      }

      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
        const entry = genMetaByCascade.get(payload.cascadeId);
        res.end(JSON.stringify({ generatorMetadata: Array.isArray(entry) ? entry : [] }));
        return;
      }

      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        createRequests.push(payload);
        if (typeof handlers.onCreateConversation === 'function') {
          handlers.onCreateConversation(req, res, payload, createRequests.length);
          return;
        }
        res.end(
          JSON.stringify({
            conversation: {
              id: `conv-surf-${createRequests.length}`,
              state: { runState: 'RUN_STATE_RUNNING' },
            },
          }),
        );
        return;
      }

      if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
        sendRequests.push(payload);
        if (typeof handlers.onSendUserCascadeMessage === 'function') {
          handlers.onSendUserCascadeMessage(req, res, payload, sendRequests.length);
          return;
        }
        res.end(JSON.stringify({ queued: true }));
        return;
      }

      if (req.url === '/product.v1.ConversationService/DeleteConversation') {
        deleteRequests.push(payload);
        if (typeof handlers.onDeleteConversation === 'function') {
          handlers.onDeleteConversation(req, res, payload);
          return;
        }
        res.end(JSON.stringify({}));
        return;
      }

      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        updateRequests.push(payload);
        if (typeof handlers.onUpdateConversation === 'function') {
          handlers.onUpdateConversation(req, res, payload);
          return;
        }
        res.end(JSON.stringify({}));
        return;
      }

      if (req.url === '/product.v1.ConversationService/GetConversation') {
        if (typeof handlers.onGetConversation === 'function') {
          handlers.onGetConversation(req, res, payload);
          return;
        }
        res.end(
          JSON.stringify({
            conversation: {
              id: payload.conversationId,
              metadata: { projectId: 'proj-surf-1' },
              state: { runState: 'RUN_STATE_RUNNING' },
            },
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end('{}');
    });
  });

  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const address = `127.0.0.1:${server.address().port}`;
      process.env.ANTIGRAVITY_LS_ADDRESS = address;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-surface-test';
      resetLsEndpointCache();
      t.after(() => new Promise((r) => server.close(r)));
      resolveListen({
        address,
        requests,
        createRequests,
        sendRequests,
        deleteRequests,
        updateRequests,
        genMetaByCascade,
      });
    });
  });
}

test('Issue #40 unit: WORKER_UPDATE_STEPS_AGENT_SPEC, buildSendUserCascadeMessagePayload cloning, and error classifiers', () => {
  assert.deepEqual(WORKER_UPDATE_STEPS_AGENT_SPEC, {
    builtinAgent: {
      defaultAgent: {
        surface: 'AGENT_SURFACE_CLI',
        isInteractive: true,
      },
    },
  });
  assert.equal(Object.isFrozen(WORKER_UPDATE_STEPS_AGENT_SPEC), true);

  // Default payload omits customAgentSpec
  const plainPayload = buildSendUserCascadeMessagePayload('conv-1', 'Plain message');
  assert.equal('customAgentSpec' in plainPayload, false);

  // Empty / falsy customAgentSpec is ignored
  const emptySpecPayload = buildSendUserCascadeMessagePayload('conv-1', 'Empty spec', {
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    customAgentSpec: {},
  });
  assert.equal('customAgentSpec' in emptySpecPayload, false);

  // P0/P1-2 & P2-R1 invariant: customAgentSpec omitted without concrete plannerConfig; MODEL_UNSPECIFIED never shadows usage.model or dedups custom models
  assert.equal(
    extractModelInfoFromGeneratorMetadata({
      generatorMetadata: [
        { chatModel: { model: 'MODEL_UNSPECIFIED', responseModel: 'gemini-4-neon-low' } },
      ],
    })?.modelEnum,
    '',
  );
  assert.equal(
    extractModelInfoFromGeneratorMetadata({
      generatorMetadata: [
        {
          chatModel: {
            model: 'MODEL_UNSPECIFIED',
            usage: { model: 'MODEL_PLACEHOLDER_M528' },
            modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
          },
        },
      ],
    })?.modelEnum,
    'MODEL_PLACEHOLDER_M528',
  );
  const unspecCatalog = {
    clientModelConfigs: [
      {
        label: 'Custom Alpha',
        modelId: 'custom/alpha',
        modelOrAlias: { model: 'MODEL_UNSPECIFIED' },
      },
      {
        label: 'Custom Beta',
        modelId: 'custom/beta',
        modelOrAlias: { model: 'MODEL_UNSPECIFIED' },
      },
    ],
    defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_UNSPECIFIED' } },
  };
  const unspecLookup = buildModelConfigLookup(unspecCatalog);
  assert.equal(unspecLookup.byEnum.has('MODEL_UNSPECIFIED'), false);
  const unspecModels = extractSelectableModels(unspecCatalog);
  assert.equal(unspecModels.length, 2);
  assert.deepEqual(
    unspecModels.map((m) => m.modelId),
    ['custom/alpha', 'custom/beta'],
  );
  assert.equal(unspecModels.every((m) => m.modelEnum === '' && !m.isDefault), true);
  for (const unsafePlanner of [
    null,
    [],
    { plannerConfig: [] },
    { plannerConfig: {} },
    { plannerConfig: { planModel: 123 } },
    { plannerConfig: { planModel: 'default' } },
    { plannerConfig: { planModel: 'gemini-pro' } },
    { plannerConfig: { planModel: 'gemini-flash' } },
    { plannerConfig: { planModel: 'gemini-flash-lite' } },
    { plannerConfig: { planModel: 'MODEL_UNSPECIFIED' } },
    { plannerConfig: { planModel: 'MODEL_GOOGLE_UNSPECIFIED' } },
    { plannerConfig: { planModel: 'GPT-5.3 \u00B7 Codex' } },
    { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M528', requestedModel: { model: 'flash' } } },
    { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M528', requestedModel: { model: 'gemini-flash' } } },
    { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M528', requestedModel: { alias: 'MODEL_ALIAS_AUTO' } } },
    { plannerConfig: { planModel: 'MODEL_UNSPECIFIED', requestedModel: { model: 'gemini-4-hydrogen-xhigh' } } },
  ]) {
    assert.equal(hasConcretePlannerConfig(unsafePlanner), false, `unsafe plannerConfig: ${JSON.stringify(unsafePlanner)}`);
  }

  for (const unsafeOpts of [
    { customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 'pro', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 'flash', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 'flash_lite', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 'inherit', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 'default', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 'gemini-pro', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 'gemini-flash', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 'gemini-flash-lite', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 'MODEL_UNSPECIFIED', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { modelEnum: 'MODEL_GOOGLE_UNSPECIFIED', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 123, customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: { bogus: 1 }, customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 'GPT-5.3 \u00B7 Codex', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { model: 'Gemini 4 Hydrogen (XHigh)', customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { modelOrAlias: { alias: 'MODEL_ALIAS_AUTO' }, customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { cascadeConfig: [], customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    { cascadeConfig: { plannerConfig: {} }, customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC },
    {
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M528', requestedModel: { model: 'flash' } } },
      customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
    },
    {
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M528', requestedModel: { alias: 'MODEL_ALIAS_AUTO' } } },
      customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
    },
  ]) {
    const guarded = buildSendUserCascadeMessagePayload('conv-1', 'Guarded turn', unsafeOpts);
    assert.equal(
      'customAgentSpec' in guarded,
      false,
      `customAgentSpec must be omitted without concrete plannerConfig (${JSON.stringify(unsafeOpts)})`,
    );
  }
  const manualPlannerPayload = buildSendUserCascadeMessagePayload('conv-1', 'Manual planner', {
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M528' } },
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
  });
  assert.equal(hasConcretePlannerConfig(manualPlannerPayload.cascadeConfig), true);
  assert.deepEqual(manualPlannerPayload.customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  const pureSlugSpecPayload = buildSendUserCascadeMessagePayload('conv-1', 'Pure slug spec', {
    model: 'OpenAI/o3-pro',
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
  });
  assert.equal(hasConcretePlannerConfig(pureSlugSpecPayload.cascadeConfig), true);
  assert.deepEqual(pureSlugSpecPayload.customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  // Explicit spec is deep-cloned alongside cascadeConfig & metadata
  const withSpec = buildSendUserCascadeMessagePayload('conv-1', 'Worker turn', {
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    metadata: { source: 'test' },
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
  });
  assert.deepEqual(withSpec.customAgentSpec, {
    builtinAgent: {
      defaultAgent: {
        surface: 'AGENT_SURFACE_CLI',
        isInteractive: true,
      },
    },
  });
  assert.deepEqual(withSpec.cascadeConfig, {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_M528',
      requestedModel: { model: 'MODEL_PLACEHOLDER_M528' },
    },
  });
  assert.deepEqual(withSpec.metadata, { source: 'test' });
  withSpec.customAgentSpec.builtinAgent.defaultAgent.surface = 'MUTATED';
  assert.equal(WORKER_UPDATE_STEPS_AGENT_SPEC.builtinAgent.defaultAgent.surface, 'AGENT_SURFACE_CLI');

  // Schema / field / invalid_argument / unimplemented rejections -> fail-open safe
  for (const msg of [
    'SendUserCascadeMessage failed (HTTP 400): unknown field "customAgentSpec"',
    'SendUserCascadeMessage failed (HTTP 400): jsonpb: cannot find field "builtinAgent"',
    'SendUserCascadeMessage failed (HTTP 500): proto: cannot unmarshal customAgentSpec',
    'SendUserCascadeMessage failed (HTTP 500): jsonpb: unknown field "customAgentSpec"',
    'SendUserCascadeMessage failed (HTTP 400): invalid_argument',
    'SendUserCascadeMessage failed (HTTP 400): {"code":"invalid_argument","message":"invalid_argument"}',
    'SendUserCascadeMessage failed (HTTP 400): {"code":"invalid_argument","message":"bad cascade option"}',
    'SendUserCascadeMessage failed (HTTP 400): invalid argument in request',
    'SendUserCascadeMessage failed (HTTP 422): schema validation failed',
    'SendUserCascadeMessage failed (HTTP 501): unimplemented',
    'SendUserCascadeMessage failed (HTTP 400): AGENT_SURFACE_CLI unrecognized enum',
  ]) {
    assert.equal(isCustomAgentSpecRejectionError(new Error(msg)), true, `expected retryable: ${msg}`);
  }

  // Timeouts, aborts, sockets, auth, 502/503/504, 404, runtime HTTP 500, and model/non-spec entity errors -> NEVER retry
  assert.equal(
    isCustomAgentSpecRejectionError(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })),
    false,
  );
  assert.equal(
    isCustomAgentSpecRejectionError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })),
    false,
  );
  assert.equal(
    isCustomAgentSpecRejectionError(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })),
    false,
  );
  assert.equal(
    isCustomAgentSpecRejectionError(Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' })),
    false,
  );
  for (const msg of [
    'SendUserCascadeMessage timed out after 10000ms',
    'SendUserCascadeMessage failed (HTTP 401): unauthenticated',
    'SendUserCascadeMessage failed (HTTP 403): permission_denied',
    'SendUserCascadeMessage failed (HTTP 404): 404 page not found',
    'SendUserCascadeMessage failed (HTTP 404): cascade not found',
    'SendUserCascadeMessage failed (HTTP 500): cascade dispatch failed',
    'SendUserCascadeMessage failed (HTTP 500): failed to load MCP tool schema',
    'SendUserCascadeMessage failed (HTTP 500): failed to unmarshal model response',
    'SendUserCascadeMessage failed (HTTP 500): defaultAgent execution error',
    'SendUserCascadeMessage failed (HTTP 500): {"code":"internal","message":"failed to load MCP tool schema"}',
    'SendUserCascadeMessage failed (HTTP 500): {"code":"internal","message":"failed to unmarshal model response"}',
    'SendUserCascadeMessage failed (HTTP 500): {"code":"internal","message":"defaultAgent execution error"}',
    'SendUserCascadeMessage failed (HTTP 504): {"code":"deadline_exceeded","message":"deadline_exceeded"}',
    'SendUserCascadeMessage failed (HTTP 499): {"code":"canceled","message":"canceled"}',
    'SendUserCascadeMessage failed (HTTP 499): {"code":"cancelled","message":"cancelled"}',
    'SendUserCascadeMessage failed (HTTP 409): {"code":"aborted","message":"aborted"}',
    'SendUserCascadeMessage failed (HTTP 503): {"code":"unavailable","message":"unavailable"}',
    'SendUserCascadeMessage failed (HTTP 429): {"code":"resource_exhausted","message":"resource_exhausted"}',
    'SendUserCascadeMessage failed (HTTP 502): bad gateway',
    'SendUserCascadeMessage failed (HTTP 503): service unavailable',
    'SendUserCascadeMessage failed (HTTP 400): failed_precondition: cascade already idle',
    'SendUserCascadeMessage failed (HTTP 400): {"code":"invalid_argument","message":"unknown model"}',
    'SendUserCascadeMessage failed (HTTP 400): {"code":"invalid_argument","message":"unrecognized enum MODEL_X for planModel"}',
    'SendUserCascadeMessage failed (HTTP 400): {"code":"invalid_argument","message":"model gemini-x is not supported"}',
    'SendUserCascadeMessage failed (HTTP 400): cascadeId is required',
  ]) {
    assert.equal(isCustomAgentSpecRejectionError(new Error(msg)), false, `must NOT retry: ${msg}`);
  }

  // Empty prompt & model classifiers (no Connect JSON cross-field pollution or word-boundary leaks)
  assert.equal(isExplicitEmptyPromptRejectionError(new Error('HTTP 400: prompt is required')), true);
  assert.equal(
    isExplicitEmptyPromptRejectionError(
      new Error('CreateConversation failed (HTTP 400): {"code":"invalid_argument","message":"prompt must be non-empty enumerated item"}'),
    ),
    true,
  );
  assert.equal(isExplicitEmptyPromptRejectionError(new Error('HTTP 400: invalid_argument')), false);
  assert.equal(isEmptyPromptRejectionError(new Error('HTTP 400: invalid_argument')), true);
  assert.equal(
    isEmptyPromptRejectionError(
      new Error('CreateConversation failed (HTTP 400): {"code":"invalid_argument","message":"prompt must be non-empty enumerated item"}'),
    ),
    true,
  );
  assert.equal(isEmptyPromptRejectionError(new Error('HTTP 400: invalid model')), false);
  assert.equal(isEmptyPromptRejectionError(new Error('HTTP 400: project not found')), false);
  assert.equal(isEmptyPromptRejectionError(new Error('HTTP 401: unauthenticated')), false);
  assert.equal(
    isModelRejectionError(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
    false,
  );
  assert.equal(
    isModelRejectionError(new Error('CreateConversation failed (HTTP 504): {"code":"deadline_exceeded","message":"deadline_exceeded"}')),
    false,
  );
});

test('Issue #40 initial dispatch & follow-up: CreateConversation(promptText:"") + SendUserCascadeMessage(AGENT_SURFACE_CLI) preserves all model modes', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-surface-disp-');
  const repoDir = join(tempRoot, 'repo-disp');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-surf-1';

  const ls = await startMockLs(t, {
    onCreateConversation: (req, res, payload, seq) => {
      if (payload.model === 'OpenAI/o3-pro') {
        res.statusCode = 400;
        res.end(JSON.stringify({ code: 'invalid_argument', message: 'invalid_argument: unknown model' }));
        return;
      }
      res.end(
        JSON.stringify({
          conversation: {
            id: `conv-surf-${seq}`,
            state: { runState: 'RUN_STATE_RUNNING' },
          },
        }),
      );
    },
  });

  ls.genMetaByCascade.set(coordId, [
    {
      stepIndices: [1],
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M534',
        responseModel: 'gemini-4-neon-low',
        modelDisplayName: 'Gemini 4 Neon (Low)',
      },
    },
  ]);

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: coordId,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] SurfaceDemo',
  };
  saveRegistry(reg);

  saveSettings({
    defaults: {
      worktreeModel: 'inherit',
      readOnlyModel: 'flash',
      reviewModel: 'claude-opus-4-6-thinking',
    },
  });

  // 1. Explicit concrete model -> empty CreateConversation + SendUserCascadeMessage(customAgentSpec + planModel)
  const thrExplicit = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Explicit Hydrogen dispatch',
    taskPrompt: 'Inspect lib/ls-client.mjs.',
    model: 'gemini-4-hydrogen-xhigh',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.at(-1).prompt, undefined);
  assert.equal(ls.createRequests.at(-1).model, 'gemini-4-hydrogen-xhigh');
  assert.equal(ls.sendRequests.at(-1).cascadeId, thrExplicit.conversationId);
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);
  assert.deepEqual(ls.sendRequests.at(-1).cascadeConfig, {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_M528',
      requestedModel: { model: 'MODEL_PLACEHOLDER_M528' },
    },
  });
  assert.equal(thrExplicit.model, 'gemini-4-hydrogen-xhigh');
  assert.equal(thrExplicit.modelDisplayName, 'Gemini 4 Hydrogen (XHigh)');

  // 2. ReadOnly Settings tier alias ("flash") with NO Flash model in SAMPLE_CATALOG -> safe direct CreateConversation(flash, fullPrompt), NO drift & NO SendUserCascadeMessage without plannerConfig
  const sendsBeforeTierFlash = ls.sendRequests.length;
  const thrTier = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Tier flash readonly',
    taskPrompt: 'Check config quickly.',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.at(-1).model, 'flash');
  assert.match(ls.createRequests.at(-1).prompt?.[0]?.text || '', /Check config quickly/);
  assert.equal(ls.sendRequests.length, sendsBeforeTierFlash);
  assert.equal(thrTier.model, 'flash');

  // 3. Worktree Settings "inherit" -> inherits Coordinator's Gemini 4 Neon (Low) cleanly
  const thrInherit = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Inherited worktree task',
    taskPrompt: 'Implement feature cleanly.',
    createWorktree: true,
  });
  assert.equal(ls.createRequests.at(-1).prompt, undefined);
  assert.equal(ls.createRequests.at(-1).model, 'gemini-4-neon-low');
  assert.deepEqual(ls.sendRequests.at(-1).cascadeConfig, {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_M534',
      requestedModel: { model: 'MODEL_PLACEHOLDER_M534' },
    },
  });
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);
  assert.equal(thrInherit.modelDisplayName, 'Gemini 4 Neon (Low)');

  // 4. Review threadType -> uses reviewModel + injects customAgentSpec
  const thrReview = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Review changes',
    taskPrompt: 'Review diff thoroughly.',
    threadType: 'review',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.at(-1).model, 'claude-opus-4-6-thinking');
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.planModel, 'MODEL_PLACEHOLDER_M401');
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);
  assert.equal(thrReview.modelDisplayName, 'Claude Opus 4.6 (Thinking)');

  // 5. CreateConversation rejecting pure slug -> StartCascade fallback carries BOTH requestedModel AND customAgentSpec
  const thrPureSlug = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Pure slug fallback',
    taskPrompt: 'Analyze architecture.',
    model: 'OpenAI/o3-pro',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.at(-2).model, 'OpenAI/o3-pro');
  assert.equal(ls.createRequests.at(-1).model, 'pro');
  assert.equal(ls.createRequests.at(-1).prompt, undefined);
  assert.deepEqual(ls.sendRequests.at(-1).cascadeConfig, {
    plannerConfig: {
      requestedModel: { model: 'OpenAI/o3-pro' },
    },
  });
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);
  assert.equal(thrPureSlug.model, 'OpenAI/o3-pro');

  // 6. Follow-up turns (both plain using saved modelEnum and explicit model-override) continue injecting customAgentSpec alongside concrete plannerConfig
  await sendThreadMessage({
    threadId: thrExplicit.threadId,
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up turn 2 without model switch',
  });
  assert.equal(ls.sendRequests.at(-1).cascadeId, thrExplicit.conversationId);
  assert.deepEqual(ls.sendRequests.at(-1).cascadeConfig, {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_M528',
      requestedModel: { model: 'MODEL_PLACEHOLDER_M528' },
    },
  });
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  await sendThreadMessage({
    threadId: thrExplicit.threadId,
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up turn 3 switching to Neon Low',
    model: 'gemini-4-neon-low',
  });
  assert.deepEqual(ls.sendRequests.at(-1).cascadeConfig, {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_M534',
      requestedModel: { model: 'MODEL_PLACEHOLDER_M534' },
    },
  });
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);
});

test('Issue #40 scope red line: Coordinator callbacks, decisions, batch archive, watchdog, and rebind NEVER inject customAgentSpec', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-surface-coord-');
  const repoDir = join(tempRoot, 'repo-coord-guard');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-hub-only';

  const agentLog = join(tempRoot, 'agentapi-coord.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentLog);

  const baseMs = Date.now();
  const staleMs = baseMs - 25 * 60_000;
  const staleIso = new Date(staleMs).toISOString();

  const ls = await startMockLs(t, {
    onGetConversation: (req, res, payload) => {
      const isRunningWorker =
        payload.conversationId === 'conv-worker-guard-1' ||
        payload.conversationId === 'conv-worker-guard-3';
      res.end(
        JSON.stringify({
          conversation: {
            id: payload.conversationId,
            metadata: { projectId: 'proj-surf-1' },
            state: {
              runState: isRunningWorker ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
              updateTime: staleIso,
            },
          },
        }),
      );
    },
  });

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: coordId,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] HubProtected',
  };
  reg.threads['thr-coord-guard-1'] = {
    threadId: 'thr-coord-guard-1',
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-worker-guard-1',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: '',
    title: 'Guard worker',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    createdAt: staleIso,
    updatedAt: staleIso,
  };
  saveRegistry(reg);

  const txDir = join(appDataDir, 'brain', 'conv-worker-guard-1', '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  writeFileSync(
    join(txDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: staleIso,
        content: 'Check repo',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(staleMs + 60_000).toISOString(),
        content: '### 线程总结\n- 检查完成',
      }),
    ].join('\n'),
    'utf8',
  );

  // 1. syncCompletionToCoordinator -> must NOT hit SendUserCascadeMessage with customAgentSpec
  const syncRes = await syncCompletionToCoordinator({
    threadId: 'thr-coord-guard-1',
    workspacePath: repoDir,
    coordinatorId: coordId,
    force: true,
  });
  assert.equal(syncRes.ok, true);
  assert.equal(ls.sendRequests.length, 0);

  // 2. executeDecisionAction (send_coordinator & custom_reply) -> zero SendUserCascadeMessage
  const dec = addDecision({
    workspacePath: repoDir,
    coordinatorId: coordId,
    threadId: 'thr-coord-guard-1',
    title: 'Confirm next step?',
  });
  const decRes = await executeDecisionAction({
    decisionId: dec.id,
    optionId: dec.options[0].id,
    workspacePath: repoDir,
    coordinatorId: coordId,
  });
  assert.equal(decRes.ok, true);
  assert.equal(ls.sendRequests.length, 0);

  // 3. requestBatchArchiveWorktreesToCoordinator -> create an archivable worktree thread and send batch archive
  const wtDir = join(tempRoot, '.worktrees', 'repo-coord-guard', 'thr-002-clean');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-002-clean', wtDir, 'main'], { cwd: repoDir });
  const reg2 = loadRegistry({ bypassCache: true });
  reg2.threads['thr-coord-guard-2'] = {
    threadId: 'thr-coord-guard-2',
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: 'conv-worker-guard-2',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtDir,
    branch: 'thread/thr-002-clean',
    baseRef: 'main',
    title: 'Clean merged worktree',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: '' },
  };
  saveRegistry(reg2);

  const batchRes = await requestBatchArchiveWorktreesToCoordinator({
    workspacePath: repoDir,
    coordinatorId: coordId,
    threadIds: ['thr-coord-guard-2'],
  });
  assert.equal(batchRes.ok, true);
  assert.equal(ls.sendRequests.length, 0);

  // 4. Watchdog patrol alert to Coordinator -> delivers via agentapi with deterministic virtual clock, zero SendUserCascadeMessage
  const txStaleDir = join(appDataDir, 'brain', 'conv-worker-guard-3', '.system_generated', 'logs');
  mkdirSync(txStaleDir, { recursive: true });
  const txStalePath = join(txStaleDir, 'transcript.jsonl');
  const txStaleBody = JSON.stringify({
    step_index: 0,
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: staleIso,
    content: 'Stalled worker task',
  });
  writeFileSync(txStalePath, txStaleBody, 'utf8');
  utimesSync(txStalePath, new Date(staleMs), new Date(staleMs));
  const reg3 = loadRegistry({ bypassCache: true });
  reg3.threads['thr-coord-guard-3'] = {
    threadId: 'thr-coord-guard-3',
    localId: 'thr-003',
    displayId: 'thr-003',
    conversationId: 'conv-worker-guard-3',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: '',
    title: 'Stalled guard worker',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: staleIso,
    updatedAt: staleIso,
  };
  saveRegistry(reg3);
  const wdRes = await triggerWatchdogPatrol({
    workspacePath: repoDir,
    workspaceKey: scopeKey,
    coordinatorId: coordId,
    deps: {
      now: () => baseMs,
      statTranscript: () => ({
        exists: true,
        size: Buffer.byteLength(txStaleBody, 'utf8'),
        mtimeMs: staleMs,
      }),
    },
  });
  assert.equal(wdRes.ok, true);
  assert.equal(wdRes.alertedCount, 1);
  assert.equal(ls.sendRequests.length, 0);

  // 5. createAndRebindCoordinator -> zero SendUserCascadeMessage
  const rebindRes = await createAndRebindCoordinator({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Fresh Hub',
  });
  assert.equal(rebindRes.ok, true);
  assert.equal(ls.sendRequests.length, 0);

  // 6. Direct sendUserCascadeMessage without customAgentSpec omits customAgentSpec
  await sendUserCascadeMessage(rebindRes.coordinatorId, 'Direct hub message');
  assert.equal(ls.sendRequests.length, 1);
  assert.equal('customAgentSpec' in ls.sendRequests[0], false);

  // 7. Defensive guard: if a thread record somehow pointed at an active Coordinator conversationId, sendThreadMessage must NOT inject CLI surface
  const reg4 = loadRegistry({ bypassCache: true });
  reg4.threads['thr-coord-guard-1'].coordinatorId = rebindRes.coordinatorId;
  reg4.threads['thr-coord-guard-1'].conversationId = rebindRes.coordinatorId;
  saveRegistry(reg4);
  await sendThreadMessage({
    threadId: 'thr-coord-guard-1',
    workspacePath: repoDir,
    coordinatorId: rebindRes.coordinatorId,
    message: 'Should never downgrade active coordinator',
  });
  assert.equal(ls.sendRequests.length, 2);
  assert.equal('customAgentSpec' in ls.sendRequests[1], false);
});

test('Issue #40 fail-open & anti-duplicate: strips customAgentSpec on schema/invalid_argument/unimplemented errors while never double-sending on timeouts/5xx', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-surface-failopen-');
  const repoDir = join(tempRoot, 'repo-failopen');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-failopen';

  let sendMode = 'reject_unknown_field';
  let timeoutHoldRes = null;
  const ls = await startMockLs(t, {
    onSendUserCascadeMessage: (req, res, payload) => {
      if (sendMode === 'reject_unknown_field' && payload.customAgentSpec) {
        res.statusCode = 400;
        res.end(JSON.stringify({ message: 'unknown field "customAgentSpec"' }));
        return;
      }
      if (sendMode === 'reject_unimplemented' && payload.customAgentSpec) {
        res.statusCode = 501;
        res.end(JSON.stringify({ code: 'unimplemented', message: 'unimplemented' }));
        return;
      }
      if (sendMode === 'reject_invalid_arg' && payload.customAgentSpec) {
        res.statusCode = 400;
        res.end(JSON.stringify({ code: 'invalid_argument', message: 'invalid_argument' }));
        return;
      }
      if (sendMode === 'timeout_hang') {
        // Hold response until client timeout triggers; verify only 1 request hits LS
        timeoutHoldRes = res;
        return;
      }
      if (sendMode === 'server_500') {
        res.statusCode = 500;
        res.end(JSON.stringify({ message: 'internal execution error' }));
        return;
      }
      res.end(JSON.stringify({ queued: true }));
    },
  });
  t.after(() => {
    try {
      timeoutHoldRes?.end?.();
    } catch {
      // Ignore cleanup
    }
  });

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: coordId,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] FailOpen',
  };
  saveRegistry(reg);

  // 1. dispatchThread initial turn: unknown field "customAgentSpec" -> retries cleanly without customAgentSpec and preserves model!
  sendMode = 'reject_unknown_field';
  const thr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Fail-open initial dispatch',
    taskPrompt: 'Test fail-open on old LS.',
    model: 'gemini-4-hydrogen-xhigh',
    createWorktree: false,
  });
  assert.equal(ls.sendRequests.length, 2);
  assert.deepEqual(ls.sendRequests[0].customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);
  assert.equal('customAgentSpec' in ls.sendRequests[1], false);
  assert.deepEqual(ls.sendRequests[1].cascadeConfig, {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_M528',
      requestedModel: { model: 'MODEL_PLACEHOLDER_M528' },
    },
  });

  // 2. sendThreadMessage plain follow-up: unimplemented -> strips customAgentSpec and succeeds via ConnectRPC (no agentapi needed)
  sendMode = 'reject_unimplemented';
  const beforeFollow = ls.sendRequests.length;
  const followRes = await sendThreadMessage({
    threadId: thr.threadId,
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Plain follow-up fail-open',
  });
  assert.equal(followRes.ok, true);
  assert.equal(ls.sendRequests.length, beforeFollow + 2);
  assert.ok(ls.sendRequests[beforeFollow].customAgentSpec);
  assert.equal('customAgentSpec' in ls.sendRequests[beforeFollow + 1], false);

  // 3. sendThreadMessage with model override: invalid_argument -> strips customAgentSpec and preserves model switch
  sendMode = 'reject_invalid_arg';
  const beforeSwitch = ls.sendRequests.length;
  const switchRes = await sendThreadMessage({
    threadId: thr.threadId,
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Switch model fail-open',
    model: 'gemini-4-neon-low',
  });
  assert.equal(switchRes.ok, true);
  assert.equal(ls.sendRequests.length, beforeSwitch + 2);
  assert.equal('customAgentSpec' in ls.sendRequests[beforeSwitch + 1], false);
  assert.equal(
    ls.sendRequests[beforeSwitch + 1].cascadeConfig?.plannerConfig?.planModel,
    'MODEL_PLACEHOLDER_M534',
  );

  // 4. Generic HTTP 500 during SendUserCascadeMessage -> MUST NOT retry (no duplicate send!) and dispatchThread deletes orphan conversation & rolls back worktree
  sendMode = 'server_500';
  const before500 = ls.sendRequests.length;
  ls.deleteRequests.length = 0;
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: coordId,
        title: '500 no double send',
        taskPrompt: 'Should fail cleanly without double message.',
        model: 'gemini-4-hydrogen-xhigh',
        createWorktree: true,
      }),
    /HTTP 500/,
  );
  assert.equal(ls.sendRequests.length, before500 + 1, 'HTTP 500 must NOT retry SendUserCascadeMessage');
  assert.equal(ls.deleteRequests.length, 1, 'Orphan empty conversation must be deleted on send failure');
  assert.equal(
    execFileSync('git', ['branch', '--list', 'thread/*'], { cwd: repoDir, encoding: 'utf8' }).trim(),
    '',
    'Fresh worktree branch must be rolled back on send failure',
  );

  // 5. Real network timeout on sendUserCascadeMessage -> MUST NOT retry (no duplicate send!)
  sendMode = 'timeout_hang';
  const beforeTimeout = ls.sendRequests.length;
  await assert.rejects(
    () =>
      sendUserCascadeMessage('conv-timeout-1', 'Do not double send on timeout', {
        modelEnum: 'MODEL_PLACEHOLDER_M528',
        customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
        timeoutMs: 120,
      }),
    /timed out/i,
  );
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);
  assert.equal(ls.sendRequests.length, beforeTimeout + 1, 'Timeout must NEVER retry SendUserCascadeMessage');
});

test('Issue #40 CreateConversation(promptText:"") rejection safely falls back to CreateConversation(promptText:fullPrompt) without orphans', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-surface-empty-fb-');
  const repoDir = join(tempRoot, 'repo-empty-fb');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-empty-fb';

  let createMode = 'explicit_empty_prompt_err';
  const ls = await startMockLs(t, {
    onCreateConversation: (req, res, payload, seq) => {
      if (createMode === 'auth_401') {
        res.statusCode = 401;
        res.end(JSON.stringify({ message: 'unauthenticated' }));
        return;
      }
      if (!payload.prompt || payload.prompt.length === 0) {
        res.statusCode = 400;
        if (createMode === 'explicit_empty_prompt_err') {
          res.end(JSON.stringify({ message: 'prompt is required when creating conversation' }));
          return;
        }
        res.end(JSON.stringify({ code: 'invalid_argument', message: 'invalid_argument' }));
        return;
      }
      res.end(
        JSON.stringify({
          conversation: {
            id: `conv-prompt-fb-${seq}`,
            state: { runState: 'RUN_STATE_RUNNING' },
          },
        }),
      );
    },
  });

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: coordId,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] EmptyFallback',
  };
  saveRegistry(reg);

  // 1. Explicit "prompt is required" on concrete model -> keeps exact concrete model and falls back to CreateConversation(promptText: fullPrompt) without sending duplicate SendUserCascadeMessage
  createMode = 'explicit_empty_prompt_err';
  const t1 = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Explicit empty prompt fallback',
    taskPrompt: 'Fallback keeping concrete model.',
    model: 'gemini-4-hydrogen-xhigh',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.length, 2);
  assert.equal(ls.createRequests[0].prompt, undefined);
  assert.equal(ls.createRequests[0].model, 'gemini-4-hydrogen-xhigh');
  assert.equal(ls.createRequests[1].model, 'gemini-4-hydrogen-xhigh');
  assert.match(ls.createRequests[1].prompt?.[0]?.text || '', /Fallback keeping concrete model/);
  assert.equal(ls.sendRequests.length, 0, 'Must NOT double-send via SendUserCascadeMessage after CreateConversation with prompt');
  assert.equal(t1.model, 'gemini-4-hydrogen-xhigh');

  // 2. Generic HTTP 400 invalid_argument on resolved tier alias ('pro') -> after createConversation's projectId retry, falls back cleanly to CreateConversation(pro, fullPrompt) with projectId intact
  createMode = 'generic_400_empty_prompt';
  const beforeTier = ls.createRequests.length;
  const t2 = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Tier empty prompt fallback',
    taskPrompt: 'Fallback with pro tier.',
    model: 'pro',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.length, beforeTier + 3);
  assert.equal(ls.createRequests.at(-1).projectId, 'proj-surf-1');
  assert.equal(ls.createRequests.at(-1).model, 'pro');
  assert.match(ls.createRequests.at(-1).prompt?.[0]?.text || '', /Fallback with pro tier/);
  assert.equal(ls.sendRequests.length, 0);
  assert.equal(t2.model, 'pro');

  // Unmatched tier alias ('flash' in SAMPLE_CATALOG) dispatches directly with fullPrompt in 1 CreateConversation call
  const beforeUnmatchedTier = ls.createRequests.length;
  const t2Flash = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Unmatched flash direct prompt',
    taskPrompt: 'Direct create with flash tier.',
    model: 'flash',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.length, beforeUnmatchedTier + 1);
  assert.equal(ls.createRequests.at(-1).projectId, 'proj-surf-1');
  assert.equal(ls.createRequests.at(-1).model, 'flash');
  assert.match(ls.createRequests.at(-1).prompt?.[0]?.text || '', /Direct create with flash tier/);
  assert.equal(ls.sendRequests.length, 0);
  assert.equal(t2Flash.model, 'flash');

  // 3. Generic HTTP 400 invalid_argument on concrete model (empty prompt unsupported even on 'pro') -> falls back to CreateConversation(concreteModel, fullPrompt)
  const beforeConc = ls.createRequests.length;
  const t3 = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Concrete generic empty prompt fallback',
    taskPrompt: 'Fallback after pro empty also failed.',
    model: 'gemini-4-neon-low',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.length, beforeConc + 4);
  assert.equal(ls.createRequests.at(-1).projectId, 'proj-surf-1');
  assert.equal(ls.createRequests.at(-1).model, 'gemini-4-neon-low');
  assert.match(ls.createRequests.at(-1).prompt?.[0]?.text || '', /Fallback after pro empty also failed/);
  assert.equal(ls.sendRequests.length, 0);
  assert.equal(t3.model, 'gemini-4-neon-low');

  // 4. HTTP 401 auth error -> MUST NOT fall back, rolls back worktree immediately
  createMode = 'auth_401';
  const beforeAuth = ls.createRequests.length;
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: coordId,
        title: 'Auth error no retry',
        taskPrompt: 'Must fail closed.',
        model: 'pro',
        createWorktree: true,
      }),
    /401|unauthenticated/,
  );
  assert.equal(ls.createRequests.length, beforeAuth + 1);
  assert.equal(
    execFileSync('git', ['branch', '--list', 'thread/*'], { cwd: repoDir, encoding: 'utf8' }).trim(),
    '',
  );
});

test('Issue #40 P1/P2 review regressions: initialRunState/duration when empty CreateConversation returns IDLE, pure-slug & catalog-timeout requestedModel, runtime HTTP 500/model/abort no-retry, deleteConversation archive fallback, and Connect JSON non-pollution', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-surface-p1p2-');
  const repoDir = join(tempRoot, 'repo-p1p2');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-p1p2';

  let catalogFailFirst = false;
  let catalogHits = 0;
  let onCatalogFetch = null;
  let createReturnsIdle = false;
  let createEmptyPromptMode = '';
  let sendBehavior = 'ok';
  let deleteFails = false;
  let timeoutHoldRes = null;

  const ls = await startMockLs(t, {
    onGetModelConfig: (req, res) => {
      catalogHits++;
      if (typeof onCatalogFetch === 'function') {
        onCatalogFetch();
      }
      if (catalogFailFirst && catalogHits === 1) {
        res.statusCode = 503;
        res.end(JSON.stringify({ message: 'temporary catalog timeout' }));
        return;
      }
      res.end(JSON.stringify(SAMPLE_CATALOG));
    },
    onCreateConversation: (req, res, payload, seq) => {
      if (createEmptyPromptMode === 'non_empty_enum_item' && (!payload.prompt || !payload.prompt.length)) {
        res.statusCode = 400;
        res.end(
          JSON.stringify({
            code: 'invalid_argument',
            message: 'prompt must be non-empty enumerated item',
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          conversation: {
            id: `conv-p1p2-${seq}`,
            state: { runState: createReturnsIdle ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' },
          },
        }),
      );
    },
    onSendUserCascadeMessage: (req, res, payload) => {
      if (sendBehavior === 'http_500_mcp_schema') {
        res.statusCode = 500;
        res.end(JSON.stringify({ code: 'internal', message: 'failed to load MCP tool schema' }));
        return;
      }
      if (sendBehavior === 'http_500_default_agent') {
        res.statusCode = 500;
        res.end(JSON.stringify({ message: 'defaultAgent execution error' }));
        return;
      }
      if (sendBehavior === 'http_400_plan_model_enum') {
        res.statusCode = 400;
        res.end(
          JSON.stringify({
            code: 'invalid_argument',
            message: 'unrecognized enum MODEL_X for planModel',
          }),
        );
        return;
      }
      if (sendBehavior === 'http_400_bad_cascade_option' && payload.customAgentSpec) {
        res.statusCode = 400;
        res.end(JSON.stringify({ code: 'invalid_argument', message: 'bad cascade option' }));
        return;
      }
      if (sendBehavior === 'http_504_deadline_exceeded') {
        res.statusCode = 504;
        res.end(JSON.stringify({ code: 'deadline_exceeded', message: 'deadline_exceeded' }));
        return;
      }
      if (sendBehavior === 'http_499_canceled') {
        res.statusCode = 499;
        res.end(JSON.stringify({ code: 'canceled', message: 'canceled' }));
        return;
      }
      if (sendBehavior === 'hang_for_abort') {
        timeoutHoldRes = res;
        return;
      }
      res.end(JSON.stringify({ queued: true }));
    },
    onDeleteConversation: (req, res) => {
      if (deleteFails) {
        res.statusCode = 500;
        res.end(JSON.stringify({ message: 'delete unavailable' }));
        return;
      }
      res.end(JSON.stringify({}));
    },
  });
  t.after(() => {
    try {
      timeoutHoldRes?.end?.();
    } catch {
      // Ignore cleanup
    }
  });

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: coordId,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] P1P2',
  };
  saveRegistry(reg);

  // 1. [P1-3] Empty CreateConversation returning RUN_STATE_IDLE still initializes initialRunState=RUN_STATE_RUNNING & active turn 1 duration
  createReturnsIdle = true;
  const thrIdleInit = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'IDLE empty create duration check',
    taskPrompt: 'Ensure duration starts turn 1 even when empty CreateConversation returns IDLE.',
    model: 'pro',
    createWorktree: false,
  });
  assert.equal(thrIdleInit.runState, 'RUN_STATE_RUNNING');
  assert.ok(thrIdleInit.duration?.activeRunStartedAt > 0, 'duration.activeRunStartedAt must be initialized (> 0)');
  assert.equal(thrIdleInit.duration?.turns, 1, 'duration.turns must equal 1 on initial dispatch');
  createReturnsIdle = false;

  // 2. [P2-1] Pure-slug accepted directly by CreateConversation (no fallback) STILL sends requestedModel on SendUserCascadeMessage
  const thrPureDirect = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Pure slug direct acceptance',
    taskPrompt: 'Check requestedModel preserved without CreateConversation fallback.',
    model: 'OpenAI/o3-pro',
    createWorktree: false,
  });
  assert.equal(thrPureDirect.model, 'OpenAI/o3-pro');
  assert.deepEqual(ls.sendRequests.at(-1).cascadeConfig, {
    plannerConfig: {
      requestedModel: { model: 'OpenAI/o3-pro' },
    },
  });
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  // 3. [P2-1] Catalog failure during dispatchThread still passes concrete model slug into SendUserCascadeMessage
  resetModelConfigCache();
  catalogFailFirst = true;
  catalogHits = 0;
  await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Catalog fail first dispatch',
    taskPrompt: 'Ensure model is still passed on initial SendUserCascadeMessage.',
    model: 'gemini-4-hydrogen-xhigh',
    createWorktree: false,
  });
  assert.deepEqual(ls.sendRequests.at(-1).cascadeConfig, {
    plannerConfig: {
      requestedModel: { model: 'gemini-4-hydrogen-xhigh' },
    },
  });
  catalogFailFirst = false;

  // 4. [P1-1 & P1-2] Runtime HTTP 500, planModel enum, and Connect deadline_exceeded/canceled NEVER retry; bad cascade option allows fail-open; delete failure triggers archive fallback [P2-2]
  for (const mode of [
    'http_500_mcp_schema',
    'http_500_default_agent',
    'http_400_plan_model_enum',
    'http_504_deadline_exceeded',
    'http_499_canceled',
  ]) {
    sendBehavior = mode;
    const beforeSendCount = ls.sendRequests.length;
    ls.deleteRequests.length = 0;
    ls.updateRequests.length = 0;
    deleteFails = mode === 'http_500_mcp_schema';
    await assert.rejects(
      () =>
        dispatchThread({
          workspacePath: repoDir,
          coordinatorId: coordId,
          title: `No retry ${mode}`,
          taskPrompt: 'Must fail after 1 attempt without double send.',
          model: 'gemini-4-hydrogen-xhigh',
          createWorktree: false,
        }),
    );
    assert.equal(ls.sendRequests.length, beforeSendCount + 1, `${mode} must execute strictly 1 SendUserCascadeMessage`);
    assert.equal(ls.deleteRequests.length, 1);
    if (deleteFails) {
      assert.equal(
        ls.updateRequests.some((u) => u.annotations?.archived === true),
        true,
        'When DeleteConversation fails, UpdateConversation({ archived: true }) fallback must run',
      );
    }
    deleteFails = false;
  }

  // "bad cascade option" with code=invalid_argument -> strips customAgentSpec and succeeds on retry
  sendBehavior = 'http_400_bad_cascade_option';
  const beforeBadCascade = ls.sendRequests.length;
  const thrBadOpt = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Bad cascade option fail-open',
    taskPrompt: 'Verify Connect JSON envelope does not block fail-open retry.',
    model: 'gemini-4-hydrogen-xhigh',
    createWorktree: false,
  });
  assert.ok(thrBadOpt.threadId);
  assert.equal(ls.sendRequests.length, beforeBadCascade + 2);
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);

  // 5. [P1-2 & P2-3] Connect JSON {"code":"invalid_argument","message":"prompt must be non-empty enumerated item"} preserves concrete model on empty-prompt fallback
  sendBehavior = 'ok';
  createEmptyPromptMode = 'non_empty_enum_item';
  const beforeEnumItem = ls.createRequests.length;
  const beforeSendsEnumItem = ls.sendRequests.length;
  const thrEnumItem = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Prompt non-empty enumerated item fallback',
    taskPrompt: 'Verify enumerated does not trigger model fallback.',
    model: 'gemini-4-hydrogen-xhigh',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.length, beforeEnumItem + 2);
  assert.equal(ls.createRequests.at(-1).model, 'gemini-4-hydrogen-xhigh');
  assert.equal(ls.sendRequests.length, beforeSendsEnumItem, 'Fallback CreateConversation with prompt must not send duplicate SendUserCascadeMessage');
  assert.equal(thrEnumItem.model, 'gemini-4-hydrogen-xhigh');

  // 6. [P2-2] sendThreadMessage reads fresh registry after async steps so concurrent coordinator binding is never injected with CLI surface
  createEmptyPromptMode = '';
  resetModelConfigCache();
  onCatalogFetch = () => {
    const r = loadRegistry({ bypassCache: true });
    r.coordinators[scopeKey].retiredCoordinatorIds = [
      ...(r.coordinators[scopeKey].retiredCoordinatorIds || []),
      thrIdleInit.conversationId,
    ];
    saveRegistry(r);
  };
  await sendThreadMessage({
    threadId: thrIdleInit.threadId,
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Check fresh registry guard during async model resolution',
    model: 'gemini-4-neon-low',
  });
  onCatalogFetch = null;
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
});

test('Issue #40 P0 runtime invariant: never send customAgentSpec without concrete plannerConfig across sendUserCascadeMessage, tier aliases, offline catalog, and legacy thread follow-ups', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-surface-p0-guard-');
  const repoDir = join(tempRoot, 'repo-p0-guard');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-p0-guard';

  const TIER_CATALOG = {
    clientModelConfigs: [
      {
        label: 'Gemini 4 Neon (High)',
        modelId: 'gemini-4-neon-high',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
        quotaInfo: { remainingFraction: 0.9 },
      },
      {
        label: 'Gemini 4 Hydrogen (XHigh)',
        modelId: 'gemini-4-hydrogen-xhigh',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_M528' },
        quotaInfo: { remainingFraction: 0.9 },
      },
      {
        label: 'Gemini 3.8 Flash (Medium)',
        modelId: 'gemini-3.8-flash-medium',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_M319' },
        quotaInfo: { remainingFraction: 0.9 },
      },
      {
        label: 'Gemini 3.8 Flash Lite (Standard)',
        modelId: 'gemini-3.8-flash-lite',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_M320' },
        quotaInfo: { remainingFraction: 0.9 },
      },
      {
        label: 'Claude Opus 4.6 (Thinking)',
        modelId: 'claude-opus-4-6-thinking',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_M401' },
        quotaInfo: { remainingFraction: 0.8 },
      },
      {
        label: 'OpenAI o3-pro',
        modelId: 'OpenAI/o3-pro',
      },
    ],
    defaultOverrideModelConfig: {
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
    },
  };

  let activeCatalog = TIER_CATALOG;
  let catalogOffline = false;
  let onFollowUpCatalogOrGen = null;
  const specWithoutPlannerViolations = [];

  const ls = await startMockLs(t, {
    onGetModelConfig: (req, res) => {
      if (typeof onFollowUpCatalogOrGen === 'function') {
        onFollowUpCatalogOrGen();
      }
      if (catalogOffline) {
        res.statusCode = 503;
        res.end(JSON.stringify({ message: 'catalog unavailable' }));
        return;
      }
      res.end(JSON.stringify(activeCatalog));
    },
    onSendUserCascadeMessage: (req, res, payload) => {
      if (payload.customAgentSpec && !hasConcretePlannerConfig(payload.cascadeConfig)) {
        // Real LS returns HTTP 200 then crashes asynchronously with "plan model not specified"
        specWithoutPlannerViolations.push(payload);
      }
      res.end(JSON.stringify({ queued: true }));
    },
  });

  // 1. Direct sendUserCascadeMessage strips customAgentSpec whenever no concrete plannerConfig can be constructed
  await sendUserCascadeMessage('conv-direct-p0', 'Plain customAgentSpec without model', {
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  await sendUserCascadeMessage('conv-direct-p0', 'Tier flash without enum', {
    model: 'flash',
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);

  await sendUserCascadeMessage('conv-direct-p0', 'Auto alias without concrete model', {
    modelOrAlias: { alias: 'MODEL_ALIAS_AUTO' },
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.requestedModel?.alias, 'MODEL_ALIAS_AUTO');

  await sendUserCascadeMessage('conv-direct-p0', 'Human label resolved online', {
    model: 'Gemini 3.8 Flash (Medium)',
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
  });
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.planModel, 'MODEL_PLACEHOLDER_M319');
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  resetModelConfigCache();
  catalogOffline = true;
  await sendUserCascadeMessage('conv-direct-p0', 'Human label offline strips spec safely', {
    model: 'Gemini 3.8 Flash (Medium)',
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // Setup coordinator & settings
  catalogOffline = false;
  resetModelConfigCache();
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: coordId,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] P0Guard',
  };
  saveRegistry(reg);

  // 2. Unambiguous tier catalog matches unlock update_steps WITH concrete plannerConfig and preserve thread.model
  saveSettings({
    defaults: {
      worktreeModel: 'inherit',
      readOnlyModel: 'flash',
      reviewModel: 'flash_lite',
    },
  });
  const thrFlash = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Resolved flash tier dispatch',
    taskPrompt: 'Inspect files with Flash.',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.at(-1).model, 'flash');
  assert.equal(ls.createRequests.at(-1).prompt, undefined);
  assert.equal(thrFlash.model, 'flash');
  assert.equal(thrFlash.modelEnum, 'MODEL_PLACEHOLDER_M319');
  assert.deepEqual(ls.sendRequests.at(-1).cascadeConfig, {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_M319',
      requestedModel: { model: 'MODEL_PLACEHOLDER_M319' },
    },
  });
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  const thrLite = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Resolved flash_lite tier dispatch',
    taskPrompt: 'Review small change.',
    threadType: 'review',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.at(-1).model, 'flash_lite');
  assert.equal(thrLite.model, 'flash_lite');
  assert.equal(thrLite.modelEnum, 'MODEL_PLACEHOLDER_M320');
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.planModel, 'MODEL_PLACEHOLDER_M320');
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  // Cold inherit fallback -> 'pro' -> resolves Neon High (isDefault) without changing createModelArg='pro'
  const thrColdInherit = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Cold inherit pro tier dispatch',
    taskPrompt: 'Worktree task with cold coordinator.',
    createWorktree: true,
  });
  assert.equal(ls.createRequests.at(-1).model, 'pro');
  assert.equal(thrColdInherit.model, 'pro');
  assert.equal(thrColdInherit.modelEnum, 'MODEL_PLACEHOLDER_M532');
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.planModel, 'MODEL_PLACEHOLDER_M532');
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  // 3. Ambiguous Flash variants (High + Low, no default/recommended) -> direct CreateConversation(flash, fullPrompt), NO drift
  resetModelConfigCache();
  activeCatalog = {
    clientModelConfigs: [
      {
        label: 'Gemini 3.8 Flash (High)',
        modelId: 'gemini-3.8-flash-high',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_M318' },
      },
      {
        label: 'Gemini 3.8 Flash (Low)',
        modelId: 'gemini-3.8-flash-low',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_M317' },
      },
    ],
  };
  const sendsBeforeAmbig = ls.sendRequests.length;
  const thrAmbigFlash = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Ambiguous flash avoids guessing',
    taskPrompt: 'Should use direct prompt without model drift.',
    model: 'flash',
    createWorktree: false,
  });
  assert.equal(ls.createRequests.at(-1).model, 'flash');
  assert.match(ls.createRequests.at(-1).prompt?.[0]?.text || '', /Should use direct prompt/);
  assert.equal(ls.sendRequests.length, sendsBeforeAmbig);
  assert.equal(thrAmbigFlash.model, 'flash');

  // Non-Gemini vendors with "Flash" or "-pro" (GLM-4.5-Flash / GPT-Flash / Qwen Flash / OpenAI o3-pro) -> pro/flash/flash_lite must NEVER drift to third-party models
  resetModelConfigCache();
  activeCatalog = {
    clientModelConfigs: [
      {
        label: 'GLM-4.5-Flash',
        modelId: 'glm-4.5-flash',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_GLM' },
      },
      {
        label: 'GLM-Flash-Lite',
        modelId: 'glm-flash-lite',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_GLMLITE' },
      },
      {
        label: 'GPT-Flash',
        modelId: 'gpt-flash',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_GPTF' },
      },
      {
        label: 'Qwen 3 Flash',
        modelId: 'qwen-3-flash',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_QWEN' },
      },
      {
        label: 'OpenAI o3-pro',
        modelId: 'OpenAI/o3-pro',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_O3PRO' },
        isDefault: true,
      },
    ],
    defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_O3PRO' } },
  };
  const sendsBeforeVendor = ls.sendRequests.length;
  for (const tier of ['flash', 'flash_lite', 'pro']) {
    await dispatchThread({
      workspacePath: repoDir,
      coordinatorId: coordId,
      title: `No Gemini ${tier} vendor guard`,
      taskPrompt: `Must not drift ${tier} to non-Gemini vendors.`,
      model: tier,
      createWorktree: false,
    });
    assert.match(ls.createRequests.at(-1).prompt?.[0]?.text || '', /Must not drift/);
  }
  // [P2-1] MODEL_ALIAS_* and *_UNSPECIFIED bypass empty-create directly into CreateConversation(fullPrompt)
  for (const rawUnsafeEnum of ['MODEL_ALIAS_AUTO', 'MODEL_UNSPECIFIED']) {
    await dispatchThread({
      workspacePath: repoDir,
      coordinatorId: coordId,
      title: `Guard ${rawUnsafeEnum}`,
      taskPrompt: `Direct create for ${rawUnsafeEnum}.`,
      model: rawUnsafeEnum,
      createWorktree: false,
    });
    assert.match(ls.createRequests.at(-1).prompt?.[0]?.text || '', /Direct create for/);
  }
  assert.equal(ls.sendRequests.length, sendsBeforeVendor);

  // Offline catalog across pro / flash / flash_lite / inherit -> direct CreateConversation, zero SendUserCascadeMessage
  resetModelConfigCache();
  catalogOffline = true;
  const sendsBeforeOffline = ls.sendRequests.length;
  for (const tierOrInherit of ['pro', 'flash', 'flash_lite', 'inherit']) {
    await dispatchThread({
      workspacePath: repoDir,
      coordinatorId: coordId,
      title: `Offline ${tierOrInherit}`,
      taskPrompt: `Safe offline dispatch for ${tierOrInherit}.`,
      model: tierOrInherit,
      createWorktree: false,
    });
    assert.match(ls.createRequests.at(-1).prompt?.[0]?.text || '', /Safe offline dispatch/);
  }
  assert.equal(ls.sendRequests.length, sendsBeforeOffline);

  // 4. Plain follow-up (sendThreadMessage without model override) across legacy thread variants
  catalogOffline = false;
  activeCatalog = TIER_CATALOG;
  resetModelConfigCache();
  const regLegacy = loadRegistry({ bypassCache: true });
  regLegacy.threads['thr-legacy-with-enum'] = {
    threadId: 'thr-legacy-with-enum',
    localId: 'thr-050',
    conversationId: 'conv-legacy-with-enum',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'pro',
    modelEnum: 'MODEL_PLACEHOLDER_M532',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  regLegacy.threads['thr-legacy-resolved-slug'] = {
    threadId: 'thr-legacy-resolved-slug',
    localId: 'thr-051',
    conversationId: 'conv-legacy-resolved-slug',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'flash',
    resolvedModel: 'gemini-3.8-flash-medium',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  regLegacy.threads['thr-legacy-genmeta-only'] = {
    threadId: 'thr-legacy-genmeta-only',
    localId: 'thr-052',
    conversationId: 'conv-legacy-genmeta-only',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'flash',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  regLegacy.threads['thr-legacy-empty'] = {
    threadId: 'thr-legacy-empty',
    localId: 'thr-053',
    conversationId: 'conv-legacy-empty',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'pro',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  regLegacy.threads['thr-legacy-coord-race'] = {
    threadId: 'thr-legacy-coord-race',
    localId: 'thr-054',
    conversationId: 'conv-legacy-coord-race',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'flash',
    resolvedModel: 'gemini-3.8-flash-medium',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  saveRegistry(regLegacy);

  ls.genMetaByCascade.set('conv-legacy-genmeta-only', [
    {
      stepIndices: [1],
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M319',
        responseModel: 'gemini-3.8-flash-medium',
        modelDisplayName: 'Gemini 3.8 Flash (Medium)',
      },
    },
  ]);

  // 4a. Saved modelEnum -> sends BOTH plannerConfig + customAgentSpec immediately without querying generator metadata
  const genCallsBefore4a = ls.requests.filter((r) =>
    r.url.endsWith('/GetCascadeTrajectoryGeneratorMetadata'),
  ).length;
  await sendThreadMessage({
    threadId: 'thr-legacy-with-enum',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up saved enum',
  });
  const genCallsAfter4a = ls.requests.filter((r) =>
    r.url.endsWith('/GetCascadeTrajectoryGeneratorMetadata'),
  ).length;
  assert.equal(genCallsAfter4a, genCallsBefore4a);
  assert.deepEqual(ls.sendRequests.at(-1).cascadeConfig, {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_M532',
      requestedModel: { model: 'MODEL_PLACEHOLDER_M532' },
    },
  });
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  // 4b. Legacy resolvedModel without modelEnum -> catalog resolves enum -> sends BOTH plannerConfig + customAgentSpec
  await sendThreadMessage({
    threadId: 'thr-legacy-resolved-slug',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up legacy resolved slug',
  });
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.planModel, 'MODEL_PLACEHOLDER_M319');
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);
  assert.equal(loadRegistry({ bypassCache: true }).threads['thr-legacy-resolved-slug'].modelEnum, 'MODEL_PLACEHOLDER_M319');

  // 4c. Legacy thread missing both modelEnum and resolvedModel -> GetCascadeTrajectoryGeneratorMetadata fallback
  await sendThreadMessage({
    threadId: 'thr-legacy-genmeta-only',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up legacy genmeta',
  });
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.planModel, 'MODEL_PLACEHOLDER_M319');
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);
  assert.equal(loadRegistry({ bypassCache: true }).threads['thr-legacy-genmeta-only'].modelEnum, 'MODEL_PLACEHOLDER_M319');

  // 4d. Completely empty legacy thread (no modelEnum, no genmeta) -> omits customAgentSpec safely without crashing
  const resEmptyLegacy = await sendThreadMessage({
    threadId: 'thr-legacy-empty',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up totally empty legacy thread',
  });
  assert.equal(resEmptyLegacy.ok, true);
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // 4e. Coordinator zero-contamination race on plain follow-up: bound mid-flight -> strips both customAgentSpec & cascadeConfig
  resetModelConfigCache();
  onFollowUpCatalogOrGen = () => {
    const r = loadRegistry({ bypassCache: true });
    r.coordinators[scopeKey].retiredCoordinatorIds = [
      ...(r.coordinators[scopeKey].retiredCoordinatorIds || []),
      'conv-legacy-coord-race',
    ];
    saveRegistry(r);
  };
  await sendThreadMessage({
    threadId: 'thr-legacy-coord-race',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Race becomes coordinator mid-lookup',
  });
  onFollowUpCatalogOrGen = null;
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // 4f. [P1-1] Switching from concrete modelEnum to pure slug 'OpenAI/o3-pro' clears stale modelEnum,
  // prevents saveRegistry disk resurrection, and never rolls back next plain follow-up to old enum
  const regPreSwitch = loadRegistry({ bypassCache: true });
  regPreSwitch.threads['thr-switch-to-slug'] = {
    threadId: 'thr-switch-to-slug',
    localId: 'thr-055',
    conversationId: 'conv-switch-to-slug',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'gemini-4-hydrogen-xhigh',
    resolvedModel: 'gemini-4-hydrogen-xhigh',
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  saveRegistry(regPreSwitch);

  const switchToSlugRes = await sendThreadMessage({
    threadId: 'thr-switch-to-slug',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Switch to pure slug OpenAI/o3-pro',
    model: 'OpenAI/o3-pro',
    modelDisplayName: 'OpenAI o3-pro',
  });
  assert.equal(switchToSlugRes.thread.modelEnum, '');
  assert.equal(switchToSlugRes.thread.resolvedModel, 'OpenAI/o3-pro');

  // Simulate stale disk snapshot race: saveRegistry must NOT resurrect diskT.modelEnum when resolvedModel diverged or pendingModelSwitch is set
  const staleDiskSnap = loadRegistry({ bypassCache: true });
  const inMemBeforeRace = loadRegistry({ bypassCache: true });
  staleDiskSnap.threads['thr-switch-to-slug'].modelEnum = 'MODEL_PLACEHOLDER_M528';
  staleDiskSnap.threads['thr-switch-to-slug'].resolvedModel = 'gemini-4-hydrogen-xhigh';
  saveRegistry(staleDiskSnap);
  saveRegistry(inMemBeforeRace);
  assert.equal(loadRegistry({ bypassCache: true }).threads['thr-switch-to-slug'].modelEnum, '');

  // Next plain follow-up immediately after switch -> MUST NOT roll back to MODEL_PLACEHOLDER_M528
  await sendThreadMessage({
    threadId: 'thr-switch-to-slug',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Plain follow-up after switching to OpenAI/o3-pro',
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // Even a corrupted pre-existing record with BOTH old modelEnum and new resolvedModel ('OpenAI/o3-pro') refuses stale enum
  const corruptReg = loadRegistry({ bypassCache: true });
  corruptReg.threads['thr-switch-to-slug'].pendingModelSwitch = undefined;
  corruptReg.threads['thr-switch-to-slug'].modelEnum = 'MODEL_PLACEHOLDER_M528';
  corruptReg.threads['thr-switch-to-slug'].resolvedModel = 'OpenAI/o3-pro';
  saveRegistry(corruptReg);
  await sendThreadMessage({
    threadId: 'thr-switch-to-slug',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Plain follow-up on inconsistent enum+resolvedModel',
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // 4g. [P2-2] Cross-restart zero-RPC extractTranscriptModel fallback unlocks update_steps when generatorMetadata is empty
  const txOnlyDir = join(appDataDir, 'brain', 'conv-legacy-tx-only', '.system_generated', 'logs');
  mkdirSync(txOnlyDir, { recursive: true });
  writeFileSync(
    join(txOnlyDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Check flash logs' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-3.8-flash-medium',
        content: '### 线程总结\nDone.',
      }),
    ].join('\n'),
    'utf8',
  );
  const txReg = loadRegistry({ bypassCache: true });
  txReg.threads['thr-legacy-tx-only'] = {
    threadId: 'thr-legacy-tx-only',
    localId: 'thr-056',
    conversationId: 'conv-legacy-tx-only',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'flash',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  saveRegistry(txReg);
  await sendThreadMessage({
    threadId: 'thr-legacy-tx-only',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up after LS restart with empty generatorMetadata',
  });
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.planModel, 'MODEL_PLACEHOLDER_M319');
  assert.deepEqual(ls.sendRequests.at(-1).customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  // 4h. [P1-R1] syncThreads() & getThreadMessages() persist modelEnum='' on enum-less switch and avoid stale cache pollution
  const r4h = loadRegistry({ bypassCache: true });
  r4h.threads['thr-sync-clear-1'] = {
    threadId: 'thr-sync-clear-1',
    localId: 'thr-057',
    conversationId: 'conv-sync-clear-1',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'gemini-4-hydrogen-xhigh',
    resolvedModel: 'gemini-4-hydrogen-xhigh',
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  };
  r4h.threads['thr-sync-clear-2'] = {
    threadId: 'thr-sync-clear-2',
    localId: 'thr-058',
    conversationId: 'conv-sync-clear-2',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'gemini-4-hydrogen-xhigh',
    resolvedModel: 'gemini-4-hydrogen-xhigh',
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  };
  saveRegistry(r4h);
  ls.genMetaByCascade.set('conv-sync-clear-1', [
    {
      stepIndices: [1, 2],
      chatModel: {
        model: 'MODEL_UNSPECIFIED',
        responseModel: 'OpenAI/o3-pro',
        modelDisplayName: 'OpenAI o3-pro',
      },
    },
  ]);
  ls.genMetaByCascade.set('conv-sync-clear-2', [
    {
      stepIndices: [1, 2],
      chatModel: {
        model: 'MODEL_UNSPECIFIED',
        responseModel: 'OpenAI/o3-pro',
        modelDisplayName: 'OpenAI o3-pro',
      },
    },
  ]);
  await syncThreads({ workspacePath: repoDir, forceLsCheck: true });
  const afterSync4h = loadRegistry({ bypassCache: true }).threads['thr-sync-clear-1'];
  assert.equal(afterSync4h.resolvedModel, 'OpenAI/o3-pro');
  assert.equal(afterSync4h.modelDisplayName, 'OpenAI o3-pro');
  assert.equal(afterSync4h.modelEnum, '');

  // Simulate stale threadModelCache vs diverged thread record on getThreadMessages -> cache debounce hit must NOT pull stale t.modelEnum
  const msg4h = await getThreadMessages({
    threadId: 'thr-sync-clear-2',
    workspacePath: repoDir,
    coordinatorId: coordId,
    lsSoftTimeoutMs: 1200,
  });
  assert.equal(msg4h.thread.resolvedModel, 'OpenAI/o3-pro');
  assert.equal(msg4h.thread.modelEnum, '');
  assert.equal(loadRegistry({ bypassCache: true }).threads['thr-sync-clear-2'].modelEnum, '');
  await sendThreadMessage({
    threadId: 'thr-sync-clear-2',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Plain follow-up after getThreadMessages cleared enum',
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // 4i. [P1-R1] Native sidebar switch updating only modelDisplayName from { resolvedModel:'', modelEnum:'MODEL_PLACEHOLDER_M319' }
  const r4i = loadRegistry({ bypassCache: true });
  r4i.threads['thr-display-switch-1'] = {
    threadId: 'thr-display-switch-1',
    localId: 'thr-059',
    conversationId: 'conv-display-switch-1',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'flash',
    resolvedModel: '',
    modelDisplayName: '',
    modelEnum: 'MODEL_PLACEHOLDER_M319',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  };
  saveRegistry(r4i);
  ls.genMetaByCascade.set('conv-display-switch-1', [
    {
      stepIndices: [1, 2],
      chatModel: {
        model: '',
        responseModel: '',
        modelDisplayName: 'OpenAI o3-pro',
      },
    },
  ]);
  await syncThreads({ workspacePath: repoDir, forceLsCheck: true });
  const afterSync4i = loadRegistry({ bypassCache: true }).threads['thr-display-switch-1'];
  assert.equal(afterSync4i.modelDisplayName, 'OpenAI o3-pro');
  assert.equal(afterSync4i.modelEnum, '');
  // Even if corrupted pre-sync state still had { resolvedModel:'', modelDisplayName:'OpenAI o3-pro', modelEnum:'MODEL_PLACEHOLDER_M319' }, never roll back to M319
  const r4iCorrupt = loadRegistry({ bypassCache: true });
  r4iCorrupt.threads['thr-display-switch-1'].modelEnum = 'MODEL_PLACEHOLDER_M319';
  saveRegistry(r4iCorrupt);
  await sendThreadMessage({
    threadId: 'thr-display-switch-1',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up after displayName-only native switch',
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // 4j. [P1-R1] Switching explicitly to pure MODEL_ALIAS_AUTO clears resolvedModel/modelEnum and prevents rollback on next plain follow-up
  const r4j = loadRegistry({ bypassCache: true });
  r4j.threads['thr-alias-switch'] = {
    threadId: 'thr-alias-switch',
    localId: 'thr-060',
    conversationId: 'conv-alias-switch',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'gemini-4-hydrogen-xhigh',
    resolvedModel: 'gemini-4-hydrogen-xhigh',
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  saveRegistry(r4j);
  const aliasRes = await sendThreadMessage({
    threadId: 'thr-alias-switch',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Switch to pure MODEL_ALIAS_AUTO',
    model: 'MODEL_ALIAS_AUTO',
  });
  assert.equal(aliasRes.thread.modelEnum, '');
  assert.equal(aliasRes.thread.resolvedModel, '');
  assert.equal(aliasRes.thread.pendingModelSwitch?.modelAlias, 'MODEL_ALIAS_AUTO');
  assert.equal(aliasRes.thread.pendingModelSwitch?.resolvedModel, '');
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.requestedModel?.alias, 'MODEL_ALIAS_AUTO');

  await sendThreadMessage({
    threadId: 'thr-alias-switch',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Plain follow-up after switching to MODEL_ALIAS_AUTO',
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // 5. Global P0 hard assertion: ZERO SendUserCascadeMessage calls carried customAgentSpec without concrete plannerConfig
  assert.equal(specWithoutPlannerViolations.length, 0);
});

test('Issue #40 P1-R2a & P1-R2b regressions: non-builtin displayName clearing, saveRegistry guard, and MODEL_ALIAS_AUTO expiration safety', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-p1-r2-');
  const repoDir = join(tempRoot, 'repo-p1-r2');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-p1-r2';

  let includeAutoInCatalog = true;
  const idleConversations = new Set([
    'conv-r2a-openai',
    'conv-r2a-custom',
    'conv-r2a-corrupt',
    'conv-r2b-in-catalog',
    'conv-r2b-out-catalog',
  ]);

  const ls = await startMockLs(t, {
    onGetModelConfig: (req, res) => {
      const clientModelConfigs = [
        ...SAMPLE_CATALOG.clientModelConfigs,
        ...(includeAutoInCatalog
          ? [{ label: 'Auto', modelOrAlias: { alias: 'MODEL_ALIAS_AUTO' } }]
          : []),
      ];
      res.end(
        JSON.stringify({
          ...SAMPLE_CATALOG,
          clientModelConfigs,
        }),
      );
    },
    onGetConversation: (req, res, payload) => {
      const isIdle = idleConversations.has(payload.conversationId);
      res.end(
        JSON.stringify({
          conversation: {
            id: payload.conversationId,
            metadata: { projectId: 'proj-surf-1' },
            state: { runState: isIdle ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' },
          },
        }),
      );
    },
  });

  const baseReg = loadRegistry({ bypassCache: true });
  baseReg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: coordId,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] P1-R2',
  };
  baseReg.threads['thr-r2a-openai'] = {
    threadId: 'thr-r2a-openai',
    localId: 'thr-070',
    displayId: 'thr-070',
    conversationId: 'conv-r2a-openai',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'gemini-4-hydrogen-xhigh',
    resolvedModel: 'gemini-4-hydrogen-xhigh',
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  baseReg.threads['thr-r2a-custom'] = {
    threadId: 'thr-r2a-custom',
    localId: 'thr-071',
    displayId: 'thr-071',
    conversationId: 'conv-r2a-custom',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'MODEL_PLACEHOLDER_M319',
    resolvedModel: 'MODEL_PLACEHOLDER_M319',
    modelDisplayName: 'Gemini 3.8 Flash (Medium)',
    modelEnum: 'MODEL_PLACEHOLDER_M319',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  baseReg.threads['thr-r2a-corrupt'] = {
    threadId: 'thr-r2a-corrupt',
    localId: 'thr-072',
    displayId: 'thr-072',
    conversationId: 'conv-r2a-corrupt',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'MODEL_PLACEHOLDER_M319',
    resolvedModel: 'MODEL_PLACEHOLDER_M319',
    modelDisplayName: 'Custom Alpha',
    modelEnum: 'MODEL_PLACEHOLDER_M319',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  baseReg.threads['thr-r2b-in-catalog'] = {
    threadId: 'thr-r2b-in-catalog',
    localId: 'thr-073',
    displayId: 'thr-073',
    conversationId: 'conv-r2b-in-catalog',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'gemini-4-hydrogen-xhigh',
    resolvedModel: 'gemini-4-hydrogen-xhigh',
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  baseReg.threads['thr-r2b-out-catalog'] = {
    threadId: 'thr-r2b-out-catalog',
    localId: 'thr-074',
    displayId: 'thr-074',
    conversationId: 'conv-r2b-out-catalog',
    coordinatorId: coordId,
    workspaceKey: scopeKey,
    projectId: 'proj-surf-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    model: 'gemini-4-hydrogen-xhigh',
    resolvedModel: 'gemini-4-hydrogen-xhigh',
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  saveRegistry(baseReg);

  // [P1-R2a] 1. saveRegistry() must NEVER resurrect stale diskT.resolvedModel / modelEnum when modelDisplayName diverged
  const clearedReg = loadRegistry({ bypassCache: true });
  clearedReg.threads['thr-r2a-openai'].modelDisplayName = 'OpenAI o3-pro';
  clearedReg.threads['thr-r2a-openai'].resolvedModel = '';
  clearedReg.threads['thr-r2a-openai'].modelEnum = '';
  saveRegistry(clearedReg);
  const afterSaveR2a = loadRegistry({ bypassCache: true }).threads['thr-r2a-openai'];
  assert.equal(afterSaveR2a.modelDisplayName, 'OpenAI o3-pro');
  assert.equal(afterSaveR2a.resolvedModel, '');
  assert.equal(afterSaveR2a.modelEnum, '');

  // Restore initial state and verify syncThreads() native displayName-only switch clears both resolvedModel and modelEnum
  saveRegistry(baseReg);
  ls.genMetaByCascade.set('conv-r2a-openai', [
    {
      stepIndices: [1],
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M528',
        responseModel: 'gemini-4-hydrogen-xhigh',
        modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
      },
    },
    {
      stepIndices: [2],
      chatModel: {
        model: '',
        responseModel: '',
        modelDisplayName: 'OpenAI o3-pro',
      },
    },
  ]);
  ls.genMetaByCascade.set('conv-r2a-custom', [
    {
      stepIndices: [1],
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M319',
        responseModel: '',
        modelDisplayName: 'Gemini 3.8 Flash (Medium)',
      },
    },
    {
      stepIndices: [2],
      chatModel: {
        model: '',
        responseModel: '',
        modelDisplayName: 'Custom Alpha',
      },
    },
  ]);

  await syncThreads({ workspacePath: repoDir, forceLsCheck: true });

  const afterSyncOpenAi = loadRegistry({ bypassCache: true }).threads['thr-r2a-openai'];
  assert.equal(afterSyncOpenAi.modelDisplayName, 'OpenAI o3-pro');
  assert.equal(afterSyncOpenAi.resolvedModel, '');
  assert.equal(afterSyncOpenAi.modelEnum, '');

  const afterSyncCustom = loadRegistry({ bypassCache: true }).threads['thr-r2a-custom'];
  assert.equal(afterSyncCustom.modelDisplayName, 'Custom Alpha');
  assert.equal(afterSyncCustom.resolvedModel, '');
  assert.equal(afterSyncCustom.modelEnum, '');

  // Follow-ups after both native switches must omit customAgentSpec & cascadeConfig (no fallback to Hydrogen / M319)
  await sendThreadMessage({
    threadId: 'thr-r2a-openai',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up after OpenAI o3-pro displayName-only switch',
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // [P1-R3b] Write Turn-1 MODEL_PLACEHOLDER_M319 into conv-r2a-custom transcript.jsonl while LS returns live enum-less Custom Alpha:
  // Step 4a must short-circuit null directly without falling back to Turn-1 transcript.jsonl slug
  const r2aTxDir = join(appDataDir, 'brain', 'conv-r2a-custom', '.system_generated', 'logs');
  mkdirSync(r2aTxDir, { recursive: true });
  const r2aTxPath = join(r2aTxDir, 'transcript.jsonl');
  writeFileSync(
    r2aTxPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>t1</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'MODEL_PLACEHOLDER_M319', content: 'done1' }),
    ].join('\n') + '\n',
    'utf8',
  );

  await sendThreadMessage({
    threadId: 'thr-r2a-custom',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up after Custom Alpha displayName-only switch (live Step 4a short-circuit)',
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // Also test Step 4b & offline resolveThreadModelInfo() when transcript.jsonl contains Turn-1 M319 + Turn-2 empty-model Custom Alpha
  writeFileSync(
    r2aTxPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>t1</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'MODEL_PLACEHOLDER_M319', content: 'done1' }),
      JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>t2</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        model: '',
        modelDisplayName: 'Custom Alpha',
        content: 'done2',
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  const savedLsAddrR3b = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  resetLsEndpointCache();
  await syncThreads({ workspacePath: repoDir, forceLsCheck: true });
  const offlineCustomSync = loadRegistry({ bypassCache: true }).threads['thr-r2a-custom'];
  assert.equal(offlineCustomSync.modelDisplayName, 'Custom Alpha');
  assert.equal(offlineCustomSync.resolvedModel, '');
  assert.equal(offlineCustomSync.modelEnum, '');

  process.env.ANTIGRAVITY_LS_ADDRESS = savedLsAddrR3b;
  resetLsEndpointCache();
  ls.genMetaByCascade.set('conv-r2a-custom', []);
  await sendThreadMessage({
    threadId: 'thr-r2a-custom',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up after Custom Alpha with empty genMeta + mixed transcript.jsonl (Step 4b)',
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // Even when a persisted record directly has conflicting placeholder resolvedModel alongside Custom Alpha displayName, displayName wins
  await sendThreadMessage({
    threadId: 'thr-r2a-corrupt',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Follow-up on conflicting displayName Custom Alpha vs M319',
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // [P1-R2b] 2a. In-catalog alias switch ('Auto' -> MODEL_ALIAS_AUTO), grace expiration in syncThreads(), and follow-up non-rollback
  includeAutoInCatalog = true;
  resetModelConfigCache();
  ls.genMetaByCascade.set('conv-r2b-in-catalog', [
    {
      stepIndices: [1],
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M528',
        responseModel: 'gemini-4-hydrogen-xhigh',
        modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
      },
    },
  ]);

  const inCatSwitch = await sendThreadMessage({
    threadId: 'thr-r2b-in-catalog',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Switch in-catalog to MODEL_ALIAS_AUTO',
    model: 'MODEL_ALIAS_AUTO',
  });
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.requestedModel?.alias, 'MODEL_ALIAS_AUTO');
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(inCatSwitch.thread.resolvedModel, '');
  assert.equal(inCatSwitch.thread.modelEnum, '');
  assert.equal(inCatSwitch.thread.modelAlias, 'MODEL_ALIAS_AUTO');
  assert.equal(inCatSwitch.thread.modelDisplayName, 'Auto');
  assert.notEqual(inCatSwitch.thread.modelDisplayName, 'Gemini Pro');
  assert.equal(inCatSwitch.thread.pendingModelSwitch?.modelAlias, 'MODEL_ALIAS_AUTO');

  // Also test composer-style modelOrAlias-only alias switch (in-catalog) -> identical non-polluting fields
  const composerAliasSwitch = await sendThreadMessage({
    threadId: 'thr-r2b-in-catalog',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Switch via modelOrAlias object',
    modelOrAlias: { alias: 'MODEL_ALIAS_AUTO' },
  });
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.requestedModel?.alias, 'MODEL_ALIAS_AUTO');
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(composerAliasSwitch.thread.resolvedModel, '');
  assert.equal(composerAliasSwitch.thread.modelEnum, '');
  assert.equal(composerAliasSwitch.thread.modelAlias, 'MODEL_ALIAS_AUTO');
  assert.equal(composerAliasSwitch.thread.modelDisplayName, 'Auto');

  // Age pendingModelSwitch past THREAD_PENDING_MODEL_IDLE_GRACE_MS (15s) while LS has RUN_STATE_IDLE and only Turn-1 metadata
  const r2bInAged = loadRegistry({ bypassCache: true });
  r2bInAged.threads['thr-r2b-in-catalog'].pendingModelSwitch.requestedAt = new Date(Date.now() - 25_000).toISOString();
  saveRegistry(r2bInAged);

  await syncThreads({ workspacePath: repoDir, forceLsCheck: true });
  const afterExpireInCat = loadRegistry({ bypassCache: true }).threads['thr-r2b-in-catalog'];
  assert.equal(afterExpireInCat.pendingModelSwitch, undefined);
  assert.equal(afterExpireInCat.resolvedModel, '');
  assert.equal(afterExpireInCat.modelEnum, '');
  assert.equal(afterExpireInCat.modelAlias, 'MODEL_ALIAS_AUTO');
  assert.equal(afterExpireInCat.modelSwitchBaselineGenCount, 1);
  assert.notEqual(afterExpireInCat.modelDisplayName, 'Gemini Pro');

  // [P1-R3a] First-paint getThreadMessages() (bypassDebounce) after pendingModelSwitch expiration must keep 'Auto' and NOT revert to Turn-1 Hydrogen
  const firstPaintInCat = await getThreadMessages({
    threadId: 'thr-r2b-in-catalog',
    workspacePath: repoDir,
    coordinatorId: coordId,
    lsSoftTimeoutMs: 1200,
  });
  assert.equal(firstPaintInCat.thread.resolvedModel, '');
  assert.equal(firstPaintInCat.thread.modelEnum, '');
  assert.equal(firstPaintInCat.thread.modelAlias, 'MODEL_ALIAS_AUTO');
  assert.equal(firstPaintInCat.thread.modelDisplayName, 'Auto');
  assert.equal(firstPaintInCat.thread.modelSwitchBaselineGenCount, 1);

  await sendThreadMessage({
    threadId: 'thr-r2b-in-catalog',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Plain follow-up after expired Auto switch + getThreadMessages',
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);

  // When Turn 2 eventually advances genMetaCount > baseline with only a different displayName, release watermark (-1) & clear modelAlias
  ls.genMetaByCascade.set('conv-r2b-in-catalog', [
    ...ls.genMetaByCascade.get('conv-r2b-in-catalog'),
    {
      stepIndices: [2],
      chatModel: {
        model: '',
        responseModel: '',
        modelDisplayName: 'Custom Next',
      },
    },
  ]);
  const r2bTurn2Clear = await getThreadMessages({
    threadId: 'thr-r2b-in-catalog',
    workspacePath: repoDir,
    coordinatorId: coordId,
    lsSoftTimeoutMs: 1200,
  });
  assert.equal(r2bTurn2Clear.thread.modelSwitchBaselineGenCount, -1);
  assert.equal(r2bTurn2Clear.thread.modelAlias, '');
  assert.equal(r2bTurn2Clear.thread.modelDisplayName, 'Custom Next');
  assert.equal(r2bTurn2Clear.thread.resolvedModel, '');
  assert.equal(r2bTurn2Clear.thread.modelEnum, '');

  // Explicitly verify saveRegistry() watermark immunity: -1 must NOT be backfilled to 1 from disk, while missing integer inherits disk watermark
  const wmDiskReg = loadRegistry({ bypassCache: true });
  wmDiskReg.threads['thr-r2b-in-catalog'].modelSwitchBaselineGenCount = 1;
  saveRegistry(wmDiskReg);
  const wmReleasedMem = loadRegistry({ bypassCache: true });
  wmReleasedMem.threads['thr-r2b-in-catalog'].modelSwitchBaselineGenCount = -1;
  saveRegistry(wmReleasedMem);
  assert.equal(loadRegistry({ bypassCache: true }).threads['thr-r2b-in-catalog'].modelSwitchBaselineGenCount, -1);
  const wmSetReg = loadRegistry({ bypassCache: true });
  wmSetReg.threads['thr-r2b-in-catalog'].modelSwitchBaselineGenCount = 1;
  saveRegistry(wmSetReg);
  const wmOmittedMem = loadRegistry({ bypassCache: true });
  delete wmOmittedMem.threads['thr-r2b-in-catalog'].modelSwitchBaselineGenCount;
  saveRegistry(wmOmittedMem);
  assert.equal(loadRegistry({ bypassCache: true }).threads['thr-r2b-in-catalog'].modelSwitchBaselineGenCount, 1);

  // [P1-R2b] 2b. Out-of-catalog MODEL_ALIAS_AUTO switch, grace expiration in syncThreads(), and follow-up non-rollback
  includeAutoInCatalog = false;
  resetModelConfigCache();
  ls.genMetaByCascade.set('conv-r2b-out-catalog', [
    {
      stepIndices: [1],
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M528',
        responseModel: 'gemini-4-hydrogen-xhigh',
        modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
      },
    },
  ]);

  const outCatSwitch = await sendThreadMessage({
    threadId: 'thr-r2b-out-catalog',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Switch out-of-catalog to MODEL_ALIAS_AUTO',
    model: 'MODEL_ALIAS_AUTO',
  });
  assert.equal(ls.sendRequests.at(-1).cascadeConfig?.plannerConfig?.requestedModel?.alias, 'MODEL_ALIAS_AUTO');
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(outCatSwitch.thread.resolvedModel, '');
  assert.equal(outCatSwitch.thread.modelEnum, '');
  assert.equal(outCatSwitch.thread.modelAlias, 'MODEL_ALIAS_AUTO');
  assert.notEqual(outCatSwitch.thread.modelDisplayName, 'Gemini Pro');
  assert.equal(outCatSwitch.thread.pendingModelSwitch?.modelAlias, 'MODEL_ALIAS_AUTO');

  const r2bOutAged = loadRegistry({ bypassCache: true });
  r2bOutAged.threads['thr-r2b-out-catalog'].pendingModelSwitch.requestedAt = new Date(Date.now() - 25_000).toISOString();
  saveRegistry(r2bOutAged);

  await syncThreads({ workspacePath: repoDir, forceLsCheck: true });
  const afterExpireOutCat = loadRegistry({ bypassCache: true }).threads['thr-r2b-out-catalog'];
  assert.equal(afterExpireOutCat.pendingModelSwitch, undefined);
  assert.equal(afterExpireOutCat.resolvedModel, '');
  assert.equal(afterExpireOutCat.modelEnum, '');
  assert.equal(afterExpireOutCat.modelAlias, 'MODEL_ALIAS_AUTO');
  assert.equal(afterExpireOutCat.modelSwitchBaselineGenCount, 1);
  assert.notEqual(afterExpireOutCat.modelDisplayName, 'Gemini Pro');

  const firstPaintOutCat = await getThreadMessages({
    threadId: 'thr-r2b-out-catalog',
    workspacePath: repoDir,
    coordinatorId: coordId,
    lsSoftTimeoutMs: 1200,
  });
  assert.equal(firstPaintOutCat.thread.resolvedModel, '');
  assert.equal(firstPaintOutCat.thread.modelEnum, '');
  assert.equal(firstPaintOutCat.thread.modelAlias, 'MODEL_ALIAS_AUTO');
  assert.notEqual(firstPaintOutCat.thread.modelDisplayName, 'Gemini Pro');
  assert.equal(firstPaintOutCat.thread.modelSwitchBaselineGenCount, 1);

  await sendThreadMessage({
    threadId: 'thr-r2b-out-catalog',
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Plain follow-up after expired out-of-catalog MODEL_ALIAS_AUTO switch + getThreadMessages',
  });
  assert.equal('customAgentSpec' in ls.sendRequests.at(-1), false);
  assert.equal(ls.sendRequests.at(-1).cascadeConfig, undefined);
});

test('Issue #40 static & hygiene invariants: API rev 21, DIRECTIVE_VERSION 20, LF line endings, and zero U+00B7', () => {
  const mainMjs = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs'), 'utf8');
  const hookMjs = readFileSync(join(REPO_ROOT, 'scripts', 'hook-handler.mjs'), 'utf8');
  assert.match(mainMjs, /const\s+SERVER_API_REVISION\s*=\s*21\s*;/);
  assert.match(hookMjs, /const\s+DIRECTIVE_VERSION\s*=\s*20\s*;/);

  for (const rel of [
    'lib/ls-client.mjs',
    'lib/store.mjs',
    'tests/model-switcher.test.mjs',
    'tests/review-model.test.mjs',
    'tests/worker-update-steps-surface.test.mjs',
  ]) {
    const raw = readFileSync(join(REPO_ROOT, rel));
    assert.equal(raw.includes(Buffer.from('\r')), false, `${rel} must use strict LF line endings`);
    if (rel !== 'tests/review-model.test.mjs' && rel !== 'tests/model-switcher.test.mjs') {
      assert.equal(raw.toString('utf8').includes('\u00B7'), false, `${rel} must not contain U+00B7 middle dot`);
    }
  }
});

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  WORKER_UPDATE_STEPS_AGENT_SPEC,
  buildSendUserCascadeMessagePayload,
  extractSelectableModels,
  getCascadeModelCatalog,
  getSelectableModels,
  resetModelConfigCache,
  sendUserCascadeMessage,
} from '../lib/ls-client.mjs';
import {
  dispatchThread,
  getThreadMessages,
  loadRegistry,
  saveRegistry,
  sendThreadMessage,
  syncThreads,
} from '../lib/store.mjs';

function createTempEnv(t, prefix = 'pt-sw-') {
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
  resetModelConfigCache();

  t.after(() => {
    resetModelConfigCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function writeMockAgentApiScript(dir, name, jsBody) {
  const jsPath = join(dir, `${name}.mjs`);
  writeFileSync(jsPath, jsBody, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = join(dir, name);
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
  chmodSync(shPath, 0o755);
  return shPath;
}

const SAMPLE_MODEL_CONFIG_DATA = {
  clientModelConfigs: [
    {
      label: 'Disabled Model',
      disabled: true,
      modelId: 'disabled-model',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_DISABLED' },
    },
    {
      label: 'Gemini 4 Hydrogen (Low)',
      modelId: 'gemini-4-hydrogen-low',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M527' },
      tagTitle: 'New',
      quotaInfo: { remainingFraction: 0.9, resetTime: '2026-11-27T12:00:00Z' },
    },
    {
      label: 'Gemini 4 Hydrogen (XHigh)',
      modelId: 'gemini-4-hydrogen-xhigh',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M528' },
      tagTitle: 'New',
      quotaInfo: { remainingFraction: 0.9, resetTime: '2026-11-27T12:00:00Z' },
    },
    {
      label: 'Gemini 4 Neon (High)',
      modelId: 'gemini-4-neon-high',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
      tagTitle: 'New',
      tagDescription: 'For deep reasoning',
      quotaInfo: { remainingFraction: 0.96, resetTime: '2026-11-27T12:10:00Z' },
    },
    {
      label: 'Gemini 4 Neon (Low)',
      modelId: 'gemini-4-neon-low',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M534' },
      tagTitle: 'New',
      quotaInfo: { remainingFraction: 0.96, resetTime: '2026-11-27T12:10:00Z' },
    },
    {
      label: 'Gemini 3.8 Flash (Medium)',
      modelId: 'gemini-3.8-flash-medium',
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M319' },
      tagTitle: 'Leaving Soon',
      quotaInfo: { remainingFraction: 0.5, resetTime: '2026-11-27T12:10:00Z' },
    },
    {
      label: 'GPT-OSS 120B (Medium)',
      modelId: 'gpt-oss-120b-medium',
      modelOrAlias: { model: 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM' },
      tagTitle: 'Notice',
      quotaInfo: { remainingFraction: 1, resetTime: '2026-11-27T14:51:06Z' },
    },
  ],
  clientModelSorts: [
    {
      name: 'Recommended',
      groups: [
        {
          modelLabels: [
            'Gemini 4 Neon (High)',
            'Gemini 4 Neon (Low)',
            'Gemini 4 Hydrogen (XHigh)',
            'Gemini 4 Hydrogen (Low)',
            'Gemini 3.8 Flash (Medium)',
            'GPT-OSS 120B (Medium)',
          ],
        },
      ],
    },
  ],
  defaultOverrideModelConfig: {
    modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
  },
  groupedModels: {
    'gemini-4-neon': {
      displayName: 'Gemini 4 Neon',
      supportedThinkingLevels: [
        { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
        { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
      ],
    },
    'gemini-4-hydrogen': {
      displayName: 'Gemini 4 Hydrogen',
      supportedThinkingLevels: [
        { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
        { thinkingSuffix: 'xhigh', thinkingDisplayName: 'Extra High' },
      ],
    },
  },
};

test('extractSelectableModels orders by clientModelSorts, filters disabled, preserves effort variants, tags, quota, and isDefault', () => {
  const models = extractSelectableModels(SAMPLE_MODEL_CONFIG_DATA);
  assert.equal(models.length, 6);
  assert.deepEqual(
    models.map((m) => m.label),
    [
      'Gemini 4 Neon (High)',
      'Gemini 4 Neon (Low)',
      'Gemini 4 Hydrogen (XHigh)',
      'Gemini 4 Hydrogen (Low)',
      'Gemini 3.8 Flash (Medium)',
      'GPT-OSS 120B (Medium)',
    ],
  );

  const neonHigh = models[0];
  assert.equal(neonHigh.id, 'gemini-4-neon-high');
  assert.equal(neonHigh.modelId, 'gemini-4-neon-high');
  assert.equal(neonHigh.modelEnum, 'MODEL_PLACEHOLDER_M532');
  assert.deepEqual(neonHigh.modelOrAlias, { model: 'MODEL_PLACEHOLDER_M532' });
  assert.equal(neonHigh.isDefault, true);
  assert.equal(neonHigh.tagTitle, 'New');
  assert.equal(neonHigh.quotaInfo?.remainingFraction, 0.96);
  assert.equal(neonHigh.familyId, 'gemini-4-neon');
  assert.equal(neonHigh.familyName, 'Gemini 4 Neon');

  const hydrogenXHigh = models[2];
  assert.equal(hydrogenXHigh.isDefault, false);
  assert.equal(hydrogenXHigh.thinkingLevel, 'Extra High');
  assert.equal(hydrogenXHigh.familyId, 'gemini-4-hydrogen');

  // When clientModelSorts is absent, groupedModels groups family variants cleanly
  const noSort = extractSelectableModels({
    clientModelConfigs: SAMPLE_MODEL_CONFIG_DATA.clientModelConfigs,
    groupedModels: SAMPLE_MODEL_CONFIG_DATA.groupedModels,
  });
  assert.deepEqual(
    noSort.map((m) => m.label),
    [
      'Gemini 4 Hydrogen (Low)',
      'Gemini 4 Hydrogen (XHigh)',
      'Gemini 4 Neon (Low)',
      'Gemini 4 Neon (High)',
      'Gemini 3.8 Flash (Medium)',
      'GPT-OSS 120B (Medium)',
    ],
  );
});

test('buildSendUserCascadeMessagePayload & sendUserCascadeMessage wire cascadeConfig.plannerConfig and resolve model slugs', async (t) => {
  const payloadDirect = buildSendUserCascadeMessagePayload('conv-123', 'Hello world', {
    modelEnum: 'MODEL_PLACEHOLDER_M532',
  });
  assert.deepEqual(payloadDirect, {
    cascadeId: 'conv-123',
    items: [{ text: 'Hello world' }],
    cascadeConfig: {
      plannerConfig: {
        planModel: 'MODEL_PLACEHOLDER_M532',
        requestedModel: { model: 'MODEL_PLACEHOLDER_M532' },
      },
    },
  });

  const payloadAlias = buildSendUserCascadeMessagePayload('conv-123', 'Use auto', {
    modelOrAlias: { alias: 'MODEL_ALIAS_AUTO' },
  });
  assert.deepEqual(payloadAlias, {
    cascadeId: 'conv-123',
    items: [{ text: 'Use auto' }],
    cascadeConfig: {
      plannerConfig: {
        requestedModel: { alias: 'MODEL_ALIAS_AUTO' },
      },
    },
  });

  createTempEnv(t, 'pt-sw-rpc-');
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      requests.push({
        url: req.url,
        headers: req.headers,
        body: body ? JSON.parse(body) : {},
      });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        res.end(JSON.stringify(SAMPLE_MODEL_CONFIG_DATA));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
        res.end(JSON.stringify({ queued: true }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-abc';
  t.after(() => new Promise((r) => server.close(r)));

  const catalog = await getCascadeModelCatalog();
  assert.equal(catalog.ok, true);
  assert.equal(catalog.models.length, 6);
  assert.equal(catalog.defaultModel?.modelEnum, 'MODEL_PLACEHOLDER_M532');

  // Calling getSelectableModels again uses cache (only 1 GetCascadeModelConfigData call)
  const cachedModels = await getSelectableModels();
  assert.equal(cachedModels.length, 6);
  assert.equal(
    requests.filter((r) => r.url.endsWith('/GetCascadeModelConfigData')).length,
    1,
  );

  // Passing concrete modelId slug resolves via catalog to planModel + requestedModel
  await sendUserCascadeMessage('conv-abc', 'Switch to Hydrogen XHigh', {
    model: 'gemini-4-hydrogen-xhigh',
  });

  const sendReq = requests.find((r) => r.url.endsWith('/SendUserCascadeMessage'));
  assert.ok(sendReq);
  assert.equal(sendReq.headers['connect-protocol-version'], '1');
  assert.equal(sendReq.headers['x-codeium-csrf-token'], 'csrf-abc');
  assert.deepEqual(sendReq.body, {
    cascadeId: 'conv-abc',
    items: [{ text: 'Switch to Hydrogen XHigh' }],
    cascadeConfig: {
      plannerConfig: {
        planModel: 'MODEL_PLACEHOLDER_M528',
        requestedModel: { model: 'MODEL_PLACEHOLDER_M528' },
      },
    },
  });
});

test('sendThreadMessage routes model switches through SendUserCascadeMessage, survives polls, and falls back when un-overridden', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-sw-store-');

  let mockState = {
    runState: 'RUN_STATE_IDLE',
    updateTime: '2026-11-27T09:00:00Z',
    generatorMetadata: [
      {
        stepIndices: [1, 2],
        chatModel: {
          model: 'MODEL_PLACEHOLDER_M528',
          responseModel: 'gemini-4-hydrogen-tiered-xhigh',
          modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
        },
      },
    ],
    cascadeSendPayloads: [],
    createRequests: [],
    rejectCreateConcreteModel: false,
  };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        res.end(JSON.stringify(SAMPLE_MODEL_CONFIG_DATA));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
        res.end(JSON.stringify({ generatorMetadata: mockState.generatorMetadata }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
        mockState.cascadeSendPayloads.push(payload);
        mockState.runState = 'RUN_STATE_RUNNING';
        mockState.updateTime = '2026-11-27T09:01:00Z';
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.end(
          JSON.stringify({
            conversation: {
              id: payload.conversationId,
              state: { runState: mockState.runState, updateTime: mockState.updateTime },
            },
          }),
        );
        return;
      }
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        mockState.createRequests.push(payload);
        if (mockState.rejectCreateConcreteModel && payload.model && payload.model !== 'pro') {
          res.statusCode = 400;
          res.end(JSON.stringify({ message: `invalid model: ${payload.model}` }));
          return;
        }
        res.end(
          JSON.stringify({
            conversation: {
              id: `conv-created-${mockState.createRequests.length}`,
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
      res.statusCode = 404;
      res.end('{}');
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-store';
  t.after(() => new Promise((r) => server.close(r)));

  const agentSendLog = join(tempRoot, 'agentapi-sends.jsonl');
  const mockExe = writeMockAgentApiScript(
    tempRoot,
    'agentapi',
    `import { appendFileSync } from 'node:fs';
     appendFileSync(${JSON.stringify(agentSendLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
     process.stdout.write(JSON.stringify({ response: { sendMessage: { ok: true } } }));`,
  );
  process.env.ANTIGRAVITY_AGENTAPI_EXE = mockExe;

  const reg = loadRegistry();
  reg.coordinators['__swtest__'] = {
    key: '__swtest__',
    conversationId: 'conv-coord-sw',
    workspacePath: '',
    title: '[Coordinator] SwTest',
  };
  reg.threads['thr-101'] = {
    threadId: 'thr-101',
    conversationId: 'conv-thr-101',
    coordinatorId: 'conv-coord-sw',
    workspaceKey: '__swtest__',
    title: 'Switch test',
    model: 'pro',
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    resolvedModel: 'gemini-4-hydrogen-tiered-xhigh',
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: '2026-11-27T09:00:00Z',
    updatedAt: '2026-11-27T09:00:00Z',
  };
  saveRegistry(reg);

  // 1. Send with model override uses SendUserCascadeMessage with planModel/requestedModel
  const swRes = await sendThreadMessage({
    threadId: 'thr-101',
    message: 'Continue with Neon High',
    model: 'gemini-4-neon-high',
    modelDisplayName: 'Gemini 4 Neon (High)',
  });
  assert.equal(swRes.ok, true);
  assert.equal(swRes.thread.modelDisplayName, 'Gemini 4 Neon (High)');
  assert.equal(swRes.thread.resolvedModel, 'gemini-4-neon-high');
  assert.equal(swRes.thread.modelEnum, 'MODEL_PLACEHOLDER_M532');
  assert.equal(swRes.thread.model, 'pro'); // preserves original dispatch field
  assert.equal(mockState.cascadeSendPayloads.length, 1);
  assert.deepEqual(mockState.cascadeSendPayloads[0].cascadeConfig, {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_M532',
      requestedModel: { model: 'MODEL_PLACEHOLDER_M532' },
    },
  });

  // 2. Subsequent getThreadMessages() poll BEFORE new generatorMetadata arrives keeps switched model
  const pollBeforeGen = await getThreadMessages({ threadId: 'thr-101' });
  assert.equal(pollBeforeGen.thread.modelDisplayName, 'Gemini 4 Neon (High)');
  assert.equal(pollBeforeGen.thread.resolvedModel, 'gemini-4-neon-high');

  // 3. Once LS appends new generatorMetadata for turn 2, pendingModelSwitch clears and LS rules
  mockState.generatorMetadata.push({
    stepIndices: [3, 4],
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M532',
      responseModel: 'gemini-4-neon-tiered-high',
      modelDisplayName: 'Gemini 4 Neon (High)',
    },
  });
  mockState.runState = 'RUN_STATE_IDLE';
  mockState.updateTime = '2026-11-27T09:01:30Z';
  const pollAfterGen = await getThreadMessages({ threadId: 'thr-101' });
  assert.equal(pollAfterGen.thread.modelDisplayName, 'Gemini 4 Neon (High)');
  assert.equal(pollAfterGen.thread.pendingModelSwitch, undefined);

  // 4. Tier alias rejected for mid-thread switch
  await assert.rejects(
    () => sendThreadMessage({ threadId: 'thr-101', message: 'Bad switch', model: 'flash' }),
    /tier alias/i,
  );

  // 5. Un-overridden Worker follow-up uses SendUserCascadeMessage (no agentapi spawn),
  // carrying saved concrete plannerConfig alongside WORKER_UPDATE_STEPS_AGENT_SPEC without mutating model
  const followUpRes = await sendThreadMessage({ threadId: 'thr-101', message: 'Normal follow-up' });
  assert.equal(mockState.cascadeSendPayloads.length, 2);
  assert.deepEqual(mockState.cascadeSendPayloads[1].cascadeConfig, {
    plannerConfig: {
      planModel: 'MODEL_PLACEHOLDER_M532',
      requestedModel: { model: 'MODEL_PLACEHOLDER_M532' },
    },
  });
  assert.deepEqual(mockState.cascadeSendPayloads[1].customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);
  assert.equal(followUpRes.thread.pendingModelSwitch, undefined);
  assert.equal(followUpRes.thread.modelDisplayName, 'Gemini 4 Neon (High)');

  // 6. Un-overridden send falls back cleanly to invokeAgentApiSend when LS is offline
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  const fallbackRes = await sendThreadMessage({ threadId: 'thr-101', message: 'Offline follow-up' });
  assert.equal(fallbackRes.ok, true);
  const agentCalls = readFileSync(agentSendLog, 'utf8').trim().split(/\r?\n/);
  assert.equal(agentCalls.length, 1);

  // 7. Restore LS and verify dispatchThread handles concrete modelId & modelEnum (with CreateConversation fallback)
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
  resetModelConfigCache();
  await syncThreads({ allWorkspaces: true });

  const dispatchedConcrete = await dispatchThread({
    coordinatorId: 'conv-coord-sw',
    title: 'Concrete model dispatch',
    taskPrompt: 'Check something',
    model: 'MODEL_PLACEHOLDER_M528',
    createWorktree: false,
  });
  assert.equal(dispatchedConcrete.model, 'MODEL_PLACEHOLDER_M528');
  assert.equal(dispatchedConcrete.modelDisplayName, 'Gemini 4 Hydrogen (XHigh)');
  assert.equal(dispatchedConcrete.resolvedModel, 'gemini-4-hydrogen-xhigh');
  assert.equal(dispatchedConcrete.modelEnum, 'MODEL_PLACEHOLDER_M528');
  assert.equal(mockState.createRequests.at(-1).model, 'gemini-4-hydrogen-xhigh');

  // Simulate LS rejecting concrete model on CreateConversation -> falls back to CreateConversation(pro, empty) + SendUserCascadeMessage
  mockState.rejectCreateConcreteModel = true;
  const dispatchedFallback = await dispatchThread({
    coordinatorId: 'conv-coord-sw',
    title: 'Fallback dispatch',
    taskPrompt: 'Run with Neon Low',
    model: 'gemini-4-neon-low',
    createWorktree: false,
  });
  assert.equal(dispatchedFallback.modelDisplayName, 'Gemini 4 Neon (Low)');
  assert.equal(dispatchedFallback.modelEnum, 'MODEL_PLACEHOLDER_M534');
  assert.equal(mockState.cascadeSendPayloads.at(-1).cascadeConfig?.plannerConfig?.planModel, 'MODEL_PLACEHOLDER_M534');
});

test('static checks: Sidecar UI wires #btn-comp-model, .pt-model-menu outside #composer-meta, /api/models, I18N, and LF endings', () => {
  const indexHtml = readFileSync(new URL('../sidecars/threads/index.html', import.meta.url), 'utf8');
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  const themeCss = readFileSync(new URL('../sidecars/threads/theme.css', import.meta.url), 'utf8');
  const mainMjs = readFileSync(new URL('../sidecars/threads/main.mjs', import.meta.url), 'utf8');

  // Zero native dialogs
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);

  // #pt-model-menu sits inside .composer-wrap and outside #composer-meta / .composer-pill
  // #composer-model-banner sits inside .composer-pill above #chat-input and outside #composer-meta
  const wrapStart = indexHtml.indexOf('<div class="composer-wrap">');
  const menuPos = indexHtml.indexOf('id="pt-model-menu"');
  const pillPos = indexHtml.indexOf('<div class="composer-pill">');
  const bannerPos = indexHtml.indexOf('id="composer-model-banner"');
  const inputPos = indexHtml.indexOf('id="chat-input"');
  const metaPos = indexHtml.indexOf('id="composer-meta"');
  assert.ok(wrapStart !== -1 && menuPos > wrapStart && menuPos < pillPos);
  assert.ok(bannerPos > pillPos && bannerPos < inputPos && inputPos < metaPos);

  // Switchable button + chevron + pending state + next-msg tag + banner + reset + menu hints
  assert.match(appJs, /id="btn-comp-model"/);
  assert.match(appJs, /id="btn-comp-model-reset"/);
  assert.match(appJs, /comp-model-chev/);
  assert.match(appJs, /comp-model-next-tag/);
  assert.match(appJs, /composer-model-banner/);
  assert.match(appJs, /resetThreadPendingModel/);
  assert.match(appJs, /renderModelStateBadgeHtml/);
  assert.match(appJs, /pendingModelByThread/);
  assert.match(appJs, /modelMenuFamilyKey/);
  assert.match(appJs, /data-family-key/);
  assert.match(appJs, /pt-model-back/);
  assert.match(appJs, /pt-model-effort/);
  assert.match(appJs, /\/api\/models/);
  assert.match(appJs, /populateDispatchModelSelect/);
  assert.match(appJs, /id="f-model"|getElementById\(['"]f-model['"]\)/);
  assert.match(appJs, /getElementById\(['"]f-tier['"]\)/);
  assert.match(indexHtml, /id="f-model"/);
  assert.match(indexHtml, /id="f-tier"/);
  assert.match(appJs, /modelRunningHint/);
  assert.match(appJs, /modelNextMsgHint/);
  assert.match(appJs, /Escape/);
  assert.match(themeCss, /\.pt-model-menu\b/);
  assert.match(themeCss, /\.pt-model-menu-card\b/);
  assert.match(themeCss, /\.pt-model-submenu\b/);
  assert.match(themeCss, /\.pt-model-back\b/);
  assert.match(themeCss, /\.pt-model-effort\b/);
  assert.match(themeCss, /\.pt-model-trail\b/);
  assert.match(themeCss, /\.pt-model-opt\.active\.pending\b/);
  assert.match(themeCss, /\.pt-model-state-badge\.is-next\b/);
  assert.match(themeCss, /\.pt-model-state-badge\.is-current\b/);
  assert.match(themeCss, /button\.comp-model-pill\b/);
  assert.match(themeCss, /\.comp-model-pill,\s*button\.comp-model-pill\s*\{[^}]*min-width:\s*68px;/);
  assert.match(
    themeCss,
    /button\.comp-model-pill\.pending:not\(:disabled\)\s*\{[^}]*min-width:\s*min\(112px,\s*100%\);/,
  );
  assert.match(themeCss, /\.composer-meta\s*\{[^}]*flex:\s*1\s+1\s+auto;[^}]*min-width:\s*0;/);
  assert.match(themeCss, /\.comp-model-next-tag\b/);
  assert.match(themeCss, /\.composer-model-banner\b/);
  assert.match(themeCss, /\.composer-model-banner\[hidden\]/);
  assert.match(themeCss, /@media\s*\(max-width:\s*380px\)/);
  assert.match(themeCss, /@media\s*\(max-width:\s*340px\)/);
  assert.match(
    themeCss,
    /@media\s*\(max-width:\s*380px\)\s*\{[\s\S]*?\.comp-plus-ico\s*\{\s*display:\s*none;\s*\}[\s\S]*?#btn-comp-wt\s*>\s*span\s*\{\s*display:\s*none;\s*\}/,
  );
  assert.match(
    themeCss,
    /@media\s*\(max-width:\s*380px\)\s*\{[\s\S]*?\.comp-role-lbl,\s*\.comp-steps-pill\s*\{[^}]*text-overflow:\s*ellipsis;/,
  );
  assert.match(
    themeCss,
    /@media\s*\(max-width:\s*340px\)\s*\{[\s\S]*?\.composer-wrap,[\s\S]*?padding:\s*6px\s+10px\s+10px;[\s\S]*?\.composer-pill\s*\{[^}]*padding:\s*10px\s+10px\s+8px;/,
  );
  assert.match(appJs, /id="btn-comp-wt"[^>]*title=[^>]*aria-label=/);
  assert.match(themeCss, /\.comp-model-banner-full\b/);
  assert.match(themeCss, /\.comp-model-banner-compact\b/);
  assert.match(themeCss, /button\.comp-model-reset-btn\b/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.composer-model-banner\b/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+button\.comp-model-reset-btn\b/);

  // Zero U+00B7 middle dots across Sidecar HTML/CSS/JS
  assert.equal(indexHtml.includes('\u00b7'), false, 'index.html must not contain U+00B7');
  assert.equal(appJs.includes('\u00b7'), false, 'app.js must not contain U+00B7');
  assert.equal(themeCss.includes('\u00b7'), false, 'theme.css must not contain U+00B7');

  // All 3 locales define model switcher strings
  for (const key of [
    'modelSwitchTip',
    'modelPendingTip',
    'modelPendingPillTag',
    'modelPendingBannerFull',
    'modelPendingBannerCompact',
    'modelResetBtn',
    'modelResetAria',
    'modelMenuTitle',
    'modelEffortTitle',
    'modelBack',
    'modelRunningHint',
    'modelNextMsgHint',
    'modelMenuCurrentBadge',
    'modelMenuNextBadge',
    'modelGroupModels',
    'fTier',
  ]) {
    const matches = appJs.match(new RegExp(`\\b${key}:`, 'g')) || [];
    assert.equal(matches.length, 3, `${key} must be localized in en, zh-CN, and zh-TW`);
  }

  // Sidecar backend routes
  assert.match(mainMjs, /registerDualApi\('\/api\/models'/);
  assert.match(mainMjs, /getCascadeModelCatalog/);
  assert.match(mainMjs, /modelOrAlias/);
  assert.match(mainMjs, /modelDisplayName/);

  // LF line endings on all .mjs files
  for (const rel of [
    '../lib/ls-client.mjs',
    '../lib/model-format.mjs',
    '../lib/store.mjs',
    '../sidecars/threads/main.mjs',
    '../tests/model-display.test.mjs',
    '../tests/model-switcher.test.mjs',
  ]) {
    const raw = readFileSync(new URL(rel, import.meta.url));
    assert.ok(!raw.includes(Buffer.from('\r')), `${rel} must use LF line endings`);
  }
});

function loadUiComposerMenuContext() {
  const src = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  const start1 = src.indexOf('function formatModelDisplay(');
  const end1 = src.indexOf('function normalizeActivityText(', start1);
  const start2 = src.indexOf('function matchesLiveThreadModel(');
  const end2 = src.indexOf('function renderThreadHeader(', start2);
  assert.notEqual(start1, -1, 'formatModelDisplay must exist in app.js');
  assert.notEqual(end1, -1, 'normalizeActivityText must follow model helpers in app.js');
  assert.notEqual(start2, -1, 'matchesLiveThreadModel must exist in app.js');
  assert.notEqual(end2, -1, 'renderThreadHeader must follow model menu helpers in app.js');

  const ctx = {};
  vm.runInNewContext(
    `
    let curLocale = 'en';
    let selectableModels = [];
    let selectableModelsLoading = false;
    let selectableModelsLoadedAt = Date.now();
    let modelMenuOpen = false;
    let modelMenuFamilyKey = '';
    let openThreadId = '';
    let openThreadObj = null;
    let mockViewport = { width: 520, height: 760 };
    const pendingModelByThread = new Map();
    const mockSubmenuEl = {
      hidden: true,
      dataset: {},
      style: {},
      innerHTML: '',
      getBoundingClientRect() {
        return { top: 0, left: 0, width: 152, height: 148 };
      },
      querySelector() {
        return null;
      },
    };
    const mockCardEl = {
      getBoundingClientRect() {
        return { top: 240, left: 16, right: 276, bottom: 520, width: 260, height: 280 };
      },
    };
    const elModelMenu = {
      hidden: true,
      dataset: {},
      style: {},
      innerHTML: '',
      querySelector(sel) {
        if (sel === '.pt-model-submenu') return mockSubmenuEl;
        if (sel === '.pt-model-menu-card') return mockCardEl;
        return null;
      },
      querySelectorAll() {
        return [];
      },
      getBoundingClientRect() {
        return mockCardEl.getBoundingClientRect();
      },
    };
    const window = {
      get innerWidth() {
        return mockViewport.width;
      },
      get innerHeight() {
        return mockViewport.height;
      },
    };
    const elChatInput = { focus() {} };
    const ICONS = {
      check: '<svg>check</svg>',
      chevronLeft: '<svg>left</svg>',
      chevronRight: '<svg>right</svg>',
    };
    const esc = (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const L = () => ({
      modelMenuTitle: curLocale === 'en' ? 'Model' : '模型',
      modelEffortTitle: curLocale === 'en' ? 'Thinking Effort' : '思考深度',
      modelBack: curLocale === 'en' ? 'Back' : '返回',
      modelRunningHint: 'Thread is running — new model applies on your next message',
      modelNextMsgHint: 'Applies on your next message',
      modelMenuCurrentBadge: curLocale === 'en' ? 'Current' : curLocale === 'zh-TW' ? '目前' : '当前',
      modelMenuNextBadge: curLocale === 'en' ? 'Next' : curLocale === 'zh-TW' ? '下則' : '下条',
      modelLoading: 'Loading models…',
      modelEmpty: 'Live model catalog unavailable',
      modelDefaultBadge: 'Default',
      settingsTierDefault: 'Default',
      settingsTierStandard: 'Standard',
    });
    function loadSelectableModels() {}
    function renderThreadHeader() {}

    ${src.slice(start1, end1)}
    ${src.slice(start2, end2)}

    this.api = {
      buildComposerModelMenuData,
      getModelByIdFromCatalog,
      formatEffortDisplayLabel,
      canUseModelMenuFlyout,
      computeModelSubmenuLayout,
      openModelMenu,
      renderModelMenu,
      openModelSubmenu,
      closeModelSubmenu,
      closeModelMenu,
      selectThreadModel,
      resetThreadPendingModel,
      setState(patch = {}) {
        if ('curLocale' in patch) curLocale = patch.curLocale;
        if ('viewport' in patch) mockViewport = { ...mockViewport, ...patch.viewport };
        if ('selectableModels' in patch) {
          selectableModels = patch.selectableModels;
          selectableModelsLoadedAt = Date.now();
        }
        if ('selectableModelsLoading' in patch) {
          selectableModelsLoading = patch.selectableModelsLoading;
        }
        if ('openThreadId' in patch) openThreadId = patch.openThreadId;
        if ('openThreadObj' in patch) openThreadObj = patch.openThreadObj;
        if ('modelMenuOpen' in patch) modelMenuOpen = patch.modelMenuOpen;
        if ('modelMenuFamilyKey' in patch) modelMenuFamilyKey = patch.modelMenuFamilyKey;
      },
      getState() {
        return {
          modelMenuOpen,
          modelMenuFamilyKey,
          modelMenuHoverFamilyKey,
          elModelMenu,
          mockSubmenuEl,
          pendingModelByThread,
        };
      },
    };
    `,
    ctx,
  );
  return ctx.api;
}

test('two-level composer .pt-model-menu groups families (Level 1) and efforts (Level 2) preserving catalog sort order', () => {
  const ui = loadUiComposerMenuContext();
  const catalog = extractSelectableModels(SAMPLE_MODEL_CONFIG_DATA);

  // Active model is Gemini 4 Hydrogen (XHigh)
  const rawFamilies = ui.buildComposerModelMenuData(catalog, {
    id: 'gemini-4-hydrogen-xhigh',
    modelId: 'gemini-4-hydrogen-xhigh',
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    label: 'Gemini 4 Hydrogen (XHigh)',
  });
  const families = JSON.parse(JSON.stringify(rawFamilies));

  // 6 concrete variants collapse into 4 Level-1 families in clientModelSorts order
  assert.deepEqual(
    families.map((f) => f.label),
    [
      'Gemini 4 Neon',
      'Gemini 4 Hydrogen',
      'Gemini 3.8 Flash (Medium)',
      'GPT-OSS 120B (Medium)',
    ],
  );

  // Inactive multi-effort family shows its default effort ('High'), quota, tag, and hasTiers: true
  const neon = families[0];
  assert.equal(neon.hasTiers, true);
  assert.equal(neon.active, false);
  assert.equal(neon.activeEffortLabel, 'High');
  assert.equal(neon.tagTitle, 'New');
  assert.equal(neon.quotaInfo?.remainingFraction, 0.96);
  assert.deepEqual(
    neon.tiers.map((t) => t.label),
    ['Low', 'High'],
  );

  // Active multi-effort family shows active checkmark & active effort ('XHigh'), and marks Level-2 tier active
  const hydro = families[1];
  assert.equal(hydro.hasTiers, true);
  assert.equal(hydro.active, true);
  assert.equal(hydro.activeEffortLabel, 'XHigh');
  assert.deepEqual(
    hydro.tiers.map((t) => [t.label, t.active]),
    [
      ['Low', false],
      ['XHigh', true],
    ],
  );

  // Single-variant models pick directly without Level 2 drill-down
  const flash38 = families[2];
  assert.equal(flash38.hasTiers, false);
  assert.equal(flash38.activeEffortLabel, '');
  assert.equal(flash38.singleModelKey, 'gemini-3.8-flash-medium');
  assert.equal(flash38.tagTitle, 'Leaving Soon');

  const gpt = families[3];
  assert.equal(gpt.hasTiers, false);
  assert.equal(gpt.singleModelKey, 'gpt-oss-120b-medium');

  // Verify live renderModelMenu() Level 1 -> Level 2 drill-down -> 1.2s poll stability -> Reopen -> single-variant pick
  ui.setState({
    selectableModels: catalog,
    openThreadId: 'thr-1',
    openThreadObj: {
      threadId: 'thr-1',
      runState: 'RUN_STATE_RUNNING',
      archived: false,
      modelEnum: 'MODEL_PLACEHOLDER_M528',
      resolvedModel: 'gemini-4-hydrogen-xhigh',
      modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    },
  });

  // 1. Open starts at Level 1 with native-aligned family rows (friendly Extra High, right-side trail check/chevron, no middle dot)
  ui.openModelMenu();
  const state1 = ui.getState();
  assert.equal(state1.modelMenuOpen, true);
  assert.equal(state1.modelMenuFamilyKey, '');
  assert.equal(state1.elModelMenu.hidden, false);
  assert.equal(state1.elModelMenu.dataset.menuMode, 'level1');
  assert.match(state1.elModelMenu.innerHTML, /class="pt-model-menu-card"/);
  assert.match(state1.elModelMenu.innerHTML, /class="pt-model-submenu"/);
  assert.match(state1.elModelMenu.innerHTML, /data-family-key="family:gemini 4 neon"/);
  assert.match(state1.elModelMenu.innerHTML, /data-family-key="family:gemini 4 hydrogen"/);
  assert.match(state1.elModelMenu.innerHTML, /data-model-key="gpt-oss-120b-medium"/);
  assert.match(state1.elModelMenu.innerHTML, /pt-model-effort">Extra High</);
  // Model name comes directly inside .pt-model-main (no leading left checkmark pushing labels out of alignment)
  assert.match(state1.elModelMenu.innerHTML, /<span class="pt-model-main"><span class="pt-model-name">Gemini 4 Neon</);
  assert.match(state1.elModelMenu.innerHTML, /<span class="pt-model-trail">.*pt-model-chk.*pt-model-chev/);
  assert.equal(state1.elModelMenu.innerHTML.includes('·'), false, 'Model menu must never use middle dot');

  // 1b. Hovering/opening floating Thinking Effort submenu populates .pt-model-submenu without rebuilding Level 1
  state1.elModelMenu.innerHTML += '<!--level1-sentinel-->';
  const openedFlyout = ui.openModelSubmenu('family:gemini 4 hydrogen', {
    getBoundingClientRect: () => ({ top: 310, left: 20, right: 270, bottom: 342, width: 250, height: 32 }),
  });
  assert.equal(openedFlyout, true);
  const stateFly = ui.getState();
  assert.equal(stateFly.modelMenuHoverFamilyKey, 'family:gemini 4 hydrogen');
  assert.equal(stateFly.mockSubmenuEl.hidden, false);
  assert.equal(stateFly.mockSubmenuEl.dataset.side, 'right');
  assert.match(stateFly.mockSubmenuEl.innerHTML, /Thinking Effort/);
  assert.match(stateFly.mockSubmenuEl.innerHTML, /pt-model-name">Low</);
  assert.match(stateFly.mockSubmenuEl.innerHTML, /pt-model-name">Extra High</);
  assert.match(stateFly.mockSubmenuEl.innerHTML, /data-model-key="gemini-4-hydrogen-xhigh".*pt-model-trail.*pt-model-chk/);
  assert.equal(stateFly.mockSubmenuEl.innerHTML.includes('·'), false);
  // Simulated 1.2s poll keeps both Level 1 and floating submenu intact
  ui.renderModelMenu();
  assert.ok(ui.getState().elModelMenu.innerHTML.endsWith('<!--level1-sentinel-->'));
  assert.equal(ui.getState().modelMenuHoverFamilyKey, 'family:gemini 4 hydrogen');
  assert.equal(ui.getState().mockSubmenuEl.hidden, false);

  // 2. Narrow fallback / explicit Level 2 drill-down for Gemini 4 Hydrogen -> sticky Back header + Low & Extra High rows
  ui.setState({ modelMenuFamilyKey: 'family:gemini 4 hydrogen' });
  ui.renderModelMenu();
  const state2 = ui.getState();
  assert.equal(state2.elModelMenu.dataset.menuMode, 'level2:family:gemini 4 hydrogen');
  assert.match(state2.elModelMenu.innerHTML, /class="pt-model-back"/);
  assert.match(state2.elModelMenu.innerHTML, /pt-model-menu-family[^>]*>Gemini 4 Hydrogen</);
  assert.match(state2.elModelMenu.innerHTML, /pt-model-menu-sublabel">Thinking Effort</);
  assert.match(state2.elModelMenu.innerHTML, /data-model-key="gemini-4-hydrogen-low"/);
  assert.match(state2.elModelMenu.innerHTML, /data-model-key="gemini-4-hydrogen-xhigh"/);
  assert.match(state2.elModelMenu.innerHTML, /pt-model-name">Extra High</);

  // 3. Simulated 1.2s background poll calling renderModelMenu() preserves Level 2 intact (early no-op)
  state2.elModelMenu.innerHTML += '<!--sentinel-->';
  ui.renderModelMenu();
  assert.ok(ui.getState().elModelMenu.innerHTML.endsWith('<!--sentinel-->'));
  assert.equal(ui.getState().modelMenuFamilyKey, 'family:gemini 4 hydrogen');

  // 4. Selecting an effort row sets pendingModelByThread and closes menu cleanly
  const chosenLow = ui.getModelByIdFromCatalog('gemini-4-hydrogen-low');
  ui.selectThreadModel(chosenLow);
  assert.equal(ui.getState().modelMenuOpen, false);
  assert.equal(ui.getState().modelMenuFamilyKey, '');
  assert.equal(ui.getState().modelMenuHoverFamilyKey, '');
  assert.equal(ui.getState().pendingModelByThread.get('thr-1')?.id, 'gemini-4-hydrogen-low');

  // 5. Reopening always starts at Level 1
  ui.openModelMenu();
  assert.equal(ui.getState().modelMenuFamilyKey, '');
  assert.equal(ui.getState().elModelMenu.dataset.menuMode, 'level1');

  // 6. Selecting single-variant model directly closes menu and updates pending selection
  const chosenGpt = ui.getModelByIdFromCatalog('gpt-oss-120b-medium');
  ui.selectThreadModel(chosenGpt);
  assert.equal(ui.getState().modelMenuOpen, false);
  assert.equal(ui.getState().pendingModelByThread.get('thr-1')?.id, 'gpt-oss-120b-medium');
});

test('computeModelSubmenuLayout adapts right/left placement, horizontal shift, vertical clamping, and narrow drilldown fallback', () => {
  const ui = loadUiComposerMenuContext();

  // 1. Plenty of room on the right -> flyout opens on the right
  const rightLayout = ui.computeModelSubmenuLayout({
    viewportWidth: 520,
    viewportHeight: 700,
    mainRect: { top: 240, left: 16, right: 276, bottom: 520, width: 260, height: 280 },
    rowRect: { top: 300, left: 20, right: 270, bottom: 332, width: 250, height: 32 },
    subHeight: 150,
  });
  assert.equal(rightLayout.mode, 'flyout');
  assert.equal(rightLayout.side, 'right');
  assert.equal(rightLayout.shiftMainX, 0);
  assert.equal(rightLayout.maxWidth, 152);

  // 2. Right edge tight, room on the left -> flips automatically to left side
  const leftLayout = ui.computeModelSubmenuLayout({
    viewportWidth: 480,
    viewportHeight: 700,
    mainRect: { top: 240, left: 210, right: 470, bottom: 520, width: 260, height: 280 },
    rowRect: { top: 300, left: 214, right: 466, bottom: 332, width: 252, height: 32 },
    subHeight: 150,
  });
  assert.equal(leftLayout.mode, 'flyout');
  assert.equal(leftLayout.side, 'left');
  assert.equal(leftLayout.shiftMainX, 0);

  // 3. Centered main menu where neither side alone fits, but shifting horizontally fits side-by-side
  const shiftedLayout = ui.computeModelSubmenuLayout({
    viewportWidth: 400,
    viewportHeight: 700,
    mainRect: { top: 240, left: 90, right: 310, bottom: 520, width: 220, height: 280 },
    rowRect: { top: 300, left: 94, right: 306, bottom: 332, width: 212, height: 32 },
    subHeight: 150,
  });
  assert.equal(shiftedLayout.mode, 'flyout');
  assert.notEqual(shiftedLayout.shiftMainX, 0);

  // 4. Bottom overflow clamps vertical position inside viewport
  const clampedLayout = ui.computeModelSubmenuLayout({
    viewportWidth: 520,
    viewportHeight: 540,
    mainRect: { top: 240, left: 16, right: 276, bottom: 520, width: 260, height: 280 },
    rowRect: { top: 470, left: 20, right: 270, bottom: 502, width: 250, height: 32 },
    subHeight: 160,
  });
  assert.equal(clampedLayout.mode, 'flyout');
  assert.ok(240 + clampedLayout.top + 160 <= 540 - 8, 'Submenu bottom must be clamped within viewport');

  // 5. Very narrow sidecar (< 372px) -> degrades gracefully to drilldown mode
  const narrowLayout = ui.computeModelSubmenuLayout({
    viewportWidth: 320,
    viewportHeight: 700,
    mainRect: { top: 240, left: 10, right: 310, bottom: 520, width: 300, height: 280 },
    rowRect: { top: 300, left: 14, right: 306, bottom: 332, width: 292, height: 32 },
    subHeight: 150,
  });
  assert.equal(narrowLayout.mode, 'drilldown');
  assert.equal(ui.canUseModelMenuFlyout(320), false);
  assert.equal(ui.canUseModelMenuFlyout(400), true);
});

function extractAppFunctionSource(appSource, fnName) {
  const sig = `function ${fnName}(`;
  const idx = appSource.indexOf(sig);
  assert.notEqual(idx, -1, `${fnName} must exist in app.js`);
  const start = appSource.slice(Math.max(0, idx - 6), idx) === 'async ' ? idx - 6 : idx;
  const openParen = appSource.indexOf('(', idx);
  let parenDepth = 0;
  let braceStart = -1;
  for (let i = openParen; i < appSource.length; i++) {
    const ch = appSource[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        braceStart = appSource.indexOf('{', i);
        break;
      }
    }
  }
  assert.notEqual(braceStart, -1, `Body brace not found for ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  const tmplExprDepths = [];
  let inTemplate = false;
  let escaped = false;
  for (let i = braceStart; i < appSource.length; i++) {
    const ch = appSource[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === '`') {
      inTemplate = !inTemplate;
      continue;
    }
    if (inTemplate) {
      if (ch === '$' && appSource[i + 1] === '{') {
        tmplExprDepths.push(depth);
        inTemplate = false;
        depth += 1;
        i += 1;
      }
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (tmplExprDepths.length > 0 && depth === tmplExprDepths[tmplExprDepths.length - 1]) {
        tmplExprDepths.pop();
        inTemplate = true;
        continue;
      }
      if (depth === 0) return appSource.slice(start, i + 1);
    }
  }
  assert.fail(`Unbalanced braces in ${fnName}`);
}

function loadUiDraftLifecycleContext(initialLocale = 'zh-CN') {
  const src = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  const i18nStart = src.indexOf('const I18N = {');
  const i18nEnd = src.indexOf('  // ---------- Crisp Monochrome', i18nStart);
  assert.ok(i18nStart !== -1 && i18nEnd > i18nStart, 'I18N dictionary must exist in app.js');

  const start1 = src.indexOf('function formatModelDisplay(');
  const end1 = src.indexOf('function normalizeActivityText(', start1);
  const start2 = src.indexOf('function matchesLiveThreadModel(');
  const end2 = src.indexOf('function renderThreadItems(', start2);
  assert.ok(start1 !== -1 && end1 > start1);
  assert.ok(start2 !== -1 && end2 > start2);

  const sendFnSrc = extractAppFunctionSource(src, 'sendChatFollowUp');
  const openDrawerFnSrc = extractAppFunctionSource(src, 'openThreadDrawer');
  const closeDrawerFnSrc = extractAppFunctionSource(src, 'closeThreadDrawer');

  const ctx = {};
  vm.runInNewContext(
    `
    ${src.slice(i18nStart, i18nEnd)}
    curLocale = ${JSON.stringify(initialLocale)};
    const ICONS = {
      chevronDown: '<svg>down</svg>',
      chevronLeft: '<svg>left</svg>',
      chevronRight: '<svg>right</svg>',
      check: '<svg>check</svg>',
      plus: '<svg>plus</svg>',
      folder: '<svg>folder</svg>',
      arrowUp: '<svg>up</svg>',
    };
    const esc = (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    let selectableModels = [];
    let selectableModelsLoading = false;
    let selectableModelsLoadedAt = Date.now();
    let modelMenuOpen = false;
    let modelMenuFamilyKey = '';
    let openThreadId = '';
    let openThreadObj = null;
    let lastThreadStamp = '';
    let lastRenderedItems = null;
    let lastBoardKey = '';
    let boardScrollTop = 0;
    let briefExpanded = false;
    let settingsScreenOpen = false;
    let openThreadEpochRetryCount = 0;
    let sendFollowUpInFlight = false;
    let isImeComposing = false;
    let lastSnap = null;
    let cachedThreads = [];
    let mockViewport = { width: 520, height: 760 };
    const pendingModelByThread = new Map();
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const counters = { metaWrites: 0, bannerWrites: 0, inputFocuses: 0, refreshCalls: 0 };
    const postApiCalls = [];
    let nextPostApiHandler = async () => ({ ok: true, action: 'send' });

    function makeTrackedEl(id, extra = {}) {
      let html = '';
      return {
        id,
        hidden: Boolean(extra.hidden),
        disabled: false,
        textContent: '',
        title: '',
        className: '',
        classList: { add() {}, remove() {}, toggle() {} },
        offsetWidth: 0,
        dataset: {},
        style: {},
        ...extra,
        get innerHTML() {
          return html;
        },
        set innerHTML(v) {
          html = String(v ?? '');
          if (id === 'composer-meta') counters.metaWrites += 1;
          if (id === 'composer-model-banner') counters.bannerWrites += 1;
        },
      };
    }

    const mockSubmenuEl = {
      hidden: true,
      dataset: {},
      style: {},
      innerHTML: '',
      getBoundingClientRect() {
        return { top: 0, left: 0, width: 152, height: 148 };
      },
      querySelector() {
        return null;
      },
    };
    const mockCardEl = {
      getBoundingClientRect() {
        return { top: 240, left: 16, right: 276, bottom: 520, width: 260, height: 280 };
      },
    };
    const elModelMenu = {
      hidden: true,
      dataset: {},
      style: {},
      innerHTML: '',
      querySelector(sel) {
        if (sel === '.pt-model-submenu') return mockSubmenuEl;
        if (sel === '.pt-model-menu-card') return mockCardEl;
        return null;
      },
      querySelectorAll() {
        return [];
      },
      getBoundingClientRect() {
        return mockCardEl.getBoundingClientRect();
      },
    };

    const chatInputEl = {
      id: 'chat-input',
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
      style: {},
      scrollHeight: 22,
      focus() {
        counters.inputFocuses += 1;
        document.activeElement = chatInputEl;
      },
    };

    const appendedNodes = [];
    const domEls = {
      'chat-tid': makeTrackedEl('chat-tid'),
      'chat-title-text': makeTrackedEl('chat-title-text'),
      'chat-status-dot': makeTrackedEl('chat-status-dot'),
      'btn-archive-cur': makeTrackedEl('btn-archive-cur'),
      'btn-clean-wt-cur': makeTrackedEl('btn-clean-wt-cur'),
      'composer-meta': makeTrackedEl('composer-meta'),
      'composer-model-banner': makeTrackedEl('composer-model-banner', { hidden: true }),
      'other-running-badge': makeTrackedEl('other-running-badge'),
      'chat-stream': {
        scrollTop: 0,
        scrollHeight: 100,
        innerHTML: '',
        appendChild(node) {
          appendedNodes.push(node);
        },
      },
      'chat-input': chatInputEl,
      'btn-send': makeTrackedEl('btn-send'),
      'live-bar': makeTrackedEl('live-bar', { hidden: true }),
      'board-screen': makeTrackedEl('board-screen', { hidden: false }),
      'thread-screen': makeTrackedEl('thread-screen', { hidden: true }),
      'board-body': { scrollTop: 0 },
    };

    const document = {
      activeElement: null,
      getElementById: (id) => domEls[id] || null,
      createElement: () => ({ className: '', innerHTML: '' }),
    };
    const window = {
      get innerWidth() {
        return mockViewport.width;
      },
      get innerHeight() {
        return mockViewport.height;
      },
    };

    const elBoardScreen = domEls['board-screen'];
    const elThreadScreen = domEls['thread-screen'];
    const elSettingsScreen = null;
    const elBoardBody = domEls['board-body'];
    const elChatStream = domEls['chat-stream'];
    const elChatInput = chatInputEl;
    const elSendBtn = domEls['btn-send'];
    const elLiveBar = domEls['live-bar'];

    function loadSelectableModels() {}
    function updateCoordinatorControls() {}
    function syncSendButtonState() {}
    function autoResizeInput() {}
    function abortOpenThreadRequest() {}
    function clearToast() {}
    function optimisticallyMarkThreadIdle() {}
    function renderSkeletonLoader() { return '<div class="skel"></div>'; }
    function refreshBoard() {}
    async function refreshOpenThread() {
      counters.refreshCalls += 1;
    }
    function buildScopePayload(extra = {}) {
      return { workspace: '/demo/repo', ...extra };
    }
    async function postApi(url, getUrl, payload) {
      postApiCalls.push({ url, payload });
      return nextPostApiHandler(payload);
    }

    ${src.slice(start1, end1)}
    ${src.slice(start2, end2)}
    ${openDrawerFnSrc}
    ${closeDrawerFnSrc}
    ${sendFnSrc}

    function clickResetBannerButton() {
      // Mirrors #composer-model-banner delegate click listener in app.js
      if (domEls['composer-model-banner'].hidden) return false;
      if (!domEls['composer-model-banner'].innerHTML.includes('id="btn-comp-model-reset"')) return false;
      return resetThreadPendingModel({ focusInput: true });
    }

    this.api = {
      I18N,
      domEls,
      counters,
      postApiCalls,
      appendedNodes,
      pendingModelByThread,
      buildComposerModelMenuData,
      getModelByIdFromCatalog,
      matchesLiveThreadModel,
      openModelMenu,
      renderModelMenu,
      openModelSubmenu,
      closeModelMenu,
      selectThreadModel,
      resetThreadPendingModel,
      clickResetBannerButton,
      renderThreadHeader,
      openThreadDrawer,
      closeThreadDrawer,
      sendChatFollowUp,
      setState(patch = {}) {
        if ('curLocale' in patch) curLocale = patch.curLocale;
        if ('viewport' in patch) mockViewport = { ...mockViewport, ...patch.viewport };
        if ('selectableModels' in patch) {
          selectableModels = patch.selectableModels;
          selectableModelsLoadedAt = Date.now();
        }
        if ('openThreadId' in patch) openThreadId = patch.openThreadId;
        if ('openThreadObj' in patch) openThreadObj = patch.openThreadObj;
        if ('cachedThreads' in patch) cachedThreads = patch.cachedThreads;
        if ('isImeComposing' in patch) isImeComposing = patch.isImeComposing;
        if ('inputText' in patch) chatInputEl.value = patch.inputText;
        if ('postApiHandler' in patch) nextPostApiHandler = patch.postApiHandler;
      },
      getState() {
        return {
          curLocale,
          modelMenuOpen,
          modelMenuFamilyKey,
          modelMenuHoverFamilyKey,
          openThreadId,
          openThreadObj,
          elModelMenu,
          mockSubmenuEl,
          activeElement: document.activeElement,
          isImeComposing,
        };
      },
    };
    `,
    ctx,
  );
  return ctx.api;
}

test('Issue #13: model menu renders idle/running hints and distinguishes Current vs Next badges across Level 1, Level 2, and flyout submenu', () => {
  const ui = loadUiComposerMenuContext();
  const catalog = extractSelectableModels(SAMPLE_MODEL_CONFIG_DATA);

  const baseThread = {
    threadId: 'thr-13',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    resolvedModel: 'gemini-4-hydrogen-xhigh',
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
  };

  ui.setState({
    selectableModels: catalog,
    openThreadId: 'thr-13',
    openThreadObj: baseThread,
    curLocale: 'en',
  });

  // 1. Idle state renders soft .pt-model-menu-hint (without .running)
  ui.openModelMenu();
  let st = ui.getState();
  assert.match(st.elModelMenu.innerHTML, /<span class="pt-model-menu-hint">Applies on your next message<\/span>/);
  assert.doesNotMatch(st.elModelMenu.innerHTML, /class="pt-model-menu-hint running"/);

  // 2. Running state upgrades header hint to .pt-model-menu-hint.running
  ui.setState({
    openThreadObj: { ...baseThread, runState: 'RUN_STATE_RUNNING' },
  });
  ui.renderModelMenu();
  st = ui.getState();
  assert.match(
    st.elModelMenu.innerHTML,
    /<span class="pt-model-menu-hint running">Thread is running — new model applies on your next message<\/span>/,
  );

  // 3. Cross-family draft (live: Gemini 4 Hydrogen XHigh, pending: GPT-OSS 120B Medium)
  const gptModel = ui.getModelByIdFromCatalog('gpt-oss-120b-medium');
  ui.selectThreadModel(gptModel);
  ui.openModelMenu();
  st = ui.getState();
  assert.match(
    st.elModelMenu.innerHTML,
    /class="pt-model-opt is-current"[^>]*data-family-key="family:gemini 4 hydrogen"[\s\S]*?pt-model-effort">Extra High<\/span>[\s\S]*?pt-model-state-badge is-current">Current<\/span>/,
  );
  assert.match(
    st.elModelMenu.innerHTML,
    /class="pt-model-opt active pending"[^>]*data-model-key="gpt-oss-120b-medium"[\s\S]*?pt-model-state-badge is-next">Next<\/span>[\s\S]*?pt-model-chk/,
  );

  // 4. Same-family effort draft (live: Gemini 4 Hydrogen XHigh, pending: Gemini 4 Hydrogen Low)
  const hydroLow = ui.getModelByIdFromCatalog('gemini-4-hydrogen-low');
  ui.selectThreadModel(hydroLow);
  ui.openModelMenu();
  st = ui.getState();
  assert.match(
    st.elModelMenu.innerHTML,
    /class="pt-model-opt active pending"[^>]*data-family-key="family:gemini 4 hydrogen"[\s\S]*?pt-model-effort">Low<\/span>[\s\S]*?pt-model-state-badge is-next">Next<\/span>/,
  );

  // 4a. Floating submenu clearly differentiates Low (Next + checkmark) vs Extra High (Current)
  const openedFlyout = ui.openModelSubmenu('family:gemini 4 hydrogen', {
    getBoundingClientRect: () => ({ top: 310, left: 20, right: 270, bottom: 342, width: 250, height: 32 }),
  });
  assert.equal(openedFlyout, true);
  st = ui.getState();
  assert.match(
    st.mockSubmenuEl.innerHTML,
    /class="pt-model-opt pt-model-sub-opt active pending"[^>]*data-model-key="gemini-4-hydrogen-low"[\s\S]*?pt-model-state-badge is-next">Next<\/span>[\s\S]*?pt-model-chk/,
  );
  assert.match(
    st.mockSubmenuEl.innerHTML,
    /class="pt-model-opt pt-model-sub-opt is-current"[^>]*data-model-key="gemini-4-hydrogen-xhigh"[\s\S]*?pt-model-state-badge is-current">Current<\/span>/,
  );

  // 4b. Level 2 drilldown also shows localized Current & Next badges (zh-CN)
  ui.setState({ curLocale: 'zh-CN', modelMenuFamilyKey: 'family:gemini 4 hydrogen' });
  ui.renderModelMenu();
  st = ui.getState();
  assert.match(st.elModelMenu.innerHTML, /<span class="pt-model-menu-hint running">/);
  assert.match(
    st.elModelMenu.innerHTML,
    /class="pt-model-opt active pending"[^>]*data-model-key="gemini-4-hydrogen-low"[\s\S]*?pt-model-state-badge is-next">下条<\/span>[\s\S]*?pt-model-chk/,
  );
  assert.match(
    st.elModelMenu.innerHTML,
    /class="pt-model-opt is-current"[^>]*data-model-key="gemini-4-hydrogen-xhigh"[\s\S]*?pt-model-state-badge is-current">当前<\/span>/,
  );
});

test('Issue #13: draft pill micro-badge, comparison banner, one-click reset + focus/IME stability, send lifecycle, live catch-up cleanup, archived guard, and 3-locale I18N', async () => {
  const ui = loadUiDraftLifecycleContext('zh-CN');
  const catalog = extractSelectableModels(SAMPLE_MODEL_CONFIG_DATA);

  const threadLive = {
    threadId: 'pt-demo-thr-013',
    localId: 'thr-013',
    title: 'Inline model draft UX',
    bucket: 'idle',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    resolvedModel: 'gemini-4-hydrogen-xhigh',
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    worktreePath: 'C:/worktrees/demo/thr-013',
  };

  ui.setState({
    selectableModels: catalog,
    openThreadId: threadLive.threadId,
    openThreadObj: threadLive,
    cachedThreads: [threadLive],
  });

  // 1. Initial live state: no .pending pill, no next-msg tag, banner remains hidden
  ui.renderThreadHeader(threadLive);
  assert.doesNotMatch(ui.domEls['composer-meta'].innerHTML, /\bpending\b/);
  assert.doesNotMatch(ui.domEls['composer-meta'].innerHTML, /comp-model-next-tag/);
  assert.equal(ui.domEls['composer-model-banner'].hidden, true);
  assert.equal(ui.domEls['composer-model-banner'].innerHTML, '');

  // 2. Selecting another model enters draft state: blue .pending pill + micro-badge + comparison banner
  const neonHigh = ui.getModelByIdFromCatalog('gemini-4-neon-high');
  ui.selectThreadModel(neonHigh);
  const metaHtmlZh = ui.domEls['composer-meta'].innerHTML;
  const bannerEl = ui.domEls['composer-model-banner'];
  assert.match(metaHtmlZh, /id="btn-comp-model" class="comp-model-pill pending"/);
  assert.match(metaHtmlZh, /<span class="comp-model-lbl">Gemini 4 Neon \(High\)<\/span><span class="comp-model-next-tag">下条生效<\/span>/);
  assert.equal(bannerEl.hidden, false);
  assert.match(bannerEl.innerHTML, /title="当前 Gemini 4 Hydrogen \(XHigh\) -&gt; 下条消息将使用 Gemini 4 Neon \(High\)"/);
  assert.match(bannerEl.innerHTML, /class="comp-model-banner-full"[\s\S]*当前[\s\S]*Gemini 4 Hydrogen \(XHigh\)[\s\S]*-&gt;[\s\S]*下条消息将使用[\s\S]*Gemini 4 Neon \(High\)/);
  assert.match(bannerEl.innerHTML, /class="comp-model-banner-compact"[\s\S]*下条生效 -&gt; [\s\S]*Gemini 4 Neon \(High\)/);
  assert.match(bannerEl.innerHTML, /id="btn-comp-model-reset"[^>]*aria-label="还原为当前模型 \(Gemini 4 Hydrogen \(XHigh\)\)"[^>]*>还原<\/button>/);
  assert.equal(metaHtmlZh.includes('\u00b7'), false);
  assert.equal(bannerEl.innerHTML.includes('\u00b7'), false);

  // 3. 1.2s polling with unchanged thread state skips DOM rewrites & preserves input draft / IME / focus
  ui.setState({ inputText: '正在输入中的半截中文', isImeComposing: true });
  ui.domEls['chat-input'].focus();
  const metaWritesBeforePoll = ui.counters.metaWrites;
  const bannerWritesBeforePoll = ui.counters.bannerWrites;
  ui.renderThreadHeader({ ...threadLive });
  ui.renderThreadHeader({ ...threadLive });
  assert.equal(ui.counters.metaWrites, metaWritesBeforePoll, '1.2s poll must not rewrite #composer-meta');
  assert.equal(ui.counters.bannerWrites, bannerWritesBeforePoll, '1.2s poll must not rewrite #composer-model-banner');
  assert.equal(ui.domEls['chat-input'].value, '正在输入中的半截中文');
  assert.equal(ui.getState().isImeComposing, true);
  assert.equal(ui.getState().activeElement, ui.domEls['chat-input']);

  // 4. Verify en & zh-TW rendering for micro-badge, banner, and reset aria/label
  for (const [loc, tag, fullSnippet, compactSnippet, resetLabel] of [
    ['en', 'Next msg', 'Current Gemini 4 Hydrogen (XHigh) -&gt; Next msg uses', 'Next msg -&gt;', 'Revert'],
    ['zh-TW', '下則生效', '目前 Gemini 4 Hydrogen (XHigh) -&gt; 下則訊息將使用', '下則生效 -&gt;', '還原'],
    ['zh-CN', '下条生效', '当前 Gemini 4 Hydrogen (XHigh) -&gt; 下条消息将使用', '下条生效 -&gt;', '还原'],
  ]) {
    ui.setState({ curLocale: loc });
    ui.renderThreadHeader(threadLive);
    assert.ok(ui.domEls['composer-meta'].innerHTML.includes(`comp-model-next-tag">${tag}<`), `${loc} pill tag`);
    assert.ok(bannerEl.innerHTML.includes(fullSnippet), `${loc} full banner`);
    assert.ok(bannerEl.innerHTML.includes(compactSnippet), `${loc} compact banner`);
    assert.ok(bannerEl.innerHTML.includes(`>${resetLabel}</button>`), `${loc} reset button`);
    assert.equal(bannerEl.innerHTML.includes('\u00b7'), false, `${loc} banner must not use middle dot`);
  }

  // 5. One-click reset clears draft, hides banner, restores live model pill, preserves input text & focus
  const focusBeforeReset = ui.counters.inputFocuses;
  const didReset = ui.clickResetBannerButton();
  assert.equal(didReset, true);
  assert.equal(ui.pendingModelByThread.has(threadLive.threadId), false);
  assert.equal(bannerEl.hidden, true);
  assert.equal(bannerEl.innerHTML, '');
  assert.doesNotMatch(ui.domEls['composer-meta'].innerHTML, /\bpending\b/);
  assert.match(ui.domEls['composer-meta'].innerHTML, /<span class="comp-model-lbl">Gemini 4 Hydrogen \(XHigh\)<\/span>/);
  assert.equal(ui.domEls['chat-input'].value, '正在输入中的半截中文');
  assert.equal(ui.counters.inputFocuses, focusBeforeReset + 1);
  assert.equal(ui.getState().activeElement, ui.domEls['chat-input']);

  // 6. Selecting the live model again directly from menu exits draft state cleanly
  ui.selectThreadModel(neonHigh);
  assert.equal(ui.pendingModelByThread.has(threadLive.threadId), true);
  const liveHydroXHigh = ui.getModelByIdFromCatalog('gemini-4-hydrogen-xhigh');
  ui.selectThreadModel(liveHydroXHigh);
  assert.equal(ui.pendingModelByThread.has(threadLive.threadId), false);
  assert.equal(bannerEl.hidden, true);
  assert.doesNotMatch(ui.domEls['composer-meta'].innerHTML, /\bpending\b/);

  // 7. Send failure (!res.ok & network reject) preserves draft model & banner
  ui.selectThreadModel(neonHigh);
  ui.setState({
    inputText: 'Continue with Neon High',
    postApiHandler: async () => ({ ok: false, error: 'LS temporarily busy' }),
  });
  await ui.sendChatFollowUp();
  assert.equal(ui.pendingModelByThread.get(threadLive.threadId)?.id, 'gemini-4-neon-high');
  assert.equal(bannerEl.hidden, false);

  ui.setState({
    inputText: 'Retry with Neon High',
    postApiHandler: async () => {
      throw new Error('Network disconnect');
    },
  });
  await ui.sendChatFollowUp();
  assert.equal(ui.pendingModelByThread.get(threadLive.threadId)?.id, 'gemini-4-neon-high');
  assert.equal(bannerEl.hidden, false);

  // 8. Send success consumes draft and adopts server transition thread state (pendingModelSwitch) without snapback
  ui.setState({
    inputText: 'Send now',
    postApiHandler: async (payload) => {
      assert.equal(payload.model, 'gemini-4-neon-high');
      assert.equal(payload.modelEnum, 'MODEL_PLACEHOLDER_M532');
      return {
        ok: true,
        action: 'send',
        thread: {
          ...threadLive,
          runState: 'RUN_STATE_RUNNING',
          modelEnum: 'MODEL_PLACEHOLDER_M532',
          resolvedModel: 'gemini-4-neon-high',
          modelDisplayName: 'Gemini 4 Neon (High)',
          pendingModelSwitch: { modelEnum: 'MODEL_PLACEHOLDER_M532' },
        },
      };
    },
  });
  await ui.sendChatFollowUp();
  assert.equal(ui.pendingModelByThread.has(threadLive.threadId), false);
  assert.equal(bannerEl.hidden, true);
  assert.doesNotMatch(ui.domEls['composer-meta'].innerHTML, /\bpending\b/);
  assert.match(ui.domEls['composer-meta'].innerHTML, /<span class="comp-model-lbl">Gemini 4 Neon \(High\)<\/span>/);

  // 9. External live-model catch-up on 1.2s poll auto-clears stale draft
  const flashModel = ui.getModelByIdFromCatalog('gemini-3.8-flash-medium');
  ui.setState({ openThreadObj: threadLive });
  ui.selectThreadModel(flashModel);
  assert.equal(ui.pendingModelByThread.has(threadLive.threadId), true);
  assert.equal(bannerEl.hidden, false);

  ui.renderThreadHeader({
    ...threadLive,
    modelEnum: 'MODEL_PLACEHOLDER_M319',
    resolvedModel: 'gemini-3.8-flash-medium',
    modelDisplayName: 'Gemini 3.8 Flash (Medium)',
  });
  assert.equal(ui.pendingModelByThread.has(threadLive.threadId), false);
  assert.equal(bannerEl.hidden, true);
  assert.doesNotMatch(ui.domEls['composer-meta'].innerHTML, /\bpending\b/);

  // 10. Archived state cleans up draft, hides banner, disables model pill, and closes open menu
  ui.setState({ openThreadObj: threadLive });
  ui.selectThreadModel(neonHigh);
  ui.openModelMenu();
  assert.equal(ui.getState().modelMenuOpen, true);
  assert.equal(bannerEl.hidden, false);

  ui.renderThreadHeader({ ...threadLive, archived: true });
  assert.equal(ui.pendingModelByThread.has(threadLive.threadId), false);
  assert.equal(bannerEl.hidden, true);
  assert.equal(ui.getState().modelMenuOpen, false);
  assert.match(ui.domEls['composer-meta'].innerHTML, /id="btn-comp-model"[^>]*disabled/);
  assert.doesNotMatch(ui.domEls['composer-meta'].innerHTML, /\bpending\b/);

  // 11. Closing drawer or switching to a thread without preview clears banner cleanly without dropping saved draft
  ui.setState({ openThreadObj: threadLive, openThreadId: threadLive.threadId });
  ui.selectThreadModel(neonHigh);
  assert.equal(bannerEl.hidden, false);
  ui.closeThreadDrawer({ refresh: false });
  assert.equal(bannerEl.hidden, true);
  assert.equal(ui.pendingModelByThread.get(threadLive.threadId)?.id, 'gemini-4-neon-high');
  await ui.openThreadDrawer(threadLive.threadId);
  assert.equal(bannerEl.hidden, false);
  assert.match(ui.domEls['composer-meta'].innerHTML, /id="btn-comp-model" class="comp-model-pill pending"/);

  // Opening a thread without cached preview clears any stale banner from previous thread
  await ui.openThreadDrawer('thr-uncached-999');
  assert.equal(bannerEl.hidden, true);
  assert.equal(bannerEl.innerHTML, '');
});

test('Issue #13 review follow-ups (P2-1, P2-2, P2-3): canonical threadId keying, in-flight draft identity guard, and $-safe banner replacement', async () => {
  const ui = loadUiDraftLifecycleContext('zh-CN');
  const catalog = extractSelectableModels(SAMPLE_MODEL_CONFIG_DATA);
  const neonHigh = catalog.find((m) => m.id === 'gemini-4-neon-high');
  const flashModel = catalog.find((m) => m.id === 'gemini-3.8-flash-medium');
  assert.ok(neonHigh && flashModel);

  const canonicalThread = {
    threadId: 'pt-demo-thr-013',
    localId: 'thr-013',
    title: 'Short vs Canonical ID test',
    bucket: 'idle',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    resolvedModel: 'gemini-4-hydrogen-xhigh',
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
  };

  // P2-1: openThreadId is short 'thr-013' while openThreadObj.threadId is canonical 'pt-demo-thr-013'
  ui.setState({
    selectableModels: catalog,
    openThreadId: 'thr-013',
    openThreadObj: canonicalThread,
    cachedThreads: [canonicalThread],
  });

  ui.selectThreadModel(neonHigh);
  assert.equal(ui.pendingModelByThread.get('pt-demo-thr-013'), neonHigh);
  assert.equal(ui.pendingModelByThread.has('thr-013'), false, 'must store under canonical threadId');
  assert.equal(ui.domEls['composer-model-banner'].hidden, false);
  assert.match(ui.domEls['composer-meta'].innerHTML, /id="btn-comp-model" class="comp-model-pill pending"/);

  const resetHit = ui.resetThreadPendingModel({ focusInput: true });
  assert.equal(resetHit, true);
  assert.equal(ui.pendingModelByThread.has('pt-demo-thr-013'), false);
  assert.equal(ui.domEls['composer-model-banner'].hidden, true);

  // Send with short openThreadId still finds canonical draft and clears canonical + short + response threadId
  ui.selectThreadModel(neonHigh);
  ui.setState({
    inputText: 'Test canonical send',
    postApiHandler: async (payload) => {
      assert.equal(payload.model, 'gemini-4-neon-high');
      return {
        ok: true,
        action: 'send',
        thread: {
          ...canonicalThread,
          modelEnum: 'MODEL_PLACEHOLDER_M532',
          resolvedModel: 'gemini-4-neon-high',
          modelDisplayName: 'Gemini 4 Neon (High)',
        },
      };
    },
  });
  await ui.sendChatFollowUp();
  assert.equal(ui.pendingModelByThread.has('pt-demo-thr-013'), false);
  assert.equal(ui.pendingModelByThread.has('thr-013'), false);
  assert.equal(ui.domEls['composer-model-banner'].hidden, true);

  // P2-2: In-flight draft identity guard avoids wiping a newly picked draft while sendChatFollowUp is awaiting response
  const liveHydroThread = { ...canonicalThread };
  ui.setState({
    openThreadId: liveHydroThread.threadId,
    openThreadObj: liveHydroThread,
    inputText: 'First send with Neon High',
  });
  ui.selectThreadModel(neonHigh);

  let resolvePostApi;
  ui.setState({
    postApiHandler: () =>
      new Promise((resolve) => {
        resolvePostApi = resolve;
      }),
  });
  const sendPromise = ui.sendChatFollowUp();

  // While postApi is in-flight, user switches draft model to Flash
  ui.selectThreadModel(flashModel);
  assert.equal(ui.pendingModelByThread.get(liveHydroThread.threadId), flashModel);

  // Original request resolves for Neon High -> must NOT delete newer Flash draft
  resolvePostApi({
    ok: true,
    action: 'send',
    thread: {
      ...liveHydroThread,
      runState: 'RUN_STATE_RUNNING',
      modelEnum: 'MODEL_PLACEHOLDER_M532',
      resolvedModel: 'gemini-4-neon-high',
      modelDisplayName: 'Gemini 4 Neon (High)',
    },
  });
  await sendPromise;

  assert.equal(
    ui.pendingModelByThread.get(liveHydroThread.threadId),
    flashModel,
    'in-flight completion must preserve newly chosen draft model',
  );
  assert.equal(ui.domEls['composer-model-banner'].hidden, false);
  assert.match(
    ui.domEls['composer-model-banner'].innerHTML,
    /当前[\s\S]*Gemini 4 Neon \(High\)[\s\S]*-&gt;[\s\S]*Gemini 3\.8 Flash \(Medium\)/,
  );

  // P2-3: Model labels with $&, $1, $$, $' never corrupt banner via String.replace special patterns
  const dollarLiveThread = {
    ...canonicalThread,
    threadId: 'pt-demo-thr-dollar',
    modelEnum: 'MODEL_PLACEHOLDER_DOLLAR_LIVE',
    resolvedModel: 'dollar-live',
    modelDisplayName: 'Model $& $1 (Low)',
  };
  const dollarPendingModel = {
    id: 'dollar-next',
    modelId: 'dollar-next',
    modelEnum: 'MODEL_PLACEHOLDER_DOLLAR_NEXT',
    label: "Next $$ $' Model (High)",
  };
  ui.setState({
    openThreadId: dollarLiveThread.threadId,
    openThreadObj: dollarLiveThread,
    curLocale: 'zh-CN',
  });
  ui.selectThreadModel(dollarPendingModel);

  const dollarBannerHtml = ui.domEls['composer-model-banner'].innerHTML;
  assert.equal(dollarBannerHtml.includes('\u0001'), false);
  assert.equal(dollarBannerHtml.includes('\u0002'), false);
  assert.match(
    dollarBannerHtml,
    /class="comp-model-banner-live">Model \$&amp; \$1 \(Low\)<\/span>/,
  );
  assert.match(
    dollarBannerHtml,
    /class="comp-model-banner-next">Next \$\$ \$&#39; Model \(High\)<\/strong>/,
  );
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  buildModelConfigLookup,
  buildSendUserCascadeMessagePayload,
  createConversation,
  extractModelInfoFromGeneratorMetadata,
  extractSelectableModels,
  getAppDataDir,
  getGeminiDir,
  getProjectMetadata,
  getStateDir,
  isModelRejectionError,
  resetLsEndpointCache,
  resetModelConfigCache,
  resetProjectMetadataCache,
  resolveLsEndpoint,
  sendUserCascadeMessage,
} from '../lib/ls-client.mjs';
import {
  buildModelFamilyGroups,
  formatModelDisplay,
  hasKnownModelConflict,
  resolveModelFamilySelection,
  sanitizeModelDisplayText,
} from '../lib/model-format.mjs';
import {
  buildFallbackEffectiveSettings,
  canonicalizeModelForSettings,
  dispatchThread,
  getEffectiveSettings,
  getThreadDetail,
  getThreadMessages,
  loadRegistry,
  loadSettings,
  resetStorePerfCaches,
  resolveAppLocale,
  resolveInheritedCoordinatorModel,
  saveRegistry,
  saveSettings,
  saveSettingsWithFastResponse,
  sendThreadMessage,
  syncThreads,
} from '../lib/store.mjs';
import {
  extractModelFromSteps,
  extractTranscriptModel,
  getAppDataDir as getTranscriptAppDataDir,
  getTranscriptPath,
  resetTranscriptCaches,
} from '../lib/transcript.mjs';

function createTempSandbox(t, prefix = 'pt-tp-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  delete process.env.ANTIGRAVITY_GEMINI_DIR;
  delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;

  resetLsEndpointCache();
  resetModelConfigCache();
  resetProjectMetadataCache();
  resetTranscriptCaches();
  resetStorePerfCaches();

  t.after(() => {
    resetLsEndpointCache();
    resetModelConfigCache();
    resetProjectMetadataCache();
    resetTranscriptCaches();
    resetStorePerfCaches();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows cleanup locks
    }
  });

  return tempRoot;
}

function makeMockSelectElement(id) {
  const cls = new Set();
  const attrs = new Map();
  let inner = '';
  const el = {
    id,
    hidden: false,
    disabled: false,
    title: '',
    value: '',
    selectedIndex: 0,
    options: [],
    classList: {
      add: (...n) => n.forEach((x) => cls.add(x)),
      remove: (...n) => n.forEach((x) => cls.delete(x)),
      toggle: (n, force) => {
        if (force === undefined) {
          if (cls.has(n)) cls.delete(n);
          else cls.add(n);
        } else if (force) cls.add(n);
        else cls.delete(n);
      },
      contains: (n) => cls.has(n),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    get innerHTML() {
      return inner;
    },
    set innerHTML(html) {
      inner = String(html || '');
      const opts = [];
      const re = /<option value="([^"]*)">([\s\S]*?)<\/option>/g;
      let m;
      while ((m = re.exec(inner)) !== null) {
        opts.push({
          value: m[1]
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>'),
          text: m[2]
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>'),
        });
      }
      el.options = opts;
      if (opts.length > 0 && !opts.some((o) => o.value === el.value)) {
        el.value = opts[0].value;
        el.selectedIndex = 0;
      }
    },
  };
  return el;
}

function makeMockEl(id) {
  if (/-(?:model|tier)$/.test(id)) return makeMockSelectElement(id);
  const cls = new Set();
  const attrs = new Map();
  return {
    id,
    hidden: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    title: '',
    value: '',
    dataset: {},
    classList: {
      add: (...n) => n.forEach((x) => cls.add(x)),
      remove: (...n) => n.forEach((x) => cls.delete(x)),
      toggle: (n, force) => {
        if (force === undefined) {
          if (cls.has(n)) cls.delete(n);
          else cls.add(n);
        } else if (force) cls.add(n);
        else cls.delete(n);
      },
      contains: (n) => cls.has(n),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
  };
}

function loadThirdPartyUiHarness({ locale = 'zh-CN', onPostApi = null } = {}) {
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const fmtStart = appJs.indexOf('function formatModelDisplay(');
  const fmtEnd = appJs.indexOf('function normalizeActivityText(', fmtStart);
  const catStart = appJs.indexOf('function matchesLiveThreadModel(');
  const catEnd = appJs.indexOf('const MODEL_MENU_SUB_WIDTH', catStart);
  const setStart = appJs.indexOf('function getCurrentEffectiveSettings(');
  const setEnd = appJs.indexOf('async function loadSettingsData(', setStart);
  const saveStart = appJs.indexOf('async function submitSettingsSave(');
  const saveEnd = appJs.indexOf('async function loadSelectableModels(', saveStart);

  for (const [name, pos] of [
    ['i18nStart', i18nStart],
    ['i18nEnd', i18nEnd],
    ['fmtStart', fmtStart],
    ['fmtEnd', fmtEnd],
    ['catStart', catStart],
    ['catEnd', catEnd],
    ['setStart', setStart],
    ['setEnd', setEnd],
    ['saveStart', saveStart],
    ['saveEnd', saveEnd],
  ]) {
    assert.notEqual(pos, -1, `Expected marker ${name} in app.js`);
  }

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeMockEl(id));
    return elements.get(id);
  };
  const postedPayloads = [];

  const ctx = {
    console,
    Date,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Math,
    JSON,
    document: { getElementById: getEl, activeElement: null },
    esc: (s) =>
      String(s ?? '').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]),
      ),
    flashToast: () => {},
    syncHostConversationScope: async () => false,
    buildScopePayload: (extra = {}) => ({ workspace: '/demo/repo', ...extra }),
    loadSettingsData: () => Promise.resolve(true),
    postApi: async (path, getPath, payload) => {
      postedPayloads.push({ path, getPath, payload });
      if (typeof onPostApi === 'function') {
        return onPostApi(path, payload);
      }
      return {
        ok: true,
        settings: {
          defaults: {
            worktreeModel: payload.worktreeModel || 'inherit',
            readOnlyModel: payload.readOnlyModel || 'inherit',
            reviewModel: payload.reviewModel || 'inherit',
          },
          labels: payload.labels || {},
          projects: {},
        },
        effective: {
          scopeKey: '/demo/repo',
          hasProjectOverride: false,
          worktreeModel: payload.worktreeModel || 'inherit',
          readOnlyModel: payload.readOnlyModel || 'inherit',
          reviewModel: payload.reviewModel || 'inherit',
          global: {
            worktreeModel: payload.worktreeModel || 'inherit',
            readOnlyModel: payload.readOnlyModel || 'inherit',
            reviewModel: payload.reviewModel || 'inherit',
          },
          project: { worktreeModel: '', readOnlyModel: '', reviewModel: '' },
        },
      };
    },
  };

  vm.runInNewContext(
    `
    const API_WRITE_TIMEOUT_MS = 12000;
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = ${JSON.stringify(locale)};
    const L = () => I18N[curLocale] || I18N.en;

    let workspace = '/demo/repo';
    let activeScopeKey = '/demo/repo';
    let lastHasGitRepo = true;
    let lastSnap = { coordinator: { conversationId: 'conv-coord-ui' } };
    let selectableModels = [];
    const pendingModelByThread = new Map();
    let settingsScreenOpen = true;
    let settingsScope = 'global';
    let loadedSettingsData = null;
    let settingsSaving = false;
    let settingsDirtyByUser = false;
    let settingsWorktreeGroups = [];
    let settingsReadOnlyGroups = [];
    let settingsReviewGroups = [];
    let dispatchModelGroups = [];
    let dispatchThreadMode = 'worktree';

    const elSettingsScreen = document.getElementById('settings-screen');
    const elSettingsScopeToggle = document.getElementById('settings-scope-toggle');
    const elBtnScopeGlobal = document.getElementById('btn-scope-global');
    const elBtnScopeProject = document.getElementById('btn-scope-project');
    const elSetWorktree = document.getElementById('set-worktree-model');
    const elSetWorktreeTier = document.getElementById('set-worktree-tier');
    const elSetReadOnly = document.getElementById('set-readonly-model');
    const elSetReadOnlyTier = document.getElementById('set-readonly-tier');
    const elSetReview = document.getElementById('set-review-model');
    const elSetReviewTier = document.getElementById('set-review-tier');
    const elFModel = document.getElementById('f-model');
    const elFTier = document.getElementById('f-tier');
    const elFBranchField = document.getElementById('f-branch-field');
    const elBtnModeWorktree = document.getElementById('btn-mode-worktree');
    const elBtnModeReadOnly = document.getElementById('btn-mode-readonly');
    const elBtnModeReview = document.getElementById('btn-mode-review');
    const elLblFModeHint = document.getElementById('lbl-f-mode-hint');
    const elBtnSettingsSave = document.getElementById('btn-settings-save');
    const elBtnSettingsReset = document.getElementById('btn-settings-reset');
    const elBtnSettingsRefreshModels = document.getElementById('btn-settings-refresh-models');
    const elSettingsErr = document.getElementById('settings-err');
    const elSettingsInheritNote = document.getElementById('settings-inherit-note');

    ${appJs.slice(fmtStart, fmtEnd)}
    ${appJs.slice(catStart, catEnd)}
    ${appJs.slice(setStart, setEnd)}
    ${appJs.slice(saveStart, saveEnd)}

    this.ui = {
      setCatalog: (models) => { selectableModels = models; },
      setSettingsScope: (sc) => { settingsScope = sc; },
      setLoadedSettingsData: (d) => { loadedSettingsData = d; },
      formatModelDisplay,
      sanitizeModelDisplayText,
      buildModelFamilyGroups,
      resolveModelFamilySelection,
      buildComposerModelMenuData,
      matchesLiveThreadModel,
      isModelActiveForThread,
      getModelByIdFromCatalog,
      getCoordinatorModelDisplayName,
      resolveSettingsModelDisplay,
      renderSettingsScreen,
      submitSettingsSave,
      readSettingsSlotValue,
      populateDispatchModelSelect,
      readDispatchModelValue,
    };
    `,
    ctx,
  );

  return { ui: ctx.ui, getEl, postedPayloads };
}

test('Issue #21 P0: isolated data dirs (agy-lab, custom sandbox, gemini-only, cross-path) resolve consistently across ls-client, transcript, and store', async (t) => {
  const tempRoot = createTempSandbox(t, 'pt-iso-');

  // 1. ANTIGRAVITY_APP_DATA_DIR=~/.gemini/agy-lab without ANTIGRAVITY_GEMINI_DIR
  const agyGemini = join(tempRoot, '.gemini');
  const agyLabData = join(agyGemini, 'agy-lab');
  mkdirSync(join(agyLabData, 'daemon'), { recursive: true });
  mkdirSync(join(agyGemini, 'config', 'projects'), { recursive: true });
  writeFileSync(
    join(agyLabData, 'daemon', 'hub_agy.json'),
    JSON.stringify({ pid: process.pid, httpPort: 41234, csrfToken: 'agy-csrf' }),
    'utf8',
  );
  writeFileSync(
    join(agyGemini, 'config', 'projects', 'proj-agy-1.json'),
    JSON.stringify({ id: 'proj-agy-1', name: 'AGY Lab Project' }),
    'utf8',
  );
  writeFileSync(
    join(agyGemini, 'config', 'config.json'),
    JSON.stringify({ userSettings: { language: 'zh-CN' } }),
    'utf8',
  );

  delete process.env.ANTIGRAVITY_GEMINI_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = `  ${agyLabData}  `;
  resetLsEndpointCache();
  resetProjectMetadataCache();

  assert.equal(getAppDataDir(), agyLabData);
  assert.equal(getTranscriptAppDataDir(), agyLabData);
  assert.equal(getGeminiDir(), agyGemini);
  assert.equal(resolveLsEndpoint()?.address, '127.0.0.1:41234');
  assert.equal((await getProjectMetadata('proj-agy-1')).name, 'AGY Lab Project');
  assert.equal(resolveAppLocale(), 'zh-CN');

  const convId = 'conv-iso-00000001';
  assert.equal(
    getTranscriptPath(convId),
    join(agyLabData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
  );

  // 2. Custom sandbox outside .gemini with parent config/ subdir
  const sandboxRoot = join(tempRoot, 'custom-sandbox');
  const sandboxData = join(sandboxRoot, 'data');
  mkdirSync(join(sandboxRoot, 'config', 'projects'), { recursive: true });
  mkdirSync(sandboxData, { recursive: true });
  writeFileSync(
    join(sandboxRoot, 'config', 'projects', 'proj-sbx-1.json'),
    JSON.stringify({ id: 'proj-sbx-1', name: 'Sandbox Project' }),
    'utf8',
  );
  writeFileSync(
    join(sandboxRoot, 'config', 'config.json'),
    JSON.stringify({ userSettings: { language: 'zh-TW' } }),
    'utf8',
  );

  delete process.env.ANTIGRAVITY_GEMINI_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = sandboxData;
  resetLsEndpointCache();
  resetProjectMetadataCache();

  assert.equal(getAppDataDir(), sandboxData);
  assert.equal(getGeminiDir(), sandboxRoot);
  assert.equal((await getProjectMetadata('proj-sbx-1')).name, 'Sandbox Project');
  assert.equal(resolveAppLocale(), 'zh-TW');

  // 3. Both ANTIGRAVITY_GEMINI_DIR and unrelated/case-differing ANTIGRAVITY_APP_DATA_DIR:
  //    explicit ANTIGRAVITY_APP_DATA_DIR must NEVER be overwritten with join(geminiDir, 'antigravity')
  const isoGemini = join(tempRoot, 'iso-gemini');
  const separateData = join(tempRoot, 'separate-profile', 'custom-data');
  mkdirSync(join(isoGemini, 'config'), { recursive: true });
  mkdirSync(separateData, { recursive: true });
  writeFileSync(
    join(isoGemini, 'config', 'config.json'),
    JSON.stringify({ userSettings: { language: 'en' } }),
    'utf8',
  );

  process.env.ANTIGRAVITY_GEMINI_DIR = isoGemini;
  process.env.ANTIGRAVITY_APP_DATA_DIR = separateData;
  assert.equal(getAppDataDir(), separateData);
  assert.equal(getTranscriptAppDataDir(), separateData);
  assert.equal(getGeminiDir(), isoGemini);
  assert.equal(resolveAppLocale(), 'en');

  // Case-variation / mixed-separator Windows-style path comparison also keeps explicit APP_DATA_DIR
  const casedGemini = isoGemini.toUpperCase();
  const casedSubData = join(isoGemini.toLowerCase(), 'agy-lab');
  assert.equal(
    getAppDataDir({
      ANTIGRAVITY_GEMINI_DIR: casedGemini,
      ANTIGRAVITY_APP_DATA_DIR: casedSubData,
    }),
    casedSubData,
  );

  // 4. Only ANTIGRAVITY_GEMINI_DIR set -> transcript & appDataDir both isolate to <geminiDir>/antigravity
  delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_GEMINI_DIR = isoGemini;
  const isoAppData = join(isoGemini, 'antigravity');
  const txDir = join(isoAppData, 'brain', 'conv-iso-only-001', '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  writeFileSync(
    join(txDir, 'transcript.jsonl'),
    JSON.stringify({
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      model: 'openai/gpt-5.3-codex',
      content: 'ok',
    }),
    'utf8',
  );

  assert.equal(getAppDataDir(), isoAppData);
  assert.equal(getTranscriptAppDataDir(), isoAppData);
  assert.equal(
    getTranscriptPath('conv-iso-only-001'),
    join(isoAppData, 'brain', 'conv-iso-only-001', '.system_generated', 'logs', 'transcript.jsonl'),
  );
  assert.deepEqual(extractTranscriptModel('conv-iso-only-001'), {
    displayName: '',
    modelSlug: 'openai/gpt-5.3-codex',
  });

  // 5. [P1-1] Single-layer isolated ANTIGRAVITY_APP_DATA_DIR remains idempotent before/after getStateDir()
  const singleLayerProfile = join(tempRoot, 'agy-profiles', 'account-a');
  mkdirSync(singleLayerProfile, { recursive: true });
  delete process.env.ANTIGRAVITY_GEMINI_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = singleLayerProfile;
  assert.equal(getAppDataDir(), singleLayerProfile);
  assert.equal(getGeminiDir(), singleLayerProfile);
  const createdStateDir = getStateDir();
  assert.equal(existsSync(createdStateDir), true);
  mkdirSync(join(singleLayerProfile, 'daemon'), { recursive: true });
  mkdirSync(join(singleLayerProfile, 'brain'), { recursive: true });
  assert.equal(
    getGeminiDir(),
    singleLayerProfile,
    'getGeminiDir() must remain idempotent after getStateDir()/daemon/brain creation',
  );

  // Direct tmpdir sandbox directory also stays self-contained
  const directTmpSandbox = mkdtempSync(join(tmpdir(), 'pt-direct-tmp-'));
  t.after(() => {
    try {
      rmSync(directTmpSandbox, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp lock
    }
  });
  process.env.ANTIGRAVITY_APP_DATA_DIR = directTmpSandbox;
  assert.equal(getGeminiDir(), directTmpSandbox);
  getStateDir();
  assert.equal(getGeminiDir(), directTmpSandbox);

  // Non-.gemini parent with config/ only escapes when appData lacks its own config/
  const customRootWithCfg = join(tempRoot, 'custom-root-cfg');
  const customSub = join(customRootWithCfg, 'custom-sub');
  mkdirSync(join(customRootWithCfg, 'config'), { recursive: true });
  mkdirSync(customSub, { recursive: true });
  process.env.ANTIGRAVITY_APP_DATA_DIR = customSub;
  assert.equal(getGeminiDir(), customRootWithCfg);
  mkdirSync(join(customSub, 'config'), { recursive: true });
  assert.equal(getGeminiDir(), customSub);
});

test('Issue #21 P1 + P2: placeholder enums never misdisplay as Gemini Pro, and U+00B7 middle dots are sanitized end-to-end', async (t) => {
  const tempRoot = createTempSandbox(t, 'pt-ph-dot-');
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'agy-lab');
  mkdirSync(join(appDataDir, 'project-threads'), { recursive: true });
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;

  const { ui } = loadThirdPartyUiHarness({ locale: 'zh-CN' });

  // 1. Direct formatModelDisplay parity
  assert.equal(formatModelDisplay('MODEL_PLACEHOLDER_M99'), 'MODEL_PLACEHOLDER_M99');
  assert.equal(ui.formatModelDisplay('MODEL_PLACEHOLDER_M99'), 'MODEL_PLACEHOLDER_M99');
  assert.notEqual(formatModelDisplay('MODEL_PLACEHOLDER_M99'), 'Gemini Pro');
  assert.notEqual(ui.formatModelDisplay('MODEL_PLACEHOLDER_M99'), 'Gemini Pro');

  // 2. sanitizeModelDisplayText strips leading/trailing/inner U+00B7 cleanly
  assert.equal(sanitizeModelDisplayText('GPT-5.3 Codex \u00b7 High'), 'GPT-5.3 Codex - High');
  assert.equal(sanitizeModelDisplayText('\u00b7 OpenAI\u00b7o3-pro \u00b7'), 'OpenAI - o3-pro');
  assert.equal(
    ui.sanitizeModelDisplayText('GPT-5.3 Codex \u00b7 High'),
    'GPT-5.3 Codex - High',
  );

  // 3. Settings display with savedLabels vs unknown placeholder
  saveSettings({
    defaults: {
      worktreeModel: 'MODEL_PLACEHOLDER_M99',
      readOnlyModel: 'MODEL_PLACEHOLDER_M100',
    },
    labels: {
      MODEL_PLACEHOLDER_M99: 'GPT-5.3 Codex \u00b7 High',
    },
  });
  const loaded = loadSettings();
  assert.equal(loaded.labels.MODEL_PLACEHOLDER_M99, 'GPT-5.3 Codex - High');
  assert.equal(JSON.stringify(loaded).includes('\u00b7'), false);

  ui.setLoadedSettingsData({
    settings: loaded,
    coordinatorModelDisplayName: 'GPT-5.3 \u00b7 Coordinator',
  });
  assert.equal(ui.resolveSettingsModelDisplay('MODEL_PLACEHOLDER_M99'), 'GPT-5.3 Codex - High');
  assert.equal(ui.resolveSettingsModelDisplay('MODEL_PLACEHOLDER_M100'), 'MODEL_PLACEHOLDER_M100');
  assert.equal(ui.getCoordinatorModelDisplayName(), 'GPT-5.3 - Coordinator');
  ui.setLoadedSettingsData({
    settings: loaded,
    coordinatorModelDisplayName: ' \u00b7 ',
  });
  assert.equal(ui.getCoordinatorModelDisplayName(), '');

  const appJsSrc = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  assert.match(appJsSrc, /rawCardModelRef[\s\S]*resolveSettingsModelDisplay/);
  assert.match(appJsSrc, /rawHdrModelRef[\s\S]*resolveSettingsModelDisplay/);
  assert.equal(appJsSrc.includes('\u00b7'), false);

  // 4. LS catalog & generator metadata & transcript sanitization
  const dirtyCatalog = {
    clientModelConfigs: [
      {
        label: 'GPT-5.3 Codex \u00b7 High',
        modelId: 'gpt-5.3-codex-high',
        modelOrAlias: { model: 'MODEL_PLACEHOLDER_M99' },
        tagTitle: 'OpenAI \u00b7 Sub',
        tagDescription: 'Via \u00b7 Custom LS',
        description: 'Reasoning \u00b7 Fast',
      },
    ],
    clientModelSorts: [
      {
        name: 'Recommended',
        groups: [
          {
            groupName: 'Custom \u00b7 Models',
            modelLabels: ['GPT-5.3 Codex \u00b7 High'],
          },
        ],
      },
    ],
    groupedModels: {
      'gpt-5.3-codex': {
        displayName: 'GPT-5.3 \u00b7 Codex',
        supportedThinkingLevels: [{ thinkingSuffix: 'high', thinkingDisplayName: 'High \u00b7 Plus' }],
      },
    },
  };
  const extracted = extractSelectableModels(dirtyCatalog);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].groupName, 'Custom - Models');
  assert.equal(JSON.stringify(extracted).includes('\u00b7'), false);

  const lookup = buildModelConfigLookup(dirtyCatalog);
  assert.equal(lookup.byEnum.get('MODEL_PLACEHOLDER_M99'), 'GPT-5.3 Codex - High');

  const genInfo = extractModelInfoFromGeneratorMetadata({
    generatorMetadata: [
      {
        chatModel: {
          model: 'MODEL_PLACEHOLDER_M99',
          modelDisplayName: 'GPT-5.3 Codex \u00b7 High',
        },
      },
    ],
  });
  assert.equal(genInfo.displayName, 'GPT-5.3 Codex - High');

  const groupsLib = buildModelFamilyGroups(extracted, {
    includeInherit: true,
    inheritLabel: 'Follow Coordinator (GPT-5.3 \u00b7 Codex)',
  });
  const groupsUi = ui.buildModelFamilyGroups(extracted, {
    includeInherit: true,
    inheritLabel: 'Follow Coordinator (GPT-5.3 \u00b7 Codex)',
  });
  assert.equal(JSON.stringify(groupsLib).includes('\u00b7'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(groupsUi)), JSON.parse(JSON.stringify(groupsLib)));

  const menuData = ui.buildComposerModelMenuData(extracted, null, {});
  assert.equal(JSON.stringify(menuData).includes('\u00b7'), false);

  // 5. Offline syncThreads with unmapped MODEL_PLACEHOLDER_M100 never stores or displays 'Gemini Pro'
  const reg = loadRegistry();
  reg.coordinators['__test_ph__'] = {
    key: '__test_ph__',
    conversationId: 'conv-coord-ph',
    workspacePath: '',
    title: '[Coordinator] PH',
  };
  reg.threads['thr-ph-unknown'] = {
    threadId: 'thr-ph-unknown',
    conversationId: 'conv-ph-unknown-01',
    coordinatorId: 'conv-coord-ph',
    workspaceKey: '__test_ph__',
    title: 'Unknown placeholder',
    model: 'MODEL_PLACEHOLDER_M100',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: '2026-11-28T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
  };
  reg.threads['thr-ph-dirty'] = {
    threadId: 'thr-ph-dirty',
    conversationId: 'conv-ph-dirty-02',
    coordinatorId: 'conv-coord-ph',
    workspaceKey: '__test_ph__',
    title: 'Dirty cached label',
    model: 'MODEL_PLACEHOLDER_M101',
    modelDisplayName: 'GPT-5.3 Codex \u00b7 High',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: '2026-11-28T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
  };
  reg.threads['thr-ph-dots'] = {
    threadId: 'thr-ph-dots',
    conversationId: 'conv-ph-dots-03',
    coordinatorId: 'conv-coord-ph',
    workspaceKey: '__test_ph__',
    title: 'Pure middle-dot cached label',
    model: '',
    modelDisplayName: ' \u00b7 ',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: '2026-11-28T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
  };
  reg.threads['thr-ph-arch-dirty'] = {
    threadId: 'thr-ph-arch-dirty',
    conversationId: 'conv-ph-arch-04',
    coordinatorId: 'conv-coord-ph',
    workspaceKey: '__test_ph__',
    title: 'Archived dirty label',
    model: 'MODEL_PLACEHOLDER_M101',
    modelDisplayName: 'GPT-5.3 \u00b7 Archived',
    runState: 'RUN_STATE_IDLE',
    archived: true,
    createdAt: '2026-11-28T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
  };
  reg.threads['thr-ph-arch-dots'] = {
    threadId: 'thr-ph-arch-dots',
    conversationId: 'conv-ph-arch-05',
    coordinatorId: 'conv-coord-ph',
    workspaceKey: '__test_ph__',
    title: 'Archived pure dots label',
    model: '',
    modelDisplayName: '\u00b7\u00b7',
    runState: 'RUN_STATE_IDLE',
    archived: true,
    createdAt: '2026-11-28T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
  };
  saveRegistry(reg);

  const snap = await syncThreads({ allWorkspaces: true, includeArchived: true });
  const tUnknown = snap.threads.find((x) => x.threadId === 'thr-ph-unknown');
  const tDirty = snap.threads.find((x) => x.threadId === 'thr-ph-dirty');
  const tDots = snap.threads.find((x) => x.threadId === 'thr-ph-dots');
  const tArchDirty = snap.threads.find((x) => x.threadId === 'thr-ph-arch-dirty');
  const tArchDots = snap.threads.find((x) => x.threadId === 'thr-ph-arch-dots');
  assert.equal(formatModelDisplay(tUnknown), 'MODEL_PLACEHOLDER_M100');
  assert.notEqual(formatModelDisplay(tUnknown), 'Gemini Pro');
  assert.equal(tDirty.modelDisplayName, 'GPT-5.3 Codex - High');
  assert.equal(tDots.modelDisplayName, '');
  assert.equal(tArchDirty.modelDisplayName, 'GPT-5.3 - Archived');
  assert.equal(tArchDots.modelDisplayName, '');
  assert.equal(JSON.stringify(snap).includes('\u00b7'), false);

  // [P2-1] Disk persistence self-heal: applySyncedThreadFieldsToFresh writes '' over pure U+00B7 on disk
  const persistedAfterSync = loadRegistry();
  assert.equal(persistedAfterSync.threads['thr-ph-dirty'].modelDisplayName, 'GPT-5.3 Codex - High');
  assert.equal(persistedAfterSync.threads['thr-ph-dots'].modelDisplayName, '');

  // Second getThreadDetail/syncThreads pass after healing must NOT keep dirty=true or rewrite registry.json
  const regPathAfterSync = join(getStateDir(), 'registry.json');
  const mtimeAfterFirstHeal = statSync(regPathAfterSync).mtimeMs;
  await getThreadDetail({ threadId: 'thr-ph-dots', workspaceKey: '__test_ph__', requireScope: true });
  assert.equal(statSync(regPathAfterSync).mtimeMs, mtimeAfterFirstHeal);

  // Inspecting archived dirty threads via getThreadDetail / getThreadMessages also heals disk to ''
  await getThreadDetail({ threadId: 'thr-ph-arch-dirty', workspaceKey: '__test_ph__', requireScope: true });
  await getThreadDetail({ threadId: 'thr-ph-arch-dots', workspaceKey: '__test_ph__', requireScope: true });

  // Also verify getThreadMessages() heals pure U+00B7 on disk for both active and archived (with usage) threads
  const regMsgHeal = loadRegistry();
  regMsgHeal.threads['thr-msg-active-dots'] = {
    threadId: 'thr-msg-active-dots',
    conversationId: 'conv-msg-active-dots',
    coordinatorId: 'conv-coord-ph',
    workspaceKey: '__test_ph__',
    title: 'Active message dots',
    model: '',
    modelDisplayName: ' \u00b7 ',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: '2026-11-28T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
  };
  regMsgHeal.threads['thr-msg-arch-dots'] = {
    threadId: 'thr-msg-arch-dots',
    conversationId: 'conv-msg-arch-dots',
    coordinatorId: 'conv-coord-ph',
    workspaceKey: '__test_ph__',
    title: 'Archived message dots with usage',
    model: '',
    modelDisplayName: '\u00b7\u00b7',
    usage: { totalTokens: 42 },
    runState: 'RUN_STATE_IDLE',
    archived: true,
    createdAt: '2026-11-28T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
  };
  saveRegistry(regMsgHeal);
  await getThreadMessages({ threadId: 'thr-msg-active-dots', workspaceKey: '__test_ph__', requireScope: true });
  await getThreadMessages({ threadId: 'thr-msg-arch-dots', workspaceKey: '__test_ph__', requireScope: true });
  const persistedAfterMsgs = loadRegistry();
  assert.equal(persistedAfterMsgs.threads['thr-ph-arch-dirty'].modelDisplayName, 'GPT-5.3 - Archived');
  assert.equal(persistedAfterMsgs.threads['thr-ph-arch-dots'].modelDisplayName, '');
  assert.equal(persistedAfterMsgs.threads['thr-msg-active-dots'].modelDisplayName, '');
  assert.equal(persistedAfterMsgs.threads['thr-msg-arch-dots'].modelDisplayName, '');
  const rawRegistryAfterMsgs = readFileSync(regPathAfterSync, 'utf8');
  assert.equal(rawRegistryAfterMsgs.includes('\u00b7'), false);
});

test('Issue #21 P1: hasKnownModelConflict and offline resolveInheritedCoordinatorModel preserve third-party models instead of dropping to pro', async (t) => {
  assert.equal(hasKnownModelConflict('GPT-5.3 Codex (High)', 'MODEL_PLACEHOLDER_M99'), false);
  assert.equal(hasKnownModelConflict('GPT-5.3 Codex (High)', 'openai/gpt-5.3-codex-2026'), false);
  assert.equal(hasKnownModelConflict('Gemini 4 Neon (Low)', 'claude-sonnet-4-6'), true);
  assert.equal(hasKnownModelConflict('GPT-5.3 Codex (Low)', 'gpt-5.3-codex-high'), true);
  assert.equal(hasKnownModelConflict('Qwen3 Coder 32B', 'openai/qwen3-coder:32b'), false);
  assert.equal(hasKnownModelConflict('Qwen3 Coder 32B', 'openrouter/anthropic/claude-sonnet-4-6'), true);
  assert.equal(hasKnownModelConflict('o3 (High)', 'OpenAI/o3-pro'), false);
  assert.equal(hasKnownModelConflict('o3 (High)', 'claude-sonnet-4-6'), true);
  assert.equal(hasKnownModelConflict('o4 (Medium)', 'gemini-4-neon-medium'), true);
  assert.equal(hasKnownModelConflict('DeepSeek R1', 'openrouter/deepseek/deepseek-r1'), false);
  // [P2-2] Multi-layer router + vendor prefixes do not cause false same-vendor conflict in splitModelCoreAndEffort
  assert.equal(hasKnownModelConflict('Claude Sonnet 4.6', 'openai/claude-sonnet-4-6'), false);
  assert.equal(hasKnownModelConflict('Claude Sonnet 4.6', 'openrouter/anthropic/claude-sonnet-4-6'), false);
  assert.equal(hasKnownModelConflict('Claude Sonnet 4.6', 'openrouter/anthropic/claude-opus-4-6'), true);
  assert.equal(hasKnownModelConflict('Gemini 3 Pro', 'google/gemini-3-pro'), false);
  assert.equal(hasKnownModelConflict('Gemini 3 Pro', 'vertex_ai/google/gemini-3-flash'), true);

  // Mid-thread RPC switch between two placeholders still drops stale settings label
  assert.deepEqual(
    extractModelFromSteps([
      {
        type: 'USER_INPUT',
        content:
          '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to GPT-5.3 Codex (High).\n</USER_SETTINGS_CHANGE>',
      },
      { type: 'PLANNER_RESPONSE', model: 'MODEL_PLACEHOLDER_M99', content: 'step 1' },
      { type: 'PLANNER_RESPONSE', model: 'MODEL_PLACEHOLDER_M100', content: 'step 2' },
    ]),
    { displayName: '', modelSlug: 'MODEL_PLACEHOLDER_M100' },
  );

  // Offline coordinator inheritance with third-party slug & placeholder preserves real model
  const tempRoot = createTempSandbox(t, 'pt-inh-tp-');
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'agy-lab');
  mkdirSync(join(appDataDir, 'project-threads'), { recursive: true });
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;

  const coordConvId = 'conv-coord-tp-001';
  const txDir = join(appDataDir, 'brain', coordConvId, '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  writeFileSync(
    join(txDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content:
          '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to GPT-5.3 Codex (High).\n</USER_SETTINGS_CHANGE>\n<USER_REQUEST>Investigate</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'openai/gpt-5.3-codex-2026',
        content: 'Done',
      }),
    ].join('\n'),
    'utf8',
  );

  const reg = loadRegistry();
  reg.coordinators['__tp_inh__'] = {
    key: '__tp_inh__',
    conversationId: coordConvId,
    workspacePath: '',
    title: '[Coordinator] TP',
  };
  saveRegistry(reg);

  const inheritedSlug = await resolveInheritedCoordinatorModel({
    coordinatorId: coordConvId,
    catalogModels: [],
  });
  assert.equal(inheritedSlug.model, 'openai/gpt-5.3-codex-2026');
  assert.equal(inheritedSlug.displayName, 'GPT-5.3 Codex (High)');
  assert.equal(inheritedSlug.source, 'transcript');

  // Placeholder in transcript also preserves placeholder enum + displayName offline
  writeFileSync(
    join(txDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content:
          '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to ChatGPT Codex.\n</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'MODEL_PLACEHOLDER_M99',
        content: 'Done',
      }),
    ].join('\n'),
    'utf8',
  );
  const inheritedPh = await resolveInheritedCoordinatorModel({
    coordinatorId: coordConvId,
    catalogModels: [],
  });
  assert.equal(inheritedPh.model, 'MODEL_PLACEHOLDER_M99');
  assert.equal(inheritedPh.modelEnum, 'MODEL_PLACEHOLDER_M99');
  assert.equal(inheritedPh.displayName, 'ChatGPT Codex');
});

test('Issue #21 P1: isModelRejectionError & CreateConversation fallback preserve projectId for ConnectRPC errors and pure slugs while propagating network/auth errors', async (t) => {
  assert.equal(isModelRejectionError(new Error('HTTP 400 invalid_argument')), true);
  assert.equal(isModelRejectionError(new Error('HTTP 422 unrecognized enum value')), true);
  assert.equal(isModelRejectionError(new Error('HTTP 404 model not found')), true);
  assert.equal(isModelRejectionError(new Error('HTTP 500 resolveProductAPIModel: unknown model')), true);
  assert.equal(isModelRejectionError(new Error('HTTP 401 unauthenticated')), false);
  assert.equal(isModelRejectionError(new Error('HTTP 404 page not found')), false);
  assert.equal(isModelRejectionError(new Error('HTTP 400 project not found')), false);
  assert.equal(isModelRejectionError(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })), false);

  const tempRoot = createTempSandbox(t, 'pt-disp-tp-');
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'agy-lab');
  mkdirSync(join(appDataDir, 'project-threads'), { recursive: true });
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;

  let nextCreateMode = 'reject_invalid_arg';
  let rejectCascadeSend = false;
  const createRequests = [];
  const cascadeSends = [];
  const deleteRequests = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        res.end(
          JSON.stringify({
            clientModelConfigs: [
              {
                label: 'OpenAI o3-pro',
                modelId: 'OpenAI/o3-pro',
              },
              {
                label: 'GPT-5.3 Codex',
                modelId: 'gpt-5.3-codex',
                modelOrAlias: { model: 'MODEL_PLACEHOLDER_M99' },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        createRequests.push(payload);
        if (nextCreateMode === 'reject_project_generic_400' && payload.projectId) {
          res.statusCode = 400;
          res.end(JSON.stringify({ code: 'invalid_argument', message: 'invalid_argument' }));
          return;
        }
        if (payload.model && payload.model !== 'pro') {
          if (nextCreateMode === 'reject_invalid_arg') {
            res.statusCode = 400;
            res.end(JSON.stringify({ code: 'invalid_argument', message: 'invalid_argument' }));
            return;
          }
          if (nextCreateMode === 'reject_unrecognized_enum') {
            res.statusCode = 422;
            res.end(JSON.stringify({ message: 'unrecognized enum' }));
            return;
          }
          if (nextCreateMode === 'reject_401') {
            res.statusCode = 401;
            res.end(JSON.stringify({ message: 'unauthenticated' }));
            return;
          }
        }
        if (nextCreateMode === 'reject_project' && payload.projectId) {
          res.statusCode = 400;
          res.end(JSON.stringify({ message: 'project not found' }));
          return;
        }
        res.end(
          JSON.stringify({
            conversation: {
              id: `conv-tp-${createRequests.length}`,
              state: { runState: 'RUN_STATE_RUNNING' },
            },
          }),
        );
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
        cascadeSends.push(payload);
        if (rejectCascadeSend) {
          res.statusCode = 500;
          res.end(JSON.stringify({ message: 'cascade dispatch failed' }));
          return;
        }
        res.end(JSON.stringify({ queued: true }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/DeleteConversation') {
        deleteRequests.push(payload);
        res.end(JSON.stringify({}));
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
              metadata: { projectId: 'proj-tp-123' },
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

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${server.address().port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-tp';
  t.after(() => new Promise((r) => server.close(r)));

  const reg = loadRegistry();
  reg.coordinators['project:proj-tp-123'] = {
    key: 'project:proj-tp-123',
    conversationId: 'conv-coord-tp-proj',
    projectId: 'proj-tp-123',
    workspacePath: '',
    title: '[Coordinator] TPProj',
  };
  saveRegistry(reg);

  // 1. Direct createConversation does NOT strip projectId and retry on model rejection
  await assert.rejects(
    () =>
      createConversation({
        projectId: 'proj-tp-123',
        title: 'Test',
        model: 'OpenAI/o3-pro',
        promptText: 'hi',
      }),
    /invalid_argument/,
  );
  assert.equal(createRequests.length, 1, 'Model rejection must NOT trigger projectId-stripping retry');

  // 2. dispatchThread with pure-slug model (no MODEL_* enum) falls back cleanly and preserves projectId!
  createRequests.length = 0;
  const thrPureSlug = await dispatchThread({
    coordinatorId: 'conv-coord-tp-proj',
    projectId: 'proj-tp-123',
    title: 'Pure slug dispatch',
    taskPrompt: 'Analyze architecture',
    model: 'OpenAI/o3-pro',
    createWorktree: false,
  });
  assert.equal(createRequests.length, 2);
  assert.equal(createRequests[0].projectId, 'proj-tp-123');
  assert.equal(createRequests[0].model, 'OpenAI/o3-pro');
  assert.equal(createRequests[1].projectId, 'proj-tp-123', 'Fallback CreateConversation must keep projectId');
  assert.equal(createRequests[1].model, 'pro');
  assert.equal(createRequests[1].prompt, undefined);
  assert.equal(thrPureSlug.projectId, 'proj-tp-123');
  assert.equal(thrPureSlug.model, 'OpenAI/o3-pro');
  assert.equal(thrPureSlug.modelDisplayName, 'OpenAI o3-pro');
  assert.deepEqual(cascadeSends.at(-1).cascadeConfig, {
    plannerConfig: {
      requestedModel: { model: 'OpenAI/o3-pro' },
    },
  });

  // 3. HTTP 422 unrecognized enum triggers fallback with planModel + requestedModel
  nextCreateMode = 'reject_unrecognized_enum';
  const thrEnum422 = await dispatchThread({
    coordinatorId: 'conv-coord-tp-proj',
    projectId: 'proj-tp-123',
    title: 'Placeholder 422 dispatch',
    taskPrompt: 'Check fallback',
    model: 'gpt-5.3-codex',
    createWorktree: false,
  });
  assert.equal(thrEnum422.modelDisplayName, 'GPT-5.3 Codex');
  assert.equal(cascadeSends.at(-1).cascadeConfig?.plannerConfig?.planModel, 'MODEL_PLACEHOLDER_M99');

  // 4. HTTP 401 auth error must NOT fall back and must NOT strip projectId to retry
  nextCreateMode = 'reject_401';
  const beforeCount = createRequests.length;
  await assert.rejects(
    () =>
      dispatchThread({
        coordinatorId: 'conv-coord-tp-proj',
        projectId: 'proj-tp-123',
        title: 'Auth error',
        taskPrompt: 'Should fail',
        model: 'OpenAI/o3-pro',
        createWorktree: false,
      }),
    /401|unauthenticated/,
  );
  assert.equal(createRequests.length, beforeCount + 1);

  // 5. Genuine project scope rejection still strips projectId and succeeds on retry
  nextCreateMode = 'reject_project';
  const beforeProjCount = createRequests.length;
  const createdWithoutProj = await createConversation({
    projectId: 'proj-tp-123',
    title: 'Project fallback',
    model: 'pro',
    promptText: 'hi',
  });
  assert.ok(createdWithoutProj?.id);
  assert.equal(createRequests.length, beforeProjCount + 2);
  assert.equal(createRequests.at(-2).projectId, 'proj-tp-123');
  assert.equal(createRequests.at(-1).projectId, undefined);

  // 6. [P1-2] Standard tier alias ('pro'/'flash') encountering generic HTTP 400 invalid_argument on bad projectId STILL retries without projectId
  nextCreateMode = 'reject_project_generic_400';
  const beforeTierProjCount = createRequests.length;
  const createdTierWithoutProj = await createConversation({
    projectId: 'proj-tp-stale',
    title: 'Tier alias project fallback',
    model: 'pro',
    promptText: 'hi',
  });
  assert.ok(createdTierWithoutProj?.id);
  assert.equal(createRequests.length, beforeTierProjCount + 2);
  assert.equal(createRequests.at(-2).projectId, 'proj-tp-stale');
  assert.equal(createRequests.at(-1).projectId, undefined);

  // 7. [P1-2] Cascade fallback cleans up orphan empty conversation when SendUserCascadeMessage fails
  nextCreateMode = 'reject_invalid_arg';
  rejectCascadeSend = true;
  deleteRequests.length = 0;
  await assert.rejects(
    () =>
      dispatchThread({
        coordinatorId: 'conv-coord-tp-proj',
        projectId: 'proj-tp-123',
        title: 'Cascade fail cleanup',
        taskPrompt: 'Fail cascade dispatch',
        model: 'OpenAI/o3-pro',
        createWorktree: false,
      }),
    /cascade dispatch failed/,
  );
  const expectedOrphanId = `conv-tp-${createRequests.length}`;
  assert.deepEqual(deleteRequests, [{ conversationId: expectedOrphanId }]);

  // 8. [P1-2] Worktree dispatch also rolls back both orphan conversation AND freshly created worktree/branch on Cascade failure
  const rollbackRepo = join(tempRoot, 'wt-rollback-repo');
  mkdirSync(rollbackRepo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: rollbackRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: rollbackRepo });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: rollbackRepo });
  writeFileSync(join(rollbackRepo, 'README.md'), '# Rollback\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: rollbackRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: rollbackRepo });

  deleteRequests.length = 0;
  await assert.rejects(
    () =>
      dispatchThread({
        coordinatorId: 'conv-coord-tp-proj',
        workspacePath: rollbackRepo,
        title: 'Worktree cascade fail rollback',
        taskPrompt: 'Trigger rollback',
        model: 'OpenAI/o3-pro',
        createWorktree: true,
      }),
    /cascade dispatch failed/,
  );
  const expectedWtOrphanId = `conv-tp-${createRequests.length}`;
  assert.deepEqual(deleteRequests, [{ conversationId: expectedWtOrphanId }]);
  assert.equal(
    execFileSync('git', ['branch', '--list', 'thread/*'], { cwd: rollbackRepo, encoding: 'utf8' }).trim(),
    '',
    'Fresh worktree thread branch must be rolled back after Cascade failure',
  );
  const wtListOut = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: rollbackRepo,
    encoding: 'utf8',
  });
  assert.equal(
    wtListOut.split('worktree ').filter(Boolean).length,
    1,
    'Fresh worktree directory must be removed after Cascade failure',
  );

  // 9. [thr-138 P1-1] Pre-existing local branch passed explicitly via `branch`: rollback removes freshly created worktree ONLY and preserves existing branch + commits
  execFileSync('git', ['checkout', '-b', 'existing-feature'], { cwd: rollbackRepo });
  writeFileSync(join(rollbackRepo, 'feature-wip.txt'), 'unmerged wip\n', 'utf8');
  execFileSync('git', ['add', 'feature-wip.txt'], { cwd: rollbackRepo });
  execFileSync('git', ['commit', '-m', 'wip on existing branch'], { cwd: rollbackRepo });
  const existingBranchSha = execFileSync('git', ['rev-parse', 'existing-feature'], {
    cwd: rollbackRepo,
    encoding: 'utf8',
  }).trim();
  execFileSync('git', ['checkout', 'main'], { cwd: rollbackRepo });

  deleteRequests.length = 0;
  await assert.rejects(
    () =>
      dispatchThread({
        coordinatorId: 'conv-coord-tp-proj',
        workspacePath: rollbackRepo,
        title: 'Existing branch rollback protect',
        taskPrompt: 'Trigger rollback with existing branch',
        branch: 'existing-feature',
        model: 'OpenAI/o3-pro',
        createWorktree: true,
      }),
    /cascade dispatch failed/,
  );
  assert.deepEqual(deleteRequests, [{ conversationId: `conv-tp-${createRequests.length}` }]);
  assert.equal(
    execFileSync('git', ['branch', '--list', 'existing-feature'], { cwd: rollbackRepo, encoding: 'utf8' })
      .replace(/^\*?\s+/, '')
      .trim(),
    'existing-feature',
    'Pre-existing local branch must NEVER be deleted during worktree rollback',
  );
  assert.equal(
    execFileSync('git', ['rev-parse', 'existing-feature'], { cwd: rollbackRepo, encoding: 'utf8' }).trim(),
    existingBranchSha,
    'Pre-existing local branch commit SHA must remain intact',
  );
  assert.equal(
    execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: rollbackRepo, encoding: 'utf8' })
      .split('worktree ')
      .filter(Boolean).length,
    1,
    'Freshly added worktree directory should still be removed and pruned cleanly',
  );

  // 10. [thr-138 P1-1] Pre-existing worktree directory + branch is ALSO preserved if dispatch fails
  execFileSync('git', ['branch', 'existing-wt-keep', 'existing-feature'], { cwd: rollbackRepo });
  const preExistingWtDir = join(tempRoot, '.worktrees', 'wt-rollback-repo', 'thr-003-preexisting-dir-protect');
  mkdirSync(join(tempRoot, '.worktrees', 'wt-rollback-repo'), { recursive: true });
  execFileSync('git', ['worktree', 'add', preExistingWtDir, 'existing-wt-keep'], { cwd: rollbackRepo });
  writeFileSync(join(preExistingWtDir, 'untracked-wip.txt'), 'keep me\n', 'utf8');

  deleteRequests.length = 0;
  await assert.rejects(
    () =>
      dispatchThread({
        coordinatorId: 'conv-coord-tp-proj',
        workspacePath: rollbackRepo,
        title: 'Preexisting dir protect',
        taskPrompt: 'Preserve preexisting worktree dir',
        branch: 'existing-wt-keep',
        model: 'OpenAI/o3-pro',
        createWorktree: true,
      }),
    /cascade dispatch failed/,
  );
  assert.equal(existsSync(preExistingWtDir), true, 'Pre-existing worktree directory must NOT be deleted');
  assert.equal(existsSync(join(preExistingWtDir, 'untracked-wip.txt')), true);
  assert.equal(
    execFileSync('git', ['branch', '--list', 'existing-wt-keep'], { cwd: rollbackRepo, encoding: 'utf8' })
      .replace(/^[+*]?\s+/, '')
      .trim(),
    'existing-wt-keep',
  );
});

test('Issue #21 P2: pure-slug models (without MODEL_* enum, uppercase/slash/colon, single-variant) work across Settings, UI, and SendUserCascadeMessage model switching', async (t) => {
  const tempRoot = createTempSandbox(t, 'pt-slug-e2e-');
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'agy-lab');
  mkdirSync(join(appDataDir, 'project-threads'), { recursive: true });
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;

  const pureSlugCatalog = [
    {
      id: 'gpt-5.3-codex',
      modelId: 'gpt-5.3-codex',
      modelEnum: '',
      modelAlias: '',
      modelOrAlias: null,
      label: 'GPT-5.3 Codex',
    },
    {
      id: 'OpenAI/o3-pro',
      modelId: 'OpenAI/o3-pro',
      modelEnum: '',
      modelAlias: '',
      modelOrAlias: null,
      label: 'OpenAI o3-pro',
    },
    {
      id: 'Qwen3-Coder:32b',
      modelId: 'Qwen3-Coder:32b',
      modelEnum: '',
      modelAlias: '',
      modelOrAlias: null,
      label: 'Qwen3 Coder 32B',
    },
  ];

  // 1. Offline canonicalization & catalog entry never demote OpenAI/o3-pro or Qwen3-Coder:32b to 'pro'
  assert.deepEqual(canonicalizeModelForSettings('OpenAI/o3-pro', []), {
    value: 'OpenAI/o3-pro',
    label: '',
  });
  assert.deepEqual(canonicalizeModelForSettings('Qwen3-Coder:32b', pureSlugCatalog), {
    value: 'Qwen3-Coder:32b',
    label: 'Qwen3 Coder 32B',
  });

  // 2. Frontend UI: single-variant pure slug selection, save with labels, offline reload echo, and dispatch select
  const { ui, getEl, postedPayloads } = loadThirdPartyUiHarness({ locale: 'zh-CN' });
  ui.setCatalog(pureSlugCatalog);
  ui.setLoadedSettingsData({
    scopeKey: '/demo/repo',
    settings: {
      defaults: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' },
      projects: {},
    },
    effective: {
      scopeKey: '/demo/repo',
      worktreeModel: 'inherit',
      readOnlyModel: 'inherit',
      reviewModel: 'inherit',
      global: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' },
      project: { worktreeModel: '', readOnlyModel: '', reviewModel: '' },
    },
  });
  ui.renderSettingsScreen(true);

  const grpO3 = buildModelFamilyGroups(pureSlugCatalog, { includeInherit: true }).find(
    (g) => g.defaultValue === 'OpenAI/o3-pro',
  );
  assert.ok(grpO3);
  assert.equal(grpO3.hasTiers, false);
  getEl('set-worktree-model').value = grpO3.key;
  getEl('set-worktree-tier').innerHTML = `<option value="OpenAI/o3-pro">Default</option>`;
  getEl('set-worktree-tier').value = 'OpenAI/o3-pro';
  getEl('set-worktree-tier').disabled = true;

  getEl('set-review-model').value = 'family:qwen3 coder 32b';
  getEl('set-review-tier').innerHTML = `<option value="Qwen3-Coder:32b">Default</option>`;
  getEl('set-review-tier').value = 'Qwen3-Coder:32b';
  getEl('set-review-tier').disabled = true;

  assert.equal(ui.readSettingsSlotValue('worktree'), 'OpenAI/o3-pro');
  assert.equal(ui.readSettingsSlotValue('review'), 'Qwen3-Coder:32b');

  await ui.submitSettingsSave(false);
  assert.equal(postedPayloads.length, 1);
  assert.equal(postedPayloads[0].payload.worktreeModel, 'OpenAI/o3-pro');
  assert.equal(postedPayloads[0].payload.reviewModel, 'Qwen3-Coder:32b');
  assert.deepEqual(JSON.parse(JSON.stringify(postedPayloads[0].payload.labels)), {
    'OpenAI/o3-pro': 'OpenAI o3-pro',
    'Qwen3-Coder:32b': 'Qwen3 Coder 32B',
  });

  // Persist via backend saveSettingsWithFastResponse WITHOUT live catalog -> preserves pure slug & submitted labels!
  const savedRes = await saveSettingsWithFastResponse({
    scope: 'global',
    worktreeModel: 'OpenAI/o3-pro',
    reviewModel: 'Qwen3-Coder:32b',
    labels: JSON.stringify(postedPayloads[0].payload.labels),
  });
  assert.equal(savedRes.ok, true);
  assert.equal(savedRes.settings.defaults.worktreeModel, 'OpenAI/o3-pro');
  assert.equal(savedRes.settings.labels['OpenAI/o3-pro'], 'OpenAI o3-pro');
  assert.equal(savedRes.effective.worktreeModel, 'OpenAI/o3-pro');
  assert.equal(savedRes.effective.worktreeModelLabel, 'OpenAI o3-pro');

  const offlineFallback = buildFallbackEffectiveSettings(loadSettings(), { catalogModels: [] });
  assert.equal(offlineFallback.worktreeModel, 'OpenAI/o3-pro');
  assert.equal(offlineFallback.worktreeModelLabel, 'OpenAI o3-pro');

  // Reopen UI offline -> synthetic group preserves saved label & value
  ui.setCatalog([]);
  ui.setLoadedSettingsData({
    scopeKey: '/demo/repo',
    settings: savedRes.settings,
    effective: savedRes.effective,
  });
  ui.renderSettingsScreen(true);
  assert.equal(ui.readSettingsSlotValue('worktree'), 'OpenAI/o3-pro');
  assert.equal(ui.readSettingsSlotValue('review'), 'Qwen3-Coder:32b');
  assert.equal(getEl('set-worktree-tier').disabled, true);
  assert.match(getEl('set-worktree-model').innerHTML, /OpenAI o3-pro/);

  // 3. Inline preview menu highlights active pure-slug model & dispatch select reads single-variant slug
  ui.setCatalog(pureSlugCatalog);
  ui.populateDispatchModelSelect();
  getEl('f-model').value = grpO3.key;
  getEl('f-tier').innerHTML = `<option value="OpenAI/o3-pro">Default</option>`;
  getEl('f-tier').value = 'OpenAI/o3-pro';
  assert.equal(ui.readDispatchModelValue(), 'OpenAI/o3-pro');

  const menuFamilies = ui.buildComposerModelMenuData(
    pureSlugCatalog,
    (tier) => {
      const m = ui.getModelByIdFromCatalog(tier.value);
      return m
        ? ui.isModelActiveForThread(m, {
            threadId: 'thr-pure-1',
            resolvedModel: 'OpenAI/o3-pro',
            modelDisplayName: 'OpenAI o3-pro',
            modelEnum: '',
          })
        : false;
    },
    {},
  );
  const activeMenuFam = menuFamilies.find((f) => f.singleModelKey === 'OpenAI/o3-pro');
  assert.ok(activeMenuFam);
  assert.equal(activeMenuFam.hasTiers, false);
  assert.equal(activeMenuFam.active, true);

  // 4. buildSendUserCascadeMessagePayload & sendThreadMessage pass pure slug without throwing
  assert.deepEqual(
    buildSendUserCascadeMessagePayload('conv-slug-1', 'Switch model', { model: 'OpenAI/o3-pro' }),
    {
      cascadeId: 'conv-slug-1',
      items: [{ text: 'Switch model' }],
      cascadeConfig: {
        plannerConfig: {
          requestedModel: { model: 'OpenAI/o3-pro' },
        },
      },
    },
  );

  const cascadePayloads = [];
  let rejectCascadeModel = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        res.end(
          JSON.stringify({
            clientModelConfigs: pureSlugCatalog.map((m) => ({
              label: m.label,
              modelId: m.modelId,
            })),
          }),
        );
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
        res.end(JSON.stringify({ generatorMetadata: [] }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
        if (rejectCascadeModel) {
          res.statusCode = 400;
          res.end(JSON.stringify({ message: 'invalid_argument: unknown model' }));
          return;
        }
        cascadePayloads.push(payload);
        res.end(JSON.stringify({ queued: true }));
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
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${server.address().port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-slug';
  t.after(() => new Promise((r) => server.close(r)));

  const reg = loadRegistry();
  reg.coordinators['__slug_test__'] = {
    key: '__slug_test__',
    conversationId: 'conv-coord-slug',
    workspacePath: '',
    title: '[Coordinator] Slug',
  };
  reg.threads['thr-slug-1'] = {
    threadId: 'thr-slug-1',
    conversationId: 'conv-thr-slug-1',
    coordinatorId: 'conv-coord-slug',
    workspaceKey: '__slug_test__',
    title: 'Pure slug follow-up',
    model: 'gpt-5.3-codex',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: '2026-11-28T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
  };
  saveRegistry(reg);

  const sendRes = await sendThreadMessage({
    threadId: 'thr-slug-1',
    message: 'Continue using o3-pro',
    model: 'OpenAI/o3-pro',
    modelDisplayName: 'OpenAI o3-pro',
  });
  assert.equal(sendRes.ok, true);
  assert.equal(sendRes.thread.resolvedModel, 'OpenAI/o3-pro');
  assert.equal(sendRes.thread.modelDisplayName, 'OpenAI o3-pro');
  assert.deepEqual(cascadePayloads.at(-1).cascadeConfig, {
    plannerConfig: {
      requestedModel: { model: 'OpenAI/o3-pro' },
    },
  });

  // sendUserCascadeMessage resolving by human label also passes modelId cleanly
  await sendUserCascadeMessage('conv-thr-slug-1', 'Switch by label', {
    model: 'Qwen3 Coder 32B',
  });
  assert.deepEqual(cascadePayloads.at(-1).cascadeConfig, {
    plannerConfig: {
      requestedModel: { model: 'Qwen3-Coder:32b' },
    },
  });

  // Upstream rejection returns clear, actionable error rather than silent drop
  rejectCascadeModel = true;
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-slug-1',
        message: 'Reject custom slug',
        model: 'gpt-5.3-codex',
      }),
    /rejected custom model "gpt-5\.3-codex"/i,
  );
});

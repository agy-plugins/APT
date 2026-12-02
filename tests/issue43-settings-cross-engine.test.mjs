import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import { parseCodexModelAndEffort } from '../lib/engines/codex-engine.mjs';
import {
  buildSendUserCascadeMessagePayload,
  hasConcretePlannerConfig,
  resetModelConfigCache,
  sendUserCascadeMessage,
} from '../lib/ls-client.mjs';
import {
  buildFallbackEffectiveSettings,
  canonicalizeModelForSettings,
  dispatchThread,
  loadRegistry,
  loadSettings,
  normalizeKey,
  saveRegistry,
  saveSettings,
  saveSettingsWithFastResponse,
} from '../lib/store.mjs';

const APP_JS_PATH = new URL('../sidecars/threads/app.js', import.meta.url);

function createTempEnv(t, prefix = 'pt-issue43-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  resetModelConfigCache();

  t.after(() => {
    resetModelConfigCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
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

function extractBalancedFn(source, fnName) {
  let start = source.indexOf(`async function ${fnName}(`);
  if (start === -1) start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `Expected function ${fnName} in app.js`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let i = bodyStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function body for ${fnName}`);
}

/**
 * Creates a Mock DOM element whose `<select>` mimics real-world test mocks:
 * supports `dataset` optionally (`withDataset`), `getAttribute/setAttribute` optionally (`withAttrs`).
 */
function makeMockElement(id = '', { withDataset = false, withAttrs = true } = {}) {
  const cls = new Set();
  const attrs = new Map();
  let inner = '';
  let value = '';
  const el = {
    id,
    hidden: false,
    disabled: false,
    selectedIndex: 0,
    title: '',
    textContent: '',
    options: [],
    classList: {
      add: (...names) => names.forEach((n) => cls.add(n)),
      remove: (...names) => names.forEach((n) => cls.delete(n)),
      toggle: (name, force) => {
        if (force === true) cls.add(name);
        else if (force === false) cls.delete(name);
        else if (cls.has(name)) cls.delete(name);
        else cls.add(name);
      },
      contains: (name) => cls.has(name),
    },
    get value() {
      return value;
    },
    set value(v) {
      value = String(v ?? '');
    },
    get innerHTML() {
      return inner;
    },
    set innerHTML(html) {
      inner = String(html ?? '');
      const opts = [];
      const re = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
      let m;
      while ((m = re.exec(inner)) !== null) {
        const valMatch = m[1].match(/\bvalue=["']([^"']*)["']/i);
        const rawVal = valMatch ? valMatch[1] : '';
        opts.push({
          value: rawVal
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>'),
          text: m[2]
            .replace(/<[^>]+>/g, '')
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>'),
        });
      }
      if (opts.length > 0 || inner === '') {
        el.options = opts;
        if (opts.length > 0 && !opts.some((o) => o.value === value)) {
          value = opts[0].value;
          el.selectedIndex = 0;
        }
      }
    },
    addEventListener: () => {},
  };
  if (withDataset) el.dataset = {};
  if (withAttrs) {
    el.setAttribute = (k, v) => attrs.set(k, String(v));
    el.getAttribute = (k) => attrs.get(k) ?? null;
    el.removeAttribute = (k) => attrs.delete(k);
  }
  return el;
}

function loadSettingsHarness({
  withDataset = false,
  withAttrs = true,
  onSettingsFetch = null,
  onPostApi = null,
} = {}) {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const fmtStart = appJs.indexOf('function formatModelDisplay(');
  const fmtEnd = appJs.indexOf('function normalizeActivityText(', fmtStart);
  const catStart = appJs.indexOf('function matchesLiveThreadModel(');
  const catEnd = appJs.indexOf('const MODEL_MENU_SUB_WIDTH', catStart);
  const setStart = appJs.indexOf('function getCurrentEffectiveSettings(');
  const setEnd = appJs.indexOf('async function loadSelectableModels(', setStart);

  for (const [label, pos] of [
    ['i18nStart', i18nStart],
    ['i18nEnd', i18nEnd],
    ['fmtStart', fmtStart],
    ['fmtEnd', fmtEnd],
    ['catStart', catStart],
    ['catEnd', catEnd],
    ['setStart', setStart],
    ['setEnd', setEnd],
  ]) {
    assert.notEqual(pos, -1, `Missing slice marker ${label}`);
  }

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      const isSelect = /-(?:model|tier|engine)$/.test(id);
      elements.set(
        id,
        makeMockElement(id, {
          withDataset: withDataset,
          withAttrs: isSelect ? withAttrs : true,
        }),
      );
    }
    return elements.get(id);
  };

  const posted = [];
  const docObj = {
    getElementById: getEl,
    activeElement: null,
  };

  const agyCatalog = [
    {
      id: 'gemini-4-hydrogen-xhigh',
      modelId: 'gemini-4-hydrogen-xhigh',
      modelEnum: 'MODEL_PLACEHOLDER_M528',
      label: 'Gemini 4 Hydrogen (XHigh)',
      familyName: 'Gemini 4 Hydrogen',
      thinkingLevel: 'XHigh',
      isDefault: true,
    },
    {
      id: 'claude-opus-4-6-thinking',
      modelId: 'claude-opus-4-6-thinking',
      modelEnum: 'MODEL_PLACEHOLDER_M40',
      label: 'Claude Opus 4.6 (Thinking)',
      familyName: 'Claude 4.6',
      thinkingLevel: 'Thinking',
    },
    {
      id: 'claude-opus-4-6',
      modelId: 'claude-opus-4-6',
      modelEnum: 'MODEL_PLACEHOLDER_M39',
      label: 'Claude Opus 4.6',
      familyName: 'Claude 4.6',
      thinkingLevel: 'Standard',
    },
  ];

  const codexProbeInit = {
    ok: true,
    installed: true,
    loginStatus: { loggedIn: true },
    modelsSource: 'bundled',
    config: { model: 'gpt-5.4', model_reasoning_effort: 'medium' },
    models: [
      {
        slug: 'gpt-5.4',
        displayName: 'GPT-5.4',
        defaultReasoningLevel: 'medium',
        supportedReasoningLevels: [
          { effort: 'low' },
          { effort: 'medium' },
          { effort: 'high' },
          { effort: 'xhigh' },
        ],
      },
      {
        slug: 'gpt-5.3-codex',
        displayName: 'GPT-5.3 Codex',
        defaultReasoningLevel: 'medium',
        supportedReasoningLevels: [
          { effort: 'minimal' },
          { effort: 'low' },
          { effort: 'medium' },
          { effort: 'high' },
        ],
      },
    ],
  };

  const initialEffective = {
    scopeKey: 'C:/repo',
    scopeKind: 'workspace',
    projectName: 'repo',
    scopeLabel: 'repo',
    hasProjectOverride: false,
    coordinatorId: 'coord-1',
    coordinatorModel: 'gemini-4-hydrogen-xhigh',
    coordinatorModelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    worktreeModel: 'claude-opus-4-6-thinking',
    readOnlyModel: 'inherit',
    reviewModel: 'claude-opus-4-6',
    worktreeModelLabel: 'Claude Opus 4.6 (Thinking)',
    readOnlyModelLabel: 'Inherit',
    reviewModelLabel: 'Claude Opus 4.6',
    global: {
      worktreeModel: 'claude-opus-4-6-thinking',
      readOnlyModel: 'inherit',
      reviewModel: 'claude-opus-4-6',
      worktreeModelLabel: 'Claude Opus 4.6 (Thinking)',
      readOnlyModelLabel: 'Inherit',
      reviewModelLabel: 'Claude Opus 4.6',
    },
    project: { worktreeModel: '', readOnlyModel: '', reviewModel: '' },
    codex: {
      binaryPath: '',
      defaultModel: '',
      defaultReasoningEffort: '',
      worktreeSandboxMode: 'workspace-write',
      defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
      modeModels: {
        worktree: { model: '', reasoningEffort: '' },
        readonly: { model: '', reasoningEffort: '' },
        review: { model: '', reasoningEffort: '' },
      },
      hasProjectOverride: false,
      hasModeOverride: false,
      hasRuntimeOverride: false,
      global: {
        binaryPath: '',
        defaultModel: '',
        defaultReasoningEffort: '',
        worktreeSandboxMode: 'workspace-write',
        defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
        modeModels: {
          worktree: { model: '', reasoningEffort: '' },
          readonly: { model: '', reasoningEffort: '' },
          review: { model: '', reasoningEffort: '' },
        },
      },
      project: {},
    },
  };

  const ctx = {
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    Promise,
    URLSearchParams,
    document: docObj,
    esc: (s) =>
      String(s ?? '').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]),
      ),
    API_WRITE_TIMEOUT_MS: 10000,
    API_READ_TIMEOUT_MS: 8000,
    flashToast: () => {},
    clearToast: () => {},
    clearUpdateCardNotice: () => {},
    closeModelMenu: () => {},
    syncLiveDurationTimer: () => {},
    renderUpdateCard: () => {},
    loadSelectableModels: async () => agyCatalog,
    loadPluginUpdateStatus: async () => {},
    loadCodexProbe: async () => {},
    renderWatchdogSettingsCard: () => {},
    renderCodexSettingsCard: () => {},
    renderInstallGuardSettingsCard: () => {},
    refreshBoard: async () => {},
    closeThreadDrawer: () => {},
    resetExternalCodexState: () => {},
    syncHostConversationScope: async () => false,
    buildScopePayload: (extra = {}) => ({ workspace: 'C:/repo', ...extra }),
    applyLocale: () => {},
    inspectServerInfo: () => {},
    fetchJsonWithTimeout: async (url) => {
      if (typeof onSettingsFetch === 'function') {
        return onSettingsFetch(url);
      }
      return {
        data: {
          ok: true,
          locale: 'zh-CN',
          scopeKey: 'C:/repo',
          settings: {
            defaults: {
              worktreeModel: 'claude-opus-4-6-thinking',
              readOnlyModel: 'inherit',
              reviewModel: 'claude-opus-4-6',
            },
            codex: initialEffective.codex.global,
            projects: {},
            labels: {},
          },
          effective: initialEffective,
          coordinatorModelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
          coordinatorModel: 'gemini-4-hydrogen-xhigh',
        },
      };
    },
    postApi: async (postUrl, getUrl, payload, opts) => {
      posted.push({ postUrl, getUrl, payload: JSON.parse(JSON.stringify(payload)), opts });
      if (typeof onPostApi === 'function') {
        return onPostApi(postUrl, payload);
      }
      return {
        ok: true,
        scopeKey: 'C:/repo',
        settings: {
          defaults: {
            worktreeModel: payload.worktreeModel || 'inherit',
            readOnlyModel: payload.readOnlyModel || 'inherit',
            reviewModel: payload.reviewModel || 'inherit',
          },
          codex: payload.codex || initialEffective.codex.global,
          projects: {},
          labels: payload.labels || {},
        },
        effective: initialEffective,
        coordinatorModelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
        coordinatorModel: 'gemini-4-hydrogen-xhigh',
      };
    },
    setTimeout,
    clearTimeout,
  };

  vm.runInNewContext(
    `
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    function sanitizeModelDisplayText(s) {
      return String(s ?? '').replace(/\\s*\\u00b7+\\s*/g, ' - ').trim();
    }
    let selectableModels = ${JSON.stringify(agyCatalog)};
    let settingsScope = 'global';
    let settingsScreenOpen = true;
    let settingsSaving = false;
    let settingsDirtyByUser = false;
    let wdDirtyByUser = false;
    let codexDirtyByUser = false;
    let settingsLoadInFlight = null;
    let lastSettingsAutoLoadAt = 0;
    let settingsNeedsRefresh = false;
    let activeScopeKey = 'C:/repo';
    let workspace = 'C:/repo';
    let lastSnap = { projectName: 'repo', coordinator: { conversationId: 'coord-1' } };
    let loadedSettingsData = {
      settings: {
        defaults: {
          worktreeModel: 'claude-opus-4-6-thinking',
          readOnlyModel: 'inherit',
          reviewModel: 'claude-opus-4-6',
        },
        codex: ${JSON.stringify(initialEffective.codex.global)},
        projects: {},
        labels: {},
      },
      effective: ${JSON.stringify(initialEffective)},
      scopeKey: 'C:/repo',
      coordinatorModelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
      coordinatorModel: 'gemini-4-hydrogen-xhigh',
    };
    let settingsWorktreeGroups = [];
    let settingsReadOnlyGroups = [];
    let settingsReviewGroups = [];
    let dispatchModelGroups = [];
    let dispatchThreadMode = 'worktree';
    let dispatchEngineOverride = '';
    let dispatchModelSelectDirty = false;
    let lastDispatchModelSelectKey = '';
    let lastHasGitRepo = true;
    let lastCodexProbe = ${JSON.stringify(codexProbeInit)};
    let codexProbeLoading = false;
    let openThreadObj = null;
    let openThreadId = '';
    let boardScrollTop = 0;
    let serverCapabilities = new Set(['codex_engine']);

    const elBoardScreen = document.getElementById('board-screen');
    const elThreadScreen = document.getElementById('thread-screen');
    const elBoardBody = document.getElementById('board-body');
    const elDrawer = document.getElementById('dispatch-drawer');
    elDrawer.classList.add('open');
    const elSettingsScreen = document.getElementById('settings-screen');
    const elSettingsScopeToggle = document.getElementById('settings-scope-toggle');
    const elBtnScopeGlobal = document.getElementById('btn-scope-global');
    const elBtnScopeProject = document.getElementById('btn-scope-project');
    const elSetWorktreeEngine = document.getElementById('set-worktree-engine');
    const elSetWorktree = document.getElementById('set-worktree-model');
    const elSetWorktreeTier = document.getElementById('set-worktree-tier');
    const elSetReadOnlyEngine = document.getElementById('set-readonly-engine');
    const elSetReadOnly = document.getElementById('set-readonly-model');
    const elSetReadOnlyTier = document.getElementById('set-readonly-tier');
    const elSetReviewEngine = document.getElementById('set-review-engine');
    const elSetReview = document.getElementById('set-review-model');
    const elSetReviewTier = document.getElementById('set-review-tier');
    const elFModel = document.getElementById('f-model');
    const elFTier = document.getElementById('f-tier');
    const elFBranchField = document.getElementById('f-branch-field');
    const elBtnModeWorktree = document.getElementById('btn-mode-worktree');
    const elBtnModeReadOnly = document.getElementById('btn-mode-readonly');
    const elBtnModeReview = document.getElementById('btn-mode-review');
    const elLblFModeHint = document.getElementById('lbl-f-mode-hint');
    const elBtnEngineAgy = document.getElementById('btn-engine-agy');
    const elBtnEngineCodex = document.getElementById('btn-engine-codex');
    const elBtnSettingsSave = document.getElementById('btn-settings-save');
    const elBtnSettingsReset = document.getElementById('btn-settings-reset');
    const elBtnSettingsRefreshModels = document.getElementById('btn-settings-refresh-models');
    const elSettingsErr = document.getElementById('settings-err');
    const elWdSettingsErr = document.getElementById('wd-settings-err');
    const elSettingsInheritNote = document.getElementById('settings-inherit-note');

    ${extractBalancedFn(appJs, 'supportsCodexEngine')}
    ${extractBalancedFn(appJs, 'buildModelFamilyGroups')}
    ${extractBalancedFn(appJs, 'resolveModelFamilySelection')}
    ${appJs.slice(fmtStart, fmtEnd)}
    ${appJs.slice(catStart, catEnd)}
    ${appJs.slice(setStart, setEnd)}

    this.ui = {
      setScope: (s) => { settingsScope = s; },
      setLoadedSettingsData: (d) => { loadedSettingsData = d; },
      setActiveElement: (el) => { document.activeElement = el; },
      setDirty: (v) => { settingsDirtyByUser = Boolean(v); },
      getDirty: () => settingsDirtyByUser,
      getDraft: (scope, kind) => getSettingsRowDraft(scope, kind),
      resetSettingsRowDrafts,
      openSettingsScreen,
      loadSettingsData,
      renderSettingsScreen,
      renderSingleSettingsRow,
      onSettingsRowEngineChange,
      onSettingsRowModelChange,
      onSettingsRowTierChange,
      readSettingsSlotValue,
      readSettingsAgySlotValue,
      readSettingsCodexPair,
      submitSettingsSave,
      setDispatchThreadMode,
      setDispatchEngine,
      populateDispatchModelSelect,
      readDispatchModelValue,
      readDispatchReasoningEffortValue,
      resetDispatchModelSelect,
      syncDispatchCodexEffortSelect,
      populateSettingsModelPair,
      populateSettingsCodexModelPair,
      resolveSettingsOptionValue,
    };
    `,
    ctx,
  );

  return { ui: ctx.ui, getEl, posted, docObj };
}

test('Issue #43 A1: slow /api/settings response and cross-engine focus must not clobber drafts or leak bare Codex effort into Antigravity', async () => {
  let resolveSlowSettingsFetch;
  const slowFetchPromise = new Promise((resolve) => {
    resolveSlowSettingsFetch = resolve;
  });
  const { ui, getEl, posted } = loadSettingsHarness({
    onSettingsFetch: () => slowFetchPromise,
  });

  // 1. Open settings screen -> kicks off async loadSettingsData({ syncInputs: true })
  ui.openSettingsScreen();
  assert.equal(getEl('set-worktree-engine').value, 'antigravity');
  assert.equal(ui.readSettingsSlotValue('worktree'), 'claude-opus-4-6-thinking');

  // 2. Before slow /api/settings returns, user switches worktree engine to Codex and picks gpt-5.4 + xhigh
  getEl('set-worktree-engine').value = 'codex';
  ui.onSettingsRowEngineChange('worktree');
  getEl('set-worktree-model').value = 'gpt-5.4';
  ui.onSettingsRowModelChange('worktree');
  getEl('set-worktree-tier').value = 'xhigh';
  ui.onSettingsRowTierChange('worktree');
  assert.equal(ui.getDirty(), true);

  // 3. Slow /api/settings finally resolves with saved antigravity defaults
  resolveSlowSettingsFetch({
    data: {
      ok: true,
      locale: 'zh-CN',
      scopeKey: 'C:/repo',
      settings: {
        defaults: {
          worktreeModel: 'claude-opus-4-6-thinking',
          readOnlyModel: 'inherit',
          reviewModel: 'claude-opus-4-6',
        },
        codex: {
          defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
          modeModels: {
            worktree: { model: '', reasoningEffort: '' },
            readonly: { model: '', reasoningEffort: '' },
            review: { model: '', reasoningEffort: '' },
          },
        },
        projects: {},
      },
      effective: {
        scopeKey: 'C:/repo',
        worktreeModel: 'claude-opus-4-6-thinking',
        readOnlyModel: 'inherit',
        reviewModel: 'claude-opus-4-6',
        global: {
          worktreeModel: 'claude-opus-4-6-thinking',
          readOnlyModel: 'inherit',
          reviewModel: 'claude-opus-4-6',
        },
        project: { worktreeModel: '', readOnlyModel: '', reviewModel: '' },
        codex: {
          defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
          modeModels: {
            worktree: { model: '', reasoningEffort: '' },
            readonly: { model: '', reasoningEffort: '' },
            review: { model: '', reasoningEffort: '' },
          },
          global: {
            defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
            modeModels: {
              worktree: { model: '', reasoningEffort: '' },
              readonly: { model: '', reasoningEffort: '' },
              review: { model: '', reasoningEffort: '' },
            },
          },
          project: {},
        },
      },
      coordinatorModelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
      coordinatorModel: 'gemini-4-hydrogen-xhigh',
    },
  });
  await new Promise((r) => setTimeout(r, 15));

  // Unsaved user draft MUST survive slow /api/settings response!
  assert.equal(getEl('set-worktree-engine').value, 'codex');
  assert.equal(getEl('set-worktree-model').value, 'gpt-5.4');
  assert.equal(getEl('set-worktree-tier').value, 'xhigh');
  assert.notEqual(ui.readSettingsAgySlotValue('worktree', 'global'), 'xhigh');
  assert.equal(ui.readSettingsAgySlotValue('worktree', 'global'), 'claude-opus-4-6-thinking');

  // 4. Focus protection must protect same-engine Antigravity focus, NEVER block cross-engine Codex -> Antigravity rebuild!
  ui.setActiveElement(getEl('set-worktree-tier'));
  getEl('set-worktree-engine').value = 'antigravity';
  ui.onSettingsRowEngineChange('worktree');
  assert.equal(getEl('set-worktree-model').value, 'family:claude 4.6');
  assert.equal(getEl('set-worktree-tier').value, 'claude-opus-4-6-thinking');
  assert.equal(ui.readSettingsSlotValue('worktree'), 'claude-opus-4-6-thinking');

  // Same-engine focus protection still preserves active Antigravity select when re-rendering
  getEl('set-worktree-tier').value = 'claude-opus-4-6';
  ui.renderSettingsScreen(false);
  assert.equal(getEl('set-worktree-tier').value, 'claude-opus-4-6');

  // 5. Switch back to Codex & save -> worktreeModel in payload must be preserved Antigravity model, never xhigh!
  ui.setActiveElement(null);
  getEl('set-worktree-engine').value = 'codex';
  ui.onSettingsRowEngineChange('worktree');
  getEl('set-worktree-model').value = 'gpt-5.4';
  ui.onSettingsRowModelChange('worktree');
  getEl('set-worktree-tier').value = 'xhigh';
  ui.onSettingsRowTierChange('worktree');
  await ui.submitSettingsSave(false);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].payload.worktreeModel, 'claude-opus-4-6');
  assert.deepEqual(posted[0].payload.codex.modeModels.worktree, {
    model: 'gpt-5.4',
    reasoningEffort: 'xhigh',
  });
});

test('Issue #43 A2: resetSettingsRowDrafts + bidirectional engine switch uses real DOM renderedEngine as source of truth', () => {
  const { ui, getEl } = loadSettingsHarness();
  ui.renderSettingsScreen(true);

  // Switch worktree DOM to Codex (gpt-5.4 + xhigh) while saved engine is still antigravity
  getEl('set-worktree-engine').value = 'codex';
  ui.onSettingsRowEngineChange('worktree');
  getEl('set-worktree-model').value = 'gpt-5.4';
  ui.onSettingsRowModelChange('worktree');
  getEl('set-worktree-tier').value = 'xhigh';
  ui.onSettingsRowTierChange('worktree');

  // Clear in-memory drafts (simulating scope refresh/resetSettingsRowDrafts before re-render)
  ui.resetSettingsRowDrafts();
  assert.equal(ui.readSettingsSlotValue('worktree'), 'claude-opus-4-6-thinking');

  // Re-render without syncInputs while DOM still shows Codex options
  ui.renderSingleSettingsRow('worktree', { syncInputs: false, preserveDrafts: true });
  assert.equal(getEl('set-worktree-model').value, 'gpt-5.4');
  assert.equal(getEl('set-worktree-tier').value, 'xhigh');
  assert.equal(ui.readSettingsAgySlotValue('worktree', 'global'), 'claude-opus-4-6-thinking');

  // Now switch back to Antigravity after resetSettingsRowDrafts: DOM must rebuild cleanly, codex draft stays clean
  ui.resetSettingsRowDrafts();
  getEl('set-worktree-engine').value = 'antigravity';
  ui.onSettingsRowEngineChange('worktree');
  assert.equal(getEl('set-worktree-model').value, 'family:claude 4.6');
  assert.equal(ui.readSettingsSlotValue('worktree'), 'claude-opus-4-6-thinking');
  assert.deepEqual(JSON.parse(JSON.stringify(ui.readSettingsCodexPair('worktree', 'global'))), {
    model: 'gpt-5.4',
    reasoningEffort: 'xhigh',
  });

  // Guard against polluted Antigravity tokens leaking into codex draft when engine switches to codex
  getEl('set-worktree-model').value = 'family:claude 4.6';
  getEl('set-worktree-engine').value = 'codex';
  ui.onSettingsRowEngineChange('worktree');
  assert.deepEqual(JSON.parse(JSON.stringify(ui.readSettingsCodexPair('worktree', 'global'))), {
    model: 'gpt-5.4',
    reasoningEffort: 'xhigh',
  });
});

test('Issue #43 A3: dispatch drawer #f-model / #f-tier cross-engine focus and renderedEngine consistency guards', () => {
  const { ui, getEl } = loadSettingsHarness();

  ui.setDispatchEngine('codex');
  getEl('f-model').value = 'gpt-5.4';
  ui.syncDispatchCodexEffortSelect('gpt-5.4', 'xhigh');
  assert.equal(getEl('f-tier').value, 'xhigh');
  assert.equal(ui.readDispatchModelValue(), 'gpt-5.4');
  assert.equal(ui.readDispatchReasoningEffortValue(), 'xhigh');

  // Focus #f-tier while in Codex mode, then switch back to Antigravity
  ui.setActiveElement(getEl('f-tier'));
  ui.setDispatchEngine('antigravity');
  assert.notEqual(getEl('f-tier').value, 'xhigh');
  assert.notEqual(ui.readDispatchModelValue(), 'xhigh');
  assert.equal(ui.readDispatchModelValue(), '');

  // Even if #f-tier is forcibly mutated to bare effort 'xhigh', readDispatchModelValue rejects it
  getEl('f-model').value = 'family:claude 4.6';
  getEl('f-tier').options.push({ value: 'xhigh', text: 'XHigh' });
  getEl('f-tier').value = 'xhigh';
  assert.notEqual(ui.readDispatchModelValue(), 'xhigh');
  assert.equal(ui.readDispatchModelValue(), 'claude-opus-4-6');

  // If engine flips to codex while DOM still holds Antigravity internal key, readDispatchModelValue returns ''
  getEl('f-model').value = 'family:claude 4.6';
  ui.setDispatchEngine('codex');
  assert.equal(ui.readDispatchModelValue(), '');
  getEl('f-model').value = 'MODEL_PLACEHOLDER_M528';
  assert.equal(ui.readDispatchModelValue(), '');
  getEl('f-model').value = '__inherit__';
  assert.equal(ui.readDispatchModelValue(), '');

  // resetDispatchModelSelect fallback marks Antigravity when groups are empty
  ui.setDispatchEngine('antigravity');
  ui.resetDispatchModelSelect();
  assert.equal(ui.readDispatchModelValue(), '');
});

test('Issue #43 mock DOM compatibility (no .dataset / no getAttribute) and extractBalancedFn slice safety', () => {
  // 1. No .dataset, only getAttribute/setAttribute (like review-model.test.mjs)
  const attrOnly = loadSettingsHarness({ withDataset: false, withAttrs: true });
  attrOnly.ui.renderSettingsScreen(true);
  attrOnly.getEl('set-worktree-engine').value = 'codex';
  attrOnly.ui.onSettingsRowEngineChange('worktree');
  attrOnly.getEl('set-worktree-tier').value = 'xhigh';
  attrOnly.ui.setActiveElement(attrOnly.getEl('set-worktree-tier'));
  attrOnly.getEl('set-worktree-engine').value = 'antigravity';
  attrOnly.ui.onSettingsRowEngineChange('worktree');
  assert.notEqual(attrOnly.ui.readSettingsSlotValue('worktree'), 'xhigh');

  // 2. Neither .dataset nor getAttribute/setAttribute (minimal mock like watchdog.test.mjs)
  const bareDom = loadSettingsHarness({ withDataset: false, withAttrs: false });
  bareDom.ui.renderSettingsScreen(true);
  bareDom.getEl('set-worktree-engine').value = 'codex';
  bareDom.ui.onSettingsRowEngineChange('worktree');
  bareDom.getEl('set-worktree-tier').value = 'xhigh';
  bareDom.ui.setActiveElement(bareDom.getEl('set-worktree-tier'));
  bareDom.getEl('set-worktree-engine').value = 'antigravity';
  bareDom.ui.onSettingsRowEngineChange('worktree');
  assert.notEqual(bareDom.ui.readSettingsSlotValue('worktree'), 'xhigh');

  // 3. Independent extractBalancedFn slice of syncDispatchCodexEffortSelect & populateDispatchModelSelect
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const sliceElFModel = makeMockElement('f-model', { withDataset: false, withAttrs: false });
  const sliceElFTier = makeMockElement('f-tier', { withDataset: false, withAttrs: false });
  const sliceCtx = {
    L: () => ({
      codexEffortFollowConfig: 'Auto',
      codexDefaultModelAuto: (s) => `Auto (${s})`,
      useSettingsDefault: (s) => `Default (${s})`,
      settingsTierNone: '—',
      settingsTierDefault: 'Default',
      settingsTierStandard: 'Standard',
    }),
    esc: (s) => String(s ?? ''),
    sanitizeModelDisplayText: (s) => String(s ?? '').trim(),
    getDispatchEngine: () => 'codex',
    getDispatchThreadMode: () => 'worktree',
    getCurrentEffectiveSettings: () => ({ codex: {} }),
    resolveEffectiveCodexModePair: () => ({ model: '', reasoningEffort: '' }),
    getCodexCatalogModelsList: () => [{ slug: 'gpt-5.4', displayName: 'GPT-5.4' }],
    getSupportedCodexEffortsForSlug: () => ['low', 'medium', 'high', 'xhigh'],
    formatCodexEffortDisplay: (e) => e,
    formatCodexAutoDisplayForMode: () => 'GPT-5.4',
    getEffectiveDefaultDisplayForMode: () => 'Inherit',
    getSettingsInheritOptionLabel: () => 'Inherit',
    buildModelFamilyGroups: () => [],
    populateSettingsModelPair: () => [],
    syncDispatchModeUi: () => {},
    elFModel: sliceElFModel,
    elFTier: sliceElFTier,
    lastCodexProbe: null,
    dispatchModelGroups: [],
    selectableModels: [],
  };
  vm.runInNewContext(
    `
    ${extractBalancedFn(appJs, 'syncDispatchCodexEffortSelect')}
    ${extractBalancedFn(appJs, 'populateDispatchModelSelect')}
    this.syncDispatchCodexEffortSelect = syncDispatchCodexEffortSelect;
    this.populateDispatchModelSelect = populateDispatchModelSelect;
    `,
    sliceCtx,
  );
  sliceCtx.populateDispatchModelSelect();
  assert.ok(sliceElFModel.options.some((o) => o.value === 'gpt-5.4'));
  assert.ok(sliceElFTier.options.some((o) => o.value === 'xhigh'));
});

test('Issue #43 B: backend settings sanitization cleans polluted tokens while preserving valid custom models', async (t) => {
  const { stateDir } = createTempEnv(t, 'pt-i43-backend-');
  const settingsPath = join(stateDir, 'settings.json');

  // 1. Dirty settings.json on disk is sanitized by loadSettings()
  writeFileSync(
    settingsPath,
    JSON.stringify({
      version: 1,
      defaults: {
        worktreeModel: 'xhigh',
        readOnlyModel: 'family:claude 4.6',
        reviewModel: '__follow_global__',
      },
      codex: {
        defaultModel: 'xhigh',
        defaultReasoningEffort: 'high',
        defaultEngines: { worktree: 'codex', readonly: 'antigravity', review: 'antigravity' },
        modeModels: {
          worktree: { model: 'MODEL_CLAUDE_OPUS', reasoningEffort: 'xhigh' },
          readonly: { model: 'family:gemini', reasoningEffort: 'low' },
          review: { model: 'pro', reasoningEffort: 'medium' },
        },
      },
      projects: {
        '/demo/repo': {
          worktreeModel: '__inherit__',
          readOnlyModel: 'low',
          reviewModel: 'family:gpt',
          codex: {
            modeModels: {
              worktree: { model: 'ultra', reasoningEffort: 'high' },
            },
          },
        },
        '/demo/custom': {
          worktreeModel: 'custom:openrouter/o3-pro',
          readOnlyModel: 'OpenAI/o3-pro',
          reviewModel: 'Qwen3-Coder:32b',
        },
      },
      labels: {
        xhigh: 'XHigh',
        'family:claude': 'Claude',
        __follow_global__: 'Follow Global',
        __inherit__: 'Follow Coordinator',
        'OpenAI/o3-pro': 'OpenAI o3-pro',
        'custom:openrouter/o3-pro': 'OpenRouter o3-pro',
      },
    }),
    'utf8',
  );

  const loaded = loadSettings();
  assert.equal(loaded.defaults.worktreeModel, 'inherit');
  assert.equal(loaded.defaults.readOnlyModel, 'inherit');
  assert.equal(loaded.defaults.reviewModel, 'inherit');
  assert.equal(loaded.codex.defaultModel, '');
  assert.equal(loaded.codex.modeModels.worktree.model, '');
  assert.equal(loaded.codex.modeModels.readonly.model, '');
  assert.equal(loaded.codex.modeModels.review.model, '');
  assert.equal(loaded.projects['/demo/repo'].worktreeModel, 'inherit');
  assert.equal(loaded.projects['/demo/repo'].readOnlyModel, '');
  assert.equal(loaded.projects['/demo/repo'].reviewModel, '');
  assert.equal(loaded.projects['/demo/repo'].codex?.modeModels?.worktree?.model, undefined);
  assert.equal(loaded.labels.xhigh, undefined);
  assert.equal(loaded.labels['family:claude'], undefined);
  assert.equal(loaded.labels.__follow_global__, undefined);
  assert.equal(loaded.labels.__inherit__, undefined);

  // Legitimate custom models & router namespaces are NEVER clobbered
  assert.equal(loaded.projects['/demo/custom'].worktreeModel, 'custom:openrouter/o3-pro');
  assert.equal(loaded.projects['/demo/custom'].readOnlyModel, 'OpenAI/o3-pro');
  assert.equal(loaded.projects['/demo/custom'].reviewModel, 'Qwen3-Coder:32b');
  assert.equal(loaded.labels['OpenAI/o3-pro'], 'OpenAI o3-pro');
  assert.equal(loaded.labels['custom:openrouter/o3-pro'], 'OpenRouter o3-pro');

  // 2. saveSettings & saveSettingsWithFastResponse clean bad values while keeping custom models
  const fastBad = await saveSettingsWithFastResponse({
    scope: 'global',
    worktreeModel: 'xhigh',
    readOnlyModel: 'family:claude 4.6',
    reviewModel: '__inherit__',
    codex: {
      defaultEngines: { worktree: 'codex', readonly: 'antigravity', review: 'antigravity' },
      modeModels: {
        worktree: { model: 'xhigh', reasoningEffort: 'high' },
        readonly: { model: 'family:bad', reasoningEffort: '' },
        review: { model: 'MODEL_CLAUDE_OPUS', reasoningEffort: '' },
      },
    },
    labels: {
      xhigh: 'XHigh',
      'family:claude 4.6': 'Claude 4.6',
    },
  });
  assert.equal(fastBad.ok, true);
  assert.equal(fastBad.settings.defaults.worktreeModel, 'inherit');
  assert.equal(fastBad.settings.defaults.readOnlyModel, 'inherit');
  assert.equal(fastBad.settings.defaults.reviewModel, 'inherit');
  assert.equal(fastBad.settings.codex.modeModels.worktree.model, '');
  assert.equal(fastBad.settings.codex.modeModels.readonly.model, '');
  assert.equal(fastBad.settings.codex.modeModels.review.model, '');
  assert.equal(fastBad.settings.labels?.xhigh, undefined);
  assert.equal(fastBad.settings.labels?.['family:claude 4.6'], undefined);

  // Positive preservation of custom: route, pure slugs, offline slug, and placeholder enum
  const fastCustom = await saveSettingsWithFastResponse({
    scope: 'global',
    worktreeModel: 'custom:openrouter/o3-pro',
    readOnlyModel: 'OpenAI/o3-pro',
    reviewModel: 'MODEL_PLACEHOLDER_M528',
    labels: {
      'custom:openrouter/o3-pro': 'OpenRouter o3-pro',
      'OpenAI/o3-pro': 'OpenAI o3-pro',
    },
  });
  assert.equal(fastCustom.settings.defaults.worktreeModel, 'custom:openrouter/o3-pro');
  assert.equal(fastCustom.settings.defaults.readOnlyModel, 'OpenAI/o3-pro');
  assert.equal(fastCustom.settings.defaults.reviewModel, 'MODEL_PLACEHOLDER_M528');
  saveSettings({
    scope: 'project',
    workspaceKey: '/demo/offline',
    worktreeModel: 'gemini-4-hydrogen-xhigh',
    readOnlyModel: 'Qwen3-Coder:32b',
    reviewModel: '__follow_global__',
  });
  const afterCustom = loadSettings();
  assert.equal(afterCustom.projects['/demo/offline'].worktreeModel, 'gemini-4-hydrogen-xhigh');
  assert.equal(afterCustom.projects['/demo/offline'].readOnlyModel, 'Qwen3-Coder:32b');
  assert.equal(afterCustom.projects['/demo/offline'].reviewModel, '');

  // 3. canonicalizeModelForSettings & buildFallbackEffectiveSettings
  for (const bad of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'family:foo', '__follow_global__']) {
    assert.deepEqual(canonicalizeModelForSettings(bad, []), { value: '', label: '' });
  }
  assert.equal(canonicalizeModelForSettings('__inherit__', []).value, 'inherit');
  assert.equal(canonicalizeModelForSettings('custom:my-router/o3-pro', []).value, 'custom:my-router/o3-pro');
  assert.equal(canonicalizeModelForSettings('OpenAI/o3-pro', []).value, 'OpenAI/o3-pro');
  assert.equal(canonicalizeModelForSettings('Qwen3-Coder:32b', []).value, 'Qwen3-Coder:32b');

  const fb = buildFallbackEffectiveSettings(
    {
      defaults: { worktreeModel: 'xhigh', readOnlyModel: 'family:abc', reviewModel: '__inherit__' },
      projects: {},
    },
    { catalogModels: [] },
  );
  assert.equal(fb.worktreeModel, 'inherit');
  assert.equal(fb.readOnlyModel, 'inherit');
  assert.equal(fb.reviewModel, 'inherit');

  // 4. parseCodexModelAndEffort rejects bare efforts and family: keys
  assert.deepEqual(parseCodexModelAndEffort('xhigh', 'high'), { model: '', reasoningEffort: 'high' });
  assert.deepEqual(parseCodexModelAndEffort('codex:high', ''), { model: '', reasoningEffort: '' });
  assert.deepEqual(parseCodexModelAndEffort('family:claude 4.6', 'medium'), {
    model: '',
    reasoningEffort: 'medium',
  });
  assert.deepEqual(parseCodexModelAndEffort('gpt-5.3-codex@xhigh', ''), {
    model: 'gpt-5.3-codex',
    reasoningEffort: 'xhigh',
  });
});

test('Issue #43 C: cross-engine dispatchThread guards, offline custom slug preservation, explicit bad args, and plannerConfig guard', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-i43-dispatch-');
  const repoRoot = join(tempRoot, 'repo');
  initGitRepo(repoRoot);

  let withCatalog = true;
  let withCoordMeta = true;
  const createRequests = [];
  const cascadeSends = [];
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
        if (!withCatalog) {
          res.statusCode = 503;
          res.end(JSON.stringify({ message: 'offline' }));
          return;
        }
        res.end(JSON.stringify({ clientModelConfigs: catalogItems }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
        res.end(
          JSON.stringify({
            generatorMetadata: withCoordMeta
              ? [
                  {
                    chatModel: {
                      model: 'MODEL_PLACEHOLDER_M528',
                      modelName: 'Gemini 4 Hydrogen (XHigh)',
                    },
                  },
                ]
              : [],
          }),
        );
        return;
      }
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        createRequests.push(payload);
        res.end(
          JSON.stringify({
            conversation: {
              id: `conv-i43-${createRequests.length}`,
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
            conversation: { id: payload.conversationId, state: { runState: 'RUN_STATE_RUNNING' } },
          }),
        );
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
        cascadeSends.push(payload);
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
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-i43';

  const reg = loadRegistry();
  const wk = normalizeKey(repoRoot);
  reg.coordinators[wk] = {
    key: wk,
    conversationId: 'conv-coord-i43',
    workspacePath: repoRoot,
    repoRoot,
    defaultBranch: 'main',
    title: '[Coordinator] issue43',
  };
  saveRegistry(reg);

  // Scenario C1: Default engine is codex, settings slot holds non-catalog slug (e.g. gpt-5.4), override engine='antigravity' with omitted model
  saveSettings({
    scope: 'global',
    worktreeModel: 'gpt-5.4',
    readOnlyModel: 'MODEL_PLACEHOLDER_M528',
    reviewModel: 'claude-opus-4-6-thinking',
    codex: {
      defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
      modeModels: {
        worktree: { model: 'gpt-5.4', reasoningEffort: 'xhigh' },
        readonly: { model: '', reasoningEffort: '' },
        review: { model: '', reasoningEffort: '' },
      },
    },
  });

  // C1a (online catalog): unmatched 'gpt-5.4' safely falls back to 'inherit' -> Coordinator model
  await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-i43',
    title: 'Cross engine online fallback',
    taskPrompt: 'Inspect',
    threadType: 'worktree',
    createWorktree: false,
    engine: 'antigravity',
  });
  assert.equal(createRequests.at(-1).model, 'gemini-4-hydrogen-xhigh');
  assert.equal(cascadeSends.at(-1).cascadeConfig?.plannerConfig?.planModel, 'MODEL_PLACEHOLDER_M528');

  // C1b (offline catalog): cross-engine override with non-enum custom slug falls back to 'inherit' (Coordinator -> 'pro')
  resetModelConfigCache();
  withCatalog = false;
  saveSettings({
    scope: 'global',
    worktreeModel: 'OpenAI/o3-pro',
    readOnlyModel: 'MODEL_PLACEHOLDER_M528',
  });
  await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-i43',
    title: 'Cross engine offline inherits coordinator',
    taskPrompt: 'Inspect',
    threadType: 'worktree',
    createWorktree: false,
    engine: 'antigravity',
  });
  assert.equal(createRequests.at(-1).model, 'MODEL_PLACEHOLDER_M528');

  withCoordMeta = false;
  await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-i43',
    title: 'Cross engine offline fallback to pro when coordinator model unavailable',
    taskPrompt: 'Inspect',
    threadType: 'worktree',
    createWorktree: false,
    engine: 'antigravity',
  });
  assert.equal(createRequests.at(-1).model, 'pro');
  withCoordMeta = true;

  // C1c (offline catalog, concrete MODEL_* enum): preserved during cross-engine override
  await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-i43',
    title: 'Cross engine offline concrete enum',
    taskPrompt: 'Inspect',
    threadType: 'readonly',
    createWorktree: false,
    engine: 'antigravity',
  });
  assert.equal(createRequests.at(-1).model, 'MODEL_PLACEHOLDER_M528');

  // Scenario C2: Normal Antigravity default preserves custom pure slug when catalog is OFFLINE,
  // and falls back to inherit when catalog is ONLINE and does not contain it
  saveSettings({
    scope: 'global',
    worktreeModel: 'OpenAI/o3-pro',
    readOnlyModel: 'custom:openrouter/o3-pro',
    codex: {
      defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
    },
  });
  await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-i43',
    title: 'Normal offline pure slug preserved',
    taskPrompt: 'Inspect',
    threadType: 'worktree',
    createWorktree: false,
  });
  assert.equal(createRequests.at(-1).model, 'OpenAI/o3-pro');

  await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-i43',
    title: 'Normal offline custom namespace preserved',
    taskPrompt: 'Inspect',
    threadType: 'readonly',
    createWorktree: false,
  });
  assert.equal(createRequests.at(-1).model, 'custom:openrouter/o3-pro');

  // Online catalog without OpenAI/o3-pro -> falls back safely to inherit (Coordinator)
  resetModelConfigCache();
  withCatalog = true;
  await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-i43',
    title: 'Normal online unmatched slug falls back',
    taskPrompt: 'Inspect',
    threadType: 'worktree',
    createWorktree: false,
  });
  assert.equal(createRequests.at(-1).model, 'gemini-4-hydrogen-xhigh');

  // Scenario C3: Explicit bad caller args reject with clear Error (without leaking worktrees); __inherit__ & __follow_global__ normalize cleanly
  for (const badModel of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'family:claude 4.6']) {
    await assert.rejects(
      () =>
        dispatchThread({
          workspacePath: repoRoot,
          coordinatorId: 'conv-coord-i43',
          title: 'Bad explicit model',
          taskPrompt: 'Should fail',
          model: badModel,
          engine: 'antigravity',
          createWorktree: true,
        }),
      /Invalid Antigravity model/i,
    );
  }
  const worktreeListAfterReject = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(
    worktreeListAfterReject.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length,
    1,
    'Rejecting invalid explicit model must not create orphan git worktrees',
  );

  await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-i43',
    title: 'Explicit __inherit__',
    taskPrompt: 'Normalize inherit',
    model: '__inherit__',
    engine: 'antigravity',
    createWorktree: false,
  });
  assert.equal(createRequests.at(-1).model, 'gemini-4-hydrogen-xhigh');

  saveSettings({
    scope: 'global',
    readOnlyModel: 'claude-opus-4-6-thinking',
  });
  await dispatchThread({
    workspacePath: repoRoot,
    coordinatorId: 'conv-coord-i43',
    title: 'Explicit __follow_global__',
    taskPrompt: 'Normalize follow global',
    model: '__follow_global__',
    threadType: 'readonly',
    engine: 'antigravity',
    createWorktree: false,
  });
  assert.equal(createRequests.at(-1).model, 'claude-opus-4-6-thinking');

  // Scenario C4: LS plannerConfig & customAgentSpec hard guard + sendUserCascadeMessage catalog lookup
  for (const tok of [
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
    '__follow_global__',
    '__inherit__',
    'family:claude 4.6',
  ]) {
    assert.equal(hasConcretePlannerConfig({ plannerConfig: { planModel: tok } }), false);
    assert.equal(
      hasConcretePlannerConfig({ plannerConfig: { requestedModel: { model: tok } } }),
      false,
    );
    const payload = buildSendUserCascadeMessagePayload('conv-1', 'Ping', {
      model: tok,
      customAgentSpec: { builtinAgent: { defaultAgent: { surface: 'AGENT_SURFACE_CLI' } } },
    });
    assert.equal('customAgentSpec' in payload, false);
    assert.equal(payload.cascadeConfig?.plannerConfig?.requestedModel?.model, undefined);
  }

  // Valid custom route & human display label lookup still work
  assert.equal(
    hasConcretePlannerConfig({ plannerConfig: { requestedModel: { model: 'custom:openrouter/o3-pro' } } }),
    true,
  );
  const customPayload = buildSendUserCascadeMessagePayload('conv-1', 'Ping', {
    model: 'custom:openrouter/o3-pro',
    customAgentSpec: { builtinAgent: { defaultAgent: { surface: 'AGENT_SURFACE_CLI' } } },
  });
  assert.equal(customPayload.cascadeConfig?.plannerConfig?.requestedModel?.model, 'custom:openrouter/o3-pro');
  assert.ok(customPayload.customAgentSpec);

  // sendUserCascadeMessage skips catalog lookup for bare efforts/internal keys, keeps display-name lookup
  let catalogHits = 0;
  const lookupServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        catalogHits += 1;
        res.end(
          JSON.stringify({
            clientModelConfigs: [
              {
                label: 'Gemini 4 Neon (Low)',
                modelId: 'gemini-4-neon-low',
                modelOrAlias: { model: 'MODEL_PLACEHOLDER_M534' },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
        res.end(JSON.stringify({ ok: true, sent: JSON.parse(body || '{}') }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((resolve) => lookupServer.listen(0, '127.0.0.1', resolve));
  t.after(() => lookupServer.close());
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${lookupServer.address().port}`;
  resetModelConfigCache();

  await sendUserCascadeMessage('conv-lookup', 'Skip effort', { model: 'xhigh' });
  await sendUserCascadeMessage('conv-lookup', 'Skip ui key', { model: 'family:claude' });
  assert.equal(catalogHits, 0, 'Bare effort and family: keys must skip online catalog lookup');

  const displayRes = await sendUserCascadeMessage('conv-lookup', 'Resolve display name', {
    model: 'Gemini 4 Neon (Low)',
    customAgentSpec: { builtinAgent: { defaultAgent: { surface: 'AGENT_SURFACE_CLI' } } },
  });
  assert.equal(catalogHits, 1, 'Human-readable display name must still trigger catalog lookup');
  assert.equal(displayRes.sent?.cascadeConfig?.plannerConfig?.planModel, 'MODEL_PLACEHOLDER_M534');
  assert.ok(displayRes.sent?.customAgentSpec);
});

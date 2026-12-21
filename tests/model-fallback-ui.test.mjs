import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const VERSION_DRIFT_PATH = join(REPO_ROOT, 'lib', 'version-drift.mjs');

const UNICODE_TRIANGLE_RE = /[\u25b2\u25b6\u25b8\u25bc\u25be\u25c0\u25c4\u25ba]/u;

function readStrictLf(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, `${filePath} must have no BOM`);
  const text = buf.toString('utf8');
  if (filePath.endsWith('.mjs')) {
    assert.equal(text.includes('\r'), false, `${filePath} must use strict LF line endings`);
  }
  return text.replace(/\r\n/g, '\n');
}

function extractBalancedBracedBlock(source, sliceStart, bodyStart, label = 'block') {
  assert.ok(sliceStart >= 0 && bodyStart >= sliceStart, `Missing start for ${label}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = bodyStart; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1] || '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\\') escaped = true;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') escaped = true;
      else if (ch === '`') inTemplate = false;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(sliceStart, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced block for ${label}`);
}

function extractBalancedFn(source, signaturePrefix) {
  const start = source.indexOf(signaturePrefix);
  assert.ok(start >= 0, `Could not find "${signaturePrefix}" in app.js`);
  const parenStart = source.indexOf('(', start);
  assert.ok(parenStart >= start, `Missing param list for ${signaturePrefix}`);
  let parenDepth = 0;
  let paramEnd = parenStart;
  for (let i = parenStart; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    else if (source[i] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        paramEnd = i;
        break;
      }
    }
  }
  const bodyStart = source.indexOf('{', paramEnd);
  return extractBalancedBracedBlock(source, start, bodyStart, signaturePrefix);
}

function parseOptionsHtml(html) {
  const opts = [];
  const re = /<option\s+value="([^"]*)"[^>]*>([\s\S]*?)<\/option>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const val = m[1]
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"');
    const txt = m[2]
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"');
    opts.push({ value: val, textContent: txt });
  }
  return opts;
}

function createClassList() {
  const set = new Set();
  return {
    add: (...names) => names.forEach((n) => n && set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle: (name, force) => {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains: (name) => set.has(name),
    toArray: () => [...set],
  };
}

function createMockElement(id = '', tag = 'div') {
  const attrs = {};
  const listeners = {};
  let _innerHTML = '';
  let _options = [];
  let _value = '';
  const el = {
    id,
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    title: '',
    textContent: '',
    selectedIndex: 0,
    offsetWidth: 100,
    dataset: {},
    classList: createClassList(),
    setAttribute(k, v) {
      attrs[k] = String(v);
    },
    getAttribute(k) {
      return k in attrs ? attrs[k] : null;
    },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    dispatchEvent(type) {
      for (const fn of listeners[type] || []) {
        fn({ type, currentTarget: el, target: el });
      }
    },
    scrollIntoView() {},
    querySelector() {
      return null;
    },
  };
  Object.defineProperty(el, 'innerHTML', {
    get() {
      return _innerHTML;
    },
    set(v) {
      _innerHTML = String(v || '');
      if (tag === 'select') {
        _options = parseOptionsHtml(_innerHTML);
        if (_options.length > 0 && !_options.some((o) => o.value === _value)) {
          _value = _options[0].value;
          el.selectedIndex = 0;
        }
      }
    },
  });
  Object.defineProperty(el, 'options', {
    get() {
      return tag === 'select' ? _options : undefined;
    },
    set(v) {
      if (tag === 'select') _options = Array.isArray(v) ? v : [];
    },
  });
  Object.defineProperty(el, 'value', {
    get() {
      return _value;
    },
    set(v) {
      _value = String(v ?? '');
      if (tag === 'select') {
        const idx = _options.findIndex((o) => o.value === _value);
        if (idx >= 0) el.selectedIndex = idx;
      }
    },
  });
  return el;
}

function createSettingsVmContext({
  capabilities = ['codex_engine', 'claude_engine', 'claude_ssh_transport', 'model_fallback_settings'],
  apiRevision = 44,
  initialSettings = null,
  selectableModels = null,
  codexModels = null,
  claudeModels = null,
} = {}) {
  const appSrc = readStrictLf(APP_JS_PATH);
  const i18nBlock = appSrc.match(/const I18N = \{[\s\S]*?\n  \};/);
  assert.ok(i18nBlock, 'I18N dictionary missing in app.js');

  const elements = new Map();
  const selectIds = new Set([
    'set-worktree-engine',
    'set-worktree',
    'set-worktree-model',
    'set-worktree-tier',
    'set-readonly-engine',
    'set-readonly',
    'set-readonly-model',
    'set-readonly-tier',
    'set-review-engine',
    'set-review',
    'set-review-model',
    'set-review-tier',
    'set-worktree-fb-engine',
    'set-worktree-fb-model',
    'set-worktree-fb-tier',
    'set-readonly-fb-engine',
    'set-readonly-fb-model',
    'set-readonly-fb-tier',
    'set-review-fb-engine',
    'set-review-fb-model',
    'set-review-fb-tier',
    'set-global-fb-engine',
    'set-global-fb-model',
    'set-global-fb-tier',
  ]);
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, createMockElement(id, selectIds.has(id) ? 'select' : 'div'));
    }
    return elements.get(id);
  };
  for (const sid of selectIds) getEl(sid);
  for (const id of [
    'settings-screen',
    'settings-scope-toggle',
    'btn-scope-global',
    'btn-scope-project',
    'btn-settings-save',
    'btn-settings-reset',
    'btn-settings-refresh-models',
    'settings-toast',
    'settings-err',
    'settings-inherit-note',
    'lbl-settings-back',
    'settings-title',
    'lbl-settings-scope-kicker',
    'settings-scope-pill',
    'lbl-settings-scope-desc',
    'lbl-settings-models-hdr',
    'lbl-set-worktree',
    'lbl-set-readonly',
    'lbl-set-review',
    'desc-set-worktree',
    'desc-set-readonly',
    'desc-set-review',
    'set-worktree-fb-wrap',
    'btn-set-worktree-fb-toggle',
    'lbl-set-worktree-fb-toggle',
    'pill-set-worktree-fb',
    'set-worktree-fb-body',
    'desc-set-worktree-fb',
    'set-readonly-fb-wrap',
    'btn-set-readonly-fb-toggle',
    'lbl-set-readonly-fb-toggle',
    'pill-set-readonly-fb',
    'set-readonly-fb-body',
    'desc-set-readonly-fb',
    'set-review-fb-wrap',
    'btn-set-review-fb-toggle',
    'lbl-set-review-fb-toggle',
    'pill-set-review-fb',
    'set-review-fb-body',
    'desc-set-review-fb',
    'set-global-fb-group',
    'lbl-set-global-fb',
    'pill-set-global-fb',
    'desc-set-global-fb',
    'dot-tab-settings-models',
    'chat-fallback-badge',
    'thread-fallback-banner',
    'chat-tid',
    'chat-title-text',
    'chat-engine-badge',
    'chat-ssh-badge',
    'chat-sandbox-badge',
    'btn-copy-codex-resume',
    'btn-sync-coord',
    'chat-status-dot',
    'btn-archive-cur',
    'btn-clean-wt-cur',
    'btn-unarchive-cur',
    'btn-merge-wt-cur',
    'btn-popout-cur',
    'composer-meta',
  ]) {
    getEl(id);
  }

  const postedCalls = [];
  const revealCalls = [];
  const defaultEff = initialSettings || {
    scopeKey: 'C:\\repo\\demo',
    projectName: 'demo',
    hasProjectOverride: false,
    hasFallbacksProjectOverride: false,
    worktreeModel: 'MODEL_PLACEHOLDER_M26',
    readOnlyModel: 'inherit',
    reviewModel: 'MODEL_PLACEHOLDER_M26',
    defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
    global: {
      worktreeModel: 'MODEL_PLACEHOLDER_M26',
      readOnlyModel: 'inherit',
      reviewModel: 'MODEL_PLACEHOLDER_M26',
      defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
    },
    project: {},
    codex: { global: {}, project: {}, hasModeOverride: false },
    claude: { transport: 'local', ssh: { mode: 'stdin_review', host: '' }, global: {}, project: {}, hasModeOverride: false },
    fallbacks: {
      modes: { worktree: null, readonly: null, review: null },
      global: null,
      sources: { modes: { worktree: 'none', readonly: 'none', review: 'none' }, global: 'none' },
      globalLayer: { modes: { worktree: null, readonly: null, review: null }, global: null },
      projectLayer: {},
      hasProjectOverride: false,
    },
  };

  const sandbox = {
    curLocale: 'en',
    workspace: 'C:\\repo\\demo',
    activeScopeKey: 'C:\\repo\\demo',
    lastSnap: { projectName: 'demo', scopeKey: 'C:\\repo\\demo', coordinator: { conversationId: 'conv-coord' } },
    settingsScreenOpen: true,
    settingsScope: 'global',
    settingsSaving: false,
    settingsDirtyByUser: false,
    settingsWorktreeGroups: [],
    settingsReadOnlyGroups: [],
    settingsReviewGroups: [],
    pendingModelByThread: new Map(),
    modelMenuOpen: false,
    serverCapabilities: new Set(capabilities),
    serverApiRevision: apiRevision,
    loadedSettingsData: {
      scopeKey: 'C:\\repo\\demo',
      settings: {
        labels: { MODEL_PLACEHOLDER_M26: 'Claude Sonnet 4.6' },
        defaults: defaultEff.global,
        fallbacks: defaultEff.fallbacks.globalLayer,
        projects: {},
      },
      effective: defaultEff,
      coordinatorModelDisplayName: 'Claude Opus 4.6',
      coordinatorModel: 'MODEL_PLACEHOLDER_OPUS',
    },
    selectableModels: selectableModels || [
      { id: 'MODEL_PLACEHOLDER_M26', modelId: 'MODEL_PLACEHOLDER_M26', label: 'Claude Sonnet 4.6' },
      { id: 'MODEL_GEMINI_PRO', modelId: 'MODEL_GEMINI_PRO', label: 'Gemini Pro High' },
    ],
    lastCodexProbe: {
      catalog: {
        models: codexModels || [
          { slug: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', supportedReasoningEfforts: ['low', 'medium', 'high'] },
          { slug: 'gpt-5.4-codex', displayName: 'GPT-5.4 Codex', supportedReasoningEfforts: ['medium', 'high', 'xhigh'] },
        ],
      },
      config: { model: 'gpt-5.3-codex' },
    },
    lastClaudeProbe: {
      catalog: {
        models: claudeModels || [
          { slug: 'sonnet', displayName: 'Claude Sonnet 4.6' },
          { slug: 'opus', displayName: 'Claude Opus 4.6' },
        ],
      },
      config: { model: 'sonnet' },
    },
    postedCalls,
    revealCalls,
    document: {
      activeElement: null,
      getElementById: (id) => getEl(id),
    },
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    triggerCollapsibleReveal(el) {
      revealCalls.push(el?.id || '');
      return true;
    },
    sanitizeModelDisplayText: (s) => String(s || '').replace(/\s*\u00b7+\s*/g, ' - ').trim(),
    getModelByIdFromCatalog: (id) =>
      sandbox.selectableModels.find((m) => (m?.modelOrAlias?.model || m?.model || m?.id) === id) || null,
    buildScopePayload: (extra = {}) => ({ workspace: sandbox.workspace, ...extra }),
    syncHostConversationScope: async () => {},
    flashToast: () => {},
    toggleHidden: (id, hid) => {
      getEl(id).hidden = Boolean(hid);
    },
    relTime: () => '1m',
    getActiveMainWorkerConvId: () => '',
    isThreadCardOpen: () => false,
    cleanGoalSnippet: () => '',
    renderThreadUsageRow: () => '',
    updateCoordinatorControls: () => {},
    computeInlineSubtitle: (th) => th?.title || '',
    renderSegmentedMbar: () => '',
    inspectServerInfo: () => {},
    loadCodexProbe: () => {},
    loadClaudeProbe: () => {},
    loadSettingsData: async () => {},
    loadSelectableModels: async () => {},
    populateDispatchModelSelect: () => {},
    syncSettingsTabIndicators: () => {
      const dirty = sandbox.settingsDirtyByUser || sandbox.isSettingsDraftDirty();
      getEl('dot-tab-settings-models').classList.toggle('is-dirty', dirty);
    },
    postApi: async (postUrl, getUrl, payload, opts) => {
      postedCalls.push({ postUrl, getUrl, payload, opts });
      return {
        ok: true,
        scopeKey: sandbox.loadedSettingsData.scopeKey,
        settings: sandbox.loadedSettingsData.settings,
        effective: sandbox.loadedSettingsData.effective,
      };
    },
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    JSON,
  };

  sandbox.elLiveBar = getEl('live-bar');
  sandbox.syncSendButtonState = () => {};
  sandbox.slashMenuOpen = false;
  sandbox.attachMenuOpen = false;
  sandbox.elBtnExtArchiveCur = getEl('btn-ext-archive-cur');
  sandbox.elBtnExtDetailRefresh = getEl('btn-ext-detail-refresh');
  sandbox.elSettingsScreen = getEl('settings-screen');
  sandbox.elSettingsScopeToggle = getEl('settings-scope-toggle');
  sandbox.elBtnScopeGlobal = getEl('btn-scope-global');
  sandbox.elBtnScopeProject = getEl('btn-scope-project');
  sandbox.elBtnSettingsSave = getEl('btn-settings-save');
  sandbox.elBtnSettingsReset = getEl('btn-settings-reset');
  sandbox.elBtnSettingsRefreshModels = getEl('btn-settings-refresh-models');
  sandbox.elSettingsToast = getEl('settings-toast');
  sandbox.elSettingsErr = getEl('settings-err');
  sandbox.elSettingsInheritNote = getEl('settings-inherit-note');
  sandbox.elSetWorktree = getEl('set-worktree-model');
  sandbox.elSetReadOnly = getEl('set-readonly-model');
  sandbox.elSetReview = getEl('set-review-model');
  sandbox.elSetWorktreeTier = getEl('set-worktree-tier');
  sandbox.elSetReadOnlyTier = getEl('set-readonly-tier');
  sandbox.elSetReviewTier = getEl('set-review-tier');
  sandbox.elSetWorktreeEngine = getEl('set-worktree-engine');
  sandbox.elSetReadOnlyEngine = getEl('set-readonly-engine');
  sandbox.elSetReviewEngine = getEl('set-review-engine');

  const modelStart = appSrc.indexOf('function getCurrentEffectiveSettings(');
  const saveEnd = appSrc.indexOf('async function loadSelectableModels(');
  assert.ok(modelStart > 0 && saveEnd > modelStart, 'Expected settings slice in app.js');

  const sliceSrc = [
    i18nBlock[0],
    'function L() { return I18N[curLocale] || I18N.en; }',
    "const ICONS = { doneCheck: '', archCheck: '', rowSpinner: '', waitAlert: '', check: '', popout: '', chevronRight: '<svg class=\"ico ico-sm\" viewBox=\"0 0 24 24\"><polyline points=\"9 18 15 12 9 6\"/></svg>' };",
    extractBalancedFn(appSrc, 'function supportsCodexEngine('),
    extractBalancedFn(appSrc, 'function supportsClaudeEngine('),
    extractBalancedFn(appSrc, 'function supportsModelFallbackSettings('),
    extractBalancedFn(appSrc, 'function isCodexThread('),
    extractBalancedFn(appSrc, 'function isClaudeThread('),
    extractBalancedFn(appSrc, 'function resolveEffectiveCodexModePair('),
    extractBalancedFn(appSrc, 'function resolveEffectiveClaudeModePair('),
    extractBalancedFn(appSrc, 'function formatModelDisplay('),
    extractBalancedFn(appSrc, 'function canonicalizeTierAliasKey('),
    extractBalancedFn(appSrc, 'function getCodexCatalogModelsList('),
    extractBalancedFn(appSrc, 'function getClaudeCatalogModelsList('),
    extractBalancedFn(appSrc, 'function formatCodexEffortDisplay('),
    extractBalancedFn(appSrc, 'function formatCodexModelWithEffortLabel('),
    extractBalancedFn(appSrc, 'function formatClaudeModelWithEffortLabel('),
    extractBalancedFn(appSrc, 'function setSelectRenderedEngine('),
    extractBalancedFn(appSrc, 'function getSelectRenderedEngine('),
    extractBalancedFn(appSrc, 'function setSelectRenderedLocale('),
    extractBalancedFn(appSrc, 'function getSelectRenderedLocale('),
    extractBalancedFn(appSrc, 'function resolveSettingsOptionValue('),
    extractBalancedFn(appSrc, 'function resolveSettingsModelDisplay('),
    extractBalancedFn(appSrc, 'function sanitizeDraftCodexModel('),
    extractBalancedFn(appSrc, 'function sanitizeDraftClaudeModel('),
    extractBalancedFn(appSrc, 'function isBareCodexEffortToken('),
    extractBalancedFn(appSrc, 'function getSupportedCodexEffortsForSlug('),
    extractBalancedFn(appSrc, 'function normalizeSettingsModeKind('),
    extractBalancedFn(appSrc, 'function settingsModeToCodexKey('),
    extractBalancedFn(appSrc, 'function getEffectiveClaudeSettingsSafe('),
    extractBalancedFn(appSrc, 'function resolveEffectiveClaudeSshMirrorWriteMode('),
    extractBalancedFn(appSrc, 'function buildModelFamilyGroups('),
    extractBalancedFn(appSrc, 'function resolveModelFamilySelection('),
    extractBalancedFn(appSrc, 'function renderSwarmRow('),
    extractBalancedFn(appSrc, 'function renderO2ThreadCard('),
    extractBalancedFn(appSrc, 'function applyExternalReadOnlyUiState('),
    extractBalancedFn(appSrc, 'function renderThreadHeader('),
    appSrc.slice(modelStart, saveEnd),
    `
    this.I18N = I18N;
    this.renderSettingsScreen = renderSettingsScreen;
    this.submitSettingsSave = submitSettingsSave;
    this.isSettingsDraftDirty = isSettingsDraftDirty;
    this.syncSettingsActionState = syncSettingsActionState;
    this.initSettingsFallbackDomEvents = initSettingsFallbackDomEvents;
    this.toggleSettingsFallbackSection = toggleSettingsFallbackSection;
    this.onSettingsRowEngineChange = onSettingsRowEngineChange;
    this.renderSettingsFallbackUi = renderSettingsFallbackUi;
    this.buildSettingsFallbacksPatch = buildSettingsFallbacksPatch;
    this.resetSettingsRowDrafts = resetSettingsRowDrafts;
    this.resetSettingsFallbackExpandedState = resetSettingsFallbackExpandedState;
    this.supportsModelFallbackSettings = supportsModelFallbackSettings;
    this.renderThreadFallbackPillHtml = renderThreadFallbackPillHtml;
    this.renderThreadFallbackHeaderAndBanner = renderThreadFallbackHeaderAndBanner;
    this.renderSwarmRow = renderSwarmRow;
    this.renderO2ThreadCard = renderO2ThreadCard;
    this.renderThreadHeader = renderThreadHeader;
    this.applyExternalReadOnlyUiState = applyExternalReadOnlyUiState;
    this.getState = () => ({ settingsScope, settingsDirtyByUser, settingsFallbackDrafts, settingsFallbackExpanded });
    this.setScope = (sc) => { settingsScope = sc; };
    this.setLoadedEffective = (eff, settingsObj) => {
      loadedSettingsData.effective = eff;
      if (settingsObj) loadedSettingsData.settings = settingsObj;
    };
    this.setCapabilityState = (caps, rev) => {
      serverCapabilities.clear();
      for (const c of caps || []) serverCapabilities.add(c);
      if (rev !== undefined) serverApiRevision = rev;
    };
    this.setLocale = (loc) => { curLocale = loc; };
    `,
  ].join('\n');

  vm.createContext(sandbox);
  vm.runInContext(sliceSrc, sandbox, { filename: 'model-fallback-ui-slice.vm.js' });
  sandbox.initSettingsFallbackDomEvents();
  return { sandbox, getEl, postedCalls, revealCalls };
}

test('Static UI hygiene: rev 40, 50 caps, 41 drift files, symmetric I18N keys (22 fallback keys), CSS invariants, and DOM structure', () => {
  const selfSrc = readStrictLf(__filename);
  assert.equal(selfSrc.includes('\u00b7'), false, 'Test file itself must not contain U+00B7');
  assert.equal(UNICODE_TRIANGLE_RE.test(selfSrc), false, 'Test file must not contain Unicode triangles');

  execFileSync(process.execPath, ['--check', APP_JS_PATH]);

  const html = readStrictLf(INDEX_HTML_PATH);
  const app = readStrictLf(APP_JS_PATH);
  const css = readStrictLf(THEME_CSS_PATH);
  const mainMjs = readStrictLf(MAIN_MJS_PATH);
  readStrictLf(VERSION_DRIFT_PATH);

  // Syntax & VM parse
  new vm.Script(app, { filename: APP_JS_PATH });

  // Zero U+00B7 & zero Unicode triangles
  for (const [name, txt] of [
    ['index.html', html],
    ['app.js', app],
    ['theme.css', css],
  ]) {
    assert.equal(txt.includes('\u00b7'), false, `${name} must contain zero U+00B7 middle dots`);
    assert.equal(UNICODE_TRIANGLE_RE.test(txt), false, `${name} must contain zero Unicode triangles`);
  }
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(app), false);

  // Contracts: rev 41, 51 capabilities, 41 drift files
  assert.match(mainMjs, /const SERVER_API_REVISION = 47;/);
  assert.match(app, /const EXPECTED_SERVER_API_REVISION = 47;/);
  const capsMatch = mainMjs.match(/const SERVER_CAPABILITIES = \[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const capItems = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(capItems.length, 58);
  assert.ok(capItems.includes("'model_fallback_settings'"));
  assert.ok(capItems.includes("'ui_prefs_persistence'"));
  assert.ok(capItems.includes("'task_todos_workbench'"));
  assert.ok(capItems.includes("'remote_access_client_diagnostics'"));
  assert.ok(capItems.includes("'update_dismiss_and_fallback'"));
  assert.equal(capItems[capItems.length - 1], "'controlled_sidecar_restart'");

  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 63);
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/fallback.mjs'));

  // Trilingual I18N symmetry & 22 new fallback keys
  const i18nMatch = app.match(/const I18N = \{[\s\S]*?\n  \};/);
  assert.ok(i18nMatch);
  const i18nCtx = {};
  vm.runInNewContext(`${i18nMatch[0]}; this.I18N = I18N;`, i18nCtx);
  const enKeys = Object.keys(i18nCtx.I18N.en).sort();
  const requiredFallbackI18nKeys = [
    'settingsFbModeToggleLabel',
    'settingsFbGlobalLabel',
    'settingsFbNoneOption',
    'settingsFbProjFollowGlobal',
    'settingsFbProjDisable',
    'settingsFbPillNone',
    'settingsFbPillInherit',
    'settingsFbPillDisabledProj',
    'settingsFbPillConfigured',
    'settingsFbModeHintEmpty',
    'settingsFbModeHintDisabledProj',
    'settingsFbModeHintActive',
    'settingsFbGlobalHintEmpty',
    'settingsFbGlobalHintActive',
    'settingsFbWarnSameTarget',
    'settingsFbWarnClaudeSshWorktree',
    'settingsFbAutoSelectModel',
    'fbBadgeLabel',
    'fbBadgeExhaustedLabel',
    'fbBadgeTip',
    'fbBannerApplied',
    'fbBannerExhausted',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of requiredFallbackI18nKeys) {
      assert.ok(k in i18nCtx.I18N[loc], `Missing fallback I18N key ${k} in ${loc}`);
    }
  }
  for (const loc of ['zh-CN', 'zh-TW']) {
    assert.deepEqual(Object.keys(i18nCtx.I18N[loc]).sort(), enKeys, `I18N mismatch in ${loc}`);
  }

  // CSS invariants: 19 infinite, 0 transition: all, 0 bare var(--pt-surface), active transform none, 0deg->90deg, 4-state specificity
  const cssNoCom = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let infCount = 0;
  const blkRe = /([^{}]+)\{([^{}]*)\}/g;
  let bm;
  while ((bm = blkRe.exec(cssNoCom)) !== null) {
    if (/\binfinite\b/.test(bm[2])) infCount += 1;
  }
  assert.equal(infCount, 19);
  assert.equal((cssNoCom.match(/transition:\s*all\b/g) || []).length, 0);
  assert.equal((cssNoCom.match(/var\(--pt-surface\)/g) || []).length, 0);
  assert.match(css, /\.settings-fb-toggle:active\s*\{\s*transform:\s*none;/);
  assert.match(css, /\.settings-fb-chev\s*\{[\s\S]*?transform:\s*rotate\(0deg\);[\s\S]*?transition:\s*transform 0\.16s var\(--pt-ease\)/);
  assert.match(css, /\.settings-fb-wrap\.is-expanded\s+\.settings-fb-chev,\s*\n\.settings-fb-toggle\[aria-expanded="true"\]\s+\.settings-fb-chev\s*\{[\s\S]*?transform:\s*rotate\(90deg\);/);
  assert.ok(css.includes(':root[data-theme="light"] .o2-fb-pill.is-applied'));
  assert.ok(css.includes(':root[data-status-tint="off"] .o2-fb-pill'));
  assert.ok(css.includes(':root[data-theme="light"][data-status-tint="off"] .o2-fb-pill'));

  // DOM structure in index.html
  const idxWt = html.indexOf('id="set-worktree-fb-wrap"');
  const idxRo = html.indexOf('id="set-readonly-fb-wrap"');
  const idxRv = html.indexOf('id="set-review-fb-wrap"');
  const idxGlobal = html.indexOf('id="set-global-fb-group"');
  const idxInherit = html.indexOf('id="settings-inherit-note"');
  assert.ok(idxWt > 0 && idxRo > idxWt && idxRv > idxRo && idxGlobal > idxRv && idxInherit > idxGlobal);
  assert.ok(html.includes('id="chat-fallback-badge"'));
  assert.ok(html.includes('id="thread-fallback-banner"'));
  assert.ok(app.includes('fromSettingsDefault'));
});

test('VM interactive: collapsible reveal, global/project 3-state, engine switch isolation, soft warnings, save payload & reset, and old-backend gating', async () => {
  const { sandbox, getEl, postedCalls, revealCalls } = createSettingsVmContext();
  sandbox.renderSettingsScreen(true);

  // 1. Collapsed by default + reveal on click
  assert.equal(getEl('btn-set-worktree-fb-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(getEl('set-worktree-fb-body').hidden, true);
  assert.equal(getEl('pill-set-worktree-fb').textContent, 'Off');
  assert.equal(getEl('set-worktree-fb-model').disabled, true);
  assert.equal(getEl('set-worktree-fb-tier').disabled, true);

  getEl('btn-set-worktree-fb-toggle').dispatchEvent('click');
  assert.equal(getEl('btn-set-worktree-fb-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(getEl('set-worktree-fb-body').hidden, false);
  assert.ok(revealCalls.includes('set-worktree-fb-body'));

  // 2. Global engine switching with strict isolation (Codex high -> Antigravity inherit -> Codex restores high)
  getEl('set-worktree-fb-engine').value = 'codex';
  getEl('set-worktree-fb-engine').dispatchEvent('change');
  assert.equal(getEl('set-worktree-fb-model').disabled, false);
  assert.equal(getEl('set-worktree-fb-tier').disabled, false);
  assert.equal(getEl('set-worktree-fb-model').dataset.renderedEngine, 'codex');

  getEl('set-worktree-fb-model').value = 'gpt-5.3-codex';
  getEl('set-worktree-fb-model').dispatchEvent('change');
  getEl('set-worktree-fb-tier').value = 'high';
  getEl('set-worktree-fb-tier').dispatchEvent('change');
  assert.equal(sandbox.isSettingsDraftDirty(), true);
  assert.equal(getEl('dot-tab-settings-models').classList.contains('is-dirty'), true);

  // Switch to Antigravity: no 'high' effort leaks; selecting primary same target triggers soft same-target warning
  getEl('set-worktree-fb-engine').value = 'antigravity';
  getEl('set-worktree-fb-engine').dispatchEvent('change');
  assert.equal(getEl('set-worktree-fb-model').dataset.renderedEngine, 'antigravity');
  const agySonnetOpt = getEl('set-worktree-fb-model').options.find((o) =>
    /sonnet/i.test(o.textContent),
  );
  assert.ok(agySonnetOpt, `Expected sonnet option in ${JSON.stringify(getEl('set-worktree-fb-model').options)}`);
  getEl('set-worktree-fb-model').value = agySonnetOpt.value;
  getEl('set-worktree-fb-model').dispatchEvent('change');
  assert.equal(getEl('desc-set-worktree-fb').classList.contains('is-warn'), true);
  assert.match(getEl('desc-set-worktree-fb').textContent, /duplicate|primary/i);

  // Switch back to Codex: previous Codex draft ('gpt-5.3-codex', 'high') preserved cleanly
  getEl('set-worktree-fb-engine').value = 'codex';
  getEl('set-worktree-fb-engine').dispatchEvent('change');
  assert.equal(getEl('set-worktree-fb-model').value, 'gpt-5.3-codex');
  assert.equal(getEl('set-worktree-fb-tier').value, 'high');

  // Set global ultimate fallback to Claude opus @ max and enable Claude SSH stdin_review warning check on global slot
  sandbox.loadedSettingsData.effective.claude = {
    transport: 'ssh',
    ssh: { mode: 'stdin_review', host: 'gpu' },
    global: {},
    project: {},
  };
  getEl('set-global-fb-engine').value = 'claude';
  getEl('set-global-fb-engine').dispatchEvent('change');
  getEl('set-global-fb-model').value = 'opus';
  getEl('set-global-fb-model').dispatchEvent('change');
  getEl('set-global-fb-tier').value = 'max';
  getEl('set-global-fb-tier').dispatchEvent('change');
  assert.match(getEl('desc-set-global-fb').textContent, /stdin_review|Worktree/i);

  // P2-8: writable remote_mirror must NOT show worktree block warning; read-only mirrorWriteMode='off' DOES show it
  sandbox.loadedSettingsData.effective.claude = {
    transport: 'ssh',
    ssh: { mode: 'remote_mirror', mirrorWriteMode: 'review_patch', host: 'gpu' },
    global: {},
    project: {},
  };
  sandbox.renderSettingsFallbackUi();
  assert.equal(/stdin_review|Worktree/i.test(getEl('desc-set-global-fb').textContent), false);
  sandbox.loadedSettingsData.effective.claude = {
    transport: 'ssh',
    ssh: { mode: 'remote_mirror', mirrorWriteMode: 'off', host: 'gpu' },
    global: {},
    project: {},
  };
  sandbox.renderSettingsFallbackUi();
  assert.match(getEl('desc-set-global-fb').textContent, /stdin_review|Worktree/i);

  // Save in global scope -> verify exact payload.fallbacks
  await sandbox.submitSettingsSave(false);
  const globalSave = postedCalls[0];
  assert.equal(globalSave.postUrl, '/api/settings_save');
  assert.equal(globalSave.opts.allowGetFallback, false);
  assert.deepEqual(JSON.parse(JSON.stringify(globalSave.payload.fallbacks)), {
    modes: {
      worktree: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'high' },
      readonly: null,
      review: null,
    },
    global: { engine: 'claude', model: 'opus', effort: 'max' },
  });

  // 3. Project scope 3-state: Follow Global preview (locked), Explicit Disable ('none'), Override, Reset
  sandbox.setLoadedEffective({
    ...sandbox.loadedSettingsData.effective,
    hasFallbacksProjectOverride: false,
    fallbacks: {
      modes: { worktree: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'high' }, readonly: null, review: null },
      global: { engine: 'claude', model: 'opus', effort: 'max' },
      sources: { modes: { worktree: 'global', readonly: 'none', review: 'none' }, global: 'global' },
      globalLayer: {
        modes: { worktree: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'high' }, readonly: null, review: null },
        global: { engine: 'claude', model: 'opus', effort: 'max' },
      },
      projectLayer: {},
      hasProjectOverride: false,
    },
  });
  sandbox.setScope('project');
  sandbox.resetSettingsRowDrafts('project');
  sandbox.renderSettingsScreen(true);

  assert.equal(getEl('set-worktree-fb-engine').value, '');
  assert.match(getEl('set-worktree-fb-engine').options[0].textContent, /Follow Global/i);
  assert.equal(getEl('set-worktree-fb-model').disabled, true);
  assert.equal(getEl('set-worktree-fb-tier').disabled, true);
  assert.match(getEl('pill-set-worktree-fb').textContent, /^Global:/);
  assert.equal(getEl('btn-settings-reset').disabled, true);

  // Explicit project disable ('none') unlocks reset button and emits { engine: 'none' }
  getEl('set-worktree-fb-engine').value = 'none';
  getEl('set-worktree-fb-engine').dispatchEvent('change');
  assert.equal(getEl('pill-set-worktree-fb').textContent, 'Disabled (Project)');
  assert.equal(getEl('set-worktree-fb-model').disabled, true);
  assert.equal(getEl('btn-settings-reset').disabled, false);

  // Antigravity concrete model in readonly project slot includes labels
  getEl('set-readonly-fb-engine').value = 'antigravity';
  getEl('set-readonly-fb-engine').dispatchEvent('change');
  getEl('set-readonly-fb-model').value = 'MODEL_GEMINI_PRO';
  getEl('set-readonly-fb-model').dispatchEvent('change');

  await sandbox.submitSettingsSave(false);
  const projSave = postedCalls[1];
  assert.equal(projSave.payload.scope, 'project');
  assert.deepEqual(JSON.parse(JSON.stringify(projSave.payload.fallbacks)), {
    modes: {
      worktree: { engine: 'none' },
      readonly: { engine: 'antigravity', model: 'MODEL_GEMINI_PRO', effort: '' },
      review: null,
    },
    global: null,
  });
  assert.equal(projSave.payload.labels.MODEL_GEMINI_PRO, 'Gemini Pro High');

  // 4. Old backend without model_fallback_settings hides controls & omits payload.fallbacks
  sandbox.setCapabilityState(['codex_engine', 'claude_engine'], 38);
  sandbox.renderSettingsScreen(true);
  assert.equal(getEl('set-worktree-fb-wrap').hidden, true);
  assert.equal(getEl('set-readonly-fb-wrap').hidden, true);
  assert.equal(getEl('set-review-fb-wrap').hidden, true);
  assert.equal(getEl('set-global-fb-group').hidden, true);
  await sandbox.submitSettingsSave(false);
  const oldSave = postedCalls[2];
  assert.equal('fallbacks' in oldSave.payload, false);
});

test('Board pills (.o2-fb-pill) and View B badge + banner render applied and exhausted states cleanly in 3 locales', () => {
  const { sandbox, getEl } = createSettingsVmContext();
  const thApplied = {
    threadId: 'thr-101',
    localId: 'thr-101',
    title: 'Fix auth bug',
    bucket: 'done',
    engine: 'codex',
    conversationId: 'codex:1',
    fallbackInfo: {
      applied: true,
      phase: 2,
      hopIndex: 1,
      totalHops: 3,
      role: 'mode_fallback',
      reason: 'quota_exhausted',
      from: { engine: 'antigravity', model: 'MODEL_PLACEHOLDER_M26', effort: '' },
      to: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'high' },
      exhausted: false,
    },
  };
  const thExhausted = {
    ...thApplied,
    threadId: 'thr-102',
    localId: 'thr-102',
    bucket: 'waiting',
    waitingReason: 'error',
    fallbackInfo: {
      applied: false,
      phase: 2,
      hopIndex: 2,
      totalHops: 3,
      reason: 'model_unavailable',
      from: { engine: 'codex', model: 'gpt-5.3-codex', effort: 'high' },
      to: { engine: 'claude', model: 'opus', effort: 'max' },
      exhausted: true,
    },
  };

  const swarmApplied = sandbox.renderSwarmRow(thApplied);
  const o2Applied = sandbox.renderO2ThreadCard(thApplied);
  assert.match(swarmApplied, /o2-fb-pill is-applied/);
  assert.match(o2Applied, /o2-fb-pill is-applied/);

  const swarmExh = sandbox.renderSwarmRow(thExhausted);
  assert.match(swarmExh, /o2-fb-pill is-exhausted/);

  // View B en / zh-CN / zh-TW
  sandbox.renderThreadHeader(thApplied);
  assert.equal(getEl('chat-fallback-badge').hidden, false);
  assert.equal(getEl('chat-fallback-badge').className, 'o2-fb-pill is-applied');
  assert.equal(getEl('thread-fallback-banner').hidden, false);
  assert.match(getEl('thread-fallback-banner').textContent, /Phase 2/i);

  sandbox.setLocale('zh-CN');
  sandbox.renderThreadHeader(thExhausted);
  assert.equal(getEl('chat-fallback-badge').className, 'o2-fb-pill is-exhausted');
  assert.equal(getEl('chat-fallback-badge').textContent, '回退耗尽');
  assert.match(getEl('thread-fallback-banner').textContent, /失败/);

  // zh-TW localization check
  sandbox.setLocale('zh-TW');
  sandbox.renderThreadHeader(thApplied);
  assert.equal(getEl('chat-fallback-badge').className, 'o2-fb-pill is-applied');
  assert.match(getEl('chat-fallback-badge').textContent, /^已回退:/);
  assert.match(getEl('thread-fallback-banner').textContent, /第 2 階段自動回退/);
  sandbox.renderThreadHeader(thExhausted);
  assert.equal(getEl('chat-fallback-badge').className, 'o2-fb-pill is-exhausted');
  assert.equal(getEl('chat-fallback-badge').textContent, '回退耗盡');
  assert.match(getEl('thread-fallback-banner').textContent, /失敗/);

  // P2-8: Same-engine Antigravity fallback resolves human-readable model display names (never raw MODEL_PLACEHOLDER_)
  sandbox.setLocale('en');
  const thSameAgy = {
    ...thApplied,
    engine: 'antigravity',
    fallbackInfo: {
      applied: true,
      phase: 2,
      hopIndex: 1,
      totalHops: 2,
      reason: 'model_unavailable',
      from: { engine: 'antigravity', model: 'MODEL_PLACEHOLDER_M26', effort: '' },
      to: { engine: 'antigravity', model: 'MODEL_GEMINI_PRO', effort: '' },
      exhausted: false,
    },
  };
  const sameAgyPillHtml = sandbox.renderSwarmRow(thSameAgy);
  assert.match(sameAgyPillHtml, /Claude Sonnet 4\.6/);
  assert.match(sameAgyPillHtml, /Gemini Pro High/);
  assert.equal(sameAgyPillHtml.includes('MODEL_PLACEHOLDER_'), false);
  sandbox.renderThreadHeader(thSameAgy);
  assert.match(getEl('chat-fallback-badge').textContent, /Claude Sonnet 4\.6/);
  assert.equal(getEl('chat-fallback-badge').textContent.includes('MODEL_PLACEHOLDER_'), false);

  // XSS escaping verification for .o2-fb-pill HTML attributes/content and View B banner textContent
  const thXss = {
    ...thApplied,
    fallbackInfo: {
      applied: true,
      phase: 2,
      hopIndex: 1,
      totalHops: 2,
      reason: '<img src=x onerror=alert(1)>" onmouseover="alert(2)',
      from: { engine: 'codex', model: 'gpt-5.3-codex', effort: '' },
      to: { engine: 'codex', model: '<img src=x onerror=alert(1)>" onclick="evil()', effort: '' },
      exhausted: false,
    },
  };
  const xssSwarmHtml = sandbox.renderSwarmRow(thXss);
  const xssO2Html = sandbox.renderO2ThreadCard(thXss);
  for (const html of [xssSwarmHtml, xssO2Html]) {
    assert.equal(html.includes('<img src=x'), false, 'XSS tag must be HTML-escaped in card pill');
    assert.equal(html.includes('" onmouseover="'), false, 'XSS attribute break must be escaped');
    assert.match(html, /&lt;img src=x/);
    assert.match(html, /&quot;/);
  }

  // Clearing on non-fallback thread & external view reset
  sandbox.renderThreadHeader({ threadId: 'thr-103', localId: 'thr-103', title: 'Normal', engine: 'antigravity' });
  assert.equal(getEl('chat-fallback-badge').hidden, true);
  assert.equal(getEl('thread-fallback-banner').hidden, true);

  sandbox.renderThreadHeader(thApplied);
  assert.equal(getEl('thread-fallback-banner').hidden, false);
  sandbox.applyExternalReadOnlyUiState(false);
  assert.equal(getEl('chat-fallback-badge').hidden, true);
  assert.equal(getEl('thread-fallback-banner').hidden, true);
});

test('Dispatch drawer passes fromSettingsDefault: true only when aligned with Settings default engine & __follow_global__', async () => {
  const appSrc = readStrictLf(APP_JS_PATH);
  const start = appSrc.indexOf("document.getElementById('btn-submit-dispatch').addEventListener('click',");
  assert.ok(start > 0);
  const arrowStart = appSrc.indexOf('=>', start);
  const bodyStart = appSrc.indexOf('{', arrowStart);
  const handlerBody = extractBalancedBracedBlock(appSrc, bodyStart, bodyStart, 'btn-submit-dispatch');

  const elements = new Map();
  const mk = (id, init = {}) => {
    const el = { id, value: '', hidden: false, disabled: false, textContent: '', options: [], dataset: {}, ...init };
    elements.set(id, el);
    return el;
  };
  mk('f-title', { value: 'Fix bug' });
  mk('f-prompt', { value: 'Inspect src/foo.mjs' });
  mk('f-branch', { value: '' });
  mk('dispatch-msg');
  mk('f-model', { value: '__follow_global__' });
  mk('f-tier', { value: '', disabled: false });
  mk('btn-submit-dispatch', { textContent: 'Start Thread' });

  const dispatches = [];
  let curEngine = 'codex';
  let curModelVal = '';
  let curEffortVal = '';
  const ctx = {
    L: () => ({ fErrReq: 'req', fCreating: 'creating', fSubmit: 'Start Thread' }),
    document: { getElementById: (id) => elements.get(id) || null },
    elFModel: elements.get('f-model'),
    dispatchInFlight: false,
    dispatchThreadMode: 'worktree',
    dispatchEngineOverride: '',
    dispatchModelSelectDirty: false,
    lastBoardKey: '',
    scopeEpoch: 0,
    lastHasGitRepo: true,
    lastSnap: { scopeKey: 's1', coordinator: { conversationId: 'conv-1' } },
    lastSnapScopeEpoch: 0,
    getDispatchThreadMode: () => 'worktree',
    getDispatchEngine: () => curEngine,
    getEffectiveDefaultEngineForMode: () => 'codex',
    readDispatchModelValue: () => curModelVal,
    readDispatchReasoningEffortValue: () => curEffortVal,
    getEffectiveClaudeSettingsSafe: () => ({}),
    supportsCoordinatorTasks: () => false,
    supportsClaudeSshTransport: () => true,
    syncHostConversationScope: async () => {},
    buildScopePayload: (obj) => obj,
    postApi: async (url, _getUrl, payload) => {
      dispatches.push({ url, payload });
      return { ok: true, thread: { threadId: 'thr-1' } };
    },
    resetDispatchModelSelect: () => {},
    setDrawerOpen: () => {},
    closeDispatch: () => {},
    refreshBoard: async () => {},
    formatDispatchErrorMessage: () => 'err',
    openThreadPrimary: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(
    `async function triggerDispatchSubmit(ev) ${handlerBody}\nthis.triggerDispatchSubmit = triggerDispatchSubmit;`,
    ctx,
  );

  // 1. Default engine + __follow_global__ + empty effort -> fromSettingsDefault: true
  await ctx.triggerDispatchSubmit.call(ctx, { currentTarget: elements.get('btn-submit-dispatch') });
  assert.equal(dispatches.length, 1, `Expected dispatch[0], err=${elements.get('dispatch-msg').textContent}`);
  assert.equal(dispatches[0].payload.fromSettingsDefault, true);

  // 2. Switched engine away from settings default -> fromSettingsDefault: false
  elements.get('f-title').value = 'Fix bug 2';
  elements.get('f-prompt').value = 'Inspect src/bar.mjs';
  curEngine = 'claude';
  await ctx.triggerDispatchSubmit.call(ctx, { currentTarget: elements.get('btn-submit-dispatch') });
  assert.equal(dispatches.length, 2, `Expected dispatch[1], err=${elements.get('dispatch-msg').textContent}`);
  assert.equal(dispatches[1].payload.fromSettingsDefault, false);

  // 3. Default engine + explicit model slug -> fromSettingsDefault: false
  elements.get('f-title').value = 'Fix bug 3';
  elements.get('f-prompt').value = 'Inspect src/baz.mjs';
  curEngine = 'codex';
  elements.get('f-model').value = 'gpt-5.4-codex';
  curModelVal = 'gpt-5.4-codex';
  await ctx.triggerDispatchSubmit.call(ctx, { currentTarget: elements.get('btn-submit-dispatch') });
  assert.equal(dispatches.length, 3, `Expected dispatch[2], err=${elements.get('dispatch-msg').textContent}`);
  assert.equal(dispatches[2].payload.fromSettingsDefault, false);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const MIDDLE_DOT = String.fromCharCode(0x00b7);

function readLf(path) {
  return readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
}

function extractBalancedFn(source, fnName) {
  const sig = `function ${fnName}(`;
  const asyncSig = `async function ${fnName}(`;
  let idx = source.indexOf(asyncSig);
  if (idx < 0) idx = source.indexOf(sig);
  assert.ok(idx >= 0, `Missing function ${fnName}`);
  const parenOpen = source.indexOf('(', idx);
  let pDepth = 0;
  let parenClose = parenOpen;
  for (let i = parenOpen; i < source.length; i += 1) {
    if (source[i] === '(') pDepth += 1;
    else if (source[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        parenClose = i;
        break;
      }
    }
  }
  const braceOpen = source.indexOf('{', parenClose);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  const tmplExprDepths = [];
  for (let i = braceOpen; i < source.length; i += 1) {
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
    if (inTpl) {
      if (ch === '\\') escaped = true;
      else if (ch === '$' && next === '{') {
        tmplExprDepths.push(depth);
        depth += 1;
        inTpl = false;
        i += 1;
      } else if (ch === '`') {
        inTpl = false;
      }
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
      inTpl = true;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (tmplExprDepths.length > 0 && depth === tmplExprDepths[tmplExprDepths.length - 1]) {
        tmplExprDepths.pop();
        inTpl = true;
      } else if (depth === 0) {
        return source.slice(idx, i + 1);
      }
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

function makeMiniEl(id = '') {
  const attrs = new Map();
  const classes = new Set();
  const el = {
    id,
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    innerHTML: '',
    title: '',
    placeholder: '',
    style: {},
    dataset: {},
    options: [],
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        const next = force === undefined ? !classes.has(c) : Boolean(force);
        if (next) classes.add(c);
        else classes.delete(c);
        return next;
      },
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    querySelectorAll() {
      return [];
    },
    focus() {},
  };
  return el;
}

function extractI18nObject(appSrc) {
  const start = appSrc.indexOf('const I18N = {');
  assert.ok(start >= 0, 'Missing I18N object');
  const braceOpen = appSrc.indexOf('{', start);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  const tmplExprDepths = [];
  for (let i = braceOpen; i < appSrc.length; i += 1) {
    const ch = appSrc[i];
    const next = appSrc[i + 1] || '';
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
    if (inTpl) {
      if (ch === '\\') escaped = true;
      else if (ch === '$' && next === '{') {
        tmplExprDepths.push(depth);
        depth += 1;
        inTpl = false;
        i += 1;
      } else if (ch === '`') {
        inTpl = false;
      }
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
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inTpl = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (tmplExprDepths.length > 0 && depth === tmplExprDepths[tmplExprDepths.length - 1]) {
        tmplExprDepths.pop();
        inTpl = true;
      } else if (depth === 0) {
        const objSrc = appSrc.slice(braceOpen, i + 1);
        return vm.runInNewContext(`(${objSrc})`);
      }
    }
  }
  throw new Error('Unclosed I18N object');
}

function createPromptUiSandbox(appSrc, { capabilities = ['prompt_mounts', 'prompt_mounts_model_filter'] } = {}) {
  const els = new Map();
  const ids = [
    'library-subtabs',
    'lbl-library-subtab-memory',
    'lbl-library-subtab-prompts',
    'btn-library-subtab-memory',
    'btn-library-subtab-prompts',
    'cnt-library-subtab-prompts',
    'badge-prompts',
    'library-memory-pane',
    'prompt-mounts-pane',
    'pm-budget-mounted',
    'pm-budget-peak',
    'pm-budget-coord',
    'pm-budget-worker',
    'pm-budget-progressbar',
    'pm-budget-progress-fill',
    'pm-budget-warn',
    'btn-pm-unmount-all',
    'btn-pm-new',
    'pm-search-input',
    'btn-pm-search-clear',
    'pm-role-filters',
    'pm-err',
    'pm-err-text',
    'btn-pm-retry',
    'pm-content',
    'dispatch-prompts-wrap',
    'btn-dispatch-prompts-toggle',
    'lbl-dispatch-prompts-summary',
    'badge-dispatch-prompts-override',
    'btn-dispatch-prompts-reset',
    'dispatch-prompts-body',
  ];
  for (const id of ids) els.set(id, makeMiniEl(id));

  const i18n = extractI18nObject(appSrc);
  const calls = {
    postApi: [],
    fetchJson: [],
    toasts: [],
    closedModal: 0,
    syncHost: 0,
    backendMismatch: [],
  };

  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Map,
    Set,
    Error,
    RegExp,
    TextEncoder,
    Buffer,
    URLSearchParams,
    document: {
      getElementById: (id) => els.get(id) || null,
    },
    I18N: i18n,
    curLocale: 'zh-CN',
    L() {
      return i18n[sandbox.curLocale] || i18n.en;
    },
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    serverCapabilities: new Set(capabilities),
    workspace: '/repo/demo',
    activeScopeKey: 'scope-a',
    scopeEpoch: 1,
    lastSnap: { scopeKey: 'scope-a', promptMountsSummary: { totalCount: 0, enabledCount: 0, coordinatorCount: 0, coordinatorTokens: 0, maxWorkerTokens: 0 } },
    lastBoardHeaderKey: 'prev',
    dispatchThreadMode: 'worktree',
    lastHasGitRepo: true,
    API_READ_TIMEOUT_MS: 5000,
    AbortController,
    activeModalCtx: null,
    closePtModal: () => {
      calls.closedModal += 1;
      sandbox.activeModalCtx = null;
    },
    syncHostConversationScope: async () => {
      calls.syncHost += 1;
    },
    buildScopePayload: (extra = {}, opts = {}) => ({
      workspacePath: sandbox.workspace,
      ...extra,
      __stripUnmatchedHostConv: Boolean(opts.stripUnmatchedHostConv),
    }),
    inspectServerInfo: () => {},
    markStaleBackendMismatch: (code) => calls.backendMismatch.push(code),
    flashToast: (msg, tone) => calls.toasts.push({ msg, tone }),
    postApi: async (postPath, getFallback, payload, opts) => {
      calls.postApi.push({ postPath, getFallback, payload, opts });
      return sandbox.__nextPostRes;
    },
    fetchJsonWithTimeout: async (url, opts, cfg) => {
      calls.fetchJson.push({ url, opts, cfg });
      if (sandbox.__nextFetchErr) throw sandbox.__nextFetchErr;
      return { data: sandbox.__nextFetchData };
    },
    getDispatchThreadMode: () => sandbox.dispatchThreadMode,
    populateDispatchModelSelect: () => {},
    invalidateDispatchClaudeSshPreview: () => {},
    __nextPostRes: { ok: true, action: 'prompts_toggle', scopeKey: 'scope-a', prompts: [], summary: { totalCount: 0, enabledCount: 0, coordinatorCount: 0, coordinatorTokens: 0, maxWorkerTokens: 0 } },
    __nextFetchData: { ok: true, action: 'prompts_list', scopeKey: 'scope-a', prompts: [], summary: { totalCount: 0, enabledCount: 0, coordinatorCount: 0, coordinatorTokens: 0, maxWorkerTokens: 0 } },
    __nextFetchErr: null,
  };

  const fnNames = [
    'supportsPromptMounts',
    'supportsPromptMountsModelFilter',
    'utf8ByteLengthClient',
    'estimatePromptTokensClient',
    'parsePromptModelsInput',
    'formatPromptModelsInput',
    'validatePromptIdClient',
    'wildcardMatchPromptModel',
    'extractPromptModelCandidatesClient',
    'buildPromptModelProbeFromPatternClient',
    'normalizeKnownPromptModelProfileClient',
    'collectKnownPromptModelCandidates',
    'buildPromptEvalModelProfilesClient',
    'matchesPromptModelProfileClient',
    'computeSingleRoleModelPeakClient',
    'normalizePromptItemModelsClient',
    'computePromptMountsSummaryClient',
    'getEffectivePromptMountsSummary',
    'filterPromptMountsList',
    'buildPromptMountTogglePayload',
    'computeDispatchPromptPlan',
    'getDispatchPromptOverridePayload',
    'getPromptRoleLabel',
    'getPromptFileStatusLabel',
    'resetPromptMountsState',
    'syncLibraryPromptsTabBadge',
    'syncLibrarySubtabsUi',
    'setLibrarySubtab',
    'applyPromptMountsResponse',
    'loadPromptMounts',
    'renderPromptMountCardHtml',
    'renderPromptMountsPane',
    'togglePromptMountField',
    'unmountAllPromptMounts',
    'syncDispatchPromptsUi',
    'resetDispatchPromptOverrides',
    'setDispatchThreadMode',
  ];

  const headerDecls = `
    const PROMPT_MOUNT_MAX_BYTES = 32 * 1024;
    const PROMPT_MOUNT_WARN_TOKENS = 4000;
    const PROMPT_MOUNT_MAX_MODELS = 32;
    const PROMPT_MOUNT_MAX_MODEL_LEN = 120;
    const PROMPT_MOUNT_EVAL_KNOWN_CAP = 256;
    const PROMPT_MOUNT_EVAL_PROBE_CAP = 256;
    const PROMPT_MOUNT_NON_CONCRETE_RE =
      /^(?:auto|none|unspecified|inherit|default|model_unspecified|__follow_global__|__inherit__|__custom__)$/i;
    const PROMPT_MOUNT_CTRL_RE = /[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]/;
    const PROMPT_MOUNT_TARGETS = Object.freeze(['coordinator', 'worktree', 'readonly', 'review']);
    const PROMPT_MOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
    const PROMPT_MOUNT_RESERVED_ID_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
    const PROMPT_MOUNT_EXT_RE = /\\.(?:md|markdown|txt)$/i;
    const PROMPT_MOUNT_CJK_RE = /[\\u3000-\\u303f\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef]/g;
    var promptMountsList = [];
    var promptMountsBudget = null;
    var promptMountsLoading = false;
    var promptMountsLoaded = false;
    var promptMountsScopeKey = '';
    var promptMountsError = '';
    var promptMountsReqSeq = 0;
    var promptMountsAbortCtrl = null;
    var promptMountsBusyKeys = new Set();
    var promptMountsUnmountAllBusy = false;
    var promptMountsSubtab = 'memory';
    var promptMountsSearchQuery = '';
    var promptMountsRoleFilter = 'all';
    var promptMountsRenderKey = '';
    var promptMountsEditingModelsKey = '';
    var promptMountsEditingModelsDraft = '';
    var promptMountsEditingModelsErr = '';
    var dispatchPromptsExpanded = false;
    var dispatchPromptOverrides = null;
  `;

  const code = [headerDecls, ...fnNames.map((n) => extractBalancedFn(appSrc, n))].join('\n\n');
  vm.runInNewContext(code, sandbox);
  return { sandbox, els, calls };
}

test('Prompt Mounts I18N symmetry (en / zh-CN / zh-TW) and zero U+00B7 in touched assets', () => {
  const appSrc = readLf(APP_JS_PATH);
  const htmlSrc = readLf(HTML_PATH);
  const cssSrc = readLf(CSS_PATH);
  const mainSrc = readLf(MAIN_MJS_PATH);
  const i18n = extractI18nObject(appSrc);

  const enKeys = Object.keys(i18n.en).sort();
  assert.deepEqual(Object.keys(i18n['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18n['zh-TW']).sort(), enKeys);

  const pmKeys = enKeys.filter((k) => k.startsWith('pm') || k.startsWith('libSubtab') || k === 'libPromptsBadgeTip');
  assert.ok(pmKeys.length >= 70, `Expected >= 70 prompt mount I18N keys, got ${pmKeys.length}`);
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of pmKeys) {
      assert.equal(typeof i18n[loc][k], typeof i18n.en[k], `Type mismatch for ${loc}.${k}`);
      if (typeof i18n[loc][k] === 'string') {
        assert.equal(i18n[loc][k].includes(MIDDLE_DOT), false, `${loc}.${k} must not contain U+00B7`);
      } else if (typeof i18n[loc][k] === 'function') {
        const sample = i18n[loc][k]('demo', '12', '34');
        assert.equal(String(sample).includes(MIDDLE_DOT), false, `${loc}.${k}() must not emit U+00B7`);
      }
    }
  }

  for (const [name, src] of [
    ['sidecars/threads/index.html', htmlSrc],
    ['sidecars/threads/theme.css', cssSrc],
    ['sidecars/threads/app.js', appSrc],
    ['sidecars/threads/main.mjs', mainSrc],
  ]) {
    assert.equal(src.includes(MIDDLE_DOT), false, `${name} must not contain U+00B7`);
  }

  // Strict LF and zero BOM in this new test file
  const rawSelf = readFileSync(fileURLToPath(import.meta.url));
  assert.equal(rawSelf.includes(Buffer.from('\r')), false, 'tests/prompts-mount-ui.test.mjs must use LF');
  assert.equal(rawSelf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'no BOM');
});

test('theme.css keeps exact 19 infinite animations, zero transition: all, and light/off/narrow rules', () => {
  const css = readLf(CSS_PATH);
  const infiniteCount = (css.match(/animation\s*:[^;\n]*\binfinite\b/g) || []).length;
  assert.equal(infiniteCount, 19, `Expected exact 19 infinite animations, got ${infiniteCount}`);
  assert.equal(/transition\s*:\s*all\b/i.test(css), false, 'transition: all is forbidden');
  assert.match(css, /\.tab-badge\.accent\s*\{/);
  assert.match(css, /:root\[data-theme="light"\]\s+\.pt-pm-card\.is-enabled/);
  assert.match(css, /:root\[data-status-tint="off"\]\s+\.pt-pm-card\.is-enabled/);
  assert.match(css, /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-pm-card\.is-enabled/);
  assert.match(css, /@media\s*\(max-width:\s*360px\)[\s\S]*\.pt-pm-card/);
  assert.match(css, /@media\s*\(max-width:\s*420px\)[\s\S]*\.pt-pm-modal-grid/);
});

test('capability gating hides subtabs, badge, and dispatch override bar when prompt_mounts absent', () => {
  const appSrc = readLf(APP_JS_PATH);
  const { sandbox, els } = createPromptUiSandbox(appSrc, { capabilities: [] });

  assert.equal(sandbox.supportsPromptMounts(), false);
  sandbox.promptMountsSubtab = 'prompts';
  sandbox.lastSnap.promptMountsSummary = { totalCount: 3, enabledCount: 2, coordinatorCount: 1, coordinatorTokens: 300, maxWorkerTokens: 200 };

  sandbox.syncLibrarySubtabsUi(sandbox.lastSnap);
  sandbox.syncDispatchPromptsUi({ loadIfNeeded: true });

  assert.equal(sandbox.promptMountsSubtab, 'memory');
  assert.equal(els.get('library-subtabs').hidden, true);
  assert.equal(els.get('library-memory-pane').hidden, false);
  assert.equal(els.get('prompt-mounts-pane').hidden, true);
  assert.equal(els.get('badge-prompts').hidden, true);
  assert.equal(els.get('dispatch-prompts-wrap').hidden, true);
});

test('budget, token estimate, ID validation, and filter helpers match backend contracts', () => {
  const appSrc = readLf(APP_JS_PATH);
  const { sandbox } = createPromptUiSandbox(appSrc);

  assert.equal(sandbox.estimatePromptTokensClient('   '), 0);
  assert.equal(sandbox.estimatePromptTokensClient('abcd'), 1);
  assert.equal(sandbox.estimatePromptTokensClient('你好世界'), 3);
  assert.equal(sandbox.utf8ByteLengthClient('你好'), 6);

  assert.equal(sandbox.validatePromptIdClient('code-style_1').ok, true);
  assert.equal(sandbox.validatePromptIdClient('').reason, 'required');
  assert.equal(sandbox.validatePromptIdClient('Upper').ok, false);
  assert.equal(sandbox.validatePromptIdClient('../escape').ok, false);
  assert.equal(sandbox.validatePromptIdClient('CON').ok, false);

  const summary = sandbox.computePromptMountsSummaryClient([
    { id: 'p1', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 2500, targets: ['coordinator', 'worktree'] },
    { id: 'g1', scope: 'global', enabled: true, fileStatus: 'ok', tokens: 2000, targets: ['worktree', 'review'] },
    { id: 'g1', scope: 'global', enabled: true, fileStatus: 'ok', tokens: 9999, targets: ['coordinator'], shadowedByProject: true },
    { id: 'p-off', scope: 'project', enabled: false, fileStatus: 'ok', tokens: 5000, targets: ['coordinator', 'worktree'] },
    { id: 'p-miss', scope: 'project', enabled: true, fileStatus: 'missing', tokens: 800, targets: ['coordinator'] },
  ]);
  assert.equal(summary.totalCount, 4);
  assert.equal(summary.enabledCount, 2);
  assert.equal(summary.coordinatorCount, 1);
  assert.equal(summary.coordinatorTokens, 2500);
  assert.equal(summary.workerTokens.worktree, 4500);
  assert.equal(summary.workerTokens.readonly, 0);
  assert.equal(summary.workerTokens.review, 2000);
  assert.equal(summary.maxWorkerTokens, 4500);

  const filtered = sandbox.filterPromptMountsList(
    [
      { id: 'a', title: 'Security Rules', tags: ['sec'], targets: ['review'], defaultTargets: ['review'] },
      { id: 'b', title: 'Frontend Style', tags: ['css'], targets: ['worktree'], defaultTargets: ['worktree'] },
    ],
    'sec',
    'review',
  );
  assert.deepEqual([...filtered.map((x) => x.id)], ['a']);
});

test('dispatch drawer inheritance, mode switch reset, and one-off override payload semantics', () => {
  const appSrc = readLf(APP_JS_PATH);
  const { sandbox, els } = createPromptUiSandbox(appSrc);

  sandbox.promptMountsLoaded = true;
  sandbox.promptMountsScopeKey = 'scope-a';
  sandbox.promptMountsList = [
    { id: 'p-wt', scope: 'project', title: 'WT Guide', enabled: true, fileStatus: 'ok', tokens: 120, targets: ['worktree'] },
    { id: 'p-rv', scope: 'global', title: 'Review Guide', enabled: true, fileStatus: 'ok', tokens: 200, targets: ['review'] },
    { id: 'p-off', scope: 'project', title: 'Optional Extra', enabled: false, fileStatus: 'ok', tokens: 80, targets: ['worktree', 'review'] },
    { id: 'p-bad', scope: 'project', title: 'Broken Link', enabled: true, fileStatus: 'missing', tokens: 50, targets: ['worktree'] },
    { id: 'p-wt', scope: 'global', title: 'Shadowed Global', enabled: true, fileStatus: 'ok', tokens: 999, targets: ['worktree'], shadowedByProject: true },
  ];

  // Default worktree mode -> no override -> omit promptIds
  const defPayload = sandbox.getDispatchPromptOverridePayload(sandbox.promptMountsList, 'worktree', null);
  assert.equal(defPayload.hasOverride, false);
  assert.equal('promptIds' in defPayload, false);

  // Add optional extra + skip default p-wt -> emits only ['p-off']
  const ovMap = new Map([['p-off', true], ['p-wt', false]]);
  const plan = sandbox.computeDispatchPromptPlan(sandbox.promptMountsList, 'worktree', ovMap);
  assert.equal(plan.hasOverride, true);
  assert.deepEqual([...plan.selectedIds], ['p-off']);
  assert.equal(plan.totalTokens, 80);
  assert.equal(plan.addedCount, 1);
  assert.equal(plan.skippedCount, 1);
  assert.equal(plan.rows.length, 4, 'shadowed global entry must be excluded');
  assert.equal(plan.rows.find((r) => r.id === 'p-bad').tag, 'broken');

  // Uncheck all defaults -> emits explicit empty array promptIds: []
  const emptyOv = new Map([['p-wt', false]]);
  const emptyPayload = sandbox.getDispatchPromptOverridePayload(sandbox.promptMountsList, 'worktree', emptyOv);
  assert.equal(emptyPayload.hasOverride, true);
  assert.deepEqual([...emptyPayload.promptIds], []);

  // Switching thread mode resets overrides and recomputes defaults for review mode
  sandbox.dispatchPromptOverrides = ovMap;
  sandbox.dispatchPromptsExpanded = true;
  sandbox.setDispatchThreadMode('review');
  assert.equal(sandbox.dispatchPromptOverrides, null);
  assert.equal(sandbox.dispatchThreadMode, 'review');
  assert.match(els.get('lbl-dispatch-prompts-summary').textContent, /1/);
  assert.match(els.get('lbl-dispatch-prompts-summary').textContent, /200/);
  assert.equal(els.get('badge-dispatch-prompts-override').hidden, true);
});

test('POST-only toggle & unmountAll enforce stripUnmatchedHostConv and allowGetFallback: false', async () => {
  const appSrc = readLf(APP_JS_PATH);
  const { sandbox, calls, els } = createPromptUiSandbox(appSrc);

  // Toggling a global prompt uses scope: 'project' override safely
  const globalPrompt = { id: 'g-rules', scope: 'global', title: 'Global Rules', enabled: true, fileStatus: 'ok', tokens: 300, targets: ['coordinator'], projectOverrideEnabled: null, projectOverrideTargets: null };
  sandbox.__nextPostRes = {
    ok: true,
    action: 'prompts_toggle',
    scopeKey: 'scope-a',
    prompts: [{ ...globalPrompt, enabled: false, projectOverrideEnabled: false }],
    summary: { totalCount: 1, enabledCount: 0, coordinatorCount: 0, coordinatorTokens: 0, workerTokens: { worktree: 0, readonly: 0, review: 0 }, maxWorkerTokens: 0 },
  };
  await sandbox.togglePromptMountField(globalPrompt, { enabled: false });

  assert.equal(calls.postApi.length, 1);
  assert.equal(calls.postApi[0].postPath, '/api/prompts/toggle');
  assert.equal(calls.postApi[0].getFallback, '');
  assert.equal(calls.postApi[0].opts.allowGetFallback, false);
  assert.equal(calls.postApi[0].opts.timeoutMs, 0);
  assert.equal(calls.postApi[0].opts.expectServerInfo, true);
  assert.equal(calls.postApi[0].payload.__stripUnmatchedHostConv, true);
  assert.equal(calls.postApi[0].payload.scope, 'project');
  assert.equal(calls.postApi[0].payload.id, 'g-rules');
  assert.equal(calls.postApi[0].payload.enabled, false);
  assert.equal(els.get('badge-prompts').hidden, true);

  // Unmount all
  await sandbox.unmountAllPromptMounts();
  assert.equal(calls.postApi.length, 2);
  assert.equal(calls.postApi[1].postPath, '/api/prompts/toggle');
  assert.equal(calls.postApi[1].payload.unmountAll, true);
  assert.equal(calls.postApi[1].payload.scope, 'project');
  assert.equal(calls.postApi[1].payload.__stripUnmatchedHostConv, true);
  assert.equal(sandbox.promptMountsUnmountAllBusy, false);

  // Card switch accessibility: role="switch" + aria-checked + aria-label ONLY (no aria-labelledby conflict)
  const cardHtml = sandbox.renderPromptMountCardHtml(
    { ...globalPrompt, enabled: false, projectOverrideEnabled: false, sourceType: 'file', filePath: 'docs/x.md', fileStatus: 'missing' },
    sandbox.L(),
  );
  assert.match(cardHtml, /role="switch"/);
  assert.match(cardHtml, /aria-checked="false"/);
  assert.match(cardHtml, /aria-label="/);
  assert.equal(/aria-labelledby=/.test(cardHtml), false);
  assert.match(cardHtml, /0 tok/);
  assert.match(cardHtml, /data-pm-action="reset-inherit"/);
  assert.match(cardHtml, /文件缺失/);
});

test('scope reset symmetrically clears state, closes prompt modal, bumps seq, and releases loading lock', async () => {
  const appSrc = readLf(APP_JS_PATH);
  const { sandbox, calls } = createPromptUiSandbox(appSrc);

  sandbox.promptMountsList = [{ id: 'p1', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 100, targets: ['coordinator'] }];
  sandbox.promptMountsLoaded = true;
  sandbox.promptMountsLoading = true;
  sandbox.promptMountsScopeKey = 'scope-a';
  sandbox.promptMountsSearchQuery = 'foo';
  sandbox.promptMountsRoleFilter = 'review';
  sandbox.dispatchPromptsExpanded = true;
  sandbox.dispatchPromptOverrides = new Map([['p1', false]]);
  sandbox.activeModalCtx = { mode: 'prompt_mount_edit', busy: false };
  const prevSeq = sandbox.promptMountsReqSeq;

  let aborted = false;
  sandbox.promptMountsAbortCtrl = { abort: () => { aborted = true; } };
  sandbox.resetPromptMountsState({ closeModal: true });

  assert.equal(aborted, true);
  assert.ok(sandbox.promptMountsReqSeq > prevSeq);
  assert.equal(sandbox.promptMountsList.length, 0);
  assert.equal(sandbox.promptMountsLoaded, false);
  assert.equal(sandbox.promptMountsLoading, false);
  assert.equal(sandbox.promptMountsScopeKey, '');
  assert.equal(sandbox.promptMountsSearchQuery, '');
  assert.equal(sandbox.promptMountsRoleFilter, 'all');
  assert.equal(sandbox.dispatchPromptsExpanded, false);
  assert.equal(sandbox.dispatchPromptOverrides, null);
  assert.equal(calls.closedModal, 1);

  // loadPromptMounts always releases loading lock even on network error
  sandbox.__nextFetchErr = new Error('network down');
  await sandbox.loadPromptMounts({ force: true });
  assert.equal(sandbox.promptMountsLoading, false);
  assert.equal(sandbox.promptMountsError, 'network down');
});

test('index.html exposes required Prompt Mounts DOM anchors and app.js dispatches promptIds only on override', () => {
  const html = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);

  for (const id of [
    'badge-prompts',
    'library-subtabs',
    'btn-library-subtab-memory',
    'btn-library-subtab-prompts',
    'library-memory-pane',
    'prompt-mounts-pane',
    'pm-budget-bar',
    'pm-budget-peak',
    'btn-pm-unmount-all',
    'btn-pm-new',
    'pm-search-input',
    'pm-role-filters',
    'pm-content',
    'dispatch-prompts-wrap',
    'btn-dispatch-prompts-toggle',
    'dispatch-prompts-body',
    'pt-modal-prompt-box',
    'pt-pm-id',
    'pt-pm-scope',
    'pt-pm-source-seg',
    'pt-pm-file-path',
    'pt-pm-content',
    'pt-pm-metrics',
    'pt-pm-size-warn',
    'pt-pm-models',
    'lbl-pt-pm-models',
    'lbl-pt-pm-models-hint',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing DOM element #${id} in index.html`);
  }

  assert.match(appSrc, /\.\.\.\(promptOverrideInfo\.hasOverride \? \{ promptIds: promptOverrideInfo\.promptIds \} : \{\}\)/);
  assert.match(appSrc, /postApi\(\s*'\/api\/prompts\/save',\s*''/);
  assert.match(appSrc, /postApi\(\s*'\/api\/prompts\/toggle',\s*''/);
  assert.match(appSrc, /postApi\(\s*'\/api\/prompts\/delete',\s*''/);
});

test('modal create/edit validation, source switch, size limit warning, and locale sync', () => {
  const appSrc = readLf(APP_JS_PATH);
  const els = new Map();
  for (const id of [
    'pt-modal',
    'pt-modal-backdrop',
    'pt-modal-title',
    'pt-modal-thread',
    'pt-modal-wt-info',
    'pt-modal-warn',
    'pt-modal-err',
    'pt-modal-confirm',
    'pt-modal-cancel',
    'pt-modal-close',
    'pt-modal-prompt-box',
    'pt-pm-id',
    'pt-pm-scope',
    'btn-pt-pm-src-inline',
    'btn-pt-pm-src-file',
    'pt-pm-file-wrap',
    'pt-pm-content-wrap',
    'pt-pm-title',
    'pt-pm-desc',
    'pt-pm-tags',
    'pt-pm-file-path',
    'pt-pm-content',
    'pt-pm-metrics',
    'pt-pm-size-warn',
    'pt-pm-models',
    'lbl-pt-pm-models',
    'lbl-pt-pm-models-hint',
    'pt-pm-tgt-coordinator',
    'pt-pm-tgt-worktree',
    'pt-pm-tgt-readonly',
    'pt-pm-tgt-review',
    'pt-pm-models',
    'pt-pm-enable-row',
    'pt-pm-enable-now',
    'lbl-pt-pm-id',
    'lbl-pt-pm-id-hint',
    'lbl-pt-pm-scope',
    'lbl-pt-pm-source',
    'lbl-pt-pm-title',
    'lbl-pt-pm-desc',
    'lbl-pt-pm-tags',
    'lbl-pt-pm-file-path',
    'lbl-pt-pm-file-hint',
    'lbl-pt-pm-content',
    'lbl-pt-pm-targets',
    'lbl-pt-pm-tgt-coordinator',
    'lbl-pt-pm-tgt-worktree',
    'lbl-pt-pm-tgt-readonly',
    'lbl-pt-pm-tgt-review',
    'lbl-pt-pm-models',
    'lbl-pt-pm-models-hint',
    'lbl-pt-pm-enable-now',
  ]) {
    els.set(id, makeMiniEl(id));
  }
  els.get('pt-pm-scope').options = [makeMiniEl(), makeMiniEl()];
  const i18n = extractI18nObject(appSrc);
  const sb = {
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    RegExp,
    TextEncoder,
    Buffer,
    document: { getElementById: (id) => els.get(id) || null },
    I18N: i18n,
    curLocale: 'zh-CN',
    L() {
      return i18n[sb.curLocale] || i18n.en;
    },
    esc: (s) => String(s ?? ''),
    serverCapabilities: new Set(['prompt_mounts', 'prompt_mounts_model_filter']),
    activeModalCtx: null,
    elModalTitle: els.get('pt-modal-title'),
    elModalThread: els.get('pt-modal-thread'),
    elModalWtInfo: els.get('pt-modal-wt-info'),
    elModalWarn: els.get('pt-modal-warn'),
    elModalErr: els.get('pt-modal-err'),
    elModalConfirm: els.get('pt-modal-confirm'),
    elModalCancel: els.get('pt-modal-cancel'),
    elModalClose: els.get('pt-modal-close'),
    elModalBackdrop: els.get('pt-modal-backdrop'),
    resetExtraModalBoxes: () => {},
    syncModalConfirmButton: () => {
      if (sb.activeModalCtx?.mode === 'prompt_mount_edit') {
        sb.elModalConfirm.textContent = sb.activeModalCtx.isEdit
          ? sb.L().pmModalSaveBtn
          : sb.L().pmModalCreateConfirm;
      }
    },
  };
  const code = [
    `const PROMPT_MOUNT_MAX_BYTES = 32 * 1024;
     const PROMPT_MOUNT_MAX_MODELS = 32;
     const PROMPT_MOUNT_MAX_MODEL_LEN = 120;
     const PROMPT_MOUNT_CTRL_RE = /[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]/;
     const PROMPT_MOUNT_TARGETS = Object.freeze(['coordinator', 'worktree', 'readonly', 'review']);
     const PROMPT_MOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
     const PROMPT_MOUNT_RESERVED_ID_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
     const PROMPT_MOUNT_EXT_RE = /\\.(?:md|markdown|txt)$/i;
     const PROMPT_MOUNT_CJK_RE = /[\\u3000-\\u303f\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef]/g;`,
    ...[
      'supportsPromptMounts',
      'supportsPromptMountsModelFilter',
      'utf8ByteLengthClient',
      'estimatePromptTokensClient',
      'parsePromptModelsInput',
      'formatPromptModelsInput',
      'validatePromptIdClient',
      'syncPromptMountModalSourceUi',
      'syncPromptMountModalMetrics',
      'renderPromptMountModalLabels',
      'syncPromptMountModalLocale',
      'openPromptMountEditModal',
      'readAndValidatePromptMountModalDraft',
    ].map((n) => extractBalancedFn(appSrc, n)),
  ].join('\n\n');
  vm.runInNewContext(code, sb);

  // Create mode: invalid inline size -> warning + validation fail
  sb.openPromptMountEditModal({});
  assert.equal(els.get('pt-modal-prompt-box').hidden, false);
  assert.equal(els.get('pt-pm-enable-row').hidden, false);
  assert.equal(els.get('pt-pm-id').disabled, false);
  assert.equal(els.get('pt-pm-scope').disabled, false);
  els.get('pt-pm-id').value = 'my-rule';
  els.get('pt-pm-content').value = 'a'.repeat(32 * 1024 + 10);
  sb.syncPromptMountModalMetrics();
  assert.equal(els.get('pt-pm-size-warn').hidden, false);
  assert.equal(sb.readAndValidatePromptMountModalDraft().ok, false);

  // Switch to file mode with invalid extension -> rejected; valid .md -> accepted
  sb.activeModalCtx.sourceType = 'file';
  sb.syncPromptMountModalSourceUi('file');
  assert.equal(els.get('pt-pm-file-wrap').hidden, false);
  assert.equal(els.get('pt-pm-content-wrap').hidden, true);
  els.get('pt-pm-file-path').value = 'docs/rules.pdf';
  assert.equal(sb.readAndValidatePromptMountModalDraft().ok, false);
  els.get('pt-pm-file-path').value = 'docs/rules.md';
  els.get('pt-pm-tags').value = 'style, security';
  const okDraft = sb.readAndValidatePromptMountModalDraft();
  assert.equal(okDraft.ok, true);
  assert.equal(okDraft.payload.sourceType, 'file');
  assert.deepEqual([...okDraft.payload.tags], ['style', 'security']);
  assert.equal(okDraft.payload.enabled, true);

  // Edit mode for project prompt locks id/scope and omits enabled; locale sync updates labels when not busy
  sb.openPromptMountEditModal({
    prompt: { id: 'p-rule', scope: 'project', sourceType: 'inline', title: 'Old', content: 'hi', defaultTargets: ['review'] },
  });
  assert.equal(els.get('pt-pm-id').disabled, true);
  assert.equal(els.get('pt-pm-scope').disabled, true);
  assert.equal(els.get('pt-pm-enable-row').hidden, true);
  const editDraft = sb.readAndValidatePromptMountModalDraft();
  assert.equal(editDraft.ok, true);
  assert.equal('enabled' in editDraft.payload, false);
  assert.deepEqual([...editDraft.payload.defaultTargets], ['review']);

  // R1 P2-3: Edit mode for global prompt exposes global default mount toggle bound to prompt.globalEnabled
  sb.openPromptMountEditModal({
    prompt: {
      id: 'g-rule',
      scope: 'global',
      sourceType: 'inline',
      title: 'Global Rule',
      content: 'hi',
      globalEnabled: false,
      defaultTargets: ['review'],
    },
  });
  assert.equal(els.get('pt-pm-id').disabled, true);
  assert.equal(els.get('pt-pm-scope').disabled, true);
  assert.equal(els.get('pt-pm-enable-row').hidden, false);
  assert.equal(els.get('pt-pm-enable-now').checked, false);
  assert.equal(els.get('lbl-pt-pm-enable-now').textContent, sb.L().pmFieldEnableGlobalDefault);
  els.get('pt-pm-enable-now').checked = true;
  const globalEditDraft = sb.readAndValidatePromptMountModalDraft();
  assert.equal(globalEditDraft.ok, true);
  assert.equal(globalEditDraft.payload.enabled, true);

  sb.curLocale = 'en';
  sb.syncPromptMountModalLocale();
  assert.equal(els.get('pt-modal-title').textContent, 'Edit Prompt Mount');
  assert.equal(els.get('pt-modal-confirm').textContent, 'Save Changes');
  assert.equal(els.get('lbl-pt-pm-enable-now').textContent, sb.I18N.en.pmFieldEnableGlobalDefault);
});

test('R1 P1-2 / P2-1 / P2-3: SSH preview invalidation, conversation reset, draft guard, and per-mode fallback summary', () => {
  const appSrc = readLf(APP_JS_PATH);

  // P1-2: runDispatchClaudeSshPreview passes threadType, createWorktree, and optional promptIds
  const runPreviewFn = extractBalancedFn(appSrc, 'runDispatchClaudeSshPreview');
  assert.match(runPreviewFn, /threadType/);
  assert.match(runPreviewFn, /createWorktree/);
  assert.match(runPreviewFn, /promptOverrideInfo\.hasOverride \? \{ promptIds: promptOverrideInfo\.promptIds \} : \{\}/);

  // P1-2: applyPromptMountsResponse and resetDispatchPromptOverrides invalidate SSH preview
  const applyFn = extractBalancedFn(appSrc, 'applyPromptMountsResponse');
  assert.match(applyFn, /invalidateDispatchClaudeSshPreview/);
  const resetOvFn = extractBalancedFn(appSrc, 'resetDispatchPromptOverrides');
  assert.match(resetOvFn, /invalidateDispatchClaudeSshPreview/);

  // P2-1: resetScopeOnConversationChange calls resetPromptMountsState({ closeModal: true })
  const convResetFn = extractBalancedFn(appSrc, 'resetScopeOnConversationChange');
  assert.match(convResetFn, /resetPromptMountsState\(\{ closeModal: true \}\)/);

  // P2-1: hasUnsavedPanelDrafts protects dirty prompt_mount_edit modal and ignores clean open modal
  const draftSb = { activeModalCtx: { mode: 'prompt_mount_edit', dirty: false } };
  vm.runInNewContext(extractBalancedFn(appSrc, 'hasUnsavedPanelDrafts'), draftSb);
  assert.equal(draftSb.hasUnsavedPanelDrafts(), false);
  draftSb.activeModalCtx.dirty = true;
  assert.equal(draftSb.hasUnsavedPanelDrafts(), true);

  // P2-3: dispatch drawer uses per-mode workerCounts/workerTokens before /api/prompts finishes loading
  const { sandbox, els } = createPromptUiSandbox(appSrc);
  sandbox.promptMountsLoaded = false;
  sandbox.dispatchThreadMode = 'review';
  sandbox.lastSnap.promptMountsSummary = {
    totalCount: 4,
    enabledCount: 3,
    coordinatorCount: 2,
    coordinatorTokens: 800,
    workerCounts: { worktree: 1, readonly: 0, review: 2 },
    workerTokens: { worktree: 120, readonly: 0, review: 450 },
    maxWorkerTokens: 450,
  };
  sandbox.syncDispatchPromptsUi({ loadIfNeeded: false });
  assert.equal(
    els.get('lbl-dispatch-prompts-summary').textContent,
    sandbox.L().pmDispatchBarLabel(2, 450),
  );
  sandbox.dispatchThreadMode = 'readonly';
  sandbox.syncDispatchPromptsUi({ loadIfNeeded: false });
  assert.equal(
    els.get('lbl-dispatch-prompts-summary').textContent,
    sandbox.L().pmDispatchBarLabel(0, 0),
  );
});

test('tsk-101 UI: model-filter I18N parity, card badges, inline editor, modal defaultModels validation, and theme.css invariants', () => {
  const appSrc = readLf(APP_JS_PATH);
  const cssSrc = readLf(CSS_PATH);
  const i18n = extractI18nObject(appSrc);

  // Trilingual parity for all new pm*Models* keys
  for (const key of [
    'pmFieldModels',
    'pmFieldModelsPh',
    'pmFieldModelsHint',
    'pmModelsBadge',
    'pmModelsAllOverrideBadge',
    'pmEditModelsBtn',
    'pmSaveModelsBtn',
    'pmCancelModelsBtn',
    'pmResetModelsBtn',
    'pmModelsUpdatedToast',
    'pmModelsResetToast',
    'pmErrModelsTooMany',
    'pmErrModelsTooLong',
    'pmErrModelsControl',
  ]) {
    assert.ok(key in i18n.en, `Missing en.${key}`);
    assert.ok(key in i18n['zh-CN'], `Missing zh-CN.${key}`);
    assert.ok(key in i18n['zh-TW'], `Missing zh-TW.${key}`);
  }

  // Zero U+00B7, zero transition: all, exact 19 infinite animation declarations
  assert.equal(appSrc.includes(MIDDLE_DOT), false, 'app.js must contain zero U+00B7');
  assert.equal(cssSrc.includes(MIDDLE_DOT), false, 'theme.css must contain zero U+00B7');
  assert.equal(/transition\s*:\s*all\b/i.test(cssSrc), false, 'theme.css must forbid transition: all');
  const infiniteDecls = cssSrc.match(/animation\s*:[^;]*\binfinite\b/gi) || [];
  assert.equal(infiniteDecls.length, 19, `Expected exact 19 infinite animations, got ${infiniteDecls.length}`);

  // Card rendering: constrained badge, project override [] all-models badge, and inline editor toggle
  const { sandbox } = createPromptUiSandbox(appSrc);
  const constrainedCard = sandbox.renderPromptMountCardHtml(
    {
      id: 'neon-doc',
      scope: 'global',
      title: 'Neon Guide',
      enabled: true,
      fileStatus: 'ok',
      tokens: 150,
      targets: ['coordinator'],
      models: ['gemini*neon*', 'gemini-4-neon*'],
      defaultModels: ['gemini*neon*'],
      globalModels: ['gemini*neon*'],
      projectOverrideEnabled: null,
      projectOverrideTargets: null,
      projectOverrideModels: null,
    },
    sandbox.L(),
  );
  assert.match(constrainedCard, /pt-pm-models-pill/);
  assert.match(constrainedCard, /gemini\*neon\*/);
  assert.match(constrainedCard, /data-pm-action="edit-models"/);

  const overrideAllCard = sandbox.renderPromptMountCardHtml(
    {
      id: 'neon-doc',
      scope: 'global',
      title: 'Neon Guide',
      enabled: true,
      fileStatus: 'ok',
      tokens: 150,
      targets: ['coordinator'],
      models: [],
      defaultModels: ['gemini*neon*'],
      globalModels: ['gemini*neon*'],
      projectOverrideEnabled: null,
      projectOverrideTargets: null,
      projectOverrideModels: [],
    },
    sandbox.L(),
  );
  assert.match(overrideAllCard, /模型: 全部（覆写）/);
  assert.match(overrideAllCard, /data-pm-action="reset-inherit"/);

  // parsePromptModelsInput validation & dedup
  const sb2 = {
    L: () => i18n.en,
  };
  vm.runInNewContext(
    `const PROMPT_MOUNT_MAX_MODELS = 32;
     const PROMPT_MOUNT_MAX_MODEL_LEN = 120;
     const PROMPT_MOUNT_CTRL_RE = /[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]/;
     ${extractBalancedFn(appSrc, 'parsePromptModelsInput')}
     ${extractBalancedFn(appSrc, 'formatPromptModelsInput')}`,
    sb2,
  );
  const parsed = sb2.parsePromptModelsInput('gemini*neon*,\nGEMINI*NEON*; claude-opus-4-6， gpt-5*');
  assert.equal(parsed.ok, true);
  assert.deepEqual([...parsed.models], ['gemini*neon*', 'claude-opus-4-6', 'gpt-5*']);
  assert.equal(sb2.parsePromptModelsInput('a'.repeat(121)).ok, false);
  assert.equal(sb2.parsePromptModelsInput('bad\x00pat').ok, false);
  assert.equal(
    sb2.parsePromptModelsInput(Array.from({ length: 33 }, (_, i) => `m-${i}`).join(',')).ok,
    false,
  );
});

test('thr-1254 effective single-turn peak estimation, alert gating, split UI display, and dispatch drawer behavior', () => {
  const appSrc = readLf(APP_JS_PATH);
  const { sandbox, els } = createPromptUiSandbox(appSrc);

  // 1) Unconstrained prompts summing > 4000 tok -> triggers alert, peak chip stays hidden
  sandbox.curLocale = 'zh-CN';
  sandbox.promptMountsLoaded = true;
  sandbox.promptMountsScopeKey = 'scope-a';
  sandbox.selectableModels = [];
  sandbox.promptMountsList = [
    { id: 'base-1', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 2500, targets: ['coordinator'], models: [] },
    { id: 'base-2', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 2500, targets: ['coordinator'], models: [] },
  ];
  sandbox.renderPromptMountsPane({ force: true });
  assert.equal(els.get('pm-budget-peak').hidden, true);
  assert.equal(els.get('pm-budget-warn').hidden, false);
  assert.equal(els.get('pm-budget-warn').textContent, sandbox.L().pmBudgetWarn(4000));
  assert.equal(els.get('pm-budget-coord').classList.contains('is-warn'), true);
  assert.equal(els.get('pm-budget-progress-fill').classList.contains('is-warn'), true);
  assert.equal(els.get('pm-budget-progress-fill').style.width, '100%');

  // 2) 7 mutually exclusive model rules (each 3000 tok = 21000 raw sum) -> peak 3000, NO alert!
  const sevenExclusive = [
    { id: 'm-neon', scope: 'project', title: 'Neon', enabled: true, fileStatus: 'ok', tokens: 3000, targets: ['coordinator', 'worktree'], models: ['*neon*'] },
    { id: 'm-carbon', scope: 'project', title: 'Carbon', enabled: true, fileStatus: 'ok', tokens: 3000, targets: ['coordinator', 'worktree'], models: ['*carbon*'] },
    { id: 'm-argon', scope: 'project', title: 'Argon', enabled: true, fileStatus: 'ok', tokens: 3000, targets: ['coordinator', 'worktree'], models: ['*argon*'] },
    { id: 'm-hydrogen', scope: 'project', title: 'Hydrogen', enabled: true, fileStatus: 'ok', tokens: 3000, targets: ['coordinator', 'worktree'], models: ['*hydrogen*'] },
    { id: 'm-gemma4', scope: 'project', title: 'Gemma 4', enabled: true, fileStatus: 'ok', tokens: 3000, targets: ['coordinator', 'worktree'], models: ['*gemma*4*'] },
    { id: 'm-gem31', scope: 'project', title: 'Gemini 3.1 Pro', enabled: true, fileStatus: 'ok', tokens: 3000, targets: ['coordinator', 'worktree'], models: ['*gemini*3.1*pro*'] },
    { id: 'm-gemchat', scope: 'project', title: 'Gemini Chat', enabled: true, fileStatus: 'ok', tokens: 3000, targets: ['coordinator', 'worktree'], models: ['*gemini*chat*'] },
  ];
  const realisticCatalog = [
    { id: 'gemini-4-neon-high', modelEnum: 'MODEL_PLACEHOLDER_M12', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
    { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
    { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
    { id: 'gemma-4', label: 'Gemma 4' },
    { id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro' },
    { id: 'gemini-chat', label: 'Gemini Chat' },
  ];

  // Without catalog (probes only)
  const probeOnlySum = sandbox.computePromptMountsSummaryClient(sevenExclusive, []);
  assert.equal(probeOnlySum.enabledCount, 7);
  assert.equal(probeOnlySum.totalEnabledTokens, 21000);
  assert.equal(probeOnlySum.coordinatorTokens, 3000);
  assert.equal(probeOnlySum.coordinatorTotalTokens, 21000);
  assert.equal(probeOnlySum.workerTokens.worktree, 3000);
  assert.equal(probeOnlySum.workerTotalTokens.worktree, 21000);
  assert.equal(probeOnlySum.maxWorkerTokens, 3000);
  assert.equal(probeOnlySum.effectivePeakTokens, 3000);
  assert.equal(probeOnlySum.hasModelSplit, true);
  assert.equal(probeOnlySum.hasRoleSplit, false);
  assert.equal(probeOnlySum.hasEffectiveSplit, true);

  // With realistic catalog -> still 3000 tok peak, NO alert!
  sandbox.selectableModels = realisticCatalog;
  sandbox.promptMountsList = sevenExclusive;
  sandbox.renderPromptMountsPane({ force: true });
  sandbox.syncLibraryPromptsTabBadge(sandbox.lastSnap);
  assert.equal(els.get('pm-budget-warn').hidden, true);
  assert.equal(els.get('pm-budget-coord').classList.contains('is-warn'), false);
  assert.equal(els.get('pm-budget-worker').classList.contains('is-warn'), false);
  assert.equal(els.get('pm-budget-peak').hidden, false);
  assert.equal(els.get('pm-budget-peak').textContent, '单次峰值 ~3000 tok');
  assert.equal(els.get('pm-budget-peak').classList.contains('is-warn'), false);
  assert.match(els.get('pm-budget-peak').title, /共启用 7 条.*合计 ~21000 tok/);
  assert.match(els.get('badge-prompts').title, /单次峰值 ~3000 tok.*全部合计 ~21000 tok/);
  assert.equal(els.get('pm-budget-progress-fill').style.width, '75%');
  assert.equal(els.get('pm-budget-progressbar').getAttribute('aria-valuenow'), '3000');

  // Switch locale to en -> Peak ~3000 tok
  sandbox.curLocale = 'en';
  sandbox.renderPromptMountsPane({ force: true });
  assert.equal(els.get('pm-budget-peak').textContent, 'Peak ~3000 tok');
  assert.match(els.get('pm-budget-peak').title, /7 enabled.*~21000 tok raw sum/);
  sandbox.curLocale = 'zh-CN';

  // Dispatch drawer: inherited mode shows single-turn peak; explicit override shows raw sum
  sandbox.dispatchThreadMode = 'worktree';
  sandbox.dispatchPromptOverrides = null;
  sandbox.syncDispatchPromptsUi({ loadIfNeeded: false });
  assert.equal(els.get('lbl-dispatch-prompts-summary').textContent, '挂载提示词 (已选 7 | 单次峰值 ~3000 tok)');
  assert.match(els.get('lbl-dispatch-prompts-summary').title, /合计 ~21000 tok/);
  // Explicit override sends promptIds (bypasses model filter on backend) -> show raw sum of selected
  sandbox.dispatchPromptOverrides = new Map([['m-neon', true], ['m-carbon', false]]);
  sandbox.syncDispatchPromptsUi({ loadIfNeeded: false });
  assert.equal(els.get('lbl-dispatch-prompts-summary').textContent, '挂载提示词 (已选 6 | ~18000 tok)');
  sandbox.dispatchPromptOverrides = null;

  // Fallback summary before /api/prompts loads also displays peak when workerTotalTokens > workerTokens
  sandbox.promptMountsLoaded = false;
  sandbox.lastSnap.promptMountsSummary = {
    totalCount: 7,
    enabledCount: 7,
    coordinatorCount: 7,
    coordinatorTokens: 3000,
    coordinatorTotalTokens: 21000,
    workerCounts: { worktree: 7, readonly: 0, review: 0 },
    workerTokens: { worktree: 3000, readonly: 0, review: 0 },
    workerTotalTokens: { worktree: 21000, readonly: 0, review: 0 },
    maxWorkerTokens: 3000,
    effectivePeakTokens: 3000,
    totalEnabledTokens: 21000,
  };
  sandbox.syncDispatchPromptsUi({ loadIfNeeded: false });
  assert.equal(els.get('lbl-dispatch-prompts-summary').textContent, '挂载提示词 (已选 7 | 单次峰值 ~3000 tok)');
  sandbox.promptMountsLoaded = true;

  // 3) Overlapping model rules:
  // 3a) *gemini* (2500) + *neon* (2500) with realistic catalog -> 5000 on Gemini 4 Neon (High), triggers alert!
  sandbox.promptMountsList = [
    { id: 'ov-gem', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 2500, targets: ['coordinator'], models: ['*gemini*'] },
    { id: 'ov-neon', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 2500, targets: ['coordinator'], models: ['*neon*'] },
  ];
  sandbox.renderPromptMountsPane({ force: true });
  const ovSum = sandbox.computePromptMountsSummaryClient(sandbox.promptMountsList, realisticCatalog);
  assert.equal(ovSum.coordinatorTokens, 5000);
  assert.equal(ovSum.effectivePeakTokens, 5000);
  assert.equal(ovSum.peakModel, 'Gemini 4 Neon (High)');
  assert.equal(ovSum.hasEffectiveSplit, false);
  assert.equal(els.get('pm-budget-warn').hidden, false);
  assert.equal(els.get('pm-budget-peak').hidden, true);
  assert.equal(els.get('pm-budget-coord').classList.contains('is-warn'), true);

  // 3b) *gemini* (2500) + *gemini*neon* (2500) with EMPTY catalog -> probe gemini-neon hits 5000!
  const probeOvSum = sandbox.computePromptMountsSummaryClient(
    [
      { id: 'ov-a', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 2500, targets: ['coordinator'], models: ['*gemini*'] },
      { id: 'ov-b', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 2500, targets: ['coordinator'], models: ['*gemini*neon*'] },
    ],
    [],
  );
  assert.equal(probeOvSum.coordinatorTokens, 5000);
  assert.equal(probeOvSum.effectivePeakTokens, 5000);
  assert.equal(probeOvSum.peakModel, 'gemini-neon');

  // 3c) Baseline (2000) + exclusive *neon* (2500) / *carbon* (1000) -> 4500 peak, triggers alert & shows peak chip
  const basePlusModel = sandbox.computePromptMountsSummaryClient(
    [
      { id: 'b', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 2000, targets: ['coordinator'], models: [] },
      { id: 'n', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 2500, targets: ['coordinator'], models: ['*neon*'] },
      { id: 'c', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 1000, targets: ['coordinator'], models: ['*carbon*'] },
    ],
    realisticCatalog,
  );
  assert.equal(basePlusModel.totalEnabledTokens, 5500);
  assert.equal(basePlusModel.effectivePeakTokens, 4500);
  assert.equal(basePlusModel.hasModelSplit, true);
  assert.equal(basePlusModel.hasEffectiveSplit, true);

  // 3d) Same model identity alias overlap (modelEnum + *neon*) -> 5000!
  const aliasOv = sandbox.computePromptMountsSummaryClient(
    [
      { id: 'enum-rule', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 2500, targets: ['coordinator'], models: ['MODEL_PLACEHOLDER_M12'] },
      { id: 'name-rule', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 2500, targets: ['coordinator'], models: ['*neon*'] },
    ],
    realisticCatalog,
  );
  assert.equal(aliasOv.effectivePeakTokens, 5000);
  assert.equal(aliasOv.peakModel, 'Gemini 4 Neon (High)');

  // 4) Mutually exclusive roles (coordinator 3000 + review 3000) -> peak 3000, NO alert, shows peak chip!
  sandbox.promptMountsList = [
    { id: 'r-coord', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 3000, targets: ['coordinator'], models: [] },
    { id: 'r-review', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 3000, targets: ['review'], models: [] },
  ];
  sandbox.renderPromptMountsPane({ force: true });
  const roleSplitSum = sandbox.computePromptMountsSummaryClient(sandbox.promptMountsList, []);
  assert.equal(roleSplitSum.coordinatorTokens, 3000);
  assert.equal(roleSplitSum.workerTokens.review, 3000);
  assert.equal(roleSplitSum.maxWorkerTokens, 3000);
  assert.equal(roleSplitSum.effectivePeakTokens, 3000);
  assert.equal(roleSplitSum.totalEnabledTokens, 6000);
  assert.equal(roleSplitSum.hasModelSplit, false);
  assert.equal(roleSplitSum.hasRoleSplit, true);
  assert.equal(roleSplitSum.hasEffectiveSplit, true);
  assert.equal(els.get('pm-budget-warn').hidden, true);
  assert.equal(els.get('pm-budget-peak').hidden, false);
  assert.equal(els.get('pm-budget-peak').textContent, '单次峰值 ~3000 tok');

  // 5) Shared prompt across two roles is NOT double-counted in totalEnabledTokens
  const sharedSum = sandbox.computePromptMountsSummaryClient(
    [{ id: 'shared', scope: 'project', enabled: true, fileStatus: 'ok', tokens: 3000, targets: ['coordinator', 'worktree'], models: [] }],
    [],
  );
  assert.equal(sharedSum.totalEnabledTokens, 3000);
  assert.equal(sharedSum.effectivePeakTokens, 3000);
  assert.equal(sharedSum.hasEffectiveSplit, false);
});

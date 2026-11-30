import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { resetCodexProbeCache } from '../lib/engines/codex-client.mjs';
import { loadRegistry, normalizeKey, saveRegistry } from '../lib/store.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(REPO_ROOT, 'sidecars/threads/app.js');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars/threads/main.mjs');
const VERSION_DRIFT_PATH = join(REPO_ROOT, 'lib/version-drift.mjs');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars/threads/index.html');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars/threads/theme.css');

function createTempEnv(t, prefix = 'pt-codex-ui-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const homeDir = join(tempRoot, 'home');
  const codexHome = join(homeDir, '.codex');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'CODEX_HOME',
    'HOME',
    'USERPROFILE',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.CODEX_HOME = codexHome;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;

  resetCodexProbeCache();

  t.after(() => {
    resetCodexProbeCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      // Ignore transient Windows directory lock after child exit
    }
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, homeDir, codexHome };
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

function makeFakeElement(id = '') {
  const classes = new Set();
  const listeners = new Map();
  const children = [];
  const dataset = {};
  let _innerHTML = '';
  let _textContent = '';
  let _value = '';
  const el = {
    id,
    hidden: false,
    disabled: false,
    checked: false,
    selectedIndex: 0,
    title: '',
    style: {},
    dataset,
    options: [],
    children,
    scrollTop: 0,
    scrollHeight: 100,
    attributes: new Map(),
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, force) => {
        if (force === true) classes.add(name);
        else if (force === false) classes.delete(name);
        else if (classes.has(name)) classes.delete(name);
        else classes.add(name);
      },
      contains: (name) => classes.has(name),
    },
    get className() {
      return [...classes].join(' ');
    },
    set className(val) {
      classes.clear();
      String(val || '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach((c) => classes.add(c));
    },
    get value() {
      return _value;
    },
    set value(v) {
      _value = String(v ?? '');
    },
    get textContent() {
      return _textContent;
    },
    set textContent(v) {
      _textContent = String(v ?? '');
    },
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(html) {
      _innerHTML = String(html ?? '');
      // Parse <option value="...">label</option> entries cleanly for VM select assertions
      const parsedOptions = [];
      const optRe = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
      let m;
      while ((m = optRe.exec(_innerHTML))) {
        const valMatch = m[1].match(/\bvalue=["']([^"']*)["']/i);
        parsedOptions.push({
          value: valMatch ? valMatch[1] : '',
          textContent: m[2].replace(/<[^>]+>/g, ''),
        });
      }
      if (parsedOptions.length > 0 || /<select|^$/i.test(_innerHTML)) {
        el.options = parsedOptions;
        if (parsedOptions.length > 0 && !parsedOptions.some((o) => o.value === _value)) {
          _value = parsedOptions[0].value;
          el.selectedIndex = 0;
        }
      }
    },
    setAttribute: (k, v) => el.attributes.set(k, String(v)),
    getAttribute: (k) => el.attributes.get(k) ?? null,
    appendChild: (child) => {
      children.push(child);
      return child;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    async dispatchEvent(evName, evObj = {}) {
      const fns = listeners.get(evName) || [];
      for (const fn of fns) await fn({ target: el, preventDefault() {}, ...evObj });
    },
    focus: () => {},
  };
  return el;
}

test('Issue #27: Sidecar static contracts, rev 15 codex_engine capability, HTML/CSS coverage, 3-locale I18N, zero middle dots, and strict LF', () => {
  const mainJs = readFileSync(MAIN_MJS_PATH, 'utf8');
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const versionDriftJs = readFileSync(VERSION_DRIFT_PATH, 'utf8');
  const indexHtml = readFileSync(INDEX_HTML_PATH, 'utf8');
  const themeCss = readFileSync(THEME_CSS_PATH, 'utf8');

  // 1. Backend & Frontend API revision + capability alignment
  assert.match(mainJs, /SERVER_API_REVISION\s*=\s*18\b/);
  assert.match(mainJs, /['"]codex_engine['"]/);
  assert.match(
    versionDriftJs,
    /DEFAULT_DRIFT_WATCH_FILES[\s\S]*lib\/engines\/index\.mjs[\s\S]*lib\/engines\/antigravity-engine\.mjs[\s\S]*lib\/engines\/codex-engine\.mjs[\s\S]*lib\/engines\/codex-client\.mjs[\s\S]*lib\/engines\/codex-events\.mjs/,
  );
  assert.match(mainJs, /registerDualApi\(\s*['"]\/api\/codex_probe['"]/);
  assert.match(mainJs, /app\.api\(\s*['"]\/api\/codex_install['"]\s*,\s*handleCodexInstall\s*,\s*['"]POST['"]\s*\)/);
  assert.doesNotMatch(mainJs, /\/api\/codex_install_get/);
  assert.doesNotMatch(
    mainJs,
    /async function handleCodexProbe[\s\S]*?data\.configuredPath/,
    'handleCodexProbe must strictly ignore unpersisted configuredPath query/body parameter',
  );

  assert.match(appJs, /EXPECTED_SERVER_API_REVISION\s*=\s*18\b/);
  assert.match(appJs, /supportsCodexEngine\(\)/);
  assert.match(
    appJs,
    /postApi\(\s*['"]\/api\/codex_install['"]\s*,\s*['"]['"]\s*,\s*buildScopePayload\(\{\}(?:,\s*\{\s*stripUnmatchedHostConv:\s*true\s*\})?\)/,
    'codex_install modal must not send unpersisted configuredPath draft',
  );
  assert.match(
    appJs,
    /postApi\(\s*['"]\/api\/codex_install['"][\s\S]*allowGetFallback:\s*false[\s\S]*expectServerInfo:\s*true/,
  );
  assert.match(appJs, /res\.action\s*!==\s*['"]codex_install['"]/);
  assert.doesNotMatch(appJs, /desc-set-codex-sandbox/, 'Stale DOM ID desc-set-codex-sandbox must not exist');
  assert.ok(appJs.includes("document.getElementById('desc-codex-sandbox')"));
  const rebindBlockStart = appJs.indexOf("if (ctx.mode === 'rebind_coordinator')");
  const pluginBlockStart = appJs.indexOf("if (ctx.mode === 'plugin_update')", rebindBlockStart);
  const dangerBlockStart = appJs.indexOf("if (ctx.mode === 'codex_danger_sandbox')", pluginBlockStart);
  assert.ok(rebindBlockStart !== -1 && pluginBlockStart !== -1 && dangerBlockStart !== -1);
  assert.equal(
    appJs.slice(rebindBlockStart, pluginBlockStart).includes("ctx.mode === 'codex_install'"),
    false,
    'Dead codex_install guard must be removed from rebind_coordinator error branch',
  );
  assert.equal(
    appJs.slice(pluginBlockStart, dangerBlockStart).includes("ctx.mode === 'codex_install'"),
    false,
    'Dead codex_install guard must be removed from plugin_update error branch',
  );
  assert.match(
    appJs,
    /postApi\(\s*['"]\/api\/settings_save['"]\s*,\s*['"]\/api\/settings_save_get['"]\s*,\s*payload\s*,\s*\{\s*timeoutMs:\s*0\s*,\s*allowGetFallback:\s*false\s*,\s*expectServerInfo:\s*true\s*\}/,
  );

  // 2. HTML DOM & responsive Theme CSS hooks (including Issue #30 unified top card deduplication)
  for (const id of [
    'f-engine-field',
    'f-engine-seg',
    'btn-engine-codex',
    'f-codex-banner',
    'btn-f-codex-install',
    'btn-f-codex-copy-login',
    'chat-engine-badge',
    'set-worktree-engine',
    'set-readonly-engine',
    'set-review-engine',
    'settings-codex-card',
    'set-codex-binary',
    'btn-codex-sb-workspace',
    'btn-codex-sb-danger',
    'btn-codex-save',
    'btn-codex-reset',
    'btn-codex-install',
    'pt-modal-codex-copy-row',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Missing DOM element #${id} in index.html`);
  }
  for (const deadId of [
    'set-codex-eng-worktree',
    'set-codex-eng-readonly',
    'set-codex-eng-review',
    'set-codex-model',
    'set-codex-effort',
  ]) {
    assert.equal(indexHtml.includes(deadId), false, `Deduplicated ID #${deadId} must be removed from index.html`);
    assert.equal(appJs.includes(deadId), false, `Deduplicated ID #${deadId} must be removed from app.js`);
  }
  assert.equal(themeCss.includes('.codex-engines-grid'), false, 'Dead .codex-engines-grid must be removed from theme.css');

  for (const cls of [
    '.o2-engine-badge',
    ':root[data-theme="light"] .o2-engine-badge',
    '.codex-inline-banner',
    '.codex-card',
    '.settings-model-row.has-engine',
    '.settings-col-engine',
    '.codex-sandbox-seg',
    '.codex-login-hint-row',
  ]) {
    assert.ok(themeCss.includes(cls), `Missing CSS selector ${cls} in theme.css`);
  }
  assert.match(
    themeCss,
    /@media\s*\(max-width:\s*360px\)\s*\{[\s\S]*?\.codex-sandbox-seg\s*\{[\s\S]*?flex-direction:\s*column/,
    'Narrow responsive media query must stack .codex-sandbox-seg vertically',
  );
  assert.match(
    themeCss,
    /@media\s*\(max-width:\s*320px\)\s*\{[\s\S]*?\.settings-model-row\.has-engine\s*\{[\s\S]*?grid-template-columns:\s*1fr/,
    'Extra-narrow media query must stack .settings-model-row.has-engine cleanly',
  );

  // 3. Zero native alert/confirm/prompt dialogs
  const appLines = appJs.split(/\r?\n/);
  for (let i = 0; i < appLines.length; i++) {
    const line = appLines[i];
    if (/^\s*\/\//.test(line)) continue;
    assert.doesNotMatch(
      line,
      /\b(?:window\.)?(alert|confirm|prompt)\s*\(/,
      `Forbidden native dialog on app.js:${i + 1}: ${line.trim()}`,
    );
  }

  // 4. Trilingual I18N keys for Codex UI & zero U+00B7 middle dots across runtime & new test files
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const i18nCtx = {};
  vm.runInNewContext(`${appJs.slice(i18nStart, i18nEnd)}\nthis.I18N = I18N;`, i18nCtx);
  const locales = ['en', 'zh-CN', 'zh-TW'];
  const requiredCodexKeys = [
    'fEngineLabel',
    'fEngineAgy',
    'fEngineCodex',
    'codexBadgeLabel',
    'codexHdr',
    'codexBadgeReady',
    'codexBadgeUnauth',
    'codexBadgeMissing',
    'codexBinMissing',
    'codexAuthOk',
    'codexAuthMissing',
    'codexEngFollowGlobal',
    'codexConfigTomlLabel',
    'codexCatalogSrcCache',
    'codexCatalogSrcBundled',
    'codexCatalogSrcConfig',
    'codexModeRowDesc',
    'settingsEngineColLabel',
    'codexSandboxWorkspace',
    'codexSandboxDanger',
    'codexDangerModalTitle',
    'codexDangerModalWarn',
    'codexInstallModalTitle',
    'codexInstallNoNpmErr',
    'codexInstallNeedsLoginToast',
    'codexInstallStalePathWarn',
    'codexInstallSuccessToast',
    'codexInstallInvalidActionErr',
    'codexDrawerMissingWarn',
    'codexDrawerUnauthWarn',
    'codexUnsupportedHint',
    'codexSavedToast',
    'codexResetToast',
    'codexClearedProjToast',
    'codexRunningPlaceholder',
    'codexRunningFollowUpWarn',
    'codexSendWorktreeRemovedErr',
    'stError',
    'errBadgeLabel',
    'subErrorDefault',
    'traceExitCode',
    'traceMoreFiles',
    'traceDiffLabel',
    'codexResumeBtn',
    'codexResumeBtnTip',
    'codexResumeCopiedToast',
    'codexResumeMissingToast',
    'codexSandboxTitle',
    'slashCodexEmptyHint',
  ];
  for (const loc of locales) {
    assert.ok(i18nCtx.I18N[loc], `Missing locale ${loc}`);
    for (const k of requiredCodexKeys) {
      const val = i18nCtx.I18N[loc][k];
      assert.ok(val, `Missing I18N.${loc}.${k}`);
      if (typeof val === 'string') {
        assert.equal(val.includes('\u00b7'), false, `Middle dot U+00B7 found in I18N.${loc}.${k}`);
      }
    }
  }

  const mjsTargets = [
    ...readdirSync(join(REPO_ROOT, 'lib/engines')).map((f) => join(REPO_ROOT, 'lib/engines', f)),
    MAIN_MJS_PATH,
    join(REPO_ROOT, 'lib/store.mjs'),
    join(REPO_ROOT, 'lib/watchdog.mjs'),
    join(REPO_ROOT, 'tests/codex-install-flow.test.mjs'),
    join(REPO_ROOT, 'tests/codex-sidecar-ui.test.mjs'),
  ];
  for (const filePath of mjsTargets) {
    const raw = readFileSync(filePath, 'utf8');
    assert.equal(raw.includes('\r'), false, `Strict LF violation (CR found) in ${filePath}`);
    assert.equal(raw.includes('\u00b7'), false, `Middle dot U+00B7 forbidden in ${filePath}`);
  }
  assert.equal(indexHtml.includes('\u00b7'), false, 'Middle dot U+00B7 forbidden in index.html');
  assert.equal(themeCss.includes('\u00b7'), false, 'Middle dot U+00B7 forbidden in theme.css');
  assert.equal(appJs.includes('\u00b7'), false, 'Middle dot U+00B7 forbidden in app.js');
});

test('Issue #27: Sidecar /api/settings_save section="codex" merges global/project cleanly & /api/dispatch launches Codex readonly thread', async (t) => {
  const { tempRoot, homeDir, codexHome, stateDir } = createTempEnv(t, 'pt-codex-sc-routes-');
  const repoDir = join(tempRoot, 'repo-sc');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'coord-sc-ui',
    retiredCoordinatorIds: [],
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] SC UI',
  };
  saveRegistry(reg);

  writeFileSync(
    join(codexHome, 'models_cache.json'),
    JSON.stringify({
      client_version: '0.99.0',
      fetched_at: '2026-11-29T00:00:00Z',
      models: [
        {
          slug: 'gpt-5.3-codex',
          display_name: 'GPT-5.3 Codex',
          default_reasoning_level: 'medium',
          supported_reasoning_levels: [
            { effort: 'low', description: 'Low' },
            { effort: 'medium', description: 'Medium' },
            { effort: 'high', description: 'High' },
            { effort: 'xhigh', description: 'XHigh' },
          ],
          visibility: 'list',
          supported_in_api: true,
        },
      ],
    }),
    'utf8',
  );

  const binDir = join(tempRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
  const codexCaptureFile = join(tempRoot, 'codex-dispatch-capture.json');
  const codexScript = join(binDir, 'codex-cli.mjs');
  writeFileSync(
    codexScript,
    `
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('codex-cli 0.99.0\\n');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  process.stderr.write('Logged in using ChatGPT\\n');
  process.exit(0);
}
const promptStdin = readFileSync(0, 'utf8');
writeFileSync(${JSON.stringify(codexCaptureFile)}, JSON.stringify({ args, promptStdin }), 'utf8');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'cdx-sess-sidecar-1' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
process.stdout.write(JSON.stringify({
  type: 'item.completed',
  item: { id: 'msg-1', type: 'agent_message', text: 'Readonly analysis finished cleanly.' }
}) + '\\n');
process.stdout.write(JSON.stringify({
  type: 'turn.completed',
  usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 45 }
}) + '\\n');
process.exit(0);
`,
    'utf8',
  );
  let codexBinPath;
  if (process.platform === 'win32') {
    codexBinPath = join(binDir, 'codex.cmd');
    writeFileSync(
      codexBinPath,
      `@echo off\r\n"${process.execPath}" "${codexScript}" %*\r\n`,
      'utf8',
    );
  } else {
    codexBinPath = join(binDir, 'codex');
    writeFileSync(
      codexBinPath,
      `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(codexScript).href)};\n`,
      'utf8',
    );
    chmodSync(codexBinPath, 0o755);
  }

  const sdkShimPath = join(tempRoot, 'sidecar-sdk-stub.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response { constructor(body, init) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { this.routes = []; }
  page() {}
  api(path, handler, method) { this.routes.push({ path, handler, method }); globalThis.__PT_ROUTES = this.routes; }
  run() {}
  start() {}
}
`,
    'utf8',
  );
  const loaderHookPath = join(tempRoot, 'loader.mjs');
  writeFileSync(
    loaderHookPath,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkShimPath)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`,
    'utf8',
  );

  const driverPath = join(tempRoot, 'run-codex-sc-routes.mjs');
  writeFileSync(
    driverPath,
    `import { register } from 'node:module';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
await import(pathToFileURL(${JSON.stringify(MAIN_MJS_PATH)}).href);
const routes = globalThis.__PT_ROUTES || [];
const postSave = routes.find((r) => r.path === '/api/settings_save' && r.method === 'POST');
const getSettings = routes.find((r) => r.path === '/api/settings' && r.method === 'GET');
const postDispatch = routes.find((r) => r.path === '/api/dispatch' && r.method === 'POST');
const getMsgs = routes.find((r) => r.path === '/api/thread_messages' && r.method === 'GET');

await postSave.handler({
  scope: 'global',
  section: 'models',
  workspace: ${JSON.stringify(repoDir)},
  workspaceKey: ${JSON.stringify(key)},
  coordinatorId: 'coord-sc-ui',
  worktreeModel: 'MODEL_PLACEHOLDER_M26',
});
await postSave.handler({
  scope: 'global',
  section: 'watchdog',
  workspace: ${JSON.stringify(repoDir)},
  workspaceKey: ${JSON.stringify(key)},
  coordinatorId: 'coord-sc-ui',
  watchdog: { enabled: true, stallThresholdMin: 12 },
});

const saveGlobalCodex = await postSave.handler({
  scope: 'global',
  section: 'codex',
  workspace: ${JSON.stringify(repoDir)},
  workspaceKey: ${JSON.stringify(key)},
  coordinatorId: 'coord-sc-ui',
  codex: {
    binaryPath: ${JSON.stringify(codexBinPath)},
    defaultEngines: { worktree: 'codex', readonly: 'antigravity', review: 'codex' },
    defaultModel: 'gpt-5.3-codex',
    defaultReasoningEffort: 'high',
    worktreeSandboxMode: 'workspace-write',
  },
});

const saveProjectCodex = await postSave.handler({
  scope: 'project',
  section: 'codex',
  workspace: ${JSON.stringify(repoDir)},
  workspaceKey: ${JSON.stringify(key)},
  coordinatorId: 'coord-sc-ui',
  codex: {
    defaultEngines: { readonly: 'codex' },
    worktreeSandboxMode: 'danger-full-access',
  },
});

const afterProjGet = await getSettings.handler({
  workspace: ${JSON.stringify(repoDir)},
  coordinatorId: 'coord-sc-ui',
});

const resetProjCodex = await postSave.handler({
  scope: 'project',
  section: 'codex',
  workspace: ${JSON.stringify(repoDir)},
  workspaceKey: ${JSON.stringify(key)},
  coordinatorId: 'coord-sc-ui',
  reset: true,
});

const dispatchRes = await postDispatch.handler({
  workspace: ${JSON.stringify(repoDir)},
  coordinatorId: 'coord-sc-ui',
  title: 'Codex Sidecar Readonly',
  taskPrompt: 'Inspect files safely',
  threadType: 'readonly',
  createWorktree: false,
  engine: 'codex',
  model: 'gpt-5.3-codex',
  reasoningEffort: 'xhigh',
  sandboxMode: 'danger-full-access',
});
if (!dispatchRes?.ok || !dispatchRes?.thread?.threadId) {
  throw new Error('Dispatch failed in test: ' + JSON.stringify(dispatchRes));
}

// Poll briefly until mock codex turn finishes writing events.jsonl cleanly before process exits
const tid = dispatchRes.thread.threadId;
const eventsPath = ${JSON.stringify(join(stateDir, 'codex-runs'))} + '/' + tid + '/events.jsonl';
let msgs = null;
for (let i = 0; i < 40; i++) {
  if (existsSync(eventsPath)) {
    msgs = await getMsgs.handler({
      workspace: ${JSON.stringify(repoDir)},
      coordinatorId: 'coord-sc-ui',
      threadId: tid,
    });
    if (msgs?.thread?.runState === 'RUN_STATE_IDLE' && Boolean(msgs?.thread?.codex?.exitedAt)) {
      break;
    }
  }
  await new Promise((r) => setTimeout(r, 60));
}

process.stdout.write(JSON.stringify({
  saveGlobalCodex,
  saveProjectCodex,
  afterProjGet,
  resetProjCodex,
  dispatchRes,
  msgs,
}));
process.exit(0);
`,
    'utf8',
  );

  const out = execFileSync(process.execPath, [driverPath], {
    cwd: tempRoot,
    env: {
      ...process.env,
      PATH: `${binDir};${process.env.PATH || ''}`,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CODEX_HOME: codexHome,
    },
    encoding: 'utf8',
  });

  const payload = JSON.parse(out);
  assert.equal(payload.saveGlobalCodex.ok, true);
  assert.equal(payload.saveGlobalCodex.serverInfo.apiRevision, 18);
  assert.equal(payload.saveProjectCodex.ok, true);
  assert.equal(payload.afterProjGet.effective.worktreeModel, 'MODEL_PLACEHOLDER_M26');
  assert.equal(payload.afterProjGet.effective.watchdog.stallThresholdMin, 12);
  assert.equal(payload.afterProjGet.effective.codex.defaultEngines.worktree, 'codex');
  assert.equal(payload.afterProjGet.effective.codex.defaultEngines.readonly, 'codex');
  assert.equal(payload.afterProjGet.effective.codex.worktreeSandboxMode, 'danger-full-access');

  assert.equal(payload.resetProjCodex.ok, true);
  assert.equal(payload.resetProjCodex.effective.watchdog.stallThresholdMin, 12, 'Resetting section="codex" must preserve watchdog settings');
  assert.equal(payload.resetProjCodex.effective.worktreeModel, 'MODEL_PLACEHOLDER_M26', 'Resetting section="codex" must preserve Antigravity models');
  assert.equal(payload.resetProjCodex.effective.codex.defaultEngines.readonly, 'antigravity');
  assert.equal(payload.resetProjCodex.effective.codex.worktreeSandboxMode, 'workspace-write');

  assert.equal(payload.dispatchRes.ok, true);
  assert.equal(payload.dispatchRes.thread.engine, 'codex');
  assert.ok(payload.dispatchRes.thread.conversationId.startsWith('codex:'));
  assert.equal(payload.dispatchRes.serverInfo.apiRevision, 18);

  assert.equal(existsSync(codexCaptureFile), true);
  const codexCapture = JSON.parse(readFileSync(codexCaptureFile, 'utf8'));
  assert.ok(
    codexCapture.args.includes('sandbox_mode="read-only"'),
    'Readonly Codex dispatch must lock sandbox_mode="read-only" even when caller passes danger-full-access',
  );
  assert.equal(codexCapture.args.includes('-s'), false);
  assert.equal(codexCapture.args.includes('--sandbox'), false);
  assert.equal(codexCapture.args.includes('sandbox_mode="danger-full-access"'), false);
  assert.ok(codexCapture.args.includes('gpt-5.3-codex'));
  assert.ok(codexCapture.args.includes('model_reasoning_effort="xhigh"'));
  assert.match(codexCapture.promptStdin, /Inspect files safely/);

  assert.ok(payload.msgs?.ok);
  assert.ok(
    payload.msgs.items.some((x) => x.kind === 'assistant' && /Readonly analysis finished/.test(x.text)),
    'Sidecar /api/thread_messages must render Codex inline assistant reply without LS',
  );
});

test('Issue #27: Frontend VM validates capability gating, +New engine banner/catalog, Codex badges & hidden popout, model/slash menus, and #pt-modal safety flows', async () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);

  // Extract cohesive helper block from model-menu & slash helpers as well as specific functions
  const msStart = appJs.indexOf('function matchesLiveThreadModel(');
  const msEnd = appJs.indexOf('function renderThreadHeader(', msStart);
  assert.notEqual(msStart, -1);
  assert.notEqual(msEnd, -1);

  const slashHelpersStart = appJs.indexOf('function filterAndSortSlashCommands(');
  assert.notEqual(slashHelpersStart, -1);

  // Extract the elModalConfirm click listener body inside run-once initializer wrapper
  const confirmBindStart = appJs.indexOf("elModalConfirm.addEventListener('click'");
  const confirmBindEnd = appJs.indexOf('function handleChatInputKeydown', confirmBindStart);
  assert.notEqual(confirmBindStart, -1);
  assert.notEqual(confirmBindEnd, -1);

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeFakeElement(id));
    return elements.get(id);
  };
  const modalConfirmEl = getEl('pt-modal-confirm');
  const modalCancelEl = getEl('pt-modal-cancel');
  const modalCloseEl = getEl('pt-modal-close');
  const modalBackdropEl = getEl('pt-modal-backdrop');
  const modalTitleEl = getEl('pt-modal-title');
  const modalThreadEl = getEl('pt-modal-thread');
  const modalWtInfoEl = getEl('pt-modal-wt-info');
  const modalRebindBoxEl = getEl('pt-modal-rebind-box');
  const modalCodexCopyRowEl = getEl('pt-modal-codex-copy-row');
  const modalCodexCmdEl = getEl('pt-modal-codex-cmd');
  const modalWarnEl = getEl('pt-modal-warn');
  const modalRemoveRowEl = getEl('pt-modal-remove-row');
  const modalBranchRowEl = getEl('pt-modal-branch-row');
  const modalForceRowEl = getEl('pt-modal-force-row');
  const modalErrEl = getEl('pt-modal-err');
  const modalRemoveWtEl = getEl('pt-modal-remove-wt');
  const modalDelBranchEl = getEl('pt-modal-del-branch');
  const modalForceWtEl = getEl('pt-modal-force-wt');

  const apiCalls = [];
  const toasts = [];
  let nextPostApiRes = async () => ({ ok: true });

  const ctx = {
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
    Error,
    RegExp,
    parseInt,
    setTimeout,
    clearTimeout,
    document: {
      getElementById: (id) => getEl(id),
      createElement: () => makeFakeElement('created'),
    },
    window: { innerWidth: 960, innerHeight: 720 },
    ICONS: { check: 'v', popout: '^', chevronRight: '>', folder: 'f', chevronDown: 'v', plus: '+' },
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    relTime: () => '5m',
    renderSegmentedMbar: () => '',
    cleanGoalSnippet: () => 'Goal',
    computeInlineSubtitle: () => 'Running...',
    renderThreadUsageRow: () => '',
    isThreadCardOpen: () => true,
    getActiveMainWorkerConvId: () => '',
    updateCoordinatorControls: () => {},
    syncSendButtonState: () => {},
    closeModelMenu: () => {},
    formatModelDisplay: (s) => (s === 'gpt-5.3-codex' ? 'GPT-5.3 Codex' : String(s || '')),
    sanitizeModelDisplayText: (s) => String(s || '').trim(),
    isSameModelVariant: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    buildModelFamilyGroups: (models = []) => {
      const map = new Map();
      for (const m of models) {
        const key = m.familyName || m.label;
        if (!map.has(key)) {
          map.set(key, {
            key,
            label: m.familyName || m.label,
            hasTiers: false,
            defaultValue: m.id,
            tiers: [],
          });
        }
        const g = map.get(key);
        g.tiers.push({
          value: m.id,
          id: m.id,
          modelId: m.modelId,
          label: m.thinkingLevel || m.label,
          rawLabel: m.label,
          isDefault: Boolean(m.isDefault),
        });
        if (g.tiers.length > 1) g.hasTiers = true;
      }
      return [...map.values()];
    },
    populateSettingsModelPair: () => [],
    resolveSettingsOptionValue: (v) => v,
    getSettingsInheritOptionLabel: () => 'Inherit',
    computeModelSubmenuLayout: () => ({ left: 0, top: 0, width: 152, placement: 'right' }),
    isOverflowing: () => false,
    autoResizeInput: () => {},
    getAuthorizedActiveSkillName: () => '',
    clearActiveSlashSkill: () => {},
    closeSlashMenu: () => {},
    supportsSlashCommands: () => true,
    scoreSlashCommandItem: (item, q) => (String(item?.name || '').includes(q) ? 1 : 0),
    detectHostCommandTrigger: () => ({ cmd: '/compact' }),
    showHostCommandBanner: () => {
      throw new Error('Codex thread must NOT trigger showHostCommandBanner');
    },
    clearHostCommandBanner: () => {},
    URLSearchParams,
    API_READ_TIMEOUT_MS: 8000,
    buildScopePayload: (extra = {}) => ({ workspacePath: 'C:/repo', coordinatorId: 'coord-1', ...extra }),
    postApi: async (postUrl, getUrl, payload, opts) => {
      apiCalls.push({ postUrl, getUrl, payload, opts });
      return nextPostApiRes(postUrl, payload, opts);
    },
    fetchJsonWithTimeout: async (url, fetchOpts, opts) => {
      apiCalls.push({ getUrl: url, fetchOpts, opts });
      return {
        data: {
          ok: true,
          installed: true,
          loginStatus: { loggedIn: true },
          models: [],
          config: {},
          locale: 'en',
          serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
        },
      };
    },
    applyLocale: () => {},
    inspectServerInfo: () => {},
    flashToast: (msg, tone, dur) => toasts.push({ msg, tone, dur }),
    renderModelMenuSectionCalls: 0,
    updatePendingModel: (tid, m) => {
      ctx.setPendingModel(tid, m);
    },
    bindBtn: (btn) => btn,
    scheduleModelMenuOpenFallback: () => {},
    cancelScheduledModelMenuClose: () => {},
    scheduleModelMenuClose: () => {},
  };

  vm.runInNewContext(
    `
    const SAFE_CODEX_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    let serverCapabilities = new Set();
    let lastSnap = { watchdog: { defaultSnoozeMin: 30 }, codexProbe: null };
    let lastHasGitRepo = true;
    let dispatchThreadMode = 'worktree';
    let dispatchEngineOverride = '';
    let dispatchModelGroups = [];
    let loadedSettingsData = null;
    let lastCodexProbe = null;
    let codexProbeLoading = false;
    let codexDraftSandbox = 'workspace-write';
    let codexDirtyByUser = false;
    let codexInstallInFlight = false;
    let activeModalCtx = null;
    let openThreadId = '';
    let openThreadObj = null;
    let sendFollowUpInFlight = false;
    let selectableModels = [
      { id: 'MODEL_PLACEHOLDER_M26', modelEnum: 'MODEL_PLACEHOLDER_M26', modelId: 'MODEL_PLACEHOLDER_M26', label: 'Gemini 3 Pro (High)', familyName: 'Gemini 3 Pro', thinkingLevel: 'High', isDefault: true },
    ];
    let selectableModelsLoading = false;
    const pendingModelByThread = new Map();
    const pendingThreadSends = new Map();
    const pendingModelMenuCtx = null;
    let modelMenuOpen = false;
    let modelMenuFamilyKey = '';
    const elModelMenu = document.getElementById('pt-model-menu');
    const elModelMenuBtn = document.getElementById('btn-comp-model');
    const elChatInput = document.getElementById('chat-input');
    const elSendBtn = document.getElementById('btn-send');
    const elChatStream = document.getElementById('chat-stream');
    const elLiveBar = document.getElementById('live-bar');
    const elSlashMenu = document.getElementById('pt-slash-menu');
    let slashMenuOpen = false;
    let slashMenuQuery = '';
    let slashMenuActiveIndex = 0;
    let slashMenuFilteredItems = [];
    const slashCatalogState = { loading: false, loadedAt: 123, scopeKey: 'k', skills: [], hostCommands: [], error: '' };
    const wdBusyThreadIds = new Set();

    const elFEngineSeg = document.getElementById('f-engine-seg');
    const elBtnEngineAgy = document.getElementById('btn-engine-agy');
    const elBtnEngineCodex = document.getElementById('btn-engine-codex');
    const elFCodexBanner = document.getElementById('f-codex-banner');
    const elFCodexBannerText = document.getElementById('f-codex-banner-text');
    const elBtnFCodexInstall = document.getElementById('btn-f-codex-install');
    const elBtnFCodexCopyLogin = document.getElementById('btn-f-codex-copy-login');
    const elBtnFCodexSettings = document.getElementById('btn-f-codex-settings');
    const elFModel = document.getElementById('f-model');
    const elFTier = document.getElementById('f-tier');
    const elBtnModeWorktree = document.getElementById('btn-mode-worktree');
    const elBtnModeReadOnly = document.getElementById('btn-mode-readonly');
    const elBtnModeReview = document.getElementById('btn-mode-review');
    const elFBranchField = document.getElementById('f-branch-field');
    const elLblFModeHint = document.getElementById('lbl-f-mode-hint');

    const elModalBackdrop = document.getElementById('pt-modal-backdrop');
    const elModalTitle = document.getElementById('pt-modal-title');
    const elModalThread = document.getElementById('pt-modal-thread');
    const elModalWtInfo = document.getElementById('pt-modal-wt-info');
    const elModalRebindBox = document.getElementById('pt-modal-rebind-box');
    const elModalCodexCopyRow = document.getElementById('pt-modal-codex-copy-row');
    const elModalCodexCmd = document.getElementById('pt-modal-codex-cmd');
    const elModalWarn = document.getElementById('pt-modal-warn');
    const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
    const elModalBranchRow = document.getElementById('pt-modal-branch-row');
    const elModalForceRow = document.getElementById('pt-modal-force-row');
    const elModalErr = document.getElementById('pt-modal-err');
    const elModalConfirm = document.getElementById('pt-modal-confirm');
    const elModalCancel = document.getElementById('pt-modal-cancel');
    const elModalClose = document.getElementById('pt-modal-close');
    const elModalRemoveWt = document.getElementById('pt-modal-remove-wt');
    const elModalDelBranch = document.getElementById('pt-modal-del-branch');
    const elModalForceWt = document.getElementById('pt-modal-force-wt');
    const elModalRebindInput = document.getElementById('pt-modal-rebind-input');
    const elModalRebindSelect = document.getElementById('pt-modal-rebind-select');
    const elCodexCard = document.getElementById('settings-codex-card');
    const elCodexStatusBadge = document.getElementById('codex-status-badge');
    const elValCodexBinStatus = document.getElementById('val-codex-bin-status');
    const elValCodexAuthStatus = document.getElementById('val-codex-auth-status');
    const elCodexLoginHintRow = document.getElementById('codex-login-hint-row');
    const elCodexLoginCmdCode = document.getElementById('codex-login-cmd-code');
    const elBtnCodexCopyLogin = document.getElementById('btn-codex-copy-login');
    const elCodexUnsupportedHint = document.getElementById('codex-unsupported-hint');
    const elBtnCodexInstall = document.getElementById('btn-codex-install');
    const elSetCodexBinary = document.getElementById('set-codex-binary');
    const elBtnCodexSave = document.getElementById('btn-codex-save');
    const elBtnCodexReset = document.getElementById('btn-codex-reset');
    let settingsScope = 'global';
    let settingsScreenOpen = false;
    let activeScopeKey = '';
    let codexSaving = false;
    let codexProbeInFlight = null;
    const syncCodexSandboxButtons = () => {};
    const closePtModal = (ok) => { elModalBackdrop.hidden = true; activeModalCtx = null; };
    const getCurrentEffectiveSettings = () => loadedSettingsData?.effective || { worktreeModel: 'inherit', codex: {} };
    const getEffectiveDefaultEngineForMode = (mode) => getCurrentEffectiveSettings()?.codex?.defaultEngines?.[mode] || 'antigravity';
    const getEffectiveDefaultDisplayForMode = () => 'Inherit';
    const getLocalizedDecisionDisplay = () => ({ title: 'd', subtitle: '' });
    const renderComposerModelPill = () => {};

    ${extractBalancedFn(appJs, 'supportsCodexEngine')}
    ${extractBalancedFn(appJs, 'isCodexThread')}
    ${extractBalancedFn(appJs, 'canOpenThreadInMain')}
    ${extractBalancedFn(appJs, 'syncModalConfirmButton')}
    ${extractBalancedFn(appJs, 'renderSwarmRow')}
    ${extractBalancedFn(appJs, 'renderO2ThreadCard')}
    ${extractBalancedFn(appJs, 'normalizeSettingsModeKind')}
    ${extractBalancedFn(appJs, 'settingsModeToCodexKey')}
    ${extractBalancedFn(appJs, 'resolveEffectiveCodexModePair')}
    ${extractBalancedFn(appJs, 'getDispatchThreadMode')}
    ${extractBalancedFn(appJs, 'getDispatchEngine')}
    ${extractBalancedFn(appJs, 'formatCodexEffortDisplay')}
    ${extractBalancedFn(appJs, 'getCodexCatalogModelsList')}
    ${extractBalancedFn(appJs, 'formatCodexModelWithEffortLabel')}
    ${extractBalancedFn(appJs, 'formatCodexAutoDisplayForMode')}
    ${extractBalancedFn(appJs, 'getSupportedCodexEffortsForSlug')}
    ${extractBalancedFn(appJs, 'syncDispatchCodexBanner')}
    ${extractBalancedFn(appJs, 'syncDispatchModeUi')}
    ${extractBalancedFn(appJs, 'syncDispatchCodexEffortSelect')}
    ${extractBalancedFn(appJs, 'setDispatchEngine')}
    ${extractBalancedFn(appJs, 'populateDispatchModelSelect')}
    ${extractBalancedFn(appJs, 'buildComposerModelMenuData')}
    ${appJs.slice(msStart, msEnd)}
    ${extractBalancedFn(appJs, 'renderThreadHeader')}
    ${extractBalancedFn(appJs, 'sendChatFollowUp')}
    ${extractBalancedFn(appJs, 'filterAndSortSlashCommands')}
    ${extractBalancedFn(appJs, 'scrollActiveSlashOptionIntoView')}
    ${extractBalancedFn(appJs, 'renderSlashMenu')}
    ${extractBalancedFn(appJs, 'renderCodexSettingsCard')}
    ${extractBalancedFn(appJs, 'loadCodexProbe')}
    ${extractBalancedFn(appJs, 'openCodexDangerSandboxModal')}
    ${extractBalancedFn(appJs, 'openCodexInstallModal')}
    ${appJs.slice(confirmBindStart, confirmBindEnd)}

    this.api = {
      I18N,
      setLocale: (loc) => { curLocale = loc; },
      setCaps: (arr) => { serverCapabilities = new Set(arr); },
      setCodexProbe: (p) => { lastCodexProbe = p; },
      setLoadedSettings: (s) => { loadedSettingsData = s; },
      setOpenThread: (th) => { openThreadObj = th; openThreadId = th?.threadId || ''; },
      setModelMenuOpen: (v) => { modelMenuOpen = Boolean(v); },
      setPendingModel: (tid, m) => { pendingModelByThread.set(tid, m); },
      setSlashState: ({ open, query, skills, hostCommands }) => {
        slashMenuOpen = open;
        slashMenuQuery = query || '';
        slashCatalogState.skills = skills || [];
        slashCatalogState.hostCommands = hostCommands || [];
      },
      getDraftSandbox: () => codexDraftSandbox,
      setDraftSandbox: (v) => { codexDraftSandbox = v; },
      supportsCodexEngine,
      isCodexThread,
      canOpenThreadInMain,
      renderSwarmRow,
      renderO2ThreadCard,
      renderThreadHeader,
      setDispatchEngine,
      syncDispatchCodexBanner,
      populateDispatchModelSelect,
      getEffectiveCatalogForThread,
      renderModelMenu,
      sendChatFollowUp,
      renderSlashMenu,
      renderCodexSettingsCard,
      loadCodexProbe,
      openCodexDangerSandboxModal,
      openCodexInstallModal,
      closePtModal,
      getActiveModalCtx: () => activeModalCtx,
    };
    `,
    ctx,
  );

  // 1. Capability gating check
  ctx.api.setCaps([]);
  assert.equal(ctx.api.supportsCodexEngine(), false);
  ctx.api.setCaps(['codex_engine', 'slash_commands']);
  assert.equal(ctx.api.supportsCodexEngine(), true);

  // 2. Cards & Header: Antigravity vs Codex badge + popout hiding
  const agyThread = {
    threadId: 'pt-agy-1',
    localId: 'thr-001',
    conversationId: 'conv-agy-1',
    title: 'Agy worker',
    bucket: 'working',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  };
  const codexThread = {
    threadId: 'pt-codex-1',
    localId: 'thr-002',
    engine: 'codex',
    conversationId: 'codex:pt-codex-1',
    title: 'Codex worker',
    bucket: 'idle',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    codex: { model: 'gpt-5.3-codex', reasoningEffort: 'medium' },
  };
  assert.equal(ctx.api.isCodexThread(agyThread), false);
  assert.equal(ctx.api.isCodexThread(codexThread), true);
  assert.equal(ctx.api.canOpenThreadInMain(agyThread), true);
  assert.equal(ctx.api.canOpenThreadInMain(codexThread), false);

  const agyCard = ctx.api.renderO2ThreadCard(agyThread);
  const codexCard = ctx.api.renderO2ThreadCard(codexThread);
  assert.doesNotMatch(agyCard, /o2-engine-badge/);
  assert.match(agyCard, /data-action="popout"/);
  assert.match(codexCard, /o2-engine-badge/);
  assert.doesNotMatch(codexCard, /data-action="popout"/);

  const codexSwarmRow = ctx.api.renderSwarmRow(codexThread);
  assert.match(codexSwarmRow, /o2-engine-badge/);
  assert.doesNotMatch(codexSwarmRow, /data-action="popout"/);

  ctx.api.renderThreadHeader(codexThread);
  assert.equal(getEl('chat-engine-badge').hidden, false);
  assert.equal(getEl('btn-popout-cur').hidden, true);
  ctx.api.renderThreadHeader(agyThread);
  assert.equal(getEl('chat-engine-badge').hidden, true);
  assert.equal(getEl('btn-popout-cur').hidden, false);

  // 3. + New Drawer: engine switch + banner states + offline model/effort catalog
  ctx.api.setCodexProbe({ installed: false, loginStatus: { loggedIn: false }, config: {}, models: [] });
  ctx.api.setDispatchEngine('codex');
  assert.equal(getEl('f-codex-banner').hidden, false);
  assert.equal(getEl('btn-f-codex-install').hidden, false);
  assert.equal(getEl('btn-f-codex-copy-login').hidden, true);

  const mockModels = [
    {
      slug: 'gpt-5.3-codex',
      displayName: 'GPT-5.3 Codex',
      defaultReasoningLevel: 'medium',
      supportedReasoningLevels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
    },
  ];
  ctx.api.setCodexProbe({
    installed: true,
    loginStatus: { loggedIn: false },
    config: { model: 'gpt-5.3-codex', model_reasoning_effort: 'high' },
    models: mockModels,
  });
  ctx.api.populateDispatchModelSelect();
  assert.equal(getEl('f-codex-banner').hidden, false);
  assert.equal(getEl('btn-f-codex-install').hidden, true);
  assert.equal(getEl('btn-f-codex-copy-login').hidden, false);
  assert.ok(getEl('f-model').options.some((o) => o.value === 'gpt-5.3-codex'));
  assert.ok(getEl('f-tier').options.some((o) => o.value === 'xhigh'));

  ctx.api.setCodexProbe({
    installed: true,
    loginStatus: { loggedIn: true },
    config: { model: 'gpt-5.3-codex', model_reasoning_effort: 'high' },
    models: mockModels,
  });
  ctx.api.syncDispatchCodexBanner();
  assert.equal(getEl('f-codex-banner').hidden, true);

  // 4. Per-turn Codex model menu & follow-up payload + Slash Menu filtering
  ctx.api.setOpenThread(codexThread);
  const codexCatalog = ctx.api.getEffectiveCatalogForThread(codexThread);
  assert.ok(codexCatalog.length >= 4);
  assert.ok(codexCatalog.every((m) => m.isCodex === true));
  assert.equal(codexCatalog.some((m) => m.modelEnum === 'MODEL_PLACEHOLDER_M26'), false);

  ctx.api.setModelMenuOpen(true);
  ctx.api.renderModelMenu();
  assert.match(getEl('pt-model-menu').innerHTML, /GPT-5\.3 Codex/);

  ctx.api.setPendingModel(codexThread.threadId, codexCatalog.find((m) => m.id === 'codex:gpt-5.3-codex@xhigh'));
  getEl('chat-input').value = '/compact please';
  apiCalls.length = 0;
  nextPostApiRes = async () => ({
    ok: true,
    action: 'send',
    serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
  });
  await ctx.api.sendChatFollowUp();
  const sendCall = apiCalls.find((c) => c.postUrl === '/api/thread_send');
  assert.ok(sendCall, 'Codex follow-up must send cleanly without host command block');
  assert.equal(sendCall.payload.model, 'gpt-5.3-codex');
  assert.equal(sendCall.payload.reasoningEffort, 'xhigh');

  ctx.api.setSlashState({
    open: true,
    query: '',
    skills: [{ kind: 'skill', name: 'my-skill', command: '/my-skill', source: 'project' }],
    hostCommands: [{ kind: 'host_command', name: 'compact', command: '/compact', source: 'host' }],
  });
  ctx.api.renderSlashMenu();
  assert.match(getEl('pt-slash-menu').innerHTML, /\/my-skill/);
  assert.doesNotMatch(getEl('pt-slash-menu').innerHTML, /\/compact/);

  // 5. #pt-modal danger sandbox risk confirmation guard
  ctx.api.setDraftSandbox('workspace-write');
  ctx.api.openCodexDangerSandboxModal();
  assert.equal(modalBackdropEl.hidden, false);
  assert.equal(ctx.api.getActiveModalCtx()?.mode, 'codex_danger_sandbox');
  assert.equal(ctx.api.getDraftSandbox(), 'workspace-write', 'Must NOT change sandbox before confirm');
  ctx.api.closePtModal(false);
  assert.equal(ctx.api.getDraftSandbox(), 'workspace-write', 'Dismissing modal keeps workspace-write');
  ctx.api.openCodexDangerSandboxModal();
  await modalConfirmEl.dispatchEvent('click');
  assert.equal(ctx.api.getDraftSandbox(), 'danger-full-access', 'Confirming modal upgrades draft sandbox');
  assert.equal(modalBackdropEl.hidden, true);

  // 6. #pt-modal codex_install missing npm -> copy row, invalid action -> err, success -> needsLogin toast
  ctx.api.openCodexInstallModal();
  assert.equal(ctx.api.getActiveModalCtx()?.mode, 'codex_install');
  nextPostApiRes = async () => ({
    ok: false,
    action: 'codex_install',
    npmAvailable: false,
    installCommand: 'npm install -g @openai/codex',
    error: 'npm not detected on PATH',
    serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
  });
  await modalConfirmEl.dispatchEvent('click');
  assert.equal(modalErrEl.hidden, false);
  assert.equal(modalCodexCopyRowEl.hidden, false);
  assert.equal(modalCodexCmdEl.textContent, 'npm install -g @openai/codex');
  assert.equal(modalBackdropEl.hidden, false);

  nextPostApiRes = async () => ({
    ok: true,
    action: 'unexpected_action',
    serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
  });
  await modalConfirmEl.dispatchEvent('click');
  assert.equal(modalErrEl.hidden, false);
  assert.match(modalErrEl.textContent, /codex_install/);
  assert.equal(modalBackdropEl.hidden, false);

  toasts.length = 0;
  nextPostApiRes = async () => ({
    ok: true,
    action: 'codex_install',
    npmAvailable: true,
    installed: true,
    needsLogin: true,
    probe: { installed: true, loginStatus: { loggedIn: false }, models: [] },
    serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
  });
  await modalConfirmEl.dispatchEvent('click');
  assert.equal(modalBackdropEl.hidden, true);
  assert.ok(toasts.some((t) => t.tone === 'warn' && /login/i.test(t.msg)));

  const installCallsBeforeReset = apiCalls.filter((c) => c.postUrl === '/api/codex_install');
  assert.equal(installCallsBeforeReset.length, 3);
  for (const call of installCallsBeforeReset) {
    assert.equal('configuredPath' in call.payload, false, 'codex_install must not transmit unpersisted configuredPath');
    assert.deepEqual(
      {
        timeoutMs: call.opts.timeoutMs,
        allowGetFallback: call.opts.allowGetFallback,
        expectServerInfo: call.opts.expectServerInfo,
      },
      { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
    );
  }

  getEl('set-codex-binary').value = 'C:/unsaved/draft/codex.exe';
  apiCalls.length = 0;
  await ctx.api.loadCodexProbe(true);
  const probeReq = apiCalls.find((c) => typeof c.getUrl === 'string' && c.getUrl.startsWith('/api/codex_probe'));
  assert.ok(probeReq, 'loadCodexProbe must query /api/codex_probe');
  assert.equal(probeReq.getUrl.includes('configuredPath'), false, 'loadCodexProbe must not transmit unsaved #set-codex-binary draft');

  toasts.length = 0;
  nextPostApiRes = async () => ({
    ok: true,
    action: 'codex_install',
    npmAvailable: true,
    installed: true,
    needsLogin: true,
    staleConfiguredPath: 'C:/stale/codex.exe',
    probe: { installed: true, loginStatus: { loggedIn: false }, models: [] },
    serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
  });
  ctx.api.openCodexInstallModal();
  await modalConfirmEl.dispatchEvent('click');
  assert.equal(modalBackdropEl.hidden, true);
  assert.ok(toasts.some((t) => t.tone === 'warn' && t.msg.includes('C:/stale/codex.exe')));

  // 7. P1-5: Settings sandbox description renders cleanly to #desc-codex-sandbox across 3 locales
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    ctx.api.setLocale(loc);
    ctx.api.renderCodexSettingsCard(false);
    assert.equal(
      getEl('desc-codex-sandbox').textContent,
      ctx.api.I18N[loc].codexSandboxDesc,
      `Sandbox description must bind to #desc-codex-sandbox for locale ${loc}`,
    );
  }
});

test('Issue #30: Unified Settings Card links [Engine]+[Model]+[Effort], atomic save avoids runtime overwrite, probe refresh preserves drafts, and +New hint tracks Codex defaults', async () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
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

  for (const [label, idx] of [
    ['i18n', i18nStart],
    ['fmt', fmtStart],
    ['cat', catStart],
    ['set', setStart],
    ['save', saveStart],
  ]) {
    assert.notEqual(idx, -1, `Missing marker ${label}`);
  }

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeFakeElement(id));
    return elements.get(id);
  };
  const posted = [];
  let probeReply = {
    ok: true,
    installed: true,
    version: '0.120.0',
    binaryPath: 'C:/bin/codex.cmd',
    loginStatus: { loggedIn: true, authMode: 'ChatGPT' },
    modelsSource: 'bundled',
    config: { model: 'gpt-5.4', model_reasoning_effort: 'medium' },
    models: [
      {
        slug: 'gpt-5.4',
        displayName: 'GPT-5.4',
        defaultReasoningLevel: 'medium',
        supportedReasoningLevels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
      },
      {
        slug: 'gpt-5.3-codex',
        displayName: 'GPT-5.3 Codex',
        defaultReasoningLevel: 'medium',
        supportedReasoningLevels: [{ effort: 'minimal' }, { effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      },
    ],
  };

  let curStateEffective = {
    scopeKey: 'C:/repo',
    scopeKind: 'workspace',
    projectName: 'repo',
    scopeLabel: 'repo',
    hasProjectOverride: false,
    coordinatorId: 'coord-1',
    coordinatorModel: 'MODEL_CLAUDE_OPUS',
    coordinatorModelDisplayName: 'Claude Opus 4.6',
    worktreeModel: 'MODEL_CLAUDE_OPUS',
    readOnlyModel: 'inherit',
    reviewModel: 'MODEL_CLAUDE_OPUS',
    worktreeModelLabel: 'Claude Opus 4.6',
    readOnlyModelLabel: 'Inherit',
    reviewModelLabel: 'Claude Opus 4.6',
    global: {
      worktreeModel: 'MODEL_CLAUDE_OPUS',
      readOnlyModel: 'inherit',
      reviewModel: 'MODEL_CLAUDE_OPUS',
      worktreeModelLabel: 'Claude Opus 4.6',
      readOnlyModelLabel: 'Inherit',
      reviewModelLabel: 'Claude Opus 4.6',
    },
    project: { worktreeModel: '', readOnlyModel: '', reviewModel: '' },
    codex: {
      binaryPath: 'C:/bin/codex.cmd',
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
        binaryPath: 'C:/bin/codex.cmd',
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

  const agyCatalog = [
    { id: 'MODEL_CLAUDE_OPUS', modelId: 'MODEL_CLAUDE_OPUS', label: 'Claude Opus 4.6', familyName: 'Claude 4.6', thinkingLevel: 'Standard', isDefault: true },
    { id: 'MODEL_GEMINI_PRO', modelId: 'MODEL_GEMINI_PRO', label: 'Gemini Pro (High)', familyName: 'Gemini Pro', thinkingLevel: 'High', isDefault: true },
  ];

  const ctx = {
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
    document: { getElementById: getEl, activeElement: null },
    esc: (s) =>
      String(s || '').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]),
      ),
    API_WRITE_TIMEOUT_MS: 0,
    API_READ_TIMEOUT_MS: 8000,
    flashToast: () => {},
    syncHostConversationScope: async () => false,
    buildScopePayload: (extra = {}) => ({ workspace: 'C:/repo', ...extra }),
    loadSettingsData: () => Promise.resolve(true),
    applyLocale: () => {},
    inspectServerInfo: () => {},
    postApi: async (postUrl, getUrl, payload, opts) => {
      posted.push({ postUrl, payload: JSON.parse(JSON.stringify(payload)), opts });
      if (postUrl === '/api/settings_save' && payload.section === 'models' && !payload.reset && payload.codex) {
        curStateEffective = {
          ...curStateEffective,
          worktreeModel: payload.worktreeModel ?? curStateEffective.worktreeModel,
          readOnlyModel: payload.readOnlyModel ?? curStateEffective.readOnlyModel,
          reviewModel: payload.reviewModel ?? curStateEffective.reviewModel,
          codex: {
            ...curStateEffective.codex,
            defaultEngines: { ...payload.codex.defaultEngines },
            modeModels: { ...payload.codex.modeModels },
            global: {
              ...curStateEffective.codex.global,
              defaultEngines: { ...payload.codex.defaultEngines },
              modeModels: { ...payload.codex.modeModels },
            },
          },
        };
      }
      return {
        ok: true,
        scopeKey: 'C:/repo',
        settings: { defaults: { worktreeModel: curStateEffective.worktreeModel, readOnlyModel: curStateEffective.readOnlyModel, reviewModel: curStateEffective.reviewModel }, codex: curStateEffective.codex.global, projects: {} },
        effective: curStateEffective,
        coordinatorModelDisplayName: 'Claude Opus 4.6',
        coordinatorModel: 'MODEL_CLAUDE_OPUS',
        serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
      };
    },
    fetchJsonWithTimeout: async () => ({
      data: { ...probeReply, locale: curLocaleHolder.v, serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] } },
    }),
    setTimeout,
    clearTimeout,
  };
  const curLocaleHolder = { v: 'zh-CN' };

  vm.runInNewContext(
    `
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    function sanitizeModelDisplayText(s) { return String(s || '').trim(); }
    let selectableModels = ${JSON.stringify(agyCatalog)};
    let settingsScope = 'global';
    let settingsScreenOpen = true;
    let settingsSaving = false;
    let settingsDirtyByUser = false;
    let activeScopeKey = 'C:/repo';
    let workspace = 'C:/repo';
    let lastSnap = { projectName: 'repo', coordinator: { conversationId: 'coord-1' } };
    let loadedSettingsData = { settings: { labels: {} }, effective: ${JSON.stringify(curStateEffective)}, scopeKey: 'C:/repo', coordinatorModelDisplayName: 'Claude Opus 4.6', coordinatorModel: 'MODEL_CLAUDE_OPUS' };
    let settingsWorktreeGroups = [];
    let settingsReadOnlyGroups = [];
    let settingsReviewGroups = [];
    let dispatchModelGroups = [];
    let dispatchThreadMode = 'worktree';
    let dispatchEngineOverride = '';
    let lastHasGitRepo = true;
    let lastCodexProbe = ${JSON.stringify(probeReply)};
    let codexProbeLoading = false;
    let codexProbeInFlight = null;
    let codexSaving = false;
    let codexInstallInFlight = false;
    let codexDirtyByUser = false;
    let codexDraftSandbox = 'workspace-write';
    let codexToastTimer = null;
    let modelMenuOpen = false;
    let openThreadObj = null;
    let serverCapabilities = new Set(['codex_engine']);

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
    const elSettingsInheritNote = document.getElementById('settings-inherit-note');
    const elCodexCard = document.getElementById('settings-codex-card');
    const elCodexStatusBadge = document.getElementById('codex-status-badge');
    const elValCodexBinStatus = document.getElementById('val-codex-bin-status');
    const elValCodexAuthStatus = document.getElementById('val-codex-auth-status');
    const elCodexLoginHintRow = document.getElementById('codex-login-hint-row');
    const elCodexLoginCmdCode = document.getElementById('codex-login-cmd-code');
    const elBtnCodexCopyLogin = document.getElementById('btn-codex-copy-login');
    const elSetCodexBinary = document.getElementById('set-codex-binary');
    const elBtnCodexSbFollow = document.getElementById('btn-codex-sb-follow');
    const elBtnCodexSbWorkspace = document.getElementById('btn-codex-sb-workspace');
    const elBtnCodexSbDanger = document.getElementById('btn-codex-sb-danger');
    const elCodexUnsupportedHint = document.getElementById('codex-unsupported-hint');
    const elBtnCodexSave = document.getElementById('btn-codex-save');
    const elBtnCodexReset = document.getElementById('btn-codex-reset');
    const elBtnCodexInstall = document.getElementById('btn-codex-install');
    const elCodexSettingsToast = document.getElementById('codex-settings-toast');
    const elCodexSettingsErr = document.getElementById('codex-settings-err');

    ${extractBalancedFn(appJs, 'supportsCodexEngine')}
    ${extractBalancedFn(appJs, 'buildModelFamilyGroups')}
    ${extractBalancedFn(appJs, 'resolveModelFamilySelection')}
    ${appJs.slice(fmtStart, fmtEnd)}
    ${appJs.slice(catStart, catEnd)}
    ${appJs.slice(setStart, setEnd)}
    ${appJs.slice(saveStart, saveEnd)}
    ${extractBalancedFn(appJs, 'clearCodexToast')}
    ${extractBalancedFn(appJs, 'flashCodexToast')}
    ${extractBalancedFn(appJs, 'syncCodexSandboxButtons')}
    ${extractBalancedFn(appJs, 'renderCodexSettingsCard')}
    ${extractBalancedFn(appJs, 'loadCodexProbe')}
    ${extractBalancedFn(appJs, 'submitCodexSettingsSave')}

    this.ui = {
      setLocale: (l) => { curLocale = l; },
      setScope: (s) => { settingsScope = s; },
      setCodexDraftSandbox: (sb) => { codexDraftSandbox = sb; },
      renderSettingsScreen,
      onSettingsRowEngineChange,
      onSettingsRowModelChange,
      onSettingsRowTierChange,
      submitSettingsSave,
      submitCodexSettingsSave,
      loadCodexProbe,
      isSettingsDraftDirty,
      setDispatchThreadMode,
      setDispatchEngine,
      populateDispatchModelSelect,
      getEffectiveDefaultDisplayForMode,
    };
    `,
    ctx,
  );

  // 1. Initial render: all 3 rows Antigravity; #settings-inherit-note visible (readonly follows coordinator)
  ctx.ui.renderSettingsScreen(true);
  assert.equal(getEl('set-worktree-engine').value, 'antigravity');
  assert.equal(getEl('set-worktree-model').value, 'family:claude 4.6');
  assert.equal(getEl('settings-inherit-note').hidden, false);

  // Switching Engine -> Codex -> Antigravity preserves inactive Antigravity selection
  getEl('set-worktree-engine').value = 'codex';
  ctx.ui.onSettingsRowEngineChange('worktree');
  assert.ok(
    getEl('set-worktree-model').options.some((o) => o.value === 'gpt-5.4'),
    'Switching Engine to Codex must populate Codex 3-tier models into #set-worktree-model',
  );
  getEl('set-worktree-engine').value = 'antigravity';
  ctx.ui.onSettingsRowEngineChange('worktree');
  assert.equal(getEl('set-worktree-model').value, 'family:claude 4.6', 'Switching back to Antigravity must restore previous Antigravity selection');

  // 2. Switch Worktree row Engine -> 'codex', pick 'gpt-5.3-codex' -> dynamic effort includes 'minimal'
  getEl('set-worktree-engine').value = 'codex';
  ctx.ui.onSettingsRowEngineChange('worktree');
  getEl('set-worktree-model').value = 'gpt-5.3-codex';
  ctx.ui.onSettingsRowModelChange('worktree');
  assert.ok(
    getEl('set-worktree-tier').options.some((o) => o.value === 'minimal'),
    'Selecting gpt-5.3-codex dynamically shows model-specific minimal effort option',
  );
  getEl('set-worktree-tier').value = 'high';
  ctx.ui.onSettingsRowTierChange('worktree');
  assert.match(getEl('desc-set-worktree').textContent, /GPT-5\.3 Codex \(High\).*CLI 内置目录/);

  // 3. Switch Readonly & Review also to Codex; confirm Coordinator inherit banner hides cleanly!
  getEl('set-readonly-engine').value = 'codex';
  ctx.ui.onSettingsRowEngineChange('readOnly');
  getEl('set-review-engine').value = 'codex';
  ctx.ui.onSettingsRowEngineChange('review');
  assert.equal(
    getEl('settings-inherit-note').hidden,
    true,
    'When all rows use Codex CLI, Antigravity Coordinator inherit banner must hide',
  );

  // 4. Refresh live Codex probe while dirty (`gpt-5.3-codex` + `high` unsaved):
  // MUST rebuild options with newly discovered `o3-fresh` WITHOUT overwriting user's unsaved `gpt-5.3-codex` draft!
  probeReply = {
    ...probeReply,
    modelsSource: 'bundled',
    models: [
      ...probeReply.models,
      {
        slug: 'o3-fresh',
        displayName: 'O3 Fresh',
        defaultReasoningLevel: 'xhigh',
        supportedReasoningLevels: [{ effort: 'medium' }, { effort: 'xhigh' }],
      },
    ],
  };
  await ctx.ui.loadCodexProbe(true);
  assert.ok(
    getEl('set-worktree-model').options.some((o) => o.value === 'o3-fresh'),
    'Refreshing probe must rebuild top card Codex options even while settingsDirtyByUser=true',
  );
  assert.equal(getEl('set-worktree-model').value, 'gpt-5.3-codex', 'Unsaved model draft must NOT be clobbered on probe refresh');
  assert.equal(getEl('set-worktree-tier').value, 'high', 'Unsaved effort draft must NOT be clobbered on probe refresh');

  // 5. Atomic save preserves Antigravity worktreeModel draft alongside codex.defaultEngines + codex.modeModels
  await ctx.ui.submitSettingsSave(false);
  const topSave = posted.find((p) => p.postUrl === '/api/settings_save' && p.payload.section === 'models');
  assert.ok(topSave);
  assert.equal(topSave.payload.worktreeModel, 'MODEL_CLAUDE_OPUS', 'Must preserve previous Antigravity worktreeModel when row uses Codex');
  assert.deepEqual(topSave.payload.codex, {
    defaultEngines: { worktree: 'codex', readonly: 'codex', review: 'codex' },
    modeModels: {
      worktree: { model: 'gpt-5.3-codex', reasoningEffort: 'high' },
      readonly: { model: '', reasoningEffort: '' },
      review: { model: '', reasoningEffort: '' },
    },
    defaultModel: '',
    defaultReasoningEffort: '',
  });

  // 6. + New drawer hint shows Codex default model/effort (or Follow Codex config.toml), never Antigravity Coordinator!
  ctx.ui.setDispatchThreadMode('worktree');
  assert.match(getEl('lbl-f-mode-hint').textContent, /Codex CLI: GPT-5\.3 Codex \(High\)/);
  assert.equal(getEl('lbl-f-mode-hint').textContent.includes('跟随主会话模型'), false);
  ctx.ui.setDispatchThreadMode('readonly');
  assert.match(getEl('lbl-f-mode-hint').textContent, /Codex CLI: .*GPT-5\.4 \(Medium\)/);

  // When probe config.toml is empty too, shows Follow Codex config.toml cleanly in 3 locales
  probeReply = { ...probeReply, config: { model: '', model_reasoning_effort: '' }, models: [] };
  await ctx.ui.loadCodexProbe(true);
  for (const [loc, expectedSub] of [
    ['zh-CN', '跟随 Codex config.toml'],
    ['en', 'Follow Codex config.toml'],
    ['zh-TW', '跟隨 Codex config.toml'],
  ]) {
    ctx.ui.setLocale(loc);
    ctx.ui.setDispatchThreadMode('readonly');
    assert.ok(
      getEl('lbl-f-mode-hint').textContent.includes(expectedSub),
      `Expected +New Codex readonly hint for ${loc} to include "${expectedSub}", got: ${getEl('lbl-f-mode-hint').textContent}`,
    );
  }

  // 7. Bottom Codex runtime card save omits defaultEngines/modeModels, and reset sends section="codex_runtime"
  posted.length = 0;
  getEl('set-codex-binary').value = 'D:/tools/codex.exe';
  ctx.ui.setCodexDraftSandbox('danger-full-access');
  await ctx.ui.submitCodexSettingsSave(false);
  assert.deepEqual(posted[0].payload.codex, {
    worktreeSandboxMode: 'danger-full-access',
    binaryPath: 'D:/tools/codex.exe',
  });
  await ctx.ui.submitCodexSettingsSave(true);
  assert.equal(posted[1].payload.section, 'codex_runtime');
  assert.equal(posted[1].payload.reset, true);

  // 8. Project scope renders Follow Global options when inheriting global model, and switches to model default when explicit model is selected (P2-1)
  probeReply = {
    ...probeReply,
    models: [
      {
        slug: 'gpt-5.3-codex',
        displayName: 'GPT-5.3 Codex',
        defaultReasoningLevel: 'medium',
        supportedReasoningLevels: [{ effort: 'minimal' }, { effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      },
      {
        slug: 'gpt-5.4',
        displayName: 'GPT-5.4',
        defaultReasoningLevel: 'medium',
        supportedReasoningLevels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
      },
    ],
  };
  await ctx.ui.loadCodexProbe(true);
  ctx.ui.setLocale('zh-CN');
  ctx.ui.setScope('project');
  ctx.ui.renderSettingsScreen(true);
  assert.equal(getEl('set-worktree-engine').value, '');
  assert.ok(getEl('set-worktree-engine').options[0].textContent.includes('Codex CLI'));
  assert.equal(getEl('set-worktree-model').value, '');
  assert.ok(getEl('set-worktree-model').options[0].textContent.includes('GPT-5.3 Codex'));
  assert.ok(
    getEl('set-worktree-tier').options[0].textContent.includes('跟随全局'),
    'P2-1: Empty project model (following global) must show Follow Global on empty effort option',
  );

  // Explicit project model override must switch empty effort option to model default (Auto), NOT Follow Global
  getEl('set-worktree-model').value = 'gpt-5.4';
  ctx.ui.onSettingsRowModelChange('worktree');
  assert.equal(getEl('set-worktree-tier').value, '');
  assert.equal(
    getEl('set-worktree-tier').options[0].textContent,
    '自动（按模型默认）',
    'P2-1: Explicit project Codex model override must use model-default label on empty effort option',
  );
  assert.ok(
    getEl('desc-set-worktree').textContent.includes('自动（按模型默认）'),
    'P2-1: Row hint for explicit project model + empty effort must reflect model default rather than global effort',
  );
});

test('Issue #30 P2-2: resetScopeOnWorkspaceChange and cross-project resetScopeOnConversationChange clear project settings drafts & dirty flags without affecting intra-project switches', () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const setStart = appJs.indexOf('function getCurrentEffectiveSettings(');
  const setEnd = appJs.indexOf('async function loadSettingsData(', setStart);
  assert.notEqual(setStart, -1);
  assert.notEqual(setEnd, -1);

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeFakeElement(id));
    return elements.get(id);
  };
  const ctx = {
    Date,
    Math,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    Promise,
    document: { getElementById: getEl, activeElement: null },
    esc: (s) => String(s || ''),
  };

  vm.runInNewContext(
    `
    let workspace = '/repo-a';
    let scopeEpoch = 0;
    let lastSnapScopeEpoch = 0;
    let hostProjectId = 'p-a';
    let manualPopoutConvId = '';
    let lastBoardKey = 'k';
    let archivedFilterMode = 'all';
    const syncArchivedFilterBar = () => {};
    let lastHasGitRepo = true;
    const threadOpenState = new Map();
    const expandedCustomDecisionIds = new Set();
    const decisionCustomDrafts = new Map();
    const decisionImeComposingIds = new Set();
    let deferredDecisionsList = null;
    let lastDecisionsRenderKey = '';
    const expandedUserMsgIds = new Set();
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const pendingModelByThread = new Map();
    let cachedArchivedThreads = [];
    let cachedArchivedScopeKey = '';
    let cachedArchivedDigest = '';
    let cachedArchivedLoaded = false;
    let lastArchivedRenderKey = '';
    let lastLibWtRenderKey = '';
    const cancelingThreadIds = new Set();
    const resetSlashComposerState = () => {};
    let openThreadId = '';
    const closeThreadDrawer = () => {};
    let activeModalCtx = null;
    const closePtModal = () => {};
    const clearToast = () => {};
    let eventHostConvId = '';
    let lastSdkConvId = '';
    let lastHostConvId = 'conv-a';
    const getHostConvId = () => 'conv-a';
    const readRawSidecarConvId = () => '';
    let lastSnap = {
      coordinator: { conversationId: 'conv-coord-a' },
      threads: [{ conversationId: 'conv-worker-a' }],
    };
    let lastRenderedItems = [];
    let threadRefreshInFlight = false;
    const refreshOpenThread = () => {};

    let settingsDirtyByUser = false;
    let wdDirtyByUser = false;
    let codexDirtyByUser = false;
    let settingsScope = 'project';
    let settingsScreenOpen = true;
    let loadedSettingsData = null;
    let activeScopeKey = '/repo-a';
    let dispatchThreadMode = 'worktree';
    let selectableModels = [];
    let settingsWorktreeGroups = [];
    let settingsReadOnlyGroups = [];
    let settingsReviewGroups = [];
    let dispatchModelGroups = [];
    const L = () => ({ settingsInheritOption: 'Inherit', settingsInheritShort: 'Inherit' });
    const getModelByIdFromCatalog = () => null;
    const formatModelDisplay = (s) => String(s || '');
    const sanitizeModelDisplayText = (s) => String(s || '');
    const buildModelFamilyGroups = () => [];
    const resolveModelFamilySelection = (_v, g) => ({ groups: g, groupKey: '', group: null, value: '' });

    ${appJs.slice(setStart, setEnd)}
    ${extractBalancedFn(appJs, 'resetScopeOnWorkspaceChange')}
    ${extractBalancedFn(appJs, 'resetScopeOnConversationChange')}

    this.api = {
      markDirty: () => {
        settingsDirtyByUser = true;
        wdDirtyByUser = true;
        codexDirtyByUser = true;
        getSettingsRowDraft('project', 'worktree').engine = 'codex';
        getSettingsRowDraft('project', 'worktree').codexModel = 'gpt-5.4';
        getSettingsRowDraft('global', 'worktree').codexModel = 'gpt-5.3-codex';
      },
      getState: () => ({
        settingsDirtyByUser,
        wdDirtyByUser,
        codexDirtyByUser,
        projDraftModel: getSettingsRowDraft('project', 'worktree').codexModel,
        globalDraftModel: getSettingsRowDraft('global', 'worktree').codexModel,
      }),
      setWorkspace: (w) => { workspace = w; },
      resetScopeOnWorkspaceChange,
      resetScopeOnConversationChange,
    };
    `,
    ctx,
  );

  // 1. Workspace change clears all settings dirty flags & project row drafts while preserving global drafts
  ctx.api.markDirty();
  assert.equal(ctx.api.resetScopeOnWorkspaceChange('/repo-b'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.api.getState())), {
    settingsDirtyByUser: false,
    wdDirtyByUser: false,
    codexDirtyByUser: false,
    projDraftModel: null,
    globalDraftModel: 'gpt-5.3-codex',
  });

  // 2. Intra-project conversation switch (belongsToCurrentBoard=true) without workspace preserves project drafts
  ctx.api.setWorkspace('');
  ctx.api.markDirty();
  ctx.api.resetScopeOnConversationChange('conv-worker-a');
  assert.equal(ctx.api.getState().settingsDirtyByUser, true);
  assert.equal(ctx.api.getState().projDraftModel, 'gpt-5.4');

  // 3. Cross-project conversation switch (belongsToCurrentBoard=false) clears dirty flags & project drafts
  ctx.api.resetScopeOnConversationChange('conv-other-project');
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.api.getState())), {
    settingsDirtyByUser: false,
    wdDirtyByUser: false,
    codexDirtyByUser: false,
    projDraftModel: null,
    globalDraftModel: 'gpt-5.3-codex',
  });
});

test('Issue #31 G1/G5/G6/G7/G9: static header/CSS contracts + running guard, zero draft loss, persistent toast, trace diffs/exits, empty-effort match, and Codex slash filtering', async () => {
  const html = readFileSync(INDEX_HTML_PATH, 'utf8');
  const css = readFileSync(THEME_CSS_PATH, 'utf8');
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const mainMjs = readFileSync(MAIN_MJS_PATH, 'utf8');
  const pluginJson = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8'));

  // Version & layout boundaries (#30 / release discipline)
  assert.match(mainMjs, /const SERVER_API_REVISION = 18;/);
  assert.match(pluginJson.version, /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/);
  for (const [label, src] of [
    ['index.html', html],
    ['theme.css', css],
    ['app.js', appJs],
    ['main.mjs', mainMjs],
  ]) {
    assert.equal(src.includes('\u00b7'), false, `${label} must contain zero U+00B7 middle dots`);
  }

  // G9 & G5 & G6 & G7 HTML/CSS anchors (including light theme & <= 320px responsive)
  assert.match(html, /id="chat-sandbox-badge"/);
  assert.match(html, /id="btn-copy-codex-resume"/);
  assert.match(css, /\.o2-err-badge\s*\{/);
  assert.match(css, /\.pt-trace-diff\s*\{/);
  assert.match(css, /:root\[data-theme="light"\]\s+\.pt-trace-diff/);
  assert.match(css, /\.pt-exit-badge\s*\{/);
  assert.match(css, /@media\s*\(max-width:\s*320px\)/);

  const elements = new Map();
  const makeEl = (id, tag = 'div') => {
    const classSet = new Set();
    const listeners = new Map();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      hidden: false,
      disabled: false,
      value: '',
      placeholder: '',
      textContent: '',
      innerHTML: '',
      title: '',
      scrollTop: 0,
      scrollHeight: 200,
      dataset: {},
      children: [],
      parentNode: null,
      attrs: {},
      classList: {
        add: (...names) => names.forEach((n) => classSet.add(n)),
        remove: (...names) => names.forEach((n) => classSet.delete(n)),
        toggle: (n, force) => {
          const next = force === undefined ? !classSet.has(n) : Boolean(force);
          if (next) classSet.add(n);
          else classSet.delete(n);
          return next;
        },
        contains: (n) => classSet.has(n),
      },
      setAttribute: (k, v) => {
        el.attrs[k] = String(v);
      },
      getAttribute: (k) => el.attrs[k] ?? null,
      removeAttribute: (k) => {
        delete el.attrs[k];
      },
      appendChild: (c) => {
        c.parentNode = el;
        el.children.push(c);
        return c;
      },
      removeChild: (c) => {
        const idx = el.children.indexOf(c);
        if (idx >= 0) el.children.splice(idx, 1);
        c.parentNode = null;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      focus: () => {},
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatchEvent: (evName) => {
        const list = listeners.get(evName) || [];
        for (const fn of list) fn({ currentTarget: el, target: el });
      },
    };
    Object.defineProperty(el, 'className', {
      get: () => [...classSet].join(' '),
      set: (val) => {
        classSet.clear();
        String(val || '')
          .split(/\s+/)
          .filter(Boolean)
          .forEach((c) => classSet.add(c));
      },
    });
    elements.set(id, el);
    return el;
  };
  const getEl = (id) => {
    if (!elements.has(id)) makeEl(id);
    return elements.get(id);
  };
  for (const id of [
    'board-screen',
    'board-body',
    'thread-screen',
    'settings-screen',
    'other-running-badge',
    'chat-tid',
    'chat-title-text',
    'chat-engine-badge',
    'chat-sandbox-badge',
    'btn-copy-codex-resume',
    'btn-popout-cur',
    'chat-status-dot',
    'btn-archive-cur',
    'btn-clean-wt-cur',
    'composer-meta',
    'composer-model-banner',
    'chat-input',
    'btn-send',
    'chat-stream',
    'live-bar',
    'pt-slash-menu',
    'pt-model-menu',
    'toast',
    'thread-toast',
    'thread-toast-bar',
    'thread-toast-detail',
    'thread-toast-detail-msg',
    'thread-toast-detail-copy',
    'thread-toast-detail-close',
  ]) {
    makeEl(id, id === 'chat-input' ? 'textarea' : id.startsWith('btn-') ? 'button' : 'div');
  }

  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =');
  const msStart = appJs.indexOf('function matchesLiveThreadModel(');
  const msEnd = appJs.indexOf('function renderThreadHeader(');
  const toastStart = appJs.indexOf('function renderBoardToast(');
  const toastEnd = appJs.indexOf('function showArchiveResultToast(');

  const apiCalls = [];
  let nextSendRes = async () => ({ ok: true, action: 'send', serverInfo: { apiRevision: 16 } });
  let probePrewarmCalls = 0;
  const copiedTexts = [];
  const headerClickBindStart = appJs.indexOf("const btnCopyCodexResume = document.getElementById('btn-copy-codex-resume');");
  const headerClickBindEnd = appJs.indexOf("document.getElementById('btn-archive-cur')", headerClickBindStart);

  const ctx = {
    document: {
      documentElement: { lang: 'en', dataset: {} },
      getElementById: (id) => getEl(id),
      createElement: (tag) => makeEl(`dyn-${Math.random()}`, tag),
    },
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Promise,
    String,
    Number,
    Boolean,
    Object,
    RegExp,
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    fmtWorkedDuration: (sec) => `${sec}s`,
    lowerFirst: (s) => (s ? s[0].toLowerCase() + s.slice(1) : ''),
    renderFilePillHtml: (label, uri) => `<a class="file-pill" href="${uri}">${label}</a>`,
    normalizeActivityText: (s) => String(s || ''),
    renderInlineMd: (s) => String(s || ''),
    relTime: () => '1m ago',
    cleanGoalSnippet: (th) => th.title || '',
    renderSegmentedMbar: () => '',
    renderThreadUsageRow: () => '',
    formatModelDisplay: (s) => String(s || 'Codex'),
    sanitizeModelDisplayText: (s) => String(s || '').trim(),
    renderMarkdown: (s) => String(s || ''),
    renderSkeletonLoader: () => '<div class="skel"></div>',
    abortOpenThreadRequest: () => {},
    closeModelMenu: () => {},
    resetSlashComposerState: () => {},
    updateCoordinatorControls: () => {},
    autoResizeInput: () => {},
    supportsThreadCancel: () => true,
    supportsSlashCommands: () => true,
    loadSlashCatalog: () => {},
    filterAndSortSlashCommands: (skills = [], hosts = [], q = '') => {
      const ql = String(q || '').toLowerCase();
      const s = skills.filter((x) => String(x.name || '').toLowerCase().includes(ql));
      const h = hosts.filter((x) => String(x.name || '').toLowerCase().includes(ql));
      return { skills: s, hostCommands: h, flat: [...s, ...h] };
    },
    scrollActiveSlashOptionIntoView: () => {},
    getActiveMainWorkerConvId: () => '',
    isThreadCardOpen: () => false,
    formatToolLabel: (cat, t) => `${cat}:${t}`,
    detectHostCommandTrigger: () => null,
    showHostCommandBanner: () => {},
    clearHostCommandBanner: () => {},
    loadCodexProbe: async (force) => {
      probePrewarmCalls += 1;
      return { force };
    },
    copyText: (txt, lbl) => {
      copiedTexts.push({ txt, lbl });
    },
    refreshOpenThread: async () => {},
    buildScopePayload: (extra = {}) => ({ workspacePath: 'C:/repo', ...extra }),
    postApi: async (url, getUrl, payload, opts) => {
      apiCalls.push({ url, payload, opts });
      return nextSendRes(url, payload, opts);
    },
  };

  vm.runInNewContext(
    `
    const SAFE_CODEX_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
    ${appJs.slice(i18nStart, i18nEnd)}
    const ICONS = { chevronRight: '>', chevronDown: 'v', check: 'ok', plus: '+', copy: 'cp', arrowUp: '^', folder: 'fd', rowSpinner: 'sp', doneCheck: 'dn', archCheck: 'ar', waitAlert: '!', popout: 'po', close: 'x' };
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    let boardScrollTop = 0;
    let scopeEpoch = 1;
    let openThreadId = '';
    let openThreadObj = null;
    let openThreadEpochRetryCount = 0;
    let lastThreadStamp = '';
    let lastRenderedItems = null;
    let briefExpanded = false;
    let settingsScreenOpen = false;
    let lastCodexProbe = null;
    let lastSnap = { threads: [] };
    let cachedThreads = [];
    let cachedArchivedThreads = [];
    let sendFollowUpInFlight = false;
    let modelMenuOpen = false;
    let slashMenuOpen = false;
    let slashMenuQuery = '';
    let slashMenuActiveIndex = 0;
    let slashMenuFilteredItems = [];
    let activeSlashSkill = null;
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const expandedUserMsgIds = new Set();
    const cancelingThreadIds = new Set();
    const pendingModelByThread = new Map();
    const slashCatalogState = { loading: false, loadedAt: 100, scopeKey: 'k', skills: [], hostCommands: [], error: '' };
    const boardToastState = { text: '', tone: 'ok', persistent: false, timer: null, expiresAt: 0, remainingMs: 0, hoverPaused: false, detailOpen: false };
    const threadToastState = { text: '', tone: 'ok', persistent: false, timer: null, expiresAt: 0, remainingMs: 0, hoverPaused: false, detailOpen: false };
    const settingsToastState = { text: '', tone: 'ok', timer: null, expiresAt: 0 };
    let toastCopyResetTimer = null;
    let threadToastCopyResetTimer = null;
    const elBoardScreen = document.getElementById('board-screen');
    const elBoardBody = document.getElementById('board-body');
    const elThreadScreen = document.getElementById('thread-screen');
    const elSettingsScreen = document.getElementById('settings-screen');
    const elChatInput = document.getElementById('chat-input');
    const elSendBtn = document.getElementById('btn-send');
    const elChatStream = document.getElementById('chat-stream');
    const elLiveBar = document.getElementById('live-bar');
    const elSlashMenu = document.getElementById('pt-slash-menu');
    const elToast = document.getElementById('toast');
    const elSettingsToast = null;
    const elToastDetail = null;
    const elToastDetailMsg = null;
    const elToastDetailCopy = null;
    const elToastDetailClose = null;
    const elThreadToast = document.getElementById('thread-toast');
    const elThreadToastBar = document.getElementById('thread-toast-bar');
    const elThreadToastDetail = document.getElementById('thread-toast-detail');
    const elThreadToastDetailMsg = document.getElementById('thread-toast-detail-msg');
    const elThreadToastDetailCopy = document.getElementById('thread-toast-detail-copy');
    const elThreadToastDetailClose = document.getElementById('thread-toast-detail-close');
    const elComposerSkillBar = null;
    const renderBoard = () => {};
    const renderModelMenu = () => {};
    const renderComposerSkillBar = () => {};
    const clearActiveSlashSkill = () => { activeSlashSkill = null; };
    const getAuthorizedActiveSkillName = () => activeSlashSkill?.name || '';
    const getEffectiveCatalogForThread = () => [];

    ${appJs.slice(toastStart, toastEnd)}
    ${extractBalancedFn(appJs, 'isCodexThread')}
    ${extractBalancedFn(appJs, 'canOpenThreadInMain')}
    ${extractBalancedFn(appJs, 'syncSendButtonState')}
    ${extractBalancedFn(appJs, 'isSendButtonStopMode')}
    ${extractBalancedFn(appJs, 'optimisticallyMarkThreadIdle')}
    ${extractBalancedFn(appJs, 'computeInlineSubtitleParts')}
    ${extractBalancedFn(appJs, 'computeInlineSubtitle')}
    ${extractBalancedFn(appJs, 'renderInlineSubtitleHtml')}
    ${extractBalancedFn(appJs, 'renderSwarmRow')}
    ${extractBalancedFn(appJs, 'renderO2ThreadCard')}
    ${extractBalancedFn(appJs, 'renderTraceToolInnerHtml')}
    ${extractBalancedFn(appJs, 'renderTraceDiffHtml')}
    ${extractBalancedFn(appJs, 'renderTraceEntriesHtml')}
    ${extractBalancedFn(appJs, 'matchesLiveThreadModel')}
    ${extractBalancedFn(appJs, 'renderThreadHeader')}
    ${extractBalancedFn(appJs, 'openThreadDrawer')}
    ${extractBalancedFn(appJs, 'sendChatFollowUp')}
    ${extractBalancedFn(appJs, 'renderSlashMenu')}
    ${appJs.slice(headerClickBindStart, headerClickBindEnd)}

    this.api = {
      setLocale: (loc) => { curLocale = loc; },
      setCodexProbe: (p) => { lastCodexProbe = p; },
      setSnapThreads: (arr) => { lastSnap = { threads: arr }; cachedThreads = arr; },
      setOpenThread: (th) => { openThreadObj = th; openThreadId = th?.threadId || ''; },
      setActiveSlashSkill: (sk) => { activeSlashSkill = sk; },
      getActiveSlashSkill: () => activeSlashSkill,
      setSlashMenuState: (skills, q = '') => {
        slashMenuOpen = true;
        slashMenuQuery = q;
        slashCatalogState.skills = skills;
        slashCatalogState.hostCommands = [{ kind: 'host_command', name: 'compact', command: '/compact', source: 'host' }];
      },
      syncSendButtonState,
      isSendButtonStopMode,
      sendChatFollowUp,
      flashToast,
      clearExpiredToastOnRecovery,
      getThreadToastState: () => ({ ...threadToastState }),
      optimisticallyMarkThreadIdle,
      renderO2ThreadCard,
      renderSwarmRow,
      renderTraceToolInnerHtml,
      renderTraceEntriesHtml,
      matchesLiveThreadModel,
      renderThreadHeader,
      openThreadDrawer,
      renderSlashMenu,
      getLastSnap: () => lastSnap,
    };
    `,
    ctx,
  );

  // G1: Running Codex blocks follow-up cleanly while keeping Stop usable on empty input
  const runningCodex = {
    threadId: 'pt-codex-run',
    localId: 'thr-190',
    engine: 'codex',
    conversationId: 'codex:pt-codex-run',
    title: 'Running Codex',
    bucket: 'working',
    runState: 'RUN_STATE_RUNNING',
    codex: { sessionId: '019cf001-1111', sandboxMode: 'workspace-write', model: 'gpt-5.3-codex' },
  };
  ctx.api.setOpenThread(runningCodex);
  getEl('chat-input').value = '';
  ctx.api.syncSendButtonState();
  assert.equal(ctx.api.isSendButtonStopMode(), true);
  assert.match(getEl('chat-input').placeholder, /Stop it|running/i);

  getEl('chat-input').value = 'concurrent message';
  ctx.api.syncSendButtonState();
  assert.equal(getEl('btn-send').classList.contains('is-blocked'), true);
  await ctx.api.sendChatFollowUp();
  assert.equal(apiCalls.length, 0, 'Running Codex thread must NOT send /api/thread_send');
  assert.equal(getEl('chat-input').value, 'concurrent message', 'Blocked follow-up must preserve draft');
  assert.equal(ctx.api.getThreadToastState().tone, 'warn');

  // G1: /api/thread_send error (worktree_removed) & network throw preserve draft + skill + persistent toast across polling recovery
  const idleAgy = {
    threadId: 'pt-agy-err',
    conversationId: 'conv-agy-err',
    bucket: 'idle',
    runState: 'RUN_STATE_IDLE',
  };
  ctx.api.setOpenThread(idleAgy);
  ctx.api.setActiveSlashSkill({ kind: 'skill', name: 'my-skill', command: '/my-skill', source: 'project' });
  getEl('chat-input').value = '/my-skill keep this draft on error';
  nextSendRes = async () => ({
    ok: false,
    action: 'send',
    errorCode: 'worktree_removed',
    error: 'Worktree cleaned up',
  });
  await ctx.api.sendChatFollowUp();
  assert.equal(getEl('chat-input').value, '/my-skill keep this draft on error');
  assert.equal(ctx.api.getActiveSlashSkill()?.name, 'my-skill');
  assert.equal(getEl('chat-stream').children.length, 0, 'Failed send must remove temp bubble');
  assert.equal(ctx.api.getThreadToastState().tone, 'err');
  assert.equal(ctx.api.getThreadToastState().persistent, true);
  assert.equal(ctx.api.clearExpiredToastOnRecovery({ prevLiveOk: false }), false, 'Persistent error toast must survive poll recovery');

  nextSendRes = async () => {
    throw new Error('Network disconnected');
  };
  await ctx.api.sendChatFollowUp();
  assert.equal(getEl('chat-input').value, '/my-skill keep this draft on error');
  assert.match(ctx.api.getThreadToastState().text, /Network disconnected/);

  // P1-3: Subsequent successful send must automatically clear sticky thread error toast
  nextSendRes = async () => ({ ok: true, action: 'send', serverInfo: { apiRevision: 16 } });
  await ctx.api.sendChatFollowUp();
  assert.equal(ctx.api.getThreadToastState().text, '', 'Successful follow-up send must clear previous error toast');
  assert.equal(ctx.api.getThreadToastState().persistent, false);

  // G5: Error card state + status badge + refusing optimistic idle demotion
  const errCodex = {
    threadId: 'pt-codex-err',
    localId: 'thr-191',
    engine: 'codex',
    conversationId: 'codex:pt-codex-err',
    title: 'Errored Codex',
    bucket: 'waiting',
    waitingReason: 'error',
    runState: 'RUN_STATE_IDLE',
    codex: { abnormalExit: true, lastError: 'Fatal stack trace line\nDetail 2', sandboxMode: 'danger-full-access' },
  };
  ctx.api.setSnapThreads([errCodex]);
  ctx.api.optimisticallyMarkThreadIdle('pt-codex-err');
  assert.equal(ctx.api.getLastSnap().threads[0].bucket, 'waiting', 'Errored thread must stay out of green idle');
  const errCardHtml = ctx.api.renderO2ThreadCard(errCodex);
  assert.match(errCardHtml, /o2-th error/);
  assert.match(errCardHtml, /o2-err-badge/);
  assert.doesNotMatch(errCardHtml, /act-mark-read/);
  const errSwarmHtml = ctx.api.renderSwarmRow(errCodex);
  assert.match(errSwarmHtml, /is-error/);
  assert.doesNotMatch(errSwarmHtml, /act-mark-read/);

  // G9: Header sandbox badge, copy codex resume state, probe pre-warm, empty effort match, slash filtering
  ctx.api.setCodexProbe(null);
  await ctx.api.openThreadDrawer('pt-codex-err');
  assert.ok(probePrewarmCalls >= 1, 'openThreadDrawer must pre-warm Codex probe for Codex threads');
  assert.equal(getEl('chat-sandbox-badge').hidden, false);
  assert.equal(getEl('chat-sandbox-badge').textContent, 'danger-full-access');
  assert.equal(getEl('chat-sandbox-badge').classList.contains('is-danger'), true);
  assert.equal(getEl('chat-status-dot').className, 'sdot err');
  assert.equal(getEl('btn-copy-codex-resume').hidden, false);
  assert.equal(getEl('btn-copy-codex-resume').disabled, true);

  ctx.api.renderThreadHeader(runningCodex);
  assert.equal(getEl('btn-copy-codex-resume').disabled, false);
  assert.equal(getEl('btn-copy-codex-resume').dataset.sessionId, '019cf001-1111');

  // P1-1: Malicious / injected Codex sessionId must be rejected by both renderThreadHeader and click handler
  const injectedCodex = {
    ...runningCodex,
    codex: { ...runningCodex.codex, sessionId: '019cf001 && powershell -c calc' },
  };
  ctx.api.renderThreadHeader(injectedCodex);
  assert.equal(getEl('btn-copy-codex-resume').disabled, true, 'Injected sessionId must disable copy button');
  assert.equal(getEl('btn-copy-codex-resume').dataset.sessionId, '');
  ctx.api.setOpenThread(injectedCodex);
  copiedTexts.length = 0;
  getEl('btn-copy-codex-resume').dispatchEvent('click');
  assert.equal(copiedTexts.length, 0, 'Click handler must refuse to copy injected sessionId');
  assert.equal(ctx.api.getThreadToastState().tone, 'warn');

  ctx.api.setOpenThread(runningCodex);
  ctx.api.renderThreadHeader(runningCodex);
  getEl('btn-copy-codex-resume').dispatchEvent('click');
  assert.equal(copiedTexts.length, 1);
  assert.equal(copiedTexts[0].txt, 'codex resume 019cf001-1111');

  assert.equal(
    ctx.api.matchesLiveThreadModel(
      { modelId: 'gpt-5.3-codex', reasoningEffort: 'medium', isDefault: true, isCodex: true },
      { engine: 'codex', codex: { model: 'gpt-5.3-codex', reasoningEffort: '' } },
    ),
    true,
    'Empty thread reasoningEffort must match default model effort variant',
  );
  assert.equal(
    ctx.api.matchesLiveThreadModel(
      { modelId: 'gpt-5.3-codex', reasoningEffort: 'xhigh', isDefault: false, isCodex: true },
      { engine: 'codex', codex: { model: 'gpt-5.3-codex', reasoningEffort: '' } },
    ),
    false,
  );
  ctx.api.setCodexProbe({ config: { model: 'gpt-5.4', model_reasoning_effort: 'high' }, models: [] });
  assert.equal(
    ctx.api.matchesLiveThreadModel(
      { modelId: 'gpt-5.4', reasoningEffort: 'high', isDefault: false, isCodex: true },
      { engine: 'codex', codex: { model: 'gpt-5.4', reasoningEffort: '' } },
    ),
    true,
    'Empty thread reasoningEffort must match probe.config.model_reasoning_effort when variant has no isDefault',
  );

  ctx.api.setOpenThread(runningCodex);
  ctx.api.setSlashMenuState([
    { kind: 'skill', name: 'branch-session', command: '/branch-session', source: 'plugin', pluginName: 'agy-powertools' },
    { kind: 'skill', name: 'coord', command: '/coord', source: 'plugin', pluginId: 'apt', pluginName: 'APT' },
    { kind: 'skill', name: 'legacy-coord', command: '/legacy-coord', source: 'plugin', pluginName: 'project-threads' },
    { kind: 'skill', name: 'swarm', command: '/swarm', source: 'builtin' },
    { kind: 'skill', name: 'project-lint', command: '/project-lint', source: 'project' },
  ]);
  ctx.api.renderSlashMenu();
  const slashHtml = getEl('pt-slash-menu').innerHTML;
  assert.match(slashHtml, /\/project-lint/);
  assert.doesNotMatch(slashHtml, /\/branch-session/);
  assert.doesNotMatch(slashHtml, /\/coord/);
  assert.doesNotMatch(slashHtml, /\/swarm/);
  assert.doesNotMatch(slashHtml, /\/compact/);

  // G6 & G7: Trace UI multi-file pills + chip + colored diff + full cmd + exit badge
  const traceHtml = ctx.api.renderTraceEntriesHtml({
    id: 'tr-1',
    entries: [
      {
        kind: 'tool',
        category: 'edit',
        rawTarget: 'a.mjs (+2)',
        files: [
          { shortName: 'a.mjs', path: 'src/a.mjs', fileUri: 'file:///C:/wt/src/a.mjs' },
          { shortName: 'b.mjs', path: 'src/b.mjs', fileUri: 'file:///C:/wt/src/b.mjs' },
          { shortName: 'bad.txt', path: '../bad.txt', fileUri: '' },
        ],
        diffPreview: '@@ -1 +1 @@\n-old\n+new',
        outputPreview: '@@ -1 +1 @@\n-old\n+new',
      },
      {
        kind: 'tool',
        category: 'cmd',
        rawTarget: 'node --test ...',
        detail: 'node --test tests/codex-events.test.mjs tests/codex-lifecycle.test.mjs --very-long-flag',
        outputPreview: '[exit 2]\nFAILED assertion',
        exitCode: 2,
      },
    ],
  });
  assert.match(traceHtml, /href="file:\/\/\/C:\/wt\/src\/a\.mjs"/);
  assert.match(traceHtml, /href="file:\/\/\/C:\/wt\/src\/b\.mjs"/);
  assert.match(traceHtml, /pt-file-chip/);
  assert.match(traceHtml, /pt-trace-diff/);
  assert.match(traceHtml, /diff-add/);
  assert.match(traceHtml, /diff-del/);
  assert.match(traceHtml, /pt-exit-badge/);
  assert.match(traceHtml, /pt-trace-cmd/);
  assert.match(traceHtml, /--very-long-flag/);
});

test('Issue #34 Layer 3 + P1-1/P1-2: loadCodexProbe 60s cache, error non-caching, reqSeq ordering, drawer auto-refresh, and codex_install res.probe reuse', async () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const confirmBindStart = appJs.indexOf("elModalConfirm.addEventListener('click'");
  const confirmBindEnd = appJs.indexOf('function handleChatInputKeydown', confirmBindStart);
  assert.notEqual(confirmBindStart, -1);
  assert.notEqual(confirmBindEnd, -1);

  let fakeNow = 1_700_000_000_000;
  const FakeDate = class extends Date {
    constructor(...args) {
      if (args.length === 0) super(fakeNow);
      else super(...args);
    }
    static now() {
      return fakeNow;
    }
  };

  const runScenario = (includeLoadedAtAndSeqVars) => {
    const elements = new Map();
    const getEl = (id) => {
      if (!elements.has(id)) elements.set(id, makeFakeElement(id));
      return elements.get(id);
    };
    const probeRequests = [];
    let renderSettingsCalls = 0;
    let populateDispatchCalls = 0;
    let nextProbeVersion = 1;
    let customFetchHandler = null;
    let nextPostApiRes = async () => ({
      ok: true,
      effective: { codex: { binaryPath: 'C:/new/codex.cmd', worktreeSandboxMode: 'workspace-write' } },
      settings: { codex: { binaryPath: 'C:/new/codex.cmd' } },
      scopeKey: 'C:/repo',
      serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
    });

    const ctx = {
      Date: FakeDate,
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
      Error,
      RegExp,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      document: { getElementById: (id) => getEl(id) },
      API_READ_TIMEOUT_MS: 8000,
      applyLocale: () => {},
      inspectServerInfo: () => {},
      flashToast: () => {},
      flashCodexToast: () => {},
      clearCodexToast: () => {},
      syncHostConversationScope: async () => true,
      buildScopePayload: (extra = {}) => ({ workspacePath: 'C:/repo', ...extra }),
      populateDispatchModelSelect: () => {
        populateDispatchCalls += 1;
      },
      renderSettingsScreen: () => {
        renderSettingsCalls += 1;
      },
      renderCodexSettingsCard: () => {},
      syncCodexSandboxButtons: () => {},
      syncModalConfirmButton: () => {},
      closePtModal: () => {
        getEl('pt-modal-backdrop').hidden = true;
      },
      getCurrentEffectiveSettings: () => ({ codex: { binaryPath: 'C:/old/codex.cmd' } }),
      isCodexThread: () => false,
      renderModelMenu: () => {},
      loadSelectableModels: () => {},
      loadSettingsData: () => {},
      fetchJsonWithTimeout: async (url) => {
        probeRequests.push(url);
        if (typeof customFetchHandler === 'function') {
          return customFetchHandler(url);
        }
        const ver = `0.172.${nextProbeVersion++}`;
        return {
          data: {
            ok: true,
            installed: true,
            version: ver,
            loginStatus: { loggedIn: true },
            models: [],
            config: {},
            locale: 'en',
            serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
          },
        };
      },
      postApi: async (postUrl, getUrl, payload) => nextPostApiRes(postUrl, payload),
    };

    vm.runInNewContext(
      `
      ${appJs.slice(i18nStart, i18nEnd)}
      let curLocale = 'en';
      const L = () => I18N[curLocale] || I18N.en;
      let serverCapabilities = new Set(['codex_engine']);
      let lastCodexProbe = null;
      ${includeLoadedAtAndSeqVars ? 'let codexProbeLoadedAt = 0; let codexProbeReqSeq = 0;' : ''}
      let codexProbeLoading = false;
      let codexProbeInFlight = null;
      let codexSaving = false;
      let codexInstallInFlight = false;
      let codexDirtyByUser = false;
      let codexDraftSandbox = 'workspace-write';
      let settingsScreenOpen = true;
      let settingsScope = 'global';
      let activeScopeKey = 'C:/repo';
      let loadedSettingsData = { scopeKey: 'C:/repo', effective: { codex: { binaryPath: 'C:/old/codex.cmd' } } };
      let modelMenuOpen = false;
      let openThreadObj = null;
      let activeModalCtx = null;
      let currentTab = 'threads';
      let dispatchEngineOverride = '';

      const elDrawer = document.getElementById('dispatch-drawer');
      const elNewBtn = document.getElementById('btn-new-thread');
      const elModalBackdrop = document.getElementById('pt-modal-backdrop');
      const elModalTitle = document.getElementById('pt-modal-title');
      const elModalThread = document.getElementById('pt-modal-thread');
      const elModalWtInfo = document.getElementById('pt-modal-wt-info');
      const elModalRebindBox = document.getElementById('pt-modal-rebind-box');
      const elModalCodexCopyRow = document.getElementById('pt-modal-codex-copy-row');
      const elModalCodexCmd = document.getElementById('pt-modal-codex-cmd');
      const elModalWarn = document.getElementById('pt-modal-warn');
      const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
      const elModalBranchRow = document.getElementById('pt-modal-branch-row');
      const elModalForceRow = document.getElementById('pt-modal-force-row');
      const elModalErr = document.getElementById('pt-modal-err');
      const elModalConfirm = document.getElementById('pt-modal-confirm');
      const elModalCancel = document.getElementById('pt-modal-cancel');
      const elModalClose = document.getElementById('pt-modal-close');
      const elModalRemoveWt = document.getElementById('pt-modal-remove-wt');
      const elModalDelBranch = document.getElementById('pt-modal-del-branch');
      const elModalForceWt = document.getElementById('pt-modal-force-wt');
      const elModalRebindInput = document.getElementById('pt-modal-rebind-input');
      const elModalRebindSelect = document.getElementById('pt-modal-rebind-select');
      const elSetCodexBinary = document.getElementById('set-codex-binary');
      const elBtnCodexSave = document.getElementById('btn-codex-save');
      const elBtnCodexReset = document.getElementById('btn-codex-reset');
      const elCodexSettingsErr = document.getElementById('codex-settings-err');

      ${extractBalancedFn(appJs, 'supportsCodexEngine')}
      ${extractBalancedFn(appJs, 'setDispatchEngine')}
      ${extractBalancedFn(appJs, 'setDrawerOpen')}
      ${extractBalancedFn(appJs, 'loadCodexProbe')}
      ${extractBalancedFn(appJs, 'submitCodexSettingsSave')}
      ${appJs.slice(confirmBindStart, confirmBindEnd)}

      this.api = {
        loadCodexProbe,
        setDispatchEngine,
        setDrawerOpen,
        submitCodexSettingsSave,
        getLastProbe: () => lastCodexProbe,
        isProbeLoading: () => codexProbeLoading,
        getLoadedAt: () => (typeof codexProbeLoadedAt !== 'undefined' ? codexProbeLoadedAt : -1),
        setModalCodexInstall: () => {
          activeModalCtx = { mode: 'codex_install', busy: false, triggerBtn: null };
        },
        clickModalConfirm: () => elModalConfirm.dispatchEvent('click'),
      };
      `,
      ctx,
    );
    return {
      ctx,
      getEl,
      probeRequests,
      getRenderSettingsCalls: () => renderSettingsCalls,
      getPopulateDispatchCalls: () => populateDispatchCalls,
      setCustomFetchHandler: (fn) => {
        customFetchHandler = fn;
      },
      setNextPostApiRes: (fn) => {
        nextPostApiRes = fn;
      },
    };
  };

  // 1. VM slice compatibility without codexProbeLoadedAt / codexProbeReqSeq declared
  const compatVm = runScenario(false);
  const compatRes = await compatVm.ctx.api.loadCodexProbe(false);
  assert.equal(compatRes.version, '0.172.1');
  assert.equal(compatVm.ctx.api.getLoadedAt(), -1);
  assert.equal(compatVm.probeRequests.length, 1);

  // 2. Full 60s frontend caching + forceRefresh + drawer auto-refresh after expiry + binaryPath save + codex_install P1-2
  const vmEnv = runScenario(true);
  const p1 = await vmEnv.ctx.api.loadCodexProbe(false);
  assert.equal(p1.version, '0.172.1');
  assert.equal(vmEnv.probeRequests.length, 1);
  assert.equal(vmEnv.ctx.api.getLoadedAt(), fakeNow);

  // Within 60s (+20s): reuses cache and redraws UI without fetching /api/codex_probe; setDrawerOpen/setDispatchEngine also reuse cache
  fakeNow += 20_000;
  const prevRenders = vmEnv.getRenderSettingsCalls();
  const prevPopulates = vmEnv.getPopulateDispatchCalls();
  const p2 = await vmEnv.ctx.api.loadCodexProbe(false);
  assert.equal(p2.version, '0.172.1');
  assert.equal(vmEnv.probeRequests.length, 1, 'Repeated loadCodexProbe(false) within 60s must reuse cache');
  assert.equal(vmEnv.getRenderSettingsCalls(), prevRenders + 1);
  assert.equal(vmEnv.getPopulateDispatchCalls(), prevPopulates + 1);
  vmEnv.ctx.api.setDrawerOpen(true);
  vmEnv.ctx.api.setDispatchEngine('codex');
  assert.equal(vmEnv.probeRequests.length, 1, 'setDrawerOpen/setDispatchEngine within 60s must reuse cache');

  // Explicit forceRefresh=true within 60s penetrates cache and updates timestamp
  fakeNow += 5_000;
  const p3 = await vmEnv.ctx.api.loadCodexProbe(true);
  assert.equal(p3.version, '0.172.2');
  assert.equal(vmEnv.probeRequests.length, 2);
  assert.equal(vmEnv.probeRequests[1], '/api/codex_probe?refresh=1');
  assert.equal(vmEnv.ctx.api.getLoadedAt(), fakeNow);

  // After >= 60s (+61s): cache expires; reopening drawer (setDrawerOpen(true)) automatically refreshes without !lastCodexProbe gate
  fakeNow += 61_000;
  vmEnv.ctx.api.setDrawerOpen(true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(vmEnv.probeRequests.length, 3, 'P1-1: setDrawerOpen(true) after 60s TTL must automatically refresh probe');
  assert.equal(vmEnv.probeRequests[2], '/api/codex_probe');
  assert.equal(vmEnv.ctx.api.getLastProbe().version, '0.172.3');
  assert.equal(vmEnv.ctx.api.getLoadedAt(), fakeNow);

  // Saving changed Codex binaryPath triggers loadCodexProbe(true) & updates timestamp
  fakeNow += 1_000;
  vmEnv.getEl('set-codex-binary').value = 'C:/new/codex.cmd';
  await vmEnv.ctx.api.submitCodexSettingsSave(false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(vmEnv.probeRequests.length, 4);
  assert.equal(vmEnv.probeRequests[3], '/api/codex_probe?refresh=1');
  assert.equal(vmEnv.ctx.api.getLoadedAt(), fakeNow);

  // P1-2: One-click install with res.probe & staleConfiguredPath must NOT trigger redundant loadCodexProbe(true) or overwrite installed:true
  fakeNow += 2_000;
  vmEnv.setCustomFetchHandler(async () => ({
    data: {
      ok: true,
      installed: false,
      version: '',
      loginStatus: { loggedIn: false },
      models: [],
      config: {},
      locale: 'en',
      serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
    },
  }));
  vmEnv.setNextPostApiRes(async () => ({
    ok: true,
    action: 'codex_install',
    npmAvailable: true,
    installed: true,
    needsLogin: false,
    staleConfiguredPath: 'C:/stale/codex.exe',
    probe: { ok: true, installed: true, version: '0.172.4-pre', loginStatus: { loggedIn: true }, models: [] },
    serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
  }));
  vmEnv.ctx.api.setModalCodexInstall();
  await vmEnv.ctx.api.clickModalConfirm();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(vmEnv.probeRequests.length, 4, 'P1-2: codex_install returning res.probe must NOT double-probe /api/codex_probe');
  assert.equal(vmEnv.ctx.api.getLastProbe().installed, true, 'P1-2: staleConfiguredPath probe must NOT be overwritten to installed:false');
  assert.equal(vmEnv.ctx.api.getLastProbe().version, '0.172.4-pre');
  assert.equal(vmEnv.ctx.api.getLoadedAt(), fakeNow);

  // P1-2 fallback: When codex_install succeeds WITHOUT res.probe, falls back to loadCodexProbe(true)
  fakeNow += 1_000;
  vmEnv.setCustomFetchHandler(null);
  vmEnv.setNextPostApiRes(async () => ({
    ok: true,
    action: 'codex_install',
    npmAvailable: true,
    installed: true,
    needsLogin: true,
    probe: null,
    serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
  }));
  vmEnv.ctx.api.setModalCodexInstall();
  await vmEnv.ctx.api.clickModalConfirm();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(vmEnv.probeRequests.length, 5, 'codex_install without res.probe must fall back to loadCodexProbe(true)');
  assert.equal(vmEnv.probeRequests[4], '/api/codex_probe?refresh=1');
  assert.equal(vmEnv.ctx.api.getLoadedAt(), fakeNow);

  // 3. P1-1: Error responses (ok:false / probeError / loginStatus.error) must NOT write codexProbeLoadedAt or hit 60s cache
  const errVm = runScenario(true);
  errVm.setCustomFetchHandler(async () => ({
    data: {
      ok: false,
      installed: false,
      probeError: 'probe crashed',
      loginStatus: { loggedIn: false, error: '' },
      serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
    },
  }));
  await errVm.ctx.api.loadCodexProbe(false);
  assert.equal(errVm.probeRequests.length, 1);
  assert.equal(errVm.ctx.api.getLoadedAt(), 0, 'P1-1: ok:false / probeError must NOT set codexProbeLoadedAt');

  errVm.setCustomFetchHandler(async () => ({
    data: {
      ok: true,
      installed: true,
      version: '0.172.0',
      probeError: '',
      loginStatus: { loggedIn: false, error: 'login status timed out' },
      serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
    },
  }));
  await errVm.ctx.api.loadCodexProbe(false);
  assert.equal(errVm.probeRequests.length, 2, 'P1-1: prior error response must NOT block immediate retry within 60s');
  assert.equal(errVm.ctx.api.getLoadedAt(), 0, 'P1-1: loginStatus.error must NOT set codexProbeLoadedAt');

  errVm.setCustomFetchHandler(null);
  await errVm.ctx.api.loadCodexProbe(false);
  assert.equal(errVm.probeRequests.length, 3);
  assert.equal(errVm.ctx.api.getLoadedAt(), fakeNow);

  // 4. P1-1: Out-of-order codexProbeReqSeq prevents slow earlier request from overwriting newer forceRefresh response
  const seqVm = runScenario(true);
  let resolveSlowReq1 = null;
  let resolveFastReq2 = null;
  seqVm.setCustomFetchHandler((url) => {
    if (!url.includes('refresh=1')) {
      return new Promise((r) => {
        resolveSlowReq1 = () =>
          r({
            data: {
              ok: true,
              installed: true,
              version: '0.172.stale',
              loginStatus: { loggedIn: false },
              models: [],
              serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
            },
          });
      });
    }
    return new Promise((r) => {
      resolveFastReq2 = () =>
        r({
          data: {
            ok: true,
            installed: true,
            version: '0.172.fresh',
            loginStatus: { loggedIn: true },
            models: [],
            serverInfo: { apiRevision: 16, capabilities: ['codex_engine'] },
          },
        });
    });
  });

  const slowPromise = seqVm.ctx.api.loadCodexProbe(false);
  const fastPromise = seqVm.ctx.api.loadCodexProbe(true);
  fakeNow += 500;
  resolveFastReq2();
  await fastPromise;
  assert.equal(seqVm.ctx.api.getLastProbe().version, '0.172.fresh');
  const freshLoadedAt = seqVm.ctx.api.getLoadedAt();
  assert.equal(freshLoadedAt, fakeNow);
  assert.equal(seqVm.ctx.api.isProbeLoading(), false);

  fakeNow += 500;
  resolveSlowReq1();
  await slowPromise;
  assert.equal(seqVm.ctx.api.getLastProbe().version, '0.172.fresh', 'P1-1: stale out-of-order probe must NOT overwrite newer probe');
  assert.equal(seqVm.ctx.api.getLoadedAt(), freshLoadedAt, 'P1-1: stale out-of-order probe must NOT overwrite codexProbeLoadedAt');
});

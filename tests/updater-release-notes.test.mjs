import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  canonicalizeGithubRepoSlug,
  checkPluginUpdate,
  getPluginUpdateStatus,
  parseBilingualReleaseNotes,
  parseGithubRepoSlug,
  resetUpdateCache,
  sanitizeGithubReleaseUrl,
} from '../lib/updater.mjs';

function createTempEnv(t, prefix = 'pt-relnotes-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = ['ANTIGRAVITY_GEMINI_DIR', 'ANTIGRAVITY_APP_DATA_DIR'];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  resetUpdateCache();

  t.after(() => {
    resetUpdateCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp lock
    }
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeManifest(dir, version, extra = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'plugin.json'),
    `${JSON.stringify(
      {
        name: 'apt',
        displayName: 'APT',
        version,
        repository: 'https://github.com/agy-plugins/APT',
        ...extra,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

function createGithubBackedGitFixture(
  tempRoot,
  {
    mainVersion = '2.0.1',
    localVersion = '2.0.0',
    devVersion = '2.1.0-rc.1',
    tagDevHead = true,
    remoteUrl = 'https://github.com/agy-plugins/APT.git',
  } = {},
) {
  const bareRepo = join(tempRoot, 'origin.git');
  const upstreamWork = join(tempRoot, 'upstream-work');
  const pluginClone = join(tempRoot, 'plugin-clone');

  mkdirSync(bareRepo, { recursive: true });
  git(['init', '--bare', '-b', 'main'], bareRepo);

  mkdirSync(upstreamWork, { recursive: true });
  git(['init', '-b', 'main'], upstreamWork);
  git(['config', 'user.email', 'test@example.com'], upstreamWork);
  git(['config', 'user.name', 'Test Author'], upstreamWork);
  git(['remote', 'add', 'origin', bareRepo], upstreamWork);

  writeManifest(upstreamWork, localVersion);
  writeFileSync(join(upstreamWork, 'README.md'), `# APT v${localVersion}\n`, 'utf8');
  git(['add', '.'], upstreamWork);
  git(['commit', '-m', `chore(release): v${localVersion}`], upstreamWork);
  git(['tag', `v${localVersion}`], upstreamWork);
  git(['push', '-u', 'origin', 'main', '--tags'], upstreamWork);

  git(['clone', '--branch', 'main', bareRepo, pluginClone], tempRoot);
  git(['config', 'user.email', 'local@example.com'], pluginClone);
  git(['config', 'user.name', 'Local User'], pluginClone);

  // Advance upstream main to mainVersion when different from localVersion
  if (mainVersion !== localVersion) {
    writeManifest(upstreamWork, mainVersion);
    writeFileSync(join(upstreamWork, 'CHANGELOG.md'), `## ${mainVersion}\n`, 'utf8');
    git(['add', '.'], upstreamWork);
    git(['commit', '-m', `chore(release): v${mainVersion}`], upstreamWork);
    git(['tag', `v${mainVersion}`], upstreamWork);
  }
  git(['tag', '-f', 'stable'], upstreamWork);
  git(['push', 'origin', 'main'], upstreamWork);
  git(['push', 'origin', `v${mainVersion}`], upstreamWork);
  git(['push', 'origin', '--force', 'refs/tags/stable'], upstreamWork);

  // Create dev branch ahead of main
  git(['checkout', '-b', 'dev'], upstreamWork);
  writeManifest(upstreamWork, devVersion);
  writeFileSync(join(upstreamWork, 'DEV_FEATURE.md'), `Preview ${devVersion}\n`, 'utf8');
  git(['add', '.'], upstreamWork);
  git(['commit', '-m', `feat(dev): prepare ${devVersion}`], upstreamWork);
  if (tagDevHead) {
    git(['tag', `v${devVersion}`], upstreamWork);
    git(['push', '-u', 'origin', 'dev', '--tags'], upstreamWork);
  } else {
    if (devVersion !== mainVersion && devVersion !== localVersion) {
      git(['tag', `v${devVersion}`], upstreamWork);
    }
    writeFileSync(join(upstreamWork, 'DEV_EXTRA.md'), 'extra commit\n', 'utf8');
    git(['add', '.'], upstreamWork);
    git(['commit', '-m', 'feat(dev): unreleased dev commit'], upstreamWork);
    git(['push', '-u', 'origin', 'dev', '--tags'], upstreamWork);
  }

  // Fetch refs locally from bare repo, then point origin URL to requested remoteUrl (no network calls)
  git(['fetch', 'origin', '--tags', '--force'], pluginClone);
  git(['remote', 'set-url', 'origin', remoteUrl], pluginClone);

  return { bareRepo, upstreamWork, pluginClone };
}

const SAMPLE_BILINGUAL_BODY = [
  '## Release Notes (English)',
  '',
  '> **Release Summary**: Formal hotfix `v2.0.1` for Coordinator switching.',
  '',
  '### One-Click New Coordinator (#35)',
  '- **New Coordinator**: Creates a fresh project Coordinator in one click.',
  '- **Docs**: See [Guide](https://github.com/agy-plugins/APT).',
  '',
  '---',
  '',
  '## 更新日志（中文）',
  '',
  '> **版本发布说明**：正式热修版 `v2.0.1`，完善总控切换体验。',
  '',
  '### 一键新建总控会话（#35）',
  '- **新建总控**：弹窗内支持一键创建当前项目总控会话。',
  '- **文档**：参见 [说明](https://github.com/agy-plugins/APT)。',
  '',
  '**Full Changelog**: https://github.com/agy-plugins/APT/compare/v2.0.0...v2.0.1',
  '',
].join('\n');

function makeMockElement(id = '') {
  const cls = new Set();
  const attrs = new Map();
  const listeners = new Map();
  return {
    id,
    hidden: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    title: '',
    value: '',
    href: '',
    className: '',
    options: [],
    classList: {
      add: (...names) => names.forEach((n) => cls.add(n)),
      remove: (...names) => names.forEach((n) => cls.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (cls.has(name)) cls.delete(name);
          else cls.add(name);
        } else if (force) {
          cls.add(name);
        } else {
          cls.delete(name);
        }
      },
      contains: (name) => cls.has(name),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute: (k) => {
      attrs.delete(k);
      if (k === 'href') {
        // Mirror DOM attribute removal cleanly
      }
    },
    addEventListener: (evt, fn) => {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
    },
    focus: () => {},
  };
}

function extractNamedFunction(source, fnName) {
  const sig = `function ${fnName}(`;
  const start = source.indexOf(sig);
  assert.notEqual(start, -1, `Missing function ${fnName} in app.js`);
  const braceStart = source.indexOf('{', start);
  assert.notEqual(braceStart, -1, `Missing opening brace for ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && (inSingle || inDouble || inTemplate)) {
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
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

function createReleaseNotesUiVm({ locale = 'en', settingsScreenOpen = true } = {}) {
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8').replace(
    /\r\n/g,
    '\n',
  );
  const constStart = appJs.indexOf('const EXPECTED_SERVER_API_REVISION');
  const constEnd = appJs.indexOf('const params =', constStart);
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const escStart = appJs.indexOf('  const esc = (s) =>');
  const escEnd = appJs.indexOf('  const lowerFirst = (s) =>', escStart);
  const resetStart = appJs.indexOf('  function resetExtraModalBoxes() {');
  const resetEnd = appJs.indexOf('  function closePtModal(', resetStart);
  const mdStart = appJs.indexOf('  // ---------- Rich Markdown');
  const mdEnd = appJs.indexOf('  function bindStreamInteractiveElements(', mdStart);
  const updStart = appJs.indexOf('// ---------- Plugin Version & Update Checker ----------');
  const updEnd = appJs.indexOf('  // ---------- Boot & Reactive Polling ----------', updStart);
  const applyLocaleFn = extractNamedFunction(appJs, 'applyLocale');
  const syncModalConfirmFn = extractNamedFunction(appJs, 'syncModalConfirmButton');
  const openCodexDangerFn = extractNamedFunction(appJs, 'openCodexDangerSandboxModal');
  const openCodexInstallFn = extractNamedFunction(appJs, 'openCodexInstallModal');

  for (const [label, pos] of [
    ['constStart', constStart],
    ['constEnd', constEnd],
    ['i18nStart', i18nStart],
    ['i18nEnd', i18nEnd],
    ['escStart', escStart],
    ['escEnd', escEnd],
    ['resetStart', resetStart],
    ['resetEnd', resetEnd],
    ['mdStart', mdStart],
    ['mdEnd', mdEnd],
    ['updStart', updStart],
    ['updEnd', updEnd],
  ]) {
    assert.notEqual(pos, -1, `Anchor ${label} must exist in sidecars/threads/app.js`);
  }

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeMockElement(id));
    return elements.get(id);
  };
  const bindCalls = [];

  const ctx = {
    console,
    URL,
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
    Map,
    Math,
    JSON,
    doFetch: async () => {
      throw new Error('unexpected network fetch');
    },
    document: {
      documentElement: { lang: locale },
      getElementById: getEl,
      activeElement: null,
    },
    ICONS: { branch: '<svg/>' },
    relTimeAgo: () => '2m ago',
    inspectServerInfo: () => {},
    markStaleBackendMismatch: () => {},
    postApi: async () => ({}),
    fetchJsonWithTimeout: async () => ({ data: {} }),
    bindStreamInteractiveElements: (el) => bindCalls.push(el?.id || ''),
    setLiveStatus: () => {},
    supportsTopicMemory: () => false,
    supportsCodexEngine: () => true,
    supportsDualInstallGuard: () => false,
    supportsMigrationTransitionNotice: () => false,
    flashToast: () => {},
    updateCoordinatorControls: () => {},
    syncSendButtonState: () => {},
    renderSettingsScreen: () => {},
    renderBoard: () => {},
  };

  vm.runInNewContext(
    `
    ${appJs.slice(constStart, constEnd)}
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = ${JSON.stringify(locale)};
    const L = () => I18N[curLocale] || I18N.en;

    let settingsScreenOpen = ${Boolean(settingsScreenOpen)};
    let pluginUpdateState = null;
    let pluginUpdateChecking = false;
    let pluginUpdateApplying = false;
    let pluginUpdateAppliedVersion = '';
    let pluginUpdatePollTimer = null;
    let backendVersionMismatch = null;
    let updateCardError = '';
    let updateStatusTimer = null;
    let updateStatusNotice = { text: '', tone: 'ok' };
    let activeModalCtx = null;
    let codexInstallInFlight = false;
    let lastSnap = null;
    let cachedThreads = [];
    let isLiveOk = true;
    let sortMode = 'recent';
    let memoryActiveView = 'index';
    let openThreadId = '';
    let openThreadObj = null;
    let modelMenuOpen = false;
    let slashMenuOpen = false;
    let lastRenderedItems = null;
    let boardToastState = { text: '', tone: 'ok' };

    const elSettingsScreen = document.getElementById('settings-screen');
    const elChatInput = document.getElementById('chat-input');
    const elBtnMemNewTopic = document.getElementById('btn-mem-new-topic');
    const elBtnMemBackIndex = document.getElementById('btn-mem-back-index');
    const elBtnMemDelTopic = document.getElementById('btn-mem-del-topic');
    const elMemTopicId = document.getElementById('mem-topic-id');
    const elMemTopicTitle = document.getElementById('mem-topic-title');
    const elMemTopicKeywords = document.getElementById('mem-topic-keywords');
    const elMemTopicSummary = document.getElementById('mem-topic-summary');
    const elMemDirtyPill = document.getElementById('mem-dirty-pill');

    const elBtnSettings = document.getElementById('btn-settings');
    const elSettingsUpdateDot = document.getElementById('settings-update-dot');
    const elUpdateCard = document.getElementById('settings-update-card');
    const elUpdateBadge = document.getElementById('update-status-badge');
    const elBtnChannelStable = document.getElementById('btn-channel-stable');
    const elBtnChannelDev = document.getElementById('btn-channel-dev');
    const elBtnUpdateCheck = document.getElementById('btn-update-check');
    const elBtnUpdateApply = document.getElementById('btn-update-apply');
    const elBtnUpdateRelease = document.getElementById('btn-update-release');
    const elUpdateDirtyWarn = document.getElementById('update-dirty-warn');
    const elUpdateNonGitHint = document.getElementById('update-nongit-hint');
    const elUpdateReloadBanner = document.getElementById('update-reload-banner');
    const elUpdateErr = document.getElementById('update-err');
    const elUpdateStatusMsg = document.getElementById('update-status-msg');

    const elModalBackdrop = document.getElementById('pt-modal-backdrop');
    const elModalTitle = document.getElementById('pt-modal-title');
    const elModalClose = document.getElementById('pt-modal-close');
    const elModalThread = document.getElementById('pt-modal-thread');
    const elModalWtInfo = document.getElementById('pt-modal-wt-info');
    const elModalRebindBox = document.getElementById('pt-modal-rebind-box');
    const elModalBatchList = document.getElementById('pt-modal-batch-list');
    const elModalCodexCopyRow = document.getElementById('pt-modal-codex-copy-row');
    const elModalWarn = document.getElementById('pt-modal-warn');
    const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
    const elModalBranchRow = document.getElementById('pt-modal-branch-row');
    const elModalForceRow = document.getElementById('pt-modal-force-row');
    const elModalForceWt = document.getElementById('pt-modal-force-wt');
    const elModalErr = document.getElementById('pt-modal-err');
    const elModalCancel = document.getElementById('pt-modal-cancel');
    const elModalConfirm = document.getElementById('pt-modal-confirm');

    ${appJs.slice(escStart, escEnd)}
    ${appJs.slice(resetStart, resetEnd)}
    ${syncModalConfirmFn}
    ${appJs.slice(mdStart, mdEnd)}
    ${applyLocaleFn}
    ${openCodexDangerFn}
    ${openCodexInstallFn}
    ${appJs.slice(updStart, updEnd)}

    this.api = {
      I18N,
      applyLocale,
      renderUpdateCard,
      openPluginUpdateModal,
      openCodexDangerSandboxModal,
      openCodexInstallModal,
      resetExtraModalBoxes,
      sanitizeGithubReleaseUrl,
      selectLocalizedReleaseNotes,
      setLocale(loc) { curLocale = loc; },
      setUpdateState(st) { pluginUpdateState = st; },
      getActiveModalCtx() { return activeModalCtx; },
    };
    `,
    ctx,
  );

  return { api: ctx.api, getEl, bindCalls };
}

test('parseBilingualReleaseNotes splits 1:1 bilingual notes, handles single-language & empty bodies, and strips Full Changelog', () => {
  // 1. Standard 1:1 bilingual format (CRLF + BOM + Full Changelog)
  const parsedStd = parseBilingualReleaseNotes(`\uFEFF${SAMPLE_BILINGUAL_BODY.replace(/\n/g, '\r\n')}`);
  assert.match(parsedStd.en, /^> \*\*Release Summary\*\*/);
  assert.match(parsedStd.en, /### One-Click New Coordinator \(#35\)/);
  assert.equal(parsedStd.en.includes('Release Notes (English)'), false);
  assert.equal(parsedStd.en.includes('更新日志'), false);
  assert.equal(parsedStd.en.includes('Full Changelog'), false);

  assert.match(parsedStd.zh, /^> \*\*版本发布说明\*\*/);
  assert.match(parsedStd.zh, /### 一键新建总控会话（#35）/);
  assert.equal(parsedStd.zh.includes('更新日志（中文）'), false);
  assert.equal(parsedStd.zh.includes('Release Notes (English)'), false);
  assert.equal(parsedStd.zh.includes('Full Changelog'), false);

  assert.match(parsedStd.full, /One-Click New Coordinator/);
  assert.match(parsedStd.full, /一键新建总控会话/);
  assert.equal(parsedStd.full.includes('Full Changelog'), false);

  // 2. Reversed order (Chinese first, English second) + divider before Full Changelog
  const reversed = [
    '## 更新日志（中文）',
    '',
    '### 修复',
    '- 修复若干已知问题',
    '',
    '---',
    '',
    '## Release Notes (English)',
    '',
    '### Fixes',
    '- Fixed several known issues',
    '',
    '---',
    '**Full Changelog**: https://github.com/agy-plugins/APT/compare/v2.0.0...v2.0.1',
  ].join('\n');
  const parsedRev = parseBilingualReleaseNotes(reversed);
  assert.equal(parsedRev.zh, '### 修复\n- 修复若干已知问题');
  assert.equal(parsedRev.en, '### Fixes\n- Fixed several known issues');
  assert.equal(parsedRev.full.includes('Full Changelog'), false);

  // 3. English-only (with outer header and without outer header)
  const enWithHdr = parseBilingualReleaseNotes(
    '## Release Notes (English)\n\n### Added\n- Feature A\n\n**Full Changelog**: https://github.com/agy-plugins/APT/compare/v1.0.0...v1.1.0',
  );
  assert.equal(enWithHdr.en, '### Added\n- Feature A');
  assert.equal(enWithHdr.zh, '');
  assert.equal(enWithHdr.full.includes('Full Changelog'), false);

  const enPlain = parseBilingualReleaseNotes(
    '### Highlights\n- Faster updates\n\n**Full Changelog**: https://github.com/agy-plugins/APT/compare/v1.0.0...v1.1.0',
  );
  assert.equal(enPlain.en, '### Highlights\n- Faster updates');
  assert.equal(enPlain.zh, '');
  assert.equal(enPlain.full, '### Highlights\n- Faster updates');

  // 4. Chinese-only (with outer header and without outer header)
  const zhWithHdr = parseBilingualReleaseNotes(
    '## 更新日志（中文）\n\n### 新增特性\n- 支持双渠道更新',
  );
  assert.equal(zhWithHdr.en, '');
  assert.equal(zhWithHdr.zh, '### 新增特性\n- 支持双渠道更新');

  const zhPlain = parseBilingualReleaseNotes(
    '### 本次更新\n- 支持查看 GitHub Release 日志\n\n**Full Changelog**: https://github.com/agy-plugins/APT/compare/v2.0.0...v2.1.0',
  );
  assert.equal(zhPlain.en, '');
  assert.equal(zhPlain.zh, '### 本次更新\n- 支持查看 GitHub Release 日志');

  // 5. Empty / whitespace / only Full Changelog
  assert.deepEqual(parseBilingualReleaseNotes(''), { en: '', zh: '', full: '' });
  assert.deepEqual(parseBilingualReleaseNotes('   \r\n  \n '), { en: '', zh: '', full: '' });
  assert.deepEqual(parseBilingualReleaseNotes(null), { en: '', zh: '', full: '' });
  assert.deepEqual(
    parseBilingualReleaseNotes('**Full Changelog**: https://github.com/agy-plugins/APT/compare/v2.0.0...v2.0.1'),
    { en: '', zh: '', full: '' },
  );

  // 6. Code fences containing headings or Full Changelog must not split incorrectly
  const fencedMd = [
    '## Release Notes (English)',
    '',
    '```md',
    '## 更新日志（中文）',
    'Full Changelog: example',
    '```',
    '',
    '---',
    '',
    '## 更新日志（中文）',
    '',
    '### 改进',
    '- 支持代码块',
  ].join('\n');
  const parsedFenced = parseBilingualReleaseNotes(fencedMd);
  assert.match(parsedFenced.en, /```md[\s\S]*## 更新日志（中文）/);
  assert.equal(parsedFenced.zh, '### 改进\n- 支持代码块');
});

test('sanitizeGithubReleaseUrl & canonical repo slug derivation reject unsafe protocols and normalize legacy slugs', () => {
  assert.equal(parseGithubRepoSlug('https://github.com/agy-plugins/project-threads.git'), 'agy-plugins/project-threads');
  assert.equal(parseGithubRepoSlug('git@github.com:ShawnJim/antigravity-project-threads.git'), 'ShawnJim/antigravity-project-threads');
  assert.equal(canonicalizeGithubRepoSlug('agy-plugins/project-threads'), 'agy-plugins/APT');
  assert.equal(canonicalizeGithubRepoSlug('ShawnJim/antigravity-project-threads'), 'agy-plugins/APT');
  assert.equal(canonicalizeGithubRepoSlug('agy-plugins/apt.git'), 'agy-plugins/APT');
  assert.equal(canonicalizeGithubRepoSlug('agy-plugins/APT'), 'agy-plugins/APT');

  assert.equal(
    sanitizeGithubReleaseUrl('https://github.com/agy-plugins/APT/releases/tag/v2.0.1'),
    'https://github.com/agy-plugins/APT/releases/tag/v2.0.1',
  );
  assert.equal(sanitizeGithubReleaseUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeGithubReleaseUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(sanitizeGithubReleaseUrl('http://github.com/agy-plugins/APT/releases'), '');
  assert.equal(sanitizeGithubReleaseUrl('https://github.com.evil.com/agy-plugins/APT'), '');
  assert.equal(sanitizeGithubReleaseUrl('https://user:pass@github.com/agy-plugins/APT'), '');
  assert.equal(
    sanitizeGithubReleaseUrl('javascript:alert(1)', 'https://github.com/agy-plugins/APT/releases'),
    'https://github.com/agy-plugins/APT/releases',
  );
});

test('Git install stable & dev channels query GitHub Releases API via injected fetchImpl, cache to update-cache.json, and handle fallbacks', async (t) => {
  const { tempRoot, stateDir } = createTempEnv(t, 'pt-relnotes-git-');
  const { pluginClone } = createGithubBackedGitFixture(tempRoot, {
    mainVersion: '2.0.1',
    localVersion: '2.0.0',
    devVersion: '2.1.0-rc.1',
    tagDevHead: true,
    remoteUrl: 'https://github.com/agy-plugins/project-threads.git',
  });

  const seenRequests = [];
  const mockStableFetch = async (url, init) => {
    seenRequests.push({ url: String(url), headers: init?.headers || {} });
    if (String(url).endsWith('/releases/tags/v2.0.1')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v2.0.1',
          name: 'v2.0.1 - Hotfix',
          html_url: 'https://github.com/agy-plugins/APT/releases/tag/v2.0.1',
          published_at: '2026-11-30T02:52:56Z',
          prerelease: false,
          draft: false,
          body: SAMPLE_BILINGUAL_BODY,
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  // 1. Stable check matches canonical agy-plugins/APT tag endpoint and persists cache
  const stableRes = await checkPluginUpdate({
    pluginDir: pluginClone,
    stateDir,
    channel: 'stable',
    force: true,
    skipFetch: true,
    fetchImpl: mockStableFetch,
  });
  assert.equal(stableRes.ok, true);
  assert.equal(stableRes.hasUpdate, true);
  assert.equal(stableRes.targetVersion, '2.0.1');
  assert.equal(seenRequests.length, 1);
  assert.equal(
    seenRequests[0].url,
    'https://api.github.com/repos/agy-plugins/APT/releases/tags/v2.0.1',
  );
  assert.equal(seenRequests[0].headers.Accept, 'application/vnd.github+json');
  assert.equal(seenRequests[0].headers['User-Agent'], 'APT-Updater');

  assert.equal(stableRes.releaseTag, 'v2.0.1');
  assert.equal(stableRes.releaseName, 'v2.0.1 - Hotfix');
  assert.equal(stableRes.releaseUrl, 'https://github.com/agy-plugins/APT/releases/tag/v2.0.1');
  assert.equal(stableRes.releasePublishedAt, '2026-11-30T02:52:56Z');
  assert.equal(stableRes.releaseIsPrerelease, false);
  assert.equal(stableRes.releaseNotesSource, 'github_release');
  assert.match(stableRes.releaseNotesByLang.en, /One-Click New Coordinator/);
  assert.match(stableRes.releaseNotesByLang.zh, /一键新建总控会话/);

  // Cache file on disk preserves release fields
  const cacheFile = JSON.parse(readFileSync(join(stateDir, 'update-cache.json'), 'utf8'));
  const cacheValues = Object.values(cacheFile.entries || {});
  assert.equal(cacheValues.length, 1);
  assert.equal(cacheValues[0].result.releaseNotesSource, 'github_release');
  assert.equal(cacheValues[0].result.releaseTag, 'v2.0.1');

  // Cached status & non-forced check reuse cache without calling fetchImpl
  let unexpectedCalls = 0;
  const cachedStatus = await getPluginUpdateStatus({
    pluginDir: pluginClone,
    stateDir,
    channel: 'stable',
    backgroundRefresh: false,
    fetchImpl: async () => {
      unexpectedCalls += 1;
      throw new Error('should not fetch');
    },
  });
  assert.equal(cachedStatus.fromCache, true);
  assert.equal(cachedStatus.releaseTag, 'v2.0.1');
  assert.equal(cachedStatus.releaseNotesSource, 'github_release');
  assert.match(cachedStatus.releaseNotesByLang.zh, /一键新建总控会话/);

  const nonForcedCheck = await checkPluginUpdate({
    pluginDir: pluginClone,
    stateDir,
    channel: 'stable',
    force: false,
    skipFetch: true,
    fetchImpl: async () => {
      unexpectedCalls += 1;
      throw new Error('should not fetch');
    },
  });
  assert.equal(nonForcedCheck.fromCache, true);
  assert.equal(unexpectedCalls, 0);

  // 2. Stable channel falls back to /releases/latest when tags/v2.0.1 returns 404
  const stableFallbackUrls = [];
  const stableFallbackRes = await checkPluginUpdate({
    pluginDir: pluginClone,
    stateDir,
    channel: 'stable',
    force: true,
    skipFetch: true,
    fetchImpl: async (url) => {
      stableFallbackUrls.push(String(url));
      if (String(url).includes('/releases/tags/')) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v2.0.1',
          name: 'Latest Stable',
          html_url: 'https://github.com/agy-plugins/APT/releases/tag/v2.0.1',
          published_at: '2026-11-30T03:00:00Z',
          prerelease: false,
          draft: false,
          body: '## Release Notes (English)\n\n- Latest fallback\n\n---\n\n## 更新日志（中文）\n\n- 回退最新正式版',
        }),
      };
    },
  });
  assert.deepEqual(stableFallbackUrls, [
    'https://api.github.com/repos/agy-plugins/APT/releases/tags/v2.0.1',
    'https://api.github.com/repos/agy-plugins/APT/releases/latest',
  ]);
  assert.equal(stableFallbackRes.releaseNotesSource, 'github_release');
  assert.equal(stableFallbackRes.releaseNotesByLang.zh, '- 回退最新正式版');

  // 3. Dev channel with exact tag on origin/dev HEAD queries tags/v2.1.0-rc.1 first
  const devTagUrls = [];
  const devTagRes = await checkPluginUpdate({
    pluginDir: pluginClone,
    stateDir,
    channel: 'dev',
    force: true,
    skipFetch: true,
    fetchImpl: async (url) => {
      devTagUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v2.1.0-rc.1',
          name: 'v2.1.0-rc.1 Preview',
          html_url: 'https://github.com/agy-plugins/APT/releases/tag/v2.1.0-rc.1',
          published_at: '2026-11-30T05:00:00Z',
          prerelease: true,
          draft: false,
          body: '## 更新日志（中文）\n\n### 先行版亮点\n- 支持预览',
        }),
      };
    },
  });
  assert.deepEqual(devTagUrls, [
    'https://api.github.com/repos/agy-plugins/APT/releases/tags/v2.1.0-rc.1',
  ]);
  assert.equal(devTagRes.releaseTag, 'v2.1.0-rc.1');
  assert.equal(devTagRes.releaseIsPrerelease, true);
  assert.equal(devTagRes.releaseNotesSource, 'github_release');
  assert.match(devTagRes.releaseNotesByLang.zh, /先行版亮点/);
});

test('Dev channel with untagged dev HEAD queries /releases?per_page=10 (including prerelease), and offline/403/timeout/non-GitHub degrade gracefully', async (t) => {
  const { tempRoot, stateDir } = createTempEnv(t, 'pt-relnotes-dev-');
  const { pluginClone } = createGithubBackedGitFixture(tempRoot, {
    mainVersion: '2.0.1',
    localVersion: '2.0.0',
    devVersion: '2.1.0-rc.1',
    tagDevHead: false,
    remoteUrl: 'https://github.com/ShawnJim/antigravity-project-threads.git',
  });

  // 1. Untagged dev HEAD skips tag endpoint and queries /releases?per_page=10
  const devListUrls = [];
  const devListRes = await checkPluginUpdate({
    pluginDir: pluginClone,
    stateDir,
    channel: 'dev',
    force: true,
    skipFetch: true,
    fetchImpl: async (url) => {
      devListUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            tag_name: 'v2.2.0-draft',
            draft: true,
            prerelease: true,
            body: 'Draft ignored',
          },
          {
            tag_name: 'v2.1.0-rc.1',
            name: 'v2.1.0-rc.1',
            draft: false,
            prerelease: true,
            html_url: 'https://github.com/agy-plugins/APT/releases/tag/v2.1.0-rc.1',
            published_at: '2026-11-30T06:00:00Z',
            body: '## Release Notes (English)\n\n- RC preview\n\n---\n\n## 更新日志（中文）\n\n- 预览版特性',
          },
          {
            tag_name: 'v2.0.1',
            name: 'v2.0.1',
            draft: false,
            prerelease: false,
            html_url: 'https://github.com/agy-plugins/APT/releases/tag/v2.0.1',
            published_at: '2026-11-30T02:00:00Z',
            body: 'Older stable',
          },
        ],
      };
    },
  });
  assert.deepEqual(devListUrls, [
    'https://api.github.com/repos/agy-plugins/APT/releases?per_page=10',
  ]);
  assert.equal(devListRes.releaseTag, 'v2.1.0-rc.1');
  assert.equal(devListRes.releaseIsPrerelease, true);
  assert.equal(devListRes.releaseNotesSource, 'github_release');
  assert.equal(devListRes.releaseNotesByLang.en, '- RC preview');
  assert.equal(devListRes.releaseNotesByLang.zh, '- 预览版特性');

  // 2. HTTP 403 rate limit fails fast (1 call) and falls back cleanly to git_commit_fallback
  let rateLimitCalls = 0;
  const rateLimitRes = await checkPluginUpdate({
    pluginDir: pluginClone,
    stateDir,
    channel: 'stable',
    force: true,
    skipFetch: true,
    fetchImpl: async () => {
      rateLimitCalls += 1;
      return { ok: false, status: 403, json: async () => ({ message: 'rate limit' }) };
    },
  });
  assert.equal(rateLimitCalls, 1);
  assert.equal(rateLimitRes.ok, true);
  assert.equal(rateLimitRes.releaseNotesSource, 'git_commit_fallback');
  assert.match(rateLimitRes.summary, /v2\.0\.1/);
  assert.ok(rateLimitRes.recentCommits.length >= 1);

  // 3. Timeout via AbortController does not fail checkPluginUpdate
  const timeoutRes = await checkPluginUpdate({
    pluginDir: pluginClone,
    stateDir,
    channel: 'stable',
    force: true,
    skipFetch: true,
    httpTimeoutMs: 60,
    fetchImpl: (_url, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
  });
  assert.equal(timeoutRes.ok, true);
  assert.equal(timeoutRes.releaseNotesSource, 'git_commit_fallback');
  assert.match(timeoutRes.summary, /v2\.0\.1/);

  // 4. Network error & empty body both fall back gracefully
  const netErrRes = await checkPluginUpdate({
    pluginDir: pluginClone,
    stateDir,
    channel: 'stable',
    force: true,
    skipFetch: true,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(netErrRes.ok, true);
  assert.equal(netErrRes.releaseNotesSource, 'git_commit_fallback');

  const emptyBodyRes = await checkPluginUpdate({
    pluginDir: pluginClone,
    stateDir,
    channel: 'stable',
    force: true,
    skipFetch: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v2.0.1',
        name: 'v2.0.1',
        html_url: 'javascript:alert(1)',
        body: '',
      }),
    }),
  });
  assert.equal(emptyBodyRes.ok, true);
  assert.equal(emptyBodyRes.releaseNotesSource, 'git_commit_fallback');
  assert.equal(emptyBodyRes.releaseUrl, 'https://github.com/agy-plugins/APT/releases/tag/v2.0.1');

  // 5. Non-GitHub remote never initiates GitHub API request and falls back cleanly
  git(['remote', 'set-url', 'origin', 'https://gitlab.example.com/team/apt.git'], pluginClone);
  let nonGithubFetchCalls = 0;
  const nonGithubRes = await checkPluginUpdate({
    pluginDir: pluginClone,
    stateDir,
    channel: 'stable',
    force: true,
    skipFetch: true,
    fetchImpl: async () => {
      nonGithubFetchCalls += 1;
      throw new Error('must not fetch for non-GitHub remote');
    },
  });
  assert.equal(nonGithubFetchCalls, 0);
  assert.equal(nonGithubRes.ok, true);
  assert.equal(nonGithubRes.releaseNotesSource, 'git_commit_fallback');
  assert.match(nonGithubRes.summary, /v2\.0\.1/);
});

test('Non-Git install sanitizes malicious release html_url and populates bilingual release notes', async (t) => {
  const { tempRoot, stateDir } = createTempEnv(t, 'pt-relnotes-nongit-');
  const plainDir = join(tempRoot, 'plain-plugin');
  writeManifest(plainDir, '2.0.0');

  const res = await checkPluginUpdate({
    pluginDir: plainDir,
    stateDir,
    channel: 'stable',
    force: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        {
          tag_name: 'v2.0.1',
          name: 'v2.0.1',
          draft: false,
          prerelease: false,
          html_url: 'javascript:alert(1)',
          published_at: '2026-11-30T02:52:56Z',
          body: SAMPLE_BILINGUAL_BODY,
        },
      ],
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.releaseTag, 'v2.0.1');
  assert.equal(res.releaseNotesSource, 'github_release');
  assert.equal(res.releaseUrl, 'https://github.com/agy-plugins/APT/releases/tag/v2.0.1');
  assert.match(res.releaseNotesByLang.en, /One-Click New Coordinator/);
  assert.match(res.releaseNotesByLang.zh, /一键新建总控会话/);
});

test('Frontend Settings card and plugin_update modal render locale-aware Markdown release notes, enforce URL safety, and fall back offline', () => {
  const vmUi = createReleaseNotesUiVm({ locale: 'zh-CN', settingsScreenOpen: true });

  const baseStatus = {
    ok: true,
    isGitInstall: true,
    channel: 'dev',
    currentVersion: '2.0.0',
    currentBranch: 'main',
    currentShortSha: 'aaa1111',
    targetChannel: 'dev',
    targetBranch: 'dev',
    targetRef: 'origin/dev',
    targetVersion: '2.1.0-rc.1',
    targetShortSha: 'bbb2222',
    latestTag: 'v2.1.0-rc.1',
    behindCount: 3,
    channelMismatch: true,
    hasUpdate: true,
    canApplyUpdate: true,
    summary: 'feat(dev): preview v2.1.0-rc.1',
    recentCommits: ['bbb2222 feat(dev): preview v2.1.0-rc.1'],
    releaseTag: 'v2.1.0-rc.1',
    releaseName: 'v2.1.0-rc.1 Preview',
    releaseUrl: 'https://github.com/agy-plugins/APT/releases/tag/v2.1.0-rc.1',
    releasePublishedAt: '2026-11-30T05:00:00Z',
    releaseIsPrerelease: true,
    releaseBody: SAMPLE_BILINGUAL_BODY,
    releaseNotesByLang: {
      en: '### English Highlights\n- Faster updates with `APT-Updater`',
      zh: '### 中文亮点\n- 支持在卡片中阅读 **GitHub Release** 更新日志',
    },
    releaseNotesSource: 'github_release',
    checkedAt: '2026-11-30T05:05:00Z',
  };

  // 1. zh-CN renders Chinese Markdown section and hides commit summary fallback
  vmUi.api.setLocale('zh-CN');
  vmUi.api.setUpdateState(baseStatus);
  vmUi.api.renderUpdateCard();

  assert.equal(vmUi.getEl('update-release-notes').hidden, false);
  assert.equal(vmUi.getEl('update-release-notes-label').textContent, '更新日志');
  assert.equal(vmUi.getEl('update-release-notes-tag').textContent, 'v2.1.0-rc.1');
  assert.equal(vmUi.getEl('update-release-notes-pre').hidden, false);
  assert.equal(vmUi.getEl('update-release-notes-pre').textContent, '先行版');
  assert.equal(vmUi.getEl('update-release-notes-link').hidden, false);
  assert.equal(
    vmUi.getEl('update-release-notes-link').href,
    'https://github.com/agy-plugins/APT/releases/tag/v2.1.0-rc.1',
  );
  assert.match(vmUi.getEl('update-release-notes-body').innerHTML, /<h3>中文亮点<\/h3>/);
  assert.match(vmUi.getEl('update-release-notes-body').innerHTML, /<strong>GitHub Release<\/strong>/);
  assert.equal(vmUi.getEl('update-summary-text').hidden, true);
  assert.equal(vmUi.getEl('update-commits-list').hidden, true);

  // 2. zh-TW uses Traditional Chinese label and Chinese section
  vmUi.api.setLocale('zh-TW');
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.getEl('update-release-notes-label').textContent, '更新日誌');
  assert.match(vmUi.getEl('update-release-notes-body').innerHTML, /中文亮点/);

  // 3. en renders English Markdown section
  vmUi.api.setLocale('en');
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.getEl('update-release-notes-label').textContent, 'Release Notes');
  assert.equal(vmUi.getEl('update-release-notes-pre').textContent, 'Pre-release');
  assert.match(vmUi.getEl('update-release-notes-body').innerHTML, /<h3>English Highlights<\/h3>/);
  assert.match(vmUi.getEl('update-release-notes-body').innerHTML, /<code>APT-Updater<\/code>/);

  // 4. Missing English falls back to Chinese cleanly; unsafe javascript: URL is blocked
  vmUi.api.setUpdateState({
    ...baseStatus,
    releaseUrl: 'javascript:alert(1)',
    releaseNotesByLang: { en: '', zh: '### 仅中文说明\n- 内容' },
  });
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.getEl('update-release-notes').hidden, false);
  assert.equal(vmUi.getEl('update-release-notes-link').hidden, true);
  assert.equal(vmUi.getEl('update-release-notes-link').href, '');
  assert.match(vmUi.getEl('update-release-notes-body').innerHTML, /仅中文说明/);

  // 5. Upgrade confirmation modal renders Release Notes and cleans up via resetExtraModalBoxes
  vmUi.api.setLocale('zh-CN');
  vmUi.api.setUpdateState(baseStatus);
  vmUi.api.openPluginUpdateModal();
  assert.equal(vmUi.getEl('pt-modal-backdrop').hidden, false);
  assert.equal(vmUi.getEl('pt-modal-release-notes').hidden, false);
  assert.equal(vmUi.getEl('pt-modal-release-notes-label').textContent, '更新日志');
  assert.equal(vmUi.getEl('pt-modal-release-notes-tag').textContent, 'v2.1.0-rc.1');
  assert.equal(vmUi.getEl('pt-modal-release-notes-pre').hidden, false);
  assert.equal(
    vmUi.getEl('pt-modal-release-notes-link').href,
    'https://github.com/agy-plugins/APT/releases/tag/v2.1.0-rc.1',
  );
  assert.match(vmUi.getEl('pt-modal-release-notes-body').innerHTML, /<h3>中文亮点<\/h3>/);
  assert.equal(vmUi.getEl('pt-modal-warn').textContent.includes('feat(dev): preview'), false);

  vmUi.api.resetExtraModalBoxes();
  assert.equal(vmUi.getEl('pt-modal-release-notes').hidden, true);
  assert.equal(vmUi.getEl('pt-modal-release-notes-body').innerHTML, '');
  assert.equal(vmUi.getEl('pt-modal-release-notes-link').hidden, true);

  // 6. Offline / git_commit_fallback hides Release Notes box and restores summary & recentCommits
  vmUi.api.setUpdateState({
    ...baseStatus,
    releaseNotesSource: 'git_commit_fallback',
    releaseBody: '',
    releaseNotesByLang: { en: '', zh: '' },
  });
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.getEl('update-release-notes').hidden, true);
  assert.equal(vmUi.getEl('update-summary-text').hidden, false);
  assert.equal(vmUi.getEl('update-summary-text').textContent, 'feat(dev): preview v2.1.0-rc.1');
  assert.equal(vmUi.getEl('update-commits-list').hidden, false);
  assert.match(vmUi.getEl('update-commits-list').innerHTML, /bbb2222 feat\(dev\)/);

  vmUi.api.openPluginUpdateModal();
  assert.equal(vmUi.getEl('pt-modal-release-notes').hidden, true);
  assert.match(vmUi.getEl('pt-modal-warn').textContent, /feat\(dev\): preview v2\.1\.0-rc\.1/);
});

test('Static hygiene: zero U+00B7, strict LF on .mjs, SERVER_API_REVISION = 21, and theme.css contracts', () => {
  const mainMjs = readFileSync(new URL('../sidecars/threads/main.mjs', import.meta.url), 'utf8');
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  const indexHtml = readFileSync(new URL('../sidecars/threads/index.html', import.meta.url), 'utf8');
  const themeCss = readFileSync(new URL('../sidecars/threads/theme.css', import.meta.url), 'utf8');

  assert.match(mainMjs, /const SERVER_API_REVISION = 21;/);
  assert.match(appJs, /const EXPECTED_SERVER_API_REVISION = 21;/);
  assert.equal(/\bexecFileSync\b/.test(mainMjs), false);
  assert.match(themeCss, /\.o2-time\s*\{[^}]*color:\s*var\(--pt-dim\);/);
  assert.match(themeCss, /\.update-release-notes-body/);
  assert.match(themeCss, /\.pt-modal-release-notes-body/);
  assert.match(indexHtml, /id="update-release-notes"/);
  assert.match(indexHtml, /id="pt-modal-release-notes"/);

  for (const [label, content] of [
    ['sidecars/threads/main.mjs', mainMjs],
    ['sidecars/threads/app.js', appJs],
    ['sidecars/threads/index.html', indexHtml],
    ['sidecars/threads/theme.css', themeCss],
  ]) {
    assert.equal(content.includes('\u00b7'), false, `${label} must not contain U+00B7`);
  }

  for (const rel of [
    '../lib/updater.mjs',
    '../tests/updater-release-notes.test.mjs',
  ]) {
    const raw = readFileSync(new URL(rel, import.meta.url));
    assert.equal(raw.includes(Buffer.from('\r')), false, `${rel} must use strict LF line endings`);
    assert.equal(raw.toString('utf8').includes('\u00b7'), false, `${rel} must not contain U+00B7`);
  }
});

test('P2-1 regression: parseBilingualReleaseNotes handles inline triple backticks, nested 4-backtick fences, and optional/Traditional Chinese headers', () => {
  // 1. Single-line inline triple-backtick code must not flip fence state
  const inlineCodeMd = [
    '## Release Notes (English)',
    '',
    '- Supports ```inline-code``` safely.',
    '',
    '---',
    '',
    '## 更新日志',
    '',
    '- 支持无括号简体中文标题',
  ].join('\n');
  const parsedInline = parseBilingualReleaseNotes(inlineCodeMd);
  assert.equal(parsedInline.en, '- Supports ```inline-code``` safely.');
  assert.equal(parsedInline.zh, '- 支持无括号简体中文标题');

  // 2. 4-backtick outer fence containing inner 3-backtick fence and heading must stay inside fence
  const nestedFenceMd = [
    '## Release Notes (English)',
    '',
    '````markdown',
    '```',
    '## 更新日志（中文）',
    'Full Changelog: https://example.com/fake',
    '```',
    '````',
    '',
    '---',
    '',
    '## 更新日誌',
    '',
    '- 支援繁體中文「更新日誌」標題',
    '',
    '**Full Changelog**: https://github.com/agy-plugins/APT/compare/v2.0.1...v2.1.0',
  ].join('\n');
  const parsedNested = parseBilingualReleaseNotes(nestedFenceMd);
  assert.match(parsedNested.en, /^````markdown[\s\S]*## 更新日志（中文）[\s\S]*````$/);
  assert.equal(parsedNested.zh, '- 支援繁體中文「更新日誌」標題');
  assert.equal(parsedNested.full.includes('v2.0.1...v2.1.0'), false);
});

test('P1-2 regression: parseGithubRepoSlug and sanitizeGithubReleaseUrl strictly anchor github.com, reject non-standard ports and bad segments', async (t) => {
  // Host boundary & traversal rejections
  for (const badRemote of [
    'https://notgithub.com/corp/apt.git',
    'https://my-github.company.com/sec/plugin.git',
    'https://gitlab.example.com/mirror/github.com/corp/apt.git',
    'git@notgithub.com:corp/apt.git',
    'https://github.com/..%2f/APT',
    'https://github.com/owner/..',
    'https://github.com/owner/.',
    'https://github.com:8443/agy-plugins/APT.git',
    'ssh://git@github.com:9999/agy-plugins/APT.git',
  ]) {
    assert.equal(parseGithubRepoSlug(badRemote), '', `Expected empty slug for ${badRemote}`);
  }

  // Valid GitHub remote variants still work
  assert.equal(parseGithubRepoSlug('ssh://git@github.com:443/agy-plugins/APT.git'), 'agy-plugins/APT');
  assert.equal(parseGithubRepoSlug('git+https://github.com/agy-plugins/APT.git'), 'agy-plugins/APT');
  assert.equal(canonicalizeGithubRepoSlug('..%2f/APT'), '');

  // Backend & frontend sanitizeGithubReleaseUrl reject non-standard port URLs
  assert.equal(
    sanitizeGithubReleaseUrl('https://github.com:8443/agy-plugins/APT/releases/tag/v2.0.1'),
    '',
  );
  const vmUi = createReleaseNotesUiVm();
  assert.equal(
    vmUi.api.sanitizeGithubReleaseUrl('https://github.com:8443/agy-plugins/APT/releases/tag/v2.0.1'),
    '',
  );

  // Mirror/fake-host GitHub path inside non-GitHub URL must make 0 GitHub API calls
  const { tempRoot, stateDir } = createTempEnv(t, 'pt-p12-host-');
  const { pluginClone } = createGithubBackedGitFixture(tempRoot, {
    remoteUrl: 'https://gitlab.example.com/mirror/github.com/corp/apt.git',
  });
  let fetchCalls = 0;
  const res = await checkPluginUpdate({
    pluginDir: pluginClone,
    stateDir,
    channel: 'stable',
    force: true,
    skipFetch: true,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('must not fetch');
    },
  });
  assert.equal(fetchCalls, 0);
  assert.equal(res.ok, true);
  assert.equal(res.releaseNotesSource, 'git_commit_fallback');
});

test('P1-1 regression: stale fallback releases are rejected on dev and stable, while RC + extra dev commits preserve recentCommits', async (t) => {
  // 1. dev daily commits on top of v2.0.1 (plugin.json still 2.0.1, local at v2.0.1) must NOT show old v2.0.1 notes
  const envDaily = createTempEnv(t, 'pt-p11-daily-');
  const dailyFix = createGithubBackedGitFixture(envDaily.tempRoot, {
    mainVersion: '2.0.1',
    localVersion: '2.0.1',
    devVersion: '2.0.1',
    tagDevHead: false,
    remoteUrl: 'https://github.com/agy-plugins/APT.git',
  });
  const dailyRes = await checkPluginUpdate({
    pluginDir: dailyFix.pluginClone,
    stateDir: envDaily.stateDir,
    channel: 'dev',
    force: true,
    skipFetch: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        {
          tag_name: 'v2.0.1',
          name: 'v2.0.1 Stable',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/agy-plugins/APT/releases/tag/v2.0.1',
          published_at: '2026-11-30T02:52:56Z',
          body: SAMPLE_BILINGUAL_BODY,
        },
      ],
    }),
  });
  assert.equal(dailyRes.ok, true);
  assert.equal(dailyRes.hasUpdate, true);
  assert.equal(dailyRes.releaseNotesSource, 'git_commit_fallback');
  assert.equal(dailyRes.releaseTag, '');
  assert.match(dailyRes.summary, /unreleased dev commit/);
  assert.ok(dailyRes.recentCommits.length >= 1);

  // 2. stable channel: origin/main tagged v2.0.2 (tags/v2.0.2 returns 404), /releases/latest returns older v2.0.1 -> fallback
  const envStable = createTempEnv(t, 'pt-p11-stable-');
  const stableFix = createGithubBackedGitFixture(envStable.tempRoot, {
    mainVersion: '2.0.2',
    localVersion: '2.0.1',
    devVersion: '2.1.0-rc.1',
    tagDevHead: false,
    remoteUrl: 'https://github.com/agy-plugins/APT.git',
  });
  const stableRes = await checkPluginUpdate({
    pluginDir: stableFix.pluginClone,
    stateDir: envStable.stateDir,
    channel: 'stable',
    force: true,
    skipFetch: true,
    fetchImpl: async (url) => {
      if (String(url).includes('/releases/tags/v2.0.2')) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v2.0.1',
          name: 'Old v2.0.1',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/agy-plugins/APT/releases/tag/v2.0.1',
          body: 'Old v2.0.1 release notes',
        }),
      };
    },
  });
  assert.equal(stableRes.ok, true);
  assert.equal(stableRes.targetVersion, '2.0.2');
  assert.equal(stableRes.releaseNotesSource, 'git_commit_fallback');
  assert.equal(stableRes.releaseTag, '');
  assert.match(stableRes.summary, /v2\.0\.2/);

  // 3. dev channel with matching v2.1.0-rc.1 prerelease + extra unreleased commits beyond tag sets hasCommitsBeyondRelease
  const envPartial = createTempEnv(t, 'pt-p11-partial-');
  const partialFix = createGithubBackedGitFixture(envPartial.tempRoot, {
    mainVersion: '2.0.1',
    localVersion: '2.0.1',
    devVersion: '2.1.0-rc.1',
    tagDevHead: false,
    remoteUrl: 'https://github.com/agy-plugins/APT.git',
  });
  const partialRes = await checkPluginUpdate({
    pluginDir: partialFix.pluginClone,
    stateDir: envPartial.stateDir,
    channel: 'dev',
    force: true,
    skipFetch: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        {
          tag_name: 'v2.1.0-rc.1',
          name: 'v2.1.0-rc.1',
          draft: false,
          prerelease: true,
          html_url: 'https://github.com/agy-plugins/APT/releases/tag/v2.1.0-rc.1',
          published_at: '2026-11-30T06:00:00Z',
          body: '## 更新日志\n\n- RC 预览内容',
        },
      ],
    }),
  });
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.releaseNotesSource, 'github_release');
  assert.equal(partialRes.releaseTag, 'v2.1.0-rc.1');
  assert.equal(partialRes.hasCommitsBeyondRelease, true);
  assert.ok(partialRes.recentCommits.length >= 1);
});

test('P1-1 / P2-2 / P2-3 UI regression: recentCommits alongside RC notes, Codex modal cleanup, openPluginUpdateModal guard, bindStreamInteractiveElements, and applyLocale modal sync', () => {
  const vmUi = createReleaseNotesUiVm({ locale: 'zh-CN', settingsScreenOpen: true });
  const partialStatus = {
    ok: true,
    isGitInstall: true,
    channel: 'dev',
    currentVersion: '2.0.1',
    currentBranch: 'main',
    currentShortSha: 'aaa1111',
    targetChannel: 'dev',
    targetBranch: 'dev',
    targetRef: 'origin/dev',
    targetVersion: '2.1.0-rc.1',
    targetShortSha: 'ccc3333',
    latestTag: 'v2.1.0-rc.1',
    targetExactTag: '',
    behindCount: 2,
    channelMismatch: true,
    hasUpdate: true,
    canApplyUpdate: true,
    hasCommitsBeyondRelease: true,
    summary: 'feat(dev): unreleased commit beyond rc.1',
    recentCommits: ['ccc3333 feat(dev): unreleased commit beyond rc.1', 'bbb2222 prepare rc.1'],
    releaseTag: 'v2.1.0-rc.1',
    releaseName: 'v2.1.0-rc.1',
    releaseUrl: 'https://github.com/agy-plugins/APT/releases/tag/v2.1.0-rc.1',
    releaseIsPrerelease: true,
    releaseNotesByLang: {
      en: '### RC Preview\n- Preview build',
      zh: '### 先行版\n- 预览构建',
    },
    releaseNotesSource: 'github_release',
    checkedAt: '2026-11-30T06:10:00Z',
  };

  // 1. Card & modal show BOTH Release Notes and recentCommits when hasCommitsBeyondRelease is true, and bindStreamInteractiveElements runs
  vmUi.api.setUpdateState(partialStatus);
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.getEl('update-release-notes').hidden, false);
  assert.equal(vmUi.getEl('update-commits-list').hidden, false);
  assert.match(vmUi.getEl('update-commits-list').innerHTML, /unreleased commit beyond rc\.1/);
  assert.equal(vmUi.bindCalls.includes('update-release-notes-body'), true);

  vmUi.api.openPluginUpdateModal();
  assert.equal(vmUi.getEl('pt-modal-release-notes').hidden, false);
  assert.equal(vmUi.getEl('pt-modal-commits-list').hidden, false);
  assert.match(vmUi.getEl('pt-modal-commits-list').innerHTML, /unreleased commit beyond rc\.1/);
  assert.equal(vmUi.bindCalls.includes('pt-modal-release-notes-body'), true);
  assert.equal(vmUi.getEl('pt-modal-title').textContent, '确认更新插件');
  assert.equal(vmUi.getEl('pt-modal-confirm').textContent, '确认更新');

  // 2. P2-3: applyLocale('en') refreshes open plugin_update modal live
  vmUi.api.applyLocale('en');
  assert.equal(vmUi.getEl('pt-modal-title').textContent, 'Confirm Plugin Update');
  assert.equal(vmUi.getEl('pt-modal-release-notes-label').textContent, 'Release Notes');
  assert.equal(vmUi.getEl('pt-modal-release-notes-pre').textContent, 'Pre-release');
  assert.match(vmUi.getEl('pt-modal-release-notes-body').innerHTML, /<h3>RC Preview<\/h3>/);
  assert.equal(vmUi.getEl('pt-modal-confirm').textContent, 'Update Now');

  // 3. P2-2: openCodexDangerSandboxModal & openCodexInstallModal reset #pt-modal-release-notes
  vmUi.api.openCodexDangerSandboxModal();
  assert.equal(vmUi.getEl('pt-modal-release-notes').hidden, true);
  assert.equal(vmUi.getEl('pt-modal-release-notes-body').innerHTML, '');
  assert.equal(vmUi.getEl('pt-modal-commits-list').hidden, true);
  assert.equal(vmUi.getEl('pt-modal-warn').hidden, false);

  vmUi.api.openPluginUpdateModal();
  assert.equal(vmUi.getEl('pt-modal-release-notes').hidden, false);
  vmUi.api.openCodexInstallModal();
  assert.equal(vmUi.getEl('pt-modal-release-notes').hidden, true);
  assert.equal(vmUi.getEl('pt-modal-release-notes-body').innerHTML, '');

  // 4. P2-2: openPluginUpdateModal early return (dirty or null state) must NOT wipe active modal boxes
  vmUi.api.openPluginUpdateModal();
  assert.equal(vmUi.getEl('pt-modal-release-notes').hidden, false);
  vmUi.api.setUpdateState({ ...partialStatus, isDirty: true });
  vmUi.api.openPluginUpdateModal();
  assert.equal(vmUi.getEl('pt-modal-release-notes').hidden, false);
});

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  archiveMemoryToLegacyTopic,
  listMemoryTopics,
  readMemoryTopic,
  writeMemoryTopic,
} from '../lib/memory.mjs';
import {
  loadRegistry,
  migrateProjectMemory,
  normalizeKey,
  saveRegistry,
} from '../lib/store.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MIDDLE_DOT = String.fromCharCode(0x00b7);

function createTempEnv(t, prefix = 'pt-legacy-split-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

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

  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows transient cleanup lock
    }
  });

  return { tempRoot, geminiDir, appDataDir };
}

function setTempLocale(geminiDir, language) {
  const cfgPath = join(geminiDir, 'config', 'config.json');
  writeFileSync(cfgPath, JSON.stringify({ userSettings: { language } }), 'utf8');
}

function initTempGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'dev'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function buildOversizedMemory(lineCount = 72) {
  const lines = ['# Demo Shared Memory', '', '## Rules'];
  for (let i = 1; i <= lineCount; i++) {
    lines.push(`- Rule ${i}: preserve invariant-${i} in module-${(i % 4) + 1}.`);
  }
  return `${lines.join('\n')}\n`;
}

let shimCounter = 0;

function setupAgentApiCaptureShim(tempRoot, { delayMs = 0, exitCode = 0, stderrMsg = '' } = {}) {
  const id = ++shimCounter;
  const captureLogPath = join(tempRoot, `agentapi-calls-${id}.jsonl`);
  const fakeScript = join(tempRoot, `fake-agentapi-${id}.mjs`);
  writeFileSync(
    fakeScript,
    `import { appendFileSync } from 'node:fs';
const logPath = ${JSON.stringify(captureLogPath)};
const delay = ${Number(delayMs) || 0};
const code = ${Number(exitCode) || 0};
const errText = ${JSON.stringify(stderrMsg)};
const writeEntry = () => {
  appendFileSync(logPath, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8');
  if (errText) process.stderr.write(errText);
  process.exit(code);
};
if (delay > 0) setTimeout(writeEntry, delay);
else writeEntry();
`,
    'utf8',
  );
  const shimPath =
    process.platform === 'win32'
      ? join(tempRoot, `agentapi-${id}.cmd`)
      : join(tempRoot, `agentapi-${id}.sh`);
  if (process.platform === 'win32') {
    writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`, 'utf8');
  } else {
    writeFileSync(shimPath, `#!/usr/bin/env sh\n"${process.execPath}" "${fakeScript}" "$@"\n`, {
      mode: 0o755,
    });
  }
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:59999';
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-token';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = shimPath;
  return {
    captureLogPath,
    readCalls() {
      if (!existsSync(captureLogPath)) return [];
      const raw = readFileSync(captureLogPath, 'utf8').trim();
      if (!raw) return [];
      return raw.split('\n').map((line) => JSON.parse(line));
    },
  };
}

function startStubLsServer(t) {
  return new Promise((resolveFn, rejectFn) => {
    const server = http.createServer((req, res) => {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
    });
    server.on('error', rejectFn);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      t.after(() => {
        try {
          server.close();
        } catch {
          // Ignore
        }
      });
      resolveFn(`127.0.0.1:${addr.port}`);
    });
  });
}

async function startSidecarMainBridge(t, env) {
  const { tempRoot, geminiDir, appDataDir } = env;
  const lsAddress = await startStubLsServer(t);
  const pluginRoot = join(tempRoot, 'plugin-root');
  mkdirSync(join(pluginRoot, 'sidecars', 'threads'), { recursive: true });
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'project-threads', version: '1.2.0' }), 'utf8');

  const sdkShimPath = join(tempRoot, 'sidecar-sdk-stub.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response {
  constructor(body, init) {
    this.body = body;
    this.init = init;
  }
}
export class SidecarApp {
  constructor() {
    this.routes = [];
    globalThis.__PT_ROUTES = this.routes;
  }
  page() {}
  api(path, handler, method) {
    this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() });
  }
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

  const driverPath = join(tempRoot, 'driver.mjs');
  writeFileSync(
    driverPath,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);

const routes = globalThis.__PT_ROUTES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  const route = routes.find((r) => r.path === u.pathname && r.method === method);
  if (!route) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
    return;
  }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method === 'POST') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) data = { ...data, ...JSON.parse(raw) };
  }
  const out = await route.handler(data);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(out));
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write('READY ' + addr.port + '\\n');
});
const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.stdin.resume();
process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
    'utf8',
  );

  const child = spawn(process.execPath, [driverPath], {
    cwd: tempRoot,
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'test-http-csrf',
      PROJECT_THREADS_PLUGIN_ROOT: pluginRoot,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      child.stdin.end();
      child.kill();
    } catch {
      // Ignore
    }
  });

  const port = await new Promise((resolveFn, rejectFn) => {
    let outBuf = '';
    let errBuf = '';
    const timer = setTimeout(() => {
      rejectFn(new Error(`Sidecar driver startup timeout. stdout=${outBuf} stderr=${errBuf}`));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      outBuf += chunk;
      const m = outBuf.match(/READY\s+(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveFn(Number(m[1]));
      }
    });
    child.stderr.on('data', (chunk) => {
      errBuf += chunk;
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectFn(new Error(`Sidecar driver exited early with code ${code}: ${errBuf}`));
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    async request(path, { method = 'GET', body = null } = {}) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return res.json();
    },
  };
}

function loadFrontendLegacySplitVm() {
  const appJsLf = readFileSync(join(REPO_ROOT, 'sidecars/threads/app.js'), 'utf8').replace(/\r\n/g, '\n');

  const revLineMatch = appJsLf.match(/const EXPECTED_SERVER_API_REVISION = \d+;\n\s*const LEGACY_TOPIC_ID_RE = [^;]+;/);
  assert.ok(revLineMatch, 'Expected EXPECTED_SERVER_API_REVISION and LEGACY_TOPIC_ID_RE in app.js');

  const i18nStart = appJsLf.indexOf('const I18N = {');
  const i18nEnd = appJsLf.indexOf('\n  };\n', i18nStart);
  assert.ok(i18nStart > 0 && i18nEnd > i18nStart);

  const syncModalStart = appJsLf.indexOf('  function syncModalConfirmButton() {');
  const syncModalEnd = appJsLf.indexOf('  function closePtModal(', syncModalStart);
  assert.ok(syncModalStart > 0 && syncModalEnd > syncModalStart);

  const capsStart = appJsLf.indexOf('  function supportsDecisionCustomReply() {');
  const capsEnd = appJsLf.indexOf('  function inspectServerInfo(', capsStart);
  assert.ok(capsStart > 0 && capsEnd > capsStart);

  const memStart = appJsLf.indexOf('  function isMemoryInputFocused() {');
  const memEnd = appJsLf.indexOf('  async function refreshBoard(', memStart);
  assert.ok(memStart > 0 && memEnd > memStart);

  const confirmStart = appJsLf.indexOf("  elModalConfirm.addEventListener('click', async () => {");
  const confirmEnd = appJsLf.indexOf('  function handleChatInputKeydown(', confirmStart);
  assert.ok(confirmStart > 0 && confirmEnd > confirmStart);

  const elements = new Map();
  let topicsQueryCache = null;

  const parseRenderedCards = (html) => {
    const cards = [];
    const chunks = String(html || '').split(/<div class="mem-topic-card(?=[ "])/);
    for (let i = 1; i < chunks.length; i++) {
      const chunk = `<div class="mem-topic-card${chunks[i]}`;
      const tidMatch = chunk.match(/data-topic-id="([^"]*)"/);
      const topicId = tidMatch ? tidMatch[1] : '';
      const hasSplitBtn = /data-action="split-legacy-topic"/.test(chunk);
      const hasDeleteBtn = /data-action="delete-topic"/.test(chunk);
      const splitDisabled = /<button[^>]*data-action="split-legacy-topic"[^>]*\sdisabled(?:\s|>|=)/.test(chunk);
      const splitTitleMatch = chunk.match(/<button[^>]*data-action="split-legacy-topic"[^>]*>([^<]*)<\/button>/);
      const splitTipMatch = chunk.match(/<button[^>]*data-action="split-legacy-topic"[^>]*title="([^"]*)"/);
      const listeners = {};
      const cardEl = {
        dataset: { topicId },
        html: chunk,
        hasSplitBtn,
        hasDeleteBtn,
        splitDisabled,
        splitText: splitTitleMatch ? splitTitleMatch[1] : '',
        splitTip: splitTipMatch ? splitTipMatch[1] : '',
        addEventListener: (ev, fn) => {
          listeners[ev] = fn;
        },
        dispatchClick: (targetAction = '') => {
          if (listeners.click) {
            listeners.click({
              target: {
                closest: (sel) => (targetAction && sel.includes('data-action') ? { dataset: { action: targetAction } } : null),
              },
            });
          }
        },
      };
      const splitBtnListeners = {};
      const splitBtnEl = hasSplitBtn
        ? {
            dataset: { action: 'split-legacy-topic', topicId },
            disabled: splitDisabled,
            addEventListener: (ev, fn) => {
              splitBtnListeners[ev] = fn;
            },
            click: () => {
              let stopped = false;
              if (splitBtnListeners.click) {
                splitBtnListeners.click({
                  stopPropagation: () => {
                    stopped = true;
                  },
                });
              }
              return { stopped };
            },
          }
        : null;
      const delBtnListeners = {};
      const delBtnEl = hasDeleteBtn
        ? {
            dataset: { action: 'delete-topic', topicId },
            disabled: false,
            addEventListener: (ev, fn) => {
              delBtnListeners[ev] = fn;
            },
            click: () => {
              if (delBtnListeners.click) {
                delBtnListeners.click({ stopPropagation: () => {} });
              }
            },
          }
        : null;
      cards.push({
        cardEl,
        splitBtnEl,
        delBtnEl,
        cardHtml: chunk,
        hasSplitBtn,
        hasDeleteBtn,
        splitDisabled,
        splitText: cardEl.splitText,
        splitTip: cardEl.splitTip,
      });
    }
    return cards;
  };

  const makeEl = (id) => {
    const classes = new Set();
    const listeners = {};
    let innerHtmlVal = '';
    const el = {
      id,
      hidden: false,
      disabled: false,
      readOnly: false,
      checked: false,
      value: '',
      textContent: '',
      className: '',
      title: '',
      placeholder: '',
      dataset: {},
      get innerHTML() {
        return innerHtmlVal;
      },
      set innerHTML(v) {
        innerHtmlVal = String(v ?? '');
        if (id === 'mem-topics-list') {
          topicsQueryCache = parseRenderedCards(innerHtmlVal);
        }
      },
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      focus: () => {
        doc.activeElement = el;
      },
      addEventListener: (ev, fn) => {
        listeners[ev] = fn;
      },
      dispatchEvent: async (ev) => {
        if (listeners[ev]) return listeners[ev]();
      },
      querySelectorAll: (sel) => {
        if (id !== 'mem-topics-list' || !topicsQueryCache) return [];
        if (sel === '.mem-topic-card') return topicsQueryCache.map((c) => c.cardEl);
        if (sel === 'button[data-action="split-legacy-topic"]') {
          return topicsQueryCache.map((c) => c.splitBtnEl).filter(Boolean);
        }
        if (sel === 'button[data-action="delete-topic"]') {
          return topicsQueryCache.map((c) => c.delBtnEl).filter(Boolean);
        }
        return [];
      },
      _getParsedCards: () => topicsQueryCache || [],
    };
    elements.set(id, el);
    return el;
  };

  const doc = {
    activeElement: null,
    getElementById: (id) => elements.get(id) || makeEl(id),
  };

  const postApiCalls = [];
  const toastCalls = [];
  const openTopicCalls = [];
  let mockPostResponse = { ok: true, action: 'split_legacy_topic', topicId: 'legacy' };

  const sandbox = {
    document: doc,
    URLSearchParams,
    console,
    curLocale: 'zh-CN',
    serverCapabilities: new Set(['topic_memory', 'legacy_topic_split']),
    memoryActiveView: 'index',
    memoryActiveTopicId: '',
    memoryEditorDirty: false,
    memoryImeComposing: false,
    memorySnapshot: null,
    memoryActiveTopicData: null,
    lastMemoryTopicsKey: '',
    activeModalCtx: null,
    lastSnap: { coordinator: { conversationId: 'coord-active', title: '[Coordinator] Demo' } },
    activeScopeKey: '/repo',
    API_READ_TIMEOUT_MS: 10000,
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    syncHostConversationScope: async () => false,
    buildScopePayload: (extra = {}) => ({ workspace: '/repo', workspaceKey: '/repo', ...extra }),
    fetchJsonWithTimeout: async () => ({ data: {} }),
    postApi: async (postPath, getFallbackPath, payload, options) => {
      postApiCalls.push({ postPath, getFallbackPath, payload, options });
      return typeof mockPostResponse === 'function'
        ? mockPostResponse(payload, options)
        : mockPostResponse;
    },
    applyLocale: () => false,
    inspectServerInfo: () => {},
    flashToast: (msg, tone, ms) => {
      toastCalls.push({ msg, tone, ms });
    },
    validateRebindTargetId: () => ({ ok: true, targetId: '' }),
    syncRebindModalPreview: () => {},
    showArchiveResultToast: () => {},
    showCleanupResultToast: () => {},
    refreshBoard: async () => {},
    lastBoardKey: '',
  };

  const code = `
    ${revLineMatch[0]}
    ${appJsLf.slice(i18nStart, i18nEnd + 5)}
    const L = () => I18N[curLocale] || I18N.en;
    ${appJsLf.slice(capsStart, capsEnd)}
    const elMemMigrateBanner = document.getElementById('mem-migrate-banner');
    const elLblMemMigrateTitle = document.getElementById('lbl-mem-migrate-title');
    const elMemMigrateBadge = document.getElementById('mem-migrate-badge');
    const elLblMemMigrateDesc = document.getElementById('lbl-mem-migrate-desc');
    const elBtnMemSplitCoord = document.getElementById('btn-mem-split-coord');
    const elBtnMemArchiveLegacy = document.getElementById('btn-mem-archive-legacy');
    const elMemBudgetBadge = document.getElementById('mem-budget-badge');
    const elMemViewBar = document.getElementById('mem-view-bar');
    const elBtnMemBackIndex = document.getElementById('btn-mem-back-index');
    const elMemViewBadge = document.getElementById('mem-view-badge');
    const elBtnMemDelTopic = document.getElementById('btn-mem-del-topic');
    const elMemTopicMetaFields = document.getElementById('mem-topic-meta-fields');
    const elMemTopicId = document.getElementById('mem-topic-id');
    const elMemTopicTitle = document.getElementById('mem-topic-title');
    const elMemTopicKeywords = document.getElementById('mem-topic-keywords');
    const elMemTopicSummary = document.getElementById('mem-topic-summary');
    const elMemEditor = document.getElementById('mem-editor');
    const elMemBudgetWarn = document.getElementById('mem-budget-warn');
    const elMemErr = document.getElementById('mem-err');
    const elMemDirtyPill = document.getElementById('mem-dirty-pill');
    const elMemTopicsSection = document.getElementById('mem-topics-section');
    const elMemTopicsCount = document.getElementById('mem-topics-count');
    const elBtnMemNewTopic = document.getElementById('btn-mem-new-topic');
    const elMemTopicsList = document.getElementById('mem-topics-list');
    const elModalBackdrop = document.getElementById('pt-modal-backdrop');
    const elModalTitle = document.getElementById('pt-modal-title');
    const elModalClose = document.getElementById('pt-modal-close');
    const elModalThread = document.getElementById('pt-modal-thread');
    const elModalWtInfo = document.getElementById('pt-modal-wt-info');
    const elModalRebindBox = document.getElementById('pt-modal-rebind-box');
    const elModalRebindInput = document.getElementById('pt-modal-rebind-input');
    const elModalRebindSelect = document.getElementById('pt-modal-rebind-select');
    const elModalWarn = document.getElementById('pt-modal-warn');
    const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
    const elModalRemoveWt = document.getElementById('pt-modal-remove-wt');
    const elModalBranchRow = document.getElementById('pt-modal-branch-row');
    const elModalDelBranch = document.getElementById('pt-modal-del-branch');
    const elModalForceRow = document.getElementById('pt-modal-force-row');
    const elModalForceWt = document.getElementById('pt-modal-force-wt');
    const elModalErr = document.getElementById('pt-modal-err');
    const elModalCancel = document.getElementById('pt-modal-cancel');
    const elModalConfirm = document.getElementById('pt-modal-confirm');
    ${appJsLf.slice(syncModalStart, syncModalEnd)}
    function closePtModal(force = false) {
      if (!activeModalCtx) return;
      if (activeModalCtx.busy && !force) return;
      if (activeModalCtx.triggerBtn) activeModalCtx.triggerBtn.disabled = false;
      activeModalCtx = null;
      elModalBackdrop.hidden = true;
      elModalErr.hidden = true;
      elModalErr.textContent = '';
    }
    ${appJsLf.slice(memStart, memEnd)}
    const _origOpenMemoryTopic = openMemoryTopic;
    openMemoryTopic = async (tid) => {
      globalThis.__openTopicCalls.push(tid);
      return _origOpenMemoryTopic(tid);
    };
    ${appJsLf.slice(confirmStart, confirmEnd)}
    this.__vmApi = {
      I18N,
      EXPECTED_SERVER_API_REVISION,
      LEGACY_TOPIC_ID_RE,
      supportsTopicMemory,
      supportsLegacyTopicSplit,
      renderMemoryTopicsList,
      openMemoryActionModal,
      setSnapshot: (snap) => { memorySnapshot = snap; },
      setLastSnap: (s) => { lastSnap = s; },
      setLocale: (loc) => { curLocale = loc; lastMemoryTopicsKey = ''; },
      setCapabilities: (caps) => { serverCapabilities = new Set(caps); lastMemoryTopicsKey = ''; },
      getActiveModalCtx: () => activeModalCtx,
      closePtModal,
    };
  `;

  sandbox.__openTopicCalls = openTopicCalls;
  vm.runInNewContext(code, sandbox);

  return {
    api: sandbox.__vmApi,
    getEl: (id) => doc.getElementById(id),
    postApiCalls,
    toastCalls,
    openTopicCalls,
    setMockPostResponse: (fnOrVal) => {
      mockPostResponse = fnOrVal;
    },
  };
}

test('Issue #26 I18N & static checks: 3-locale archive modal warns zero-token local reset (no AI), new legacy split keys, zero U+00B7, rev 11, and narrow CSS', () => {
  const vmEnv = loadFrontendLegacySplitVm();
  const { I18N } = vmEnv.api;

  // 1. Archive warning clarity across en, zh-CN, zh-TW
  const enWarn = I18N.en.memModalArchiveWarn('legacy');
  assert.match(enWarn, /local-only.*zero-token/i);
  assert.match(enWarn, /does NOT call AI/i);
  assert.match(enWarn, /blank thin index template/i);
  assert.match(enWarn, /Ask Coordinator to Split/);
  assert.match(enWarn, /Split with AI/);

  const zhCnWarn = I18N['zh-CN'].memModalArchiveWarn('legacy');
  assert.match(zhCnWarn, /纯本地零 Token/);
  assert.match(zhCnWarn, /不会调用 AI/);
  assert.match(zhCnWarn, /空白薄索引模板/);
  assert.match(zhCnWarn, /发给总控智能拆分/);
  assert.match(zhCnWarn, /智能拆分/);

  const zhTwWarn = I18N['zh-TW'].memModalArchiveWarn('legacy');
  assert.match(zhTwWarn, /純本地零 Token/);
  assert.match(zhTwWarn, /不會呼叫 AI/);
  assert.match(zhTwWarn, /空白薄索引範本/);
  assert.match(zhTwWarn, /發給總控智慧拆分/);
  assert.match(zhTwWarn, /智慧拆分/);

  const requiredKeys = [
    'memMigrateDesc',
    'memMigrateArchiveBtn',
    'memModalArchiveTitle',
    'memModalArchiveWarn',
    'memModalArchiveConfirm',
    'memArchiveSuccessToast',
    'memLegacySplitBtn',
    'memLegacySplitBtnTip',
    'memModalLegacySplitTitle',
    'memModalLegacySplitWarn',
    'memModalLegacySplitConfirm',
    'memLegacySplitSentToast',
    'memLegacySplitNeedCoordErr',
    'memLegacySplitUnsupportedErr',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const key of requiredKeys) {
      const entry = I18N[loc][key];
      assert.ok(entry !== undefined, `Missing I18N.${loc}.${key}`);
      const rendered = typeof entry === 'function' ? entry('legacy', 'legacy') : String(entry);
      assert.ok(rendered.length > 0, `Empty I18N.${loc}.${key}`);
      assert.equal(rendered.includes(MIDDLE_DOT), false, `I18N.${loc}.${key} must not contain U+00B7`);
    }
  }

  // 2. Static checks on source files, capabilities, write safety, zero native dialogs, zero U+00B7, and strict LF
  const mainMjs = readFileSync(join(REPO_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  const appJs = readFileSync(join(REPO_ROOT, 'sidecars/threads/app.js'), 'utf8');
  const themeCss = readFileSync(join(REPO_ROOT, 'sidecars/threads/theme.css'), 'utf8');
  const indexHtml = readFileSync(join(REPO_ROOT, 'sidecars/threads/index.html'), 'utf8');
  const storeMjs = readFileSync(join(REPO_ROOT, 'lib/store.mjs'), 'utf8');

  assert.match(mainMjs, /const\s+SERVER_API_REVISION\s*=\s*11\s*;/);
  assert.match(mainMjs, /['"]legacy_topic_split['"]/);
  assert.match(mainMjs, /handleMigrateMemory[\s\S]*?topicId:\s*data\.topicId\s*\|\|\s*data\.topic\s*\|\|\s*''/);
  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*11\s*;/);
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);
  assert.match(
    appJs,
    /ctx\.mode\s*===\s*['"]split_legacy_topic['"][\s\S]*?postApi\(\s*['"]\/api\/memory_migrate['"][\s\S]*?timeoutMs:\s*0[\s\S]*?allowGetFallback:\s*false[\s\S]*?expectServerInfo:\s*true/,
  );
  assert.match(appJs, /res\.action\s*!==\s*['"]split_legacy_topic['"]/);

  // CSS tokens & narrow-sidebar responsiveness
  assert.match(themeCss, /button\.row-act\.act-legacy-split\s*\{/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+button\.row-act\.act-legacy-split\s*\{/);
  assert.match(themeCss, /\.mem-topic-card-top\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
  assert.match(themeCss, /\.mem-topic-acts\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
  assert.match(themeCss, /@media\s*\(max-width:\s*340px\)/);

  for (const [name, content] of [
    ['lib/store.mjs', storeMjs],
    ['sidecars/threads/main.mjs', mainMjs],
    ['sidecars/threads/app.js', appJs],
    ['sidecars/threads/theme.css', themeCss],
    ['sidecars/threads/index.html', indexHtml],
    ['tests/legacy-topic-split.test.mjs', readFileSync(new URL(import.meta.url), 'utf8')],
  ]) {
    assert.equal(content.includes(MIDDLE_DOT), false, `${name} must contain zero U+00B7 middle dots`);
  }

  for (const dir of ['lib', 'mcp', 'scripts', 'sidecars/threads', 'tests']) {
    const fullDir = join(REPO_ROOT, dir);
    for (const ent of readdirSync(fullDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.mjs')) {
        const buf = readFileSync(join(fullDir, ent.name));
        assert.equal(buf.includes(Buffer.from('\r')), false, `${dir}/${ent.name} must use strict LF`);
      }
    }
  }
});

test('Issue #26 Frontend VM: legacy / legacy-2 card button gating, #pt-modal escaping, write-API discipline, and action verification', async () => {
  const vmEnv = loadFrontendLegacySplitVm();
  const { api, getEl, postApiCalls, toastCalls, openTopicCalls, setMockPostResponse } = vmEnv;

  const sampleTopics = [
    {
      id: 'legacy',
      title: 'Legacy Project Memory Archive',
      summary: 'Old flat archive',
      keywords: ['legacy', 'archive'],
      relativePath: '.agents/memory/legacy.md',
      lineCount: 73,
      byteSize: 2800,
    },
    {
      id: 'legacy-2',
      title: 'Legacy Archive <img src=x onerror=alert(1)>',
      summary: 'Second archive',
      keywords: ['legacy-2'],
      relativePath: '.agents/memory/legacy-2.md',
      lineCount: 84,
      byteSize: 3200,
    },
    {
      id: 'sidecar-ui',
      title: 'Sidecar UI',
      summary: 'Normal domain topic',
      keywords: ['app.js'],
      relativePath: '.agents/memory/sidecar-ui.md',
      lineCount: 25,
      byteSize: 1024,
    },
    {
      id: 'my-legacy',
      title: 'Custom Non-Legacy Topic',
      summary: 'Must not show legacy split button',
      keywords: ['notes'],
      relativePath: '.agents/memory/my-legacy.md',
      lineCount: 15,
      byteSize: 512,
    },
  ];

  api.setSnapshot({ topics: sampleTopics });

  // 1. Enabled: topic_memory + legacy_topic_split + bound coordinator
  api.setCapabilities(['topic_memory', 'legacy_topic_split']);
  api.setLastSnap({
    coordinator: {
      conversationId: 'coord-123',
      title: '[Coordinator] Repo <script>alert(2)</script>',
    },
  });
  api.renderMemoryTopicsList({ force: true });

  const listEl = getEl('mem-topics-list');
  const cards = listEl._getParsedCards();
  assert.equal(cards.length, 4);

  const byId = Object.fromEntries(cards.map((c) => [c.cardEl.dataset.topicId, c]));
  assert.equal(byId.legacy.hasSplitBtn, true, 'legacy topic must show AI split button');
  assert.equal(byId.legacy.hasDeleteBtn, true, 'legacy topic must retain delete button');
  assert.equal(byId['legacy-2'].hasSplitBtn, true, 'legacy-2 topic must show AI split button');
  assert.equal(byId['legacy-2'].hasDeleteBtn, true, 'legacy-2 topic must retain delete button');
  assert.equal(byId['sidecar-ui'].hasSplitBtn, false, 'normal business topic must NOT show AI split button');
  assert.equal(byId['my-legacy'].hasSplitBtn, false, 'non-^legacy(-*) topic must NOT show AI split button');
  assert.equal(byId.legacy.splitText, '智能拆分');

  // Verify 3-locale button text rendering
  api.setLocale('en');
  api.renderMemoryTopicsList({ force: true });
  assert.equal(listEl._getParsedCards()[0].splitText, 'Split with AI');
  api.setLocale('zh-TW');
  api.renderMemoryTopicsList({ force: true });
  assert.equal(listEl._getParsedCards()[0].splitText, '智慧拆分');
  api.setLocale('zh-CN');
  api.renderMemoryTopicsList({ force: true });

  // 2. Missing legacy_topic_split capability hides button and blocks modal
  api.setCapabilities(['topic_memory']);
  api.renderMemoryTopicsList({ force: true });
  for (const c of listEl._getParsedCards()) {
    assert.equal(c.hasSplitBtn, false, `missing capability must hide split button on ${c.cardEl.dataset.topicId}`);
  }
  const backdrop = getEl('pt-modal-backdrop');
  backdrop.hidden = true;
  api.openMemoryActionModal({ mode: 'split_legacy_topic', topic: sampleTopics[0] });
  assert.equal(backdrop.hidden, true, 'missing capability must block opening split modal');
  assert.equal(toastCalls.at(-1)?.msg, api.I18N['zh-CN'].memLegacySplitUnsupportedErr);

  // 3. Unbound coordinator keeps legacy card button visible in soft-disabled state with guidance tooltip (P2-1) and blocks modal
  api.setCapabilities(['topic_memory', 'legacy_topic_split']);
  api.setLastSnap({ coordinator: null });
  api.renderMemoryTopicsList({ force: true });
  const unboundById = Object.fromEntries(listEl._getParsedCards().map((c) => [c.cardEl.dataset.topicId, c]));
  assert.equal(unboundById.legacy.hasSplitBtn, true, 'unbound coordinator keeps disabled split button on legacy card');
  assert.equal(unboundById.legacy.splitDisabled, true);
  assert.equal(unboundById.legacy.splitTip, api.I18N['zh-CN'].memLegacySplitNeedCoordErr);
  assert.equal(unboundById['legacy-2'].hasSplitBtn, true);
  assert.equal(unboundById['legacy-2'].splitDisabled, true);
  assert.equal(unboundById['sidecar-ui'].hasSplitBtn, false);
  assert.equal(unboundById['my-legacy'].hasSplitBtn, false);
  unboundById.legacy.splitBtnEl.click();
  assert.equal(backdrop.hidden, true, 'clicking disabled split button must not open modal');
  api.openMemoryActionModal({ mode: 'split_legacy_topic', topic: sampleTopics[0] });
  assert.equal(backdrop.hidden, true, 'unbound coordinator must block opening split modal');
  assert.equal(toastCalls.at(-1)?.msg, api.I18N['zh-CN'].memLegacySplitNeedCoordErr);

  // 4. Re-bind coordinator -> clicking split button opens #pt-modal without opening editor, locks coordinatorId, and escapes XSS
  api.setLastSnap({
    coordinator: {
      conversationId: 'coord-123',
      title: '[Coordinator] Repo <script>alert(2)</script>',
    },
  });
  api.renderMemoryTopicsList({ force: true });
  const refreshedCards = listEl._getParsedCards();
  const legacy2Card = refreshedCards.find((c) => c.cardEl.dataset.topicId === 'legacy-2');
  assert.ok(legacy2Card?.splitBtnEl);
  assert.equal(legacy2Card.splitDisabled, false);
  const clickRes = legacy2Card.splitBtnEl.click();
  assert.equal(clickRes.stopped, true, 'split button click must stopPropagation');
  assert.equal(openTopicCalls.length, 0, 'split button click must not trigger openMemoryTopic');
  assert.equal(backdrop.hidden, false, '#pt-modal must open');
  assert.equal(api.getActiveModalCtx()?.mode, 'split_legacy_topic');
  assert.equal(api.getActiveModalCtx()?.coordinatorId, 'coord-123');

  // Even if background polling rebinds lastSnap while modal is open, submit still sends locked coordinatorId
  api.setLastSnap({
    coordinator: {
      conversationId: 'coord-999-rebound',
      title: '[Coordinator] Rebound',
    },
  });

  // Dynamic values in modal must be safely HTML-escaped
  const modalThreadHtml = getEl('pt-modal-thread').innerHTML;
  const modalWtHtml = getEl('pt-modal-wt-info').innerHTML;
  assert.equal(modalThreadHtml.includes('<img'), false);
  assert.ok(modalThreadHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.equal(modalWtHtml.includes('<script>'), false);
  assert.ok(modalWtHtml.includes('&lt;script&gt;alert(2)&lt;/script&gt;'));
  assert.ok(modalWtHtml.includes('.agents/memory/legacy-2.md'));

  // 5. Strict res.action check: mismatched action keeps modal open and surfaces error
  setMockPostResponse({ ok: true, action: 'archive_legacy' });
  await getEl('pt-modal-confirm').dispatchEvent('click');
  assert.equal(postApiCalls.length, 1);
  assert.equal(postApiCalls[0].postPath, '/api/memory_migrate');
  assert.equal(postApiCalls[0].payload.action, 'split_legacy_topic');
  assert.equal(postApiCalls[0].payload.topicId, 'legacy-2');
  assert.equal(postApiCalls[0].payload.coordinatorId, 'coord-123');
  assert.deepEqual(
    {
      timeoutMs: postApiCalls[0].options?.timeoutMs,
      allowGetFallback: postApiCalls[0].options?.allowGetFallback,
      expectServerInfo: postApiCalls[0].options?.expectServerInfo,
    },
    {
      timeoutMs: 0,
      allowGetFallback: false,
      expectServerInfo: true,
    },
  );
  assert.equal(backdrop.hidden, false, 'wrong res.action must reject and keep modal open');
  assert.equal(getEl('pt-modal-err').hidden, false);

  // 6. Valid response closes modal and fires localized success toast
  setMockPostResponse({ ok: true, action: 'split_legacy_topic', topicId: 'legacy-2' });
  await getEl('pt-modal-confirm').dispatchEvent('click');
  assert.equal(backdrop.hidden, true, 'valid split response closes modal');
  assert.equal(toastCalls.at(-1)?.tone, 'ok');
  assert.equal(toastCalls.at(-1)?.msg, api.I18N['zh-CN'].memLegacySplitSentToast('legacy-2'));

  // Banner split_memory_coord modal also freezes coordinatorId on open
  api.setLastSnap({ coordinator: { conversationId: 'coord-banner-1', title: '[Coordinator] Repo' } });
  api.openMemoryActionModal({ mode: 'split_memory_coord' });
  assert.equal(api.getActiveModalCtx()?.coordinatorId, 'coord-banner-1');
  api.setLastSnap({ coordinator: { conversationId: 'coord-banner-2', title: '[Coordinator] Rebound' } });
  setMockPostResponse({ ok: true, action: 'request_coordinator_split' });
  await getEl('pt-modal-confirm').dispatchEvent('click');
  assert.equal(postApiCalls.at(-1)?.payload.action, 'request_coordinator_split');
  assert.equal(postApiCalls.at(-1)?.payload.coordinatorId, 'coord-banner-1');

  // 7. Clicking card body outside action buttons still opens topic editor normally
  legacy2Card.cardEl.dispatchClick('');
  assert.deepEqual(openTopicCalls, ['legacy-2']);
});

test('Issue #26 Backend split_legacy_topic: fail-closed scope isolation, legacy-only & path guard, missing file error, 3-locale prompts, and concurrency/cooldown dedup', async (t) => {
  const { tempRoot, geminiDir } = createTempEnv(t, 'pt-legacy-split-be-');
  const repoA = join(tempRoot, 'repo-a');
  const repoB = join(tempRoot, 'repo-b');
  const repoUnbound = join(tempRoot, 'repo-unbound');
  initTempGitRepo(repoA);
  initTempGitRepo(repoB);
  initTempGitRepo(repoUnbound);

  // Seed legacy, legacy-2, legacy-3, legacy-4 and non-legacy topic in repoA
  mkdirSync(join(repoA, '.agents', 'rules'), { recursive: true });
  writeFileSync(join(repoA, '.agents', 'rules', 'project-memory.md'), buildOversizedMemory(72), 'utf8');
  archiveMemoryToLegacyTopic({ baseDir: repoA, projectName: 'RepoA' }); // creates legacy.md
  writeFileSync(join(repoA, '.agents', 'rules', 'project-memory.md'), buildOversizedMemory(70), 'utf8');
  archiveMemoryToLegacyTopic({ baseDir: repoA, projectName: 'RepoA' }); // creates legacy-2.md
  writeMemoryTopic({
    baseDir: repoA,
    projectName: 'RepoA',
    topic: 'legacy-3',
    title: 'Legacy Three',
    content: '# Legacy Three\n\n- Keep rule 3.\n',
  });
  writeMemoryTopic({
    baseDir: repoA,
    projectName: 'RepoA',
    topic: 'legacy-4',
    title: 'Legacy Four',
    content: '# Legacy Four\n\n- Keep rule 4.\n',
  });
  writeMemoryTopic({
    baseDir: repoA,
    projectName: 'RepoA',
    topic: 'sidecar-ui',
    title: 'Sidecar UI',
    content: '# Sidecar UI\n\n- Normal topic must not be split.\n',
  });

  // Also seed legacy.md in repoUnbound so unbound check tests coordinator binding specifically
  writeMemoryTopic({
    baseDir: repoUnbound,
    projectName: 'Unbound',
    topic: 'legacy',
    title: 'Legacy Unbound',
    content: '# Unbound\n\n- Rule.\n',
  });

  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'coord-a-active',
    retiredCoordinatorIds: ['coord-a-retired'],
    workspacePath: repoA,
    repoRoot: repoA,
    defaultBranch: 'dev',
    title: '[Coordinator] RepoA',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'coord-b-active',
    workspacePath: repoB,
    repoRoot: repoB,
    defaultBranch: 'dev',
    title: '[Coordinator] RepoB',
  };
  reg.threads['pt-repob-thr-001'] = {
    threadId: 'pt-repob-thr-001',
    localId: 'thr-001',
    workspaceKey: keyB,
    coordinatorId: 'coord-b-active',
    conversationId: 'worker-b-conv',
    repoRoot: repoB,
    workspacePath: repoB,
    archived: false,
  };
  saveRegistry(reg);

  const shim = setupAgentApiCaptureShim(tempRoot);

  // 1. Fail-closed scope & coordinator checks
  await assert.rejects(
    () => migrateProjectMemory({ action: 'split_legacy_topic', topicId: 'legacy' }),
    /Unable to resolve project scope/,
  );
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoUnbound,
        conversationId: 'unregistered-conv',
        action: 'split_legacy_topic',
        topicId: 'legacy',
      }),
    /No registered active Coordinator/,
  );
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoA,
        coordinatorId: 'coord-a-retired',
        action: 'split_legacy_topic',
        topicId: 'legacy',
      }),
    /has been retired/,
  );
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoA,
        coordinatorId: 'coord-b-active',
        action: 'split_legacy_topic',
        topicId: 'legacy',
      }),
    /Cross-project access denied/,
  );
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoA,
        conversationId: 'worker-b-conv',
        action: 'split_legacy_topic',
        topicId: 'legacy',
      }),
    /Cross-project access denied/,
  );
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoA,
        workspaceKey: keyB,
        action: 'split_legacy_topic',
        topicId: 'legacy',
      }),
    /Cross-project access denied/,
  );
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoA,
        coordinatorId: 'coord-wrong-id',
        action: 'split_legacy_topic',
        topicId: 'legacy',
      }),
    /does not match the active Coordinator/,
  );

  // 2. Reject non-legacy topics, traversal sequences, and non-existent legacy files
  for (const badId of ['', 'sidecar-ui', 'my-legacy', '../legacy', 'legacy/../secret', 'legacy--2', 'legacy/']) {
    await assert.rejects(
      () =>
        migrateProjectMemory({
          workspacePath: repoA,
          coordinatorId: 'coord-a-active',
          action: 'split_legacy_topic',
          topicId: badId,
        }),
      /Invalid legacy topic ID/,
      `Must reject invalid legacy topicId "${badId}"`,
    );
  }
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoA,
        coordinatorId: 'coord-a-active',
        action: 'split_legacy_topic',
        topicId: 'legacy-99',
      }),
    /does not exist/,
  );
  assert.equal(shim.readCalls().length, 0, 'rejected calls must never invoke agentapi');

  // 3. Successful delivery in zh-CN, zh-TW, and en locales
  setTempLocale(geminiDir, 'zh-CN');
  const resCn = await migrateProjectMemory({
    workspacePath: repoA,
    action: 'split_legacy_topic',
    topicId: 'legacy',
  });
  assert.equal(resCn.ok, true);
  assert.equal(resCn.action, 'split_legacy_topic');
  assert.equal(resCn.topicId, 'legacy');
  assert.equal(resCn.coordinatorId, 'coord-a-active');

  setTempLocale(geminiDir, 'zh-TW');
  const resTw = await migrateProjectMemory({
    workspacePath: repoA,
    action: 'split_legacy_topic',
    topicId: 'legacy-2',
  });
  assert.equal(resTw.ok, true);
  assert.equal(resTw.action, 'split_legacy_topic');
  assert.equal(resTw.topicId, 'legacy-2');

  setTempLocale(geminiDir, 'en');
  const resEn = await migrateProjectMemory({
    workspacePath: repoA,
    action: 'split_legacy_topic',
    topicId: 'legacy-3',
  });
  assert.equal(resEn.ok, true);
  assert.equal(resEn.action, 'split_legacy_topic');
  assert.equal(resEn.topicId, 'legacy-3');

  const calls = shim.readCalls();
  assert.equal(calls.length, 3);
  const msgCn = calls[0].join(' ');
  const msgTw = calls[1].join(' ');
  const msgEn = calls[2].join(' ');

  for (const [msg, tid] of [
    [msgCn, 'legacy'],
    [msgTw, 'legacy-2'],
    [msgEn, 'legacy-3'],
  ]) {
    assert.match(msg, /LEGACY_TOPIC_SPLIT_REQUEST/);
    assert.match(msg, new RegExp(`update_project_memory\\(mode=["＂]read["＂],\\s*topic=["＂]${tid}["＂]\\)`));
    assert.ok(msg.includes('update_project_memory(topic='));
    assert.ok(msg.includes('<= 60'));
    assert.ok(msg.includes('~4KB'));
    assert.match(msg, new RegExp(`update_project_memory\\(mode=["＂]delete["＂],\\s*topic=["＂]${tid}["＂]\\)`));
  }
  assert.match(msgCn, /智能拆分/);
  assert.match(msgTw, /智慧拆分/);
  assert.match(msgEn, /Split with AI/);

  // 4. Failed send does NOT poison cooldown cache -> retry succeeds; concurrent/rapid resend is deduplicated
  const failShim = setupAgentApiCaptureShim(tempRoot, { exitCode: 1, stderrMsg: 'simulated failure' });
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoA,
        action: 'split_legacy_topic',
        topicId: 'legacy-4',
      }),
    /simulated failure|exit/i,
  );
  assert.equal(failShim.readCalls().length, 1);

  const slowShim = setupAgentApiCaptureShim(tempRoot, { delayMs: 140 });
  const [p1, p2] = await Promise.allSettled([
    migrateProjectMemory({ workspacePath: repoA, action: 'split_legacy_topic', topicId: 'legacy-4' }),
    migrateProjectMemory({ workspacePath: repoA, action: 'split_legacy_topic', topicId: 'legacy-4' }),
  ]);
  const fulfilled = [p1, p2].filter((x) => x.status === 'fulfilled');
  const rejected = [p1, p2].filter((x) => x.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'concurrent duplicate must settle with exactly 1 success');
  assert.equal(rejected.length, 1, 'concurrent duplicate must reject second caller');
  assert.equal(rejected[0].reason?.code, 'SPLIT_IN_PROGRESS');
  assert.equal(slowShim.readCalls().length, 1, 'agentapi must only be called once under concurrent calls');

  // Immediate repeat within cooldown window is also rejected without invoking agentapi
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoA,
        action: 'split_legacy_topic',
        topicId: 'legacy-4',
      }),
    (err) => err?.code === 'SPLIT_DUPLICATE_RECENT',
  );
  assert.equal(slowShim.readCalls().length, 1);
});

test('Issue #26 Sidecar HTTP routes: /api/state exposes rev 11 + legacy_topic_split capability and /api/memory_migrate forwards split_legacy_topic', async (t) => {
  const env = createTempEnv(t, 'pt-legacy-http-');
  const repoDir = join(env.tempRoot, 'http-repo');
  initTempGitRepo(repoDir);
  writeMemoryTopic({
    baseDir: repoDir,
    projectName: 'HttpRepo',
    topic: 'legacy',
    title: 'Legacy Archive',
    content: '# Legacy\n\n- Keep rule A.\n',
  });

  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'coord-http-active',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] HttpRepo',
  };
  saveRegistry(reg);

  const shim = setupAgentApiCaptureShim(env.tempRoot);
  const client = await startSidecarMainBridge(t, env);

  const stateRes = await client.request(`/api/state?workspace=${encodeURIComponent(repoDir)}`);
  assert.equal(stateRes.serverInfo?.apiRevision, 11);
  assert.ok(stateRes.serverInfo?.capabilities?.includes('legacy_topic_split'));

  const okRes = await client.request('/api/memory_migrate', {
    method: 'POST',
    body: {
      workspace: repoDir,
      action: 'split_legacy_topic',
      topicId: 'legacy',
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.action, 'split_legacy_topic');
  assert.equal(okRes.topicId, 'legacy');
  assert.equal(okRes.coordinatorId, 'coord-http-active');
  assert.equal(okRes.serverInfo?.apiRevision, 11);
  assert.equal(shim.readCalls().length, 1);

  const badRes = await client.request(
    `/api/memory_migrate_get?workspace=${encodeURIComponent(repoDir)}&action=split_legacy_topic&topicId=sidecar-ui`,
  );
  assert.equal(badRes.ok, false);
  assert.equal(badRes.action, 'split_legacy_topic', 'P2-2 error response must echo normalized action');
  assert.match(badRes.error, /Invalid legacy topic ID/);
  assert.equal(badRes.serverInfo?.apiRevision, 11);
  assert.equal(shim.readCalls().length, 1);

  const badPostRes = await client.request('/api/memory_migrate', {
    method: 'POST',
    body: {
      workspace: repoDir,
      action: '  SPLIT_LEGACY_TOPIC ',
      topicId: '../escape',
    },
  });
  assert.equal(badPostRes.ok, false);
  assert.equal(badPostRes.action, 'split_legacy_topic', 'P2-2 POST error response must echo trimmed lowercase action');
  assert.match(badPostRes.error, /Invalid legacy topic ID/);
  assert.equal(shim.readCalls().length, 1);
});

test('Issue #26 P1-1: lstatSync + realpathSync blocks symlinked topic files, non-regular entries, and .agents/memory junction/dir escapes without reading outside content', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-legacy-p1-1-');
  const outsideDir = join(tempRoot, 'outside-secrets');
  mkdirSync(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, 'legacy.md');
  writeFileSync(outsideFile, '# SECRET OUTSIDE\n\n- DO NOT LEAK\n', 'utf8');

  const shim = setupAgentApiCaptureShim(tempRoot);

  // 1. Directory junction / dir symlink escape on .agents/memory
  const repoJunction = join(tempRoot, 'repo-junction');
  initTempGitRepo(repoJunction);
  mkdirSync(join(repoJunction, '.agents'), { recursive: true });
  const junctionDir = join(repoJunction, '.agents', 'memory');
  let dirLinkCreated = false;
  try {
    symlinkSync(outsideDir, junctionDir, 'junction');
    dirLinkCreated = true;
  } catch {
    try {
      symlinkSync(outsideDir, junctionDir, 'dir');
      dirLinkCreated = true;
    } catch {
      // Ignore if OS denies directory link creation
    }
  }
  const keyJunc = normalizeKey(repoJunction);

  // 2. File symlink escape on .agents/memory/legacy.md (and non-regular directory entry fallback)
  const repoFileSym = join(tempRoot, 'repo-filesym');
  initTempGitRepo(repoFileSym);
  mkdirSync(join(repoFileSym, '.agents', 'memory'), { recursive: true });
  const linkFilePath = join(repoFileSym, '.agents', 'memory', 'legacy.md');
  let fileSymCreated = false;
  try {
    symlinkSync(outsideFile, linkFilePath, 'file');
    fileSymCreated = true;
  } catch {
    // Fallback to non-regular directory with legacy.md name if unprivileged Windows blocks file symlinks
    mkdirSync(linkFilePath, { recursive: true });
  }
  const keyFileSym = normalizeKey(repoFileSym);

  const reg = loadRegistry();
  reg.coordinators[keyJunc] = {
    key: keyJunc,
    conversationId: 'coord-junc',
    workspacePath: repoJunction,
    repoRoot: repoJunction,
    defaultBranch: 'dev',
    title: '[Coordinator] Junction',
  };
  reg.coordinators[keyFileSym] = {
    key: keyFileSym,
    conversationId: 'coord-filesym',
    workspacePath: repoFileSym,
    repoRoot: repoFileSym,
    defaultBranch: 'dev',
    title: '[Coordinator] FileSym',
  };
  saveRegistry(reg);

  assert.equal(dirLinkCreated, true, 'junction or directory symlink must be created on this platform');
  assert.deepEqual(listMemoryTopics(repoJunction, ''), [], 'listMemoryTopics must return empty for escaped .agents/memory junction');
  assert.throws(
    () => readMemoryTopic(repoJunction, '', 'legacy'),
    (err) => err?.code === 'SYMLINK_ESCAPE',
    'readMemoryTopic must reject junction/symlink .agents/memory directory before readFileSync',
  );
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoJunction,
        action: 'split_legacy_topic',
        topicId: 'legacy',
      }),
    (err) => err?.code === 'SYMLINK_ESCAPE',
  );

  assert.throws(
    () => readMemoryTopic(repoFileSym, '', 'legacy'),
    (err) => err?.code === 'SYMLINK_ESCAPE',
    fileSymCreated
      ? 'readMemoryTopic must reject symlinked legacy.md file before readFileSync'
      : 'readMemoryTopic must reject non-regular legacy.md entry',
  );
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoFileSym,
        action: 'split_legacy_topic',
        topicId: 'legacy',
      }),
    (err) => err?.code === 'SYMLINK_ESCAPE',
  );
  assert.equal(shim.readCalls().length, 0, 'symlink/junction/non-regular rejections must never invoke agentapi');
});

test('Issue #26 P1-2: explicit projectId conflict checks and registry re-read before fallback retry block mid-flight rebind/retire', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-legacy-p1-2-');
  const repoA = join(tempRoot, 'repo-a');
  const repoB = join(tempRoot, 'repo-b');
  initTempGitRepo(repoA);
  initTempGitRepo(repoB);
  writeMemoryTopic({
    baseDir: repoA,
    projectName: 'RepoA',
    topic: 'legacy',
    title: 'Legacy A',
    content: '# Legacy A\n\n- Rule 1.\n',
  });
  writeMemoryTopic({
    baseDir: repoA,
    projectName: 'RepoA',
    topic: 'legacy-2',
    title: 'Legacy A2',
    content: '# Legacy A2\n\n- Rule 2.\n',
  });

  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'coord-a-1',
    projectId: 'proj-a',
    workspacePath: repoA,
    repoRoot: repoA,
    defaultBranch: 'dev',
    title: '[Coordinator] RepoA',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'coord-b-1',
    projectId: 'proj-b',
    workspacePath: repoB,
    repoRoot: repoB,
    defaultBranch: 'dev',
    title: '[Coordinator] RepoB',
  };
  saveRegistry(reg);

  const shim = setupAgentApiCaptureShim(tempRoot);

  // 1. Conflicting explicit projectId fails closed without calling agentapi
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoA,
        projectId: 'proj-b',
        action: 'split_legacy_topic',
        topicId: 'legacy',
      }),
    /Cross-project access denied/,
  );
  // Even when coordRecord itself has no projectId, foreign bound projectId in reg.coordinators is still blocked
  const regNoProj = loadRegistry();
  delete regNoProj.coordinators[keyA].projectId;
  saveRegistry(regNoProj);
  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoA,
        projectId: 'proj-b',
        action: 'split_legacy_topic',
        topicId: 'legacy',
      }),
    /Cross-project access denied/,
  );
  assert.equal(shim.readCalls().length, 0);

  // 'outside-of-project' sentinel is ignored and never rejected as a conflicting foreign project
  regNoProj.coordinators[keyA].projectId = 'proj-a';
  saveRegistry(regNoProj);
  const okSentinel = await migrateProjectMemory({
    workspacePath: repoA,
    projectId: 'outside-of-project',
    action: 'split_legacy_topic',
    topicId: 'legacy',
  });
  assert.equal(okSentinel.ok, true);
  assert.equal(shim.readCalls().length, 1);

  // 2. Fallback retry re-reads registry: if coordinator rebounds/retires during first send failure, fallback retry is aborted fail-closed
  const registryFile = join(appDataDir, 'project-threads', 'registry.json');
  const mutatingLog = join(tempRoot, 'rebind-shim-calls.jsonl');
  const mutatingScript = join(tempRoot, 'rebind-mutating-agentapi.mjs');
  writeFileSync(
    mutatingScript,
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(mutatingLog)}, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8');
const reg = JSON.parse(readFileSync(${JSON.stringify(registryFile)}, 'utf8'));
const rec = reg.coordinators[${JSON.stringify(keyA)}];
rec.retiredCoordinatorIds = ['coord-a-1'];
rec.conversationId = 'coord-a-2-rebound';
writeFileSync(${JSON.stringify(registryFile)}, JSON.stringify(reg, null, 2), 'utf8');
process.stderr.write('transient projectId error');
process.exit(1);
`,
    'utf8',
  );
  const mutatingShim =
    process.platform === 'win32'
      ? join(tempRoot, 'mutating-agentapi.cmd')
      : join(tempRoot, 'mutating-agentapi.sh');
  if (process.platform === 'win32') {
    writeFileSync(mutatingShim, `@echo off\r\n"${process.execPath}" "${mutatingScript}" %*\r\n`, 'utf8');
  } else {
    writeFileSync(mutatingShim, `#!/usr/bin/env sh\n"${process.execPath}" "${mutatingScript}" "$@"\n`, {
      mode: 0o755,
    });
  }
  process.env.ANTIGRAVITY_AGENTAPI_EXE = mutatingShim;

  await assert.rejects(
    () =>
      migrateProjectMemory({
        workspacePath: repoA,
        action: 'split_legacy_topic',
        topicId: 'legacy-2',
      }),
    /has been retired|does not match|changed/i,
  );
  const mutatingCalls = readFileSync(mutatingLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean);
  assert.equal(mutatingCalls.length, 1, 'fallback retry MUST be aborted when registry coordinator changed mid-flight');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  claimCompletionSyncLocksInDb,
  claimInFlightLockInDb,
  closeStoreDb,
  DB_FILENAME,
  openRawDatabase,
  openStoreDb,
  queryCompletionSyncLocksByThread,
  runInWriteTransaction,
  writeRegistrySnapshotToDb,
} from '../lib/db.mjs';

const execFileAsync = promisify(execFile);
const WORKTREE_ROOT = resolve(import.meta.dirname, '..');
const DB_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'db.mjs')).href;
const STORE_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'store.mjs')).href;
const TRANSCRIPT_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'transcript.mjs')).href;

function seedSqliteRegistry(stateDir, reg) {
  const db = openStoreDb(stateDir);
  try {
    writeRegistrySnapshotToDb(db, reg, { countPerf: false });
  } finally {
    closeStoreDb(stateDir);
  }
}

function makeIsolatedEnv(prefix = 'pt-issue19-') {
  const root = makeTestTempDir(prefix);
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const brainDir = join(appDataDir, 'brain');
  const repoDir = join(root, 'repo');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(join(repoDir, '.agents', 'rules'), { recursive: true });
  return { root, geminiDir, appDataDir, stateDir, brainDir, repoDir };
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function sliceBetween(src, startMarker, endMarker, includeEnd = false) {
  const s = src.indexOf(startMarker);
  assert.ok(s >= 0, `Start marker not found: ${startMarker}`);
  const e = src.indexOf(endMarker, s + startMarker.length);
  assert.ok(e > s, `End marker not found: ${endMarker}`);
  return src.slice(s, includeEnd ? e + endMarker.length : e);
}

function readWorktreeFile(relPath) {
  return readFileSync(join(WORKTREE_ROOT, relPath), 'utf8');
}

function buildSeedRegistry({
  repoDir,
  activeCount = 3,
  archivedCount = 105,
  promptChars = 3400,
  allIdle = false,
  projectName = '',
}) {
  const projectId = 'proj-issue19';
  const scopeKey = process.platform === 'win32' ? resolve(repoDir).toLowerCase() : resolve(repoDir);
  const longPad = 'A detailed engineering investigation plan line. '.repeat(Math.ceil(promptChars / 46));
  const threads = {};
  for (let i = 1; i <= activeCount + archivedCount; i += 1) {
    const seq = i;
    const tid = `thr-${String(seq).padStart(3, '0')}`;
    const archived = i > activeCount;
    const convId = `conv-issue19-${String(seq).padStart(3, '0')}`;
    const updatedAt = new Date(Date.UTC(2026, 10, 1, 0, i % 60, 0)).toISOString();
    threads[tid] = {
      threadId: tid,
      localId: tid,
      projectSeq: seq,
      projectId,
      scopeKey,
      workspacePath: repoDir,
      workspaceKey: scopeKey,
      coordinatorId: 'conv-coord-19',
      conversationId: convId,
      title: `Task ${tid}`,
      taskPrompt: `# Heading for ${tid}\n\n${longPad.slice(0, promptChars)}`,
      model: 'Claude Sonnet 4.6',
      status: archived ? 'COMPLETED' : !allIdle && i === 1 ? 'RUNNING' : 'IDLE',
      createdAt: updatedAt,
      updatedAt,
      archived,
      ...(archived ? { archivedAt: updatedAt, completionSummary: `Done ${tid}` } : {}),
    };
  }
  return {
    version: 1,
    activeCoordinatorId: 'conv-coord-19',
    coordinators: {
      [scopeKey]: {
        conversationId: 'conv-coord-19',
        projectId,
        scopeKey,
        workspacePath: repoDir,
        workspaceKey: scopeKey,
        projectName,
        defaultBranch: 'dev',
        model: 'Claude Sonnet 4.6',
        registeredAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
    },
    projectSeqs: { [scopeKey]: activeCount + archivedCount },
    threads,
    decisions: [],
  };
}

function writeConversationTranscript(brainDir, convId, { entries = [], fullLines = null } = {}) {
  const logsDir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    entries.map((item) => JSON.stringify(item)).join('\n') + '\n',
    'utf8',
  );
  if (Array.isArray(fullLines)) {
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      fullLines.map((item) => JSON.stringify(item)).join('\n') + '\n',
      'utf8',
    );
  }
}

function buildToolHeavyTranscriptEntries(toolCount = 24) {
  const payloadPad = 'X'.repeat(350);
  const steps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: `# 子线程任务分配: [thr-001] Benchmark trace\n\n## 隔离工作区与 Git 分支\n- 分配的 Worktree 路径: \`/tmp/wt\`\n\n## 任务指令\nInspect ${toolCount} tool calls.\n`,
      created_at: '2026-11-29T01:00:00.000Z',
    },
  ];
  const toolCalls = [];
  const genericOutputs = [];
  for (let i = 0; i < toolCount; i += 1) {
    const isCmd = i % 2 === 0;
    toolCalls.push({
      id: `call-${i}`,
      name: isCmd ? 'run_command' : 'read_file',
      args: isCmd
        ? { CommandLine: `node --test suite-${i} # ${payloadPad}`, toolSummary: `Run suite ${i}` }
        : { Path: `/repo/src/mod-${i}.mjs`, StartLine: 1, EndLine: 90 },
    });
    genericOutputs.push({
      step_index: 2 + i,
      type: 'GENERIC',
      status: 'DONE',
      content: `Tool output #${i}: ${payloadPad}`,
      created_at: `2026-11-29T01:01:${String(i % 60).padStart(2, '0')}.000Z`,
    });
  }
  steps.push({
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    thinking: 'Inspecting modules and running checks.',
    tool_calls: toolCalls,
    created_at: '2026-11-29T01:00:30.000Z',
  });
  steps.push(...genericOutputs);
  steps.push({
    step_index: 2 + toolCount,
    type: 'PLANNER_RESPONSE',
    content: 'Finished all checks.\n\n### 线程总结\nCompleted trace benchmark.',
    created_at: '2026-11-29T01:05:00.000Z',
  });
  return steps;
}

async function runMainRouteProbe({ geminiDir, appDataDir, pluginRoot, requests }) {
  const mainUrl = pathToFileURL(join(WORKTREE_ROOT, 'sidecars', 'threads', 'main.mjs')).href;
  const script = `
    import { register } from 'node:module';
    const loaderSrc = \`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === 'sidecar_sdk') {
          return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(\\\`
            export class Response {
              constructor(body = '', init = {}) {
                this.body = body;
                this.status = init.status || 200;
                this.headers = init.headers || {};
              }
            }
            export class SidecarApp {
              constructor() {
                globalThis.__ptRoutes = { get: new Map(), post: new Map() };
              }
              api(path, handler, method = 'POST') {
                const m = String(method || 'POST').toUpperCase();
                if (m === 'GET') globalThis.__ptRoutes.get.set(path, handler);
                else globalThis.__ptRoutes.post.set(path, handler);
              }
              page() {}
              run() {}
            }
          \\\`) };
        }
        return nextResolve(specifier, context);
      }
    \`;
    register('data:text/javascript,' + encodeURIComponent(loaderSrc));
    await import(${JSON.stringify(mainUrl)});
    const reqs = ${JSON.stringify(requests)};
    const results = [];
    for (const r of reqs) {
      const m = String(r.method || 'GET').toUpperCase();
      const handler = m === 'GET' ? globalThis.__ptRoutes.get.get(r.path) : globalThis.__ptRoutes.post.get(r.path);
      if (!handler) throw new Error('Missing route ' + m + ' ' + r.path);
      const rawRes = await handler({ ...(r.query || {}), ...(r.body || {}) });
      const rawBody =
        rawRes && typeof rawRes === 'object' && 'body' in rawRes && typeof rawRes.body === 'string'
          ? rawRes.body
          : JSON.stringify(rawRes ?? {});
      const parsedJson =
        rawRes && typeof rawRes === 'object' && !('body' in rawRes)
          ? rawRes
          : JSON.parse(rawBody || '{}');
      results.push({
        path: r.path,
        status: rawRes?.status || 200,
        bodyBytes: Buffer.byteLength(rawBody, 'utf8'),
        json: parsedJson,
      });
    }
    console.log(JSON.stringify(results));
  `;
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', script],
    {
      env: buildTestChildEnv({
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        PROJECT_THREADS_PLUGIN_ROOT: pluginRoot,
      }),
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return JSON.parse(stdout.trim());
}

function createFakeAppDomContext(src) {
  const constCode = sliceBetween(src, 'const BOARD_POLL_MS =', 'const params =');
  const i18nCode = sliceBetween(src, 'const I18N = {', '// ---------- Crisp Monochrome');
  const iconsCode = sliceBetween(
    src,
    '// ---------- Crisp Monochrome',
    '// ---------- Application State ----------',
  );
  const appStateCode = sliceBetween(
    src,
    '// ---------- Application State ----------',
    '// ---------- DOM References ----------',
  );
  const appDomCode = sliceBetween(src, '// ---------- DOM References ----------', '  const esc = (s) =>');
  const escCode = sliceBetween(src, 'const esc = (s) =>', '  function getEffectiveScopeProjectId(');
  const scopeHelperCode = sliceBetween(
    src,
    'function getEffectiveScopeProjectId(',
    '  function resetScopeOnConversationChange(',
  );
  const timeCode = sliceBetween(src, 'function relTime(', '  function formatWatchdogPatrolTime(');
  const snippetCode = sliceBetween(
    src,
    'function normalizeActivityText(',
    '  function popoutToMainCanvas(',
  );
  const capCode = sliceBetween(src, 'function supportsDecisionCustomReply()', '// ---------- Rich Markdown');
  const mdCode = sliceBetween(
    src,
    'function extractFileExtBadge(',
    '  function optimisticallyMarkThreadIdle(',
  );
  const boardAndArchivedCode = sliceBetween(
    src,
    'function renderArchivedPane(',
    '// ---------- 1:1 Native Main Chat Matched Inline Thread Screen ----------',
  );
  const traceHtmlCode = sliceBetween(
    src,
    'function renderSkeletonLoader(',
    '  function getCurrentEffectiveSettings(',
  );
  const userMsgCode = sliceBetween(
    src,
    'function addExpandedUserMsgId(',
    '  async function sendChatFollowUp(',
  );
  const refreshCode = sliceBetween(
    src,
    'async function refreshBoard(',
    '  function setDrawerOpen(',
  );

  function parseTraceBoxesFromHtml(html) {
    const list = [];
    const re =
      /<details class="trace-box([^"]*)" data-trace-id="([^"]+)" data-live-tail="([01])"([^>]*)>[\s\S]*?<div class="trace-body" data-trace-hydrated="([01])">([\s\S]*?)<\/div>\s*<\/details>/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      const box = {
        dataset: { traceId: m[2], liveTail: m[3] },
        open: /\bopen\b/.test(m[4] || ''),
        _listeners: {},
        _body: {
          innerHTML: m[6] || '',
          dataset: { traceHydrated: m[5] },
          querySelectorAll: () => [],
          addEventListener: () => {},
        },
        querySelector: (sel) => (sel === '.trace-body' ? box._body : null),
        querySelectorAll: () => [],
        addEventListener: (ev, fn) => {
          box._listeners[ev] = fn;
        },
      };
      list.push(box);
    }
    return list;
  }

  function makeContainer(id = '') {
    let htmlVal = '';
    const el = {
      id,
      hidden: id === 'thread-screen' || id === 'settings-screen' || id === 'dispatch-drawer',
      disabled: false,
      value: '',
      checked: false,
      writeCount: 0,
      clientHeight: 600,
      scrollHeight: 600,
      scrollTop: 0,
      className: '',
      textContent: '',
      style: {},
      dataset: {},
      classList: {
        _set: new Set(),
        toggle(cls, force) {
          if (force === undefined) {
            if (this._set.has(cls)) this._set.delete(cls);
            else this._set.add(cls);
          } else if (force) {
            this._set.add(cls);
          } else {
            this._set.delete(cls);
          }
        },
        add(...cls) {
          cls.forEach((c) => this._set.add(c));
        },
        remove(...cls) {
          cls.forEach((c) => this._set.delete(c));
        },
        contains(c) {
          return this._set.has(c);
        },
      },
      _listeners: {},
      _loadEarlierBtn: null,
      _traceBoxes: [],
      addEventListener(ev, fn) {
        this._listeners[ev] = fn;
      },
      focus() {},
      blur() {},
      closest() {
        return null;
      },
      get innerHTML() {
        return htmlVal;
      },
      set innerHTML(v) {
        htmlVal = String(v || '');
        el.writeCount += 1;
        el._traceBoxes = parseTraceBoxesFromHtml(htmlVal);
        const btnMatch = htmlVal.match(/<button[^>]*id="btn-load-earlier"[^>]*>([\s\S]*?)<\/button>/);
        if (btnMatch) {
          el._loadEarlierBtn = {
            textContent: btnMatch[1],
            listeners: {},
            addEventListener: (ev, fn) => {
              el._loadEarlierBtn.listeners[ev] = fn;
            },
          };
        } else {
          el._loadEarlierBtn = null;
        }
      },
      querySelector: (sel) => {
        if (sel === 'button[data-action="load-earlier"]' || sel === '#btn-load-earlier') {
          return el._loadEarlierBtn;
        }
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel === 'details.trace-box') return el._traceBoxes;
        return [];
      },
    };
    return el;
  }

  const domById = new Map();
  function getDomById(id) {
    if (!domById.has(id)) domById.set(id, makeContainer(id));
    return domById.get(id);
  }
  const elChatStream = getDomById('chat-stream');
  const elArchivedList = getDomById('archived-list');
  const elThreadsCards = getDomById('threads-cards');
  const elBoardBody = getDomById('board-body');
  const elThreadScreen = getDomById('thread-screen');
  const elBoardScreen = getDomById('board-screen');

  const stateCalls = [];
  let apiStateImpl = async () => ({
    serverInfo: { apiRevision: 16, capabilities: ['compact_state_payload'] },
    scopeKey: '/repo',
    projectId: 'proj-1',
    coordinatorId: 'conv-coord',
    threads: [],
    archivedCount: 0,
    archivedDigest: '0:empty',
  });

  let fakeNow = Date.UTC(2026, 10, 29, 0, 0, 5);
  const FakeDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [fakeNow]));
    }
    static now() {
      return fakeNow;
    }
  };

  const sandbox = {
    Date: FakeDate,
    URLSearchParams,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Error,
    Promise,
    AbortController,
    setTimeout,
    clearTimeout,
    window: { getComputedStyle: () => ({ display: 'block' }) },
    document: { activeElement: null, getElementById: getDomById },
    location: { search: '' },
    isPanelHidden: (el) => Boolean(el?.hidden),
    curLocale: 'en',
    currentLang: 'en',
    scopeWorkspace: '/repo',
    scopeConversationId: 'conv-coord',
    scopeCoordinatorId: 'conv-coord',
    scopeProjectId: 'proj-1',
    isUserComposing: () => false,
    getScrollFollowLocked: () => false,
    isThreadActionFocused: () => false,
    isSettingsDraftDirty: () => false,
    getHostConvId: () => 'conv-coord',
    clearToast: () => {},
    clearExpiredToastOnRecovery: () => {},
    syncHostConversationScope: () => {},
    setLiveStatus: () => {},
    updateCoordinatorControls: () => {},
    syncSendButtonState: () => {},
    applyLocale: () => {},
    populateDispatchModelSelect: () => {},
    closePtModal: () => {},
    loadMemory: async () => {},
    loadSettingsData: async () => {},
    renderSwarmRow: (th) => `<div class="arch-row">${String(th?.threadId || '')}</div>`,
    renderWorktreeCard: () => '',
    renderThreadHeader: () => {},
    renderThreadTitleWithMeta: () => '',
    renderThreadHeaderHtml: () => '',
    renderThreadMetaRowHtml: () => '',
    renderThreadDetail: () => {},
    renderBoardStatusBar: () => {},
    renderBoardWatchdogChip: () => {},
    renderO2ThreadsSection: () => '',
    supportsBatchArchiveWorktrees: () => false,
    getArchivableWorktreeThreads: () => [],
    renderRunningCard: () => '',
    renderTasksCard: () => '',
    bindOverviewEvents: () => {},
    resolveBoardHeaderDisplay: () => ({ title: 'Repo', subtitle: '' }),
    fmtWorkedDuration: (s) => `${s}s`,
    autoResizeInput: () => {},
    setMemoryDirty: () => {},
    renderDecisionsPanel: () => {},
    renderScopeUi: () => {},
    renderCompModelBar: () => {},
    renderMemoryArea: () => {},
    renderSettingsPanel: () => {},
    showError: () => {},
    stopThread: async () => {},
    popoutThreadToMain: () => {},
    updateServerRevisionBanner: () => {},
    normalizeThreadType: (v) => (String(v || '').toLowerCase() === 'review' ? 'review' : 'dev'),
    normalizeThreadStatus: (v) => String(v || 'IDLE').toUpperCase(),
    formatModelDisplay: (v) => String(v || ''),
    formatDisplaySlug: (v) => String(v || ''),
    cleanText: (v) => String(v || ''),
    threadDisplayId: (t) => t?.localId || t?.threadId || '',
    canonicalThreadId: (t) => t?.threadId || '',
    renderMarkdownSafe: (txt) => `<p>${String(txt || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</p>`,
    bindStreamInteractiveElements: () => {},
    bindSubDetailsToggleEvents: () => {},
    closeModelMenu: () => {},
    refreshOpenThread: async () => ({}),
    renderThreadLoadingState: () => {},
    L: () => sandbox.I18N[sandbox.curLocale] || sandbox.I18N.en,
    fetchJsonWithTimeout: async (url) => {
      const u = String(url || '');
      const [pathPart, qsPart = ''] = u.split('?');
      const q = Object.fromEntries(new URLSearchParams(qsPart).entries());
      if (pathPart === '/api/state') {
        stateCalls.push(q);
        return { data: await apiStateImpl(q) };
      }
      if (pathPart === '/api/thread_messages') {
        return {
          data: {
            ok: true,
            thread: { threadId: q.threadId || 'thr-015', title: 'Archived', archived: true },
            items: [],
          },
        };
      }
      return { data: { ok: true } };
    },
    api: async (path, opts = {}) => {
      if (path === '/api/state') {
        stateCalls.push(opts.query || {});
        return apiStateImpl(opts.query || {});
      }
      if (path === '/api/thread_messages') {
        return {
          ok: true,
          thread: { threadId: opts.query?.threadId || 'thr-100', title: 'Archived', archived: true },
          items: [],
        };
      }
      return { ok: true };
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(
    [
      constCode,
      i18nCode,
      'sandboxI18N = I18N;',
      iconsCode,
      appStateCode,
      appDomCode,
      escCode,
      scopeHelperCode,
      timeCode,
      snippetCode,
      capCode,
      mdCode,
      boardAndArchivedCode,
      traceHtmlCode,
      userMsgCode,
      refreshCode
        .replace('} catch {', '} catch (err) { _lastRefreshErr = err;')
        .replace('} catch {', '} catch (err) { _lastArchivedErr = err;'),
      `this.vmGet = (k) => eval(k);`,
      `this.vmSet = (k, v) => { switch (k) {
        case 'currentTab': currentTab = v; break;
        case 'workspace': workspace = v; break;
        case 'activeScopeKey': activeScopeKey = v; break;
        case 'openThreadId': openThreadId = v; break;
        case 'openThreadObj': openThreadObj = v; break;
        case 'lastSnap': lastSnap = v; break;
        case 'cachedThreads': cachedThreads = v; break;
        case 'cachedArchivedThreads': cachedArchivedThreads = v; break;
        case 'cachedArchivedLoaded': cachedArchivedLoaded = v; break;
        case 'cachedArchivedDigest': cachedArchivedDigest = v; break;
        case 'cachedArchivedScopeKey': cachedArchivedScopeKey = v; break;
        default: throw new Error('Unknown vmSet key: ' + k);
      } };`,
    ].join('\n'),
    sandbox,
  );
  sandbox.I18N = sandbox.sandboxI18N;
  sandbox.elChatStream = elChatStream;
  sandbox.elArchivedList = elArchivedList;
  sandbox.elThreadsCards = elThreadsCards;
  sandbox.elBoardBody = elBoardBody;
  sandbox.elCntArchived = getDomById('cnt-archived');
  sandbox.elThreadScreen = elThreadScreen;
  sandbox.elBoardScreen = elBoardScreen;
  sandbox.expandedUserMsgIds = sandbox.vmGet('expandedUserMsgIds');
  sandbox.threadOpenState = sandbox.vmGet('threadOpenState');
  sandbox.pendingModelByThread = sandbox.vmGet('pendingModelByThread');
  sandbox.setApiStateImpl = (fn) => {
    apiStateImpl = fn;
  };
  sandbox.advanceClock = (ms) => {
    fakeNow += ms;
  };
  sandbox.getStateCalls = () => stateCalls;
  return sandbox;
}

test('Issue #19 P1-1 Backend & Sidecar /api/state slim payload + separated archived loading', async () => {
  const env = makeIsolatedEnv('pt-issue19-p1-1-');
  try {
    writeFileSync(
      join(env.repoDir, '.agents', 'rules', 'project-memory.md'),
      '# Project Memory\n\n' + 'Rule detail line for memory sizing benchmark.\n'.repeat(130),
      'utf8',
    );
    const seedReg = buildSeedRegistry({
      repoDir: env.repoDir,
      activeCount: 3,
      archivedCount: 105,
      promptChars: 3400,
    });
    seedSqliteRegistry(env.stateDir, seedReg);

    const store = await import(STORE_URL);
    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        store.resetStorePerfCaches();

        const compactState = await store.syncThreads({
          workspacePath: env.repoDir,
          coordinatorId: 'conv-coord-19',
          compact: true,
        });
        assert.equal(compactState.threads.length, 3);
        assert.equal(compactState.archivedCount, 105);
        assert.ok(compactState.archivedDigest && !compactState.archivedDigest.startsWith('0:'));
        assert.equal('taskPrompt' in compactState.threads[0], false);
        assert.ok(compactState.threads[0].taskSnippet.length > 0);
        assert.ok(compactState.threads[0].taskSnippet.length <= 160);
        assert.equal('content' in compactState.memory, false);

        const archivedState = await store.syncThreads({
          workspacePath: env.repoDir,
          coordinatorId: 'conv-coord-19',
          archivedOnly: true,
          compact: true,
        });
        assert.equal(archivedState.archivedCount, 105);
        assert.equal(archivedState.archivedThreads.length, 105);
        assert.equal(archivedState.archivedDigest, compactState.archivedDigest);
        assert.equal('taskPrompt' in archivedState.archivedThreads[0], false);

        const legacyFullState = await store.syncThreads({
          workspacePath: env.repoDir,
          coordinatorId: 'conv-coord-19',
          includeArchived: true,
        });
        assert.equal(legacyFullState.threads.length, 108);
        assert.ok(legacyFullState.threads[0].taskPrompt.length >= 3000);
        assert.ok(legacyFullState.memory.content.length > 4000);
      },
    );

    const routeResponses = await runMainRouteProbe({
      geminiDir: env.geminiDir,
      appDataDir: env.appDataDir,
      pluginRoot: WORKTREE_ROOT,
      requests: [
        {
          method: 'GET',
          path: '/api/state',
          query: { workspace: env.repoDir, coordinatorId: 'conv-coord-19' },
        },
        {
          method: 'GET',
          path: '/api/state',
          query: {
            workspace: env.repoDir,
            coordinatorId: 'conv-coord-19',
            compact: '0',
            includeArchived: '1',
          },
        },
        {
          method: 'GET',
          path: '/api/state',
          query: {
            workspace: env.repoDir,
            coordinatorId: 'conv-coord-19',
            archivedOnly: '1',
          },
        },
        {
          method: 'GET',
          path: '/api/thread_messages',
          query: {
            threadId: 'thr-001',
            workspacePath: env.repoDir,
          },
        },
      ],
    });

    const [defaultState, fullLegacyState, archivedOnlyRes, detailRes] = routeResponses;
    assert.equal(defaultState.json.serverInfo.apiRevision, 48);
    assert.equal(defaultState.json.serverInfo.capabilities.includes('compact_state_payload'), true);
    assert.equal(defaultState.json.threads.length, 3);
    assert.equal(defaultState.json.archivedCount, 105);
    assert.ok(defaultState.bodyBytes < 60 * 1024, `Expected <60KB, got ${defaultState.bodyBytes}`);
    const savings = 1 - defaultState.bodyBytes / fullLegacyState.bodyBytes;
    assert.ok(
      savings >= 0.85,
      `Expected >=85% payload reduction vs compact=0&includeArchived=1 (${defaultState.bodyBytes} vs ${fullLegacyState.bodyBytes}, ratio=${savings.toFixed(3)})`,
    );

    assert.equal(archivedOnlyRes.json.archivedThreads.length, 105);
    assert.equal(archivedOnlyRes.json.archivedCount, 105);
    assert.equal('taskPrompt' in archivedOnlyRes.json.archivedThreads[0], false);

    assert.equal(detailRes.json.ok, true);
    assert.ok(detailRes.json.thread.taskPrompt.length >= 3000);
  } finally {
    removeTestTempDir(env.root);
  }
});

test('Issue #19 P1-1 Frontend VM: skips archived DOM rebuilds on 30s timeBucket tick and keeps archived drawer open', async () => {
  const appSrc = readWorktreeFile('sidecars/threads/app.js');
  const sb = createFakeAppDomContext(appSrc);

  const archivedFixtures = Array.from({ length: 105 }, (_, idx) => ({
    threadId: `thr-${String(idx + 10).padStart(3, '0')}`,
    localId: `thr-${String(idx + 10).padStart(3, '0')}`,
    title: `Archived ${idx}`,
    taskSnippet: `Snippet ${idx}`,
    status: 'COMPLETED',
    archived: true,
    updatedAt: '2026-11-28T23:00:00.000Z',
  }));
  const activeFixtures = [
    {
      threadId: 'thr-001',
      localId: 'thr-001',
      title: 'Running thread',
      taskSnippet: 'Active snippet',
      status: 'RUNNING',
      archived: false,
      updatedAt: '2026-11-29T00:00:00.000Z',
    },
  ];

  sb.setApiStateImpl(async (q) => {
    if (String(q.archivedOnly || '') === '1') {
      return {
        serverInfo: { apiRevision: 16, capabilities: ['compact_state_payload'] },
        scopeKey: '/repo',
        projectId: 'proj-1',
        coordinatorId: 'conv-coord',
        threads: archivedFixtures,
        archivedThreads: archivedFixtures,
        archivedCount: archivedFixtures.length,
        archivedDigest: '105:digest-v1',
      };
    }
    return {
      serverInfo: { apiRevision: 16, capabilities: ['compact_state_payload'] },
      scopeKey: '/repo',
      projectId: 'proj-1',
      coordinatorId: 'conv-coord',
      threads: activeFixtures,
      archivedCount: archivedFixtures.length,
      archivedDigest: '105:digest-v1',
    };
  });

  sb.vmSet('currentTab', 'threads');
  sb.vmSet('workspace', '/repo');
  sb.vmSet('activeScopeKey', '/repo');
  await sb.refreshBoard(true);
  assert.equal(sb._lastRefreshErr || null, null, sb._lastRefreshErr?.stack || '');
  assert.equal(sb.getStateCalls().length, 1);
  assert.equal(sb.getStateCalls()[0].includeArchived, '0');
  assert.equal(sb.elArchivedList.writeCount, 0);
  const cardsWritesAfterInit = sb.elThreadsCards.writeCount;
  assert.ok(cardsWritesAfterInit >= 1);

  // Same 30s timeBucket poll skips #threads-cards and #archived-list rebuilds
  await sb.refreshBoard(false);
  assert.equal(sb.elThreadsCards.writeCount, cardsWritesAfterInit);
  assert.equal(sb.elArchivedList.writeCount, 0);

  // Advance clock by 35s to cross a 30s tick while staying on Board tab (#36: relative times update in-place via data-rel-ts, zero full DOM rebuild)
  sb.advanceClock(35000);
  await sb.refreshBoard(false);
  assert.equal(sb.elArchivedList.writeCount, 0, '#archived-list must NOT rebuild on 30s ticks');
  assert.equal(
    sb.elThreadsCards.writeCount,
    cardsWritesAfterInit,
    '#threads-cards must NOT rebuild across 30s boundaries (#36 in-place relative time)',
  );

  // Open an archived thread drawer and confirm steady-state poll does not close it
  await sb.openThreadDrawer('thr-015');
  assert.equal(sb.elThreadScreen.hidden, false);
  await sb.refreshBoard(false);
  assert.equal(sb.elThreadScreen.hidden, false, 'Opened archived thread drawer must stay open across board polls');

  // Switch to Archived tab: fetches archivedOnly=1 once, renders 105 items, skips re-fetch when digest matches
  sb.vmSet('currentTab', 'archived');
  const callsBeforeArch = sb.getStateCalls().length;
  await sb.loadArchivedThreads({ scopeKey: '/repo', expectedDigest: '105:digest-v1' });
  assert.equal(sb._lastArchivedErr || null, null, sb._lastArchivedErr?.stack || '');
  assert.equal(sb.getStateCalls().length, callsBeforeArch + 1);
  assert.equal(sb.getStateCalls()[sb.getStateCalls().length - 1].archivedOnly, '1');
  assert.equal(sb.elArchivedList.writeCount, 1);
  // #36/#76: initial archived batch renders first 20 items (thr-010..thr-029) + Load more button, deferring tail (thr-114)
  assert.ok(sb.elArchivedList.innerHTML.includes('thr-010'));
  assert.ok(sb.elArchivedList.innerHTML.includes('thr-029'));
  assert.equal(sb.elArchivedList.innerHTML.includes('thr-114'), false);
  assert.ok(sb.elArchivedList.innerHTML.includes('btn-arch-load-more'));

  // Calling refreshBoard while digest unchanged must not refetch archivedOnly or rebuild #archived-list
  const callsAfterArchLoad = sb.getStateCalls().length;
  await sb.refreshBoard(false);
  const newCalls = sb.getStateCalls().slice(callsAfterArchLoad);
  assert.equal(
    newCalls.some((q) => String(q.archivedOnly || '') === '1'),
    false,
  );
  assert.equal(sb.elArchivedList.writeCount, 1);
});

test('Issue #19 P1-2 Transcript dual-dimension LRU byte budget and GENERIC full-index pruning', async () => {
  const env = makeIsolatedEnv('pt-issue19-p1-2-');
  try {
    const transcript = await import(TRANSCRIPT_URL);
    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        transcript.resetTranscriptCaches({ resetLimits: true });
        const defaults = transcript.getTranscriptCacheStats();
        assert.equal(defaults.maxBytes, transcript.TRANSCRIPT_CACHE_MAX_BYTES);
        assert.equal(defaults.maxBytes, 48 * 1024 * 1024);

        // Configure tight global byte budget (14 KB) and verify LRU eviction by byte weight
        transcript.configureTranscriptCache({ maxEntries: 256, maxBytes: 14000 });
        for (let i = 1; i <= 5; i += 1) {
          const cid = `conv-lru-${i}`;
          const pad = String.fromCharCode(65 + i).repeat(350);
          const steps = [
            {
              step_index: 0,
              type: 'USER_INPUT',
              content: `Task ${cid}`,
              created_at: '2026-11-29T00:00:00.000Z',
            },
            {
              step_index: 1,
              type: 'PLANNER_RESPONSE',
              tool_calls: Array.from({ length: 4 }, (_, k) => ({
                id: `${cid}-c${k}`,
                name: 'run_command',
                args: { CommandLine: `echo ${cid}-${k} ${pad}`, toolSummary: `Run ${cid}-${k}` },
              })),
              created_at: '2026-11-29T00:00:01.000Z',
            },
            ...Array.from({ length: 4 }, (_, k) => ({
              step_index: 2 + k,
              type: 'GENERIC',
              status: 'DONE',
              content: `out ${cid}-${k} ${pad}`,
              created_at: `2026-11-29T00:00:0${2 + k}.000Z`,
            })),
          ];
          writeConversationTranscript(env.brainDir, cid, { entries: steps });
        }

        // Load c1, c2, then touch c1 again so c2 is LRU before loading c3..c5
        transcript.parseThreadTranscript('conv-lru-1');
        transcript.parseThreadTranscript('conv-lru-2');
        transcript.parseThreadTranscript('conv-lru-1');
        transcript.parseThreadTranscript('conv-lru-3');
        transcript.parseThreadTranscript('conv-lru-4');
        transcript.parseThreadTranscript('conv-lru-5');

        const stats = transcript.getTranscriptCacheStats();
        assert.ok(
          stats.totalBytes <= 14000,
          `Expected totalBytes <= 14000 under global byte cap, got ${stats.totalBytes}`,
        );
        assert.ok(stats.timeline < 5, `Expected byte-pressure LRU eviction, timeline=${stats.timeline}`);
        assert.ok(stats.bytesByPool.timeline > 0);

        // Truncated non-GENERIC recovery ignores huge GENERIC lines when fullOnlyNonGeneric=true
        transcript.resetTranscriptCaches({ resetLimits: true });
        const hugeGenericBlob = 'G'.repeat(6000);
        const fullConv = 'conv-full-opt';
        writeConversationTranscript(env.brainDir, fullConv, {
          entries: [
            {
              step_index: 0,
              type: 'USER_INPUT',
              content: 'hello',
              created_at: '2026-11-29T02:00:00.000Z',
            },
            {
              step_index: 1,
              type: 'GENERIC',
              content: 'short generic summary',
              truncated_fields: ['content'],
              created_at: '2026-11-29T02:00:01.000Z',
            },
            {
              step_index: 2,
              type: 'PLANNER_RESPONSE',
              content: 'truncated',
              truncated_fields: ['content'],
              created_at: '2026-11-29T02:00:02.000Z',
            },
          ],
          fullLines: [
            {
              step_index: 0,
              type: 'USER_INPUT',
              content: 'hello',
              created_at: '2026-11-29T02:00:00.000Z',
            },
            {
              step_index: 1,
              type: 'GENERIC',
              content: hugeGenericBlob,
              created_at: '2026-11-29T02:00:01.000Z',
            },
            {
              step_index: 2,
              type: 'PLANNER_RESPONSE',
              content: 'RECOVERED_NON_GENERIC_CONTENT',
              created_at: '2026-11-29T02:00:02.000Z',
            },
          ],
        });
        const parsed = transcript.parseThreadTranscript(fullConv);
        const assistantMsgs = parsed.items.filter((x) => x.kind === 'assistant');
        assert.ok(assistantMsgs.some((m) => String(m.text || '').includes('RECOVERED_NON_GENERIC_CONTENT')));
        const postFullStats = transcript.getTranscriptCacheStats();
        assert.ok(
          postFullStats.bytesByPool.fullTranscript < 4000,
          `Expected GENERIC full lines skipped (bytes=${postFullStats.bytesByPool.fullTranscript})`,
        );
      },
    );
  } finally {
    removeTestTempDir(env.root);
  }
});

test('Issue #19 P1-3 Zero trace.calls double serialization + Frontend lazy hydration & history pagination', async () => {
  const env = makeIsolatedEnv('pt-issue19-p1-3-');
  try {
    const transcript = await import(TRANSCRIPT_URL);
    const seedReg = buildSeedRegistry({
      repoDir: env.repoDir,
      activeCount: 1,
      archivedCount: 0,
      promptChars: 3200,
    });
    seedSqliteRegistry(env.stateDir, seedReg);
    const toolSteps = buildToolHeavyTranscriptEntries(24);
    writeConversationTranscript(env.brainDir, 'conv-issue19-001', { entries: toolSteps });

    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        transcript.resetTranscriptCaches({ resetLimits: true });
        const parsed = transcript.parseThreadTranscript('conv-issue19-001');
        const traces = parsed.items.filter((x) => x.kind === 'trace');
        assert.equal(traces.length, 1);
        assert.equal(traces[0].entries.filter((e) => e.kind === 'tool').length, 24);
        assert.equal('calls' in traces[0], false, 'trace.calls must be omitted to eliminate double serialization');

        const slimJson = JSON.stringify(traces[0]);
        const duplicatedJson = JSON.stringify({ ...traces[0], calls: traces[0].entries });
        const reduction = 1 - Buffer.byteLength(slimJson) / Buffer.byteLength(duplicatedJson);
        assert.ok(
          reduction >= 0.45,
          `Expected >=45% trace JSON reduction without calls duplication, got ${(reduction * 100).toFixed(1)}%`,
        );
      },
    );

    const [detailRes] = await runMainRouteProbe({
      geminiDir: env.geminiDir,
      appDataDir: env.appDataDir,
      pluginRoot: WORKTREE_ROOT,
      requests: [
        {
          method: 'GET',
          path: '/api/thread_messages',
          query: { threadId: 'thr-001', workspacePath: env.repoDir },
        },
      ],
    });
    const apiTraces = detailRes.json.items.filter((x) => x.kind === 'trace');
    assert.equal(apiTraces.length, 1);
    assert.equal('calls' in apiTraces[0], false);
    assert.ok(detailRes.json.thread.taskPrompt.length >= 3000);

    // Frontend VM: collapsed lazy trace hydration + 95-item paginated window + 3-locale I18N
    const appSrc = readWorktreeFile('sidecars/threads/app.js');
    const sb = createFakeAppDomContext(appSrc);
    for (const loc of ['en', 'zh-CN', 'zh-TW']) {
      const label = sb.I18N[loc].loadEarlierMessages(55, 40);
      assert.ok(typeof label === 'string' && label.length > 0);
      assert.equal(label.includes('\u00B7'), false, `${loc} loadEarlierMessages must not contain U+00B7`);
    }

    const items95 = [];
    for (let i = 0; i < 94; i += 1) {
      if (i % 5 === 0) {
        items95.push({
          id: `trace-${i}`,
          kind: 'trace',
          entries: [{ kind: 'tool', toolName: 'run_command', commandLine: `cmd-${i}`, output: `out-${i}` }],
        });
      } else {
        items95.push({
          id: `msg-${i}`,
          kind: i % 2 === 0 ? 'user' : 'assistant',
          text: `Message body #${i}`,
          stepIndex: i,
        });
      }
    }
    items95.push({
      id: 'opt-pending-1',
      kind: 'user',
      text: 'Latest pending follow-up',
      pending: true,
    });

    sb.elChatStream.scrollHeight = 2000;
    sb.elChatStream.scrollTop = 0;
    sb.renderThreadItems(items95, true);

    assert.equal(sb.elChatStream.querySelector('button[data-action="load-earlier"]') !== null, true);
    assert.ok(sb.elChatStream.innerHTML.includes('Latest pending follow-up'));
    assert.equal(sb.elChatStream.innerHTML.includes('Message body #1'), false);

    // Collapsed traces must not eagerly render inner tool entries
    const traceBoxes = sb.elChatStream.querySelectorAll('details.trace-box');
    const collapsedBox = traceBoxes.find((b) => !b.open);
    assert.ok(collapsedBox, 'Expected collapsed trace box in visible window');
    assert.equal(collapsedBox._body.dataset.traceHydrated, '0');
    assert.equal(collapsedBox._body.innerHTML, '');

    // Toggle open -> lazy hydration fills body HTML and flips data-trace-hydrated="1"
    collapsedBox.open = true;
    collapsedBox._listeners.toggle();
    assert.equal(collapsedBox._body.dataset.traceHydrated, '1');
    assert.ok(collapsedBox._body.innerHTML.includes('trace-step'));

    // Paginate earlier batch and verify scroll-from-bottom preservation
    sb.elChatStream.scrollHeight = 2000;
    sb.elChatStream.scrollTop = 120;
    const prevClick = sb.elChatStream._loadEarlierBtn.listeners.click;
    // Simulate DOM height growth upon prepending earlier messages by spying scrollHeight getter
    let virtualHeight = 2000;
    Object.defineProperty(sb.elChatStream, 'scrollHeight', {
      get() {
        return virtualHeight;
      },
      set() {},
      configurable: true,
    });
    const origRender = sb.renderThreadItems;
    sb.renderThreadItems = function patched(items, forceBottom, opts) {
      virtualHeight = 3500;
      return origRender.call(this, items, forceBottom, opts);
    };
    // Trigger click handler which captured old prevH=2000, prevTop=120 before calling renderThreadItems
    virtualHeight = 2000;
    prevClick();
    assert.equal(sb.elChatStream.scrollTop, 120 + (3500 - 2000));
    assert.ok(sb.elChatStream.innerHTML.includes('Message body #16'));
    assert.ok(sb.elChatStream.querySelector('button[data-action="load-earlier"]') !== null);

    // Click second time -> loads all 95 items and removes #btn-load-earlier
    sb.renderThreadItems = origRender;
    sb.elChatStream._loadEarlierBtn.listeners.click();
    assert.ok(sb.elChatStream.innerHTML.includes('Message body #1'));
    assert.equal(sb.elChatStream.querySelector('button[data-action="load-earlier"]'), null);
  } finally {
    removeTestTempDir(env.root);
  }
});

test('Issue #19 P2-1 & P2-2: loadRegistry statSync cache, safe sync-claims pruning, & UI Map bounds', async () => {
  const env = makeIsolatedEnv('pt-issue19-p2-');
  try {
    const store = await import(STORE_URL);
    const seedReg = buildSeedRegistry({
      repoDir: env.repoDir,
      activeCount: 2,
      archivedCount: 1,
      promptChars: 200,
      allIdle: true,
    });
    seedSqliteRegistry(env.stateDir, seedReg);

    const claimsDir = join(env.stateDir, 'sync-claims');
    const nowMs = Date.now();
    const oneHourAgoMs = nowMs - 60 * 60 * 1000;
    const eightDaysAgoMs = nowMs - 8 * 24 * 60 * 60 * 1000;

    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        // Settle initial schema defaults on disk, then reset perf counters for Stage 2 hot-path & loadRegistry cache verification
        await store.syncThreads({
          workspacePath: env.repoDir,
          coordinatorId: 'conv-coord-19',
          compact: true,
        });
        store.resetStorePerfCaches();

        await store.syncThreads({
          workspacePath: env.repoDir,
          coordinatorId: 'conv-coord-19',
          compact: true,
        });
        const afterSyncPerf = store.getStorePerfCounters();
        assert.equal(afterSyncPerf.dbFullSnapshotReads, 0, 'Stage 2 syncThreads must avoid full snapshot reads');
        assert.equal(afterSyncPerf.dbFullSnapshotWrites, 0, 'Stage 2 syncThreads must avoid full snapshot writes');
        assert.ok(afterSyncPerf.dbQueries > 0);

        store.resetStorePerfCaches();
        store.loadRegistry();
        const afterFirst = store.getStorePerfCounters();
        assert.equal(afterFirst.registryDiskReads, 1, `Expected 1 cold snapshot read, got ${afterFirst.registryDiskReads}`);

        store.loadRegistry();
        const afterSecond = store.getStorePerfCounters();
        assert.equal(afterSecond.registryDiskReads, afterFirst.registryDiskReads);
        assert.ok(afterSecond.registryCacheHits >= afterFirst.registryCacheHits + 1);

        // Caller mutation isolation
        const regCopy = store.loadRegistry();
        regCopy.threads['thr-001'].title = 'MUTATED_LOCALLY';
        assert.notEqual(store.loadRegistry().threads['thr-001'].title, 'MUTATED_LOCALLY');

        // External SQLite WAL write invalidates PRAGMA data_version cache immediately
        const dbPath = join(env.stateDir, DB_FILENAME);
        const diskMod = structuredClone(store.loadRegistry({ bypassCache: true }));
        diskMod.threads['thr-001'].title = 'EXTERNAL_UPDATED';
        const extDb = openRawDatabase(dbPath);
        try {
          runInWriteTransaction(extDb, (txDb) => {
            writeRegistrySnapshotToDb(txDb, diskMod);
          });
        } finally {
          extDb.close();
        }
        assert.equal(store.loadRegistry().threads['thr-001'].title, 'EXTERNAL_UPDATED');

        // Seed SQLite in_flight_locks sync_claim rows & verify pruning preserves active recent lock while cleaning expired/archived/orphan
        const db = openStoreDb();
        assert.equal(
          claimInFlightLockInDb(db, {
            lockKind: 'sync_claim',
            lockKey: 'thr-001:step:5',
            ownerPid: process.pid,
            claimToken: 'tok-act-recent',
            state: 'active',
            meta: { threadId: 'thr-001', stepIndex: 5 },
            nowMs: oneHourAgoMs,
            ttlMs: 7 * 24 * 60 * 60 * 1000,
          }).claimed,
          true,
        );
        assert.equal(
          claimInFlightLockInDb(db, {
            lockKind: 'sync_claim',
            lockKey: 'thr-001:step:0',
            ownerPid: process.pid,
            claimToken: 'tok-act-old',
            state: 'active',
            meta: { threadId: 'thr-001', stepIndex: 0 },
            nowMs: eightDaysAgoMs,
            ttlMs: 30_000,
          }).claimed,
          true,
        );
        assert.equal(
          claimInFlightLockInDb(db, {
            lockKind: 'sync_claim',
            lockKey: 'thr-003:hash:abcdef12',
            ownerPid: process.pid,
            claimToken: 'tok-arch-recent',
            state: 'active',
            meta: { threadId: 'thr-003', bodyHash: 'abcdef12' },
            nowMs: oneHourAgoMs,
            ttlMs: 30_000,
          }).claimed,
          true,
        );
        assert.equal(
          claimInFlightLockInDb(db, {
            lockKind: 'sync_claim',
            lockKey: 'thr-999:step:2',
            ownerPid: process.pid,
            claimToken: 'tok-orphan-old',
            state: 'active',
            meta: { threadId: 'thr-999', stepIndex: 2 },
            nowMs: eightDaysAgoMs,
            ttlMs: 30_000,
          }).claimed,
          true,
        );

        const pruneRes = store.pruneSyncClaims({ reg: diskMod, nowMs, force: true });
        assert.equal(pruneRes.pruned, 3);
        assert.equal(queryCompletionSyncLocksByThread(db, 'thr-001').map((r) => r.lock_key).join(','), 'thr-001:step:5');
        assert.equal(queryCompletionSyncLocksByThread(db, 'thr-003').length, 0);
        assert.equal(queryCompletionSyncLocksByThread(db, 'thr-999').length, 0);
        assert.equal(existsSync(claimsDir), false, 'Stage 2 must not create sync-claims disk directory');

        // Periodic claim pruning inside syncThreads has ZERO disk readdir scans
        store.resetStorePerfCaches();
        await store.syncThreads({
          workspacePath: env.repoDir,
          coordinatorId: 'conv-coord-19',
          compact: true,
          backgroundSideEffects: true,
        });
        const readdirFirst = store.getStorePerfCounters().claimsReaddirCount;
        await store.syncThreads({
          workspacePath: env.repoDir,
          coordinatorId: 'conv-coord-19',
          compact: true,
          backgroundSideEffects: true,
        });
        const readdirSecond = store.getStorePerfCounters().claimsReaddirCount;
        assert.equal(readdirFirst, 0, 'Stage 2 eliminates disk sync-claims readdir completely');
        assert.equal(readdirSecond, 0);

        // Anti-replay intact while thr-001 is active; archiving thr-001 removes its remaining claim
        writeConversationTranscript(env.brainDir, 'conv-issue19-001', {
          entries: [
            { role: 'user', type: 'USER_INPUT', content: 'hi', timestamp: '2026-11-29T00:00:00.000Z' },
            { role: 'assistant', type: 'PLANNER_RESPONSE', content: 'done\n\n### 线程总结\nok', timestamp: '2026-11-29T00:00:05.000Z' },
            ...Array.from({ length: 4 }, (_, k) => ({
              role: 'assistant',
              type: 'GENERIC',
              content: `pad-${k}`,
              timestamp: '2026-11-29T00:00:06.000Z',
            })),
          ],
        });
        const archRes = await store.archiveThread({
          threadId: 'thr-001',
          workspacePath: env.repoDir,
          coordinatorId: 'conv-coord-19',
        });
        assert.equal(archRes.ok, true);
        assert.equal(queryCompletionSyncLocksByThread(openStoreDb(), 'thr-001').length, 0);
      },
    );

    // P2-2: expandedUserMsgIds LRU=200 + reset clears + pruneThreadUiCaches
    const appSrc = readWorktreeFile('sidecars/threads/app.js');
    const sb = createFakeAppDomContext(appSrc);
    for (let i = 0; i < 240; i += 1) {
      sb.addExpandedUserMsgId(`u-${i}`);
    }
    assert.equal(sb.expandedUserMsgIds.size, 200);
    assert.equal(sb.expandedUserMsgIds.has('u-0'), false);
    assert.equal(sb.expandedUserMsgIds.has('u-39'), false);
    assert.equal(sb.expandedUserMsgIds.has('u-40'), true);
    assert.equal(sb.expandedUserMsgIds.has('u-239'), true);

    await sb.openThreadDrawer('thr-001');
    assert.equal(sb.expandedUserMsgIds.size, 0);
    sb.addExpandedUserMsgId('u-live');
    sb.closeThreadDrawer();
    assert.equal(sb.expandedUserMsgIds.size, 0);

    sb.addExpandedUserMsgId('u-ws');
    sb.pendingModelByThread.set('thr-002', 'model-x');
    sb.resetScopeOnWorkspaceChange('/other-repo');
    assert.equal(sb.expandedUserMsgIds.size, 0);
    assert.equal(sb.pendingModelByThread.size, 0);

    sb.threadOpenState.set('thr-002', true);
    sb.threadOpenState.set('thr-archived', true);
    sb.threadOpenState.set('thr-missing', false);
    sb.pendingModelByThread.set('thr-002', 'm-active');
    sb.pendingModelByThread.set('thr-archived', 'm-old');
    sb.pruneThreadUiCaches({
      threads: [
        { threadId: 'thr-002', archived: false },
        { threadId: 'thr-archived', archived: true },
      ],
    });
    assert.equal(sb.threadOpenState.has('thr-002'), true);
    assert.equal(sb.threadOpenState.has('thr-archived'), false);
    assert.equal(sb.threadOpenState.has('thr-missing'), false);
    assert.equal(sb.pendingModelByThread.has('thr-002'), true);
    assert.equal(sb.pendingModelByThread.has('thr-archived'), false);
  } finally {
    removeTestTempDir(env.root);
  }
});

test('Issue #19 thr-156 P1-1 & P2-1 regression: unarchive counter/cache sync, archivedDigest fields, and openThreadId UI prune exemption', async () => {
  const env = makeIsolatedEnv('pt-issue19-thr156-p1-1-');
  try {
    const store = await import(STORE_URL);
    const seedReg = buildSeedRegistry({
      repoDir: env.repoDir,
      activeCount: 1,
      archivedCount: 2,
      promptChars: 300,
      allIdle: true,
    });
    const dbPath = join(env.stateDir, DB_FILENAME);
    const writeArchReg = (mutateFn) => {
      const copy = structuredClone(seedReg);
      mutateFn(copy);
      store.resetStorePerfCaches();
      const rawDb = openRawDatabase(dbPath);
      try {
        runInWriteTransaction(rawDb, (txDb) => {
          writeRegistrySnapshotToDb(txDb, copy);
        });
      } finally {
        rawDb.close();
      }
    };

    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        writeArchReg(() => {});
        const base = await store.syncThreads({
          workspacePath: env.repoDir,
          coordinatorId: 'conv-coord-19',
          compact: true,
        });

        const mutations = [
          (r) => { r.threads['thr-002'].lastSummary = 'Backfilled lastSummary'; },
          (r) => { r.threads['thr-002'].completionSummary = 'Backfilled completionSummary'; },
          (r) => { r.threads['thr-002'].taskPrompt = 'Updated prompt triggers new snippet'; },
          (r) => { r.threads['thr-002'].branch = 'thread/thr-002-feat'; },
          (r) => { r.threads['thr-002'].git = { aheadCount: 3, merged: false }; },
          (r) => { r.threads['thr-002'].git = { aheadCount: 0, merged: true, mergeMethod: 'cherry-pick' }; },
          (r) => { r.threads['thr-002'].pushedToCoordinatorAt = '2026-11-29T05:00:00.000Z'; },
          (r) => { r.threads['thr-002'].notifiedCoordinatorAt = '2026-11-29T05:01:00.000Z'; },
        ];
        for (const [idx, mutFn] of mutations.entries()) {
          writeArchReg(mutFn);
          const next = await store.syncThreads({
            workspacePath: env.repoDir,
            coordinatorId: 'conv-coord-19',
            compact: true,
          });
          assert.notEqual(
            next.archivedDigest,
            base.archivedDigest,
            `archivedDigest must change for mutation #${idx}`,
          );
        }
      },
    );

    const appSrc = readWorktreeFile('sidecars/threads/app.js');
    const sb = createFakeAppDomContext(appSrc);
    let serverScenario = {
      active: [
        { threadId: 'thr-001', localId: 'thr-001', title: 'Active 1', status: 'IDLE', archived: false, updatedAt: '2026-11-29T00:00:00.000Z' },
      ],
      archived: [
        { threadId: 'thr-010', localId: 'thr-010', title: 'Arch 10', taskSnippet: 'S10', status: 'COMPLETED', archived: true, updatedAt: '2026-11-29T00:00:00.000Z' },
        { threadId: 'thr-011', localId: 'thr-011', title: 'Arch 11', taskSnippet: 'S11', status: 'COMPLETED', archived: true, updatedAt: '2026-11-29T00:00:01.000Z' },
        { threadId: 'thr-012', localId: 'thr-012', title: 'Arch 12', taskSnippet: 'S12', status: 'COMPLETED', archived: true, updatedAt: '2026-11-29T00:00:02.000Z' },
      ],
      archivedCount: 3,
      archivedDigest: '3:v1',
    };
    sb.setApiStateImpl(async (q) => {
      if (String(q.archivedOnly || '') === '1') {
        return {
          serverInfo: { apiRevision: 16, capabilities: ['compact_state_payload'] },
          scopeKey: '/repo',
          projectId: 'proj-1',
          coordinatorId: 'conv-coord',
          threads: serverScenario.archived,
          archivedThreads: serverScenario.archived,
          archivedCount: serverScenario.archivedCount,
          archivedDigest: serverScenario.archivedDigest,
        };
      }
      return {
        serverInfo: { apiRevision: 16, capabilities: ['compact_state_payload'] },
        scopeKey: '/repo',
        projectId: 'proj-1',
        coordinatorId: 'conv-coord',
        threads: serverScenario.active,
        archivedCount: serverScenario.archivedCount,
        archivedDigest: serverScenario.archivedDigest,
      };
    });

    sb.vmSet('workspace', '/repo');
    sb.vmSet('activeScopeKey', '/repo');
    sb.vmSet('currentTab', 'archived');
    await sb.refreshBoard(true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sb.elCntArchived.textContent, '3');
    assert.equal(sb.vmGet('cachedArchivedLoaded'), true);
    assert.equal(sb.vmGet('cachedArchivedThreads').length, 3);

    // Wake thr-010 -> N -> N-1 (3 -> 2): counter must be authoritative '2' (NOT Math.max(2, 3)),
    // cachedArchivedLoaded becomes false, and woken thr-010 is stripped from cachedArchivedThreads
    sb.vmSet('currentTab', 'threads');
    serverScenario = {
      active: [
        ...serverScenario.active,
        { threadId: 'thr-010', localId: 'thr-010', title: 'Arch 10', status: 'IDLE', archived: false, updatedAt: '2026-11-29T00:10:00.000Z' },
      ],
      archived: serverScenario.archived.slice(1),
      archivedCount: 2,
      archivedDigest: '2:v2',
    };
    await sb.refreshBoard(false);
    assert.equal(sb.elCntArchived.textContent, '2');
    assert.equal(sb.vmGet('cachedArchivedLoaded'), false);
    assert.deepEqual(
      sb.vmGet('cachedArchivedThreads').map((x) => x.threadId),
      ['thr-011', 'thr-012'],
    );

    // Even if server says archivedCount=1 while stale cache still holds 2 entries, badge must obey server '1'
    serverScenario.archivedCount = 1;
    serverScenario.archivedDigest = '1:v3';
    sb.renderBoard({
      scopeKey: '/repo',
      coordinator: null,
      threads: serverScenario.active,
      archivedCount: 1,
      archivedDigest: '1:v3',
    });
    assert.equal(sb.elCntArchived.textContent, '1');

    // Legacy backend omitting archivedCount still falls back to archived.length
    sb.renderBoard({
      scopeKey: '/repo',
      coordinator: null,
      threads: serverScenario.active,
    });
    assert.equal(sb.elCntArchived.textContent, '2');

    // Reload authoritative archived list, verify renderArchivedPane re-renders on summary/branch/sync change
    sb.vmSet('currentTab', 'archived');
    serverScenario.archivedCount = 1;
    serverScenario.archived = [serverScenario.archived[2]];
    serverScenario.archivedDigest = '1:v4';
    await sb.refreshBoard(false);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sb.vmGet('cachedArchivedLoaded'), true);
    const rendersAfterLoad = sb.elArchivedList.writeCount;
    serverScenario.archived = [
      { ...serverScenario.archived[0], lastSummary: 'New summary', branch: 'thread/thr-012-b', pushedToCoordinatorAt: '2026-11-29T02:00:00.000Z' },
    ];
    serverScenario.archivedDigest = '1:v5';
    await sb.refreshBoard(false);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(sb.elArchivedList.writeCount > rendersAfterLoad, 'renderArchivedPane key must refresh on summary/branch/sync changes');

    // Wake last archived thread (1 -> 0): clears cachedArchivedThreads immediately and zeroes #cnt-archived
    serverScenario = {
      active: [
        ...serverScenario.active,
        { threadId: 'thr-012', localId: 'thr-012', title: 'Arch 12', status: 'IDLE', archived: false, updatedAt: '2026-11-29T03:00:00.000Z' },
      ],
      archived: [],
      archivedCount: 0,
      archivedDigest: '0:empty',
    };
    await sb.refreshBoard(false);
    assert.equal(sb.elCntArchived.textContent, '');
    assert.equal(sb.vmGet('cachedArchivedThreads').length, 0);
    assert.equal(sb.vmGet('cachedArchivedLoaded'), true);
    assert.ok(!sb.elArchivedList.innerHTML.includes('thr-012'));

    // P2-1: pruneThreadUiCaches exempts currently open openThreadId (new/just-woken drawer)
    sb.vmSet('openThreadId', 'thr-open-new');
    sb.threadOpenState.set('thr-open-new', true);
    sb.threadOpenState.set('thr-001', true);
    sb.threadOpenState.set('thr-stale-x', true);
    sb.pendingModelByThread.set('thr-open-new', 'model-draft');
    sb.pendingModelByThread.set('thr-001', 'model-active');
    sb.pendingModelByThread.set('thr-stale-x', 'model-stale');
    sb.pruneThreadUiCaches({
      threads: [{ threadId: 'thr-001', archived: false }],
    });
    assert.equal(sb.threadOpenState.has('thr-open-new'), true);
    assert.equal(sb.threadOpenState.has('thr-001'), true);
    assert.equal(sb.threadOpenState.has('thr-stale-x'), false);
    assert.equal(sb.pendingModelByThread.has('thr-open-new'), true);
    assert.equal(sb.pendingModelByThread.has('thr-001'), true);
    assert.equal(sb.pendingModelByThread.has('thr-stale-x'), false);
  } finally {
    removeTestTempDir(env.root);
  }
});

test('Issue #19 thr-156 P1-2 regression: loadRegistry WAL cache stamp precision, cold-read TOCTOU rejection, and bypassCache: true callers', async () => {
  const env = makeIsolatedEnv('pt-issue19-thr156-p1-2-');
  try {
    // 1. Static check for explicit { bypassCache: true } and SQLite WAL cache stamp
    const storeSrc = readWorktreeFile('lib/store.mjs');
    const dbSrc = readWorktreeFile('lib/db.mjs');
    const watchdogSrc = readWorktreeFile('lib/watchdog.mjs');
    const hookSrc = readWorktreeFile('scripts/hook-handler.mjs');
    assert.match(storeSrc, /getDbCacheStamp\s*\(/);
    assert.match(dbSrc, /PRAGMA data_version/);
    assert.match(watchdogSrc, /queryWatchdogStateByScope\s*\(/);
    assert.match(watchdogSrc, /persistWatchdogPatrolInDb\s*\(/);
    assert.doesNotMatch(hookSrc, /loadRegistry\s*\(/);
    assert.match(hookSrc, /openStoreDbIfExists\s*\(/);

    // 2. Subprocess test using node:module register() mock on ./db.mjs for lib/store.mjs to prove:
    //    (a) cold-read TOCTOU: stamp !== postStamp discards cache so subsequent loadRegistry() hits SQLite
    //    (b) real SQLite WAL PRAGMA data_version cross-connection invalidation & perf counters
    const probeAppData = join(env.root, 'probe-appdata');
    const probeStateDir = join(probeAppData, 'apt');
    mkdirSync(probeStateDir, { recursive: true });
    const probeScript = `
      import assert from 'node:assert/strict';
      import { register } from 'node:module';
      import { join } from 'node:path';

      const targetDb = ${JSON.stringify(join(probeStateDir, DB_FILENAME))};
      const dbMod = await import(${JSON.stringify(DB_URL)});
      const initDb = dbMod.openRawDatabase(targetDb);
      initDb.close();

      globalThis.__dbMockState = {
        targetDb,
        phase: 'toctou',
        readCount: 0,
        stampCount: 0,
      };

      const loaderSrc = \`
        export async function resolve(specifier, context, nextResolve) {
          if (specifier === './db.mjs' && context.parentURL && context.parentURL.endsWith('/lib/store.mjs')) {
            return { shortCircuit: true, url: 'pt-mock-db:store' };
          }
          return nextResolve(specifier, context);
        }
        export async function load(url, context, nextLoad) {
          if (url === 'pt-mock-db:store') {
            return {
              format: 'module',
              shortCircuit: true,
              source: \\\`
                import * as real from ${JSON.stringify(DB_URL)};
                export const {
                  acquireScopedOperationLockInDb,
                  allocateAndInsertThreadInDb,
                  claimCompletionSyncLocksInDb,
                  claimExplicitDecisionInDb,
                  claimInFlightLockInDb,
                  closeStoreDb,
                  countArchivedThreadsByScope,
                  createDecisionInDb,
                  getDbArchivedCacheStamp,
                  getDbPath,
                  getDbPerfStats,
                  hasActiveSyncClaimInDb,
                  hasAnyThreadOrDecisionInScope,
                  hasArchivedAgyThreadsEligibleForReconcile,
                  hasScopeProjectIdConflictInDb,
                  hasScopeThreadMatchingCallerInDb,
                  hasThreadWithLocalSeqGloballyInDb,
                  healRegistryPathsInDb,
                  hydrateArchivedTaskDigestRows,
                  markCompletionSyncLocksSyncedInDb,
                  markThreadReadInDb,
                  mutateWatchdogThreadInDb,
                  openStoreDb,
                  pruneSyncClaimsInDb,
                  queryActiveThreadsByScope,
                  queryAllCoordinators,
                  queryAllThreadPathDescriptors,
                  queryArchivedAgyThreadsByConversationIds,
                  queryArchivedDigestRowsByScope,
                  queryArchivedLinkedThreadsForActiveTasks,
                  queryArchivedTasksCountByScope,
                  queryArchivedTasksForDigestByScope,
                  queryArchivedTasksRawRowsByScope,
                  queryArchivedThreadsPage,
                  queryCompletionSyncLocksByThread,
                  queryCoordinatorByConversationId,
                  queryCoordinatorByProjectId,
                  queryActiveInFlightLockInDb,
                  queryCoordinatorByScope,
                  queryDecisionById,
                  queryDecisionsByScope,
                  queryDismissedAutoDecisionsByScope,
                  queryDismissedAutoDecisionsByThreadKind,
                  queryDistinctScopesByProjectIdInDb,
                  queryInFlightAutoDecisions,
                  queryPendingDecisionsByScope,
                  queryResolvedExplicitDecisionForCommit,
                  queryRetiredCoordinator,
                  queryScopeArchivedFingerprintInDb,
                  querySequencesForScope,
                  queryTaskByRefInScope,
                  queryTasksByKeys,
                  queryTasksByScope,
                  queryThreadByConversationId,
                  queryThreadById,
                  queryThreadByLocalIdInScope,
                  queryThreadByProjectSeqInScope,
                  queryThreadProjectSeqSlotsInScope,
                  queryWatchdogStateByScope,
                  releaseCompletionSyncLocksInDb,
                  releaseExplicitDecisionClaimInDb,
                  releaseInFlightLockInDb,
                  releaseScopedOperationLockInDb,
                  resetDbPerfStats,
                  resolveDecisionInDb,
                  runInWriteTransaction,
                  runInWriteTransactionAsync,
                  transitionScopedOperationLockToCooldownInDb,
                  updateCoordinatorStepCount,
                  updateTaskLastDossierRefreshInDb,
                  updateThreadFieldsOptimistic,
                  upsertCoordinator,
                  upsertDecisionInDb,
                  upsertDismissedAutoDecisionInDb,
                  upsertThreadInDb,
                  writeRegistrySnapshotToDb,
                } = real;
                export function getDbCacheStamp(db, stateDir) {
                  const s = globalThis.__dbMockState;
                  if (s.phase === 'toctou') {
                    s.stampCount += 1;
                    const dv = s.stampCount === 1 ? 101 : 102;
                    return s.targetDb + '|dv:' + dv + '|we:0|oe:1';
                  }
                  return real.getDbCacheStamp(db, stateDir);
                }
                export function readRegistrySnapshotFromDb(db) {
                  const s = globalThis.__dbMockState;
                  if (s.phase === 'toctou') {
                    s.readCount += 1;
                    const bodyTitle = s.readCount === 1 ? 'OLD_TOCTOU_DATA' : 'FRESH_AFTER_RACE';
                    return {
                      version: 1,
                      seq: 0,
                      decisionSeq: 0,
                      projectSeqs: {},
                      taskSeqs: {},
                      coordinators: {},
                      threads: { 'thr-1': { threadId: 'thr-1', title: bodyTitle } },
                      tasks: {},
                      decisions: {},
                      dismissedAutoDecisions: {},
                      inFlightAutoDecisions: {},
                      watchdogState: {},
                    };
                  }
                  return real.readRegistrySnapshotFromDb(db);
                }
              \\\`,
            };
          }
          return nextLoad(url, context);
        }
      \`;
      register('data:text/javascript,' + encodeURIComponent(loaderSrc));
      const store = await import(${JSON.stringify(STORE_URL)});
      store.resetStorePerfCaches();

      // (a) Cold-read TOCTOU: stamp (dv:101) != postStamp (dv:102) -> MUST NOT cache OLD_TOCTOU_DATA under dv:102!
      const r1 = store.loadRegistry();
      assert.equal(r1.threads['thr-1'].title, 'OLD_TOCTOU_DATA');
      assert.equal(store.getStorePerfCounters().registryDiskReads, 1);

      // Next loadRegistry() sees same dv:102 stamp, but must miss cache and read FRESH_AFTER_RACE from SQLite
      const r2 = store.loadRegistry();
      assert.equal(r2.threads['thr-1'].title, 'FRESH_AFTER_RACE');
      assert.equal(store.getStorePerfCounters().registryDiskReads, 2);
      assert.equal(store.getStorePerfCounters().registryCacheHits, 0);

      // Next read stabilizes under dv:102 -> now cache hits cleanly
      const r3 = store.loadRegistry();
      assert.equal(r3.threads['thr-1'].title, 'FRESH_AFTER_RACE');
      assert.equal(store.getStorePerfCounters().registryCacheHits, 1);

      // (b) Real SQLite WAL PRAGMA data_version invalidation & perf counters
      store.resetStorePerfCaches();
      globalThis.__dbMockState.phase = 'real';
      store.saveRegistry({
        version: 1,
        coordinators: {},
        threads: { 'thr-1': { threadId: 'thr-1', title: 'REAL_V1', workspaceKey: '/repo', coordinatorId: 'c1', archived: false } },
        decisions: {},
      });
      const real1 = store.loadRegistry();
      assert.equal(real1.threads['thr-1'].title, 'REAL_V1');

      const extConn = dbMod.openRawDatabase(targetDb);
      try {
        dbMod.runInWriteTransaction(extConn, (txDb) => {
          const cur = dbMod.readRegistrySnapshotFromDb(txDb);
          cur.threads['thr-1'].title = 'REAL_V2_EXT';
          dbMod.writeRegistrySnapshotToDb(txDb, cur);
        });
      } finally {
        extConn.close();
      }
      const real2 = store.loadRegistry();
      assert.equal(real2.threads['thr-1'].title, 'REAL_V2_EXT');
      const perf = store.getStorePerfCounters();
      assert.ok(perf.dbQueries > 0);
      assert.ok(perf.dbWriteTxns >= 1);
      assert.ok(perf.dbFullSnapshotReads >= 1);
      console.log('TOCTOU_AND_WAL_STAMP_OK');
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', probeScript],
      {
        env: buildTestChildEnv({
          ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
          ANTIGRAVITY_APP_DATA_DIR: probeAppData,
        }),
      },
    );
    assert.match(stdout, /TOCTOU_AND_WAL_STAMP_OK/);

    // 3. Runtime verification: cancelThread() and watchdog.patrolProjectScope() bypass warm cache
    const seedReg = buildSeedRegistry({
      repoDir: env.repoDir,
      activeCount: 1,
      archivedCount: 0,
      promptChars: 200,
      allIdle: true,
    });
    seedSqliteRegistry(env.stateDir, seedReg);
    const store = await import(STORE_URL);
    const watchdogUrl = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'watchdog.mjs')).href;
    const watchdog = await import(watchdogUrl);

    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        // Warm cache
        await store.syncThreads({ workspacePath: env.repoDir, coordinatorId: 'conv-coord-19', compact: true });
        store.resetStorePerfCaches();
        store.loadRegistry(); // disk read 1 -> cached
        const perfBeforeCancel = store.getStorePerfCounters();

        // cancelThread queries & writes live SQLite directly without full-snapshot reads or writes
        await store.cancelThread({
          threadId: 'thr-001',
          workspacePath: env.repoDir,
          coordinatorId: 'conv-coord-19',
          deps: {
            resolveLsEndpoint: () => null,
            getConversation: async () => null,
          },
        });
        const perfAfterCancel = store.getStorePerfCounters();
        assert.equal(perfAfterCancel.dbFullSnapshotReads, perfBeforeCancel.dbFullSnapshotReads);
        assert.equal(perfAfterCancel.dbFullSnapshotWrites, perfBeforeCancel.dbFullSnapshotWrites);
        assert.ok(perfAfterCancel.dbQueries > perfBeforeCancel.dbQueries);
        assert.ok(perfAfterCancel.dbWriteTxns > perfBeforeCancel.dbWriteTxns);
        assert.equal(perfAfterCancel.registryCacheHits, perfBeforeCancel.registryCacheHits);

        // patrolProjectScope & consumePendingWatchdogAlertsForPreInvocation read live SQLite directly without full-snapshot reads
        const perfBeforePatrol = store.getStorePerfCounters();
        const scopeKey = store.normalizeKey(env.repoDir);
        await watchdog.patrolProjectScope(scopeKey, {
          deps: {
            loadSettings: () => ({}),
            getConversation: async () => null,
          },
        });
        const perfAfterPatrol = store.getStorePerfCounters();
        assert.equal(perfAfterPatrol.dbFullSnapshotReads, perfBeforePatrol.dbFullSnapshotReads);
        assert.equal(perfAfterPatrol.dbFullSnapshotWrites, perfBeforePatrol.dbFullSnapshotWrites);
        assert.ok(perfAfterPatrol.dbQueries > perfBeforePatrol.dbQueries);

        const perfBeforePre = store.getStorePerfCounters();
        watchdog.consumePendingWatchdogAlertsForPreInvocation({
          key: scopeKey,
          conversationId: 'conv-coord-19',
        });
        const perfAfterPre = store.getStorePerfCounters();
        assert.equal(perfAfterPre.dbFullSnapshotReads, perfBeforePre.dbFullSnapshotReads);
        assert.equal(perfAfterPre.dbFullSnapshotWrites, perfBeforePre.dbFullSnapshotWrites);
        assert.ok(perfAfterPre.dbQueries > perfBeforePre.dbQueries);
      },
    );
  } finally {
    removeTestTempDir(env.root);
  }
});

test('Issue #19 thr-156 P1-3 regression: pruneSyncClaims & pruneSyncClaimsForThread protect active live-PID and corrupt claims within 30s CLAIM_STALE_MS', async () => {
  const env = makeIsolatedEnv('pt-issue19-thr156-p1-3-');
  const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
  });
  let deadChildPid = 0;
  try {
    // Obtain a guaranteed-dead PID from an exited short child process
    await new Promise((resolveDone) => {
      const quickChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      deadChildPid = quickChild.pid;
      quickChild.on('exit', resolveDone);
    });
    assert.ok(liveChild.pid && liveChild.pid !== process.pid);
    assert.ok(deadChildPid > 0);

    const store = await import(STORE_URL);
    const seedReg = buildSeedRegistry({
      repoDir: env.repoDir,
      activeCount: 1,
      archivedCount: 1,
      promptChars: 200,
      allIdle: true,
    });
    seedSqliteRegistry(env.stateDir, seedReg);
    writeConversationTranscript(env.brainDir, 'conv-issue19-001', {
      entries: [
        { role: 'user', type: 'USER_INPUT', content: 'hi', timestamp: '2026-11-29T00:00:00.000Z' },
        { role: 'assistant', type: 'PLANNER_RESPONSE', content: 'done\n\n### 线程总结\nok', timestamp: '2026-11-29T00:00:05.000Z' },
        ...Array.from({ length: 4 }, (_, k) => ({
          role: 'assistant',
          type: 'GENERIC',
          content: `pad-${k}`,
          timestamp: '2026-11-29T00:00:06.000Z',
        })),
      ],
    });

    const claimsDir = join(env.stateDir, 'sync-claims');
    const nowReal = Date.now();
    const recent3sMs = nowReal - 3000;
    const expired35sMs = nowReal - 35_000;

    await withEnv(
      { ANTIGRAVITY_GEMINI_DIR: env.geminiDir, ANTIGRAVITY_APP_DATA_DIR: env.appDataDir },
      async () => {
        store.resetStorePerfCaches();
        const reg = store.loadRegistry();
        const db = openStoreDb();
        const hasLockKey = (tid, key) => queryCompletionSyncLocksByThread(db, tid).some((r) => r.lock_key === key);

        // 1. Archived thread thr-002 has an in-flight live-PID claim (< 30s) AND an unowned/corrupt-PID claim (< 30s) AND stale (> 30s) claim
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-002:step:1'],
          threadId: 'thr-002',
          stepIndex: 1,
          ownerPid: liveChild.pid,
          claimToken: 'tok-arch-live',
          nowMs: recent3sMs,
          ttlMs: 30_000,
        });
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-002:hash:deadbeef'],
          threadId: 'thr-002',
          bodyHash: 'deadbeef',
          ownerPid: 0,
          claimToken: 'tok-arch-corrupt',
          nowMs: recent3sMs,
          ttlMs: 30_000,
        });
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-002:step:2'],
          threadId: 'thr-002',
          stepIndex: 2,
          ownerPid: deadChildPid,
          claimToken: 'tok-arch-dead',
          nowMs: recent3sMs,
          ttlMs: 30_000,
        });
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-002:step:3'],
          threadId: 'thr-002',
          stepIndex: 3,
          ownerPid: liveChild.pid,
          claimToken: 'tok-arch-stale',
          nowMs: expired35sMs,
          ttlMs: 30_000,
        });

        // 2. Active thread thr-001 also has claims right before archiveThread() calls pruneSyncClaimsForThread()
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-001:step:10'],
          threadId: 'thr-001',
          stepIndex: 10,
          ownerPid: liveChild.pid,
          claimToken: 'tok-act-live',
          nowMs: recent3sMs,
          ttlMs: 30_000,
        });
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-001:hash:deadc0de'],
          threadId: 'thr-001',
          bodyHash: 'deadc0de',
          ownerPid: 0,
          claimToken: 'tok-act-corrupt',
          nowMs: recent3sMs,
          ttlMs: 30_000,
        });
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-001:step:11'],
          threadId: 'thr-001',
          stepIndex: 11,
          ownerPid: process.pid,
          claimToken: 'tok-act-self',
          nowMs: recent3sMs,
          ttlMs: 30_000,
        });
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-001:step:12'],
          threadId: 'thr-001',
          stepIndex: 12,
          ownerPid: deadChildPid,
          claimToken: 'tok-act-dead',
          nowMs: recent3sMs,
          ttlMs: 30_000,
        });
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-001:step:13'],
          threadId: 'thr-001',
          stepIndex: 13,
          ownerPid: liveChild.pid,
          claimToken: 'tok-act-stale',
          nowMs: expired35sMs,
          ttlMs: 30_000,
        });

        // pruneSyncClaims: must NOT delete live-PID or unknown-PID (0) claims within 30s TTL even on archived threads
        const p1 = store.pruneSyncClaims({ reg, maxAgeMs: 1000, nowMs: nowReal, force: true });
        assert.equal(hasLockKey('thr-002', 'thr-002:step:1'), true, 'must keep <30s live-PID lock on archived thread');
        assert.equal(hasLockKey('thr-002', 'thr-002:hash:deadbeef'), true, 'must keep <30s unknown-PID lock on archived thread');
        assert.equal(hasLockKey('thr-002', 'thr-002:step:2'), false, 'dead-PID lock can be reclaimed safely');
        assert.equal(hasLockKey('thr-002', 'thr-002:step:3'), false, '>30s archived lock must be pruned');
        assert.equal(hasLockKey('thr-001', 'thr-001:step:10'), true);
        assert.equal(hasLockKey('thr-001', 'thr-001:hash:deadc0de'), true);
        assert.ok(p1.pruned >= 4);

        // Re-create thr-001:step:12 & thr-001:step:11 (<30s) and archive thr-001 -> verify pruneSyncClaimsForThread behavior
        const justNowMs = Date.now() - 1500;
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-001:step:11'],
          threadId: 'thr-001',
          stepIndex: 11,
          ownerPid: process.pid,
          claimToken: 'tok-act-self-2',
          nowMs: justNowMs,
          ttlMs: 30_000,
        });
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-001:step:12'],
          threadId: 'thr-001',
          stepIndex: 12,
          ownerPid: deadChildPid,
          claimToken: 'tok-act-dead-2',
          nowMs: justNowMs,
          ttlMs: 30_000,
        });
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-001:step:10'],
          threadId: 'thr-001',
          stepIndex: 10,
          ownerPid: liveChild.pid,
          claimToken: 'tok-act-live-2',
          nowMs: justNowMs,
          ttlMs: 30_000,
        });
        claimCompletionSyncLocksInDb(db, {
          keys: ['thr-001:hash:deadc0de'],
          threadId: 'thr-001',
          bodyHash: 'deadc0de',
          ownerPid: 0,
          claimToken: 'tok-act-corrupt-2',
          nowMs: justNowMs,
          ttlMs: 30_000,
        });

        const archRes = await store.archiveThread({
          threadId: 'thr-001',
          workspacePath: env.repoDir,
          coordinatorId: 'conv-coord-19',
        });
        assert.equal(archRes.ok, true);
        assert.equal(hasLockKey('thr-001', 'thr-001:step:10'), true, 'archiveThread must not delete <30s live-PID lock');
        assert.equal(hasLockKey('thr-001', 'thr-001:hash:deadc0de'), true, 'archiveThread must not delete <30s unknown-PID lock');
        assert.equal(hasLockKey('thr-001', 'thr-001:step:11'), false, 'same-process lock is cleaned on archiveThread');
        assert.equal(hasLockKey('thr-001', 'thr-001:step:12'), false, 'dead-PID lock is cleaned on archiveThread');

        // Once > 30s (35s later) passes, periodic pruneSyncClaims cleans previously protected locks
        const laterMs = Date.now() + 35_000;
        const p2 = store.pruneSyncClaims({ nowMs: laterMs, force: true });
        assert.ok(p2.pruned >= 4);
        assert.equal(hasLockKey('thr-002', 'thr-002:step:1'), false);
        assert.equal(hasLockKey('thr-002', 'thr-002:hash:deadbeef'), false);
        assert.equal(hasLockKey('thr-001', 'thr-001:step:10'), false);
        assert.equal(hasLockKey('thr-001', 'thr-001:hash:deadc0de'), false);
        assert.equal(existsSync(claimsDir), false, 'Stage 2 must not create sync-claims directory on disk');
      },
    );
  } finally {
    try {
      liveChild.kill();
    } catch {
      // ignore
    }
    removeTestTempDir(env.root);
  }
});

test('Issue #19 static hygiene: strict LF on modified files and zero U+00B7 middle dots', () => {
  const checkedPaths = [
    'lib/transcript.mjs',
    'lib/store.mjs',
    'lib/watchdog.mjs',
    'scripts/hook-handler.mjs',
    'sidecars/threads/main.mjs',
    'sidecars/threads/app.js',
    'sidecars/threads/theme.css',
    'tests/issue19-perf-memory.test.mjs',
  ];
  for (const rel of checkedPaths) {
    const abs = join(WORKTREE_ROOT, rel);
    const bytes = readFileSync(abs);
    if (rel.endsWith('.mjs')) {
      assert.equal(bytes.includes(Buffer.from('\r')), false, `${rel} must use strict LF line endings`);
    }
    const text = bytes.toString('utf8');
    assert.equal(text.includes('\u00B7'), false, `${rel} must not contain U+00B7 middle dot`);
  }
});

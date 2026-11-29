import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { parseThreadTranscript, resetTranscriptCaches } from '../lib/transcript.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(REPO_ROOT, 'sidecars/threads/app.js');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars/threads/theme.css');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars/threads/index.html');

function extractCssRuleBlock(cssSource, selectorLiteral) {
  const idx = cssSource.indexOf(selectorLiteral);
  assert.notEqual(idx, -1, `Expected CSS selector block: ${selectorLiteral}`);
  const openBrace = cssSource.indexOf('{', idx);
  assert.notEqual(openBrace, -1, `Expected opening brace for: ${selectorLiteral}`);
  let depth = 0;
  for (let i = openBrace; i < cssSource.length; i++) {
    if (cssSource[i] === '{') depth++;
    else if (cssSource[i] === '}') {
      depth--;
      if (depth === 0) return cssSource.slice(openBrace + 1, i);
    }
  }
  throw new Error(`Unclosed CSS block for: ${selectorLiteral}`);
}

function createTempTranscriptEnv(t, prefix = 'pt-issue15-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  mkdirSync(appDataDir, { recursive: true });

  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  resetTranscriptCaches();

  t.after(() => {
    resetTranscriptCaches();
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp handle locks
    }
  });

  return { tempRoot, appDataDir };
}

function writeTranscript(appDataDir, convId, steps) {
  const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const txPath = join(dir, 'transcript.jsonl');
  writeFileSync(txPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  return txPath;
}

function createPreviewRendererSandbox() {
  const appJsLf = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');

  const sliceBetween = (startNeedle, endNeedle) => {
    const s = appJsLf.indexOf(startNeedle);
    assert.notEqual(s, -1, `Expected start marker: ${startNeedle}`);
    const e = appJsLf.indexOf(endNeedle, s);
    assert.notEqual(e, -1, `Expected end marker: ${endNeedle}`);
    return appJsLf.slice(s, e);
  };

  const i18nBlock = sliceBetween('const I18N = {', '\n  let curLocale =');
  const iconsBlock = sliceBetween('const ICONS = {', '\n  // ---------- Application State ----------');
  const escBlock = sliceBetween('const esc = (s) =>', '\n  const isPanelHidden =');
  const relTimeBlock = sliceBetween('function relTimeAgo(isoStr) {', '\n  function formatWatchdogPatrolTime(');
  const fmtDurBlock = sliceBetween('function fmtWorkedDuration(sec) {', '\n  function formatModelDisplay(');
  const traceHdrBlock = sliceBetween('function normalizeActivityText(raw) {', '\n  function formatToolLabel(');
  const mdBlock = sliceBetween('function extractFileExtBadge(label, uri) {', '\n  function bindStreamInteractiveElements(');
  const traceBodyBlock = sliceBetween('function renderTraceToolInnerHtml(e) {', '\n  function getCurrentEffectiveSettings(');
  const renderItemsBlock = sliceBetween('function renderThreadItems(items, scrollForceBottom = false, opts = {}) {', '\n  function autoResizeInput(');

  const elChatStream = {
    innerHTML: '',
    scrollHeight: 600,
    scrollTop: 0,
    clientHeight: 600,
    querySelectorAll: () => [],
    querySelector: () => null,
  };

  const sandbox = {
    Date,
    Math,
    Number,
    String,
    Array,
    Boolean,
    Set,
    CSS: { escape: (x) => String(x) },
    document: { getElementById: () => null },
    elChatStream,
    bindStreamInteractiveElements: () => {},
  };

  vm.runInNewContext(
    `
    let curLocale = 'zh-CN';
    let openThreadObj = null;
    let lastRenderedItems = null;
    let briefExpanded = false;
    const expandedUserMsgIds = new Set();
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();

    ${i18nBlock}
    const L = () => I18N[curLocale] || I18N.en;
    ${iconsBlock}
    ${escBlock}
    ${relTimeBlock}
    ${fmtDurBlock}
    ${traceHdrBlock}
    ${mdBlock}
    ${traceBodyBlock}
    ${renderItemsBlock}

    this.api = {
      I18N,
      setLocale: (loc) => { curLocale = loc; },
      setOpenThreadObj: (obj) => { openThreadObj = obj; },
      openTraceIds,
      closedLiveTraceIds,
      openSubDetailIds,
      localizeActiveTraceHeader,
      renderThreadItems,
      getStreamHtml: () => elChatStream.innerHTML,
    };
    `,
    sandbox,
  );

  return sandbox.api;
}

test('Issue #15 CSS layout invariants: flex-shrink protection on .chat-stream/.trace-body/.settings-body, block flex summaries, and no negative trace margins', () => {
  const css = readFileSync(THEME_CSS_PATH, 'utf8').replace(/\r\n/g, '\n');
  const html = readFileSync(INDEX_HTML_PATH, 'utf8').replace(/\r\n/g, '\n');

  // 1. .chat-stream container and direct children anti-shrink + min-width/min-height protection
  const chatStreamBlock = extractCssRuleBlock(css, '.chat-stream,\n#thread-screen .chat-stream');
  assert.match(chatStreamBlock, /flex:\s*1;/);
  assert.match(chatStreamBlock, /min-height:\s*0;/);
  assert.match(chatStreamBlock, /min-width:\s*0;/);
  assert.match(chatStreamBlock, /overflow-y:\s*auto;/);

  const chatStreamChildBlock = extractCssRuleBlock(css, '.chat-stream > *,\n#thread-screen .chat-stream > *');
  assert.match(chatStreamChildBlock, /flex-shrink:\s*0;/);
  assert.match(chatStreamChildBlock, /min-width:\s*0;/);

  // 2. .task-banner explicitly resists compression and preserves natural height
  const taskBannerBlock = extractCssRuleBlock(css, '.task-banner {');
  assert.match(taskBannerBlock, /flex-shrink:\s*0;/);
  assert.match(taskBannerBlock, /min-width:\s*0;/);
  assert.match(taskBannerBlock, /min-height:\s*fit-content;/);
  assert.match(taskBannerBlock, /overflow:\s*hidden;/);

  // 3. .trace-box removes negative vertical margin and resists flex shrinkage
  const traceBoxBlock = extractCssRuleBlock(css, '.trace-box {');
  assert.match(traceBoxBlock, /margin:\s*0;/);
  assert.equal(/margin:\s*-/.test(traceBoxBlock), false, '.trace-box must not declare negative margins');
  assert.match(traceBoxBlock, /flex-shrink:\s*0;/);
  assert.match(traceBoxBlock, /min-width:\s*0;/);

  // 4. .trace-body and its children resist compression
  const traceBodyBlock = extractCssRuleBlock(css, '.trace-body {');
  assert.match(traceBodyBlock, /min-width:\s*0;/);
  const traceBodyChildBlock = extractCssRuleBlock(css, '.trace-body > * {');
  assert.match(traceBodyChildBlock, /flex-shrink:\s*0;/);
  assert.match(traceBodyChildBlock, /min-width:\s*0;/);

  const traceChildDetailsBlock = extractCssRuleBlock(css, '.trace-thought,\n.trace-step {');
  assert.match(traceChildDetailsBlock, /flex-shrink:\s*0;/);
  assert.match(traceChildDetailsBlock, /min-width:\s*0;/);

  // 5. Collapsible <summary> boxes use block-level flex with fit-content (no inline-flex line-box clipping)
  for (const sel of [
    '.brief-ctx summary {',
    '.trace-box > summary {',
    '.trace-thought > summary,\n.trace-step > summary {',
  ]) {
    const block = extractCssRuleBlock(css, sel);
    assert.match(block, /display:\s*flex;/, `${sel} must use block-level display: flex`);
    assert.equal(/display:\s*inline-flex;/.test(block), false, `${sel} must not use inline-flex`);
    assert.match(block, /width:\s*fit-content;/, `${sel} should keep compact fit-content width`);
    assert.match(block, /max-width:\s*100%;/, `${sel} must bound width to container`);
  }

  // .trace-step-line moves ellipsis truncation onto inner span and guards line-height for 19px .file-pill
  const traceStepLineBlock = extractCssRuleBlock(css, '.trace-step-line {');
  assert.match(traceStepLineBlock, /min-width:\s*0;/);
  assert.match(traceStepLineBlock, /max-width:\s*100%;/);
  assert.match(traceStepLineBlock, /line-height:\s*1\.55;/);
  const traceStepLineSpanBlock = extractCssRuleBlock(css, '.trace-step-line > span {');
  assert.match(traceStepLineSpanBlock, /min-width:\s*0;/);
  assert.match(traceStepLineSpanBlock, /overflow:\s*hidden;/);
  assert.match(traceStepLineSpanBlock, /text-overflow:\s*ellipsis;/);
  assert.match(traceStepLineSpanBlock, /white-space:\s*nowrap;/);

  // 6. Prose, inline code, and long code blocks safely wrap/scroll on narrow viewports (< 400px)
  const assistantWrapBlock = extractCssRuleBlock(css, '.assistant-wrap,\n.msg-turn {');
  assert.match(assistantWrapBlock, /flex-shrink:\s*0;/);
  assert.match(assistantWrapBlock, /min-width:\s*0;/);

  const msgProgressBlock = extractCssRuleBlock(css, '.msg-progress {');
  assert.match(msgProgressBlock, /flex-shrink:\s*0;/);
  assert.match(msgProgressBlock, /min-width:\s*0;/);

  const codeBlockRule = extractCssRuleBlock(css, '.code-block {');
  assert.match(codeBlockRule, /max-width:\s*100%;/);
  assert.match(codeBlockRule, /min-width:\s*0;/);

  const codePreRule = extractCssRuleBlock(css, '.code-block pre {');
  assert.match(codePreRule, /max-width:\s*100%;/);
  assert.match(codePreRule, /min-width:\s*0;/);
  assert.match(codePreRule, /overflow-x:\s*auto;/);
  assert.match(codePreRule, /white-space:\s*pre;/);

  // 7. .settings-body sibling scroll flex container also guarded
  const settingsBodyBlock = extractCssRuleBlock(css, '.settings-body {');
  assert.match(settingsBodyBlock, /min-height:\s*0;/);
  assert.match(settingsBodyBlock, /min-width:\s*0;/);
  const settingsBodyChildBlock = extractCssRuleBlock(css, '.settings-body > * {');
  assert.match(settingsBodyChildBlock, /flex-shrink:\s*0;/);
  assert.match(settingsBodyChildBlock, /min-width:\s*0;/);

  // 8. Coexistence with #thread-toast-bar / #thread-toast / #thread-toast-detail & narrow media rule
  const toastBarBlock = extractCssRuleBlock(css, '.thread-toast-bar {');
  assert.match(toastBarBlock, /flex-shrink:\s*0;/);
  assert.match(toastBarBlock, /min-width:\s*0;/);
  assert.match(css, /#thread-toast-detail\s+\.toast-detail-msg\s*\{[\s\S]*?max-height:\s*160px;[\s\S]*?overflow-y:\s*auto;/);
  assert.match(css, /@media\s*\(max-width:\s*360px\)\s*\{[\s\S]*?#thread-screen\s+\.chat-stream/);

  // Verify #thread-toast-bar sits between .chat-hdr and #chat-stream in #thread-screen
  const hdrIdx = html.indexOf('<header class="chat-hdr">');
  const toastIdx = html.indexOf('id="thread-toast-bar"');
  const streamIdx = html.indexOf('id="chat-stream"');
  const composerIdx = html.indexOf('class="composer-wrap"');
  assert.ok(hdrIdx > 0 && hdrIdx < toastIdx && toastIdx < streamIdx && streamIdx < composerIdx);
});

test('Issue #15 Frontend: task_result skips empty shells, uses localized fallback title when output exists, and prevents live trace Running/Done contradiction', () => {
  const api = createPreviewRendererSandbox();

  // 1. Empty title + empty output (including whitespace-only) must NOT render empty .task-banner DOM
  api.setLocale('zh-CN');
  api.setOpenThreadObj({ runState: 'RUN_STATE_IDLE', archived: false, hasPendingBgTask: false });
  api.renderThreadItems([
    { id: 'empty-1', kind: 'task_result', title: '', output: '' },
    { id: 'empty-2', kind: 'task_result', title: '   ', output: '\n\t  ' },
    { id: 'msg-1', kind: 'assistant', text: '中间说明：`lib/store.mjs` 已更新，等待运行结果。', isMilestone: true, showFooter: false },
    { id: 'real-1', kind: 'task_result', title: 'Run baseline test suite finished', output: 'Command exited with code 0' },
  ]);
  const htmlMixed = api.getStreamHtml();
  const bannerMatches = htmlMixed.match(/class="task-banner"/g) || [];
  assert.equal(bannerMatches.length, 1, 'Only non-empty task_result should render a .task-banner');
  assert.match(htmlMixed, /Run baseline test suite finished/);
  assert.match(htmlMixed, /Command exited with code 0/);
  assert.match(htmlMixed, /<code>lib\/store\.mjs<\/code>/);

  // If ALL items are empty task_result entries, fallback to empty state instead of blank screen
  api.renderThreadItems([
    { id: 'empty-only', kind: 'task_result', title: '', output: '' },
  ]);
  assert.match(api.getStreamHtml(), /class="empty"/);

  // 2. Output present with empty title uses trilingual fallback title
  const expectedFallbacks = {
    en: 'Background task finished',
    'zh-CN': '后台任务已完成',
    'zh-TW': '背景任務已完成',
  };
  for (const [loc, expectedTitle] of Object.entries(expectedFallbacks)) {
    api.setLocale(loc);
    api.renderThreadItems([
      { id: 'out-only', kind: 'task_result', title: '', output: 'Done with 0 errors' },
    ]);
    const htmlOutOnly = api.getStreamHtml();
    assert.match(htmlOutOnly, /class="task-banner"/);
    assert.ok(htmlOutOnly.includes(expectedTitle), `Expected fallback title for ${loc}: ${expectedTitle}`);
    assert.match(htmlOutOnly, /<pre>Done with 0 errors<\/pre>/);
  }

  // 3. Live tail trace with all tools done: true must NOT display stale "Running ..." outer header
  api.setLocale('zh-CN');
  api.setOpenThreadObj({ runState: 'RUN_STATE_RUNNING', archived: false, hasPendingBgTask: false });
  api.renderThreadItems([
    {
      id: 'trace-200',
      kind: 'trace',
      startedAt: '2026-11-29T10:00:00.000Z',
      durationSec: 38,
      activeHeader: 'Running stage and commit changes on thread branch',
      lastFocus: '',
      entries: [
        { kind: 'thought', durationSec: 10, text: 'Preparing commit' },
        {
          kind: 'tool',
          category: 'cmd',
          rawTarget: 'Stage and commit changes on thread branch',
          target: 'Stage and commit changes on thread branch',
          running: false,
          done: true,
        },
      ],
      calls: [
        {
          kind: 'tool',
          category: 'cmd',
          rawTarget: 'Stage and commit changes on thread branch',
          target: 'Stage and commit changes on thread branch',
          running: false,
          done: true,
        },
      ],
    },
  ]);
  const htmlAllDone = api.getStreamHtml();
  assert.match(htmlAllDone, /<summary><span class="animate-shimmer-text">正在思考…<\/span>/);
  assert.equal(
    htmlAllDone.includes('正在执行 stage and commit changes on thread branch'),
    false,
    'Completed tail command must not display active Running header',
  );
  assert.match(htmlAllDone, /已执行 stage and commit changes on thread branch/);

  // 4. All tools done with explicit lastFocus falls back to lastFocus
  api.renderThreadItems([
    {
      id: 'trace-201',
      kind: 'trace',
      durationSec: 12,
      activeHeader: 'Running old cmd',
      lastFocus: 'Writing final report',
      entries: [],
      calls: [
        { kind: 'tool', category: 'cmd', rawTarget: 'Old cmd', target: 'Old cmd', running: false, done: true },
      ],
    },
  ]);
  assert.match(api.getStreamHtml(), /<summary><span class="animate-shimmer-text">Writing final report<\/span>/);

  // 5. Running tail tool displays localized Running header matching inner running tool state
  api.renderThreadItems([
    {
      id: 'trace-202',
      kind: 'trace',
      durationSec: 5,
      activeHeader: 'Running stage and commit changes on thread branch',
      lastFocus: '',
      entries: [],
      calls: [
        {
          kind: 'tool',
          category: 'cmd',
          rawTarget: 'Stage and commit changes on thread branch',
          target: 'Stage and commit changes on thread branch',
          running: true,
          done: false,
        },
      ],
    },
  ]);
  const htmlRunning = api.getStreamHtml();
  assert.match(htmlRunning, /<summary><span class="animate-shimmer-text">正在执行 stage and commit changes on thread branch<\/span>/);
  assert.match(htmlRunning, /正在执行 stage and commit changes on thread branch<\/span><\/div>/);

  // 6. localizeActiveTraceHeader deduplicates "Run " / "Running " prefixes without breaking "runbook"
  api.setLocale('zh-CN');
  assert.equal(api.localizeActiveTraceHeader('Running Run full check and test suite'), '正在执行 full check and test suite');
  assert.equal(api.localizeActiveTraceHeader('Running Running unit tests'), '正在执行 unit tests');
  assert.equal(api.localizeActiveTraceHeader('Running runbook build'), '正在执行 runbook build');
  api.setLocale('zh-TW');
  assert.equal(api.localizeActiveTraceHeader('Running Run full check and test suite'), '正在執行 full check and test suite');
  api.setLocale('en');
  assert.equal(api.localizeActiveTraceHeader('Running Run full check and test suite'), 'Running full check and test suite');
  assert.equal(api.localizeActiveTraceHeader('Running runbook build'), 'Running runbook build');

  // 7. Long code block & collapsible nested file-pill trace items preserve expected DOM hooks
  api.setLocale('zh-CN');
  api.setOpenThreadObj({ runState: 'RUN_STATE_IDLE', archived: false, hasPendingBgTask: false });
  api.openTraceIds.add('trace-99');
  api.openSubDetailIds.add('trace-99-tl-0');
  api.renderThreadItems([
    {
      id: 'trace-99',
      kind: 'trace',
      durationSec: 18,
      entries: [
        {
          kind: 'tool',
          category: 'read',
          rawTarget: 'theme.css:2480-2500',
          target: 'theme.css:2480-2500',
          shortFile: 'theme.css',
          lineRange: '#L2480-2500',
          fileUri: 'file:///demo/sidecars/threads/theme.css#L2480-L2500',
          outputPreview: 'line1\nline2',
          running: false,
          done: true,
        },
      ],
      calls: [],
    },
    {
      id: 'final-99',
      kind: 'assistant',
      showFooter: true,
      createdAt: '2026-11-29T10:15:00.000Z',
      text: '```js\nconst veryLongLine = "' + 'x'.repeat(240) + '";\n```',
    },
  ]);
  const htmlCodeAndTrace = api.getStreamHtml();
  assert.match(htmlCodeAndTrace, /class="trace-box" data-trace-id="trace-99" data-live-tail="0" open/);
  assert.match(htmlCodeAndTrace, /class="trace-step" data-det-id="trace-99-tl-0" open/);
  assert.match(htmlCodeAndTrace, /class="file-pill"/);
  assert.match(htmlCodeAndTrace, /class="code-block"/);
});

test('Issue #15 Transcript: parseThreadTranscript aligns activeHeader with tool running/done state and deduplicates Run/Running command verbs', (t) => {
  const { appDataDir } = createTempTranscriptEnv(t);

  // (a) Tail run_command with GENERIC status=RUNNING -> activeHeader="Running ..." and tool running=true
  const convRunning = 'conv-issue15-running';
  writeTranscript(appDataDir, convRunning, [
    { step_index: 0, type: 'USER_INPUT', content: 'Commit changes', created_at: '2026-11-29T10:00:00Z' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      thinking: 'Staging files now',
      tool_calls: [
        {
          id: 'call-1',
          name: 'run_command',
          args: {
            CommandLine: 'git add -A && git commit -m "wip"',
            toolSummary: 'Stage and commit changes on thread branch',
          },
        },
      ],
      created_at: '2026-11-29T10:00:05Z',
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: '',
      created_at: '2026-11-29T10:00:10Z',
    },
  ]);
  const parsedRunning = parseThreadTranscript(convRunning);
  const tailRunning = parsedRunning.items.at(-1);
  assert.equal(tailRunning.kind, 'trace');
  assert.equal(tailRunning.activeHeader, 'Running stage and commit changes on thread branch');
  const tailRunningTools = (tailRunning.calls || tailRunning.entries || []).filter((e) => e.kind !== 'thought' && e.kind !== 'note');
  assert.equal(tailRunningTools.length, 1);
  assert.equal(tailRunningTools[0].running, true);
  assert.equal(tailRunningTools[0].done, false);

  // (b) Tail run_command with GENERIC status=DONE -> activeHeader clears (or falls back to lastFocus), no Running/Done conflict
  const convDone = 'conv-issue15-done';
  writeTranscript(appDataDir, convDone, [
    { step_index: 0, type: 'USER_INPUT', content: 'Commit changes', created_at: '2026-11-29T10:00:00Z' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      thinking: 'Staging files now',
      tool_calls: [
        {
          id: 'call-1',
          name: 'run_command',
          args: {
            CommandLine: 'git add -A && git commit -m "wip"',
            toolSummary: 'Stage and commit changes on thread branch',
          },
        },
      ],
      created_at: '2026-11-29T10:00:05Z',
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      content: 'Command exited with code 0',
      created_at: '2026-11-29T10:00:15Z',
    },
  ]);
  const parsedDone = parseThreadTranscript(convDone);
  const tailDone = parsedDone.items.at(-1);
  assert.equal(tailDone.kind, 'trace');
  assert.equal(tailDone.activeHeader, '');
  const tailDoneTools = (tailDone.calls || tailDone.entries || []).filter((e) => e.kind !== 'thought' && e.kind !== 'note');
  assert.equal(tailDoneTools[0].running, false);
  assert.equal(tailDoneTools[0].done, true);

  // (b2) With explicit update_focus before completed tool -> activeHeader falls back to lastFocus
  const convDoneFocus = 'conv-issue15-done-focus';
  writeTranscript(appDataDir, convDoneFocus, [
    { step_index: 0, type: 'USER_INPUT', content: 'Verify and report', created_at: '2026-11-29T10:00:00Z' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { id: 'f-1', name: 'update_focus', args: { focus: 'Preparing final summary' } },
        {
          id: 'c-1',
          name: 'run_command',
          args: { CommandLine: 'npm test', toolSummary: 'Stage and commit changes on thread branch' },
        },
      ],
      created_at: '2026-11-29T10:00:05Z',
    },
    { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'ok', created_at: '2026-11-29T10:00:08Z' },
    { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0', created_at: '2026-11-29T10:00:12Z' },
  ]);
  const parsedDoneFocus = parseThreadTranscript(convDoneFocus);
  const tailDoneFocus = parsedDoneFocus.items.at(-1);
  assert.equal(tailDoneFocus.activeHeader, 'Preparing final summary');
  const tailDoneFocusTools = (tailDoneFocus.calls || tailDoneFocus.entries || []).filter((e) => e.kind !== 'thought' && e.kind !== 'note');
  assert.equal(tailDoneFocusTools[0].done, true);

  // (c) toolSummary starting with "Run " or "Running " must NOT produce "Running run ..." / "Running running ...", while preserving task_result title
  const convDedup = 'conv-issue15-dedup';
  writeTranscript(appDataDir, convDedup, [
    { step_index: 0, type: 'USER_INPUT', content: 'Run suite', created_at: '2026-11-29T10:00:00Z' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          id: 'c-run',
          name: 'run_command',
          args: { CommandLine: 'node --test', toolSummary: 'Run full check and test suite' },
        },
      ],
      created_at: '2026-11-29T10:00:02Z',
    },
    { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: '', created_at: '2026-11-29T10:00:04Z' },
  ]);
  const parsedDedup = parseThreadTranscript(convDedup);
  assert.equal(parsedDedup.items.at(-1).activeHeader, 'Running full check and test suite');

  const convDedupRunning = 'conv-issue15-dedup-running';
  writeTranscript(appDataDir, convDedupRunning, [
    { step_index: 0, type: 'USER_INPUT', content: 'Run lint', created_at: '2026-11-29T10:00:00Z' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          id: 'c-run2',
          name: 'run_command',
          args: { CommandLine: 'npm run lint', toolSummary: 'Running lint checks' },
        },
      ],
      created_at: '2026-11-29T10:00:02Z',
    },
    { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: '', created_at: '2026-11-29T10:00:04Z' },
  ]);
  assert.equal(parseThreadTranscript(convDedupRunning).items.at(-1).activeHeader, 'Running lint checks');

  const convRunbook = 'conv-issue15-runbook';
  writeTranscript(appDataDir, convRunbook, [
    { step_index: 0, type: 'USER_INPUT', content: 'Runbook', created_at: '2026-11-29T10:00:00Z' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          id: 'c-rb',
          name: 'run_command',
          args: { CommandLine: './runbook.sh', toolSummary: 'Runbook server' },
        },
      ],
      created_at: '2026-11-29T10:00:02Z',
    },
    { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: '', created_at: '2026-11-29T10:00:04Z' },
  ]);
  assert.equal(parseThreadTranscript(convRunbook).items.at(-1).activeHeader, 'Running runbook server');

  // Verify background task remains Running across subsequent sync read_file, and clears after manage_task kill
  const convBg = 'conv-issue15-bg-keep';
  writeTranscript(appDataDir, convBg, [
    { step_index: 0, type: 'USER_INPUT', content: 'Run bg', created_at: '2026-11-29T10:00:00Z' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          id: 'c-bg',
          name: 'run_command',
          args: { CommandLine: 'node --test', toolSummary: 'Run baseline test suite', WaitMsBeforeAsync: 500 },
        },
      ],
      created_at: '2026-11-29T10:00:01Z',
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: conv-issue15-bg-keep/task-1',
      created_at: '2026-11-29T10:00:02Z',
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { id: 'c-read', name: 'read_file', args: { Path: '/demo/README.md' } },
      ],
      created_at: '2026-11-29T10:00:03Z',
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'DONE',
      content: '# Demo',
      created_at: '2026-11-29T10:00:04Z',
    },
  ]);
  const parsedBgRunning = parseThreadTranscript(convBg);
  assert.equal(
    parsedBgRunning.items.at(-1).activeHeader,
    'Running baseline test suite',
    'Earlier still-running background task should retain Running header across subsequent sync read_file',
  );

  // Killing the background task via manage_task clears activeHeader cleanly
  writeTranscript(appDataDir, convBg, [
    { step_index: 0, type: 'USER_INPUT', content: 'Run bg', created_at: '2026-11-29T10:00:00Z' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          id: 'c-bg',
          name: 'run_command',
          args: { CommandLine: 'node --test', toolSummary: 'Run baseline test suite', WaitMsBeforeAsync: 500 },
        },
      ],
      created_at: '2026-11-29T10:00:01Z',
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: conv-issue15-bg-keep/task-1',
      created_at: '2026-11-29T10:00:02Z',
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { id: 'c-kill', name: 'manage_task', args: { Action: 'kill', TaskId: 'conv-issue15-bg-keep/task-1' } },
      ],
      created_at: '2026-11-29T10:00:05Z',
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'DONE',
      content: 'Task "conv-issue15-bg-keep/task-1" killed.',
      created_at: '2026-11-29T10:00:06Z',
    },
  ]);
  resetTranscriptCaches();
  const parsedBgKilled = parseThreadTranscript(convBg);
  assert.equal(parsedBgKilled.items.at(-1).activeHeader, '');
  const bgKilledTools = (parsedBgKilled.items.at(-1).calls || parsedBgKilled.items.at(-1).entries || []).filter((e) => e.kind !== 'thought' && e.kind !== 'note');
  assert.equal(bgKilledTools[0].running, false);
  assert.equal(bgKilledTools[0].done, true);

  // When background task finishes and delivers SYSTEM_MESSAGE, task_result keeps original toolSummary + " finished"
  writeTranscript(appDataDir, convBg, [
    { step_index: 0, type: 'USER_INPUT', content: 'Run bg', created_at: '2026-11-29T10:00:00Z' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          id: 'c-bg',
          name: 'run_command',
          args: { CommandLine: 'node --test', toolSummary: 'Run baseline test suite', WaitMsBeforeAsync: 500 },
        },
      ],
      created_at: '2026-11-29T10:00:01Z',
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: conv-issue15-bg-keep/task-1',
      created_at: '2026-11-29T10:00:02Z',
    },
    {
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      content:
        '[Message] sender=conv-issue15-bg-keep/task-1\nTask id "conv-issue15-bg-keep/task-1" finished with result:\nCommand exited with code 0',
      created_at: '2026-11-29T10:00:10Z',
    },
  ]);
  resetTranscriptCaches();
  const parsedBgDone = parseThreadTranscript(convBg);
  const taskResult = parsedBgDone.items.find((x) => x.kind === 'task_result');
  assert.ok(taskResult);
  assert.equal(taskResult.title, 'Run baseline test suite finished');
});

test('Issue #15 Static Hygiene: zero middle dots, zero native dialogs, and strict LF across touched files', () => {
  const touchedFiles = [
    'lib/transcript.mjs',
    'sidecars/threads/app.js',
    'sidecars/threads/theme.css',
    'tests/preview-chat-stream-layout.test.mjs',
  ];
  for (const rel of touchedFiles) {
    const abs = join(REPO_ROOT, rel);
    const buf = readFileSync(abs);
    if (rel.endsWith('.mjs')) {
      assert.equal(buf.includes(Buffer.from('\r')), false, `${rel} must use strict LF`);
    }
    const text = buf.toString('utf8');
    assert.equal(text.includes('\u00b7'), false, `${rel} must contain zero U+00B7 middle dots`);
  }

  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);

  // Also ensure every .mjs file in repo remains strict LF
  for (const dir of ['lib', 'mcp', 'scripts', 'sidecars/threads', 'tests']) {
    const absDir = join(REPO_ROOT, dir);
    for (const file of readdirSync(absDir)) {
      if (!file.endsWith('.mjs')) continue;
      const raw = readFileSync(join(absDir, file));
      assert.equal(raw.includes(Buffer.from('\r')), false, `${dir}/${file} must use strict LF`);
    }
  }
});

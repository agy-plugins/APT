import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_DRIFT_WATCH_FILES,
} from '../lib/version-drift.mjs';
import {
  DETAIL_HEAD_PRESERVE_BYTES,
  MAX_ROLLOUT_DETAIL_BYTES,
  buildProjectPathMatcher,
  collectGitWorktreePathsFromDotGit,
  discoverExternalCodexSessions,
  getCodexSessionsDir,
  isPathEqualOrDescendantCrossPlatform,
  loadExternalCodexSessionDetail,
  normalizePathForProjectMatch,
  readRolloutFileDetailSafe,
  reduceExternalCodexRollout,
  resetExternalCodexSessionsCache,
  resolveGitRepoRootPureFs,
} from '../lib/engines/codex-external-sessions.mjs';
import { listExternalCodexSessions, getExternalCodexSessionDetail } from '../lib/store.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function extractBalancedFn(src, fnName) {
  const asyncNeedle = `async function ${fnName}(`;
  const syncNeedle = `function ${fnName}(`;
  let idx = src.indexOf(asyncNeedle);
  if (idx === -1) idx = src.indexOf(syncNeedle);
  assert.notEqual(idx, -1, `Could not find ${fnName}`);
  const parenStart = src.indexOf('(', idx);
  assert.notEqual(parenStart, -1, `Could not find parameter list for ${fnName}`);
  let parenDepth = 0;
  let paramsEnd = -1;
  for (let i = parenStart; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        paramsEnd = i;
        break;
      }
    }
  }
  assert.notEqual(paramsEnd, -1, `Unbalanced parameter list for ${fnName}`);
  const braceStart = src.indexOf('{', paramsEnd);
  assert.notEqual(braceStart, -1, `Could not find opening brace for ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1] || '';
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
    if (inSingle) {
      if (!escaped && ch === "'") inSingle = false;
      escaped = !escaped && ch === '\\';
      continue;
    }
    if (inDouble) {
      if (!escaped && ch === '"') inDouble = false;
      escaped = !escaped && ch === '\\';
      continue;
    }
    if (inTpl) {
      if (!escaped && ch === '`') inTpl = false;
      escaped = !escaped && ch === '\\';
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
      escaped = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      escaped = false;
      continue;
    }
    if (ch === '`') {
      inTpl = true;
      escaped = false;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(idx, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for ${fnName}`);
}

function makeFakeElement(id = '', tagName = 'DIV') {
  const classes = new Set();
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    id,
    tagName: tagName.toUpperCase(),
    hidden: false,
    disabled: false,
    value: '',
    textContent: '',
    innerHTML: '',
    title: '',
    scrollTop: 0,
    scrollHeight: 120,
    clientHeight: 120,
    offsetWidth: 0,
    style: {},
    dataset: {},
    className: '',
    children: [],
    classList: {
      add: (...names) => names.forEach((n) => n && classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, force) => {
        if (force === true) {
          classes.add(name);
          return true;
        }
        if (force === false) {
          classes.delete(name);
          return false;
        }
        if (classes.has(name)) {
          classes.delete(name);
          return false;
        }
        classes.add(name);
        return true;
      },
      contains: (name) => classes.has(name),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    clearListeners: () => listeners.clear(),
    dispatchEvent: (evObj) => {
      const type = typeof evObj === 'string' ? evObj : evObj?.type || '';
      const fns = listeners.get(type) || [];
      for (const fn of fns) {
        fn(typeof evObj === 'object' ? evObj : { type, stopPropagation() {}, preventDefault() {} });
      }
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    focus: () => {},
  };
  return el;
}

function writeRollout(sessionsRoot, relDateDir, filename, lines) {
  const dir = join(sessionsRoot, relDateDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, filename);
  const body = `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`;
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

test('Issue #32 static contracts: zero child_process, no auth.json read, drift watch, rev 16 capability, I18N, zero U+00B7, LF', () => {
  const extModSrc = readFileSync(join(REPO_ROOT, 'lib', 'engines', 'codex-external-sessions.mjs'), 'utf8');
  const storeSrc = readFileSync(join(REPO_ROOT, 'lib', 'store.mjs'), 'utf8');
  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs'), 'utf8');
  const htmlSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'index.html'), 'utf8');
  const cssSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'theme.css'), 'utf8');
  const appSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');

  assert.equal(
    DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/codex-external-sessions.mjs'),
    true,
    'DEFAULT_DRIFT_WATCH_FILES must include lib/engines/codex-external-sessions.mjs',
  );

  // Security hygiene: pure fs only, zero child_process imports/calls, never reads auth.json
  const extModCodeOnly = extModSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.doesNotMatch(extModCodeOnly, /\bchild_process\b/);
  assert.doesNotMatch(extModCodeOnly, /\b(?:execSync|execFileSync|spawnSync|spawn|execFile)\b/);
  assert.doesNotMatch(extModCodeOnly, /auth\.json/);

  // Backend API revision & routes
  assert.match(mainSrc, /const SERVER_API_REVISION = 16;/);
  assert.match(mainSrc, /'external_codex_sessions'/);
  assert.match(mainSrc, /app\.api\(['"]\/api\/external_codex_sessions['"]/);
  assert.match(mainSrc, /app\.api\(['"]\/api\/external_codex_session_detail['"]/);

  // Frontend revision & HTML/CSS anchors
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 16;/);
  for (const id of [
    'external-codex-section',
    'btn-ext-detail-refresh',
    'ext-session-meta-bar',
    'ext-readonly-footer',
  ]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `Missing #${id} in sidecars/threads/index.html`);
  }
  assert.ok(htmlSrc.includes('<div class="composer-wrap">'), 'Missing .composer-wrap in sidecars/threads/index.html');
  for (const cls of [
    '.ext-codex-section',
    '.ext-codex-card',
    '.ext-session-meta-bar',
    '.ext-readonly-footer',
    ':root[data-theme="light"] .ext-codex-card',
  ]) {
    assert.ok(cssSrc.includes(cls), `Missing ${cls} in sidecars/threads/theme.css`);
  }

  // Zero middle dots U+00B7 in all touched runtime files, strict LF in .mjs files
  for (const [label, src] of [
    ['codex-external-sessions.mjs', extModSrc],
    ['store.mjs', storeSrc],
    ['main.mjs', mainSrc],
    ['index.html', htmlSrc],
    ['theme.css', cssSrc],
    ['app.js', appSrc],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${label} must not contain middle dot U+00B7`);
    if (label.endsWith('.mjs')) {
      assert.equal(src.includes('\r'), false, `${label} must use strict LF line endings`);
    }
  }

  // Zero native dialogs in app.js additions
  assert.doesNotMatch(appSrc, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);

  // Trilingual I18N keys present
  const i18nStart = appSrc.indexOf('const I18N = {');
  const i18nEnd = appSrc.indexOf('let curLocale =', i18nStart);
  const ctx = {};
  vm.runInNewContext(`${appSrc.slice(i18nStart, i18nEnd)}; this.I18N = I18N;`, ctx);
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = ctx.I18N[loc];
    assert.ok(dict, `Missing locale ${loc}`);
    for (const k of [
      'extCodexSecTitle',
      'extCodexReadOnlyBadge',
      'extCodexExternalBadge',
      'extCodexOriginRepo',
      'extCodexOriginWorktree',
      'extCodexPreviewBtn',
      'extCodexRefreshBtn',
      'extCodexRefreshTip',
      'extCodexToggleTip',
      'extCodexLoading',
      'extCodexEmpty',
      'extCodexLoadErr',
      'extCodexRetryBtn',
      'extCodexMetaReadOnlyNotice',
      'extCodexFooterNotice',
      'extCodexTruncatedHint',
      'extCodexRefreshDetailTip',
      'extCodexCopyPathBtn',
    ]) {
      assert.ok(dict[k], `Missing ${loc}.${k}`);
    }
    assert.match(String(dict.extCodexTruncatedHint(2, 6.5)), /2.*6\.5/);
  }
});

test('Issue #32 path isolation: border-safe matching, Windows paths, worktree ownership, nested .git exclusion, symlink & junction escape guard', () => {
  resetExternalCodexSessionsCache();
  const root = mkdtempSync(join(tmpdir(), 'pt-ext-iso-'));
  try {
    // Normalize helpers
    assert.deepEqual(normalizePathForProjectMatch('\\\\?\\C:\\Repo\\Sub/'), normalizePathForProjectMatch('c:/repo/sub'));
    assert.equal(normalizePathForProjectMatch('\\\\?\\C:\\Repo\\Sub/').norm, 'c:\\repo\\sub');
    assert.equal(isPathEqualOrDescendantCrossPlatform('/tmp/repo', '/tmp/repo'), true);
    assert.equal(isPathEqualOrDescendantCrossPlatform('/tmp/repo/pkg/a', '/tmp/repo'), true);
    assert.equal(isPathEqualOrDescendantCrossPlatform('/tmp/repo-2', '/tmp/repo'), false);
    assert.equal(isPathEqualOrDescendantCrossPlatform('/tmp/repo-2/src', '/tmp/repo'), false);

    // Build two repos + worktrees + nested foreign git + external dir
    const repoA = join(root, 'repo-alpha');
    const repoASibling = join(root, 'repo-alpha-other');
    const repoB = join(root, 'repo-beta');
    const wtA1 = join(root, '.worktrees', 'wt-a1');
    const wtB1 = join(root, '.worktrees', 'wt-b1');
    const nestedForeign = join(repoA, 'vendor', 'foreign-sub');
    const outsideDir = join(root, 'secret-outside');

    mkdirSync(join(repoA, '.git', 'worktrees', 'wt-a1'), { recursive: true });
    mkdirSync(join(repoA, 'src', 'components'), { recursive: true });
    mkdirSync(join(repoASibling, '.git'), { recursive: true });
    mkdirSync(join(repoB, '.git', 'worktrees', 'wt-b1'), { recursive: true });
    mkdirSync(wtA1, { recursive: true });
    mkdirSync(wtB1, { recursive: true });
    mkdirSync(join(nestedForeign, '.git'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // Wire .git pointers for wt-a1 -> repoA and wt-b1 -> repoB
    writeFileSync(join(wtA1, '.git'), `gitdir: ${join(repoA, '.git', 'worktrees', 'wt-a1')}\n`, 'utf8');
    writeFileSync(join(repoA, '.git', 'worktrees', 'wt-a1', 'gitdir'), `${join(wtA1, '.git')}\n`, 'utf8');
    writeFileSync(join(wtB1, '.git'), `gitdir: ${join(repoB, '.git', 'worktrees', 'wt-b1')}\n`, 'utf8');
    writeFileSync(join(repoB, '.git', 'worktrees', 'wt-b1', 'gitdir'), `${join(wtB1, '.git')}\n`, 'utf8');

    // Pure fs repo resolution checks
    const resolvedSrc = resolveGitRepoRootPureFs(join(repoA, 'src', 'components'));
    assert.equal(resolvedSrc.exists, true);
    assert.equal(
      normalizePathForProjectMatch(resolvedSrc.mainRepoRoot).norm,
      normalizePathForProjectMatch(repoA).norm,
    );
    const resolvedWt = resolveGitRepoRootPureFs(wtA1);
    assert.equal(resolvedWt.exists, true);
    assert.equal(
      normalizePathForProjectMatch(resolvedWt.mainRepoRoot).norm,
      normalizePathForProjectMatch(repoA).norm,
    );
    const worktreesOfA = collectGitWorktreePathsFromDotGit(repoA);
    assert.ok(
      worktreesOfA.some((p) => normalizePathForProjectMatch(p).norm === normalizePathForProjectMatch(wtA1).norm),
    );

    const matcher = buildProjectPathMatcher({
      repoRoot: repoA,
      worktreePaths: [wtB1], // deliberately polluted foreign worktree must still be rejected via .git verification
    });
    assert.equal(matcher.match(repoA)?.matchedVia, 'repo');
    assert.equal(matcher.match(join(repoA, 'src', 'components'))?.matchedVia, 'repo');
    assert.equal(matcher.match(wtA1)?.matchedVia, 'worktree');
    assert.equal(matcher.match(join(wtA1, 'nested'))?.matchedVia, 'worktree');
    assert.equal(matcher.match(repoASibling).matched, false, 'Prefix sibling directory must NEVER match');
    assert.equal(matcher.match(repoB).matched, false, 'Other repo must NEVER match');
    assert.equal(matcher.match(wtB1).matched, false, 'Foreign repo worktree must NEVER match even if passed in worktreePaths');
    assert.equal(matcher.match(nestedForeign).matched, false, 'Nested foreign .git dir inside repoA must NOT belong to repoA');

    // Create symlink/junction tests
    const repoLinkEscape = join(repoA, 'escape-link');
    let createdRepoLink = false;
    try {
      symlinkSync(outsideDir, repoLinkEscape, process.platform === 'win32' ? 'junction' : 'dir');
      createdRepoLink = true;
    } catch {
      // Ignore if environment disallows symlink/junction creation
    }
    if (createdRepoLink) {
      assert.equal(matcher.match(repoLinkEscape).matched, false, 'Realpath symlink escape out of repoA must be rejected');
    }

    // Sessions tree with valid, foreign, managed-dedup, auth.json trap, and symlink escape inside sessionsRoot
    const codexHome = join(root, 'codex-home');
    const sessionsRoot = join(codexHome, 'sessions');
    mkdirSync(join(sessionsRoot, '2026'), { recursive: true });
    writeFileSync(join(codexHome, 'auth.json'), '{"OPENAI_API_KEY":"sk-trap-do-not-read"}', 'utf8');
    writeFileSync(join(sessionsRoot, '2026', 'ignored.txt'), 'nope', 'utf8');

    assert.equal(getCodexSessionsDir({ codexHome }), sessionsRoot);

    const sidRepo = '019a0000-0000-7000-8000-000000000011';
    const sidWt = '019a0000-0000-7000-8000-000000000012';
    const sidManaged = '019a0000-0000-7000-8000-000000000013';
    const sidSibling = '019a0000-0000-7000-8000-000000000014';
    const sidNested = '019a0000-0000-7000-8000-000000000015';
    const sidEscaped = '019a0000-0000-7000-8000-000000000016';

    writeRollout(sessionsRoot, join('2026', '11', '28'), `rollout-2026-11-28T09-00-00-${sidRepo}.jsonl`, [
      { timestamp: '2026-11-28T01:00:00Z', type: 'session_meta', payload: { id: sidRepo, cwd: `${join(repoA, 'src').replace(/\\/g, '/')}/`, git: { branch: 'main' } } },
      { timestamp: '2026-11-28T01:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect alpha src' }] } },
    ]);
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T10-00-00-${sidWt}.jsonl`, [
      { timestamp: '2026-11-29T02:00:00Z', type: 'session_meta', payload: { id: sidWt, cwd: wtA1, git: { branch: 'feat/wt-a1' } } },
      { timestamp: '2026-11-29T02:00:05Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Worktree native session' }] } },
    ]);
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T11-00-00-${sidManaged}.jsonl`, [
      { timestamp: '2026-11-29T03:00:00Z', type: 'session_meta', payload: { id: sidManaged, cwd: repoA } },
      { timestamp: '2026-11-29T03:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Already managed thr-001' }] } },
    ]);
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T11-30-00-${sidSibling}.jsonl`, [
      { timestamp: '2026-11-29T03:30:00Z', type: 'session_meta', payload: { id: sidSibling, cwd: repoASibling } },
      { timestamp: '2026-11-29T03:30:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Sibling repo prompt' }] } },
    ]);
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T11-40-00-${sidNested}.jsonl`, [
      { timestamp: '2026-11-29T03:40:00Z', type: 'session_meta', payload: { id: sidNested, cwd: nestedForeign } },
      { timestamp: '2026-11-29T03:40:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Nested foreign repo' }] } },
    ]);

    // Put a session outside sessionsRoot and junction-link a file/dir inside sessionsRoot
    const outsideSessionsDir = join(root, 'outside-sessions');
    writeRollout(outsideSessionsDir, '.', `rollout-2026-11-29T12-00-00-${sidEscaped}.jsonl`, [
      { timestamp: '2026-11-29T04:00:00Z', type: 'session_meta', payload: { id: sidEscaped, cwd: repoA } },
      { timestamp: '2026-11-29T04:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Outside symlink trap' }] } },
    ]);
    try {
      symlinkSync(
        outsideSessionsDir,
        join(sessionsRoot, '2026', '11', '30'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      // Ignore if environment forbids
    }

    const res = discoverExternalCodexSessions({
      repoRoot: repoA,
      codexHome,
      managedSessionIds: new Set([sidManaged]),
      forceRefresh: true,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(
      res.sessions.map((s) => s.sessionId),
      [sidWt, sidRepo],
      'Only unmanaged sessions belonging to repoA and its worktrees should be returned in reverse chronological order',
    );
    assert.equal(res.sessions[0].matchedVia, 'worktree');
    assert.equal(res.sessions[0].branch, 'feat/wt-a1');
    assert.equal(res.sessions[1].matchedVia, 'repo');
    assert.equal(res.sessions[1].resumeCommand, `codex resume ${sidRepo}`);

    // Cache hit check on immediate repeat without forceRefresh
    const resCached = discoverExternalCodexSessions({
      repoRoot: repoA,
      codexHome,
      managedSessionIds: new Set([sidManaged]),
    });
    assert.equal(resCached.cacheHit, true);
    assert.equal(resCached.sessions.length, 2);

    // Cross-project detail access must fail-closed 403
    const crossDeny = loadExternalCodexSessionDetail({
      sessionId: sidSibling,
      repoRoot: repoA,
      codexHome,
    });
    assert.equal(crossDeny.ok, false);
    assert.equal(crossDeny.statusCode, 403);
    assert.equal(crossDeny.errorCode, 'forbidden_cross_project');

    // Escaped symlink session must NEVER be reachable via detail endpoint
    const escapedDeny = loadExternalCodexSessionDetail({
      sessionId: sidEscaped,
      repoRoot: repoA,
      codexHome,
    });
    assert.equal(escapedDeny.ok, false);
    assert.ok(escapedDeny.statusCode === 403 || escapedDeny.statusCode === 404);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #32 multi-schema rollout parsing: >160KB preamble, dual-stream deduplication, legacy events, malformed lines, >4MB bounded head+tail read', () => {
  resetExternalCodexSessionsCache();
  const root = mkdtempSync(join(tmpdir(), 'pt-ext-parse-'));
  try {
    const repo = join(root, 'repo-main');
    const sessionsRoot = join(root, 'sessions');
    mkdirSync(join(repo, '.git'), { recursive: true });

    // 1. Large preamble (>160KB before first user message), mixed response_item + mirrored event_msg + legacy + malformed JSON
    const sidRich = '019a0000-2222-7000-8000-000000000021';
    const baseInstr = 'X'.repeat(30_000);
    const devPad = 'D'.repeat(150_000);
    const richLines = [
      { timestamp: '2026-11-29T05:00:00Z', type: 'session_meta', payload: { id: sidRich, cwd: repo, cli_version: '0.89.0', base_instructions: { text: baseInstr }, git: { branch: 'feat/big-header', commit_hash: 'deadbeef' } } },
      { timestamp: '2026-11-29T05:00:00Z', type: 'turn_context', payload: { model: 'gpt-5.4-codex', effort: 'high' } },
      { timestamp: '2026-11-29T05:00:01Z', type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: devPad }] } },
      { timestamp: '2026-11-29T05:00:02Z', type: 'response_item', payload: { type: 'message', id: 'msg-u1', role: 'user', content: [{ type: 'input_text', text: 'Real prompt after 180KB preamble\nWith second line' }] } },
      // Mirrored item_completed with same ID should be deduplicated
      { timestamp: '2026-11-29T05:00:02Z', type: 'event_msg', payload: { type: 'item_completed', item: { id: 'msg-u1', type: 'user_message', content: [{ text: 'Real prompt after 180KB preamble\nWith second line' }] } } },
      { timestamp: '2026-11-29T05:00:04Z', type: 'response_item', payload: { type: 'reasoning', id: 'rs-1', summary: [{ type: 'summary_text', text: 'Checking auth flow' }] } },
      { timestamp: '2026-11-29T05:00:05Z', type: 'response_item', payload: { type: 'function_call', name: 'shell_command', call_id: 'call-1', arguments: JSON.stringify({ command: 'git status' }) } },
      { timestamp: '2026-11-29T05:00:06Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-1', output: 'On branch feat/big-header' } },
      { timestamp: '2026-11-29T05:00:07Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call-2', input: '*** Begin Patch\n*** Update File: a.js\n+console.log(1);\n*** End Patch' } },
      { timestamp: '2026-11-29T05:00:08Z', type: 'event_msg', payload: { type: 'exec_command_end', command: ['npm', 'test'], exit_code: 0, aggregated_output: 'All ok' } },
      { timestamp: '2026-11-29T05:00:09Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 4200, input_tokens: 3000, output_tokens: 1200 } } } },
      { timestamp: '2026-11-29T05:00:10Z', type: 'response_item', payload: { type: 'message', id: 'msg-a1', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Completed refactor cleanly.' }] } },
      // Duplicate assistant item_completed with same ID
      { timestamp: '2026-11-29T05:00:10Z', type: 'event_msg', payload: { type: 'item_completed', item: { id: 'msg-a1', type: 'agent_message', text: 'Completed refactor cleanly.' } } },
      { timestamp: '2026-11-29T05:00:11Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Completed refactor cleanly.' } },
      '{"corrupted_partial_trailing_json": true', // Intentional malformed line tolerance
    ];
    const richPath = writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T05-00-00-${sidRich}.jsonl`, richLines);

    const listRes = discoverExternalCodexSessions({ repoRoot: repo, sessionsDir: sessionsRoot, forceRefresh: true });
    assert.equal(listRes.sessions.length, 1);
    assert.equal(listRes.sessions[0].title, 'Real prompt after 180KB preamble With second line', 'Must locate real user prompt past 180KB preamble');
    assert.equal(listRes.sessions[0].branch, 'feat/big-header');
    assert.equal(listRes.sessions[0].model, 'gpt-5.4-codex');
    assert.equal(listRes.sessions[0].updatedAt, '2026-11-29T05:00:11Z');

    const richDetail = loadExternalCodexSessionDetail({ sessionId: sidRich, repoRoot: repo, sessionsDir: sessionsRoot });
    assert.equal(richDetail.ok, true);
    assert.equal(richDetail.session.truncated, false);
    const userMsgs = richDetail.items.filter((i) => i.kind === 'user');
    const asstMsgs = richDetail.items.filter((i) => i.kind === 'assistant');
    const traces = richDetail.items.filter((i) => i.kind === 'trace');
    assert.equal(userMsgs.length, 1, 'Mirrored response_item + item_completed user messages must deduplicate');
    assert.equal(asstMsgs.length, 1, 'Mirrored assistant messages & task_complete must deduplicate');
    assert.ok(traces.length >= 1, 'Tool/reasoning/exec traces should render');
    assert.equal(richDetail.session.usage?.totalTokens, 4200);

    // Mutate file mtime/size -> inside TTL hits cache, once TTL expires incremental file cache picks up update
    const laterLines = [
      ...richLines.slice(0, -1),
      { timestamp: '2026-11-29T06:00:00Z', type: 'response_item', payload: { type: 'message', id: 'msg-u2', role: 'user', content: [{ type: 'input_text', text: 'Followup inside Codex CLI' }] } },
    ];
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T05-00-00-${sidRich}.jsonl`, laterLines);
    const future = new Date(Date.now() + 2000);
    utimesSync(richPath, future, future);
    const listInsideTtl = discoverExternalCodexSessions({ repoRoot: repo, sessionsDir: sessionsRoot });
    assert.equal(listInsideTtl.cacheHit, true);
    assert.equal(listInsideTtl.sessions[0].updatedAt, '2026-11-29T05:00:11Z');
    const listAfterEdit = discoverExternalCodexSessions({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      nowFn: () => Date.now() + 20_000,
    });
    assert.equal(listAfterEdit.cacheHit, false);
    assert.equal(listAfterEdit.sessions[0].updatedAt, '2026-11-29T06:00:00Z');

    // 2. Oversized > 4MB rollout file -> bounded head+tail read without OOM
    const sidHuge = '019a0000-3333-7000-8000-000000000031';
    const hugeLines = [
      { timestamp: '2026-11-29T01:00:00Z', type: 'session_meta', payload: { id: sidHuge, cwd: repo } },
      { timestamp: '2026-11-29T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Head prompt in huge rollout' }] } },
    ];
    const padStr = 'Z'.repeat(8192);
    for (let i = 0; i < 620; i += 1) {
      hugeLines.push({
        timestamp: '2026-11-29T01:05:00Z',
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: `pad-${i}`, output: padStr },
      });
    }
    hugeLines.push({
      timestamp: '2026-11-29T07:00:00Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Tail summary preserved!' }] },
    });
    const hugePath = writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T01-00-00-${sidHuge}.jsonl`, hugeLines);
    const safeRead = readRolloutFileDetailSafe(hugePath, sessionsRoot);
    assert.ok(safeRead && Array.isArray(safeRead.objects));
    assert.equal(safeRead.truncated, true);
    assert.ok(safeRead.fileSize > MAX_ROLLOUT_DETAIL_BYTES);
    assert.ok(safeRead.parsedBytes <= MAX_ROLLOUT_DETAIL_BYTES + 16384);
    assert.ok(DETAIL_HEAD_PRESERVE_BYTES > 0);

    const hugeDetail = loadExternalCodexSessionDetail({ sessionId: sidHuge, repoRoot: repo, sessionsDir: sessionsRoot });
    assert.equal(hugeDetail.ok, true);
    assert.equal(hugeDetail.session.truncated, true);
    assert.equal(hugeDetail.items[0].text, 'Head prompt in huge rollout');
    assert.equal(hugeDetail.items[hugeDetail.items.length - 1].text, 'Tail summary preserved!');

    // Direct reduceExternalCodexRollout unit check on legacy user_message + patch_apply_end
    const reducedLegacy = reduceExternalCodexRollout([
      { timestamp: '2026-11-29T08:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'Legacy prompt' } },
      { timestamp: '2026-11-29T08:00:02Z', type: 'event_msg', payload: { type: 'patch_apply_end', success: true, changes: { 'foo.mjs': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b' } } } },
      { timestamp: '2026-11-29T08:00:03Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Legacy reply' } },
    ]);
    assert.equal(reducedLegacy.items.filter((x) => x.kind === 'user').length, 1);
    assert.equal(reducedLegacy.items.filter((x) => x.kind === 'assistant').length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #32 Sidecar routes & store fail-closed isolation + /api/state zero external scan', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pt-ext-routes-'));
  try {
    const geminiDir = join(tempRoot, 'gemini');
    const appDataDir = join(tempRoot, 'appdata');
    const codexHome = join(tempRoot, 'codex-home');
    const sessionsRoot = join(codexHome, 'sessions');
    const repoA = join(tempRoot, 'repo-a');
    const repoB = join(tempRoot, 'repo-b');
    mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', 'coord-a'), { recursive: true });
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(join(repoB, '.git'), { recursive: true });

    const managedSid = '019a0000-4444-7000-8000-000000000041';
    const extASid = '019a0000-4444-7000-8000-000000000042';
    const extBSid = '019a0000-4444-7000-8000-000000000043';

    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T01-00-00-${managedSid}.jsonl`, [
      { timestamp: '2026-11-29T01:00:00Z', type: 'session_meta', payload: { id: managedSid, cwd: repoA } },
      { timestamp: '2026-11-29T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Managed Codex session' }] } },
    ]);
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T02-00-00-${extASid}.jsonl`, [
      { timestamp: '2026-11-29T02:00:00Z', type: 'session_meta', payload: { id: extASid, cwd: repoA, git: { branch: 'dev' } } },
      { timestamp: '2026-11-29T02:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'External Repo A session' }] } },
    ]);
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T03-00-00-${extBSid}.jsonl`, [
      { timestamp: '2026-11-29T03:00:00Z', type: 'session_meta', payload: { id: extBSid, cwd: repoB, git: { branch: 'main' } } },
      { timestamp: '2026-11-29T03:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Secret Repo B session' }] } },
    ]);

    // Register coordinator + managed codex thread (using managedSid) in registry.json
    const regDir = join(appDataDir, 'project-threads');
    mkdirSync(regDir, { recursive: true });
    const normRepoA = normalizePathForProjectMatch(repoA).norm;
    writeFileSync(
      join(regDir, 'registry.json'),
      JSON.stringify({
        coordinators: {
          'coord-a': {
            coordinatorId: 'coord-a',
            workspacePath: repoA,
            repoRoot: repoA,
            scopeKey: normRepoA,
          },
        },
        threads: {
          'pt-managed-codex': {
            threadId: 'pt-managed-codex',
            localId: 'thr-001',
            projectSeq: 1,
            scopeKey: normRepoA,
            workspacePath: repoA,
            repoRoot: repoA,
            coordinatorId: 'coord-a',
            title: 'Managed thread',
            engine: 'codex',
            codex: { sessionId: managedSid },
            createdAt: '2026-11-29T01:00:00Z',
          },
        },
      }),
      'utf8',
    );

    const sdkStub = join(tempRoot, 'sdk-stub.mjs');
    writeFileSync(
      sdkStub,
      `export class Response { constructor(body, init) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { this.routes = []; globalThis.__PT_ROUTES = this.routes; }
  page() {}
  api(path, handler, method) { this.routes.push({ path, handler, method }); }
  run() {}
  start() {}
}
`,
      'utf8',
    );
    const loader = join(tempRoot, 'loader.mjs');
    writeFileSync(
      loader,
      `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  return nextResolve(specifier, ctx);
}
`,
      'utf8',
    );
    const driver = join(tempRoot, 'driver.mjs');
    writeFileSync(
      driver,
      `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loader)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);
const routes = globalThis.__PT_ROUTES || [];
const stateRoute = routes.find((r) => r.path === '/api/state' && r.method === 'GET');
const listRoute = routes.find((r) => r.path === '/api/external_codex_sessions' && r.method === 'GET');
const detailRoute = routes.find((r) => r.path === '/api/external_codex_session_detail' && r.method === 'GET');

const stateRes = await stateRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', compact: '1' });
const unscopedList = await listRoute.handler({});
const listA = await listRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', refresh: '1' });
const detailOk = await detailRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', sessionId: ${JSON.stringify(extASid)} });
const detailForbidden = await detailRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', sessionId: ${JSON.stringify(extBSid)} });
const detailMissing = await detailRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', sessionId: '019a0000-4444-7000-8000-999999999999' });
const detailBadSid = await detailRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', sessionId: '../bad && rm -rf /' });

process.stdout.write(JSON.stringify({
  hasListRoute: Boolean(listRoute),
  hasDetailRoute: Boolean(detailRoute),
  stateKeys: Object.keys(stateRes),
  stateHasExt: 'externalCodexSessions' in stateRes,
  rev: stateRes.serverInfo?.apiRevision,
  caps: stateRes.serverInfo?.capabilities,
  unscopedList,
  listA,
  detailOk,
  detailForbidden,
  detailMissing,
  detailBadSid,
}));
process.exit(0);
`,
      'utf8',
    );

    const out = execFileSync(process.execPath, [driver], {
      cwd: tempRoot,
      env: {
        ...process.env,
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        CODEX_HOME: codexHome,
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.hasListRoute, true);
    assert.equal(parsed.hasDetailRoute, true);
    assert.equal(parsed.stateHasExt, false, '/api/state must never embed or scan external Codex sessions');
    assert.equal(parsed.rev, 16);
    assert.ok(parsed.caps.includes('external_codex_sessions'));

    assert.equal(parsed.unscopedList.scoped, false);
    assert.deepEqual(parsed.unscopedList.sessions, []);

    assert.equal(parsed.listA.ok, true);
    assert.deepEqual(
      parsed.listA.sessions.map((s) => s.sessionId),
      [extASid],
      'Managed Codex thr-001 session and Repo B session must both be excluded from Repo A external list',
    );

    assert.equal(parsed.detailOk.ok, true);
    assert.equal(parsed.detailOk.session.sessionId, extASid);
    assert.equal(parsed.detailOk.items[0].text, 'External Repo A session');

    assert.equal(parsed.detailForbidden.ok, false);
    assert.equal(parsed.detailForbidden.statusCode, 403);
    assert.equal(parsed.detailForbidden.errorCode, 'forbidden_cross_project');

    assert.equal(parsed.detailMissing.ok, false);
    assert.equal(parsed.detailMissing.statusCode, 404);

    assert.equal(parsed.detailBadSid.ok, false);
    assert.equal(parsed.detailBadSid.statusCode, 400);

    // Direct store checks verify export signatures work identically
    assert.equal(typeof listExternalCodexSessions, 'function');
    assert.equal(typeof getExternalCodexSessionDetail, 'function');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Issue #32 Frontend VM: capability gating, lazy collapse/expand, read-only preview UI locking, managed switch restore, and scope reset', async () => {
  const appJs = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);

  const elements = new Map();
  const makeEl = (id, tagName = 'DIV') => {
    const el = makeFakeElement(id, tagName);
    elements.set(id, el);
    return el;
  };
  const getEl = (id) => {
    if (!elements.has(id)) makeEl(id, id.startsWith('btn-') ? 'BUTTON' : id === 'chat-input' ? 'TEXTAREA' : 'DIV');
    return elements.get(id);
  };
  for (const id of [
    'external-codex-section',
    'ext-session-meta-bar',
    'composer-wrap',
    'ext-readonly-footer',
    'btn-ext-detail-refresh',
    'chat-input',
    'btn-send',
    'live-bar',
    'btn-sync-coord',
    'btn-chat-coord',
    'btn-archive-cur',
    'btn-clean-wt-cur',
    'btn-popout-cur',
    'chat-status-dot',
    'chat-sandbox-badge',
    'chat-engine-badge',
    'btn-copy-codex-resume',
    'chat-tid',
    'chat-title-text',
    'other-running-badge',
    'board-screen',
    'thread-screen',
    'settings-screen',
    'board-body',
    'chat-stream',
    'composer-meta',
    'composer-model-banner',
    'pt-model-menu',
    'pt-slash-menu',
    'board-drift-banner',
  ]) {
    makeEl(id, id === 'chat-input' ? 'TEXTAREA' : id.startsWith('btn-') ? 'BUTTON' : 'DIV');
  }

  const apiCalls = [];
  const copiedTexts = [];
  const validSid = '019a0000-5555-7000-8000-000000000051';

  // Track delegation cleanly on elExternalCodexSection
  const extSectionEl = getEl('external-codex-section');
  let extSectionHtmlBacking = '';
  Object.defineProperty(extSectionEl, 'innerHTML', {
    get: () => extSectionHtmlBacking,
    set: (v) => {
      extSectionHtmlBacking = String(v ?? '');
      for (const bid of ['btn-ext-codex-toggle', 'btn-ext-codex-refresh', 'btn-ext-codex-retry', 'dyn-preview-btn', 'dyn-copy-resume-btn', 'dyn-copy-cwd-btn']) {
        getEl(bid).clearListeners();
      }
      getEl('dyn-preview-btn').dataset.sid = validSid;
      getEl('dyn-copy-resume-btn').dataset.sid = validSid;
      getEl('dyn-copy-cwd-btn').dataset.cwd = '/repo-a/.worktrees/wt-ext';
    },
  });
  extSectionEl.querySelector = (sel) => {
    if (sel === '#btn-ext-codex-toggle' && extSectionHtmlBacking.includes('id="btn-ext-codex-toggle"')) {
      return getEl('btn-ext-codex-toggle');
    }
    if (sel === '#btn-ext-codex-refresh' && extSectionHtmlBacking.includes('id="btn-ext-codex-refresh"')) {
      return getEl('btn-ext-codex-refresh');
    }
    if (sel === 'button[data-action="ext-retry"]' && extSectionHtmlBacking.includes('data-action="ext-retry"')) {
      return getEl('btn-ext-codex-retry');
    }
    return null;
  };
  extSectionEl.querySelectorAll = (sel) => {
    if (sel === 'button[data-action="ext-preview"]' && extSectionHtmlBacking.includes('data-action="ext-preview"')) {
      return [getEl('dyn-preview-btn')];
    }
    if (sel === 'button[data-action="ext-copy-resume"]' && extSectionHtmlBacking.includes('data-action="ext-copy-resume"')) {
      return [getEl('dyn-copy-resume-btn')];
    }
    if (sel === 'button[data-action="ext-copy-cwd"]' && extSectionHtmlBacking.includes('data-action="ext-copy-cwd"')) {
      return [getEl('dyn-copy-cwd-btn')];
    }
    return [];
  };

  const headerClickBindStart = appJs.indexOf("const btnCopyCodexResume = document.getElementById('btn-copy-codex-resume');");
  const headerClickBindEnd = appJs.indexOf("document.getElementById('btn-archive-cur')", headerClickBindStart);
  assert.ok(headerClickBindStart > 0 && headerClickBindEnd > headerClickBindStart);

  const vmCtx = {
    document: {
      documentElement: { lang: 'en', dataset: {} },
      getElementById: (id) => getEl(id),
    },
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
    URLSearchParams,
    AbortController,
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;'),
    fmtRel: () => 'now',
    relTime: () => 'just now',
    renderSkeletonLoader: () => '<div class="skel"></div>',
    renderThreadLoadError: (msg) => { getEl('chat-stream').innerHTML = `<div class="err">${msg}</div>`; },
    renderThreadItems: (items) => {
      vmCtx.lastRenderedItems = items;
      getEl('chat-stream').innerHTML = items.map((x) => `<div class="item-${x.kind}">${x.text || ''}</div>`).join('');
    },
    abortOpenThreadRequest: () => {},
    closeModelMenu: () => { vmCtx.modelMenuOpen = false; },
    renderModelMenu: () => {},
    resetSlashComposerState: () => {},
    clearToast: () => {},
    flashToast: (msg, tone) => apiCalls.push({ kind: 'toast', msg, tone }),
    clearExpiredToastOnRecovery: () => {},
    copyText: (txt, toastMsg) => {
      copiedTexts.push({ txt, toastMsg });
      return Promise.resolve(true);
    },
    buildScopePayload: (extra = {}) => ({ workspace: '/repo-a', coordinatorId: 'coord-a', ...extra }),
    applyLocale: (loc) => { if (loc) vmCtx.curLocale = loc; },
    isCodexThread: (th) => th?.engine === 'codex',
    canOpenThreadInMain: (th) => Boolean(th?.conversationId) && th?.engine !== 'codex',
    formatModelDisplay: (m) => String(m || 'Default'),
    sanitizeModelDisplayText: (m) => String(m || ''),
    updateCoordinatorControls: () => {
      getEl('btn-chat-coord').hidden = false;
    },
    syncHostConversationScope: async () => false,
    setLiveStatus: () => {},
    renderBoard: () => {},
    renderDecisions: () => {},
    fetchJsonWithTimeout: async (url) => {
      apiCalls.push({ kind: 'fetch', url });
      if (url.startsWith('/api/external_codex_sessions')) {
        return {
          data: {
            ok: true,
            scoped: true,
            scopeKey: '/repo-a',
            locale: 'en',
            sessions: [
              {
                sessionId: validSid,
                title: 'External CLI Task',
                cwd: '/repo-a/.worktrees/wt-ext',
                branch: 'feat/ext-cli',
                matchedVia: 'worktree',
                updatedAt: '2026-11-29T06:00:00Z',
                resumeCommand: `codex resume ${validSid}`,
              },
            ],
          },
        };
      }
      if (url.startsWith('/api/external_codex_session_detail')) {
        return {
          data: {
            ok: true,
            locale: 'en',
            stamp: '1:100:full',
            session: {
              sessionId: validSid,
              title: 'External CLI Task',
              cwd: '/repo-a/.worktrees/wt-ext',
              branch: 'feat/ext-cli',
              matchedVia: 'worktree',
              truncated: true,
              fileSize: 6 * 1024 * 1024,
              readOnly: true,
              external: true,
            },
            items: [
              { id: 'ext-user-1', kind: 'user', text: 'Analyze issue 32' },
              { id: 'ext-asst-2', kind: 'assistant', text: 'Done readonly.' },
            ],
          },
        };
      }
      if (url.startsWith('/api/state')) {
        return {
          data: {
            ok: true,
            scopeKey: '/repo-a',
            threads: [],
            decisions: [],
            serverInfo: {
              apiRevision: 16,
              capabilities: ['codex_engine', 'external_codex_sessions'],
            },
          },
        };
      }
      return { data: { ok: true } };
    },
  };

  vm.runInNewContext(
    `
    ${appJs.slice(i18nStart, i18nEnd)}
    const EXPECTED_SERVER_API_REVISION = 16;
    const API_READ_TIMEOUT_MS = 10000;
    const SAFE_CODEX_SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
    const THREAD_HISTORY_PAGE_SIZE = 40;
    const BOARD_POLL_WHILE_THREAD_OPEN_MS = 15000;
    const ICONS = {
      copy: '<svg/>',
      chevronRight: '<svg/>',
      chevronDown: '<svg/>',
      refresh: '<svg/>',
      folder: '<svg/>',
      plus: '<svg/>',
      arrowUp: '<svg/>',
    };
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;

    const elExternalCodexSection = document.getElementById('external-codex-section');
    const elExtSessionMetaBar = document.getElementById('ext-session-meta-bar');
    const elComposerWrap = document.getElementById('composer-wrap');
    const elExtReadonlyFooter = document.getElementById('ext-readonly-footer');
    const elBtnExtDetailRefresh = document.getElementById('btn-ext-detail-refresh');
    const elChatInput = document.getElementById('chat-input');
    const elSendBtn = document.getElementById('btn-send');
    const elLiveBar = document.getElementById('live-bar');
    const elBoardScreen = document.getElementById('board-screen');
    const elThreadScreen = document.getElementById('thread-screen');
    const elSettingsScreen = document.getElementById('settings-screen');
    const elBoardBody = document.getElementById('board-body');
    const elChatStream = document.getElementById('chat-stream');
    const elPtModelMenu = document.getElementById('pt-model-menu');
    const elSlashMenu = document.getElementById('pt-slash-menu');

    let serverCapabilities = new Set(['codex_engine']);
    let lastSnap = {
      scopeKey: '/repo-a',
      scopeKind: 'workspace',
      workspacePath: '/repo-a',
      threads: [],
      serverInfo: { apiRevision: 15, capabilities: ['codex_engine'] },
    };
    let scopeEpoch = 1;
    let activeScopeKey = '/repo-a';
    let lastHostConvId = 'coord-a';
    let lastBoardKey = '';
    let lastBoardRefreshAt = 0;
    let boardRefreshInFlight = false;
    let boardRefreshQueuedForce = false;
    let lastCoordinatorTurnStamp = '';
    let lastSnapScopeEpoch = 1;
    let lastHasGitRepo = true;
    let manualPopoutConvId = '';
    let workspace = '/repo-a';
    let hostProjectId = '';
    let boardScrollTop = 0;
    let settingsScreenOpen = false;
    let isPanelHidden = () => false;
    let isLiveOk = true;
    let cachedThreads = [];
    let cachedArchivedThreads = [];
    let openThreadId = '';
    let openThreadObj = null;
    let openThreadReqSeq = 0;
    let openThreadAbortController = null;
    let openThreadEpochRetryCount = 0;
    let lastThreadStamp = '';
    let lastRenderedItems = null;
    let briefExpanded = false;
    let modelMenuOpen = false;
    let slashMenuOpen = false;
    let isImeComposing = false;
    let threadVisibleCount = 40;
    let activeModalCtx = null;
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const expandedUserMsgIds = new Set();
    const pendingModelByThread = new Map();
    const expandedCustomDecisionIds = new Set();
    const decisionCustomDrafts = new Map();
    const decisionImeComposingIds = new Set();
    let deferredDecisionsList = null;
    let lastDecisionsRenderKey = '';
    let memoryActiveView = 'index';
    let memoryActiveTopicId = '';
    let memoryActiveTopicData = null;
    let memorySnapshot = null;
    let memoryImeComposing = false;
    let lastMemoryTopicsKey = '';
    const setMemoryDirty = () => {};
    let threadOpenState = new Map();
    let currentTab = 'threads';
    let cancelingThreadIds = new Set();
    let sendFollowUpInFlight = false;
    let loadedSettingsData = null;
    let settingsNeedsRefresh = false;
    let lastSettingsAutoLoadAt = 0;
    const SETTINGS_AUTO_REFRESH_MIN_MS = 10000;
    let closePtModal = () => {};
    let loadSettingsData = () => {};

    let externalCodexExpanded = false;
    let externalCodexLoading = false;
    let externalCodexLoaded = false;
    let externalCodexError = '';
    let externalCodexSessions = [];
    let externalCodexScopeKey = '';
    let externalCodexReqSeq = 0;
    let externalCodexAbortController = null;
    let lastExternalCodexRenderKey = '';
    let openExternalCodexSessionId = '';
    let openExternalCodexSessionObj = null;
    let openExternalCodexReqSeq = 0;
    let openExternalCodexAbortController = null;

    ${extractBalancedFn(appJs, 'supportsExternalCodexSessions')}
    ${extractBalancedFn(appJs, 'resetExternalCodexState')}
    ${extractBalancedFn(appJs, 'renderExternalCodexCard')}
    ${extractBalancedFn(appJs, 'renderExternalCodexSection')}
    ${extractBalancedFn(appJs, 'loadExternalCodexSessions')}
    ${extractBalancedFn(appJs, 'abortOpenExternalCodexRequest')}
    ${extractBalancedFn(appJs, 'applyExternalReadOnlyUiState')}
    ${extractBalancedFn(appJs, 'renderExternalCodexHeader')}
    ${extractBalancedFn(appJs, 'openExternalCodexSessionDrawer')}
    ${extractBalancedFn(appJs, 'refreshOpenExternalCodexSession')}
    ${extractBalancedFn(appJs, 'renderThreadHeader')}
    ${extractBalancedFn(appJs, 'openModelMenu')}
    ${extractBalancedFn(appJs, 'closeThreadDrawer')}
    ${extractBalancedFn(appJs, 'syncSendButtonState')}
    ${extractBalancedFn(appJs, 'sendChatFollowUp')}
    ${extractBalancedFn(appJs, 'cancelRunningThread')}
    ${extractBalancedFn(appJs, 'triggerSlashButtonEntry')}
    ${extractBalancedFn(appJs, 'handleChatInputKeydown')}
    ${appJs.slice(headerClickBindStart, headerClickBindEnd)}

    this.api = {
      renderExternalCodexSection,
      loadExternalCodexSessions,
      resetExternalCodexState,
      openExternalCodexSessionDrawer,
      refreshOpenExternalCodexSession,
      renderThreadHeader,
      openModelMenu,
      closeThreadDrawer,
      syncSendButtonState,
      sendChatFollowUp,
      cancelRunningThread,
      triggerSlashButtonEntry,
      handleChatInputKeydown,
      setLastSnap: (s) => {
        lastSnap = s;
        serverCapabilities = new Set(Array.isArray(s?.serverInfo?.capabilities) ? s.serverInfo.capabilities : []);
      },
      setWorkspace: (w) => { workspace = w; activeScopeKey = w; },
      getState: () => ({
        externalCodexExpanded,
        externalCodexLoaded,
        externalCodexSessions,
        openExternalCodexSessionId,
        openExternalCodexSessionObj,
        modelMenuOpen,
      }),
    };
    `,
    vmCtx,
  );

  // 1. Capability gate: rev 15 keeps external section completely hidden
  vmCtx.api.setLastSnap({
    scopeKey: '/repo-a',
    scopeKind: 'workspace',
    workspacePath: '/repo-a',
    serverInfo: { apiRevision: 15, capabilities: ['codex_engine'] },
  });
  vmCtx.api.renderExternalCodexSection();
  assert.equal(getEl('external-codex-section').hidden, true);
  assert.equal(apiCalls.filter((c) => c.kind === 'fetch').length, 0);

  // 2. Enable rev 16 + capability: section shows COLLAPSED by default and still makes ZERO fetches!
  vmCtx.api.setLastSnap({
    scopeKey: '/repo-a',
    scopeKind: 'workspace',
    workspacePath: '/repo-a',
    threads: [],
    serverInfo: { apiRevision: 16, capabilities: ['codex_engine', 'external_codex_sessions'] },
  });
  vmCtx.api.renderExternalCodexSection();
  assert.equal(getEl('external-codex-section').hidden, false);
  assert.equal(vmCtx.api.getState().externalCodexExpanded, false);
  assert.equal(apiCalls.filter((c) => c.kind === 'fetch').length, 0, 'Collapsed section must NEVER eager-scan');
  assert.equal(getEl('external-codex-section').innerHTML.includes('btn-ext-codex-toggle'), true);

  // 3. First expand triggers lazy fetch & renders read-only card with zero lifecycle buttons
  getEl('btn-ext-codex-toggle').dispatchEvent({ type: 'click', stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(vmCtx.api.getState().externalCodexExpanded, true);
  assert.equal(apiCalls.filter((c) => c.url?.includes('/api/external_codex_sessions')).length, 1);
  const secHtml = getEl('external-codex-section').innerHTML;
  assert.ok(secHtml.includes('Read-only'));
  assert.ok(secHtml.includes('External Codex'));
  assert.ok(secHtml.includes('Worktree'));
  assert.ok(secHtml.includes('feat/ext-cli'));
  assert.equal(secHtml.includes('btn-archive'), false, 'External card must have zero archive/lifecycle buttons');

  // Re-collapse and re-expand must NOT re-fetch unnecessarily once loaded for same scope
  getEl('btn-ext-codex-toggle').dispatchEvent({ type: 'click', stopPropagation() {} });
  getEl('btn-ext-codex-toggle').dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(apiCalls.filter((c) => c.url?.includes('/api/external_codex_sessions')).length, 1);

  // Refresh button explicitly fetches with refresh=1
  getEl('btn-ext-codex-refresh').dispatchEvent({ type: 'click', stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));
  const listCalls = apiCalls.filter((c) => c.url?.includes('/api/external_codex_sessions'));
  assert.equal(listCalls.length, 2);
  assert.ok(listCalls[1].url.includes('refresh=1'));

  // Verify card copy-resume & copy-cwd buttons
  getEl('dyn-copy-resume-btn').dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(copiedTexts.at(-1)?.txt, `codex resume ${validSid}`);
  getEl('dyn-copy-cwd-btn').dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(copiedTexts.at(-1)?.txt, '/repo-a/.worktrees/wt-ext');

  // 4. Open read-only preview drawer via card Preview button
  getEl('dyn-preview-btn').dispatchEvent({ type: 'click', stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(vmCtx.api.getState().openExternalCodexSessionId, validSid);
  assert.equal(getEl('thread-screen').hidden, false);
  assert.equal(getEl('composer-wrap').hidden, true, 'Composer must be hidden in external read-only preview');
  assert.equal(getEl('ext-readonly-footer').hidden, false);
  assert.equal(getEl('ext-session-meta-bar').hidden, false);
  assert.ok(getEl('ext-session-meta-bar').innerHTML.includes('Head + latest ~4MB of 6MB log'), 'Truncated badge must render');
  assert.equal(getEl('chat-input').disabled, true);
  assert.equal(getEl('btn-send').disabled, true);
  assert.equal(getEl('btn-sync-coord').hidden, true);
  assert.equal(getEl('btn-chat-coord').hidden, true);
  assert.equal(getEl('btn-archive-cur').hidden, true);
  assert.equal(getEl('btn-clean-wt-cur').hidden, true);
  assert.equal(getEl('btn-popout-cur').hidden, true);
  assert.equal(getEl('chat-status-dot').hidden, true);
  assert.equal(getEl('btn-ext-detail-refresh').hidden, false);
  assert.equal(getEl('btn-copy-codex-resume').disabled, false);

  // Header resume copy works in external preview
  const copyCountBeforeHdr = copiedTexts.length;
  getEl('btn-copy-codex-resume').dispatchEvent('click');
  assert.equal(copiedTexts.length, copyCountBeforeHdr + 1);
  assert.equal(copiedTexts.at(-1).txt, `codex resume ${validSid}`);

  // All interactive actions are blocked while in read-only external preview
  const fetchCountBefore = apiCalls.filter((c) => c.kind === 'fetch').length;
  getEl('chat-input').value = 'try to send';
  vmCtx.api.syncSendButtonState();
  assert.equal(getEl('btn-send').disabled, true);
  await vmCtx.api.sendChatFollowUp();
  await vmCtx.api.cancelRunningThread();
  vmCtx.api.openModelMenu();
  vmCtx.api.triggerSlashButtonEntry();
  vmCtx.api.handleChatInputKeydown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(vmCtx.api.getState().modelMenuOpen, false);
  assert.equal(
    apiCalls.filter((c) => c.kind === 'fetch').length,
    fetchCountBefore,
    'No send/cancel/mutation fetch may fire from read-only external preview',
  );

  // 5. Switch to a managed thread -> restores composer & managed buttons cleanly
  vmCtx.api.renderThreadHeader({
    threadId: 'pt-managed-1',
    localId: 'thr-001',
    title: 'Managed Worktree Thread',
    engine: 'codex',
    worktreePath: '/repo-a/.worktrees/thr-001',
    codex: { sessionId: validSid, sandboxMode: 'workspace-write' },
  });
  assert.equal(getEl('composer-wrap').hidden, false);
  assert.equal(getEl('ext-readonly-footer').hidden, true);
  assert.equal(getEl('ext-session-meta-bar').hidden, true);
  assert.equal(getEl('btn-sync-coord').hidden, false);
  assert.equal(getEl('chat-status-dot').hidden, false);
  assert.equal(getEl('btn-ext-detail-refresh').hidden, true);

  // 6. Verify invalid sessionId is rejected safely & resetExternalCodexState closes drawer and resets cache
  await vmCtx.api.openExternalCodexSessionDrawer(validSid);
  assert.equal(getEl('thread-screen').hidden, false);
  const detailCallsBefore = apiCalls.filter((c) => c.url?.includes('/api/external_codex_session_detail')).length;
  await vmCtx.api.openExternalCodexSessionDrawer('../bad && echo');
  await vmCtx.api.refreshOpenExternalCodexSession({ forceBottom: false });
  const detailCallsAfter = apiCalls.filter((c) => c.url?.includes('/api/external_codex_session_detail')).length;
  assert.equal(detailCallsAfter, detailCallsBefore + 1, 'Invalid sessionId must be rejected, valid refresh reloads once');

  vmCtx.api.resetExternalCodexState({ closePreview: true });
  assert.equal(vmCtx.api.getState().openExternalCodexSessionId, '');
  assert.equal(vmCtx.api.getState().externalCodexExpanded, false);
  assert.equal(vmCtx.api.getState().externalCodexLoaded, false);
  assert.equal(vmCtx.api.getState().externalCodexSessions.length, 0);
  assert.equal(getEl('thread-screen').hidden, true);
  assert.equal(getEl('board-screen').hidden, false);
  assert.equal(getEl('composer-wrap').hidden, false);
});

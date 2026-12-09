import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import { closeStoreDb, openStoreDb, writeRegistrySnapshotToDb } from '../lib/db.mjs';
import {
  DEFAULT_DRIFT_WATCH_FILES,
} from '../lib/version-drift.mjs';
import { CODEX_SESSION_ID_RE } from '../lib/engines/codex-client.mjs';
import * as extSessionsMod from '../lib/engines/codex-external-sessions.mjs';
import * as storeMod from '../lib/store.mjs';
import {
  DETAIL_HEAD_PRESERVE_BYTES,
  MAX_ROLLOUT_DETAIL_BYTES,
  buildProjectPathMatcher,
  collectGitWorktreePathsFromDotGit,
  discoverExternalCodexSessions,
  getCodexSessionsDir,
  getExternalCodexSessionCacheStats,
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

function writeZstRollout(sessionsRoot, relDateDir, filename, linesOrBuf) {
  const dir = join(sessionsRoot, relDateDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, filename);
  const rawBuf = Buffer.isBuffer(linesOrBuf)
    ? linesOrBuf
    : Buffer.from(`${linesOrBuf.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`, 'utf8');
  const compressed = zlib.zstdCompressSync(rawBuf);
  writeFileSync(filePath, compressed);
  return { filePath, rawBytes: rawBuf.length, compressedBytes: compressed.length };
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
  assert.match(mainSrc, /const SERVER_API_REVISION = 37;/);
  assert.match(mainSrc, /'external_codex_sessions'/);
  assert.match(mainSrc, /app\.api\(['"]\/api\/external_codex_sessions['"]/);
  assert.match(mainSrc, /app\.api\(['"]\/api\/external_codex_session_detail['"]/);

  // Frontend revision & HTML/CSS anchors
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 37;/);
  for (const id of [
    'archived-subtabs',
    'btn-archived-subtab-threads',
    'btn-archived-subtab-ext',
    'lbl-archived-subtab-threads',
    'lbl-archived-subtab-ext',
    'cnt-archived-subtab-threads',
    'cnt-archived-subtab-ext',
    'external-codex-section',
    'btn-ext-detail-refresh',
    'ext-session-meta-bar',
    'ext-readonly-footer',
  ]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `Missing #${id} in sidecars/threads/index.html`);
  }
  const threadsPaneStart = htmlSrc.indexOf('<div id="threads-pane">');
  const libraryPaneStart = htmlSrc.indexOf('<div id="library-pane"');
  const archivedPaneStart = htmlSrc.indexOf('<div id="archived-pane"');
  assert.ok(threadsPaneStart > 0 && libraryPaneStart > threadsPaneStart && archivedPaneStart > libraryPaneStart);
  const threadsPaneHtml = htmlSrc.slice(threadsPaneStart, libraryPaneStart);
  const archivedPaneHtml = htmlSrc.slice(archivedPaneStart);
  assert.equal(
    threadsPaneHtml.includes('id="external-codex-section"'),
    false,
    '#threads-pane must not contain #external-codex-section',
  );
  assert.ok(
    archivedPaneHtml.includes('id="archived-subtabs"') && archivedPaneHtml.includes('id="external-codex-section"'),
    '#archived-pane must contain #archived-subtabs and #external-codex-section',
  );
  assert.ok(htmlSrc.includes('<div class="composer-wrap">'), 'Missing .composer-wrap in sidecars/threads/index.html');
  for (const cls of [
    '.archived-subtabs',
    '.archived-subtab-btn',
    ':root[data-theme="light"] .archived-subtabs',
    '.ext-codex-section',
    '.ext-codex-card',
    '.ext-session-meta-bar',
    '.ext-readonly-footer',
    ':root[data-theme="light"] .ext-codex-card',
  ]) {
    assert.ok(cssSrc.includes(cls), `Missing ${cls} in sidecars/threads/theme.css`);
  }
  assert.match(cssSrc, /@media \(max-width:\s*340px\)[\s\S]*?\.archived-subtab-btn\b/);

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
      'archivedSubtabsLabel',
      'archivedSubtabThreads',
      'archivedSubtabExtCodex',
      'archivedSubtabThreadsTip',
      'archivedSubtabExtCodexTip',
    ]) {
      assert.ok(dict[k], `Missing ${loc}.${k}`);
    }
    assert.match(String(dict.extCodexTruncatedHint(2, 6.5)), /2.*6\.5/);
  }
});

test('Issue #32 path isolation: border-safe matching, Windows paths, worktree ownership, nested .git exclusion, symlink & junction escape guard', () => {
  resetExternalCodexSessionsCache();
  const root = makeTestTempDir('pt-ext-iso-');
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
    writeFileSync(
      join(codexHome, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: ['sk', 'trap', 'do', 'not', 'read'].join('-') }),
      'utf8',
    );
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
    removeTestTempDir(root);
  }
});

test('Issue #32 multi-schema rollout parsing: >160KB preamble, dual-stream deduplication, legacy events, malformed lines, >4MB bounded head+tail read', () => {
  resetExternalCodexSessionsCache();
  const root = makeTestTempDir('pt-ext-parse-');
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
    removeTestTempDir(root);
  }
});

test('Issue #32 Sidecar routes & store fail-closed isolation + /api/state zero external scan', async () => {
  const tempRoot = makeTestTempDir('pt-ext-routes-');
  try {
    const geminiDir = join(tempRoot, 'gemini');
    const appDataDir = join(tempRoot, 'appdata');
    const codexHome = join(tempRoot, 'codex-home');
    const sessionsRoot = join(codexHome, 'sessions');
    const repoA = join(tempRoot, 'repo-a');
    const repoB = join(tempRoot, 'repo-b');
    const repoUninit = join(tempRoot, 'repo-uninit-git');
    mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', 'coord-a'), { recursive: true });
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(join(repoB, '.git'), { recursive: true });
    mkdirSync(join(repoUninit, '.git'), { recursive: true });

    const managedSid = '019a0000-4444-7000-8000-000000000041';
    const extASid = '019a0000-4444-7000-8000-000000000042';
    const extBSid = '019a0000-4444-7000-8000-000000000043';
    const extUninitSid = '019a0000-4444-7000-8000-000000000044';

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
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T04-00-00-${extUninitSid}.jsonl`, [
      { timestamp: '2026-11-29T04:00:00Z', type: 'session_meta', payload: { id: extUninitSid, cwd: repoUninit, git: { branch: 'main' } } },
      { timestamp: '2026-11-29T04:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Uninit Git Repo external session' }] } },
    ]);

    // Register coordinator (with retiredCoordinatorIds + projectId) + second repoB coordinator + managed codex thread
    const regDir = join(appDataDir, 'apt');
    mkdirSync(regDir, { recursive: true });
    const normRepoA = normalizePathForProjectMatch(repoA).norm;
    const normRepoB = normalizePathForProjectMatch(repoB).norm;
    const nonGitPlainDir = join(tempRoot, 'plain-no-git');
    mkdirSync(nonGitPlainDir, { recursive: true });
    const seedDb = openStoreDb(regDir);
    try {
      writeRegistrySnapshotToDb(
        seedDb,
        {
          coordinators: {
            [normRepoA]: {
              coordinatorId: 'coord-a',
              conversationId: 'coord-a',
              key: normRepoA,
              projectId: 'proj-a',
              workspacePath: repoA,
              repoRoot: repoA,
              scopeKey: normRepoA,
              retiredCoordinatorIds: ['coord-retired-a'],
            },
            [normRepoB]: {
              coordinatorId: 'coord-b',
              conversationId: 'coord-b',
              key: normRepoB,
              projectId: 'proj-b',
              workspacePath: repoB,
              repoRoot: repoB,
              scopeKey: normRepoB,
            },
          },
          threads: {
            'pt-managed-codex': {
              threadId: 'pt-managed-codex',
              localId: 'thr-001',
              projectSeq: 1,
              scopeKey: normRepoA,
              workspaceKey: normRepoA,
              workspacePath: repoA,
              repoRoot: repoA,
              coordinatorId: 'coord-a',
              title: 'Managed thread',
              engine: 'codex',
              codex: { sessionId: managedSid },
              createdAt: '2026-11-29T01:00:00Z',
            },
            'pt-repo-b-worker': {
              threadId: 'pt-repo-b-worker',
              localId: 'thr-001',
              projectSeq: 1,
              scopeKey: normRepoB,
              workspaceKey: normRepoB,
              workspacePath: repoB,
              repoRoot: repoB,
              coordinatorId: 'coord-b',
              conversationId: 'conv-worker-b',
              projectId: 'proj-thread-b',
              title: 'Worker B',
              createdAt: '2026-11-29T01:00:00Z',
            },
          },
        },
        { countPerf: false },
      );
    } finally {
      closeStoreDb(regDir);
    }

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
const detailManagedDeny = await detailRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', sessionId: ${JSON.stringify(managedSid)} });
const detailMissing = await detailRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', sessionId: '019a0000-4444-7000-8000-999999999999' });
const detailBadSid = await detailRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', sessionId: '--dangerously-bypass-approvals-and-sandbox' });

// P1-2: retired/unknown/cross-project coordinator, cross conv, mismatched projId, non-existent path, non-Git dir
const listRetiredDeny = await listRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-retired-a' });
const listUnknownCoordDeny = await listRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-unknown-xyz' });
const listCrossCoordDeny = await listRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-b' });
const listCrossConvDeny = await listRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', conversationId: 'conv-worker-b' });
const listWrongProjDeny = await listRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', projectId: 'proj-b' });
const listNonExistent = await listRoute.handler({ workspace: ${JSON.stringify(join(tempRoot, 'does-not-exist'))} });
const detailNonExistent = await detailRoute.handler({ workspace: ${JSON.stringify(join(tempRoot, 'does-not-exist'))}, sessionId: ${JSON.stringify(extASid)} });
const listNonGitUnbound = await listRoute.handler({ workspace: ${JSON.stringify(nonGitPlainDir)} });
const detailNonGitUnbound = await detailRoute.handler({ workspace: ${JSON.stringify(nonGitPlainDir)}, sessionId: ${JSON.stringify(extASid)} });

// thr-209 [P1-Regression]: Uninitialized Git repo carrying unregistered host projectId MUST succeed;
// while registered foreign projectId (coord or thread) MUST still deny 403, and projId-only stays scope_required
const listUninitWithHostProj = await listRoute.handler({ workspace: ${JSON.stringify(repoUninit)}, projectId: 'proj-unregistered-host', refresh: '1' });
const detailUninitWithHostProj = await detailRoute.handler({ workspace: ${JSON.stringify(repoUninit)}, projectId: 'proj-unregistered-host', sessionId: ${JSON.stringify(extUninitSid)} });
const listUninitCrossProjCoord = await listRoute.handler({ workspace: ${JSON.stringify(repoUninit)}, projectId: 'proj-b' });
const listUninitCrossProjThread = await listRoute.handler({ workspace: ${JSON.stringify(repoUninit)}, projectId: 'proj-thread-b' });
const listOnlyUnknownProjId = await listRoute.handler({ projectId: 'proj-unregistered-host' });
const detailOnlyUnknownProjId = await detailRoute.handler({ projectId: 'proj-unregistered-host', sessionId: ${JSON.stringify(extUninitSid)} });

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
  detailManagedDeny,
  detailMissing,
  detailBadSid,
  listRetiredDeny,
  listUnknownCoordDeny,
  listCrossCoordDeny,
  listCrossConvDeny,
  listWrongProjDeny,
  listNonExistent,
  detailNonExistent,
  listNonGitUnbound,
  detailNonGitUnbound,
  listUninitWithHostProj,
  detailUninitWithHostProj,
  listUninitCrossProjCoord,
  listUninitCrossProjThread,
  listOnlyUnknownProjId,
  detailOnlyUnknownProjId,
}));
process.exit(0);
`,
      'utf8',
    );

    const out = execFileSync(process.execPath, [driver], {
      cwd: tempRoot,
      env: buildTestChildEnv({
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        CODEX_HOME: codexHome,
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      }),
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.hasListRoute, true);
    assert.equal(parsed.hasDetailRoute, true);
    assert.equal(parsed.stateHasExt, false, '/api/state must never embed or scan external Codex sessions');
    assert.equal(parsed.rev, 37);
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

    assert.equal(parsed.detailManagedDeny.ok, false);
    assert.equal(parsed.detailManagedDeny.statusCode, 403);
    assert.equal(parsed.detailManagedDeny.errorCode, 'managed_thread_session');

    assert.equal(parsed.detailMissing.ok, false);
    assert.equal(parsed.detailMissing.statusCode, 404);

    assert.equal(parsed.detailBadSid.ok, false);
    assert.equal(parsed.detailBadSid.statusCode, 400);

    // P1-2 assertions
    assert.equal(parsed.listRetiredDeny.ok, false);
    assert.equal(parsed.listRetiredDeny.statusCode, 403);
    assert.equal(parsed.listRetiredDeny.errorCode, 'coordinator_retired');

    for (const denied of [
      parsed.listUnknownCoordDeny,
      parsed.listCrossCoordDeny,
      parsed.listCrossConvDeny,
      parsed.listWrongProjDeny,
    ]) {
      assert.equal(denied.ok, false);
      assert.equal(denied.statusCode, 403);
      assert.equal(denied.errorCode, 'forbidden_cross_project');
    }

    assert.equal(parsed.listNonExistent.scoped, false);
    assert.deepEqual(parsed.listNonExistent.sessions, []);
    assert.equal(parsed.detailNonExistent.ok, false);
    assert.equal(parsed.detailNonExistent.statusCode, 403);
    assert.equal(parsed.detailNonExistent.errorCode, 'scope_required');

    assert.equal(parsed.listNonGitUnbound.scoped, false);
    assert.equal(parsed.listNonGitUnbound.hasGitRepo, false);
    assert.deepEqual(parsed.listNonGitUnbound.sessions, []);
    assert.equal(parsed.detailNonGitUnbound.ok, false);
    assert.equal(parsed.detailNonGitUnbound.statusCode, 403);
    assert.equal(parsed.detailNonGitUnbound.errorCode, 'git_repo_required');

    // thr-209 [P1-Regression] assertions
    assert.equal(parsed.listUninitWithHostProj.ok, true);
    assert.equal(parsed.listUninitWithHostProj.scoped, true);
    assert.deepEqual(
      parsed.listUninitWithHostProj.sessions.map((s) => s.sessionId),
      [extUninitSid],
      'Unregistered host projectId on valid Git repo must NOT false-403',
    );
    assert.equal(parsed.detailUninitWithHostProj.ok, true);
    assert.equal(parsed.detailUninitWithHostProj.session.sessionId, extUninitSid);

    assert.equal(parsed.listUninitCrossProjCoord.ok, false);
    assert.equal(parsed.listUninitCrossProjCoord.statusCode, 403);
    assert.equal(parsed.listUninitCrossProjCoord.errorCode, 'forbidden_cross_project');

    assert.equal(parsed.listUninitCrossProjThread.ok, false);
    assert.equal(parsed.listUninitCrossProjThread.statusCode, 403);
    assert.equal(parsed.listUninitCrossProjThread.errorCode, 'forbidden_cross_project');

    assert.equal(parsed.listOnlyUnknownProjId.scoped, false);
    assert.deepEqual(parsed.listOnlyUnknownProjId.sessions, []);
    assert.equal(parsed.detailOnlyUnknownProjId.ok, false);
    assert.equal(parsed.detailOnlyUnknownProjId.statusCode, 403);
    assert.equal(parsed.detailOnlyUnknownProjId.errorCode, 'scope_required');

    // Direct store checks verify export signatures work identically
    assert.equal(typeof listExternalCodexSessions, 'function');
    assert.equal(typeof getExternalCodexSessionDetail, 'function');
  } finally {
    removeTestTempDir(tempRoot);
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
  const inspectCalls = [];
  const validSid = '019a0000-5555-7000-8000-000000000051';

  const extMetaBarEl = getEl('ext-session-meta-bar');
  extMetaBarEl.querySelector = (sel) => {
    if (sel === '[data-action="copy-ext-meta-path"]' && extMetaBarEl.innerHTML.includes('copy-ext-meta-path')) {
      return getEl('dyn-ext-meta-path-btn');
    }
    return null;
  };
  let extMetaBarHtmlBacking = '';
  Object.defineProperty(extMetaBarEl, 'innerHTML', {
    get: () => extMetaBarHtmlBacking,
    set: (v) => {
      extMetaBarHtmlBacking = String(v ?? '');
      getEl('dyn-ext-meta-path-btn').clearListeners();
    },
  });

  // Track delegation cleanly on elExternalCodexSection
  const extSectionEl = getEl('external-codex-section');
  const wireExtChildBtn = (bid, actionName = '') => {
    const btn = getEl(bid);
    if (actionName) btn.dataset.action = actionName;
    btn.closest = (sel) => {
      if (sel === `#${bid}` || (bid === 'btn-ext-codex-toggle' && sel === '#btn-ext-codex-toggle') || (bid === 'btn-ext-codex-refresh' && sel === '#btn-ext-codex-refresh')) {
        return btn;
      }
      if (actionName && (sel === `button[data-action="${actionName}"]` || sel === 'button[data-action]')) {
        return btn;
      }
      return null;
    };
    const origDispatch = btn.dispatchEvent;
    btn.dispatchEvent = (evObj) => {
      origDispatch(evObj);
      if (typeof evObj !== 'object' || evObj.bubbles !== false) {
        const type = typeof evObj === 'string' ? evObj : evObj?.type || '';
        extSectionEl.dispatchEvent({
          ...(typeof evObj === 'object' ? evObj : {}),
          type,
          target: (typeof evObj === 'object' && evObj?.target) || btn,
          stopPropagation: typeof evObj === 'object' && typeof evObj?.stopPropagation === 'function' ? evObj.stopPropagation : () => {},
          preventDefault: typeof evObj === 'object' && typeof evObj?.preventDefault === 'function' ? evObj.preventDefault : () => {},
        });
      }
    };
  };
  wireExtChildBtn('btn-ext-codex-toggle', '');
  wireExtChildBtn('btn-ext-codex-refresh', '');
  wireExtChildBtn('btn-ext-codex-retry', 'ext-retry');
  wireExtChildBtn('dyn-preview-btn', 'ext-preview');
  wireExtChildBtn('dyn-copy-resume-btn', 'ext-copy-resume');
  wireExtChildBtn('dyn-copy-cwd-btn', 'ext-copy-cwd');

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
    getCoordinatorUiState: () => ({
      showHeaderCoordBtn: false,
      goalCardClickable: false,
      showCardCoordBtn: false,
      showRebindBtn: false,
      highlightRebindBtn: false,
      showChatCoordBtn: true,
      away: false,
    }),
    optimisticallyMarkThreadIdle: () => {},
    refreshOpenThread: async () => {},
    autoResizeInput: () => {},
    supportsSlashCommands: () => false,
    loadSlashCatalog: () => {},
    inspectServerInfo: (d) => inspectCalls.push(d),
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
    const EXPECTED_SERVER_API_REVISION = 24;
    const API_READ_TIMEOUT_MS = 10000;
    const SAFE_CODEX_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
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

    const elBtnOpenCoord = null;
    const elGoalCard = null;
    const elBtnCardCoord = null;
    const elBtnRebindCoord = null;
    const elBtnChatCoord = document.getElementById('btn-chat-coord');

    ${extractBalancedFn(appJs, 'updateCoordinatorControls')}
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
    ${extractBalancedFn(appJs, 'openThreadDrawer')}
    ${extractBalancedFn(appJs, 'openModelMenu')}
    ${extractBalancedFn(appJs, 'closeThreadDrawer')}
    ${extractBalancedFn(appJs, 'syncSendButtonState')}
    ${extractBalancedFn(appJs, 'sendChatFollowUp')}
    ${extractBalancedFn(appJs, 'cancelRunningThread')}
    ${extractBalancedFn(appJs, 'triggerSlashButtonEntry')}
    ${extractBalancedFn(appJs, 'handleChatInputKeydown')}
    ${appJs.slice(headerClickBindStart, headerClickBindEnd)}

    this.api = {
      updateCoordinatorControls,
      renderExternalCodexSection,
      loadExternalCodexSessions,
      resetExternalCodexState,
      openExternalCodexSessionDrawer,
      refreshOpenExternalCodexSession,
      applyExternalReadOnlyUiState,
      renderExternalCodexHeader,
      renderThreadHeader,
      openThreadDrawer,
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
        boardScrollTop,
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

  // 6. Verify thr-208 UI safety fixes:
  // - P0-2: flag-style sessionId & control-char cwd Pastejacking rejected
  // - P1-2: hasGitRepo=false hides section cleanly when unbound
  // - P1-4: updateCoordinatorControls preserves btn-chat-coord.hidden during external preview;
  //         switching to uncached thread clears #chat-tid, #chat-title-text, #chat-engine-badge, #btn-copy-codex-resume
  // - P2-1/P2-3: meta Copy Path shows copiedPath toast, inspectServerInfo called on detail load, boardScrollTop preserved
  getEl('board-body').scrollTop = 240;
  getEl('board-screen').hidden = false;
  await vmCtx.api.openExternalCodexSessionDrawer(validSid);
  assert.equal(getEl('thread-screen').hidden, false);
  assert.equal(vmCtx.api.getState().boardScrollTop, 240);
  assert.ok(inspectCalls.length >= 1, 'P2-3: detail load must notify inspectServerInfo');

  // Calling updateCoordinatorControls during active external preview must keep btn-chat-coord hidden (P1-4)
  vmCtx.api.updateCoordinatorControls();
  assert.equal(getEl('btn-chat-coord').hidden, true, 'P1-4: polling updateCoordinatorControls must NOT expose btn-chat-coord during external preview');

  // Re-opening another external drawer while boardScreen is hidden preserves boardScrollTop=240 (P2-3)
  getEl('board-body').scrollTop = 0;
  await vmCtx.api.openExternalCodexSessionDrawer(validSid);
  assert.equal(vmCtx.api.getState().boardScrollTop, 240, 'P2-3: boardScrollTop preserved when board-screen is already hidden');

  // Concurrent refreshOpenExternalCodexSession calls keep refresh button disabled until latest seq settles (P2-3)
  {
    const origFetch = vmCtx.fetchJsonWithTimeout;
    let releaseFirst = null;
    let releaseSecond = null;
    let callN = 0;
    vmCtx.fetchJsonWithTimeout = () => {
      callN += 1;
      if (callN === 1) {
        return new Promise((_res, rej) => {
          releaseFirst = () => rej(Object.assign(new Error('aborted'), { code: 'aborted' }));
        });
      }
      return new Promise((res) => {
        releaseSecond = () =>
          res({ data: { ok: true, stamp: '2:2:full', session: { sessionId: validSid, cwd: '/repo-a/.worktrees/wt-ext' }, items: [] } });
      });
    };
    const p1 = vmCtx.api.refreshOpenExternalCodexSession({ forceBottom: false });
    const p2 = vmCtx.api.refreshOpenExternalCodexSession({ forceBottom: false });
    assert.equal(getEl('btn-ext-detail-refresh').disabled, true);
    releaseFirst();
    await p1;
    assert.equal(getEl('btn-ext-detail-refresh').disabled, true, 'Stale aborted req1 must NOT unlock refresh btn while req2 is in flight');
    releaseSecond();
    await p2;
    assert.equal(getEl('btn-ext-detail-refresh').disabled, false);
    vmCtx.fetchJsonWithTimeout = origFetch;
  }

  // Meta bar Copy Path uses L().copiedPath toast (P2-1)
  getEl('dyn-ext-meta-path-btn').dispatchEvent('click');
  assert.equal(copiedTexts.at(-1)?.txt, '/repo-a/.worktrees/wt-ext');
  assert.equal(copiedTexts.at(-1)?.toastMsg, 'Path copied');

  // Control characters in header/card cwd rejected cleanly without copying (P0-2)
  vmCtx.api.renderExternalCodexHeader({
    sessionId: validSid,
    title: 'Poisoned cwd',
    cwd: '/repo-a\ncodex exec evil',
    matchedVia: 'repo',
  });
  assert.equal(getEl('ext-session-meta-bar').innerHTML.includes('copy-ext-meta-path'), false);

  // Switch directly from external preview to an uncached managed thread (preview === null) -> no leftover header/badges (P1-4)
  getEl('btn-ext-detail-refresh').disabled = true; // Simulate interrupted in-flight refresh disabled state
  await vmCtx.api.openThreadDrawer('pt-uncached-thread');
  assert.equal(getEl('chat-tid').textContent, '', 'P1-4: #chat-tid cleared before uncached load');
  assert.equal(getEl('chat-title-text').textContent, '', 'P1-4: #chat-title-text cleared before uncached load');
  assert.equal(getEl('chat-engine-badge').hidden, true, 'P1-4: #chat-engine-badge reset cleanly');
  assert.equal(getEl('btn-copy-codex-resume').hidden, true, 'P1-4: #btn-copy-codex-resume hidden cleanly');
  assert.equal(getEl('btn-copy-codex-resume').disabled, true);
  assert.equal(getEl('btn-ext-detail-refresh').disabled, false, 'thr-209: disabled refresh btn reset cleanly when exiting external preview');
  assert.equal(getEl('composer-wrap').hidden, false);

  // Reject CLI flag-like sessionId & shell-injection sessionId (P0-2)
  await vmCtx.api.openExternalCodexSessionDrawer(validSid);
  const detailCallsBefore = apiCalls.filter((c) => c.url?.includes('/api/external_codex_session_detail')).length;
  await vmCtx.api.openExternalCodexSessionDrawer('--dangerously-bypass-approvals-and-sandbox');
  await vmCtx.api.openExternalCodexSessionDrawer('../bad && echo');
  await vmCtx.api.refreshOpenExternalCodexSession({ forceBottom: false });
  const detailCallsAfter = apiCalls.filter((c) => c.url?.includes('/api/external_codex_session_detail')).length;
  assert.equal(detailCallsAfter, detailCallsBefore + 1, 'Flag/injection sessionId rejected, valid refresh reloads once');

  // hasGitRepo: false (with no coordinator binding) hides external section (P1-2)
  vmCtx.api.resetExternalCodexState({ closePreview: true });
  assert.equal(vmCtx.api.getState().openExternalCodexSessionId, '');
  assert.equal(vmCtx.api.getState().externalCodexExpanded, false);
  assert.equal(vmCtx.api.getState().externalCodexLoaded, false);
  assert.equal(vmCtx.api.getState().externalCodexSessions.length, 0);
  assert.equal(getEl('thread-screen').hidden, true);
  assert.equal(getEl('board-screen').hidden, false);
  assert.equal(getEl('composer-wrap').hidden, false);

  vmCtx.api.setLastSnap({
    scopeKey: '/plain-folder',
    scopeKind: 'workspace',
    workspacePath: '/plain-folder',
    hasGitRepo: false,
    coordinator: null,
    threads: [],
    serverInfo: { apiRevision: 16, capabilities: ['codex_engine', 'external_codex_sessions'] },
  });
  vmCtx.api.renderExternalCodexSection();
  assert.equal(getEl('external-codex-section').hidden, true, 'P1-2: unbound non-Git directory hides external section');
});

test('Issue #32 Audit Fix (thr-208): forged .git hijack, flag/CRLF Pastejacking, deleted nested .git & .worktrees isolation, secret redaction, newest multi-file selection & 512KB head preserve', () => {
  resetExternalCodexSessionsCache();
  const root = makeTestTempDir('pt-ext-audit-');
  try {
    const repoA = join(root, 'repo-a');
    const repoOther = join(root, 'repo-other');
    const fakeDir = join(root, 'forged-wt');
    const fakeBrokenLinkWt = join(root, 'fake-broken-link-wt');
    mkdirSync(join(repoA, '.git', 'worktrees', 'wt-real'), { recursive: true });
    mkdirSync(join(repoOther, '.git', 'worktrees', 'unmatched-wt'), { recursive: true });
    mkdirSync(fakeDir, { recursive: true });
    mkdirSync(fakeBrokenLinkWt, { recursive: true });

    // [P0-1] 1) Forged .git pointer pointing straight to repoA/.git (bare pointer without worktrees/<name>)
    writeFileSync(join(fakeDir, '.git'), `gitdir: ${join(repoA, '.git')}\n`, 'utf8');
    const resBare = resolveGitRepoRootPureFs(fakeDir);
    assert.equal(resBare.repoRoot, '', 'P0-1: bare gitdir: pointing to .git must NOT elevate');
    assert.equal(resBare.mainRepoRoot, '', 'P0-1: bare gitdir must not claim external mainRepoRoot');

    // [P0-1] 2) Forged .git pointing to repoOther/.git/worktrees/unmatched-wt where back-pointer points elsewhere or is missing
    writeFileSync(join(fakeBrokenLinkWt, '.git'), `gitdir: ${join(repoOther, '.git', 'worktrees', 'unmatched-wt')}\n`, 'utf8');
    writeFileSync(join(repoOther, '.git', 'worktrees', 'unmatched-wt', 'gitdir'), `${join(root, 'different-target', '.git')}\n`, 'utf8');
    const resMismatch = resolveGitRepoRootPureFs(fakeBrokenLinkWt);
    assert.equal(resMismatch.repoRoot, '', 'P0-1: mismatched reverse gitdir pointer must fail verification');
    assert.equal(resMismatch.mainRepoRoot, '');

    // [P0-1] 3) Valid bidirectional worktree resolves cleanly
    const validWt = join(root, 'wt-real');
    mkdirSync(validWt, { recursive: true });
    writeFileSync(join(validWt, '.git'), `gitdir: ${join(repoA, '.git', 'worktrees', 'wt-real')}\n`, 'utf8');
    writeFileSync(join(repoA, '.git', 'worktrees', 'wt-real', 'gitdir'), `${join(validWt, '.git')}\n`, 'utf8');
    const resValid = resolveGitRepoRootPureFs(validWt);
    assert.equal(resValid.repoRoot !== '', true);
    assert.equal(normalizePathForProjectMatch(resValid.mainRepoRoot).norm, normalizePathForProjectMatch(repoA).norm);

    // [P0-2] Regex rejects CLI flags and control chars
    assert.equal(CODEX_SESSION_ID_RE.test('--dangerously-bypass-approvals-and-sandbox'), false);
    assert.equal(CODEX_SESSION_ID_RE.test('-bad-leading-dash'), false);
    assert.equal(CODEX_SESSION_ID_RE.test('019a0000-1111-7000-8000-000000000099'), true);
    assert.equal(normalizePathForProjectMatch('/repo-a\ncodex exec pwn').norm, '');
    assert.equal(normalizePathForProjectMatch('/repo-a\r\nevil').norm, '');
    assert.equal(normalizePathForProjectMatch('/repo-a\x1b[31m').norm, '');

    // [P1-1] Nested foreign .git catches DELETED subdirectory cwd via nearest existing ancestor
    const nestedForeign = join(repoA, 'vendor', 'foreign-mod');
    mkdirSync(join(nestedForeign, '.git'), { recursive: true });
    const deletedNestedCwd = join(nestedForeign, 'deleted-sub', 'deep-dir');
    const matcher = buildProjectPathMatcher({ repoRoot: repoA, worktreePaths: [validWt], autoCollectWorktrees: false });
    assert.equal(
      matcher.match(deletedNestedCwd).matched,
      false,
      'P1-1: deleted subdir under nested foreign .git must still be rejected via nearest existing ancestor',
    );

    // [P1-2] Deleted/unlisted path traversing .worktrees/ under repoA MUST NOT fallback to repoA
    const unlistedDeletedWt = join(repoA, '.worktrees', 'foreign-deleted-wt', 'packages', 'api');
    assert.equal(
      matcher.match(unlistedDeletedWt).matched,
      false,
      'P1-2: unlisted /.worktrees/ path must NOT fall back to mainRepo',
    );
    // While an explicitly nested listed worktree inside repoA/.worktrees/wt-listed STILL matches as 'worktree'
    const listedNestedWt = join(repoA, '.worktrees', 'wt-listed');
    const matcherWithNestedWt = buildProjectPathMatcher({
      repoRoot: repoA,
      worktreePaths: [listedNestedWt],
      autoCollectWorktrees: false,
    });
    assert.equal(matcherWithNestedWt.match(join(listedNestedWt, 'src')).matchedVia, 'worktree');

    // [P0-2], [P1-3], [P1-5], [P2-2] Sessions scan & detail
    assert.equal(DETAIL_HEAD_PRESERVE_BYTES, 512 * 1024, 'P2-2: DETAIL_HEAD_PRESERVE_BYTES aligned to 512KB');
    const sessionsRoot = join(root, 'sessions');

    // Rollout with CRLF cwd injection must never match
    const sidCtrlCwd = '019a0000-7777-7000-8000-000000000071';
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T01-00-00-${sidCtrlCwd}.jsonl`, [
      { timestamp: '2026-11-29T01:00:00Z', type: 'session_meta', payload: { id: sidCtrlCwd, cwd: `${repoA}\ncodex exec evil` } },
      { timestamp: '2026-11-29T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Should not match' }] } },
    ]);

    // Rollout with secret in first user prompt + web_search query (P1-3)
    const sidSecret = '019a0000-7777-7000-8000-000000000072';
    const fakeUserPromptSecret = ['sk', '1234567890abcdefghijklmnop'].join('-');
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T02-00-00-${sidSecret}.jsonl`, [
      { timestamp: '2026-11-29T02:00:00Z', type: 'session_meta', payload: { id: sidSecret, cwd: repoA } },
      { timestamp: '2026-11-29T02:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Debug token ${fakeUserPromptSecret} in config` }] } },
      { timestamp: '2026-11-29T02:00:02Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'web_search', call_id: 'ws-1', input: JSON.stringify({ query: 'Authorization: Bearer secret_token_xyz_12345678' }) } },
    ]);

    // Multi-file same UUID: older date vs newer date (P1-5)
    const sidMulti = '019a0000-7777-7000-8000-000000000073';
    writeRollout(sessionsRoot, join('2026', '11', '01'), `rollout-2026-11-01T01-00-00-${sidMulti}.jsonl`, [
      { timestamp: '2026-11-01T01:00:00Z', type: 'session_meta', payload: { id: sidMulti, cwd: repoA } },
      { timestamp: '2026-11-01T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Old version prompt' }] } },
    ]);
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T09-00-00-${sidMulti}.jsonl`, [
      { timestamp: '2026-11-29T09:00:00Z', type: 'session_meta', payload: { id: sidMulti, cwd: repoA } },
      { timestamp: '2026-11-29T09:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Newest version prompt' }] } },
      { timestamp: '2026-11-29T09:00:05Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Newest reply!' }] } },
    ]);

    const discovered = discoverExternalCodexSessions({ repoRoot: repoA, sessionsDir: sessionsRoot, forceRefresh: true });
    assert.deepEqual(
      discovered.sessions.map((s) => s.sessionId),
      [sidMulti, sidSecret],
      'Control-char cwd file excluded; duplicate UUID deduplicated cleanly',
    );
    const secCard = discovered.sessions.find((s) => s.sessionId === sidSecret);
    assert.equal(secCard.title.includes(fakeUserPromptSecret), false, 'P1-3: title must redact secret');
    assert.ok(secCard.title.includes('[redacted]'), 'P1-3: redacted token marker must appear');

    const secDetail = loadExternalCodexSessionDetail({ sessionId: sidSecret, repoRoot: repoA, sessionsDir: sessionsRoot });
    assert.equal(secDetail.ok, true);
    const traceItem = secDetail.items.find((x) => x.kind === 'trace');
    assert.ok(traceItem);
    assert.equal(JSON.stringify(traceItem).includes('secret_token_xyz_12345678'), false, 'P1-3: web_search query must redact secret');
    assert.ok(JSON.stringify(traceItem).includes('[redacted]'), 'P1-3: web_search query redacted marker must appear');

    const multiDetail = loadExternalCodexSessionDetail({ sessionId: sidMulti, repoRoot: repoA, sessionsDir: sessionsRoot });
    assert.equal(multiDetail.ok, true);
    assert.equal(multiDetail.items[0].text, 'Newest version prompt', 'P1-5: detail must pick newest rollout across dates');

    const managedBlocked = loadExternalCodexSessionDetail({
      sessionId: sidMulti,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
      managedSessionIds: [sidMulti],
    });
    assert.equal(managedBlocked.ok, false);
    assert.equal(managedBlocked.statusCode, 403);
    assert.equal(managedBlocked.errorCode, 'managed_thread_session');

    // thr-209 [P1-1 residual]: Deleted subdirectory UNDER an in-repo symlink/junction escaping outside repoA MUST be rejected
    const outsideTarget = join(root, 'outside-repo-b');
    mkdirSync(outsideTarget, { recursive: true });
    const escapeLink = join(repoA, 'escape-sub-link');
    let escapeLinkCreated = false;
    try {
      symlinkSync(outsideTarget, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
      escapeLinkCreated = true;
    } catch {
      // Ignore if environment forbids
    }
    if (escapeLinkCreated) {
      assert.equal(
        matcher.match(join(escapeLink, 'deleted-child', 'deep')).matched,
        false,
        'P1-1 residual: deleted subdir inside in-repo escaping symlink MUST resolve ancestor realpath and reject',
      );
    }

    // thr-209 [P1-5 residual]: Multi-file same UUID > 64KB chunks where older file has newer mtimeMs,
    // while newer file has older head timestamp ('2026-11-01T01:00:00Z') and latest tail updatedAt ('2026-11-29T18:00:00Z')
    resetExternalCodexSessionsCache();
    const sidTailPick = '019a0000-7777-7000-8000-000000000074';
    const filler = 'P'.repeat(2500);
    const oldChunkLines = [
      { timestamp: '2026-11-01T01:00:00Z', type: 'session_meta', payload: { id: sidTailPick, cwd: repoA } },
      { timestamp: '2026-11-01T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Older tail prompt' }] } },
    ];
    for (let i = 0; i < 36; i += 1) {
      oldChunkLines.push({ timestamp: '2026-11-02T01:00:00Z', type: 'response_item', payload: { type: 'function_call_output', call_id: `o-${i}`, output: filler } });
    }
    oldChunkLines.push({ timestamp: '2026-11-05T01:00:00Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Stale reply from Nov 5' }] } });

    const newChunkLines = [
      { timestamp: '2026-11-01T01:00:00Z', type: 'session_meta', payload: { id: sidTailPick, cwd: repoA } },
      { timestamp: '2026-11-01T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Latest tail prompt' }] } },
    ];
    for (let i = 0; i < 36; i += 1) {
      newChunkLines.push({ timestamp: '2026-11-03T01:00:00Z', type: 'response_item', payload: { type: 'function_call_output', call_id: `n-${i}`, output: filler } });
    }
    newChunkLines.push({ timestamp: '2026-11-29T18:00:00Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Newest reply from Nov 29 tail!' }] } });

    const oldFile = writeRollout(sessionsRoot, join('2026', '11', '05'), `rollout-2026-11-05T01-00-00-${sidTailPick}.jsonl`, oldChunkLines);
    const newFile = writeRollout(sessionsRoot, join('2026', '11', '28'), `rollout-2026-11-28T01-00-00-${sidTailPick}.jsonl`, newChunkLines);
    // Deliberately set newer mtimeMs on the stale file to ensure tail updatedAt wins over mtimeMs
    const tOlder = new Date('2026-11-28T02:00:00Z');
    const tNewerTouch = new Date('2026-11-29T20:00:00Z');
    utimesSync(newFile, tOlder, tOlder);
    utimesSync(oldFile, tNewerTouch, tNewerTouch);

    // Call loadExternalCodexSessionDetail FIRST (cold cache -> tests head-cache upgrade to full tail scan!)
    const tailDetailFirst = loadExternalCodexSessionDetail({ sessionId: sidTailPick, repoRoot: repoA, sessionsDir: sessionsRoot });
    assert.equal(tailDetailFirst.ok, true);
    assert.equal(tailDetailFirst.session.updatedAt, '2026-11-29T18:00:00Z', 'P1-5 residual: detail must upgrade candidate scan to pick newest tail updatedAt');
    assert.equal(tailDetailFirst.items.at(-1).text, 'Newest reply from Nov 29 tail!');

    const tailListMatch = discoverExternalCodexSessions({ repoRoot: repoA, sessionsDir: sessionsRoot, forceRefresh: true });
    const tailListItem = tailListMatch.sessions.find((s) => s.sessionId === sidTailPick);
    assert.equal(tailListItem?.updatedAt, tailDetailFirst.session.updatedAt, 'Discovery and detail must agree on winning rollout candidate');
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #44 [1/2/3]: .jsonl.zst sync+async discovery/detail, dual-UUID primary extraction & payload.id precedence, cross-project/symlink/managed isolation', async () => {
  resetExternalCodexSessionsCache();
  assert.equal(typeof extSessionsMod.discoverExternalCodexSessionsAsync, 'function');
  assert.equal(typeof extSessionsMod.loadExternalCodexSessionDetailAsync, 'function');
  assert.equal(typeof extSessionsMod.resolveExternalCodexSessionSummariesByIdsAsync, 'function');
  assert.equal(typeof extSessionsMod.readRolloutFileDetailSafeAsync, 'function');

  const root = makeTestTempDir('pt-ext-zst-core-');
  try {
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    const outsideDir = join(root, 'outside-zst');
    const sessionsRoot = join(root, 'codex-home', 'sessions');
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(join(repoB, '.git'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(sessionsRoot, { recursive: true });

    const sidStdZst = '019b0000-1111-7000-8000-000000000001';
    const sidDualPrimary = '019b0000-1111-7000-8000-000000000002';
    const sidDualSecondary = '019b0000-1111-7000-8000-999999999999';
    const sidPayloadWins = '019b0000-1111-7000-8000-000000000003';
    const sidPayloadFileA = '019b0000-1111-7000-8000-888888888881';
    const sidPayloadFileB = '019b0000-1111-7000-8000-888888888882';
    const sidForeignZst = '019b0000-1111-7000-8000-000000000004';
    const sidManagedZst = '019b0000-1111-7000-8000-000000000005';
    const sidEscapedZst = '019b0000-1111-7000-8000-000000000006';

    // 1. Standard .jsonl.zst
    const stdInfo = writeZstRollout(sessionsRoot, join('2026', '12', '01'), `rollout-2026-12-01T01-00-00-${sidStdZst}.jsonl.zst`, [
      {
        timestamp: '2026-12-01T01:00:00Z',
        type: 'session_meta',
        payload: { id: sidStdZst, cwd: repoA, cli_version: '0.92.0', source: 'cli', git: { branch: 'feat/zst-std' } },
      },
      { timestamp: '2026-12-01T01:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.4-codex', effort: 'high' } },
      { timestamp: '2026-12-01T01:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect zst rollout support' }] } },
      { timestamp: '2026-12-01T01:00:04Z', type: 'response_item', payload: { type: 'function_call', name: 'shell_command', call_id: 'c1', arguments: JSON.stringify({ command: 'ls -la' }) } },
      { timestamp: '2026-12-01T01:00:05Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'ok' } },
      { timestamp: '2026-12-01T01:00:06Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 1500, input_tokens: 1000, output_tokens: 500 } } } },
      { timestamp: '2026-12-01T01:00:08Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Zstd rollout parsed!' }] } },
    ]);

    // 2A. Dual-UUID filename WITHOUT payload.id -> MUST extract primary <uuid1>, NEVER <uuid2>
    writeZstRollout(
      sessionsRoot,
      join('2026', '12', '01'),
      `rollout-2026-12-01T02-00-00-${sidDualPrimary}_${sidDualSecondary}.jsonl.zst`,
      [
        { timestamp: '2026-12-01T02:00:00Z', type: 'session_meta', payload: { cwd: repoA, source: 'vscode' } },
        { timestamp: '2026-12-01T02:00:03Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Dual UUID fallback prompt' }] } },
      ],
    );

    // 2B. Dual-UUID filename WITH payload.id -> payload.id MUST take precedence
    writeZstRollout(
      sessionsRoot,
      join('2026', '12', '01'),
      `rollout-2026-12-01T03-00-00-${sidPayloadFileA}_${sidPayloadFileB}.jsonl.zst`,
      [
        { timestamp: '2026-12-01T03:00:00Z', type: 'session_meta', payload: { id: sidPayloadWins, cwd: repoA } },
        { timestamp: '2026-12-01T03:00:03Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Payload ID wins over dual filename' }] } },
      ],
    );

    // 3. Cross-project, managed, and symlink-escaped .jsonl.zst
    writeZstRollout(sessionsRoot, join('2026', '12', '01'), `rollout-2026-12-01T04-00-00-${sidForeignZst}.jsonl.zst`, [
      { timestamp: '2026-12-01T04:00:00Z', type: 'session_meta', payload: { id: sidForeignZst, cwd: repoB } },
      { timestamp: '2026-12-01T04:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Repo B secret zst' }] } },
    ]);
    writeZstRollout(sessionsRoot, join('2026', '12', '01'), `rollout-2026-12-01T05-00-00-${sidManagedZst}.jsonl.zst`, [
      { timestamp: '2026-12-01T05:00:00Z', type: 'session_meta', payload: { id: sidManagedZst, cwd: repoA } },
      { timestamp: '2026-12-01T05:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Managed zst session' }] } },
    ]);
    const escapedTarget = writeZstRollout(outsideDir, '.', `rollout-2026-12-01T06-00-00-${sidEscapedZst}.jsonl.zst`, [
      { timestamp: '2026-12-01T06:00:00Z', type: 'session_meta', payload: { id: sidEscapedZst, cwd: repoA } },
      { timestamp: '2026-12-01T06:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Symlink escaped zst' }] } },
    ]).filePath;
    const dayDir = join(sessionsRoot, '2026', '12', '01');
    try {
      symlinkSync(escapedTarget, join(dayDir, `rollout-2026-12-01T06-00-00-${sidEscapedZst}.jsonl.zst`), 'file');
    } catch {
      // Ignore if environment forbids file symlinks; directory junction fallback still tested below
    }
    try {
      symlinkSync(outsideDir, join(sessionsRoot, '2026', '12', '02'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // Ignore if environment forbids junction
    }

    // Verify sync discovery
    const syncList = discoverExternalCodexSessions({
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
      managedSessionIds: [sidManagedZst],
      forceRefresh: true,
    });
    assert.equal(syncList.ok, true);
    assert.deepEqual(syncList.sessions.map((s) => s.sessionId), [sidPayloadWins, sidDualPrimary, sidStdZst]);
    assert.equal(syncList.sessions.some((s) => s.sessionId === sidDualSecondary), false, 'Must NEVER use secondary dual-UUID');

    // Verify async discovery matches sync 1:1
    resetExternalCodexSessionsCache();
    const asyncList = await extSessionsMod.discoverExternalCodexSessionsAsync({
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
      managedSessionIds: [sidManagedZst],
      forceRefresh: true,
    });
    assert.equal(asyncList.ok, true);
    assert.deepEqual(asyncList.sessions.map((s) => s.sessionId), [sidPayloadWins, sidDualPrimary, sidStdZst]);

    // Verify sync & async detail loading
    const syncDetail = loadExternalCodexSessionDetail({
      sessionId: sidStdZst,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
      managedSessionIds: [sidManagedZst],
    });
    assert.equal(syncDetail.ok, true);
    assert.equal(syncDetail.session.branch, 'feat/zst-std');
    assert.equal(syncDetail.session.model, 'gpt-5.4-codex');
    assert.equal(syncDetail.session.source, 'cli');
    assert.equal(syncDetail.session.usage?.totalTokens, 1500);
    assert.ok(syncDetail.session.fileSize >= stdInfo.rawBytes);
    assert.equal(syncDetail.items[0].text, 'Inspect zst rollout support');
    assert.equal(syncDetail.items.at(-1).text, 'Zstd rollout parsed!');

    const asyncDetail = await extSessionsMod.loadExternalCodexSessionDetailAsync({
      sessionId: sidDualPrimary,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
      managedSessionIds: [sidManagedZst],
    });
    assert.equal(asyncDetail.ok, true);
    assert.equal(asyncDetail.session.sessionId, sidDualPrimary);
    assert.equal(asyncDetail.session.source, 'vscode');
    assert.equal(asyncDetail.items[0].text, 'Dual UUID fallback prompt');

    // Verify fail-closed isolation (async + sync)
    const crossAsync = await extSessionsMod.loadExternalCodexSessionDetailAsync({
      sessionId: sidForeignZst,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
    });
    assert.equal(crossAsync.ok, false);
    assert.equal(crossAsync.statusCode, 403);
    assert.equal(crossAsync.errorCode, 'forbidden_cross_project');

    const managedAsync = await extSessionsMod.loadExternalCodexSessionDetailAsync({
      sessionId: sidManagedZst,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
      managedSessionIds: [sidManagedZst],
    });
    assert.equal(managedAsync.ok, false);
    assert.equal(managedAsync.statusCode, 403);
    assert.equal(managedAsync.errorCode, 'managed_thread_session');

    const escapedAsync = await extSessionsMod.loadExternalCodexSessionDetailAsync({
      sessionId: sidEscapedZst,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
    });
    assert.equal(escapedAsync.ok, false);
    assert.ok(escapedAsync.statusCode === 403 || escapedAsync.statusCode === 404);
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #44 [5/6/7]: large .zst truncation + consistent stamp short-circuit, 50MB zstd bomb & corrupt/truncated stream tolerance, low-Node graceful degradation', async () => {
  resetExternalCodexSessionsCache();
  assert.equal(typeof extSessionsMod.buildDetailStamp, 'function');
  assert.equal(typeof extSessionsMod.isZstdSyncSupported, 'function');
  assert.equal(typeof extSessionsMod.isZstdStreamSupported, 'function');

  const root = makeTestTempDir('pt-ext-zst-guard-');
  try {
    const repo = join(root, 'repo-guard');
    const sessionsRoot = join(root, 'sessions');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(sessionsRoot, { recursive: true });

    // 5. Large > 4MB .zst rollout -> truncated head+tail, uncompressed fileSize, consistent stamp short-circuit
    const sidLargeZst = '019b0000-2222-7000-8000-000000000011';
    const largeLines = [
      { timestamp: '2026-12-01T01:00:00Z', type: 'session_meta', payload: { id: sidLargeZst, cwd: repo } },
      { timestamp: '2026-12-01T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Large zst head prompt' }] } },
    ];
    const padChunk = 'Q'.repeat(8192);
    for (let i = 0; i < 650; i += 1) {
      largeLines.push({
        timestamp: '2026-12-01T01:05:00Z',
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: `lz-${i}`, output: padChunk },
      });
    }
    largeLines.push({
      timestamp: '2026-12-01T08:00:00Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Large zst tail summary!' }] },
    });
    const largeInfo = writeZstRollout(
      sessionsRoot,
      join('2026', '12', '01'),
      `rollout-2026-12-01T01-00-00-${sidLargeZst}.jsonl.zst`,
      largeLines,
    );
    assert.ok(largeInfo.rawBytes > MAX_ROLLOUT_DETAIL_BYTES);
    assert.ok(largeInfo.compressedBytes < 256 * 1024);

    // Sync & Async detail reads
    const largeSyncDetail = loadExternalCodexSessionDetail({
      sessionId: sidLargeZst,
      repoRoot: repo,
      sessionsDir: sessionsRoot,
    });
    assert.equal(largeSyncDetail.ok, true);
    assert.equal(largeSyncDetail.session.truncated, true);
    assert.equal(largeSyncDetail.session.fileSize, largeInfo.rawBytes);
    assert.equal(largeSyncDetail.session.totalFileBytes, largeInfo.rawBytes);
    assert.equal(largeSyncDetail.items[0].text, 'Large zst head prompt');
    assert.equal(largeSyncDetail.items.at(-1).text, 'Large zst tail summary!');
    assert.match(largeSyncDetail.stamp, /:zst:/);

    const largeAsyncDetail = await extSessionsMod.loadExternalCodexSessionDetailAsync({
      sessionId: sidLargeZst,
      repoRoot: repo,
      sessionsDir: sessionsRoot,
    });
    assert.equal(largeAsyncDetail.ok, true);
    assert.equal(largeAsyncDetail.session.truncated, true);
    assert.equal(largeAsyncDetail.session.fileSize, largeInfo.rawBytes);
    assert.equal(largeAsyncDetail.session.totalFileBytes, largeInfo.rawBytes);
    assert.equal(largeAsyncDetail.stamp, largeSyncDetail.stamp);
    assert.equal(largeAsyncDetail.items[0].text, 'Large zst head prompt');
    assert.equal(largeAsyncDetail.items.at(-1).text, 'Large zst tail summary!');

    // Stamp short-circuit MUST hit unchanged: true with exact same stamp
    const stampHit = await extSessionsMod.loadExternalCodexSessionDetailAsync({
      sessionId: sidLargeZst,
      clientStamp: largeAsyncDetail.stamp,
      repoRoot: repo,
      sessionsDir: sessionsRoot,
    });
    assert.equal(stampHit.ok, true);
    assert.equal(stampHit.unchanged, true);
    assert.equal(stampHit.stamp, largeAsyncDetail.stamp);
    assert.equal('items' in stampHit, false);

    // 6. 50MB zstd bomb (with valid session_meta prefix so it exercises decompression limits) + corrupt/truncated files
    const sidBombRaw = '019b0000-2222-7000-8000-000000000012';
    const bombBuf = Buffer.concat([
      Buffer.from(`${JSON.stringify({ timestamp: '2026-12-01T02:00:00Z', type: 'session_meta', payload: { id: sidBombRaw, cwd: repo } })}\n`, 'utf8'),
      Buffer.alloc(50 * 1024 * 1024, 0x41),
    ]);
    const bombInfo = writeZstRollout(
      sessionsRoot,
      join('2026', '12', '01'),
      `rollout-2026-12-01T02-00-00-${sidBombRaw}.jsonl.zst`,
      bombBuf,
    );
    assert.ok(bombInfo.compressedBytes < 256 * 1024);

    assert.equal(readRolloutFileDetailSafe(bombInfo.filePath, sessionsRoot), null, 'Sync detail read MUST reject 50MB zstd bomb');
    assert.equal(await extSessionsMod.readRolloutFileDetailSafeAsync(bombInfo.filePath, sessionsRoot), null, 'Async detail read MUST reject 50MB zstd bomb');
    assert.equal(extSessionsMod.MAX_ZST_COMPRESSED_BYTES, 16 * 1024 * 1024);

    // Separate limits directory: 10MB (>8MB summary ceiling, <32MB detail ceiling) works end-to-end,
    // while 34MB valid JSONL lines exceeding 32MB MAX_ZST_UNCOMPRESSED_BYTES is rejected by detail readers
    const limitSessionsRoot = join(root, 'sessions-limits');
    mkdirSync(limitSessionsRoot, { recursive: true });
    const sid10MbValid = '019b0000-2222-7000-8000-000000000018';
    const valid10MbRow = `${JSON.stringify({ timestamp: '2026-12-01T02:05:00Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'v10', output: 'V'.repeat(8000) } })}\n`;
    const valid10MbBuf = Buffer.concat([
      Buffer.from(`${JSON.stringify({ timestamp: '2026-12-01T02:05:00Z', type: 'session_meta', payload: { id: sid10MbValid, cwd: repo } })}\n`, 'utf8'),
      Buffer.from(`${JSON.stringify({ timestamp: '2026-12-01T02:05:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '10MB head prompt' }] } })}\n`, 'utf8'),
      Buffer.from(valid10MbRow.repeat(1250), 'utf8'),
      Buffer.from(`${JSON.stringify({ timestamp: '2026-12-01T09:00:00Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '10MB tail reply!' }] } })}\n`, 'utf8'),
    ]);
    assert.ok(valid10MbBuf.length > 8 * 1024 * 1024 && valid10MbBuf.length < 32 * 1024 * 1024);
    writeZstRollout(
      limitSessionsRoot,
      join('2026', '12', '01'),
      `rollout-2026-12-01T02-05-00-${sid10MbValid}.jsonl.zst`,
      valid10MbBuf,
    );

    const sidJsonlBomb = '019b0000-2222-7000-8000-000000000017';
    const jsonlBombRow = `${JSON.stringify({ timestamp: '2026-12-01T02:10:00Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'jb', output: 'B'.repeat(8000) } })}\n`;
    const jsonlBombBuf = Buffer.concat([
      Buffer.from(`${JSON.stringify({ timestamp: '2026-12-01T02:10:00Z', type: 'session_meta', payload: { id: sidJsonlBomb, cwd: repo } })}\n`, 'utf8'),
      Buffer.from(jsonlBombRow.repeat(4300), 'utf8'),
    ]);
    assert.ok(jsonlBombBuf.length > 32 * 1024 * 1024);
    const jsonlBombInfo = writeZstRollout(
      limitSessionsRoot,
      join('2026', '12', '01'),
      `rollout-2026-12-01T02-10-00-${sidJsonlBomb}.jsonl.zst`,
      jsonlBombBuf,
    );
    assert.equal(readRolloutFileDetailSafe(jsonlBombInfo.filePath, limitSessionsRoot), null);
    assert.equal(await extSessionsMod.readRolloutFileDetailSafeAsync(jsonlBombInfo.filePath, limitSessionsRoot), null);
    const over32DetailAsync = await extSessionsMod.loadExternalCodexSessionDetailAsync({
      sessionId: sidJsonlBomb,
      repoRoot: repo,
      sessionsDir: limitSessionsRoot,
    });
    assert.equal(over32DetailAsync.ok, false);
    assert.equal(over32DetailAsync.statusCode, 404);

    const valid10MbList = await extSessionsMod.discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: limitSessionsRoot,
      forceRefresh: true,
    });
    assert.ok(valid10MbList.sessions.some((s) => s.sessionId === sid10MbValid));
    const valid10MbDetail = await extSessionsMod.loadExternalCodexSessionDetailAsync({
      sessionId: sid10MbValid,
      repoRoot: repo,
      sessionsDir: limitSessionsRoot,
    });
    assert.equal(valid10MbDetail.ok, true);
    assert.equal(valid10MbDetail.session.truncated, true);
    assert.equal(valid10MbDetail.session.fileSize, valid10MbBuf.length);
    assert.equal(valid10MbDetail.items[0].text, '10MB head prompt');
    assert.equal(valid10MbDetail.items.at(-1).text, '10MB tail reply!');

    // Corrupt matrix: 0-byte .zst, invalid magic, truncated stream
    const sidEmptyZst = '019b0000-2222-7000-8000-000000000013';
    const sidBadMagic = '019b0000-2222-7000-8000-000000000014';
    const sidTruncStream = '019b0000-2222-7000-8000-000000000015';
    const dayDir = join(sessionsRoot, '2026', '12', '01');
    writeFileSync(join(dayDir, `rollout-2026-12-01T03-00-00-${sidEmptyZst}.jsonl.zst`), Buffer.alloc(0));
    writeFileSync(join(dayDir, `rollout-2026-12-01T03-01-00-${sidBadMagic}.jsonl.zst`), Buffer.from('NOT-ZSTD-MAGIC-CORRUPT-DATA'));
    const validForTrunc = zlib.zstdCompressSync(
      Buffer.from(`${JSON.stringify({ timestamp: '2026-12-01T03:02:00Z', type: 'session_meta', payload: { id: sidTruncStream, cwd: repo } })}\n${'{"x":1}\n'.repeat(200)}`, 'utf8'),
    );
    writeFileSync(
      join(dayDir, `rollout-2026-12-01T03-02-00-${sidTruncStream}.jsonl.zst`),
      validForTrunc.subarray(0, Math.max(8, validForTrunc.length - 8)),
    );

    // Also include a healthy plain .jsonl file alongside corrupt files
    const sidHealthyPlain = '019b0000-2222-7000-8000-000000000016';
    writeRollout(sessionsRoot, join('2026', '12', '01'), `rollout-2026-12-01T04-00-00-${sidHealthyPlain}.jsonl`, [
      { timestamp: '2026-12-01T04:00:00Z', type: 'session_meta', payload: { id: sidHealthyPlain, cwd: repo } },
      { timestamp: '2026-12-01T04:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Healthy plain session survives' }] } },
    ]);

    resetExternalCodexSessionsCache();
    const afterCorruptSync = discoverExternalCodexSessions({ repoRoot: repo, sessionsDir: sessionsRoot, forceRefresh: true });
    assert.deepEqual(
      afterCorruptSync.sessions.map((s) => s.sessionId),
      [sidLargeZst, sidHealthyPlain],
      'Corrupt/bomb .zst must be skipped silently without blocking healthy sessions (sync)',
    );
    const metaCountSync = getExternalCodexSessionCacheStats().fileMetaSize;

    resetExternalCodexSessionsCache();
    const afterCorruptAsync = await extSessionsMod.discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      forceRefresh: true,
    });
    assert.deepEqual(
      afterCorruptAsync.sessions.map((s) => s.sessionId),
      [sidLargeZst, sidHealthyPlain],
      'Corrupt/bomb .zst must be skipped silently without blocking healthy sessions (async)',
    );
    const metaCountAsync = getExternalCodexSessionCacheStats().fileMetaSize;
    assert.equal(metaCountSync, 2, 'Corrupt/bomb files must NOT pollute fileMetaCache (sync)');
    assert.equal(metaCountAsync, 2, 'Corrupt/bomb files must NOT pollute fileMetaCache (async)');

    // 7. Simulated older Node runtime (missing zstd APIs): graceful skip of .jsonl.zst, plain .jsonl still works
    assert.equal(extSessionsMod.isZstdSyncSupported({}), false);
    assert.equal(extSessionsMod.isZstdStreamSupported({}), false);
    assert.equal(extSessionsMod.isZstdSyncSupported(zlib), true);
    assert.equal(extSessionsMod.isZstdStreamSupported(zlib), true);

    resetExternalCodexSessionsCache();
    const fakeNoZstd = {};
    const legacySyncList = discoverExternalCodexSessions({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      forceRefresh: true,
      zlibImpl: fakeNoZstd,
    });
    assert.deepEqual(legacySyncList.sessions.map((s) => s.sessionId), [sidHealthyPlain]);

    const legacyAsyncList = await extSessionsMod.discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      forceRefresh: true,
      zlibImpl: fakeNoZstd,
    });
    assert.deepEqual(legacyAsyncList.sessions.map((s) => s.sessionId), [sidHealthyPlain]);

    const legacyDetailZst = await extSessionsMod.loadExternalCodexSessionDetailAsync({
      sessionId: sidLargeZst,
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      zlibImpl: fakeNoZstd,
    });
    assert.equal(legacyDetailZst.ok, false);
    assert.equal(legacyDetailZst.statusCode, 404);

    const legacyDetailPlain = await extSessionsMod.loadExternalCodexSessionDetailAsync({
      sessionId: sidHealthyPlain,
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      zlibImpl: fakeNoZstd,
    });
    assert.equal(legacyDetailPlain.ok, true);
    assert.equal(legacyDetailPlain.items[0].text, 'Healthy plain session survives');
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #44 [8/9]: object-shaped payload.source normalization matrix, async chunked non-blocking scan + dirScanInFlight coalescing & Sidecar E2E', async () => {
  resetExternalCodexSessionsCache();
  assert.equal(typeof extSessionsMod.normalizeSessionSource, 'function');
  const norm = extSessionsMod.normalizeSessionSource;

  // 8. Pure normalization matrix
  assert.equal(norm('cli', undefined), 'cli');
  assert.equal(norm('', 'subagent'), 'subagent');
  assert.equal(norm({ subagent: 'review' }, undefined), 'subagent:review');
  assert.equal(
    norm({ subagent: { thread_spawn: { parent_thread_id: '019a0000-0000-7000-8000-000000000001', depth: 1 } } }, undefined),
    'subagent:thread_spawn',
  );
  assert.equal(norm({ custom: { a: 1, b: 2 } }, undefined), 'custom');
  assert.equal(norm({ custom: { nested: 'val' } }, undefined), 'custom');
  assert.equal(norm({ custom: 123 }, undefined), 'custom');
  assert.equal(norm(JSON.parse('{"__proto__":{"evil":1},"constructor":"bad","exec":"run"}'), undefined), 'exec:run');
  assert.equal(norm(JSON.parse('{"__proto__":{"evil":1},"constructor":"bad","exec":{}}'), undefined), 'exec');
  assert.equal(norm(JSON.parse('{"__proto__":{"evil":1},"constructor":"bad","prototype":{}}'), undefined), '');
  assert.equal(norm(['not', 'plain'], undefined), '');
  assert.equal(norm(42, undefined), '');
  assert.equal(norm(null, undefined), '');
  assert.equal(norm('alpha\u00b7beta', undefined).includes('\u00b7'), false);
  assert.ok(norm('x'.repeat(100), undefined).length <= 64);
  assert.ok(norm({ ['k'.repeat(50)]: 'v'.repeat(50) }, undefined).length <= 64);
  assert.equal(norm({ any: 1 }, undefined).includes('[object Object]'), false);

  const tempRoot = makeTestTempDir('pt-ext-async-e2e-');
  try {
    const geminiDir = join(tempRoot, 'gemini');
    const appDataDir = join(tempRoot, 'appdata');
    const stateDir = join(appDataDir, 'apt');
    const codexHome = join(tempRoot, 'codex-home');
    const sessionsRoot = join(codexHome, 'sessions');
    const repoA = join(tempRoot, 'repo-a');
    mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', 'coord-a'), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(repoA, '.git'), { recursive: true });

    // Seed 72 mixed .jsonl and .jsonl.zst files across multiple day dirs to test chunked yielding & coalescing
    const objSrcSid = '019b0000-3333-7000-8000-000000000099';
    for (let i = 0; i < 71; i += 1) {
      const sid = `019b0000-3333-7000-8000-${String(i + 1).padStart(12, '0')}`;
      const day = String((i % 28) + 1).padStart(2, '0');
      const lines = [
        { timestamp: `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}Z`, type: 'session_meta', payload: { id: sid, cwd: repoA, source: i % 2 === 0 ? { subagent: 'review' } : 'cli' } },
        { timestamp: `2026-12-01T00:01:${String(i % 60).padStart(2, '0')}Z`, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Batch session #${i}` }] } },
      ];
      if (i % 3 === 0) {
        writeZstRollout(sessionsRoot, join('2026', '12', day), `rollout-2026-12-${day}T00-00-00-${sid}.jsonl.zst`, lines);
      } else {
        writeRollout(sessionsRoot, join('2026', '12', day), `rollout-2026-12-${day}T00-00-00-${sid}.jsonl`, lines);
      }
    }
    writeZstRollout(sessionsRoot, join('2026', '12', '28'), `rollout-2026-12-28T23-59-59-${objSrcSid}.jsonl.zst`, [
      {
        timestamp: '2026-12-28T23:59:58Z',
        type: 'session_meta',
        payload: {
          id: objSrcSid,
          cwd: repoA,
          source: { subagent: { thread_spawn: { parent_thread_id: '019b0000-0000-7000-8000-000000000001', depth: 1 } } },
          git: { branch: 'feat/obj-source' },
        },
      },
      { timestamp: '2026-12-28T23:59:59Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Nested object source zst session' }] } },
    ]);

    // 9A. Non-blocking event loop probe + dirScanInFlight coalescing + shallow copy isolation
    resetExternalCodexSessionsCache();
    let probeTicks = 0;
    let scanning = true;
    const tickLoop = () => {
      if (!scanning) return;
      probeTicks += 1;
      setImmediate(tickLoop);
    };
    setImmediate(tickLoop);

    const walkBefore = getExternalCodexSessionCacheStats().walkCount;
    const p1 = extSessionsMod.discoverExternalCodexSessionsAsync({
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
      forceRefresh: false,
    });
    const p2 = extSessionsMod.discoverExternalCodexSessionsAsync({
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
      forceRefresh: false,
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    scanning = false;

    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.sessions.length, 72);
    assert.equal(r2.sessions.length, 72);
    assert.equal(
      getExternalCodexSessionCacheStats().walkCount,
      walkBefore + 1,
      'Concurrent discoverExternalCodexSessionsAsync with same scopeSig must coalesce via dirScanInFlight',
    );
    assert.ok(probeTicks >= 2, `Async chunked scan must yield event loop repeatedly (got ${probeTicks} ticks)`);

    // Shallow copy isolation check
    r1.sessions[0].title = 'MUTATED-BY-CALLER';
    assert.notEqual(r2.sessions[0].title, 'MUTATED-BY-CALLER', 'Coalesced response must return shallow copies');

    const objSess = r2.sessions.find((s) => s.sessionId === objSrcSid);
    assert.equal(objSess?.source, 'subagent:thread_spawn');
    assert.equal(objSess?.source.includes('[object Object]'), false);

    // 9B. Sidecar routes E2E with async store handlers (.jsonl.zst + object source)
    const normRepoA = normalizePathForProjectMatch(repoA).norm;
    const seedDb = openStoreDb(stateDir);
    try {
      writeRegistrySnapshotToDb(
        seedDb,
        {
          coordinators: {
            [normRepoA]: {
              coordinatorId: 'coord-a',
              conversationId: 'coord-a',
              key: normRepoA,
              workspacePath: repoA,
              repoRoot: repoA,
              scopeKey: normRepoA,
            },
          },
          threads: {},
        },
        { countPerf: false },
      );
    } finally {
      closeStoreDb(stateDir);
    }

    assert.equal(typeof storeMod.listExternalCodexSessionsAsync, 'function');
    assert.equal(typeof storeMod.getExternalCodexSessionDetailAsync, 'function');
    assert.equal(typeof storeMod.archiveExternalCodexSessionsAsync, 'function');
    assert.equal(typeof storeMod.unarchiveExternalCodexSessionsAsync, 'function');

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
const listRoute = routes.find((r) => r.path === '/api/external_codex_sessions' && r.method === 'GET');
const detailRoute = routes.find((r) => r.path === '/api/external_codex_session_detail' && r.method === 'GET');
const scopeA = { workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a' };

const listRes = await listRoute.handler({ ...scopeA, refresh: '1', limit: '5' });
const detailRes = await detailRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(objSrcSid)} });
const detailStampRes = await detailRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(objSrcSid)}, stamp: detailRes.stamp });

process.stdout.write(JSON.stringify({ listRes, detailRes, detailStampRes }));
process.exit(0);
`,
      'utf8',
    );

    const out = execFileSync(process.execPath, [driver], {
      cwd: tempRoot,
      env: buildTestChildEnv({
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        CODEX_HOME: codexHome,
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      }),
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.listRes.ok, true);
    assert.equal(parsed.listRes.activeCount, 72);
    assert.equal(parsed.listRes.sessions[0].sessionId, objSrcSid);
    assert.equal(parsed.listRes.sessions[0].source, 'subagent:thread_spawn');
    assert.equal(parsed.detailRes.ok, true);
    assert.equal(parsed.detailRes.session.source, 'subagent:thread_spawn');
    assert.equal(parsed.detailRes.items[0].text, 'Nested object source zst session');
    assert.equal(parsed.detailStampRes.ok, true);
    assert.equal(parsed.detailStampRes.unchanged, true);
  } finally {
    removeTestTempDir(tempRoot);
  }
});

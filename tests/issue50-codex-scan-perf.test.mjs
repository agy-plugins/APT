import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import { closeStoreDb, openStoreDb, writeRegistrySnapshotToDb } from '../lib/db.mjs';
import * as extSessionsMod from '../lib/engines/codex-external-sessions.mjs';
import * as storeMod from '../lib/store.mjs';
import {
  DEFAULT_EXTERNAL_SESSIONS_TTL_MS,
  MAX_ZST_COMPRESSED_BYTES,
  buildProjectPathMatcher,
  discoverExternalCodexSessions,
  discoverExternalCodexSessionsAsync,
  getExternalCodexSessionCacheStats,
  loadExternalCodexSessionDetail,
  loadExternalCodexSessionDetailAsync,
  normalizePathForProjectMatch,
  resetExternalCodexSessionsCache,
} from '../lib/engines/codex-external-sessions.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function writeRollout(sessionsRoot, relDateDir, filename, lines) {
  const dir = join(sessionsRoot, relDateDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, filename);
  const body = `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`;
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

function writeZstRollout(sessionsRoot, relDateDir, filename, linesOrBuf, { level = undefined } = {}) {
  const dir = join(sessionsRoot, relDateDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, filename);
  const rawBuf = Buffer.isBuffer(linesOrBuf)
    ? linesOrBuf
    : Buffer.from(`${linesOrBuf.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`, 'utf8');
  const opts =
    typeof level === 'number' && zlib.constants?.ZSTD_c_compressionLevel !== undefined
      ? { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } }
      : undefined;
  const compressed = opts ? zlib.zstdCompressSync(rawBuf, opts) : zlib.zstdCompressSync(rawBuf);
  writeFileSync(filePath, compressed);
  return { filePath, rawBytes: rawBuf.length, compressedBytes: compressed.length };
}

function makeFakeElement(id = '', tagName = 'DIV') {
  const classes = new Set();
  const listeners = new Map();
  const attrs = new Map();
  return {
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
}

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

test('Issue #50 T1: per-file cwd matcher deduplication (1 call/250 lines), multi-file FS syscall memoization & dot-dot symlink escape isolation', async () => {
  const root = makeTestTempDir('pt-issue50-t1-');
  try {
    const repoA = join(root, 'repo-a');
    const repoSub = join(repoA, 'sub');
    const outsideDir = join(root, 'outside-dir');
    const outsideNested = join(outsideDir, 'nested');
    const sessionsJsonl = join(root, 'sessions-jsonl');
    const sessionsZst = join(root, 'sessions-zst');
    const sessionsMulti = join(root, 'sessions-multi');
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(repoSub, { recursive: true });
    mkdirSync(outsideNested, { recursive: true });

    const escapeLink = join(repoA, 'escape-link');
    let escapeLinkCreated = false;
    try {
      symlinkSync(outsideNested, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
      escapeLinkCreated = true;
    } catch {
      // Ignore if environment forbids symlink/junction creation
    }

    const sidJsonl = '019c0000-1111-7000-8000-000000000001';
    const build250Lines = (sid) => {
      const lines = [
        { timestamp: '2026-12-01T00:00:00Z', type: 'session_meta', payload: { id: sid, cwd: repoSub, source: 'cli' } },
        { timestamp: '2026-12-01T00:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.4-codex' } },
        { timestamp: '2026-12-01T00:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'T1 prompt' }] } },
      ];
      for (let i = 0; i < 247; i += 1) {
        lines.push({
          timestamp: `2026-12-01T00:01:${String(i % 60).padStart(2, '0')}Z`,
          type: 'event_msg',
          payload: { type: 'agent_reasoning', text: `step-${i}` },
        });
      }
      return lines;
    };

    writeRollout(sessionsJsonl, join('2026', '12', '01'), `rollout-2026-12-01T00-00-00-${sidJsonl}.jsonl`, build250Lines(sidJsonl));
    const sidZst = '019c0000-1111-7000-8000-000000000002';
    writeZstRollout(sessionsZst, join('2026', '12', '01'), `rollout-2026-12-01T00-00-00-${sidZst}.jsonl.zst`, build250Lines(sidZst));

    for (let i = 0; i < 20; i += 1) {
      const sid = `019c0000-1111-7000-8000-0000000001${String(i).padStart(2, '0')}`;
      writeRollout(sessionsMulti, join('2026', '12', '01'), `rollout-2026-12-01T01-00-${String(i).padStart(2, '0')}-${sid}.jsonl`, [
        { timestamp: '2026-12-01T01:00:00Z', type: 'session_meta', payload: { id: sid, cwd: repoSub, source: 'cli' } },
        { timestamp: '2026-12-01T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Multi ${i}` }] } },
      ]);
    }

    const fsWrapperUrl = pathToFileURL(join(root, 'fs-spy.mjs')).href;
    const extModUrl = pathToFileURL(join(REPO_ROOT, 'lib', 'engines', 'codex-external-sessions.mjs')).href;
    const loaderPath = join(root, 't1-loader.mjs');
    const driverPath = join(root, 't1-driver.mjs');

    writeFileSync(
      join(root, 'fs-spy.mjs'),
      `import * as realFs from 'node:fs';
export * from 'node:fs';
const bump = () => {
  if (globalThis.__PT_IN_MATCH > 0) {
    globalThis.__PT_MATCH_FS_OPS = (globalThis.__PT_MATCH_FS_OPS || 0) + 1;
  }
};
export function existsSync(...args) { bump(); return realFs.existsSync(...args); }
export function lstatSync(...args) { bump(); return realFs.lstatSync(...args); }
export function realpathSync(...args) { bump(); return realFs.realpathSync(...args); }
`,
      'utf8',
    );

    writeFileSync(
      loaderPath,
      `export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'node:fs' && ctx.parentURL && !ctx.parentURL.endsWith('fs-spy.mjs')) {
    return { url: ${JSON.stringify(fsWrapperUrl)}, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
export async function load(url, ctx, nextLoad) {
  if (url === ${JSON.stringify(extModUrl)}) {
    const res = await nextLoad(url, ctx);
    let src = typeof res.source === 'string' ? res.source : Buffer.from(res.source).toString('utf8');
    src = src.replace(
      'export function buildProjectPathMatcher(',
      'export function buildProjectPathMatcher(...__args) {\\n' +
      '  const __m = __origBuildProjectPathMatcher(...__args);\\n' +
      '  const __origMatch = __m.match;\\n' +
      '  return {\\n' +
      '    ...__m,\\n' +
      '    match(cwdRaw) {\\n' +
      '      globalThis.__PT_MATCH_CALLS = (globalThis.__PT_MATCH_CALLS || 0) + 1;\\n' +
      '      if (globalThis.__PT_IN_CONSUMER > 0) globalThis.__PT_CONSUMER_MATCH_CALLS = (globalThis.__PT_CONSUMER_MATCH_CALLS || 0) + 1;\\n' +
      '      globalThis.__PT_IN_MATCH = (globalThis.__PT_IN_MATCH || 0) + 1;\\n' +
      '      try { return __origMatch.call(this, cwdRaw); } finally { globalThis.__PT_IN_MATCH -= 1; }\\n' +
      '    },\\n' +
      '  };\\n' +
      '}\\n' +
      'function __origBuildProjectPathMatcher(',
    );
    src = src.replace(
      'function createSummaryStateConsumer(',
      'function createSummaryStateConsumer(...__cArgs) {\\n' +
      '  const __c = __origCreateSummaryStateConsumer(...__cArgs);\\n' +
      '  const __wrap = (fn) => (...a) => {\\n' +
      '    globalThis.__PT_IN_CONSUMER = (globalThis.__PT_IN_CONSUMER || 0) + 1;\\n' +
      '    try { return fn(...a); } finally { globalThis.__PT_IN_CONSUMER -= 1; }\\n' +
      '  };\\n' +
      '  return {\\n' +
      '    ...__c,\\n' +
      '    get state() { return __c.state; },\\n' +
      '    get headBytesRead() { return __c.headBytesRead; },\\n' +
      '    get totalBytes() { return __c.totalBytes; },\\n' +
      '    get bombDetected() { return __c.bombDetected; },\\n' +
      '    parseHeadBufferSlice: __wrap(__c.parseHeadBufferSlice),\\n' +
      '    feedStreamChunk: __wrap(__c.feedStreamChunk),\\n' +
      '    needsTailScanAfterHead: __wrap(__c.needsTailScanAfterHead),\\n' +
      '    finalize: __wrap(__c.finalize),\\n' +
      '    ...(typeof __c.flushHeadEof === "function" ? { flushHeadEof: __wrap(__c.flushHeadEof) } : {}),\\n' +
      '  };\\n' +
      '}\\n' +
      'function __origCreateSummaryStateConsumer(',
    );
    return { format: 'module', shortCircuit: true, source: src };
  }
  return nextLoad(url, ctx);
}
`,
      'utf8',
    );

    writeFileSync(
      driverPath,
      `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
const mod = await import(${JSON.stringify(extModUrl)});

const resetCounters = () => {
  globalThis.__PT_MATCH_CALLS = 0;
  globalThis.__PT_CONSUMER_MATCH_CALLS = 0;
  globalThis.__PT_MATCH_FS_OPS = 0;
};

// 1. 250-line .jsonl sync discovery: consumer invokes matcher.match ONCE
mod.resetExternalCodexSessionsCache();
resetCounters();
const resJsonl = mod.discoverExternalCodexSessions({ repoRoot: ${JSON.stringify(repoA)}, sessionsDir: ${JSON.stringify(sessionsJsonl)}, forceRefresh: true });
const jsonlCounts = {
  count: resJsonl.sessions.length,
  consumerCalls: globalThis.__PT_CONSUMER_MATCH_CALLS,
  totalMatchCalls: globalThis.__PT_MATCH_CALLS,
  fsOps: globalThis.__PT_MATCH_FS_OPS,
};

// 2. 250-line .jsonl.zst async discovery: consumer invokes matcher.match ONCE
mod.resetExternalCodexSessionsCache();
resetCounters();
const resZst = await mod.discoverExternalCodexSessionsAsync({ repoRoot: ${JSON.stringify(repoA)}, sessionsDir: ${JSON.stringify(sessionsZst)}, forceRefresh: true });
const zstCounts = {
  count: resZst.sessions.length,
  consumerCalls: globalThis.__PT_CONSUMER_MATCH_CALLS,
  totalMatchCalls: globalThis.__PT_MATCH_CALLS,
  fsOps: globalThis.__PT_MATCH_FS_OPS,
};

// 3. 20 files sharing same cwd: FS syscalls memoized across files (second+ calls do 0 FS ops)
mod.resetExternalCodexSessionsCache();
resetCounters();
const resMulti = await mod.discoverExternalCodexSessionsAsync({ repoRoot: ${JSON.stringify(repoA)}, sessionsDir: ${JSON.stringify(sessionsMulti)}, forceRefresh: true });
const multiCounts = {
  count: resMulti.sessions.length,
  consumerCalls: globalThis.__PT_CONSUMER_MATCH_CALLS,
  totalMatchCalls: globalThis.__PT_MATCH_CALLS,
  fsOps: globalThis.__PT_MATCH_FS_OPS,
};

// 4. Direct matcher memoization + '..' cache key isolation
const matcher = mod.buildProjectPathMatcher({ repoRoot: ${JSON.stringify(repoA)}, autoCollectWorktrees: false });
resetCounters();
const firstMatch = matcher.match(${JSON.stringify(repoA)});
const fsOpsFirst = globalThis.__PT_MATCH_FS_OPS;
resetCounters();
const repeatMatch = matcher.match(${JSON.stringify(repoA + '/')});
const fsOpsRepeat = globalThis.__PT_MATCH_FS_OPS;
resetCounters();
const dotDotMatch = matcher.match(${JSON.stringify(`${repoA}${sep}sub${sep}..`)});
const fsOpsDotDot = globalThis.__PT_MATCH_FS_OPS;

process.stdout.write(JSON.stringify({
  jsonlCounts,
  zstCounts,
  multiCounts,
  firstMatch,
  fsOpsFirst,
  repeatMatch,
  fsOpsRepeat,
  dotDotMatch,
  fsOpsDotDot,
}));
`,
      'utf8',
    );

    const out = execFileSync(process.execPath, [driverPath], {
      cwd: root,
      env: buildTestChildEnv({ PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT }),
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);

    assert.equal(parsed.jsonlCounts.count, 1);
    assert.equal(parsed.jsonlCounts.consumerCalls, 1, '250-line .jsonl must invoke matcher.match only 1 time inside consumer');
    assert.equal(parsed.zstCounts.count, 1);
    assert.equal(parsed.zstCounts.consumerCalls, 1, '250-line .jsonl.zst must invoke matcher.match only 1 time inside consumer');

    assert.equal(parsed.multiCounts.count, 20);
    assert.equal(parsed.multiCounts.consumerCalls, 20, '20 files must invoke consumer matcher.match 1x per file');
    assert.ok(parsed.fsOpsFirst > 0, 'First match executes FS checks');
    assert.equal(parsed.fsOpsRepeat, 0, 'Repeated normalized cwd hits matchCache with 0 FS syscalls');
    assert.ok(
      parsed.multiCounts.fsOps <= parsed.fsOpsFirst * 2,
      `Multi-file scan with identical cwd must memoize FS syscalls (got ${parsed.multiCounts.fsOps}, single=${parsed.fsOpsFirst})`,
    );
    assert.ok(
      parsed.fsOpsDotDot > 0,
      'Cwd containing ".." segment must NOT collapse onto cached normalized repoA key (prevents POSIX symlink/.. cache poisoning)',
    );

    // Direct symlink escape + '..' containment assertions
    if (escapeLinkCreated) {
      const matcher = buildProjectPathMatcher({ repoRoot: repoA, autoCollectWorktrees: false });
      assert.equal(matcher.match(repoA).matched, true);
      assert.equal(matcher.match(`${repoA}${sep}sub${sep}..${sep}escape-link`).matched, false, 'sub/../escape-link must be rejected');
      assert.equal(matcher.match(join(repoA, 'escape-link', 'nested-child')).matched, false, 'escape-link child must be rejected');
      // On POSIX, realpath(repoA/escape-link/..) resolves to outsideDir (outside repoA)
      if (process.platform !== 'win32') {
        assert.equal(matcher.match(`${repoA}${sep}escape-link${sep}..`).matched, false, 'POSIX symlink/.. escape must NOT reuse repoA cache');
      }
    }
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #50 T2: DEFAULT_EXTERNAL_SESSIONS_TTL_MS=15s and dirScanCache expiry calculated at scan completion time', async () => {
  resetExternalCodexSessionsCache();
  assert.equal(DEFAULT_EXTERNAL_SESSIONS_TTL_MS, 15_000);

  const root = makeTestTempDir('pt-issue50-t2-');
  try {
    const repo = join(root, 'repo');
    const sessionsRoot = join(root, 'sessions');
    mkdirSync(join(repo, '.git'), { recursive: true });
    for (let i = 0; i < 40; i += 1) {
      const sid = `019c0000-2222-7000-8000-${String(i + 1).padStart(12, '0')}`;
      writeRollout(sessionsRoot, join('2026', '12', '01'), `rollout-2026-12-01T00-00-${String(i).padStart(2, '0')}-${sid}.jsonl`, [
        { timestamp: '2026-12-01T00:00:00Z', type: 'session_meta', payload: { id: sid, cwd: repo, source: 'cli' } },
        { timestamp: '2026-12-01T00:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `T2 session ${i}` }] } },
      ]);
    }

    // Simulate a 20s (> 15s TTL) async scan: start at t=1_000_000, complete at t=1_020_000
    let fakeNow = 1_000_000;
    const walkStart = getExternalCodexSessionCacheStats().walkCount;
    const scanPromise = discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      nowFn: () => fakeNow,
    });
    // buildDiscoveryScopeParams captures start time synchronously before first await; advance clock by 20s
    fakeNow += 20_000;
    const initialRes = await scanPromise;
    assert.equal(initialRes.ok, true);
    assert.equal(initialRes.cacheHit, false);
    assert.equal(initialRes.sessions.length, 40);
    assert.equal(getExternalCodexSessionCacheStats().walkCount, walkStart + 1);

    // +0ms after completion -> MUST hit dirScanCache with 0 extra walks
    const atZeroMs = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      nowFn: () => fakeNow,
    });
    assert.equal(atZeroMs.cacheHit, true, '0ms after slow 20s scan completion must hit dirScanCache');
    assert.equal(atZeroMs.sessions.length, 40);
    assert.equal(getExternalCodexSessionCacheStats().walkCount, walkStart + 1);

    // +14s after completion (< 15s TTL) -> MUST still hit dirScanCache
    const atPlus14s = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      nowFn: () => fakeNow + 14_000,
    });
    assert.equal(atPlus14s.cacheHit, true, '+14s after completion (< 15s TTL) must hit dirScanCache');
    assert.equal(getExternalCodexSessionCacheStats().walkCount, walkStart + 1);

    // +20s after completion (> 15s TTL) -> MUST expire and re-scan
    const atPlus20s = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      nowFn: () => fakeNow + 20_000,
    });
    assert.equal(atPlus20s.cacheHit, false, '+20s after completion (> 15s TTL) must miss dirScanCache');
    assert.equal(getExternalCodexSessionCacheStats().walkCount, walkStart + 2);

    // Sync path completion-time calculation check too
    resetExternalCodexSessionsCache();
    let syncNowCalls = 0;
    const syncWalkBefore = getExternalCodexSessionCacheStats().walkCount;
    const syncInitial = discoverExternalCodexSessions({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      nowFn: () => {
        syncNowCalls += 1;
        return syncNowCalls === 1 ? 2_000_000 : 2_020_000;
      },
    });
    assert.equal(syncInitial.cacheHit, false);
    const syncAt14s = discoverExternalCodexSessions({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      nowFn: () => 2_020_000 + 14_000,
    });
    assert.equal(syncAt14s.cacheHit, true, 'Sync scan must also anchor dirScanCache expiry at completion time');
    assert.equal(getExternalCodexSessionCacheStats().walkCount, syncWalkBefore + 1);
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #50 T3: LRU expansion to 8192 for fileMetaCache & sessionFileIndex (600 & 1,100 .jsonl.zst scale, zero re-decompression & indexHit)', async () => {
  const root = makeTestTempDir('pt-issue50-t3-');
  try {
    const repo = join(root, 'repo');
    const sessionsRoot = join(root, 'sessions');
    mkdirSync(join(repo, '.git'), { recursive: true });

    const sids = [];
    for (let i = 0; i < 1100; i += 1) {
      const sid = `019c0000-3333-7000-8000-${String(i + 1).padStart(12, '0')}`;
      sids.push(sid);
      const dayDir = join('2026', '01', String((i % 28) + 1).padStart(2, '0'));
      const subdir = i < 600 ? dayDir : join('2026', '02', String((i % 28) + 1).padStart(2, '0'));
      const tsHour = String(Math.floor(i / 60) % 24).padStart(2, '0');
      const tsMin = String(i % 60).padStart(2, '0');
      writeZstRollout(sessionsRoot, subdir, `rollout-2026-${subdir.includes('02') ? '02' : '01'}-01T${tsHour}-${tsMin}-00-${sid}.jsonl.zst`, [
        { timestamp: `2026-${subdir.includes('02') ? '02' : '01'}-01T${tsHour}:${tsMin}:00Z`, type: 'session_meta', payload: { id: sid, cwd: repo, source: 'cli' } },
        { timestamp: `2026-${subdir.includes('02') ? '02' : '01'}-01T${tsHour}:${tsMin}:01Z`, type: 'turn_context', payload: { model: 'gpt-5.4-codex' } },
        { timestamp: `2026-${subdir.includes('02') ? '02' : '01'}-01T${tsHour}:${tsMin}:02Z`, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Scale session ${i}` }] } },
      ]);
    }

    const zlibSpyUrl = pathToFileURL(join(root, 'zlib-spy.mjs')).href;
    const extModUrl = pathToFileURL(join(REPO_ROOT, 'lib', 'engines', 'codex-external-sessions.mjs')).href;
    const loaderPath = join(root, 't3-loader.mjs');
    const driverPath = join(root, 't3-driver.mjs');

    writeFileSync(
      join(root, 'zlib-spy.mjs'),
      `import * as realZlib from 'node:zlib';
export * from 'node:zlib';
export function createZstdDecompress(...args) {
  globalThis.__PT_ZSTD_CALLS = (globalThis.__PT_ZSTD_CALLS || 0) + 1;
  return realZlib.createZstdDecompress(...args);
}
`,
      'utf8',
    );
    writeFileSync(
      loaderPath,
      `export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'node:zlib' && ctx.parentURL && !ctx.parentURL.endsWith('zlib-spy.mjs')) {
    return { url: ${JSON.stringify(zlibSpyUrl)}, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
      'utf8',
    );
    writeFileSync(
      driverPath,
      `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
const mod = await import(${JSON.stringify(extModUrl)});

// Phase A: 600 files (month 01 only -> actually 600 files in 2026/01, 500 files in 2026/02 -> scan sessionsRoot/2026/01? Wait: sessionsDir expects YYYY/MM/DD)
// Wait: we scan a 600-file root first or full 1100 files; test both!
const sessions600 = ${JSON.stringify(join(root, 'sessions-600'))};
mod.resetExternalCodexSessionsCache();
globalThis.__PT_ZSTD_CALLS = 0;
const r600a = await mod.discoverExternalCodexSessionsAsync({ repoRoot: ${JSON.stringify(repo)}, sessionsDir: sessions600, forceRefresh: true });
const decomp600a = globalThis.__PT_ZSTD_CALLS;
const stats600a = mod.getExternalCodexSessionCacheStats();

globalThis.__PT_ZSTD_CALLS = 0;
const r600b = await mod.discoverExternalCodexSessionsAsync({ repoRoot: ${JSON.stringify(repo)}, sessionsDir: sessions600, forceRefresh: true });
const decomp600b = globalThis.__PT_ZSTD_CALLS;

// Phase B: 1100 files
mod.resetExternalCodexSessionsCache();
globalThis.__PT_ZSTD_CALLS = 0;
const r1100a = await mod.discoverExternalCodexSessionsAsync({ repoRoot: ${JSON.stringify(repo)}, sessionsDir: ${JSON.stringify(sessionsRoot)}, forceRefresh: true });
const decomp1100a = globalThis.__PT_ZSTD_CALLS;
const stats1100a = mod.getExternalCodexSessionCacheStats();

globalThis.__PT_ZSTD_CALLS = 0;
const r1100b = await mod.discoverExternalCodexSessionsAsync({ repoRoot: ${JSON.stringify(repo)}, sessionsDir: ${JSON.stringify(sessionsRoot)}, forceRefresh: true });
const decomp1100b = globalThis.__PT_ZSTD_CALLS;

const earliestDetail = await mod.loadExternalCodexSessionDetailAsync({
  sessionId: ${JSON.stringify(sids[0])},
  repoRoot: ${JSON.stringify(repo)},
  sessionsDir: ${JSON.stringify(sessionsRoot)},
});

process.stdout.write(JSON.stringify({
  len600a: r600a.sessions.length,
  decomp600a,
  stats600a,
  len600b: r600b.sessions.length,
  decomp600b,
  len1100a: r1100a.sessions.length,
  decomp1100a,
  stats1100a,
  len1100b: r1100b.sessions.length,
  decomp1100b,
  earliestOk: earliestDetail.ok,
  earliestIndexHit: earliestDetail.indexHit,
}));
`,
      'utf8',
    );

    const sessions600 = join(root, 'sessions-600');
    for (let i = 0; i < 600; i += 1) {
      const sid = sids[i];
      const day = String((i % 28) + 1).padStart(2, '0');
      writeZstRollout(sessions600, join('2026', '01', day), `rollout-2026-01-${day}T00-00-00-${sid}.jsonl.zst`, [
        { timestamp: '2026-01-01T00:00:00Z', type: 'session_meta', payload: { id: sid, cwd: repo, source: 'cli' } },
        { timestamp: '2026-01-01T00:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.4-codex' } },
        { timestamp: '2026-01-01T00:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `S600 ${i}` }] } },
      ]);
    }

    const out = execFileSync(process.execPath, [driverPath], {
      cwd: root,
      env: buildTestChildEnv({ PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT }),
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);

    assert.equal(parsed.len600a, 600);
    assert.equal(parsed.decomp600a, 600);
    assert.equal(parsed.stats600a.fileMetaSize, 600, 'fileMetaSize must hold all 600 entries without thrashing');
    assert.equal(parsed.len600b, 600);
    assert.equal(parsed.decomp600b, 0, 'Second forceRefresh at 600 files must have 0 decompressions');

    assert.equal(parsed.len1100a, 1100);
    assert.equal(parsed.decomp1100a, 1100);
    assert.equal(parsed.stats1100a.fileMetaSize, 1100, 'fileMetaSize must hold all 1,100 entries');
    assert.equal(parsed.stats1100a.sessionFileIndexSize, 1100, 'sessionFileIndexSize must hold all 1,100 entries');
    assert.equal(parsed.len1100b, 1100);
    assert.equal(parsed.decomp1100b, 0, 'Second forceRefresh at 1,100 files must have 0 decompressions');
    assert.equal(parsed.earliestOk, true);
    assert.equal(parsed.earliestIndexHit, true, 'Earliest session detail query at 1,100 scale must hit sessionFileIndex');
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #50 T4: 6MB zst head early-stop (<= 64KB), 512KB missing-field cap, 50MB bomb guard, ~20MB list/soft-archive vs 16MB detail 404 & zero EBUSY', async () => {
  resetExternalCodexSessionsCache();
  assert.equal(MAX_ZST_COMPRESSED_BYTES, 16 * 1024 * 1024);
  assert.equal(extSessionsMod.MAX_ZST_SUMMARY_COMPRESSED_BYTES, 256 * 1024 * 1024);

  const root = makeTestTempDir('pt-issue50-t4-');
  try {
    const repo = join(root, 'repo');
    const geminiDir = join(root, 'gemini');
    const stateDir = join(root, 'state');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    // 4A. 6MB .jsonl.zst with complete head -> early stops <= 64KB, summaryScannedComplete=true, mtimeMs fallback, immediate rmSync zero EBUSY
    const earlyRoot = join(root, 'early-delete-root');
    const earlySessions = join(earlyRoot, 'sessions');
    const sid6Mb = '019c0000-4444-7000-8000-000000000001';
    const lines6Mb = [
      { timestamp: '2026-12-01T01:00:00Z', type: 'session_meta', payload: { id: sid6Mb, cwd: repo, source: 'cli', git: { branch: 'feat/zst-early' } } },
      { timestamp: '2026-12-01T01:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.4-codex' } },
      { timestamp: '2026-12-01T01:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '6MB early stop prompt' }] } },
    ];
    for (let i = 0; i < 800; i += 1) {
      lines6Mb.push({
        timestamp: '2026-12-01T01:05:00Z',
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: `pad-${i}`, output: 'P'.repeat(8000) },
      });
    }
    const info6Mb = writeZstRollout(
      earlySessions,
      join('2026', '12', '01'),
      `rollout-2026-12-01T01-00-00-${sid6Mb}.jsonl.zst`,
      lines6Mb,
    );
    assert.ok(info6Mb.rawBytes > 6 * 1024 * 1024);
    assert.ok(info6Mb.compressedBytes < 64 * 1024);
    const newerMtime = new Date('2026-12-01T09:30:00.000Z');
    utimesSync(info6Mb.filePath, newerMtime, newerMtime);

    // Spy zlibImpl byte count first (does not populate cache)
    let spyDecompressedBytes = 0;
    const countingZlib = {
      ...zlib,
      constants: zlib.constants,
      createZstdDecompress: (opts) => {
        const s = zlib.createZstdDecompress(opts);
        s.on('data', (chunk) => {
          spyDecompressedBytes += chunk.length;
        });
        return s;
      },
    };
    const spyRes = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: earlySessions,
      forceRefresh: true,
      zlibImpl: countingZlib,
    });
    assert.equal(spyRes.sessions.length, 1);
    assert.ok(spyDecompressedBytes <= 64 * 1024, `6MB .jsonl.zst must early-stop <= 64KB (got ${spyDecompressedBytes} bytes)`);

    // Real zlib scan populates fileMetaCache + summaryScannedComplete=true, and rmSync immediately has 0 EBUSY
    resetExternalCodexSessionsCache();
    const real6MbRes = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: earlySessions,
      forceRefresh: true,
    });
    assert.equal(real6MbRes.sessions.length, 1);
    assert.ok(real6MbRes.sessions[0].fileSize <= 64 * 1024, `Cached summary fileSize reflects early-stop <= 64KB (got ${real6MbRes.sessions[0].fileSize})`);
    assert.equal(real6MbRes.sessions[0].updatedAt, newerMtime.toISOString(), 'Early-stopped summary must fallback updatedAt to max(headUpdated, mtimeMs)');
    assert.equal(real6MbRes.sessions[0].title, '6MB early stop prompt');
    assert.equal(real6MbRes.sessions[0].model, 'gpt-5.4-codex');
    assert.equal(real6MbRes.sessions[0].source, 'cli');

    // Verify summaryScannedComplete=true via fileMetaCache retention (no re-read on forceRefresh=true after directory deleted? Wait: walk needs dir; check before deleting!)
    const secondForce = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: earlySessions,
      forceRefresh: true,
    });
    assert.equal(secondForce.sessions.length, 1);
    assert.equal(secondForce.sessions[0].fileSize, real6MbRes.sessions[0].fileSize);

    // Windows zero-EBUSY verification: delete directory synchronously right after scan completes
    rmSync(earlyRoot, { recursive: true, force: true });

    // 4B. Small < 16KB .jsonl.zst preserves exact event timestamp ordering (no mtimeMs override)
    const smallSessions = join(root, 'sessions-small-sort');
    const sidSmallNewEvent = '019c0000-4444-7000-8000-000000000002';
    const sidSmallOldEvent = '019c0000-4444-7000-8000-000000000003';
    const fNewEv = writeZstRollout(smallSessions, join('2026', '12', '01'), `rollout-2026-12-01T01-00-00-${sidSmallNewEvent}.jsonl.zst`, [
      { timestamp: '2026-12-01T01:00:00Z', type: 'session_meta', payload: { id: sidSmallNewEvent, cwd: repo, source: 'cli' } },
      { timestamp: '2026-12-01T01:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.4-codex' } },
      { timestamp: '2026-12-01T01:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Newer event' }] } },
      { timestamp: '2026-12-01T12:00:00Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Late reply' }] } },
    ]).filePath;
    const fOldEv = writeZstRollout(smallSessions, join('2026', '12', '01'), `rollout-2026-12-01T02-00-00-${sidSmallOldEvent}.jsonl.zst`, [
      { timestamp: '2026-12-01T02:00:00Z', type: 'session_meta', payload: { id: sidSmallOldEvent, cwd: repo, source: 'cli' } },
      { timestamp: '2026-12-01T02:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.4-codex' } },
      { timestamp: '2026-12-01T02:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Older event' }] } },
    ]).filePath;
    utimesSync(fNewEv, new Date('2026-12-01T01:05:00Z'), new Date('2026-12-01T01:05:00Z'));
    utimesSync(fOldEv, new Date('2026-12-01T08:00:00Z'), new Date('2026-12-01T08:00:00Z'));

    resetExternalCodexSessionsCache();
    const smallSortRes = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: smallSessions,
      forceRefresh: true,
    });
    assert.deepEqual(
      smallSortRes.sessions.map((s) => s.sessionId),
      [sidSmallNewEvent, sidSmallOldEvent],
      '< 16KB .jsonl.zst must finish to EOF and preserve exact event timestamp sorting',
    );
    assert.equal(smallSortRes.sessions[0].updatedAt, '2026-12-01T12:00:00Z');

    // 4C. Large 6MB file missing model/source stops at 512KB cap
    const capSessions = join(root, 'sessions-512k-cap');
    const sidNoModelSource = '019c0000-4444-7000-8000-000000000004';
    const capLines = [
      { timestamp: '2026-12-01T01:00:00Z', type: 'session_meta', payload: { id: sidNoModelSource, cwd: repo } },
      { timestamp: '2026-12-01T01:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Missing model and source' }] } },
    ];
    for (let i = 0; i < 800; i += 1) {
      capLines.push({
        timestamp: '2026-12-01T01:05:00Z',
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: `cap-${i}`, output: 'C'.repeat(8000) },
      });
    }
    writeZstRollout(capSessions, join('2026', '12', '01'), `rollout-2026-12-01T01-00-00-${sidNoModelSource}.jsonl.zst`, capLines);
    let capDecompressedBytes = 0;
    const capZlib = {
      ...zlib,
      constants: zlib.constants,
      createZstdDecompress: (opts) => {
        const s = zlib.createZstdDecompress(opts);
        s.on('data', (chunk) => {
          capDecompressedBytes += chunk.length;
        });
        return s;
      },
    };
    const capRes = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: capSessions,
      forceRefresh: true,
      zlibImpl: capZlib,
    });
    assert.equal(capRes.sessions.length, 1);
    assert.ok(
      capDecompressedBytes >= 512 * 1024 && capDecompressedBytes <= 512 * 1024 + 64 * 1024,
      `Missing model/source large .zst must stop at 512KB cap (got ${capDecompressedBytes} bytes)`,
    );

    // 4D. 50MB no-newline bomb rejected by 2MB guard & does NOT pollute fileMetaCache
    const bombSessions = join(root, 'sessions-bomb');
    const sidBomb = '019c0000-4444-7000-8000-000000000005';
    const sidHealthy = '019c0000-4444-7000-8000-000000000006';
    const bombBuf = Buffer.concat([
      Buffer.from(`${JSON.stringify({ timestamp: '2026-12-01T02:00:00Z', type: 'session_meta', payload: { id: sidBomb, cwd: repo } })}\n`, 'utf8'),
      Buffer.alloc(50 * 1024 * 1024, 0x41),
    ]);
    writeZstRollout(bombSessions, join('2026', '12', '01'), `rollout-2026-12-01T02-00-00-${sidBomb}.jsonl.zst`, bombBuf);
    writeZstRollout(bombSessions, join('2026', '12', '01'), `rollout-2026-12-01T03-00-00-${sidHealthy}.jsonl.zst`, [
      { timestamp: '2026-12-01T03:00:00Z', type: 'session_meta', payload: { id: sidHealthy, cwd: repo, source: 'cli' } },
      { timestamp: '2026-12-01T03:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Healthy alongside bomb' }] } },
    ]);

    resetExternalCodexSessionsCache();
    const bombListRes = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: bombSessions,
      forceRefresh: true,
    });
    assert.deepEqual(bombListRes.sessions.map((s) => s.sessionId), [sidHealthy]);
    assert.equal(getExternalCodexSessionCacheStats().fileMetaSize, 1, '50MB no-newline bomb must NOT pollute fileMetaCache');

    // Legitimate matched session with a 350KB single line crossing 512KB that closes with '\n'
    const longLineSessions = join(root, 'sessions-long-line-valid');
    const sidLongLine = '019c0000-4444-7000-8000-000000000008';
    const longLineHead = [
      { timestamp: '2026-12-01T03:10:00Z', type: 'session_meta', payload: { id: sidLongLine, cwd: repo } },
      { timestamp: '2026-12-01T03:10:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Long valid line prompt' }] } },
      { timestamp: '2026-12-01T03:10:02Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'pad-250k', output: 'L'.repeat(250 * 1024) } },
      { timestamp: '2026-12-01T03:10:03Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'cross-350k', output: 'M'.repeat(350 * 1024) } },
    ];
    for (let i = 0; i < 400; i += 1) {
      longLineHead.push({
        timestamp: '2026-12-01T03:15:00Z',
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: `after-${i}`, output: 'N'.repeat(8000) },
      });
    }
    writeZstRollout(longLineSessions, join('2026', '12', '01'), `rollout-2026-12-01T03-10-00-${sidLongLine}.jsonl.zst`, longLineHead);
    let longLineBytes = 0;
    const longLineZlib = {
      ...zlib,
      constants: zlib.constants,
      createZstdDecompress: (opts) => {
        const s = zlib.createZstdDecompress(opts);
        s.on('data', (chunk) => {
          longLineBytes += chunk.length;
        });
        return s;
      },
    };
    const longLineRes = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: longLineSessions,
      forceRefresh: true,
      zlibImpl: longLineZlib,
    });
    assert.deepEqual(longLineRes.sessions.map((s) => s.sessionId), [sidLongLine], 'Valid 350KB line crossing 512KB must NOT fail bomb guard');
    assert.ok(longLineBytes < 1024 * 1024, `Valid 350KB crossing line must stop after closing newline (got ${longLineBytes} bytes)`);

    // 4E. ~20MB valid compressed .jsonl.zst: discoverable in list & soft-archivable, while detail enforces 16MB -> 404
    const large20Sessions = join(root, 'sessions-20mb');
    const sid20Mb = '019c0000-4444-7000-8000-000000000007';
    const head20Lines = [
      { timestamp: '2026-12-01T04:00:00Z', type: 'session_meta', payload: { id: sid20Mb, cwd: repo, source: 'cli' } },
      { timestamp: '2026-12-01T04:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.4-codex' } },
      { timestamp: '2026-12-01T04:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '20MB compressed session' }] } },
    ];
    for (let i = 0; i < 200; i += 1) {
      head20Lines.push({
        timestamp: '2026-12-01T04:00:03Z',
        type: 'event_msg',
        payload: { type: 'agent_reasoning', text: `hdr-pad-${i}-${'X'.repeat(64)}` },
      });
    }
    const head20Buf = Buffer.from(`${head20Lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    const rndPayload = randomBytes(20 * 1024 * 1024);
    const info20Mb = writeZstRollout(
      large20Sessions,
      join('2026', '12', '01'),
      `rollout-2026-12-01T04-00-00-${sid20Mb}.jsonl.zst`,
      Buffer.concat([head20Buf, rndPayload]),
      { level: -5 },
    );
    assert.ok(info20Mb.compressedBytes > 16 * 1024 * 1024 && info20Mb.compressedBytes < 256 * 1024 * 1024);

    resetExternalCodexSessionsCache();
    const res20List = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: large20Sessions,
      forceRefresh: true,
    });
    assert.deepEqual(res20List.sessions.map((s) => s.sessionId), [sid20Mb], '~20MB compressed .jsonl.zst must be discovered in list');
    assert.equal(res20List.sessions[0].title, '20MB compressed session');

    // Detail must still enforce 16MB compressed cap -> 404
    const detail20Sync = loadExternalCodexSessionDetail({
      sessionId: sid20Mb,
      repoRoot: repo,
      sessionsDir: large20Sessions,
    });
    assert.equal(detail20Sync.ok, false);
    assert.equal(detail20Sync.statusCode, 404);

    const detail20Async = await loadExternalCodexSessionDetailAsync({
      sessionId: sid20Mb,
      repoRoot: repo,
      sessionsDir: large20Sessions,
    });
    assert.equal(detail20Async.ok, false);
    assert.equal(detail20Async.statusCode, 404);

    // Soft-archive via storeMod using isolated geminiDir/appDataDir/stateDir
    const appDataDir = join(root, 'appdata');
    const isolatedStateDir = join(appDataDir, 'apt');
    mkdirSync(isolatedStateDir, { recursive: true });
    const normRepo = normalizePathForProjectMatch(repo).norm;
    const db = openStoreDb(isolatedStateDir);
    try {
      writeRegistrySnapshotToDb(
        db,
        {
          coordinators: {
            [normRepo]: {
              coordinatorId: 'coord-20mb',
              conversationId: 'coord-20mb',
              key: normRepo,
              workspacePath: repo,
              repoRoot: repo,
              scopeKey: normRepo,
            },
          },
          threads: {},
        },
        { countPerf: false },
      );
    } finally {
      closeStoreDb(isolatedStateDir);
    }
    const prevGeminiDir = process.env.ANTIGRAVITY_GEMINI_DIR;
    const prevAppDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
    try {
      process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
      process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
      const archRes = await storeMod.archiveExternalCodexSessionsAsync({
        sessionId: sid20Mb,
        workspacePath: repo,
        coordinatorId: 'coord-20mb',
        sessionsDir: large20Sessions,
        stateDir: isolatedStateDir,
      });
      assert.equal(archRes.ok, true, '~20MB valid compressed .jsonl.zst must be soft-archivable');
      assert.deepEqual(archRes.archivedIds, [sid20Mb]);
    } finally {
      closeStoreDb(isolatedStateDir);
      if (prevGeminiDir === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
      else process.env.ANTIGRAVITY_GEMINI_DIR = prevGeminiDir;
      if (prevAppDataDir === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppDataDir;
    }
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #50 T5 (thr-358 P2): small .jsonl.zst without trailing newline matches sync 1:1 in async summary scan', async () => {
  resetExternalCodexSessionsCache();
  const root = makeTestTempDir('pt-issue50-t5-');
  try {
    const repo = join(root, 'repo');
    const foreignRepo = join(root, 'foreign-repo');
    const sessionsRoot = join(root, 'sessions');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(foreignRepo, '.git'), { recursive: true });

    const sidSingleNoNl = '019c0000-5555-7000-8000-000000000001';
    const sidMultiNoNl = '019c0000-5555-7000-8000-000000000002';
    const sidForeignNoNl = '019c0000-5555-7000-8000-000000000003';

    // 1. Single-line .jsonl.zst with NO trailing '\n'
    const singleBuf = Buffer.from(
      JSON.stringify({
        timestamp: '2026-12-01T10:00:00Z',
        type: 'session_meta',
        payload: { id: sidSingleNoNl, cwd: repo, source: 'cli', git: { branch: 'feat/single-no-nl' } },
      }),
      'utf8',
    );
    writeZstRollout(sessionsRoot, join('2026', '12', '01'), `rollout-2026-12-01T10-00-00-${sidSingleNoNl}.jsonl.zst`, singleBuf);

    // 2. Multi-line .jsonl.zst where last line has NO trailing '\n'
    const multiBuf = Buffer.from(
      [
        JSON.stringify({ timestamp: '2026-12-01T11:00:00Z', type: 'session_meta', payload: { id: sidMultiNoNl, cwd: repo, source: 'vscode' } }),
        JSON.stringify({ timestamp: '2026-12-01T11:00:01Z', type: 'turn_context', payload: { model: 'gpt-5.4-codex' } }),
        JSON.stringify({ timestamp: '2026-12-01T11:22:33Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Final line missing trailing newline' }] } }),
      ].join('\n'),
      'utf8',
    );
    writeZstRollout(sessionsRoot, join('2026', '12', '01'), `rollout-2026-12-01T11-00-00-${sidMultiNoNl}.jsonl.zst`, multiBuf);

    // 3. Foreign single-line .jsonl.zst with NO trailing '\n'
    const foreignBuf = Buffer.from(
      JSON.stringify({ timestamp: '2026-12-01T12:00:00Z', type: 'session_meta', payload: { id: sidForeignNoNl, cwd: foreignRepo } }),
      'utf8',
    );
    writeZstRollout(sessionsRoot, join('2026', '12', '01'), `rollout-2026-12-01T12-00-00-${sidForeignNoNl}.jsonl.zst`, foreignBuf);

    resetExternalCodexSessionsCache();
    const syncRes = discoverExternalCodexSessions({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      forceRefresh: true,
    });

    resetExternalCodexSessionsCache();
    const asyncRes = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      forceRefresh: true,
    });

    assert.equal(syncRes.sessions.length, 2);
    assert.deepEqual(asyncRes.sessions, syncRes.sessions, 'Async summary scan of .jsonl.zst without trailing newline must match sync 1:1');
    const multiSess = asyncRes.sessions.find((s) => s.sessionId === sidMultiNoNl);
    assert.equal(multiSess?.title, 'Final line missing trailing newline');
    assert.equal(multiSess?.updatedAt, '2026-12-01T11:22:33Z');
    const singleSess = asyncRes.sessions.find((s) => s.sessionId === sidSingleNoNl);
    assert.equal(singleSess?.branch, 'feat/single-no-nl');
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #50 T6: dirScanInFlight single-flight coalescing (false + true) & serial forceRefresh re-scan, plus frontend VM ext-retry refresh=0 vs btn refresh=1', async () => {
  resetExternalCodexSessionsCache();
  const root = makeTestTempDir('pt-issue50-t6-');
  try {
    const repo = join(root, 'repo');
    const sessionsRoot = join(root, 'sessions');
    mkdirSync(join(repo, '.git'), { recursive: true });
    for (let i = 0; i < 64; i += 1) {
      const sid = `019c0000-6666-7000-8000-${String(i + 1).padStart(12, '0')}`;
      writeZstRollout(sessionsRoot, join('2026', '12', String((i % 28) + 1).padStart(2, '0')), `rollout-2026-12-01T00-00-${String(i % 60).padStart(2, '0')}-${sid}.jsonl.zst`, [
        { timestamp: '2026-12-01T00:00:00Z', type: 'session_meta', payload: { id: sid, cwd: repo, source: 'cli' } },
        { timestamp: '2026-12-01T00:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Coalesce ${i}` }] } },
      ]);
    }

    // 6A. Concurrent forceRefresh:false + forceRefresh:true with same scopeSig must coalesce (walkCount + 1)
    const walkStart = getExternalCodexSessionCacheStats().walkCount;
    const [resA, resB] = await Promise.all([
      discoverExternalCodexSessionsAsync({ repoRoot: repo, sessionsDir: sessionsRoot, forceRefresh: false }),
      discoverExternalCodexSessionsAsync({ repoRoot: repo, sessionsDir: sessionsRoot, forceRefresh: true }),
    ]);
    assert.equal(resA.sessions.length, 64);
    assert.equal(resB.sessions.length, 64);
    assert.equal(
      getExternalCodexSessionCacheStats().walkCount,
      walkStart + 1,
      'Concurrent forceRefresh:false and forceRefresh:true must coalesce via dirScanInFlight',
    );

    // Shallow copy isolation across coalesced responses
    resA.sessions[0].title = 'MUTATED';
    assert.notEqual(resB.sessions[0].title, 'MUTATED');

    // Reverse order: concurrent forceRefresh:true then forceRefresh:false
    resetExternalCodexSessionsCache();
    const walkStart2 = getExternalCodexSessionCacheStats().walkCount;
    const [resC, resD] = await Promise.all([
      discoverExternalCodexSessionsAsync({ repoRoot: repo, sessionsDir: sessionsRoot, forceRefresh: true }),
      discoverExternalCodexSessionsAsync({ repoRoot: repo, sessionsDir: sessionsRoot, forceRefresh: false }),
    ]);
    assert.equal(resC.sessions.length, 64);
    assert.equal(resD.sessions.length, 64);
    assert.equal(getExternalCodexSessionCacheStats().walkCount, walkStart2 + 1);

    // Serial forceRefresh:true AFTER in-flight settles MUST re-scan normally
    const resSerial = await discoverExternalCodexSessionsAsync({
      repoRoot: repo,
      sessionsDir: sessionsRoot,
      forceRefresh: true,
    });
    assert.equal(resSerial.sessions.length, 64);
    assert.equal(
      getExternalCodexSessionCacheStats().walkCount,
      walkStart2 + 2,
      'Serial forceRefresh:true after in-flight finishes must run a fresh scan',
    );

    // 6B. Frontend VM check: timeout -> ext-retry sends refresh=0 & sets externalCodexExpanded=true; #btn-ext-codex-refresh sends refresh=1
    const appJs = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');
    const i18nStart = appJs.indexOf('const I18N = {');
    const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);

    const elements = new Map();
    const getEl = (id) => {
      if (!elements.has(id)) {
        elements.set(id, makeFakeElement(id, id.startsWith('btn-') ? 'BUTTON' : 'DIV'));
      }
      return elements.get(id);
    };
    const extSectionEl = getEl('external-codex-section');
    const wireBtn = (bid, actionName = '') => {
      const btn = getEl(bid);
      if (actionName) btn.dataset.action = actionName;
      btn.closest = (sel) => {
        if (sel === `#${bid}`) return btn;
        if (actionName && (sel === `button[data-action="${actionName}"]` || sel === 'button[data-action]')) return btn;
        return null;
      };
      const origDispatch = btn.dispatchEvent;
      btn.dispatchEvent = (evObj) => {
        origDispatch(evObj);
        extSectionEl.dispatchEvent({
          ...(typeof evObj === 'object' ? evObj : {}),
          type: typeof evObj === 'string' ? evObj : evObj?.type || 'click',
          target: btn,
          stopPropagation() {},
          preventDefault() {},
        });
      };
    };
    wireBtn('btn-ext-codex-toggle', '');
    wireBtn('btn-ext-codex-refresh', '');
    wireBtn('btn-ext-codex-retry', 'ext-retry');

    let extHtml = '';
    Object.defineProperty(extSectionEl, 'innerHTML', {
      get: () => extHtml,
      set: (v) => { extHtml = String(v ?? ''); },
    });
    extSectionEl.querySelector = (sel) => {
      if (sel === '#btn-ext-codex-toggle' && extHtml.includes('id="btn-ext-codex-toggle"')) return getEl('btn-ext-codex-toggle');
      if (sel === '#btn-ext-codex-refresh' && extHtml.includes('id="btn-ext-codex-refresh"')) return getEl('btn-ext-codex-refresh');
      if (sel === 'button[data-action="ext-retry"]' && extHtml.includes('data-action="ext-retry"')) return getEl('btn-ext-codex-retry');
      return null;
    };

    let shouldFailTimeout = true;
    const requestedUrls = [];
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
      esc: (s) => String(s ?? ''),
      fmtRel: () => 'now',
      relTime: () => 'just now',
      applyLocale: () => {},
      inspectServerInfo: () => {},
      buildScopePayload: (extra = {}) => ({ workspace: '/repo', coordinatorId: 'coord-1', ...extra }),
      fetchJsonWithTimeout: async (url) => {
        requestedUrls.push(url);
        if (shouldFailTimeout) {
          const err = new Error('Request timed out after 10000ms');
          err.code = 'timeout';
          throw err;
        }
        return {
          data: {
            ok: true,
            scoped: true,
            scopeKey: '/repo',
            locale: 'en',
            sessions: [],
          },
        };
      },
    };

    vm.runInNewContext(
      `
      ${appJs.slice(i18nStart, i18nEnd)}
      const EXPECTED_SERVER_API_REVISION = 24;
      const API_READ_TIMEOUT_MS = 10000;
      const EXTERNAL_CODEX_PAGE_SIZE = 40;
      const EXTERNAL_CODEX_REFRESH_DEBOUNCE_MS = 800;
      const ICONS = { chevronRight: '<svg/>', refresh: '<svg/>', folder: '<svg/>', copy: '<svg/>' };
      let curLocale = 'en';
      const L = () => I18N[curLocale] || I18N.en;
      const elExternalCodexSection = document.getElementById('external-codex-section');
      let serverCapabilities = new Set(['codex_engine', 'external_codex_sessions']);
      let lastSnap = {
        scopeKey: '/repo',
        scopeKind: 'workspace',
        workspacePath: '/repo',
        threads: [],
        serverInfo: { apiRevision: 24, capabilities: ['codex_engine', 'external_codex_sessions'] },
      };
      let scopeEpoch = 1;
      let externalCodexExpanded = false;
      let externalCodexLoading = false;
      let externalCodexLoaded = false;
      let externalCodexError = '';
      let externalCodexSessions = [];
      let externalCodexScopeKey = '';
      let externalCodexReqSeq = 0;
      let externalCodexAbortController = null;
      let externalCodexRefreshLastAt = 0;
      let externalCodexInFlightPromise = null;
      let externalCodexInFlightForce = false;
      let externalCodexInFlightIncludeArchived = false;
      let externalCodexInFlightScopeKey = '';
      let externalCodexInFlightEpoch = -1;
      let externalCodexVisibleLimit = 40;
      let lastExternalCodexRenderKey = '';

      ${extractBalancedFn(appJs, 'supportsExternalCodexSessions')}
      ${extractBalancedFn(appJs, 'renderExternalCodexCard')}
      ${extractBalancedFn(appJs, 'renderExternalCodexSection')}
      ${extractBalancedFn(appJs, 'loadExternalCodexSessions')}

      this.api = {
        renderExternalCodexSection,
        setExpanded: (v) => { externalCodexExpanded = Boolean(v); },
        getState: () => ({ externalCodexExpanded, externalCodexError, externalCodexLoaded }),
      };
      `,
      vmCtx,
    );

    vmCtx.api.renderExternalCodexSection();
    // 1. Expand -> times out -> shows error + ext-retry button
    getEl('btn-ext-codex-toggle').dispatchEvent('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(vmCtx.api.getState().externalCodexError.includes('timed out'));
    assert.ok(extHtml.includes('data-action="ext-retry"'));

    // 2. Click ext-retry even if collapsed -> must set externalCodexExpanded=true & send refresh=0
    vmCtx.api.setExpanded(false);
    shouldFailTimeout = false;
    getEl('btn-ext-codex-retry').dispatchEvent('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(vmCtx.api.getState().externalCodexExpanded, true);
    assert.equal(vmCtx.api.getState().externalCodexLoaded, true);
    const retryUrl = requestedUrls[1] || '';
    assert.ok(retryUrl.includes('refresh=0'), `ext-retry must send refresh=0 (got ${retryUrl})`);
    assert.equal(retryUrl.includes('refresh=1'), false);

    // 3. Click #btn-ext-codex-refresh -> must still send refresh=1
    getEl('btn-ext-codex-refresh').dispatchEvent('click');
    await new Promise((r) => setTimeout(r, 15));
    const refreshUrl = requestedUrls[2] || '';
    assert.ok(refreshUrl.includes('refresh=1'), `#btn-ext-codex-refresh must send refresh=1 (got ${refreshUrl})`);
  } finally {
    removeTestTempDir(root);
  }
});

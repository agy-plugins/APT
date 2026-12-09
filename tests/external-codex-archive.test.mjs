import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import { closeStoreDb, DB_FILENAME, openStoreDb, writeRegistrySnapshotToDb } from '../lib/db.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';
import {
  archiveExternalCodexSessionsInStore,
  archiveExternalSessionsInStore,
  EXTERNAL_CODEX_ARCHIVES_FILENAME,
  getExternalCodexArchivesPath,
  listArchivedExternalCodexSessions,
  listArchivedExternalSessions,
  normalizeArchiveScopeKey,
  readExternalCodexArchives,
  readExternalCodexArchivesFromStore,
  readExternalSessionArchivesFromStore,
  unarchiveExternalCodexSessionsInStore,
} from '../lib/engines/codex-external-archives.mjs';
import * as extSessionsMod from '../lib/engines/codex-external-sessions.mjs';
import * as storeMod from '../lib/store.mjs';
import {
  getExternalCodexSessionCacheStats,
  loadExternalCodexSessionDetail,
  normalizePathForProjectMatch,
  resetExternalCodexSessionsCache,
} from '../lib/engines/codex-external-sessions.mjs';
import {
  archiveExternalCodexSessions,
  getExternalCodexSessionDetail,
  listExternalCodexSessions,
  unarchiveExternalCodexSessions,
} from '../lib/store.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function writeRollout(sessionsRoot, relDateDir, filename, lines) {
  const dir = join(sessionsRoot, relDateDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, filename);
  const body = `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`;
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

function writeZstRollout(sessionsRoot, relDateDir, filename, lines) {
  const dir = join(sessionsRoot, relDateDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, filename);
  const body = Buffer.from(`${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`, 'utf8');
  writeFileSync(filePath, zlib.zstdCompressSync(body));
  return filePath;
}

function snapshotTreeDigests(rootDir) {
  const out = {};
  if (!existsSync(rootDir)) return out;
  const walk = (dir, relBase) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const ent of entries) {
      const full = join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        const buf = readFileSync(full);
        const st = statSync(full);
        out[rel] = {
          size: st.size,
          mtimeMs: st.mtimeMs,
          sha256: createHash('sha256').update(buf).digest('hex'),
        };
      }
    }
  };
  walk(rootDir, '');
  return out;
}

test('Issue #36 Part 1 static contracts: rev 19, external_codex_archive capability, POST-only write routes, drift watch, zero execFileSync/child_process/auth.json/U+00B7, strict LF', () => {
  const archivesSrc = readFileSync(
    join(REPO_ROOT, 'lib', 'engines', 'codex-external-archives.mjs'),
    'utf8',
  );
  const sessionsSrc = readFileSync(
    join(REPO_ROOT, 'lib', 'engines', 'codex-external-sessions.mjs'),
    'utf8',
  );
  const storeSrc = readFileSync(join(REPO_ROOT, 'lib', 'store.mjs'), 'utf8');
  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs'), 'utf8');
  const appSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');
  const selfSrc = readFileSync(new URL(import.meta.url), 'utf8');

  assert.equal(
    DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/codex-external-archives.mjs'),
    true,
    'DEFAULT_DRIFT_WATCH_FILES must monitor lib/engines/codex-external-archives.mjs',
  );
  assert.equal(
    DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/codex-external-sessions.mjs'),
    true,
    'DEFAULT_DRIFT_WATCH_FILES must monitor lib/engines/codex-external-sessions.mjs',
  );

  for (const [label, src] of [
    ['codex-external-archives.mjs', archivesSrc],
    ['codex-external-sessions.mjs', sessionsSrc],
  ]) {
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    assert.doesNotMatch(codeOnly, /\bchild_process\b/, `${label} must not import child_process`);
    assert.doesNotMatch(
      codeOnly,
      /\b(?:execSync|execFileSync|spawnSync|spawn|execFile)\b/,
      `${label} must not spawn processes`,
    );
    assert.doesNotMatch(codeOnly, /auth\.json/, `${label} must never reference auth.json`);
  }

  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/, 'main.mjs must never use execFileSync');
  assert.match(mainSrc, /const SERVER_API_REVISION = 35;/);
  assert.match(mainSrc, /'external_codex_archive'/);
  assert.match(
    mainSrc,
    /app\.api\(\s*['"]\/api\/external_codex_archive['"]\s*,\s*handleExternalCodexArchive\s*,\s*['"]POST['"]\s*\)/,
  );
  assert.match(
    mainSrc,
    /app\.api\(\s*['"]\/api\/external_codex_unarchive['"]\s*,\s*handleExternalCodexUnarchive\s*,\s*['"]POST['"]\s*\)/,
  );
  assert.doesNotMatch(mainSrc, /\/api\/external_codex_archive_get/);
  assert.doesNotMatch(mainSrc, /\/api\/external_codex_unarchive_get/);
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 35;/);

  for (const [label, src] of [
    ['codex-external-archives.mjs', archivesSrc],
    ['codex-external-sessions.mjs', sessionsSrc],
    ['store.mjs', storeSrc],
    ['main.mjs', mainSrc],
    ['app.js', appSrc],
    ['external-codex-archive.test.mjs', selfSrc],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${label} must not contain U+00B7 middle dot`);
    if (label.endsWith('.mjs')) {
      assert.equal(src.includes('\r'), false, `${label} must use strict LF line endings`);
    }
  }
});

test('Issue #36 APT soft-archive store: atomic persistence, scope isolation, idempotency, corrupt recovery, and symlink rejection', () => {
  const root = makeTestTempDir('pt-ext-arch-store-');
  try {
    const stateDir = join(root, 'state-apt');
    const scopeA = join(root, 'repo-a');
    const scopeB = join(root, 'repo-b');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(scopeA, { recursive: true });
    mkdirSync(scopeB, { recursive: true });

    assert.equal(normalizeArchiveScopeKey('*'), '');
    assert.equal(normalizeArchiveScopeKey('__global__'), '');
    assert.equal(normalizeArchiveScopeKey('__proto__'), '');
    assert.equal(normalizeArchiveScopeKey('constructor'), '');
    assert.equal(normalizeArchiveScopeKey('prototype'), '');
    assert.equal(normalizeArchiveScopeKey('project:abc'), '');
    assert.equal(normalizeArchiveScopeKey('conv:123'), '');
    assert.equal(normalizeArchiveScopeKey('file://'), '');
    assert.equal(normalizeArchiveScopeKey('file:///'), '');
    assert.equal(normalizeArchiveScopeKey('file://localhost'), '');
    assert.equal(normalizeArchiveScopeKey('file://localhost/'), '');
    assert.equal(normalizeArchiveScopeKey('file:relative/path'), '');
    assert.equal(normalizeArchiveScopeKey('file://relative/path'), '');
    assert.equal(normalizeArchiveScopeKey('file:///tmp/100%ZZ/repo'), '');
    assert.equal(normalizeArchiveScopeKey('file:///tmp/repo%00evil'), '');
    assert.equal(
      normalizeArchiveScopeKey('file:///c%3A/Users/dev/repo-a/'),
      normalizeArchiveScopeKey('C:\\Users\\dev\\repo-a'),
    );
    assert.equal(
      normalizeArchiveScopeKey('file:///tmp/repo-a/'),
      normalizeArchiveScopeKey('/tmp/repo-a'),
    );
    assert.equal(
      normalizeArchiveScopeKey('file://localhost/tmp/repo-a/'),
      normalizeArchiveScopeKey('/tmp/repo-a'),
    );
    assert.ok(normalizeArchiveScopeKey(scopeA));

    assert.equal(
      getExternalCodexArchivesPath({ stateDir }),
      join(stateDir, EXTERNAL_CODEX_ARCHIVES_FILENAME),
    );

    const sid1 = '019a0000-1111-7000-8000-000000000101';
    const sid2 = '019a0000-1111-7000-8000-000000000102';
    const sidB = '019a0000-1111-7000-8000-000000000103';

    const firstWrite = archiveExternalCodexSessionsInStore({
      scopeKey: scopeA,
      stateDir,
      nowFn: () => '2026-11-30T01:00:00.000Z',
      entries: [
        {
          sessionId: sid1,
          title: 'First A',
          cwd: scopeA,
          branch: 'main',
          model: 'gpt-5.4',
          matchedVia: 'repo',
          updatedAt: '2026-11-30T00:30:00.000Z',
          fileSize: 512,
        },
      ],
    });
    assert.deepEqual(firstWrite.archivedIds, [sid1]);
    assert.deepEqual(firstWrite.newlyArchivedIds, [sid1]);
    assert.deepEqual(firstWrite.alreadyArchivedIds, []);
    assert.equal(firstWrite.archivedCount, 1);
    assert.equal(existsSync(join(stateDir, DB_FILENAME)), true);

    // Idempotent repeat archive preserves original archivedAt and adds batch sid2 cleanly
    const secondWrite = archiveExternalCodexSessionsInStore({
      scopeKey: scopeA,
      stateDir,
      nowFn: () => '2026-11-30T02:00:00.000Z',
      entries: [
        { sessionId: sid1, title: 'First A', cwd: scopeA },
        { sessionId: sid2, title: 'Second A', cwd: scopeA, branch: 'feat/x' },
      ],
    });
    assert.deepEqual(secondWrite.archivedIds, [sid1, sid2]);
    assert.deepEqual(secondWrite.newlyArchivedIds, [sid2]);
    assert.deepEqual(secondWrite.alreadyArchivedIds, [sid1]);
    assert.equal(secondWrite.archivedCount, 2);

    const mapA = listArchivedExternalCodexSessions(scopeA, { stateDir });
    assert.equal(mapA.size, 2);
    assert.equal(mapA.get(sid1)?.archivedAt, '2026-11-30T01:00:00.000Z');
    assert.equal(mapA.get(sid2)?.archivedAt, '2026-11-30T02:00:00.000Z');

    // Archive in scopeB remains completely isolated
    archiveExternalCodexSessionsInStore({
      scopeKey: scopeB,
      stateDir,
      nowFn: () => '2026-11-30T03:00:00.000Z',
      entries: [{ sessionId: sidB, title: 'Only B', cwd: scopeB }],
    });
    assert.equal(listArchivedExternalCodexSessions(scopeA, { stateDir }).size, 2);
    assert.equal(listArchivedExternalCodexSessions(scopeB, { stateDir }).size, 1);

    // Unarchive sid1 from scopeA (repeat idempotent)
    const unarch1 = unarchiveExternalCodexSessionsInStore({
      scopeKey: scopeA,
      sessionIds: [sid1],
      stateDir,
    });
    assert.deepEqual(unarch1.newlyUnarchivedIds, [sid1]);
    assert.equal(unarch1.archivedCount, 1);

    const unarchRepeat = unarchiveExternalCodexSessionsInStore({
      scopeKey: scopeA,
      sessionIds: [sid1, sid2],
      stateDir,
    });
    assert.deepEqual(unarchRepeat.newlyUnarchivedIds, [sid2]);
    assert.deepEqual(unarchRepeat.alreadyUnarchivedIds, [sid1]);
    assert.equal(unarchRepeat.archivedCount, 0);
    assert.equal(listArchivedExternalCodexSessions(scopeB, { stateDir }).size, 1);

    // Corrupt legacy JSON tolerance during SQLite migration
    const corruptStateDir = join(root, 'corrupt-state');
    mkdirSync(corruptStateDir, { recursive: true });
    writeFileSync(
      join(corruptStateDir, EXTERNAL_CODEX_ARCHIVES_FILENAME),
      '{corrupted_json_truncated',
      'utf8',
    );
    const recoveredDoc = readExternalCodexArchives({ stateDir: corruptStateDir });
    assert.deepEqual(Object.keys(recoveredDoc.scopes), []);
    const healWrite = archiveExternalCodexSessionsInStore({
      scopeKey: scopeA,
      stateDir: corruptStateDir,
      entries: [{ sessionId: sid1, cwd: scopeA }],
    });
    assert.equal(healWrite.archivedCount, 1);

    // Symlink escape guard on external-codex-archives.json (legacy) & apt.db
    const outsideTarget = join(root, 'outside-target.json');
    writeFileSync(outsideTarget, '{"version":1,"scopes":{}}\n', 'utf8');
    const symStateDir = join(root, 'sym-state');
    mkdirSync(symStateDir, { recursive: true });
    const symLegacyFile = join(symStateDir, EXTERNAL_CODEX_ARCHIVES_FILENAME);
    let linkedLegacy = false;
    try {
      symlinkSync(outsideTarget, symLegacyFile, 'file');
      linkedLegacy = true;
    } catch {
      // Ignore if environment forbids file symlinks without elevated privilege
    }
    if (linkedLegacy) {
      assert.throws(
        () => readExternalCodexArchives({ stateDir: symStateDir }),
        /Unsafe (?:external Codex archive|APT)/,
      );
      assert.throws(
        () =>
          archiveExternalCodexSessionsInStore({
            scopeKey: scopeA,
            stateDir: symStateDir,
            entries: [{ sessionId: sid2, cwd: scopeA }],
          }),
        /Unsafe (?:external Codex archive|APT)/,
      );
    }

    const symDbStateDir = join(root, 'sym-db-state');
    mkdirSync(symDbStateDir, { recursive: true });
    const symDbFile = join(symDbStateDir, DB_FILENAME);
    let linkedDb = false;
    try {
      symlinkSync(outsideTarget, symDbFile, 'file');
      linkedDb = true;
    } catch {
      // Ignore if environment forbids file symlinks without elevated privilege
    }
    if (linkedDb) {
      assert.throws(
        () => readExternalCodexArchives({ stateDir: symDbStateDir }),
        /Unsafe (?:external Codex archive|APT)/,
      );
      assert.throws(
        () =>
          archiveExternalCodexSessionsInStore({
            scopeKey: scopeA,
            stateDir: symDbStateDir,
            entries: [{ sessionId: sid2, cwd: scopeA }],
          }),
        /Unsafe (?:external Codex archive|APT)/,
      );
    }
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #36 index cache & stamp short-circuit: index hit avoids re-walk, stamp unchanged short-circuits, invalidation falls back safely', () => {
  resetExternalCodexSessionsCache();
  const root = makeTestTempDir('pt-ext-idx-');
  try {
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    const sessionsRoot = join(root, 'codex-home', 'sessions');
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(join(repoB, '.git'), { recursive: true });

    const sidA = '019a0000-2222-7000-8000-000000000201';
    const sidB = '019a0000-2222-7000-8000-000000000202';

    const fileA = writeRollout(
      sessionsRoot,
      join('2026', '11', '28'),
      `rollout-2026-11-28T10-00-00-${sidA}.jsonl`,
      [
        { timestamp: '2026-11-28T10:00:00Z', type: 'session_meta', payload: { id: sidA, cwd: repoA } },
        {
          timestamp: '2026-11-28T10:00:02Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Initial prompt A' }] },
        },
        {
          timestamp: '2026-11-28T10:00:05Z',
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Initial reply A' }] },
        },
      ],
    );
    writeRollout(
      sessionsRoot,
      join('2026', '11', '28'),
      `rollout-2026-11-28T11-00-00-${sidB}.jsonl`,
      [
        { timestamp: '2026-11-28T11:00:00Z', type: 'session_meta', payload: { id: sidB, cwd: repoB } },
        {
          timestamp: '2026-11-28T11:00:02Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Foreign repo B' }] },
        },
      ],
    );

    // 1. Cold load -> 1 walk, populates index
    const first = loadExternalCodexSessionDetail({
      sessionId: sidA,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
    });
    assert.equal(first.ok, true);
    assert.equal(first.unchanged, false);
    assert.equal(first.indexHit, false);
    assert.ok(first.stamp);
    assert.equal(first.items.length, 2);
    assert.equal(getExternalCodexSessionCacheStats().walkCount, 1);

    // 2. Repeat load without stamp -> index hit, zero additional walks!
    const second = loadExternalCodexSessionDetail({
      sessionId: sidA,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
    });
    assert.equal(second.ok, true);
    assert.equal(second.unchanged, false);
    assert.equal(second.indexHit, true);
    assert.equal(second.stamp, first.stamp);
    assert.equal(getExternalCodexSessionCacheStats().walkCount, 1);

    // 3. Repeat load WITH matching stamp -> short-circuits with unchanged: true and zero items!
    const third = loadExternalCodexSessionDetail({
      sessionId: sidA,
      clientStamp: first.stamp,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
    });
    assert.equal(third.ok, true);
    assert.equal(third.unchanged, true);
    assert.equal(third.indexHit, true);
    assert.equal(third.stamp, first.stamp);
    assert.equal('items' in third, false);
    assert.equal(getExternalCodexSessionCacheStats().walkCount, 1);

    // 4. Cross-project session with any stamp MUST fail-closed 403 (never short-circuit!)
    const crossWithStamp = loadExternalCodexSessionDetail({
      sessionId: sidB,
      clientStamp: first.stamp,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
    });
    assert.equal(crossWithStamp.ok, false);
    assert.equal(crossWithStamp.statusCode, 403);
    assert.equal(crossWithStamp.errorCode, 'forbidden_cross_project');

    // 5. Modify file -> stale stamp returns full updated detail, index still hits
    writeRollout(
      sessionsRoot,
      join('2026', '11', '28'),
      `rollout-2026-11-28T10-00-00-${sidA}.jsonl`,
      [
        { timestamp: '2026-11-28T10:00:00Z', type: 'session_meta', payload: { id: sidA, cwd: repoA } },
        {
          timestamp: '2026-11-28T10:00:02Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Initial prompt A' }] },
        },
        {
          timestamp: '2026-11-28T10:00:05Z',
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Updated reply A!' }] },
        },
      ],
    );
    const future = new Date(Date.now() + 3000);
    utimesSync(fileA, future, future);
    const afterEdit = loadExternalCodexSessionDetail({
      sessionId: sidA,
      clientStamp: first.stamp,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
    });
    assert.equal(afterEdit.ok, true);
    assert.equal(afterEdit.unchanged, false);
    assert.equal(afterEdit.indexHit, true);
    assert.notEqual(afterEdit.stamp, first.stamp);
    assert.equal(afterEdit.items[1].text, 'Updated reply A!');

    // 6. Index invalidation fallback: create older/moved file in another date dir, delete indexed file -> falls back to walk!
    const movedFile = writeRollout(
      sessionsRoot,
      join('2026', '11', '29'),
      `rollout-2026-11-29T10-00-00-${sidA}.jsonl`,
      [
        { timestamp: '2026-11-29T10:00:00Z', type: 'session_meta', payload: { id: sidA, cwd: repoA } },
        {
          timestamp: '2026-11-29T10:00:02Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Moved prompt A' }] },
        },
      ],
    );
    assert.ok(existsSync(movedFile));
    unlinkSync(fileA);
    const walkCountBeforeFallback = getExternalCodexSessionCacheStats().walkCount;
    const fallbackRes = loadExternalCodexSessionDetail({
      sessionId: sidA,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.indexHit, false);
    assert.equal(fallbackRes.items[0].text, 'Moved prompt A');
    assert.equal(getExternalCodexSessionCacheStats().walkCount, walkCountBeforeFallback + 1);

    // Next call hits the refreshed index again
    const reindexedRes = loadExternalCodexSessionDetail({
      sessionId: sidA,
      clientStamp: fallbackRes.stamp,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
    });
    assert.equal(reindexedRes.ok, true);
    assert.equal(reindexedRes.unchanged, true);
    assert.equal(reindexedRes.indexHit, true);
    assert.equal(getExternalCodexSessionCacheStats().walkCount, walkCountBeforeFallback + 1);
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #36 Sidecar rev 19 routes & store E2E: archive/unarchive, view filtering, stamp short-circuit, fail-closed security, zero ~/.codex mutation & managed isolation', async () => {
  const tempRoot = makeTestTempDir('pt-ext-arch-e2e-');
  try {
    const geminiDir = join(tempRoot, 'gemini');
    const appDataDir = join(tempRoot, 'appdata');
    const stateDir = join(appDataDir, 'apt');
    const codexHome = join(tempRoot, 'codex-home');
    const sessionsRoot = join(codexHome, 'sessions');
    const repoA = join(tempRoot, 'repo-a');
    const repoB = join(tempRoot, 'repo-b');
    mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', 'coord-a'), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(join(repoB, '.git'), { recursive: true });

    // Seed sensitive / native Codex files that MUST remain 100% untouched byte-for-byte
    mkdirSync(sessionsRoot, { recursive: true });
    writeFileSync(
      join(codexHome, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: ['sk', 'trap', 'do', 'not', 'read'].join('-') }),
      'utf8',
    );
    writeFileSync(join(codexHome, 'state_5.sqlite'), 'SQLITE-SENTINEL-DO-NOT-MODIFY', 'utf8');
    writeFileSync(join(codexHome, 'session_index.jsonl'), '{"id":"keep-untouched"}\n', 'utf8');

    const managedSid = '019a0000-3333-7000-8000-000000000301';
    const extA1 = '019a0000-3333-7000-8000-000000000302';
    const extA2 = '019a0000-3333-7000-8000-000000000303';
    const extA3 = '019a0000-3333-7000-8000-000000000304';
    const extB1 = '019a0000-3333-7000-8000-000000000305';

    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T01-00-00-${managedSid}.jsonl`, [
      { timestamp: '2026-11-29T01:00:00Z', type: 'session_meta', payload: { id: managedSid, cwd: repoA } },
      { timestamp: '2026-11-29T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Managed thread thr-001' }] } },
    ]);
    const fileA1 = writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T02-00-00-${extA1}.jsonl`, [
      { timestamp: '2026-11-29T02:00:00Z', type: 'session_meta', payload: { id: extA1, cwd: repoA, git: { branch: 'feat/one' } } },
      { timestamp: '2026-11-29T02:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'External A1' }] } },
    ]);
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T03-00-00-${extA2}.jsonl`, [
      { timestamp: '2026-11-29T03:00:00Z', type: 'session_meta', payload: { id: extA2, cwd: repoA, git: { branch: 'feat/two' } } },
      { timestamp: '2026-11-29T03:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'External A2' }] } },
    ]);
    writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T04-00-00-${extA3}.jsonl`, [
      { timestamp: '2026-11-29T04:00:00Z', type: 'session_meta', payload: { id: extA3, cwd: repoA, git: { branch: 'feat/three' } } },
      { timestamp: '2026-11-29T04:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'External A3' }] } },
    ]);
    const fileB1 = writeRollout(sessionsRoot, join('2026', '11', '29'), `rollout-2026-11-29T05-00-00-${extB1}.jsonl`, [
      { timestamp: '2026-11-29T05:00:00Z', type: 'session_meta', payload: { id: extB1, cwd: repoB, git: { branch: 'main' } } },
      { timestamp: '2026-11-29T05:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'External B1' }] } },
    ]);

    const normRepoA = normalizePathForProjectMatch(repoA).norm;
    const normRepoB = normalizePathForProjectMatch(repoB).norm;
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
              archived: false,
              codex: { sessionId: managedSid },
              createdAt: '2026-11-29T01:00:00Z',
            },
          },
        },
        { countPerf: false },
      );
    } finally {
      closeStoreDb(stateDir);
    }

    const beforeCodexDigest = snapshotTreeDigests(codexHome);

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
import { unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loader)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);
const routes = globalThis.__PT_ROUTES || [];
const stateRoute = routes.find((r) => r.path === '/api/state' && r.method === 'GET');
const listRoute = routes.find((r) => r.path === '/api/external_codex_sessions' && r.method === 'GET');
const detailRoute = routes.find((r) => r.path === '/api/external_codex_session_detail' && r.method === 'GET');
const archPostRoutes = routes.filter((r) => r.path === '/api/external_codex_archive');
const unarchPostRoutes = routes.filter((r) => r.path === '/api/external_codex_unarchive');
const archRoute = archPostRoutes.find((r) => r.method === 'POST');
const unarchRoute = unarchPostRoutes.find((r) => r.method === 'POST');

const scopeA = { workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a' };
const scopeB = { workspace: ${JSON.stringify(repoB)}, coordinatorId: 'coord-b' };

const initList = await listRoute.handler({ ...scopeA, refresh: '1' });

// Single archive extA1 + idempotent repeat
const archOne = await archRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(extA1)} });
const archOneRepeat = await archRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(extA1)} });

// List active vs archived vs all vs includeArchived + pagination
const listActiveAfter1 = await listRoute.handler({ ...scopeA });
const listArchivedAfter1 = await listRoute.handler({ ...scopeA, view: 'archived' });
const listIncludeArchAfter1 = await listRoute.handler({ ...scopeA, includeArchived: '1' });

// Detail shows archived=true, stamp matches, and subsequent stamp query short-circuits
const detailA1 = await detailRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(extA1)} });
const detailA1Stamp = await detailRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(extA1)}, stamp: detailA1.stamp });

// Batch archive extA2 + extA3
const archBatch = await archRoute.handler({ ...scopeA, sessionIds: [${JSON.stringify(extA2)}, ${JSON.stringify(extA3)}] });
const listAllPaged = await listRoute.handler({ ...scopeA, view: 'all', offset: '1', limit: '2' });

// Security rejections (must all fail-closed without mutating archive state)
const denyWildcard = await archRoute.handler({ workspaceKey: '*', sessionId: ${JSON.stringify(extA1)} });
const denyUnscoped = await archRoute.handler({ sessionId: ${JSON.stringify(extA1)} });
const denyRetired = await archRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-retired-a', sessionId: ${JSON.stringify(extA1)} });
const denyRetiredConv = await archRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a', conversationId: 'coord-retired-a', sessionId: ${JSON.stringify(extA1)} });
const denyCrossArch = await archRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(extB1)} });
const denyManagedArch = await archRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(managedSid)} });
const denyBadFlag = await archRoute.handler({ ...scopeA, sessionId: '--dangerously-bypass-approvals-and-sandbox' });
const denyBadBatch = await archRoute.handler({ ...scopeA, sessionIds: [${JSON.stringify(extA1)}, '../escape'] });
const denyMissing = await archRoute.handler({ ...scopeA, sessionId: '019a0000-9999-7000-8000-999999999999' });

// Unarchive extA2, then archive in scopeB and check cross-scope unarchive isolation
const unarchA2 = await unarchRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(extA2)} });
const archB1 = await archRoute.handler({ ...scopeB, sessionId: ${JSON.stringify(extB1)} });
const denyCrossUnarchDisk = await unarchRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(extB1)} });
const denyCrossUnarchNoDisk = await unarchRoute.handler({ ...scopeA, sessionId: '019a0000-9999-7000-8000-999999999999' });
const denyManagedUnarch = await unarchRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(managedSid)} });
const denyRetiredUnarch = await unarchRoute.handler({ workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-retired-a', sessionId: ${JSON.stringify(extA1)} });

// Verify detail of A2 reflects archived: false even when passing prior stamp
const detailA2 = await detailRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(extA2)} });

// Check /api/state isolation: managed archivedCount remains 0 while external archivedCount > 0
const stateRes = await stateRoute.handler({ ...scopeA, compact: '1' });

// Mixed valid + cross-project batch archive MUST fail atomically without mutating extA2
const denyMixedBatch = await archRoute.handler({ ...scopeA, sessionIds: [${JSON.stringify(extA2)}, ${JSON.stringify(extB1)}] });
const listActiveAfterMixed = await listRoute.handler({ ...scopeA });

// Unarchive remaining A1 + A3 in batch
const unarchBatch = await unarchRoute.handler({ ...scopeA, sessionIds: [${JSON.stringify(extA1)}, ${JSON.stringify(extA3)}] });
const listAfterClean = await listRoute.handler({ ...scopeA });

process.stdout.write(JSON.stringify({
  archMethods: archPostRoutes.map((r) => r.method),
  unarchMethods: unarchPostRoutes.map((r) => r.method),
  initList,
  archOne,
  archOneRepeat,
  listActiveAfter1,
  listArchivedAfter1,
  listIncludeArchAfter1,
  detailA1,
  detailA1Stamp,
  archBatch,
  listAllPaged,
  denyWildcard,
  denyUnscoped,
  denyRetired,
  denyRetiredConv,
  denyCrossArch,
  denyManagedArch,
  denyBadFlag,
  denyBadBatch,
  denyMissing,
  unarchA2,
  archB1,
  denyCrossUnarchDisk,
  denyCrossUnarchNoDisk,
  denyManagedUnarch,
  denyRetiredUnarch,
  detailA2,
  stateRes,
  denyMixedBatch,
  listActiveAfterMixed,
  unarchBatch,
  listAfterClean,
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

    // 1. POST-only method checks & rev 23 capabilities
    assert.deepEqual(parsed.archMethods, ['POST']);
    assert.deepEqual(parsed.unarchMethods, ['POST']);
    assert.equal(parsed.initList.serverInfo.apiRevision, 35);
    assert.ok(parsed.initList.serverInfo.capabilities.includes('external_codex_archive'));
    assert.equal(parsed.initList.activeCount, 3);
    assert.equal(parsed.initList.archivedCount, 0);

    // 2. Single + idempotent archive
    assert.equal(parsed.archOne.ok, true);
    assert.equal(parsed.archOne.action, 'external_codex_archive');
    assert.deepEqual(parsed.archOne.archivedIds, [extA1]);
    assert.equal(parsed.archOne.archivedCount, 1);
    assert.equal(parsed.archOne.serverInfo.apiRevision, 35);

    assert.equal(parsed.archOneRepeat.ok, true);
    assert.equal(parsed.archOneRepeat.action, 'external_codex_archive');
    assert.deepEqual(parsed.archOneRepeat.alreadyArchivedIds, [extA1]);
    assert.deepEqual(parsed.archOneRepeat.newlyArchivedIds, []);
    assert.equal(parsed.archOneRepeat.archivedCount, 1);

    // 3. View filtering & counts consistency
    assert.equal(parsed.listActiveAfter1.activeCount, 2);
    assert.equal(parsed.listActiveAfter1.archivedCount, 1);
    assert.deepEqual(
      parsed.listActiveAfter1.sessions.map((s) => s.sessionId),
      [extA3, extA2],
    );
    assert.equal('archivedSessions' in parsed.listActiveAfter1, false);

    assert.equal(parsed.listArchivedAfter1.view, 'archived');
    assert.deepEqual(
      parsed.listArchivedAfter1.sessions.map((s) => s.sessionId),
      [extA1],
    );
    assert.equal(parsed.listArchivedAfter1.sessions[0].archived, true);
    assert.ok(parsed.listArchivedAfter1.sessions[0].archivedAt);

    assert.equal(parsed.listIncludeArchAfter1.sessions.length, 2);
    assert.equal(parsed.listIncludeArchAfter1.archivedSessions.length, 1);
    assert.equal(parsed.listIncludeArchAfter1.archivedSessions[0].sessionId, extA1);

    // 4. Detail stamp & archived flag
    assert.equal(parsed.detailA1.ok, true);
    assert.equal(parsed.detailA1.archived, true);
    assert.equal(parsed.detailA1.session.archived, true);
    assert.ok(parsed.detailA1.stamp);
    assert.equal(parsed.detailA1Stamp.ok, true);
    assert.equal(parsed.detailA1Stamp.unchanged, true);
    assert.equal(parsed.detailA1Stamp.stamp, parsed.detailA1.stamp);
    assert.equal(parsed.detailA1Stamp.archived, true);
    assert.equal('items' in parsed.detailA1Stamp, false);

    // 5. Batch archive & pagination
    assert.equal(parsed.archBatch.ok, true);
    assert.equal(parsed.archBatch.archivedCount, 3);
    assert.equal(parsed.listAllPaged.view, 'all');
    assert.equal(parsed.listAllPaged.totalCount, 3);
    assert.equal(parsed.listAllPaged.sessions.length, 2);
    assert.equal(parsed.listAllPaged.hasMore, false);

    // 6. Fail-closed security denials
    for (const [label, res, code, errCode] of [
      ['wildcard', parsed.denyWildcard, 403, 'wildcard_scope_forbidden'],
      ['unscoped', parsed.denyUnscoped, 403, 'scope_required'],
      ['retired coord', parsed.denyRetired, 403, 'coordinator_retired'],
      ['retired conv', parsed.denyRetiredConv, 403, 'coordinator_retired'],
      ['cross project', parsed.denyCrossArch, 403, 'forbidden_cross_project'],
      ['managed thread', parsed.denyManagedArch, 403, 'managed_thread_session'],
      ['flag injection', parsed.denyBadFlag, 400, 'invalid_session_id'],
      ['bad batch item', parsed.denyBadBatch, 400, 'invalid_session_id'],
      ['missing session', parsed.denyMissing, 404, 'session_not_found'],
    ]) {
      assert.equal(res.ok, false, `${label} must fail`);
      assert.equal(res.action, 'external_codex_archive', `${label} action mismatch`);
      assert.equal(res.statusCode, code, `${label} statusCode`);
      assert.equal(res.errorCode, errCode, `${label} errorCode`);
    }

    // 7. Unarchive & cross-project unarchive guard
    assert.equal(parsed.unarchA2.ok, true);
    assert.equal(parsed.unarchA2.action, 'external_codex_unarchive');
    assert.equal(parsed.unarchA2.archivedCount, 2);
    assert.equal(parsed.archB1.ok, true);
    assert.equal(parsed.archB1.archivedCount, 1);

    assert.equal(parsed.denyCrossUnarchDisk.ok, false);
    assert.equal(parsed.denyCrossUnarchDisk.statusCode, 403);
    assert.equal(parsed.denyCrossUnarchDisk.errorCode, 'forbidden_cross_project');
    assert.equal(parsed.denyCrossUnarchNoDisk.ok, false);
    assert.equal(parsed.denyCrossUnarchNoDisk.statusCode, 404);
    assert.equal(parsed.denyManagedUnarch.ok, false);
    assert.equal(parsed.denyManagedUnarch.statusCode, 403);
    assert.equal(parsed.denyRetiredUnarch.ok, false);
    assert.equal(parsed.denyRetiredUnarch.statusCode, 403);
    assert.equal(parsed.detailA2.archived, false);

    // 8. Managed thread archivedCount decoupling & /api/state zero external leak
    assert.equal(parsed.stateRes.archivedCount, 0);
    assert.equal('externalCodexSessions' in parsed.stateRes, false);

    // 9. Mixed valid+foreign batch archive fails atomically
    assert.equal(parsed.denyMixedBatch.ok, false);
    assert.equal(parsed.denyMixedBatch.statusCode, 403);
    assert.deepEqual(
      parsed.listActiveAfterMixed.sessions.map((s) => s.sessionId),
      [extA2],
    );

    // 10. Batch unarchive restores all active sessions cleanly
    assert.equal(parsed.unarchBatch.ok, true);
    assert.equal(parsed.unarchBatch.archivedCount, 0);
    assert.equal(parsed.listAfterClean.activeCount, 3);
    assert.equal(parsed.listAfterClean.archivedCount, 0);

    // 11. Zero mutation to ~/.codex (sessions, auth.json, state_5.sqlite, session_index.jsonl)
    const afterCodexDigest = snapshotTreeDigests(codexHome);
    assert.deepEqual(afterCodexDigest, beforeCodexDigest, '~/.codex directory must remain 100% untouched');

    // 12. Verify repoB's archive survived untouched, and test missing-on-disk unarchive cleanup via store API
    assert.equal(existsSync(fileB1), true);
    rmSync(fileA1, { force: true });
    process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
    process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
    process.env.CODEX_HOME = codexHome;
    resetExternalCodexSessionsCache();
    // Archive/unarchive exports exist & missingOnDisk snapshot works cleanly in store
    const archSnapshotTest = archiveExternalCodexSessionsInStore({
      scopeKey: normRepoA,
      stateDir,
      entries: [{ sessionId: extA1, cwd: repoA, title: 'Deleted rollout' }],
    });
    assert.equal(archSnapshotTest.archivedCount, 1);
    const listMissingSnap = listExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-a',
      view: 'archived',
      codexHome,
      stateDir,
    });
    assert.equal(listMissingSnap.sessions[0].sessionId, extA1);
    assert.equal(listMissingSnap.sessions[0].missingOnDisk, true);
    const unarchMissingSnap = unarchiveExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-a',
      sessionId: extA1,
      codexHome,
      stateDir,
    });
    assert.equal(unarchMissingSnap.ok, true);
    assert.equal(unarchMissingSnap.archivedCount, 0);

    // Ensure repoB still has extB1 archived even after deleting fileB1, and repoA cannot unarchive it!
    rmSync(fileB1, { force: true });
    const crossDeletedUnarch = unarchiveExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-a',
      sessionId: extB1,
      codexHome,
      stateDir,
    });
    assert.equal(crossDeletedUnarch.ok, false);
    assert.equal(crossDeletedUnarch.statusCode, 404);
    assert.equal(listArchivedExternalCodexSessions(normRepoB, { stateDir }).size, 1);
    assert.equal(typeof getExternalCodexSessionDetail, 'function');
    assert.equal(typeof archiveExternalCodexSessions, 'function');
  } finally {
    delete process.env.ANTIGRAVITY_GEMINI_DIR;
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    delete process.env.CODEX_HOME;
    removeTestTempDir(tempRoot);
  }
});

test('Issue #36 P1-2 regression: deleted out-of-repo Git worktree keeps archivedCount 100% consistent across list/archive/unarchive, unarchives cleanly, and rejects foreign entries fail-closed', () => {
  resetExternalCodexSessionsCache();
  const tempRoot = makeTestTempDir('pt-ext-arch-wt-del-');
  try {
    const geminiDir = join(tempRoot, 'gemini');
    const appDataDir = join(tempRoot, 'appdata');
    const stateDir = join(appDataDir, 'apt');
    const codexHome = join(tempRoot, 'codex-home');
    const sessionsRoot = join(codexHome, 'sessions');
    const repoA = join(tempRoot, 'repo-a');
    const repoB = join(tempRoot, 'repo-b');
    const wtExtA = join(tempRoot, 'out-worktrees', 'repo-a', 'wt-ext-a');
    const wtExtB = join(tempRoot, 'out-worktrees', 'repo-b', 'wt-ext-b');

    mkdirSync(geminiDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(sessionsRoot, { recursive: true });
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });

    const gitExec = (cwd, args) =>
      execFileSync('git', ['-c', 'user.name=APT', '-c', 'user.email=apt@example.com', ...args], {
        cwd,
        encoding: 'utf8',
      });
    gitExec(repoA, ['init']);
    gitExec(repoA, ['commit', '--allow-empty', '-m', 'init a']);
    gitExec(repoA, ['worktree', 'add', '-b', 'feat/ext-a', wtExtA]);

    gitExec(repoB, ['init']);
    gitExec(repoB, ['commit', '--allow-empty', '-m', 'init b']);
    gitExec(repoB, ['worktree', 'add', '-b', 'feat/ext-b', wtExtB]);

    const sidRepoA = '019a0000-4444-7000-8000-000000000401';
    const sidWtAOnDisk = '019a0000-4444-7000-8000-000000000402';
    const sidWtADeletedRollout = '019a0000-4444-7000-8000-000000000403';
    const sidWtB = '019a0000-4444-7000-8000-000000000404';
    const sidRepoB = '019a0000-4444-7000-8000-000000000405';

    writeRollout(sessionsRoot, join('2026', '11', '30'), `rollout-2026-11-30T01-00-00-${sidRepoA}.jsonl`, [
      { timestamp: '2026-11-30T01:00:00Z', type: 'session_meta', payload: { id: sidRepoA, cwd: repoA } },
      { timestamp: '2026-11-30T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Main repo A session' }] } },
    ]);
    writeRollout(sessionsRoot, join('2026', '11', '30'), `rollout-2026-11-30T02-00-00-${sidWtAOnDisk}.jsonl`, [
      { timestamp: '2026-11-30T02:00:00Z', type: 'session_meta', payload: { id: sidWtAOnDisk, cwd: wtExtA, git: { branch: 'feat/ext-a' } } },
      { timestamp: '2026-11-30T02:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Worktree A session keeping rollout' }] } },
    ]);
    const fileWtADeleted = writeRollout(
      sessionsRoot,
      join('2026', '11', '30'),
      `rollout-2026-11-30T03-00-00-${sidWtADeletedRollout}.jsonl`,
      [
        { timestamp: '2026-11-30T03:00:00Z', type: 'session_meta', payload: { id: sidWtADeletedRollout, cwd: wtExtA, git: { branch: 'feat/ext-a' } } },
        { timestamp: '2026-11-30T03:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Worktree A session rollout deleted too' }] } },
      ],
    );
    writeRollout(sessionsRoot, join('2026', '11', '30'), `rollout-2026-11-30T04-00-00-${sidWtB}.jsonl`, [
      { timestamp: '2026-11-30T04:00:00Z', type: 'session_meta', payload: { id: sidWtB, cwd: wtExtB, git: { branch: 'feat/ext-b' } } },
      { timestamp: '2026-11-30T04:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Foreign repo B worktree session' }] } },
    ]);
    const fileRepoB = writeRollout(sessionsRoot, join('2026', '11', '30'), `rollout-2026-11-30T05-00-00-${sidRepoB}.jsonl`, [
      { timestamp: '2026-11-30T05:00:00Z', type: 'session_meta', payload: { id: sidRepoB, cwd: repoB } },
      { timestamp: '2026-11-30T05:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Foreign repo B session' }] } },
    ]);

    const normRepoA = normalizePathForProjectMatch(repoA).norm;
    const normRepoB = normalizePathForProjectMatch(repoB).norm;
    const seedDbWt = openStoreDb(stateDir);
    try {
      writeRegistrySnapshotToDb(
        seedDbWt,
        {
          coordinators: {
            [normRepoA]: {
              coordinatorId: 'coord-wt-a',
              conversationId: 'coord-wt-a',
              key: normRepoA,
              workspacePath: repoA,
              repoRoot: repoA,
              scopeKey: normRepoA,
            },
            [normRepoB]: {
              coordinatorId: 'coord-wt-b',
              conversationId: 'coord-wt-b',
              key: normRepoB,
              workspacePath: repoB,
              repoRoot: repoB,
              scopeKey: normRepoB,
            },
          },
          threads: {},
        },
        { countPerf: false },
      );
    } finally {
      closeStoreDb(stateDir);
    }

    process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
    process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
    process.env.CODEX_HOME = codexHome;

    // 1. Archive both external worktree sessions BEFORE removing the out-of-repo Git worktree
    const initialArch = archiveExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-wt-a',
      sessionIds: [sidWtAOnDisk, sidWtADeletedRollout],
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(initialArch.ok, true);
    assert.equal(initialArch.archivedCount, 2);

    // 2. Remove out-of-repo Git worktree (and remove one of its rollout files, keeping the other rollout on disk)
    gitExec(repoA, ['worktree', 'remove', '--force', wtExtA]);
    removeTestTempDir(wtExtA);
    rmSync(fileWtADeleted, { force: true });
    resetExternalCodexSessionsCache();

    // 3. Also test fail-closed immunity against any foreign wtExtB entry manually injected in repoA's bucket
    archiveExternalCodexSessionsInStore({
      scopeKey: normRepoA,
      stateDir,
      entries: [{ sessionId: sidWtB, cwd: wtExtB, matchedVia: 'worktree', title: 'Foreign wtB' }],
    });

    // 4. listExternalCodexSessions MUST display both deleted-worktree archived snapshots (never foreign sidWtB) and count === 2
    const listedArchived = listExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-wt-a',
      view: 'archived',
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(listedArchived.ok, true);
    assert.equal(listedArchived.archivedCount, 2);
    assert.deepEqual(
      listedArchived.sessions.map((s) => s.sessionId).sort(),
      [sidWtAOnDisk, sidWtADeletedRollout].sort(),
    );
    for (const snap of listedArchived.sessions) {
      assert.equal(snap.archived, true);
      assert.equal(snap.matchedVia, 'worktree');
      assert.equal(snap.missingOnDisk, true);
    }

    // 5. archiveExternalCodexSessions MUST return identical archivedCount === 3 (consistent with listExternalCodexSessions)
    const archMain = archiveExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-wt-a',
      sessionId: sidRepoA,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(archMain.ok, true);
    assert.equal(archMain.archivedCount, 3);
    const listedAfterMainArch = listExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-wt-a',
      view: 'archived',
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(listedAfterMainArch.archivedCount, archMain.archivedCount);

    // 6. unarchiveExternalCodexSessions on sidWtAOnDisk (rollout STILL exists on disk!) MUST succeed & decrement count cleanly (3 -> 2)
    const unarchOnDisk = unarchiveExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-wt-a',
      sessionId: sidWtAOnDisk,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(unarchOnDisk.ok, true);
    assert.deepEqual(unarchOnDisk.unarchivedIds, [sidWtAOnDisk]);
    assert.equal(unarchOnDisk.archivedCount, 2);

    const listAfterFirstUnarch = listExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-wt-a',
      view: 'all',
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(listAfterFirstUnarch.archivedCount, unarchOnDisk.archivedCount);
    assert.equal(listAfterFirstUnarch.activeCount, 0, 'Deleted-worktree rollout must NOT enter active list');

    // 7. unarchiveExternalCodexSessions on sidWtADeletedRollout (rollout deleted too) succeeds cleanly (2 -> 1)
    const unarchMissing = unarchiveExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-wt-a',
      sessionId: sidWtADeletedRollout,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(unarchMissing.ok, true);
    assert.equal(unarchMissing.archivedCount, 1);

    // 8. Cross-project foreign sessions remain strictly fail-closed 403/404
    const denyForeignInBucket = unarchiveExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-wt-a',
      sessionId: sidWtB,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(denyForeignInBucket.ok, false);
    assert.equal(denyForeignInBucket.statusCode, 403);
    assert.equal(denyForeignInBucket.errorCode, 'forbidden_cross_project');

    rmSync(fileRepoB, { force: true });
    const denyForeignMissing = unarchiveExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-wt-a',
      sessionId: sidRepoB,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(denyForeignMissing.ok, false);
    assert.equal(denyForeignMissing.statusCode, 404);
    assert.equal(denyForeignMissing.errorCode, 'session_not_found');
  } finally {
    delete process.env.ANTIGRAVITY_GEMINI_DIR;
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    delete process.env.CODEX_HOME;
    removeTestTempDir(tempRoot);
  }
});

test('Issue #44 [4/9]: in-place .jsonl -> .jsonl.zst index self-healing, coexisting .jsonl/.jsonl.zst dedup preferring plain .jsonl, and Sidecar async archive/unarchive E2E', async () => {
  resetExternalCodexSessionsCache();
  assert.equal(typeof extSessionsMod.loadExternalCodexSessionDetailAsync, 'function');
  assert.equal(typeof storeMod.archiveExternalCodexSessionsAsync, 'function');
  assert.equal(typeof storeMod.unarchiveExternalCodexSessionsAsync, 'function');
  assert.equal(typeof storeMod.listExternalCodexSessionsAsync, 'function');
  assert.equal(typeof storeMod.getExternalCodexSessionDetailAsync, 'function');

  const tempRoot = makeTestTempDir('pt-ext-zst-arch-');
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
    mkdirSync(sessionsRoot, { recursive: true });
    mkdirSync(join(repoA, '.git'), { recursive: true });

    writeFileSync(
      join(codexHome, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: ['sk', 'trap', 'do', 'not', 'read'].join('-') }),
      'utf8',
    );
    writeFileSync(join(codexHome, 'state_5.sqlite'), 'SQLITE-SENTINEL-DO-NOT-MODIFY', 'utf8');

    const sidInPlace = '019b0000-5555-7000-8000-000000000501';
    const sidCoexist = '019b0000-5555-7000-8000-000000000502';

    const inPlaceLines = [
      { timestamp: '2026-12-01T10:00:00Z', type: 'session_meta', payload: { id: sidInPlace, cwd: repoA, source: { subagent: 'review' }, git: { branch: 'feat/zst-inplace' } } },
      { timestamp: '2026-12-01T10:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'In-place compressed session' }] } },
    ];
    const inPlacePlainFile = writeRollout(
      sessionsRoot,
      join('2026', '12', '01'),
      `rollout-2026-12-01T10-00-00-${sidInPlace}.jsonl`,
      inPlaceLines,
    );

    // Coexisting .jsonl and .jsonl.zst with identical timestamps -> plain .jsonl MUST win
    const sameTs = new Date('2026-12-01T12:00:00Z');
    const coexistPlain = writeRollout(
      sessionsRoot,
      join('2026', '12', '01'),
      `rollout-2026-12-01T12-00-00-${sidCoexist}.jsonl`,
      [
        { timestamp: '2026-12-01T12:00:00Z', type: 'session_meta', payload: { id: sidCoexist, cwd: repoA } },
        { timestamp: '2026-12-01T12:00:05Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Coexist plain wins' }] } },
      ],
    );
    const coexistZst = writeZstRollout(
      sessionsRoot,
      join('2026', '12', '01'),
      `rollout-2026-12-01T12-00-00-${sidCoexist}.jsonl.zst`,
      [
        { timestamp: '2026-12-01T12:00:00Z', type: 'session_meta', payload: { id: sidCoexist, cwd: repoA } },
        { timestamp: '2026-12-01T12:00:05Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Coexist zst loses on tie' }] } },
      ],
    );
    utimesSync(coexistPlain, sameTs, sameTs);
    utimesSync(coexistZst, sameTs, sameTs);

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

    process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
    process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
    process.env.CODEX_HOME = codexHome;

    // 1. Warm index with plain .jsonl and verify coexisting deduplication prefers plain .jsonl
    const list1 = await storeMod.listExternalCodexSessionsAsync({
      workspacePath: repoA,
      coordinatorId: 'coord-a',
      refresh: true,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(list1.ok, true);
    assert.deepEqual(list1.sessions.map((s) => s.sessionId), [sidCoexist, sidInPlace]);
    const coexistDetail = await storeMod.getExternalCodexSessionDetailAsync({
      sessionId: sidCoexist,
      workspacePath: repoA,
      coordinatorId: 'coord-a',
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(coexistDetail.ok, true);
    assert.equal(coexistDetail.items[0].text, 'Coexist plain wins');

    // Load sidInPlace once to populate sessionFileIndex pointing to .jsonl, then archive it
    const warmInPlace = await extSessionsMod.loadExternalCodexSessionDetailAsync({
      sessionId: sidInPlace,
      repoRoot: repoA,
      sessionsDir: sessionsRoot,
    });
    assert.equal(warmInPlace.ok, true);
    const archRes = await storeMod.archiveExternalCodexSessionsAsync({
      workspacePath: repoA,
      coordinatorId: 'coord-a',
      sessionId: sidInPlace,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(archRes.ok, true);
    assert.equal(archRes.archivedCount, 1);

    // 2. Simulate Codex in-place compression: create .jsonl.zst and remove .jsonl WITHOUT resetting cache!
    const walkBeforeHeal = getExternalCodexSessionCacheStats().walkCount;
    const inPlaceZstFile = `${inPlacePlainFile}.zst`;
    writeFileSync(
      inPlaceZstFile,
      zlib.zstdCompressSync(Buffer.from(`${inPlaceLines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8')),
    );
    unlinkSync(inPlacePlainFile);

    const healedDetail = await storeMod.getExternalCodexSessionDetailAsync({
      sessionId: sidInPlace,
      workspacePath: repoA,
      coordinatorId: 'coord-a',
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(healedDetail.ok, true);
    assert.equal(healedDetail.indexHit, true, 'lookupIndexedSessionEntry MUST self-heal to .jsonl.zst without walk');
    assert.equal(healedDetail.archived, true, 'Soft-archive status must survive in-place compression');
    assert.equal(healedDetail.session.source, 'subagent:review');
    assert.equal(healedDetail.items[0].text, 'In-place compressed session');
    assert.equal(
      getExternalCodexSessionCacheStats().walkCount,
      walkBeforeHeal,
      'In-place .jsonl -> .jsonl.zst self-healing must be O(1) with zero directory walks',
    );

    // 3. Unarchive compressed session cleanly and verify ~/.codex untouched via Sidecar E2E
    const beforeCodexDigest = snapshotTreeDigests(codexHome);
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
const archRoute = routes.find((r) => r.path === '/api/external_codex_archive' && r.method === 'POST');
const unarchRoute = routes.find((r) => r.path === '/api/external_codex_unarchive' && r.method === 'POST');
const scopeA = { workspace: ${JSON.stringify(repoA)}, coordinatorId: 'coord-a' };

const archivedView = await listRoute.handler({ ...scopeA, view: 'archived', refresh: '1' });
const unarchRes = await unarchRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(sidInPlace)} });
const activeAfterUnarch = await listRoute.handler({ ...scopeA, refresh: '1' });
const archBoth = await archRoute.handler({ ...scopeA, sessionIds: [${JSON.stringify(sidInPlace)}, ${JSON.stringify(sidCoexist)}] });
const detailArchived = await detailRoute.handler({ ...scopeA, sessionId: ${JSON.stringify(sidInPlace)} });

process.stdout.write(JSON.stringify({ archivedView, unarchRes, activeAfterUnarch, archBoth, detailArchived }));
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
    assert.equal(parsed.archivedView.archivedCount, 1);
    assert.equal(parsed.archivedView.sessions[0].sessionId, sidInPlace);
    assert.equal(parsed.archivedView.sessions[0].source, 'subagent:review');
    assert.equal(parsed.unarchRes.ok, true);
    assert.equal(parsed.unarchRes.archivedCount, 0);
    assert.equal(parsed.activeAfterUnarch.activeCount, 2);
    assert.equal(parsed.archBoth.ok, true);
    assert.equal(parsed.archBoth.archivedCount, 2);
    assert.equal(parsed.detailArchived.ok, true);
    assert.equal(parsed.detailArchived.archived, true);

    assert.deepEqual(snapshotTreeDigests(codexHome), beforeCodexDigest, '~/.codex must remain untouched');
  } finally {
    delete process.env.ANTIGRAVITY_GEMINI_DIR;
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    delete process.env.CODEX_HOME;
    removeTestTempDir(tempRoot);
  }
});

test('tsk-021 backend guard: archiveExternalCodexSessions & unarchiveExternalCodexSessions reject 501 sessionIds with 400 batch_limit_exceeded', async () => {
  resetExternalCodexSessionsCache();
  const tempRoot = makeTestTempDir('pt-ext-batch-cap-');
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevCodexHome = process.env.CODEX_HOME;
  try {
    const geminiDir = join(tempRoot, 'gemini');
    const appDataDir = join(tempRoot, 'appdata');
    const stateDir = join(appDataDir, 'apt');
    const codexHome = join(tempRoot, 'codex-home');
    const sessionsRoot = join(codexHome, 'sessions');
    const repoA = join(tempRoot, 'repo-cap');
    mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(sessionsRoot, { recursive: true });
    mkdirSync(join(repoA, '.git'), { recursive: true });

    const normRepoA = normalizePathForProjectMatch(repoA).norm;
    const seedDb = openStoreDb(stateDir);
    try {
      writeRegistrySnapshotToDb(
        seedDb,
        {
          coordinators: {
            [normRepoA]: {
              coordinatorId: 'coord-cap',
              conversationId: 'coord-cap',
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

    process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
    process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
    process.env.CODEX_HOME = codexHome;

    const overLimitIds = Array.from(
      { length: 501 },
      (_, i) => `019c0000-7777-7000-8000-${String(i + 1).padStart(12, '0')}`,
    );

    const archSyncOver = archiveExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-cap',
      sessionIds: overLimitIds,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(archSyncOver.ok, false);
    assert.equal(archSyncOver.statusCode, 400);
    assert.equal(archSyncOver.errorCode, 'batch_limit_exceeded');
    assert.match(archSyncOver.error, /500/);

    const unarchSyncOver = unarchiveExternalCodexSessions({
      workspacePath: repoA,
      coordinatorId: 'coord-cap',
      sessionIds: overLimitIds,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(unarchSyncOver.ok, false);
    assert.equal(unarchSyncOver.statusCode, 400);
    assert.equal(unarchSyncOver.errorCode, 'batch_limit_exceeded');
    assert.match(unarchSyncOver.error, /500/);

    const archAsyncOver = await storeMod.archiveExternalCodexSessionsAsync({
      workspacePath: repoA,
      coordinatorId: 'coord-cap',
      sessionIds: overLimitIds,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(archAsyncOver.ok, false);
    assert.equal(archAsyncOver.statusCode, 400);
    assert.equal(archAsyncOver.errorCode, 'batch_limit_exceeded');

    const unarchAsyncOver = await storeMod.unarchiveExternalCodexSessionsAsync({
      workspacePath: repoA,
      coordinatorId: 'coord-cap',
      sessionIds: overLimitIds,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(unarchAsyncOver.ok, false);
    assert.equal(unarchAsyncOver.statusCode, 400);
    assert.equal(unarchAsyncOver.errorCode, 'batch_limit_exceeded');
  } finally {
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    closeStoreDb(join(tempRoot, 'appdata', 'apt'));
    removeTestTempDir(tempRoot);
  }
});

test('Issue #73 legacy Codex compatibility: read/list/archive/unarchive Codex APIs never leak or count claude: namespaced records', async () => {
  resetExternalCodexSessionsCache();
  const tempRoot = makeTestTempDir('pt-ext-legacy-compat-');
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(tempRoot, 'appdata');
  const stateDir = join(appDataDir, 'apt');
  const codexHome = join(tempRoot, 'codex-home');
  const sessionsRoot = join(codexHome, 'sessions');
  const repoA = join(tempRoot, 'repo-compat');
  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(sessionsRoot, { recursive: true });
  mkdirSync(join(repoA, '.git'), { recursive: true });

  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevCodexHome = process.env.CODEX_HOME;

  try {
    const sharedUuid = '019d0000-8888-7000-8000-000000000901';
    const codexOnlySid = '019d0000-8888-7000-8000-000000000902';
    const claudeOnlySid = '019d0000-8888-7000-8000-000000000903';

    writeRollout(sessionsRoot, join('2026', '12', '02'), `rollout-2026-12-02T01-00-00-${sharedUuid}.jsonl`, [
      { timestamp: '2026-12-02T01:00:00Z', type: 'session_meta', payload: { id: sharedUuid, cwd: repoA } },
      { timestamp: '2026-12-02T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex shared UUID' }] } },
    ]);
    writeRollout(sessionsRoot, join('2026', '12', '02'), `rollout-2026-12-02T02-00-00-${codexOnlySid}.jsonl`, [
      { timestamp: '2026-12-02T02:00:00Z', type: 'session_meta', payload: { id: codexOnlySid, cwd: repoA } },
      { timestamp: '2026-12-02T02:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex only session' }] } },
    ]);

    const normRepoA = normalizePathForProjectMatch(repoA).norm;
    const db = openStoreDb(stateDir);
    try {
      writeRegistrySnapshotToDb(
        db,
        {
          coordinators: {
            [normRepoA]: {
              coordinatorId: 'coord-compat',
              conversationId: 'coord-compat',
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

    process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
    process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
    process.env.CODEX_HOME = codexHome;

    // Seed two Claude archives (one sharing UUID with Codex) via unified multi-engine archive store
    const seedClaude = archiveExternalSessionsInStore({
      scopeKey: normRepoA,
      entries: [
        { engine: 'claude', sessionId: sharedUuid, cwd: repoA, title: 'Claude shared UUID' },
        { engine: 'claude', sessionId: claudeOnlySid, cwd: repoA, title: 'Claude only session' },
      ],
      stateDir,
    });
    assert.equal(seedClaude.archivedCount, 2);

    // Legacy read/list APIs must see ZERO records
    assert.deepEqual(Object.keys(readExternalCodexArchives({ stateDir }).scopes), []);
    assert.deepEqual(Object.keys(readExternalCodexArchivesFromStore({ stateDir }).scopes), []);
    assert.equal(listArchivedExternalCodexSessions(normRepoA, { stateDir }).size, 0);
    assert.equal(readExternalSessionArchivesFromStore({ stateDir, engine: 'claude' }).scopes[normRepoA].sessions[`claude:${sharedUuid}`].resumeCommand, `claude --resume ${sharedUuid}`);

    // Legacy archive Codex session sharing UUID -> archivedCount must be 1 (never 3!)
    const legacyArch = await storeMod.archiveExternalCodexSessionsAsync({
      workspacePath: repoA,
      coordinatorId: 'coord-compat',
      sessionId: sharedUuid,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(legacyArch.ok, true);
    assert.equal(legacyArch.archivedCount, 1);

    // Legacy listExternalCodexSessionsAsync sees 1 active + 1 archived Codex (never Claude records)
    const legacyList = await storeMod.listExternalCodexSessionsAsync({
      workspacePath: repoA,
      coordinatorId: 'coord-compat',
      view: 'all',
      includeArchived: true,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
      refresh: true,
    });
    assert.equal(legacyList.ok, true);
    assert.equal(legacyList.activeCount, 1);
    assert.equal(legacyList.archivedCount, 1);
    assert.equal(legacyList.archivedSessions[0].sessionId, sharedUuid);
    assert.equal(legacyList.archivedSessions[0].resumeCommand, `codex resume ${sharedUuid}`);

    // Legacy unarchive Codex sharedUuid -> archivedCount drops to 0, while both Claude records remain!
    const legacyUnarch = await storeMod.unarchiveExternalCodexSessionsAsync({
      workspacePath: repoA,
      coordinatorId: 'coord-compat',
      sessionId: sharedUuid,
      sessionsDir: sessionsRoot,
      codexHome,
      stateDir,
    });
    assert.equal(legacyUnarch.ok, true);
    assert.equal(legacyUnarch.archivedCount, 0);
    const remaining = listArchivedExternalSessions(normRepoA, { stateDir });
    assert.equal(remaining.size, 2);
    assert.equal(remaining.has(`claude:${sharedUuid}`), true);
    assert.equal(remaining.has(`claude:${claudeOnlySid}`), true);
  } finally {
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    closeStoreDb(stateDir);
    removeTestTempDir(tempRoot);
  }
});

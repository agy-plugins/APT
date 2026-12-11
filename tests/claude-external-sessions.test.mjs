import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  closeStoreDb,
  CURRENT_SCHEMA_VERSION,
  openStoreDb,
  queryExternalArchivesByScope,
  writeRegistrySnapshotToDb,
} from '../lib/db.mjs';
import { exportDatabaseToLegacyJson } from '../lib/sqlite-migration.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';
import {
  archiveExternalCodexSessionsInStore,
  archiveExternalSessionsInStore,
  decodeExternalArchiveKey,
  encodeExternalArchiveKey,
  listArchivedExternalCodexSessions,
  listArchivedExternalSessions,
  normalizeExternalSessionEngine,
  readExternalCodexArchives,
  readExternalCodexArchivesFromStore,
  readExternalSessionArchivesFromStore,
  unarchiveExternalCodexSessionsInStore,
  unarchiveExternalSessionsInStore,
} from '../lib/engines/codex-external-archives.mjs';
import {
  discoverExternalClaudeSessions,
  discoverExternalClaudeSessionsAsync,
  getClaudeProjectsDir,
  getExternalClaudeSessionCacheStats,
  loadExternalClaudeSessionDetail,
  loadExternalClaudeSessionDetailAsync,
  resetExternalClaudeSessionsCache,
  resolveExternalClaudeSessionSummariesByIds,
  resolveExternalClaudeSessionSummariesByIdsAsync,
} from '../lib/engines/claude-external-sessions.mjs';
import {
  normalizePathForProjectMatch,
  resetExternalCodexSessionsCache,
} from '../lib/engines/codex-external-sessions.mjs';
import * as storeMod from '../lib/store.mjs';
import {
  archiveExternalSessionsAsync,
  getExternalSessionDetailAsync,
  getThreadContextDetailForScope,
  listExternalCodexSessionsAsync,
  listExternalSessionsAsync,
  resetExternalClaudeSessionsCache as storeResetClaudeCache,
  unarchiveExternalSessionsAsync,
} from '../lib/store.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function writeClaudeJsonl(projectsRoot, encodedDirName, filename, lines) {
  const dir = join(projectsRoot, encodedDirName);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, filename);
  const body = `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`;
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

function writeCodexRollout(sessionsRoot, relDateDir, filename, lines) {
  const dir = join(sessionsRoot, relDateDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, filename);
  const body = `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`;
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

function writeSessionsIndex(projectsRoot, encodedDirName, payload) {
  const dir = join(projectsRoot, encodedDirName);
  mkdirSync(dir, { recursive: true });
  const idxPath = join(dir, 'sessions-index.json');
  writeFileSync(idxPath, JSON.stringify(payload, null, 2), 'utf8');
  return idxPath;
}

function initTempGitRepoWithWorktree(rootDir, repoName = 'repo-a', wtName = 'wt-1') {
  const repoDir = join(rootDir, repoName);
  const wtDir = join(rootDir, wtName);
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '-b', 'feat/wt', wtDir], { cwd: repoDir, stdio: 'ignore' });
  return { repoDir, wtDir };
}

function withIsolatedEnv(vars, fn) {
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

test('Issue #73 Phase 1 static contracts: drift watch (40), zero schema bump (v2), pure fs, strict LF & zero U+00B7', () => {
  assert.equal(CURRENT_SCHEMA_VERSION, 2);
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 41);
  assert.equal(
    DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-ssh-mirror.mjs'),
    true,
  );
  assert.equal(
    DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-external-sessions.mjs'),
    true,
  );
  assert.equal(typeof storeResetClaudeCache, 'function');

  const files = [
    'lib/engines/claude-external-sessions.mjs',
    'lib/engines/codex-external-archives.mjs',
    'lib/engines/claude-events.mjs',
    'lib/engines/index.mjs',
    'lib/store.mjs',
    'lib/version-drift.mjs',
    'tests/claude-external-sessions.test.mjs',
  ];
  for (const rel of files) {
    const abs = join(REPO_ROOT, rel);
    const bytes = readFileSync(abs);
    if (rel.endsWith('.mjs')) {
      assert.equal(bytes.includes(Buffer.from('\r')), false, `${rel} must use strict LF`);
    }
    const text = bytes.toString('utf8');
    assert.equal(text.includes('\u00b7'), false, `${rel} must not contain U+00B7`);
  }

  const claudeExtSrc = readFileSync(
    join(REPO_ROOT, 'lib', 'engines', 'claude-external-sessions.mjs'),
    'utf8',
  );
  const codeOnly = claudeExtSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.doesNotMatch(codeOnly, /\bchild_process\b/);
  assert.doesNotMatch(codeOnly, /\b(?:execSync|execFileSync|spawnSync|spawn|execFile)\b/);
  assert.doesNotMatch(codeOnly, /auth\.json/);
});

test('Issue #73 [Claude Discovery & Security]: real cwd + worktree + index fallback, encoded-cwd spoof rejection, nested .git, symlink escape, agent-*/subagents/sidechain filtering & title priority', async () => {
  resetExternalClaudeSessionsCache();
  const root = makeTestTempDir('pt-claude-ext-sec-');
  try {
    const { repoDir: repoA, wtDir: wtA } = initTempGitRepoWithWorktree(root, 'repo-a', 'wt-a');
    const repoB = join(root, 'repo-b');
    mkdirSync(join(repoB, '.git'), { recursive: true });
    const nestedForeign = join(repoA, 'vendor', 'foreign-lib');
    mkdirSync(join(nestedForeign, '.git'), { recursive: true });

    const claudeCfg = join(root, 'claude-cfg');
    const projectsRoot = getClaudeProjectsDir({ env: { CLAUDE_CONFIG_DIR: claudeCfg } });
    assert.equal(projectsRoot, join(claudeCfg, 'projects'));

    const sidRepo = '11111111-1111-4111-8111-111111111101';
    const sidWorktree = '11111111-1111-4111-8111-111111111102';
    const sidIndexFallback = '11111111-1111-4111-8111-111111111103';
    const sidSpoofEncoded = '11111111-1111-4111-8111-111111111104';
    const sidNestedGit = '11111111-1111-4111-8111-111111111105';
    const sidAllSidechain = '11111111-1111-4111-8111-111111111106';
    const sidAgentFile = 'agent-a1b2c3d4';
    const sidSubagentChild = '11111111-1111-4111-8111-111111111107';
    const sidTitleCustom = '11111111-1111-4111-8111-111111111108';
    const sidTitleSummary = '11111111-1111-4111-8111-111111111109';
    const sidTitleIndex = '11111111-1111-4111-8111-111111111110';
    const sidTitleFallback = '11111111-1111-4111-8111-111111111111';
    const sidSymlinkEscape = '11111111-1111-4111-8111-111111111112';

    // 1. Valid repo session (mismatching encoded-cwd dir name proves we NEVER trust encoded-cwd!)
    writeClaudeJsonl(projectsRoot, '-totally-different-encoded-name', `${sidRepo}.jsonl`, [
      { type: 'file-history-snapshot', messageId: 'm0', snapshot: {} },
      { type: 'progress', data: { step: 1 } },
      { type: 'queue-operation', operation: 'enqueue' },
      {
        type: 'user',
        isMeta: true,
        cwd: repoA,
        timestamp: '2026-12-01T10:00:00Z',
        message: { role: 'user', content: 'Local command caveat meta' },
      },
      {
        type: 'user',
        isSidechain: true,
        cwd: repoA,
        timestamp: '2026-12-01T10:00:01Z',
        message: { role: 'user', content: 'Sidechain user prompt must be skipped' },
      },
      {
        type: 'user',
        cwd: repoA,
        gitBranch: 'main',
        version: '2.1.0',
        timestamp: '2026-12-01T10:00:02Z',
        message: {
          role: 'user',
          content: `<system-reminder>Internal context</system-reminder>\n<command-name>/fix</command-name>\nFix auth token ${['sk', 'ant', 'api03', 'SECRET1234567890ABCDEF'].join('-')} and alpha\u00b7beta`,
        },
      },
      {
        type: 'assistant',
        cwd: repoA,
        timestamp: '2026-12-01T10:00:05Z',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Done fixing.' }],
          usage: { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 500, output_tokens: 50 },
        },
      },
    ]);

    // 2. Valid worktree session
    writeClaudeJsonl(projectsRoot, '-wt-a', `${sidWorktree}.jsonl`, [
      {
        type: 'user',
        cwd: wtA,
        gitBranch: 'feat/wt',
        timestamp: '2026-12-01T10:01:00Z',
        message: { role: 'user', content: 'Worktree prompt title' },
      },
    ]);

    // 3. Session missing cwd in JSONL, resolved via same-dir sessions-index.json projectPath fallback
    writeClaudeJsonl(projectsRoot, '-repo-a', `${sidIndexFallback}.jsonl`, [
      {
        type: 'user',
        timestamp: '2026-12-01T10:02:00Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ignored tool result' }] },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-01T10:02:02Z',
        message: { id: 'msg-idx', model: 'claude-opus-4-6', content: [{ type: 'text', text: 'No prompt in user turn' }] },
      },
    ]);
    writeSessionsIndex(projectsRoot, '-repo-a', {
      version: 1,
      entries: [
        {
          sessionId: sidIndexFallback,
          projectPath: repoA,
          summary: 'Recovered from sessions-index summary',
          firstPrompt: 'No prompt',
          gitBranch: 'dev',
        },
        {
          sessionId: sidTitleIndex,
          projectPath: repoA,
          customTitle: 'Index custom title',
          firstPrompt: 'No prompt',
        },
      ],
    });

    // 4. Encoded-cwd spoof: directory named '-repo-a', but JSONL cwd points to repoB -> MUST BE REJECTED!
    writeClaudeJsonl(projectsRoot, '-repo-a', `${sidSpoofEncoded}.jsonl`, [
      {
        type: 'user',
        cwd: repoB,
        timestamp: '2026-12-01T10:03:00Z',
        message: { role: 'user', content: 'Cross project spoof attempt' },
      },
    ]);

    // 5. Nested foreign .git inside repoA -> MUST BE REJECTED!
    writeClaudeJsonl(projectsRoot, '-repo-a', `${sidNestedGit}.jsonl`, [
      {
        type: 'user',
        cwd: nestedForeign,
        timestamp: '2026-12-01T10:04:00Z',
        message: { role: 'user', content: 'Nested foreign repo attempt' },
      },
    ]);

    // 6. All-sidechain session -> MUST BE REJECTED!
    writeClaudeJsonl(projectsRoot, '-repo-a', `${sidAllSidechain}.jsonl`, [
      {
        type: 'user',
        isSidechain: true,
        cwd: repoA,
        timestamp: '2026-12-01T10:05:00Z',
        message: { role: 'user', content: 'Only sidechain' },
      },
    ]);

    // 7. agent-*.jsonl file -> MUST BE REJECTED!
    writeClaudeJsonl(projectsRoot, '-repo-a', `${sidAgentFile}.jsonl`, [
      {
        type: 'user',
        cwd: repoA,
        timestamp: '2026-12-01T10:06:00Z',
        message: { role: 'user', content: 'Agent file should be excluded' },
      },
    ]);

    // 8. <uuid>/subagents/ nested file -> MUST NEVER BE RECURSED INTO!
    writeClaudeJsonl(projectsRoot, join('-repo-a', sidRepo, 'subagents'), `${sidSubagentChild}.jsonl`, [
      {
        type: 'user',
        cwd: repoA,
        timestamp: '2026-12-01T10:07:00Z',
        message: { role: 'user', content: 'Nested subagent file should never appear' },
      },
    ]);

    // 9. Title priority matrix: custom-title > summary > user > index > Claude <sid8>
    writeClaudeJsonl(projectsRoot, '-repo-a', `${sidTitleCustom}.jsonl`, [
      { type: 'user', cwd: repoA, timestamp: '2026-12-01T10:08:00Z', message: { role: 'user', content: 'User prompt' } },
      { type: 'summary', summary: 'Summary title' },
      { type: 'custom-title', customTitle: 'Old custom title' },
      { type: 'custom-title', customTitle: 'Latest custom title wins' },
    ]);
    writeClaudeJsonl(projectsRoot, '-repo-a', `${sidTitleSummary}.jsonl`, [
      { type: 'user', cwd: repoA, timestamp: '2026-12-01T10:09:00Z', message: { role: 'user', content: 'User prompt loses to summary' } },
      { type: 'summary', summary: 'Summary wins over user prompt' },
    ]);
    writeClaudeJsonl(projectsRoot, '-repo-a', `${sidTitleIndex}.jsonl`, [
      { type: 'user', isCompactSummary: true, cwd: repoA, timestamp: '2026-12-01T10:10:00Z', message: { role: 'user', content: 'Compacted summary prompt skipped' } },
    ]);
    writeClaudeJsonl(projectsRoot, '-repo-a', `${sidTitleFallback}.jsonl`, [
      { type: 'user', cwd: repoA, timestamp: '2026-12-01T10:11:00Z', message: { role: 'user', content: '<command-name>/clear</command-name><local-command-stdout>cleared</local-command-stdout>' } },
    ]);

    // 10. Symlink escape checks (cwd junction + file/dir symlinks)
    const outsideDir = join(root, 'outside-repo');
    mkdirSync(outsideDir, { recursive: true });
    const repoEscapeLink = join(repoA, 'escape-link');
    let createdRepoEscape = false;
    try {
      symlinkSync(outsideDir, repoEscapeLink, process.platform === 'win32' ? 'junction' : 'dir');
      createdRepoEscape = true;
    } catch {
      // Ignore if OS forbids junction/symlink
    }
    if (createdRepoEscape) {
      writeClaudeJsonl(projectsRoot, '-repo-a', `${sidSymlinkEscape}.jsonl`, [
        { type: 'user', cwd: repoEscapeLink, timestamp: '2026-12-01T10:12:00Z', message: { role: 'user', content: 'Symlink escape cwd' } },
      ]);
    }
    const outsideFile = join(outsideDir, '11111111-1111-4111-8111-111111111199.jsonl');
    writeFileSync(outsideFile, JSON.stringify({ type: 'user', cwd: repoA, message: { role: 'user', content: 'Outside symlinked file' } }) + '\n', 'utf8');
    try {
      symlinkSync(outsideFile, join(projectsRoot, '-repo-a', '11111111-1111-4111-8111-111111111199.jsonl'), 'file');
    } catch {
      // Ignore if file symlink creation requires admin on Windows
    }

    const syncRes = discoverExternalClaudeSessions({
      claudeConfigDir: claudeCfg,
      repoRoot: repoA,
      forceRefresh: true,
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.scoped, true);
    const foundIds = new Set(syncRes.sessions.map((s) => s.sessionId));
    assert.equal(foundIds.has(sidRepo), true);
    assert.equal(foundIds.has(sidWorktree), true);
    assert.equal(foundIds.has(sidIndexFallback), true);
    assert.equal(foundIds.has(sidTitleCustom), true);
    assert.equal(foundIds.has(sidTitleSummary), true);
    assert.equal(foundIds.has(sidTitleIndex), true);
    assert.equal(foundIds.has(sidTitleFallback), true);

    assert.equal(foundIds.has(sidSpoofEncoded), false, 'encoded-cwd spoof must be rejected');
    assert.equal(foundIds.has(sidNestedGit), false, 'nested foreign .git must be rejected');
    assert.equal(foundIds.has(sidAllSidechain), false, 'sidechain-only log must be rejected');
    assert.equal(foundIds.has(sidAgentFile), false, 'agent-*.jsonl must be rejected');
    assert.equal(foundIds.has(sidSubagentChild), false, 'subagents/ must never be scanned');
    assert.equal(foundIds.has('11111111-1111-4111-8111-111111111199'), false, 'symlink file must be rejected');
    if (createdRepoEscape) {
      assert.equal(foundIds.has(sidSymlinkEscape), false, 'symlink cwd escape must be rejected');
    }

    const byId = new Map(syncRes.sessions.map((s) => [s.sessionId, s]));
    assert.equal(byId.get(sidRepo).matchedVia, 'repo');
    assert.equal(byId.get(sidRepo).engine, 'claude');
    assert.equal(byId.get(sidRepo).compositeKey, `claude:${sidRepo}`);
    assert.equal(byId.get(sidRepo).resumeCommand, `claude --resume ${sidRepo}`);
    assert.equal(byId.get(sidRepo).title.includes('SECRET1234567890ABCDEF'), false, 'secret must be redacted');
    assert.equal(byId.get(sidRepo).title.includes('\u00b7'), false, 'U+00B7 must be sanitized');
    assert.equal(byId.get(sidRepo).title.includes('<system-reminder>'), false);
    assert.equal(byId.get(sidRepo).title.includes('<command-name>'), false);

    assert.equal(byId.get(sidWorktree).matchedVia, 'worktree');
    assert.equal(byId.get(sidIndexFallback).title, 'Recovered from sessions-index summary');
    assert.equal(byId.get(sidTitleCustom).title, 'Latest custom title wins');
    assert.equal(byId.get(sidTitleSummary).title, 'Summary wins over user prompt');
    assert.equal(byId.get(sidTitleIndex).title, 'Index custom title');
    assert.equal(byId.get(sidTitleFallback).title, `Claude ${sidTitleFallback.slice(0, 8)}`);

    // Detail 403 authorization checks
    const spoofDetail = await loadExternalClaudeSessionDetailAsync({
      sessionId: sidSpoofEncoded,
      claudeConfigDir: claudeCfg,
      repoRoot: repoA,
    });
    assert.equal(spoofDetail.ok, false);
    assert.equal(spoofDetail.statusCode, 403);
    assert.equal(spoofDetail.errorCode, 'forbidden_cross_project');

    const agentDetail = await loadExternalClaudeSessionDetailAsync({
      sessionId: sidAgentFile,
      claudeConfigDir: claudeCfg,
      repoRoot: repoA,
    });
    assert.equal(agentDetail.ok, false);
    assert.equal(agentDetail.statusCode, 400);
    assert.equal(agentDetail.errorCode, 'invalid_session_id');

    // Concurrent async discovery coalesces via dirScanInFlight
    resetExternalClaudeSessionsCache();
    const walkBefore = getExternalClaudeSessionCacheStats().walkCount;
    const [d1, d2] = await Promise.all([
      discoverExternalClaudeSessionsAsync({ claudeConfigDir: claudeCfg, repoRoot: repoA }),
      discoverExternalClaudeSessionsAsync({ claudeConfigDir: claudeCfg, repoRoot: repoA }),
    ]);
    assert.equal(d1.sessions.length, d2.sessions.length);
    assert.equal(getExternalClaudeSessionCacheStats().walkCount, walkBefore + 1);
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #73 [Detail Parsing & Performance Guards]: large head+tail truncation, base64 stripping, half-line tolerance, message.id dedup, stamp short-circuit & usage/compactLimit', async () => {
  resetExternalClaudeSessionsCache();
  const root = makeTestTempDir('pt-claude-detail-');
  try {
    const repoDir = join(root, 'repo-detail');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    const projectsRoot = join(root, 'projects');

    // 1. Detail with message.id deduplication, base64 image stripping, tool use/result, 1M model, and trailing half-line
    const sidRich = '22222222-2222-4222-8222-222222222201';
    const hugeBase64 = 'A'.repeat(25_000);
    const richPath = join(projectsRoot, '-repo-detail', `${sidRich}.jsonl`);
    mkdirSync(dirname(richPath), { recursive: true });
    const richLines = [
      JSON.stringify({
        type: 'user',
        cwd: repoDir,
        timestamp: '2026-12-01T11:00:00Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: '<system-reminder>ignore</system-reminder>Inspect screenshot and fix Edit bug' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: hugeBase64 } },
          ],
        },
      }),
      // Same message.id split across 3 lines (thinking -> tool_use -> repeated text + final usage)
      JSON.stringify({
        type: 'assistant',
        cwd: repoDir,
        timestamp: '2026-12-01T11:00:01Z',
        message: {
          id: 'msg-dup-1',
          model: 'claude-sonnet-4-6[1m]',
          content: [{ type: 'thinking', thinking: 'Checking app.mjs...' }],
          usage: { input_tokens: 1000, cache_creation_input_tokens: 500, cache_read_input_tokens: 2000, output_tokens: 20 },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        cwd: repoDir,
        timestamp: '2026-12-01T11:00:02Z',
        message: {
          id: 'msg-dup-1',
          model: 'claude-sonnet-4-6[1m]',
          content: [
            { type: 'thinking', thinking: 'Checking app.mjs...' },
            {
              type: 'tool_use',
              id: 'toolu-edit-1',
              name: 'Edit',
              input: { file_path: join(repoDir, 'app.mjs'), old_string: 'oldVal', new_string: 'newVal' },
            },
          ],
          usage: { input_tokens: 1000, cache_creation_input_tokens: 500, cache_read_input_tokens: 2000, output_tokens: 40 },
        },
      }),
      JSON.stringify({
        type: 'user',
        cwd: repoDir,
        timestamp: '2026-12-01T11:00:03Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu-edit-1', content: 'Updated app.mjs' }],
        },
      }),
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', cwd: repoDir, timestamp: '2026-12-01T11:00:04Z' }),
      JSON.stringify({
        type: 'assistant',
        cwd: repoDir,
        timestamp: '2026-12-01T11:00:05Z',
        message: {
          id: 'msg-final-2',
          model: 'claude-sonnet-4-6[1m]',
          content: [{ type: 'text', text: 'Fixed app.mjs cleanly.' }],
          usage: { input_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 4500, output_tokens: 120 },
        },
      }),
      // Duplicate emission of msg-final-2 must not duplicate bubble or usage
      JSON.stringify({
        type: 'assistant',
        cwd: repoDir,
        timestamp: '2026-12-01T11:00:05Z',
        message: {
          id: 'msg-final-2',
          model: 'claude-sonnet-4-6[1m]',
          content: [{ type: 'text', text: 'Fixed app.mjs cleanly.' }],
          usage: { input_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 4500, output_tokens: 120 },
        },
      }),
      '{"type":"assistant","partial_active_write":',
    ];
    writeFileSync(richPath, richLines.join('\n'), 'utf8'); // Deliberately no trailing newline

    const detail1 = await loadExternalClaudeSessionDetailAsync({
      sessionId: sidRich,
      projectsDir: projectsRoot,
      repoRoot: repoDir,
    });
    assert.equal(detail1.ok, true);
    assert.equal(detail1.unchanged, false);
    assert.equal(detail1.session.truncated, false);
    assert.equal(detail1.items.length, 3, 'user + trace + single deduplicated assistant');
    assert.equal(detail1.items[0].kind, 'user');
    assert.equal(detail1.items[0].text, 'Inspect screenshot and fix Edit bug');
    assert.equal(detail1.items[0].attachments.length, 1);
    assert.equal(detail1.items[0].attachments[0].kind, 'image');
    assert.equal(detail1.items[0].attachments[0].sizeBytes, hugeBase64.length);
    assert.equal(JSON.stringify(detail1).includes(hugeBase64), false, 'raw base64 must be stripped');

    assert.equal(detail1.items[1].kind, 'trace');
    assert.equal(detail1.items[1].entries.filter((e) => e.kind === 'thought').length, 1);
    assert.equal(detail1.items[1].calls.length, 1);
    assert.equal(detail1.items[1].calls[0].category, 'edit');
    assert.equal(detail1.items[1].calls[0].running, false);

    assert.equal(detail1.items[2].kind, 'assistant');
    assert.equal(detail1.items[2].text, 'Fixed app.mjs cleanly.');

    // Usage & 1M limit verification:
    // Latest main-chain assistant context = 200 + 300 + 4500 = 5000
    assert.equal(detail1.session.usage.contextTokens, 5000);
    assert.equal(detail1.session.usage.compactLimit, 1_000_000);
    assert.equal(detail1.session.usage.compactCount, 1);
    assert.equal(detail1.session.usage.lastInputTokens, 500);
    assert.equal(detail1.session.usage.lastCacheReadTokens, 4500);
    assert.equal(detail1.session.usage.lastOutputTokens, 120);
    // Cumulative deduplicated across msg-dup-1 (1500 + 2000 + 40) + msg-final-2 (500 + 4500 + 120) = 8660
    assert.equal(detail1.session.usage.totalTokens, 8660);

    // Stamp short-circuit
    const detailUnchanged = await loadExternalClaudeSessionDetailAsync({
      sessionId: sidRich,
      projectsDir: projectsRoot,
      repoRoot: repoDir,
      stamp: detail1.stamp,
    });
    assert.equal(detailUnchanged.ok, true);
    assert.equal(detailUnchanged.unchanged, true);
    assert.equal(detailUnchanged.stamp, detail1.stamp);

    // 2. Oversized > 512KB / > 4MB file: head+tail summary scan picks up tail custom-title, detail truncates cleanly
    const sidLarge = '22222222-2222-4222-8222-222222222202';
    const largeHead = JSON.stringify({
      type: 'user',
      cwd: repoDir,
      timestamp: '2026-12-01T12:00:00Z',
      message: { role: 'user', content: 'Large file head prompt' },
    });
    const padLine = JSON.stringify({
      type: 'assistant',
      cwd: repoDir,
      timestamp: '2026-12-01T12:01:00Z',
      message: { id: 'pad', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'P'.repeat(2048) }] },
    });
    const tailEvent = JSON.stringify({
      type: 'assistant',
      cwd: repoDir,
      timestamp: '2026-12-01T12:59:00Z',
      message: {
        id: 'msg-tail',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'Tail reply preserved!' }],
        usage: { input_tokens: 400, cache_creation_input_tokens: 100, cache_read_input_tokens: 1500, output_tokens: 50 },
      },
    });
    const tailTitle = JSON.stringify({ type: 'custom-title', customTitle: 'Tail custom title won' });
    const largePath = join(projectsRoot, '-repo-detail', `${sidLarge}.jsonl`);
    const body = `${largeHead}\n${`${padLine}\n`.repeat(2100)}${tailEvent}\n${tailTitle}\n`;
    assert.ok(Buffer.byteLength(body) > 4.2 * 1024 * 1024);
    writeFileSync(largePath, body, 'utf8');

    const largeList = discoverExternalClaudeSessions({
      projectsDir: projectsRoot,
      repoRoot: repoDir,
      forceRefresh: true,
    });
    const largeMeta = largeList.sessions.find((s) => s.sessionId === sidLarge);
    assert.ok(largeMeta);
    assert.equal(largeMeta.title, 'Tail custom title won');
    assert.equal(largeMeta.updatedAt, '2026-12-01T12:59:00Z');

    const largeDetail = loadExternalClaudeSessionDetail({
      sessionId: sidLarge,
      projectsDir: projectsRoot,
      repoRoot: repoDir,
    });
    assert.equal(largeDetail.ok, true);
    assert.equal(largeDetail.session.truncated, true);
    assert.equal(largeDetail.items[0].text, 'Large file head prompt');
    assert.equal(largeDetail.items.at(-1).text, 'Tail reply preserved!');
    assert.equal(largeDetail.session.usage.compactLimit, 200_000);
    assert.equal(largeDetail.session.usage.contextTokens, 2000);

    // Verify sync & async summary lookup by IDs
    const batchSync = resolveExternalClaudeSessionSummariesByIds({
      sessionIds: [sidRich, sidLarge],
      projectsDir: projectsRoot,
      repoRoot: repoDir,
    });
    assert.equal(batchSync.ok, true);
    assert.equal(batchSync.results.every((r) => r.status === 'matched'), true);

    const batchAsync = await resolveExternalClaudeSessionSummariesByIdsAsync({
      sessionIds: [sidRich],
      projectsDir: projectsRoot,
      repoRoot: repoDir,
    });
    assert.equal(batchAsync.ok, true);
    assert.equal(batchAsync.results[0].indexHit, true);
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #73 [Store API, Managed Dedup, Same-UUID Multi-Engine Archive, Context Detail & Zero SSH]', async () => {
  resetExternalCodexSessionsCache();
  resetExternalClaudeSessionsCache();

  const root = makeTestTempDir('pt-claude-store-');
  const geminiDir = join(root, 'gemini');
  const appDataDir = join(root, 'appdata');
  const stateDir = join(appDataDir, 'apt');
  const codexHome = join(root, 'codex-home');
  const codexSessions = join(codexHome, 'sessions');
  const claudeCfg = join(root, 'claude-cfg');
  const claudeProjects = join(claudeCfg, 'projects');
  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');

  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codexSessions, { recursive: true });
  mkdirSync(claudeProjects, { recursive: true });
  mkdirSync(join(repoA, '.git'), { recursive: true });
  mkdirSync(join(repoB, '.git'), { recursive: true });

  try {
    const sameUuid = '33333333-3333-4333-8333-333333333301';
    const sidClaudeOnly = '33333333-3333-4333-8333-333333333302';
    const sidManagedPersisted = '33333333-3333-4333-8333-333333333303';
    const sidManagedFirstTurnRace = '33333333-3333-4333-8333-333333333304';
    const sidClaudeRepoB = '33333333-3333-4333-8333-333333333305';
    const sidCodexManaged = '33333333-3333-4333-8333-333333333306';
    const sidClaudeSharingCodexManagedUuid = sidCodexManaged; // Intentional identical UUID across engines!

    // Codex sessions
    writeCodexRollout(codexSessions, join('2026', '12', '01'), `rollout-2026-12-01T10-00-00-${sameUuid}.jsonl`, [
      { timestamp: '2026-12-01T10:00:00Z', type: 'session_meta', payload: { id: sameUuid, cwd: repoA } },
      { timestamp: '2026-12-01T10:00:05Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex same UUID session' }] } },
    ]);

    // Claude sessions
    writeClaudeJsonl(claudeProjects, '-repo-a', `${sameUuid}.jsonl`, [
      {
        type: 'user',
        cwd: repoA,
        timestamp: '2026-12-01T10:01:00Z',
        message: { role: 'user', content: 'Claude same UUID session' },
      },
      {
        type: 'assistant',
        cwd: repoA,
        timestamp: '2026-12-01T10:01:05Z',
        message: {
          id: 'm-same-1',
          model: 'claude-opus-4-6',
          content: [{ type: 'text', text: 'Claude reply' }],
          usage: { input_tokens: 1200, cache_creation_input_tokens: 800, cache_read_input_tokens: 8000, output_tokens: 250 },
        },
      },
    ]);
    writeClaudeJsonl(claudeProjects, '-repo-a', `${sidClaudeOnly}.jsonl`, [
      {
        type: 'user',
        cwd: repoA,
        timestamp: '2026-12-01T10:02:00Z',
        message: { role: 'user', content: 'Standalone Claude session' },
      },
    ]);
    writeClaudeJsonl(claudeProjects, '-repo-a', `${sidManagedPersisted}.jsonl`, [
      {
        type: 'user',
        cwd: repoA,
        timestamp: '2026-12-01T10:03:00Z',
        message: { role: 'user', content: 'APT managed persisted Claude session' },
      },
    ]);
    writeClaudeJsonl(claudeProjects, '-repo-a', `${sidManagedFirstTurnRace}.jsonl`, [
      {
        type: 'user',
        cwd: repoA,
        timestamp: '2026-12-01T10:04:00Z',
        message: { role: 'user', content: 'APT managed first-turn race Claude session' },
      },
    ]);
    writeClaudeJsonl(claudeProjects, '-repo-a', `${sidClaudeSharingCodexManagedUuid}.jsonl`, [
      {
        type: 'user',
        cwd: repoA,
        timestamp: '2026-12-01T10:05:00Z',
        message: { role: 'user', content: 'Claude external sharing Codex managed UUID' },
      },
    ]);
    writeClaudeJsonl(claudeProjects, '-repo-b', `${sidClaudeRepoB}.jsonl`, [
      {
        type: 'user',
        cwd: repoB,
        timestamp: '2026-12-01T10:06:00Z',
        message: { role: 'user', content: 'Repo B Claude session' },
      },
    ]);

    // First-turn race events file for thr-002 (t.claude.sessionId is still '')
    const raceRunDir = join(stateDir, 'claude-runs', 'thr-002');
    mkdirSync(raceRunDir, { recursive: true });
    const raceEventsPath = join(raceRunDir, 'events.jsonl');
    writeFileSync(
      raceEventsPath,
      `${JSON.stringify({ type: 'system', subtype: 'init', session_id: sidManagedFirstTurnRace })}\n`,
      'utf8',
    );

    const normRepoA = normalizePathForProjectMatch(repoA).norm;
    const normRepoB = normalizePathForProjectMatch(repoB).norm;

    // Seed SSH transport in settings.json alongside a non-existent sshBinaryPath trap
    writeFileSync(
      join(stateDir, 'settings.json'),
      JSON.stringify({
        claude: {
          transport: 'ssh',
          ssh: {
            host: 'unreachable.invalid.local',
            sshBinaryPath: join(root, 'must-never-spawn-ssh.exe'),
          },
        },
      }),
      'utf8',
    );

    const db = openStoreDb(stateDir);
    try {
      writeRegistrySnapshotToDb(
        db,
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
            [normRepoB]: {
              coordinatorId: 'coord-b',
              conversationId: 'coord-b',
              key: normRepoB,
              workspacePath: repoB,
              repoRoot: repoB,
              scopeKey: normRepoB,
            },
          },
          threads: {
            'thr-001': {
              threadId: 'thr-001',
              workspaceKey: normRepoA,
              coordinatorId: 'coord-a',
              engine: 'claude',
              conversationId: 'claude:thr-001',
              archived: true,
              claude: { sessionId: sidManagedPersisted, transport: 'local' },
            },
            'thr-002': {
              threadId: 'thr-002',
              workspaceKey: normRepoA,
              coordinatorId: 'coord-a',
              engine: 'claude',
              conversationId: 'claude:thr-002',
              runState: 'RUN_STATE_RUNNING',
              archived: false,
              claude: { sessionId: '', eventsFile: raceEventsPath, transport: 'local' },
            },
            'thr-003': {
              threadId: 'thr-003',
              workspaceKey: normRepoA,
              coordinatorId: 'coord-a',
              engine: 'codex',
              conversationId: 'codex:thr-003',
              archived: false,
              codex: { sessionId: sidCodexManaged },
            },
          },
        },
        { countPerf: false },
      );
    } finally {
      closeStoreDb(stateDir);
    }

    await withIsolatedEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        CODEX_HOME: codexHome,
        CLAUDE_CONFIG_DIR: claudeCfg,
      },
      async () => {
        // 1. Unified listing: both engines merged, two-layer managed dedup, zero SSH dialing
        const listAll = await listExternalSessionsAsync({
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          engine: 'all',
          view: 'active',
          includeArchived: true,
          sessionsDir: codexSessions,
          codexHome,
          projectsDir: claudeProjects,
          claudeConfigDir: claudeCfg,
          stateDir,
        });
        assert.equal(listAll.ok, true);
        assert.equal(listAll.claudeTransport, 'ssh');
        assert.equal(listAll.sources.codex.ok, true);
        assert.equal(listAll.sources.claude.ok, true);
        assert.equal(listAll.activeCount, 4);
        assert.deepEqual(listAll.engineCounts, { codex: 1, claude: 3 });

        const compKeys = listAll.sessions.map((s) => s.compositeKey);
        assert.equal(compKeys.includes(`codex:${sameUuid}`), true);
        assert.equal(compKeys.includes(`claude:${sameUuid}`), true);
        assert.equal(compKeys.includes(`claude:${sidClaudeOnly}`), true);
        assert.equal(compKeys.includes(`claude:${sidClaudeSharingCodexManagedUuid}`), true, 'Codex managed ID must not block external Claude with same UUID');
        assert.equal(compKeys.includes(`claude:${sidManagedPersisted}`), false, 'persisted APT Claude session excluded');
        assert.equal(compKeys.includes(`claude:${sidManagedFirstTurnRace}`), false, 'first-turn race Claude session excluded');
        assert.equal(compKeys.includes(`claude:${sidClaudeRepoB}`), false, 'cross-project session excluded');

        // Engine filter check
        const listClaudeOnly = await listExternalSessionsAsync({
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          engine: 'claude',
          sessionsDir: codexSessions,
          projectsDir: claudeProjects,
          stateDir,
        });
        assert.equal(listClaudeOnly.ok, true);
        assert.equal(listClaudeOnly.activeCount, 3);
        assert.deepEqual(listClaudeOnly.engineCounts, { codex: 0, claude: 3 });
        assert.equal(listClaudeOnly.sessions.every((s) => s.engine === 'claude'), true);

        // 2. Managed session 403 guards
        for (const managedSid of [sidManagedPersisted, sidManagedFirstTurnRace]) {
          const det = await getExternalSessionDetailAsync({
            engine: 'claude',
            sessionId: managedSid,
            workspacePath: repoA,
            coordinatorId: 'coord-a',
            projectsDir: claudeProjects,
            stateDir,
          });
          assert.equal(det.ok, false);
          assert.equal(det.statusCode, 403);
          assert.equal(det.errorCode, 'managed_thread_session');

          const archManaged = await archiveExternalSessionsAsync({
            engine: 'claude',
            sessionId: managedSid,
            workspacePath: repoA,
            coordinatorId: 'coord-a',
            projectsDir: claudeProjects,
            stateDir,
          });
          assert.equal(archManaged.ok, false);
          assert.equal(archManaged.statusCode, 403);
          assert.equal(archManaged.errorCode, 'managed_thread_session');
        }

        // Cross-project 403 guards
        const crossDet = await getExternalSessionDetailAsync({
          engine: 'claude',
          sessionId: sidClaudeRepoB,
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          projectsDir: claudeProjects,
          stateDir,
        });
        assert.equal(crossDet.ok, false);
        assert.equal(crossDet.statusCode, 403);
        assert.equal(crossDet.errorCode, 'forbidden_cross_project');

        // 3. Same-UUID cross-engine soft archive isolation & legacy non-leakage
        const archClaudeSame = await archiveExternalSessionsAsync({
          engine: 'claude',
          sessionId: sameUuid,
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          sessionsDir: codexSessions,
          projectsDir: claudeProjects,
          stateDir,
        });
        assert.equal(archClaudeSame.ok, true);
        assert.equal(archClaudeSame.archivedCount, 1);
        assert.deepEqual(archClaudeSame.engineCounts, { codex: 0, claude: 1 });

        // Inspect SQLite row directly: claude:<uuid> + claude --resume <uuid>
        const dbRows = queryExternalArchivesByScope(openStoreDb(stateDir), normRepoA);
        closeStoreDb(stateDir);
        assert.equal(dbRows.length, 1);
        assert.equal(dbRows[0].session_id_lower, `claude:${sameUuid}`);
        assert.equal(dbRows[0].session_id, sameUuid);
        assert.equal(dbRows[0].resume_command, `claude --resume ${sameUuid}`);

        // Legacy Codex APIs MUST NOT see claude:<uuid> archive!
        const legacyDoc = readExternalCodexArchives({ stateDir });
        assert.deepEqual(Object.keys(legacyDoc.scopes), []);
        assert.equal(readExternalCodexArchivesFromStore({ stateDir }).scopes[normRepoA], undefined);
        assert.equal(listArchivedExternalCodexSessions(normRepoA, { stateDir }).size, 0);

        const legacyCodexList = await listExternalCodexSessionsAsync({
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          sessionsDir: codexSessions,
          codexHome,
          stateDir,
          refresh: true,
        });
        assert.equal(legacyCodexList.ok, true);
        assert.equal(legacyCodexList.activeCount, 1);
        assert.equal(legacyCodexList.archivedCount, 0);
        assert.equal(legacyCodexList.sessions[0].sessionId, sameUuid);

        // Unified list shows Codex sameUuid active, Claude sameUuid archived
        const afterClaudeArch = await listExternalSessionsAsync({
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          view: 'active',
          includeArchived: true,
          sessionsDir: codexSessions,
          projectsDir: claudeProjects,
          stateDir,
        });
        assert.equal(afterClaudeArch.activeCount, 3);
        assert.equal(afterClaudeArch.archivedCount, 1);
        assert.equal(afterClaudeArch.sessions.some((s) => s.compositeKey === `codex:${sameUuid}`), true);
        assert.equal(afterClaudeArch.archivedSessions[0].compositeKey, `claude:${sameUuid}`);
        assert.equal(afterClaudeArch.archivedSessions[0].resumeCommand, `claude --resume ${sameUuid}`);

        // 4. Mixed batch archive (codex sameUuid + claude sidClaudeOnly + duplicate claude sameUuid)
        const mixedArch = await archiveExternalSessionsAsync({
          items: [
            { engine: 'codex', sessionId: sameUuid },
            { engine: 'claude', sessionId: sidClaudeOnly },
            { engine: 'claude', sessionId: sidClaudeOnly.toUpperCase() },
          ],
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          sessionsDir: codexSessions,
          projectsDir: claudeProjects,
          stateDir,
        });
        assert.equal(mixedArch.ok, true);
        assert.equal(mixedArch.archivedItems.length, 2);
        assert.equal(mixedArch.archivedCount, 3);
        assert.deepEqual(mixedArch.engineCounts, { codex: 1, claude: 2 });

        // Legacy Codex unarchive only removes codex:<sameUuid> and keeps claude:<sameUuid> intact!
        const legacyUnarchRes = unarchiveExternalCodexSessionsInStore({
          scopeKey: normRepoA,
          sessionIds: [sameUuid],
          stateDir,
        });
        assert.equal(legacyUnarchRes.archivedCount, 0, 'legacy Codex API must not count claude archives');
        assert.equal(listArchivedExternalSessions(normRepoA, { stateDir }).size, 2);

        // Mixed batch unarchive restores remaining claude entries
        const mixedUnarch = await unarchiveExternalSessionsAsync({
          items: [
            { engine: 'claude', sessionId: sameUuid },
            { engine: 'claude', sessionId: sidClaudeOnly },
          ],
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          sessionsDir: codexSessions,
          projectsDir: claudeProjects,
          stateDir,
        });
        assert.equal(mixedUnarch.ok, true);
        assert.equal(mixedUnarch.archivedCount, 0);
        assert.deepEqual(mixedUnarch.engineCounts, { codex: 0, claude: 0 });

        // Over 500 batch limit check
        const over500 = Array.from({ length: 501 }, (_, i) => ({
          engine: i % 2 === 0 ? 'claude' : 'codex',
          sessionId: `44444444-4444-4444-8444-${String(i + 1).padStart(12, '0')}`,
        }));
        const overArch = await archiveExternalSessionsAsync({
          items: over500,
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          sessionsDir: codexSessions,
          projectsDir: claudeProjects,
          stateDir,
        });
        assert.equal(overArch.ok, false);
        assert.equal(overArch.statusCode, 400);
        assert.equal(overArch.errorCode, 'batch_limit_exceeded');

        // 5. Partial engine failure isolation
        const partialList = await listExternalSessionsAsync({
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          sessionsDir: codexSessions,
          projectsDir: claudeProjects,
          stateDir,
          deps: {
            discoverCodexFn: async () => {
              throw new Error('Simulated Codex disk read error');
            },
          },
        });
        assert.equal(partialList.ok, true);
        assert.equal(partialList.sources.codex.ok, false);
        assert.match(partialList.sources.codex.error, /Simulated Codex disk read error/);
        assert.equal(partialList.sources.claude.ok, true);
        assert.equal(partialList.activeCount, 3);

        // 6. Context detail extension (externalSessionId + externalEngine='claude' AND backward compat)
        const claudeCtx = await getThreadContextDetailForScope({
          externalSessionId: sameUuid,
          externalEngine: 'claude',
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          projectsDir: claudeProjects,
          stateDir,
        });
        assert.equal(claudeCtx.ok, true);
        assert.equal(claudeCtx.engine, 'external_claude');
        assert.equal(claudeCtx.context.usedTokens, 10000);
        assert.equal(claudeCtx.context.maxTokens, 200000);
        assert.equal(claudeCtx.turnSplit.cacheReadTokens, 8000);
        assert.equal(claudeCtx.turnSplit.newInputTokens, 2000);
        assert.equal(claudeCtx.turnSplit.outputTokens, 250);

        const defaultExtCtx = await getThreadContextDetailForScope({
          externalSessionId: sameUuid,
          workspacePath: repoA,
          coordinatorId: 'coord-a',
          sessionsDir: codexSessions,
          stateDir,
        });
        assert.equal(defaultExtCtx.ok, true);
        assert.equal(defaultExtCtx.engine, 'external_codex');

        const badEngineCtx = await getThreadContextDetailForScope({
          externalSessionId: sameUuid,
          externalEngine: 'antigravity',
          workspacePath: repoA,
          coordinatorId: 'coord-a',
        });
        assert.equal(badEngineCtx.ok, false);
        assert.equal(badEngineCtx.statusCode, 400);
        assert.equal(badEngineCtx.errorCode, 'invalid_engine');

        // 7. Archive key encoding/decoding sanity checks
        assert.throws(() => normalizeExternalSessionEngine('antigravity'));
        assert.throws(() => encodeExternalArchiveKey('claude', 'agent-12345678'));
        assert.equal(encodeExternalArchiveKey('codex', sameUuid.toUpperCase()), sameUuid);
        assert.equal(encodeExternalArchiveKey('claude', sameUuid.toUpperCase()), `claude:${sameUuid}`);
        assert.deepEqual(decodeExternalArchiveKey(`claude:${sameUuid}`), {
          engine: 'claude',
          sessionIdLower: sameUuid,
        });
        assert.deepEqual(decodeExternalArchiveKey(sameUuid), {
          engine: 'codex',
          sessionIdLower: sameUuid,
        });

        assert.equal(decodeExternalArchiveKey('ab').engine, '');
        assert.equal(decodeExternalArchiveKey('invalid key').engine, '');

        // Direct store layer multi-engine smoke check
        const directArch = archiveExternalSessionsInStore({
          scopeKey: normRepoA,
          entries: [{ engine: 'claude', sessionId: sidClaudeOnly, cwd: repoA, title: 'Direct' }],
          stateDir,
        });
        assert.equal(directArch.archivedCount, 1);
        assert.equal(readExternalSessionArchivesFromStore({ stateDir, engine: 'claude' }).scopes[normRepoA].sessions[`claude:${sidClaudeOnly}`].resumeCommand, `claude --resume ${sidClaudeOnly}`);
        assert.equal(readExternalCodexArchives({ stateDir }).scopes[normRepoA], undefined);
        const directUnarch = unarchiveExternalSessionsInStore({
          scopeKey: normRepoA,
          items: [{ engine: 'claude', sessionId: sidClaudeOnly }],
          stateDir,
        });
        assert.equal(directUnarch.archivedCount, 0);
        assert.equal(storeMod.archiveExternalCodexSessions !== undefined, true);
        assert.equal(archiveExternalCodexSessionsInStore({ scopeKey: normRepoA, entries: [], stateDir }).archivedCount, 0);
        assert.equal(unarchiveExternalCodexSessionsInStore({ scopeKey: normRepoA, sessionIds: [], stateDir }).archivedCount, 0);
      },
    );
  } finally {
    closeStoreDb(stateDir);
    removeTestTempDir(root);
  }
});

test('Issue #73 [Phase 1.1 thr-578 Regressions]: P2-1 small-file early stop, P2-2 >512KB/>2MB screenshots & bomb guard, P3-1 multi-dir priority, P3-2/P3-3', async () => {
  resetExternalClaudeSessionsCache();
  resetExternalCodexSessionsCache();
  const root = makeTestTempDir('pt-claude-thr578-');
  const appDataDir = join(root, 'app-data');
  const stateDir = join(appDataDir, 'apt');
  try {
    mkdirSync(stateDir, { recursive: true });
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(join(repoB, '.git'), { recursive: true });
    const claudeProjects = join(root, 'claude-projects');
    const normRepoA = normalizePathForProjectMatch(repoA).norm;
    const normRepoB = normalizePathForProjectMatch(repoB).norm;

    // --- P2-1 fixture: small (<=64KB) multi-line file where line 2-3 hold model, customTitle, updatedAt ---
    const sidSmall = '55555555-5555-4555-8555-555555555501';
    const smallCreated = '2026-12-01T08:00:00Z';
    const smallUpdated = '2026-12-01T08:15:30Z';
    writeClaudeJsonl(claudeProjects, '-repo-a', `${sidSmall}.jsonl`, [
      {
        type: 'user',
        cwd: repoA,
        timestamp: smallCreated,
        message: { role: 'user', content: 'Initial small prompt' },
      },
      {
        type: 'assistant',
        cwd: repoA,
        timestamp: '2026-12-01T08:05:00Z',
        message: { id: 'msg-small-1', model: 'claude-opus-4-6', role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
      },
      {
        type: 'custom-title',
        customTitle: 'Small Session Full Title',
        timestamp: smallUpdated,
      },
    ]);

    // Case 1: cross-project B scans first (stops early after line 1 on small file), then A discovers & resolves
    resetExternalClaudeSessionsCache();
    const scanBFirst = await discoverExternalClaudeSessionsAsync({
      projectsDir: claudeProjects,
      repoRoot: repoB,
      forceRefresh: true,
    });
    assert.equal(scanBFirst.sessions.length, 0);

    const scanAAfterB = await discoverExternalClaudeSessionsAsync({
      projectsDir: claudeProjects,
      repoRoot: repoA,
      forceRefresh: true,
    });
    const smallAfterB = scanAAfterB.sessions.find((s) => s.sessionId === sidSmall);
    assert.ok(smallAfterB, 'P2-1: small session must be discovered by A after foreign B early stop');
    assert.equal(smallAfterB.title, 'Small Session Full Title');
    assert.equal(smallAfterB.model, 'claude-opus-4-6');
    assert.equal(smallAfterB.updatedAt, smallUpdated);

    // Case 2: detail / resolve runs first on small file, then sync/async discover runs
    resetExternalClaudeSessionsCache();
    const detFirstSync = loadExternalClaudeSessionDetail({
      sessionId: sidSmall,
      repoRoot: repoA,
      projectsDir: claudeProjects,
    });
    assert.equal(detFirstSync.ok, true);
    const discAfterResolve = discoverExternalClaudeSessions({
      projectsDir: claudeProjects,
      repoRoot: repoA,
      forceRefresh: true,
    });
    const smallAfterResolve = discAfterResolve.sessions.find((s) => s.sessionId === sidSmall);
    assert.ok(smallAfterResolve);
    assert.equal(smallAfterResolve.title, 'Small Session Full Title');
    assert.equal(smallAfterResolve.model, 'claude-opus-4-6');
    assert.equal(smallAfterResolve.updatedAt, smallUpdated);

    // --- P2-2 fixtures: NO sessions-index.json fallback ---
    // 2a: >512KB (~600KB) first-turn Base64 screenshot with metadata BEFORE image
    const sidLargePrefix = '55555555-5555-4555-8555-555555555502';
    const img600k = 'B'.repeat(600 * 1024);
    writeClaudeJsonl(claudeProjects, '-repo-a', `${sidLargePrefix}.jsonl`, [
      {
        isSidechain: false,
        cwd: repoA,
        gitBranch: 'feat/big-shot',
        type: 'user',
        timestamp: '2026-12-01T09:00:00Z',
        message: {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: img600k } },
            { type: 'text', text: 'Inspect 600KB screenshot' },
          ],
        },
      },
      {
        type: 'assistant',
        cwd: repoA,
        timestamp: '2026-12-01T09:05:00Z',
        message: {
          id: 'msg-big-600k',
          model: 'claude-sonnet-4-6',
          role: 'assistant',
          content: [{ type: 'text', text: 'Reviewed large screenshot' }],
          usage: { input_tokens: 1500, output_tokens: 80 },
        },
      },
    ]);

    // 2b: >512KB (~600KB) first-turn where `cwd` is placed AFTER the 600KB image (<= 2MB reachability!)
    const sidLargeCwdAfter = '55555555-5555-4555-8555-555555555503';
    writeClaudeJsonl(claudeProjects, '-repo-a', `${sidLargeCwdAfter}.jsonl`, [
      {
        message: {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: img600k } },
          ],
        },
        type: 'user',
        isSidechain: false,
        cwd: repoA,
        timestamp: '2026-12-01T09:10:00Z',
      },
    ]);

    // 2c: >2MB (~2.2MB) valid Claude turn-1 screenshot (prefix metadata rescues without dropping or OOM)
    const sidOver2MbValid = '55555555-5555-4555-8555-555555555504';
    const img2200k = 'C'.repeat(2200 * 1024);
    writeClaudeJsonl(claudeProjects, '-repo-a', `${sidOver2MbValid}.jsonl`, [
      {
        type: 'user',
        isSidechain: false,
        cwd: repoA,
        gitBranch: 'feat/mega-shot',
        timestamp: '2026-12-01T09:20:00Z',
        message: {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: img2200k } },
          ],
        },
      },
      {
        type: 'assistant',
        cwd: repoA,
        timestamp: '2026-12-01T09:22:00Z',
        message: { id: 'msg-2200k', model: 'claude-opus-4-6', role: 'assistant', content: [{ type: 'text', text: 'Handled 2.2MB image' }] },
      },
    ]);

    // 2d: >2MB malformed single-line bomb (no valid Claude header) -> rejected cleanly
    const sidBomb = '55555555-5555-4555-8555-555555555505';
    const bombDir = join(claudeProjects, '-repo-a');
    mkdirSync(bombDir, { recursive: true });
    writeFileSync(join(bombDir, `${sidBomb}.jsonl`), `{"garbage":"${'X'.repeat(2300 * 1024)}"}\n`, 'utf8');

    resetExternalClaudeSessionsCache();
    const bigDiscSync = discoverExternalClaudeSessions({
      projectsDir: claudeProjects,
      repoRoot: repoA,
      forceRefresh: true,
    });
    const bigIdsSync = bigDiscSync.sessions.map((s) => s.sessionId);
    assert.equal(bigIdsSync.includes(sidLargePrefix), true, 'P2-2: 600KB screenshot session must be discovered (sync)');
    assert.equal(bigIdsSync.includes(sidLargeCwdAfter), true, 'P2-2: 600KB session with trailing cwd must be discovered (sync)');
    assert.equal(bigIdsSync.includes(sidOver2MbValid), true, 'P2-2: >2MB screenshot session with prefix meta must survive (sync)');
    assert.equal(bigIdsSync.includes(sidBomb), false, 'P2-2: >2MB unheadered single-line bomb must be rejected (sync)');

    resetExternalClaudeSessionsCache();
    const bigDiscAsync = await discoverExternalClaudeSessionsAsync({
      projectsDir: claudeProjects,
      repoRoot: repoA,
      forceRefresh: true,
    });
    const bigIdsAsync = bigDiscAsync.sessions.map((s) => s.sessionId);
    assert.equal(bigIdsAsync.includes(sidLargePrefix), true, 'P2-2: 600KB screenshot session discovered (async)');
    assert.equal(bigIdsAsync.includes(sidLargeCwdAfter), true, 'P2-2: 600KB trailing-cwd session discovered (async)');
    assert.equal(bigIdsAsync.includes(sidOver2MbValid), true, 'P2-2: >2MB screenshot session survives (async)');
    assert.equal(bigIdsAsync.includes(sidBomb), false, 'P2-2: >2MB bomb rejected (async)');

    const shot600Summary = bigDiscAsync.sessions.find((s) => s.sessionId === sidLargePrefix);
    assert.equal(shot600Summary.title, 'Inspect 600KB screenshot');
    assert.equal(shot600Summary.model, 'claude-sonnet-4-6');
    assert.equal(shot600Summary.branch, 'feat/big-shot');
    assert.equal(shot600Summary.updatedAt, '2026-12-01T09:05:00Z');

    // --- P3-1 fixture: same sessionId in both -repo-b (newer!) and -repo-a (older) ---
    const sidSharedMultiDir = '55555555-5555-4555-8555-555555555506';
    writeClaudeJsonl(claudeProjects, '-repo-a', `${sidSharedMultiDir}.jsonl`, [
      {
        type: 'user',
        cwd: repoA,
        timestamp: '2026-12-01T07:00:00Z',
        message: { role: 'user', content: 'Repo A session copy' },
      },
    ]);
    writeClaudeJsonl(claudeProjects, '-repo-b', `${sidSharedMultiDir}.jsonl`, [
      {
        type: 'user',
        cwd: repoB,
        timestamp: '2026-12-06T23:00:00Z',
        message: { role: 'user', content: 'Repo B newer session copy' },
      },
    ]);

    // Even after warming sessionFileIndex from repoB FIRST, repoA resolve/detail/archive picks repoA copy!
    resetExternalClaudeSessionsCache();
    const resB = await resolveExternalClaudeSessionSummariesByIdsAsync({
      sessionIds: [sidSharedMultiDir],
      projectsDir: claudeProjects,
      repoRoot: repoB,
    });
    assert.equal(resB.results[0].status, 'matched');
    assert.equal(resB.results[0].summary.cwd, repoB);

    const resASync = resolveExternalClaudeSessionSummariesByIds({
      sessionIds: [sidSharedMultiDir],
      projectsDir: claudeProjects,
      repoRoot: repoA,
    });
    assert.equal(resASync.results[0].status, 'matched', 'P3-1: resolve sync must prefer repoA candidate over newer repoB');
    assert.equal(resASync.results[0].summary.cwd, repoA);

    const resAAsync = await resolveExternalClaudeSessionSummariesByIdsAsync({
      sessionIds: [sidSharedMultiDir],
      projectsDir: claudeProjects,
      repoRoot: repoA,
    });
    assert.equal(resAAsync.results[0].status, 'matched', 'P3-1: resolve async must prefer repoA candidate');
    assert.equal(resAAsync.results[0].summary.cwd, repoA);

    // --- Full Store + P3-2 (exportDatabaseToLegacyJson) + P3-3 (old failed / foreign thread race dedup) ---
    const codexHome = join(root, 'codex-home');
    const codexSessions = join(codexHome, 'sessions');
    const claudeCfg = join(root, 'claude-cfg');
    const geminiDir = join(root, 'gemini');
    mkdirSync(codexSessions, { recursive: true });
    mkdirSync(claudeCfg, { recursive: true });
    mkdirSync(geminiDir, { recursive: true });

    const sidCodexExport = '55555555-5555-4555-8555-555555555507';
    const codexDayDir = join(codexSessions, '2026', '12', '01');
    mkdirSync(codexDayDir, { recursive: true });
    writeFileSync(
      join(codexDayDir, `rollout-2026-12-01T10-00-00-${sidCodexExport}.jsonl`),
      [
        JSON.stringify({ timestamp: '2026-12-01T10:00:00Z', type: 'session_meta', payload: { id: sidCodexExport, cwd: repoA } }),
        JSON.stringify({ timestamp: '2026-12-01T10:00:05Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex keep' }] } }),
      ].join('\n') + '\n',
      'utf8',
    );

    // P3-3 sessions that look like events files on old failed / cross-project threads (MUST NOT exclude!)
    const sidOldFailedFalsePos = '55555555-5555-4555-8555-555555555508';
    const sidForeignRaceFalsePos = '55555555-5555-4555-8555-555555555509';
    for (const [sid, msg] of [
      [sidOldFailedFalsePos, 'External session sharing old failed events fallback'],
      [sidForeignRaceFalsePos, 'External session in repoA not blocked by repoB running thread'],
    ]) {
      writeClaudeJsonl(claudeProjects, '-repo-a', `${sid}.jsonl`, [
        { type: 'user', cwd: repoA, timestamp: '2026-12-01T06:00:00Z', message: { role: 'user', content: msg } },
      ]);
    }
    const oldFailEvents = join(stateDir, 'claude-runs', 'thr-old-fail', 'events.jsonl');
    mkdirSync(dirname(oldFailEvents), { recursive: true });
    writeFileSync(oldFailEvents, `${JSON.stringify({ type: 'system', subtype: 'init', session_id: sidOldFailedFalsePos })}\n`, 'utf8');
    const foreignEvents = join(stateDir, 'claude-runs', 'thr-foreign-run', 'events.jsonl');
    mkdirSync(dirname(foreignEvents), { recursive: true });
    writeFileSync(foreignEvents, `${JSON.stringify({ type: 'system', subtype: 'init', session_id: sidForeignRaceFalsePos })}\n`, 'utf8');

    const db = openStoreDb(stateDir);
    try {
      writeRegistrySnapshotToDb(
        db,
        {
          coordinators: {
            [normRepoA]: { coordinatorId: 'coord-a', conversationId: 'coord-a', key: normRepoA, workspacePath: repoA, repoRoot: repoA, scopeKey: normRepoA },
            [normRepoB]: { coordinatorId: 'coord-b', conversationId: 'coord-b', key: normRepoB, workspacePath: repoB, repoRoot: repoB, scopeKey: normRepoB },
          },
          threads: {
            'thr-old-fail': {
              threadId: 'thr-old-fail',
              workspaceKey: normRepoA,
              coordinatorId: 'coord-a',
              engine: 'claude',
              runState: 'RUN_STATE_IDLE',
              createdAt: '2025-01-01T00:00:00Z',
              archived: false,
              claude: { sessionId: '', eventsFile: oldFailEvents, transport: 'local' },
            },
            'thr-foreign-run': {
              threadId: 'thr-foreign-run',
              workspaceKey: normRepoB,
              coordinatorId: 'coord-b',
              engine: 'claude',
              runState: 'RUN_STATE_RUNNING',
              createdAt: new Date().toISOString(),
              archived: false,
              claude: { sessionId: '', eventsFile: foreignEvents, transport: 'local' },
            },
          },
        },
        { countPerf: false },
      );
    } finally {
      closeStoreDb(stateDir);
    }

    await withIsolatedEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        CODEX_HOME: codexHome,
        CLAUDE_CONFIG_DIR: claudeCfg,
      },
      async () => {
        try {
          resetExternalClaudeSessionsCache();
          resetExternalCodexSessionsCache();

          // P2-1 via Store API: detail -> list -> archive
          const smallDetStore = await getExternalSessionDetailAsync({
            engine: 'claude',
            sessionId: sidSmall,
            workspacePath: repoA,
            coordinatorId: 'coord-a',
            projectsDir: claudeProjects,
            stateDir,
          });
          assert.equal(smallDetStore.ok, true);

          const largeDetStore = await getExternalSessionDetailAsync({
            engine: 'claude',
            sessionId: sidLargePrefix,
            workspacePath: repoA,
            coordinatorId: 'coord-a',
            projectsDir: claudeProjects,
            stateDir,
          });
          assert.equal(largeDetStore.ok, true);
          assert.equal(JSON.stringify(largeDetStore).includes(img600k), false, 'detail strips 600KB base64');
          assert.equal(largeDetStore.items[0].attachments[0].sizeBytes, img600k.length);

          const multiDirDetStore = await getExternalSessionDetailAsync({
            engine: 'claude',
            sessionId: sidSharedMultiDir,
            workspacePath: repoA,
            coordinatorId: 'coord-a',
            projectsDir: claudeProjects,
            stateDir,
          });
          assert.equal(multiDirDetStore.ok, true);
          assert.equal(multiDirDetStore.session.cwd, repoA);

          const listed = await listExternalSessionsAsync({
            workspacePath: repoA,
            coordinatorId: 'coord-a',
            sessionsDir: codexSessions,
            projectsDir: claudeProjects,
            stateDir,
            refresh: true,
          });
          assert.equal(listed.ok, true);
          const smallListRec = listed.sessions.find((s) => s.compositeKey === `claude:${sidSmall}`);
          assert.ok(smallListRec);
          assert.equal(smallListRec.model, 'claude-opus-4-6');
          assert.equal(smallListRec.title, 'Small Session Full Title');
          assert.equal(smallListRec.updatedAt, smallUpdated);
          assert.equal(listed.sessions.some((s) => s.compositeKey === `claude:${sidLargePrefix}`), true);
          assert.equal(listed.sessions.some((s) => s.compositeKey === `claude:${sidOldFailedFalsePos}`), true, 'P3-3: historical failed thread eventsFile must not exclude');
          assert.equal(listed.sessions.some((s) => s.compositeKey === `claude:${sidForeignRaceFalsePos}`), true, 'P3-3: cross-project active thread eventsFile must not exclude');

          // Archive 600KB screenshot + Codex + small session, then test P3-2 exportDatabaseToLegacyJson
          const archRes = await archiveExternalSessionsAsync({
            items: [
              { engine: 'claude', sessionId: sidSmall },
              { engine: 'claude', sessionId: sidLargePrefix },
              { engine: 'claude', sessionId: sidSharedMultiDir },
              { engine: 'codex', sessionId: sidCodexExport },
            ],
            workspacePath: repoA,
            coordinatorId: 'coord-a',
            sessionsDir: codexSessions,
            projectsDir: claudeProjects,
            stateDir,
          });
          assert.equal(archRes.ok, true);
          assert.equal(archRes.archivedCount, 4);

          const storedClaudeArch = readExternalSessionArchivesFromStore({ stateDir, engine: 'claude' }).scopes[normRepoA]?.sessions || {};
          assert.equal(storedClaudeArch[`claude:${sidSmall}`]?.title, 'Small Session Full Title');
          assert.equal(storedClaudeArch[`claude:${sidSmall}`]?.model, 'claude-opus-4-6');
          assert.equal(storedClaudeArch[`claude:${sidSmall}`]?.updatedAt, smallUpdated);
          assert.equal(storedClaudeArch[`claude:${sidLargePrefix}`]?.model, 'claude-sonnet-4-6');

          const scanBAfterSmall = await discoverExternalClaudeSessionsAsync({
            projectsDir: claudeProjects,
            repoRoot: repoB,
            forceRefresh: true,
          });
          assert.equal(scanBAfterSmall.sessions.some((s) => s.sessionId === sidSmall), false, 'P2-1: B never absorbs A small session');

          const claudeOnlyScopeKey = normRepoB;
          archiveExternalSessionsInStore({
            scopeKey: claudeOnlyScopeKey,
            entries: [{ engine: 'claude', sessionId: sidSharedMultiDir, cwd: repoB, title: 'B Claude only' }],
            stateDir,
          });

          const legacyExport = exportDatabaseToLegacyJson(stateDir);
          assert.equal(legacyExport.counts.externalCodexArchives, 1, 'P3-2: only Codex archives counted in legacy export');
          assert.equal(legacyExport.externalCodexArchives.scopes[claudeOnlyScopeKey], undefined, 'P3-2: scope with only claude: rows omitted cleanly');
          const repoAExportKeys = Object.keys(legacyExport.externalCodexArchives.scopes[normRepoA]?.sessions || {});
          assert.deepEqual(repoAExportKeys, [sidCodexExport.toLowerCase()]);
        } finally {
          closeStoreDb(stateDir);
        }
      },
    );
  } finally {
    closeStoreDb(stateDir);
    removeTestTempDir(root);
  }
});

test('Issue #73 [thr-583 P3 Regressions]: sessions-index fallback + >2MB bomb rejection, chunk-collected prefix gitBranch first-win, & decodeExternalArchiveKey claude validation', async () => {
  resetExternalClaudeSessionsCache();
  resetExternalCodexSessionsCache();
  const root = makeTestTempDir('pt-claude-thr583-p3-');
  try {
    const repoA = join(root, 'repo-p3');
    mkdirSync(join(repoA, '.git'), { recursive: true });
    const claudeProjects = join(root, 'claude-projects');
    const projDir = join(claudeProjects, '-repo-p3');
    mkdirSync(projDir, { recursive: true });

    const sidBombIndexed = '66666666-6666-4666-8666-666666666601';
    const sidValidOver2MbIndexed = '66666666-6666-4666-8666-666666666602';
    const sidFirstBranch = '66666666-6666-4666-8666-666666666603';

    writeFileSync(
      join(projDir, 'sessions-index.json'),
      JSON.stringify({
        entries: [
          { sessionId: sidBombIndexed, projectPath: repoA, firstPrompt: 'Bomb with index fallback' },
          { sessionId: sidValidOver2MbIndexed, projectPath: repoA, firstPrompt: 'Valid >2MB with index fallback' },
        ],
      }),
      'utf8',
    );

    // 1. >2MB malformed bomb WITH sessions-index.json projectPath fallback MUST NOT be listed
    writeFileSync(join(projDir, `${sidBombIndexed}.jsonl`), `{"garbage":"${'X'.repeat(2300 * 1024)}"}\n`, 'utf8');

    // 2. >2MB valid Claude header WITH sessions-index.json projectPath fallback (no cwd inside JSONL) survives cleanly
    writeFileSync(
      join(projDir, `${sidValidOver2MbIndexed}.jsonl`),
      [
        JSON.stringify({
          type: 'user',
          isSidechain: false,
          gitBranch: 'feat/first-branch',
          git_branch: 'feat/second-branch',
          timestamp: '2026-12-02T10:00:00Z',
          message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'Z'.repeat(2200 * 1024) } }] },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-02T10:05:00Z',
          message: { id: 'msg-p3-2mb', model: 'claude-sonnet-4-6', role: 'assistant', content: [{ type: 'text', text: 'Ok' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // 3. ~900KB single-line chunk-collection + first-occurrence gitBranch inside prefix
    writeFileSync(
      join(projDir, `${sidFirstBranch}.jsonl`),
      JSON.stringify({
        type: 'user',
        gitBranch: 'main-first',
        git_branch: 'override-ignored',
        isSidechain: false,
        message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'K'.repeat(900 * 1024) } }] },
        cwd: repoA,
        timestamp: '2026-12-02T11:00:00Z',
      }) + '\n',
      'utf8',
    );

    // Sync discovery check
    resetExternalClaudeSessionsCache();
    const syncDisc = discoverExternalClaudeSessions({
      projectsDir: claudeProjects,
      repoRoot: repoA,
      forceRefresh: true,
    });
    const syncIds = syncDisc.sessions.map((s) => s.sessionId);
    assert.equal(syncIds.includes(sidBombIndexed), false, 'P3-a sync: >2MB headerless bomb with sessions-index fallback must be rejected');
    assert.equal(syncIds.includes(sidValidOver2MbIndexed), true, 'P3-a sync: >2MB valid header with sessions-index fallback survives');
    assert.equal(syncIds.includes(sidFirstBranch), true, 'P3-b sync: ~900KB single line parsed via chunk collection');
    assert.equal(
      syncDisc.sessions.find((s) => s.sessionId === sidValidOver2MbIndexed)?.branch,
      'feat/first-branch',
      'P3-c sync: scanClaudeLinePrefixMeta gitBranch must take first occurrence',
    );

    // Async discovery check
    resetExternalClaudeSessionsCache();
    const asyncDisc = await discoverExternalClaudeSessionsAsync({
      projectsDir: claudeProjects,
      repoRoot: repoA,
      forceRefresh: true,
    });
    const asyncIds = asyncDisc.sessions.map((s) => s.sessionId);
    assert.equal(asyncIds.includes(sidBombIndexed), false, 'P3-a async: >2MB headerless bomb with sessions-index fallback must be rejected');
    assert.equal(asyncIds.includes(sidValidOver2MbIndexed), true, 'P3-a async: >2MB valid header with sessions-index fallback survives');
    assert.equal(asyncIds.includes(sidFirstBranch), true, 'P3-b async: ~900KB single line parsed via chunk collection');
    assert.equal(
      asyncDisc.sessions.find((s) => s.sessionId === sidValidOver2MbIndexed)?.branch,
      'feat/first-branch',
      'P3-c async: scanClaudeLinePrefixMeta gitBranch must take first occurrence',
    );

    // 4. P3-c decodeExternalArchiveKey strict CLAUDE_SESSION_ID_RE & agent- guard
    assert.deepEqual(decodeExternalArchiveKey('claude:bad!key'), { engine: '', sessionIdLower: '' });
    assert.deepEqual(decodeExternalArchiveKey('claude:agent-12345678'), { engine: '', sessionIdLower: '' });
    assert.deepEqual(decodeExternalArchiveKey('claude:short'), { engine: '', sessionIdLower: '' });
    assert.deepEqual(decodeExternalArchiveKey('claude:__proto__'), { engine: '', sessionIdLower: '' });
    assert.deepEqual(decodeExternalArchiveKey(`claude:${sidFirstBranch.toUpperCase()}`), {
      engine: 'claude',
      sessionIdLower: sidFirstBranch,
    });
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #73 [thr-588 P2-1 & P3-1 Regressions]: 2MB single-line length tracking preserves >2MB files with <2MB progress/sidechain crossing 2MB, and gitBranch always beats git_branch regardless of order', async () => {
  resetExternalClaudeSessionsCache();
  resetExternalCodexSessionsCache();
  const root = makeTestTempDir('pt-claude-thr588-p2p3-');
  try {
    const repo = join(root, 'repo-p2');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const claudeProjects = join(root, 'claude-projects');
    const projDir = join(claudeProjects, '-repo-p2');
    mkdirSync(projDir, { recursive: true });

    const sidProgressCross2Mb = '77777777-7777-4777-8777-777777777701';
    const sidSidechainCross2Mb = '77777777-7777-4777-8777-777777777702';
    const sidShortLinesCross2Mb = '77777777-7777-4777-8777-777777777703';
    const sidSnakeBeforeCamelShort = '77777777-7777-4777-8777-777777777704';
    const sidSnakeBeforeCamelChunked = '77777777-7777-4777-8777-777777777705';
    const sidCrossLineBranch = '77777777-7777-4777-8777-777777777706';
    const sidSnakeBeforeCamelPrefixOver2Mb = '77777777-7777-4777-8777-777777777707';

    // Helper: builds valid ~1.95MB head + >=100KB crossing line (>2MB total) via two shapes:
    // Shape A (head chunk crosses 512KB -> Stage 2 reads up to ~1.95MB where a ~140KB non-dialogue line crosses 2MB offset)
    const writeMixedShape2MbFile = (sid, crossingRecord) => {
      const firstValidLine = JSON.stringify({
        type: 'user',
        isSidechain: false,
        cwd: repo,
        timestamp: '2026-12-08T01:00:00Z',
        message: {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'M'.repeat(1880 * 1024) } },
            { type: 'text', text: `Start ${sid}` },
          ],
        },
      });
      // Pad with short valid lines up to ~1.95MB before inserting the >=100KB line crossing 2MB
      const fillerShortLines = [];
      let totalHeadBytes = Buffer.byteLength(firstValidLine) + 1;
      let idx = 0;
      while (totalHeadBytes < 1950 * 1024) {
        const line = JSON.stringify({
          type: 'user',
          isSidechain: false,
          timestamp: '2026-12-08T01:01:00Z',
          message: { role: 'user', content: `Short turn #${idx++} padding` },
        });
        fillerShortLines.push(line);
        totalHeadBytes += Buffer.byteLength(line) + 1;
      }
      const tailLine = JSON.stringify({
        type: 'assistant',
        cwd: repo,
        timestamp: '2026-12-08T01:05:00Z',
        message: { id: `msg-${sid}`, model: 'claude-sonnet-4-6', role: 'assistant', content: [{ type: 'text', text: 'Done crossing 2MB cleanly' }] },
      });
      writeFileSync(
        join(projDir, `${sid}.jsonl`),
        [firstValidLine, ...fillerShortLines, crossingRecord, tailLine].join('\n') + '\n',
        'utf8',
      );
    };

    const bigProgressLine = JSON.stringify({
      type: 'progress',
      timestamp: '2026-12-08T01:02:00Z',
      data: 'P'.repeat(140 * 1024),
    });
    const bigSidechainLine = JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      timestamp: '2026-12-08T01:02:00Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'S'.repeat(140 * 1024) }] },
    });

    writeMixedShape2MbFile(sidProgressCross2Mb, bigProgressLine);
    writeMixedShape2MbFile(sidSidechainCross2Mb, bigSidechainLine);

    // Shape B: ~1.95MB pure short lines followed immediately by >=100KB progress line crossing 2MB
    {
      const headShortLines = [
        JSON.stringify({
          type: 'user',
          isSidechain: false,
          cwd: repo,
          timestamp: '2026-12-08T02:00:00Z',
          message: { role: 'user', content: 'Pure short lines opener' },
        }),
      ];
      let bytes = Buffer.byteLength(headShortLines[0]) + 1;
      while (bytes < 1950 * 1024) {
        const sLine = JSON.stringify({
          type: 'assistant',
          isSidechain: false,
          timestamp: '2026-12-08T02:01:00Z',
          message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Short padding entry ' + 'A'.repeat(240) }] },
        });
        headShortLines.push(sLine);
        bytes += Buffer.byteLength(sLine) + 1;
      }
      const tailLine = JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        timestamp: '2026-12-08T02:05:00Z',
        message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'End after progress' }] },
      });
      writeFileSync(
        join(projDir, `${sidShortLinesCross2Mb}.jsonl`),
        [...headShortLines, bigProgressLine, tailLine].join('\n') + '\n',
        'utf8',
      );
    }

    // P3-1: git_branch placed BEFORE gitBranch on both short JSON line and >900KB chunked prefix line
    writeFileSync(
      join(projDir, `${sidSnakeBeforeCamelShort}.jsonl`),
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        git_branch: 'feat/snake-first',
        gitBranch: 'feat/camel-wins',
        cwd: repo,
        timestamp: '2026-12-08T03:00:00Z',
        message: { role: 'user', content: 'Snake before camel short' },
      }) + '\n',
      'utf8',
    );
    writeFileSync(
      join(projDir, `${sidSnakeBeforeCamelChunked}.jsonl`),
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        git_branch: 'feat/snake-chunked',
        gitBranch: 'feat/camel-chunked-wins',
        cwd: repo,
        timestamp: '2026-12-08T03:01:00Z',
        message: {
          role: 'user',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'B'.repeat(900 * 1024) } }],
        },
      }) + '\n',
      'utf8',
    );
    // >2MB single line forces scanClaudeLinePrefixMeta truncation (JSON.parse never sees this line)
    writeFileSync(
      join(projDir, `${sidSnakeBeforeCamelPrefixOver2Mb}.jsonl`),
      [
        JSON.stringify({
          type: 'user',
          isSidechain: false,
          git_branch: 'feat/snake-prefix-ignored',
          gitBranch: 'feat/camel-prefix-wins',
          cwd: repo,
          timestamp: '2026-12-08T03:01:30Z',
          message: {
            role: 'user',
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'P'.repeat(2200 * 1024) } }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          isSidechain: false,
          timestamp: '2026-12-08T03:01:45Z',
          message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Over 2MB prefix reply' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Cross-line rule parity: large prefix line starts on feat/initial, next dialogue line updates to feat/switched
    writeFileSync(
      join(projDir, `${sidCrossLineBranch}.jsonl`),
      [
        JSON.stringify({
          type: 'user',
          isSidechain: false,
          gitBranch: 'feat/initial',
          cwd: repo,
          timestamp: '2026-12-08T03:02:00Z',
          message: {
            role: 'user',
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'C'.repeat(600 * 1024) } }],
          },
        }),
        JSON.stringify({
          type: 'progress',
          gitBranch: 'feat/ignored-progress',
          timestamp: '2026-12-08T03:03:00Z',
        }),
        JSON.stringify({
          type: 'assistant',
          isSidechain: false,
          git_branch: 'feat/switched-snake',
          gitBranch: 'feat/switched-camel',
          timestamp: '2026-12-08T03:04:00Z',
          message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Switched branch reply' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Verify Sync discovery
    resetExternalClaudeSessionsCache();
    const syncRes = discoverExternalClaudeSessions({ projectsDir: claudeProjects, repoRoot: repo, forceRefresh: true });
    const syncById = new Map(syncRes.sessions.map((s) => [s.sessionId, s]));
    assert.equal(syncById.has(sidProgressCross2Mb), true, 'P2-1 sync: progress line crossing 2MB must keep session');
    assert.equal(syncById.has(sidSidechainCross2Mb), true, 'P2-1 sync: isSidechain line crossing 2MB must keep session');
    assert.equal(syncById.has(sidShortLinesCross2Mb), true, 'P2-1 sync: ~1.95MB short lines + >=100KB progress crossing 2MB must keep session');
    assert.equal(syncById.get(sidSnakeBeforeCamelShort)?.branch, 'feat/camel-wins', 'P3-1 sync short: gitBranch beats earlier git_branch');
    assert.equal(syncById.get(sidSnakeBeforeCamelChunked)?.branch, 'feat/camel-chunked-wins', 'P3-1 sync chunked: gitBranch beats earlier git_branch');
    assert.equal(
      syncById.get(sidSnakeBeforeCamelPrefixOver2Mb)?.branch,
      'feat/camel-prefix-wins',
      'P3-1 sync >2MB prefix scan: gitBranch beats earlier git_branch even when line truncates before end',
    );
    assert.equal(syncById.get(sidCrossLineBranch)?.branch, 'feat/switched-camel', 'P3-1 sync cross-line: later dialogue gitBranch updates prior line');

    // Verify Async discovery
    resetExternalClaudeSessionsCache();
    const asyncRes = await discoverExternalClaudeSessionsAsync({ projectsDir: claudeProjects, repoRoot: repo, forceRefresh: true });
    const asyncById = new Map(asyncRes.sessions.map((s) => [s.sessionId, s]));
    assert.equal(asyncById.has(sidProgressCross2Mb), true, 'P2-1 async: progress line crossing 2MB must keep session');
    assert.equal(asyncById.has(sidSidechainCross2Mb), true, 'P2-1 async: isSidechain line crossing 2MB must keep session');
    assert.equal(asyncById.has(sidShortLinesCross2Mb), true, 'P2-1 async: ~1.95MB short lines + >=100KB progress crossing 2MB must keep session');
    assert.equal(asyncById.get(sidSnakeBeforeCamelShort)?.branch, 'feat/camel-wins', 'P3-1 async short: gitBranch beats earlier git_branch');
    assert.equal(asyncById.get(sidSnakeBeforeCamelChunked)?.branch, 'feat/camel-chunked-wins', 'P3-1 async chunked: gitBranch beats earlier git_branch');
    assert.equal(
      asyncById.get(sidSnakeBeforeCamelPrefixOver2Mb)?.branch,
      'feat/camel-prefix-wins',
      'P3-1 async >2MB prefix scan: gitBranch beats earlier git_branch even when line truncates before end',
    );
    assert.equal(asyncById.get(sidCrossLineBranch)?.branch, 'feat/switched-camel', 'P3-1 async cross-line: later dialogue gitBranch updates prior line');
  } finally {
    removeTestTempDir(root);
  }
});

test('Issue #85 [claude-external-sessions]: streaming native 1M model and multi-model Haiku+Opus modelUsage resolve 1_000_000', () => {
  const root = makeTestTempDir('pt-claude-ext-1m-');
  try {
    const projectsRoot = join(root, 'projects');
    const repoDir = join(root, 'repo-1m');
    mkdirSync(join(projectsRoot, '-repo-1m'), { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    // 1. Streaming / incomplete external session without result event using native 1M claude-opus-5-5
    const sidNative = '33333333-3333-4333-8333-333333333301';
    writeFileSync(
      join(projectsRoot, '-repo-1m', `${sidNative}.jsonl`),
      [
        JSON.stringify({
          type: 'user',
          cwd: repoDir,
          message: { role: 'user', content: 'Review native 1M session' },
        }),
        JSON.stringify({
          type: 'assistant',
          cwd: repoDir,
          message: {
            id: 'msg-nat-1',
            model: 'claude-opus-5-5',
            content: [{ type: 'text', text: 'Inspecting...' }],
            usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 150 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const nativeDetail = loadExternalClaudeSessionDetail({
      sessionId: sidNative,
      projectsDir: projectsRoot,
      repoRoot: repoDir,
    });
    assert.equal(nativeDetail.ok, true);
    assert.equal(nativeDetail.session.usage.compactLimit, 1_000_000);

    // 2. Result event where Haiku subagent 200k precedes primary Opus 1M modelUsage entry
    const sidMulti = '33333333-3333-4333-8333-333333333302';
    writeFileSync(
      join(projectsRoot, '-repo-1m', `${sidMulti}.jsonl`),
      [
        JSON.stringify({
          type: 'user',
          cwd: repoDir,
          message: { role: 'user', content: 'Multi-model usage check' },
        }),
        JSON.stringify({
          type: 'assistant',
          cwd: repoDir,
          message: {
            id: 'msg-mul-1',
            model: 'opus',
            content: [{ type: 'text', text: 'Completed' }],
            usage: { input_tokens: 500, cache_read_input_tokens: 1500, output_tokens: 80 },
          },
        }),
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          usage: { input_tokens: 500, cache_read_input_tokens: 1500, output_tokens: 80 },
          modelUsage: {
            'claude-haiku-4-5-20251001': { contextWindow: 200000 },
            'claude-opus-5-5': { contextWindow: 1000000 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const multiDetail = loadExternalClaudeSessionDetail({
      sessionId: sidMulti,
      projectsDir: projectsRoot,
      repoRoot: repoDir,
    });
    assert.equal(multiDetail.ok, true);
    assert.equal(multiDetail.session.usage.compactLimit, 1_000_000);
  } finally {
    removeTestTempDir(root);
  }
});

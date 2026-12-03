import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  closeStoreDb,
  CURRENT_SCHEMA_VERSION,
  DB_FILENAME,
  getDbPerfStats,
  openStoreDb,
  queryTasksByScope,
  resetDbPerfStats,
  runInWriteTransaction,
} from '../lib/db.mjs';
import { resetModelConfigCache } from '../lib/ls-client.mjs';
import { ensureSqliteMigrated } from '../lib/sqlite-migration.mjs';
import {
  buildCachedStateSnapshot,
  buildWorkerPrompt,
  dispatchThread,
  initCoordinator,
  loadRegistry,
  manageTasks,
  mutateRegistry,
  normalizeKey,
  resetRepoInfoCache,
  resetStorePerfCaches,
} from '../lib/store.mjs';
import {
  buildCompactTaskSummary,
  buildTaskDossierTemplate,
  cloneTaskRecord,
  computeTasksDigest,
  normalizeTaskRecord,
  parseDossierRoadmapSummary,
  resolveSafeWorkspaceFilePath,
  updateTaskDossierSection,
} from '../lib/tasks.mjs';
import { splitWorkerAssignment } from '../lib/transcript.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const requireFromHere = createRequire(import.meta.url);
const { DatabaseSync } = requireFromHere('node:sqlite');

function createTempEnv(t, prefix = 'pt-dossier-backend-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'APT_PLUGIN_ROOT',
    'PROJECT_THREADS_PLUGIN_ROOT',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.APT_PLUGIN_ROOT;
  delete process.env.PROJECT_THREADS_PLUGIN_ROOT;
  resetModelConfigCache();
  resetRepoInfoCache();
  resetStorePerfCaches();

  t.after(() => {
    closeStoreDb(stateDir);
    resetModelConfigCache();
    resetRepoInfoCache();
    resetStorePerfCaches();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function writeMockAgentApi(tempRoot, captureLog) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: 'ok' } } }));
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdFile = join(tempRoot, 'mock-agentapi.cmd');
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
    return cmdFile;
  }
  const shFile = join(tempRoot, 'mock-agentapi.sh');
  writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8');
  chmodSync(shFile, 0o755);
  return shFile;
}

async function startMockLs(t, { conversations = {} } = {}) {
  const createCalls = [];
  const sendCalls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.endsWith('/CreateConversation')) {
        createCalls.push(payload);
        const id = `conv-mock-${createCalls.length}`;
        conversations[id] = {
          id,
          annotations: { title: payload.title || '' },
          state: { runState: 'RUN_STATE_RUNNING' },
          metadata: {
            projectId: payload.projectId || '',
            environmentId: payload.environmentId || '',
          },
          lastModifiedTime: new Date().toISOString(),
        };
        res.end(JSON.stringify({ id, conversation: conversations[id] }));
        return;
      }
      if (req.url?.endsWith('/GetConversation')) {
        const conv = conversations[payload.conversationId || payload.id];
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ message: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (req.url?.endsWith('/SendUserCascadeMessage')) {
        sendCalls.push(payload);
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url?.endsWith('/GetCascadeModelConfigData') || req.url?.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.end(JSON.stringify({ clientModelConfigs: [], generatorMetadata: [] }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolveFn) => server.listen(0, '127.0.0.1', resolveFn));
  const addr = server.address();
  t.after(() => {
    try {
      server.closeAllConnections?.();
      server.close();
    } catch {
      // Ignore close error
    }
  });
  return { address: `http://127.0.0.1:${addr.port}`, createCalls, sendCalls };
}

function callMcpBatch(env, messages, extraEnv = {}) {
  return new Promise((resolveFn, rejectFn) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'mcp', 'server.mjs')], {
      env: buildTestChildEnv(
        {
          ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
          ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
          ...extraEnv,
        },
        { tempRoot: env.tempRoot },
      ),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.on('error', rejectFn);
    child.on('close', (code) => {
      if (code !== 0) {
        rejectFn(new Error(`MCP exited with ${code}: ${stderr}`));
        return;
      }
      const parsed = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolveFn(parsed);
    });
    for (const msg of messages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
    child.stdin.end();
  });
}

test('SQLite v1 -> v2 lossless incremental migration adds dossier columns and prevents stale registry.json overwrite', (t) => {
  const env = createTempEnv(t, 'pt-dossier-v1-v2-');
  const repoA = join(env.tempRoot, 'repo-v1');
  mkdirSync(repoA, { recursive: true });
  const scopeKey = normalizeKey(repoA);
  const dbPath = join(env.stateDir, DB_FILENAME);

  assert.equal(CURRENT_SCHEMA_VERSION, 2);

  // Build an authentic v1 database with the original 16-column tasks table (no dossier columns)
  const v1Db = new DatabaseSync(dbPath);
  try {
    v1Db.exec('PRAGMA journal_mode = WAL;');
    v1Db.exec('PRAGMA foreign_keys = ON;');
    v1Db.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE sequences (
        kind TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        next_val INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (kind, scope_key)
      ) WITHOUT ROWID;
      CREATE TABLE coordinators (
        scope_key TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        project_name TEXT NOT NULL DEFAULT '',
        workspace_path TEXT NOT NULL DEFAULT '',
        repo_root TEXT NOT NULL DEFAULT '',
        default_branch TEXT NOT NULL DEFAULT '',
        environment_id TEXT NOT NULL DEFAULT '',
        group_id TEXT NOT NULL DEFAULT '',
        memory_path TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        directive_version INTEGER NOT NULL DEFAULT 0,
        last_step_count INTEGER NOT NULL DEFAULT 0,
        rebind_seq INTEGER NOT NULL DEFAULT 0,
        rebound_at TEXT NOT NULL DEFAULT '',
        bound_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        extra_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE retired_coordinators (
        scope_key TEXT NOT NULL,
        retired_conv_id TEXT NOT NULL,
        target_coordinator_id TEXT NOT NULL DEFAULT '',
        rebind_seq INTEGER NOT NULL DEFAULT 0,
        notified_at TEXT NOT NULL DEFAULT '',
        last_step_count INTEGER NOT NULL DEFAULT 0,
        retired_at TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (scope_key, retired_conv_id),
        FOREIGN KEY (scope_key) REFERENCES coordinators(scope_key) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE TABLE tasks (
        task_key TEXT PRIMARY KEY,
        local_id TEXT NOT NULL DEFAULT '',
        project_seq INTEGER NOT NULL DEFAULT 0,
        workspace_key TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        coordinator_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked', 'completed', 'archived')),
        issue_ref TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        status_updated_at TEXT NOT NULL DEFAULT '',
        completed_at TEXT NOT NULL DEFAULT '',
        archived_at TEXT NOT NULL DEFAULT '',
        extra_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE threads (
        thread_id                    TEXT PRIMARY KEY,
        local_id                     TEXT NOT NULL DEFAULT '',
        display_id                   TEXT NOT NULL DEFAULT '',
        project_seq                  INTEGER NOT NULL DEFAULT 0,
        workspace_key                TEXT NOT NULL,
        workspace_path               TEXT NOT NULL DEFAULT '',
        repo_root                    TEXT NOT NULL DEFAULT '',
        project_id                   TEXT NOT NULL DEFAULT '',
        coordinator_id               TEXT NOT NULL DEFAULT '',
        conversation_id              TEXT NOT NULL DEFAULT '',
        group_id                     TEXT NOT NULL DEFAULT '',
        environment_id               TEXT NOT NULL DEFAULT '',
        engine                       TEXT NOT NULL DEFAULT 'antigravity',
        thread_type                  TEXT NOT NULL DEFAULT '',
        title                        TEXT NOT NULL DEFAULT '',
        display_title                TEXT NOT NULL DEFAULT '',
        task_snippet                 TEXT NOT NULL DEFAULT '',
        task_prompt                  TEXT NOT NULL DEFAULT '',
        last_summary                 TEXT NOT NULL DEFAULT '',
        completion_summary           TEXT NOT NULL DEFAULT '',
        branch                       TEXT NOT NULL DEFAULT '',
        base_ref                     TEXT NOT NULL DEFAULT '',
        worktree_path                TEXT NOT NULL DEFAULT '',
        archived                     INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
        archived_at                  TEXT NOT NULL DEFAULT '',
        run_state                    TEXT NOT NULL DEFAULT '',
        bucket                       TEXT NOT NULL DEFAULT '',
        waiting_reason               TEXT NOT NULL DEFAULT '',
        has_pending_bg_task          INTEGER NOT NULL DEFAULT 0 CHECK (has_pending_bg_task IN (0, 1)),
        active_tool                  TEXT NOT NULL DEFAULT '',
        tool_step_count              INTEGER NOT NULL DEFAULT 0,
        model                        TEXT NOT NULL DEFAULT '',
        model_alias                  TEXT NOT NULL DEFAULT '',
        model_enum                   TEXT NOT NULL DEFAULT '',
        resolved_model               TEXT NOT NULL DEFAULT '',
        model_display_name           TEXT NOT NULL DEFAULT '',
        model_switch_baseline_gen    INTEGER,
        pending_model_switch_json    TEXT,
        last_synced_step_index       INTEGER NOT NULL DEFAULT -1,
        acknowledged_step_index      INTEGER NOT NULL DEFAULT -2,
        rebound_baseline_step_index  INTEGER NOT NULL DEFAULT -1,
        rebound_baseline_at          TEXT NOT NULL DEFAULT '',
        coordinator_rebind_seq       INTEGER NOT NULL DEFAULT 0,
        coordinator_rebound_at       TEXT NOT NULL DEFAULT '',
        pushed_to_coordinator_at     TEXT NOT NULL DEFAULT '',
        notified_coordinator_at      TEXT NOT NULL DEFAULT '',
        viewed_at                    TEXT NOT NULL DEFAULT '',
        last_completed_at            TEXT NOT NULL DEFAULT '',
        canceled_at                  TEXT NOT NULL DEFAULT '',
        canceled_step_index          INTEGER NOT NULL DEFAULT -1,
        cancel_cleared_at            TEXT NOT NULL DEFAULT '',
        bg_tasks_killed_at           TEXT NOT NULL DEFAULT '',
        row_version                  INTEGER NOT NULL DEFAULT 1,
        created_at                   TEXT NOT NULL DEFAULT '',
        updated_at                   TEXT NOT NULL DEFAULT '',
        git_json                     TEXT,
        codex_json                   TEXT,
        usage_json                   TEXT,
        duration_json                TEXT,
        active_tool_obj_json         TEXT,
        steps_progress_json          TEXT,
        steps_list_json              TEXT,
        pending_user_messages_json   TEXT,
        extra_json                   TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE task_thread_links (
        thread_id   TEXT PRIMARY KEY,
        task_key    TEXT NOT NULL,
        scope_key   TEXT NOT NULL,
        sort_order  INTEGER NOT NULL DEFAULT 0,
        linked_at   TEXT NOT NULL DEFAULT '',
        FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE,
        FOREIGN KEY (task_key)  REFERENCES tasks(task_key)   ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE TABLE decisions (
        id                           TEXT PRIMARY KEY,
        workspace_key                TEXT NOT NULL,
        project_id                   TEXT NOT NULL DEFAULT '',
        coordinator_id               TEXT NOT NULL DEFAULT '',
        thread_id                    TEXT NOT NULL DEFAULT '',
        source                       TEXT NOT NULL DEFAULT '',
        title                        TEXT NOT NULL DEFAULT '',
        summary                      TEXT NOT NULL DEFAULT '',
        status                       TEXT NOT NULL DEFAULT 'pending',
        options_json                 TEXT NOT NULL DEFAULT '[]',
        thread_last_commit           TEXT NOT NULL DEFAULT '',
        resolved_thread_last_commit  TEXT NOT NULL DEFAULT '',
        sending_claim_token          TEXT NOT NULL DEFAULT '',
        sending_claimed_at           TEXT NOT NULL DEFAULT '',
        resolved_at                  TEXT NOT NULL DEFAULT '',
        resolved_option_id           TEXT NOT NULL DEFAULT '',
        resolved_option_label        TEXT NOT NULL DEFAULT '',
        resolved_custom_message      TEXT NOT NULL DEFAULT '',
        dismissed_by                 TEXT NOT NULL DEFAULT '',
        created_at                   TEXT NOT NULL DEFAULT '',
        updated_at                   TEXT NOT NULL DEFAULT '',
        extra_json                   TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE dismissed_auto_decisions (
        auto_key               TEXT PRIMARY KEY,
        workspace_key          TEXT NOT NULL DEFAULT '',
        thread_id              TEXT NOT NULL DEFAULT '',
        auto_kind              TEXT NOT NULL DEFAULT '',
        last_commit            TEXT NOT NULL DEFAULT '',
        dismissed_at           TEXT NOT NULL DEFAULT '',
        dismissed_by           TEXT NOT NULL DEFAULT '',
        resolution             TEXT NOT NULL DEFAULT '',
        resolved_option_id     TEXT NOT NULL DEFAULT '',
        resolved_option_label  TEXT NOT NULL DEFAULT '',
        custom_message         TEXT NOT NULL DEFAULT '',
        extra_json             TEXT NOT NULL DEFAULT '{}'
      ) WITHOUT ROWID;
      CREATE TABLE watchdog_scopes (
        scope_key                  TEXT PRIMARY KEY,
        coordinator_id             TEXT NOT NULL DEFAULT '',
        last_patrol_at             TEXT NOT NULL DEFAULT '',
        last_patrol_skipped_reason TEXT NOT NULL DEFAULT '',
        last_active_count          INTEGER NOT NULL DEFAULT 0,
        last_stalled_count         INTEGER NOT NULL DEFAULT 0,
        updated_at                 TEXT NOT NULL DEFAULT ''
      ) WITHOUT ROWID;
      CREATE TABLE watchdog_threads (
        scope_key                         TEXT NOT NULL,
        thread_id                         TEXT NOT NULL,
        state                             TEXT NOT NULL DEFAULT 'watching',
        stalled                           INTEGER NOT NULL DEFAULT 0,
        stall_reason                      TEXT NOT NULL DEFAULT '',
        stall_fingerprint                 TEXT NOT NULL DEFAULT '',
        stalled_since_at                  TEXT NOT NULL DEFAULT '',
        stalled_duration_ms               INTEGER NOT NULL DEFAULT 0,
        mismatch_since_at                 TEXT NOT NULL DEFAULT '',
        last_progress_at                  TEXT NOT NULL DEFAULT '',
        last_observed_updated_at          TEXT NOT NULL DEFAULT '',
        last_observed_step_count          INTEGER NOT NULL DEFAULT 0,
        last_observed_transcript_size     INTEGER NOT NULL DEFAULT 0,
        last_observed_transcript_mtime_ms INTEGER NOT NULL DEFAULT 0,
        alert_count                       INTEGER NOT NULL DEFAULT 0,
        last_alert_fingerprint            TEXT NOT NULL DEFAULT '',
        last_alert_at                     TEXT NOT NULL DEFAULT '',
        last_alert_coordinator_id         TEXT NOT NULL DEFAULT '',
        next_alert_eligible_at            TEXT NOT NULL DEFAULT '',
        pending_delivery                  INTEGER NOT NULL DEFAULT 0,
        pending_delivery_reason           TEXT NOT NULL DEFAULT '',
        pending_delivery_payload_json     TEXT,
        delivery_state                    TEXT NOT NULL DEFAULT '',
        delivery_claim_token              TEXT NOT NULL DEFAULT '',
        delivery_claimed_at               TEXT NOT NULL DEFAULT '',
        delivery_claim_owner              TEXT NOT NULL DEFAULT '',
        snoozed_until                     TEXT NOT NULL DEFAULT '',
        snoozed_fingerprint               TEXT NOT NULL DEFAULT '',
        updated_at                        TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (scope_key, thread_id),
        FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE TABLE external_codex_archives (
        scope_key        TEXT NOT NULL,
        session_id_lower TEXT NOT NULL,
        session_id       TEXT NOT NULL,
        archived_at      TEXT NOT NULL,
        title            TEXT NOT NULL DEFAULT '',
        cwd              TEXT NOT NULL DEFAULT '',
        branch           TEXT NOT NULL DEFAULT '',
        model            TEXT NOT NULL DEFAULT '',
        matched_via      TEXT NOT NULL DEFAULT 'repo',
        created_at       TEXT NOT NULL DEFAULT '',
        updated_at       TEXT NOT NULL DEFAULT '',
        file_size        INTEGER NOT NULL DEFAULT 0,
        resume_command   TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (scope_key, session_id_lower)
      ) WITHOUT ROWID;
      CREATE TABLE in_flight_locks (
        lock_kind    TEXT NOT NULL,
        lock_key     TEXT NOT NULL,
        owner_pid    INTEGER NOT NULL DEFAULT 0,
        claim_token  TEXT NOT NULL DEFAULT '',
        state        TEXT NOT NULL DEFAULT 'active',
        meta_json    TEXT NOT NULL DEFAULT '{}',
        claimed_at   TEXT NOT NULL,
        expires_at   INTEGER NOT NULL,
        PRIMARY KEY (lock_kind, lock_key)
      ) WITHOUT ROWID;
    `);
    v1Db
      .prepare('INSERT INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)')
      .run(1, '2026-12-01T00:00:00.000Z', 'Schema v1');
    v1Db
      .prepare('INSERT INTO coordinators (scope_key, conversation_id, workspace_path) VALUES (?, ?, ?)')
      .run(scopeKey, 'conv-coord-v1', repoA);
    v1Db
      .prepare(
        `INSERT INTO tasks (task_key, local_id, project_seq, workspace_key, coordinator_id, title, status, issue_ref, summary, created_at, updated_at, status_updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'pt-v1000001-tsk-001',
        'tsk-001',
        1,
        scopeKey,
        'conv-coord-v1',
        'Preserved V1 Task',
        'active',
        '#49',
        'Keep me across v2 upgrade',
        '2026-12-01T00:00:00.000Z',
        '2026-12-01T01:00:00.000Z',
        '2026-12-01T00:00:00.000Z',
      );
    v1Db.exec('PRAGMA user_version = 1;');
    v1Db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    v1Db.close();
  }

  // Plant a stale leftover registry.json without .sqlite-migrated.json!
  // Before the fix, isDbSchemaReady(v1) returned false against CURRENT_SCHEMA_VERSION=2 and would overwrite apt.db with stale JSON!
  writeFileSync(
    join(env.stateDir, 'registry.json'),
    JSON.stringify({
      version: 1,
      seq: 1,
      coordinators: {},
      tasks: {
        'pt-stale-tsk-999': {
          taskKey: 'pt-stale-tsk-999',
          localId: 'tsk-999',
          projectSeq: 999,
          workspaceKey: scopeKey,
          title: 'Stale JSON Task Must Never Overwrite V1 DB',
          status: 'active',
        },
      },
      threads: {},
      decisions: {},
    }),
    'utf8',
  );

  const migRes = ensureSqliteMigrated(env.stateDir);
  assert.equal(migRes.finalized, true, 'v1 DB with residual registry.json must finalize post-cutover, not overwrite');

  const db = openStoreDb(env.stateDir);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 2);
  const migRows = db.prepare('SELECT version FROM schema_migrations ORDER BY version ASC').all();
  assert.deepEqual(
    migRows.map((r) => Number(r.version)),
    [1, 2],
  );

  const cols = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name));
  assert.ok(cols.has('brief_path'), 'tasks table must have brief_path column after v1 -> v2');
  assert.ok(cols.has('docs_json'), 'tasks table must have docs_json column after v1 -> v2');
  assert.ok(cols.has('roadmap_summary_json'), 'tasks table must have roadmap_summary_json column after v1 -> v2');

  const tasksAfter = queryTasksByScope(db, scopeKey, { includeArchived: true });
  assert.equal(tasksAfter.length, 1);
  assert.equal(tasksAfter[0].taskKey, 'pt-v1000001-tsk-001');
  assert.equal(tasksAfter[0].title, 'Preserved V1 Task');
  assert.equal(tasksAfter[0].briefPath, '');
  assert.deepEqual(tasksAfter[0].docs, []);
  assert.equal(tasksAfter[0].roadmapSummary, null);

  // Idempotent reopen + snapshot round-trip with dossier columns
  closeStoreDb(env.stateDir);
  const reopened = openStoreDb(env.stateDir);
  assert.equal(Number(reopened.prepare('PRAGMA user_version').get().user_version), 2);

  runInWriteTransaction(reopened, (txDb) => {
    txDb
      .prepare('UPDATE tasks SET brief_path = ?, docs_json = ?, roadmap_summary_json = ? WHERE task_key = ?')
      .run(
        '.agents/tasks/tsk-001.md',
        JSON.stringify([{ id: 'doc-1', kind: 'file', label: 'Spec', target: 'docs/spec.md', addedAt: '2026-12-02T00:00:00.000Z' }]),
        JSON.stringify({ done: 1, total: 3, nextTodo: 'Step 2', updatedAt: '2026-12-02T00:00:00.000Z' }),
        'pt-v1000001-tsk-001',
      );
  });
  const regSnap = loadRegistry({ bypassCache: true });
  const rtTask = regSnap.tasks['pt-v1000001-tsk-001'];
  assert.equal(rtTask.briefPath, '.agents/tasks/tsk-001.md');
  assert.equal(rtTask.docs.length, 1);
  assert.equal(rtTask.docs[0].target, 'docs/spec.md');
  assert.deepEqual(rtTask.roadmapSummary, {
    done: 1,
    total: 3,
    nextTodo: 'Step 2',
    updatedAt: '2026-12-02T00:00:00.000Z',
  });
});

test('Task dossier templates, bilingual section updates, fenced checkbox parsing, git exclude, headless storage, and zero full-snapshot reads/writes', async (t) => {
  const env = createTempEnv(t, 'pt-dossier-core-');
  const repoZh = join(env.tempRoot, 'repo-zh');
  initGitRepo(repoZh);
  const scopeZh = normalizeKey(repoZh);
  const db = openStoreDb(env.stateDir);

  runInWriteTransaction(db, (txDb) => {
    txDb
      .prepare(
        'INSERT INTO coordinators (scope_key, conversation_id, workspace_path, repo_root) VALUES (?, ?, ?, ?)',
      )
      .run(scopeZh, 'conv-coord-zh', repoZh, repoZh);
    txDb
      .prepare(
        'INSERT INTO coordinators (scope_key, conversation_id, project_id) VALUES (?, ?, ?)',
      )
      .run('project:proj-headless', 'conv-coord-headless', 'proj-headless');
  });

  // Bilingual template generation
  const zhTpl = buildTaskDossierTemplate({
    localId: 'tsk-001',
    title: '实现任务档案抽屉',
    status: 'active',
    issueRef: '#49',
  });
  assert.ok(zhTpl.includes('## 背景与目标'));
  assert.ok(zhTpl.includes('## 解决方案'));
  assert.ok(zhTpl.includes('## 处理经过（时间线）'));
  assert.ok(zhTpl.includes('## 当前待办与路线图'));
  assert.ok(zhTpl.includes('## 关联文档与链接'));
  assert.equal(zhTpl.includes('\r'), false, 'template must use strict LF');
  assert.equal(parseDossierRoadmapSummary(zhTpl, '2026-12-02T00:00:00.000Z'), null);

  const enTpl = buildTaskDossierTemplate({
    localId: 'tsk-002',
    title: 'Implement Task Dossier Drawer',
    status: 'active',
  });
  assert.ok(enTpl.includes('## Background & Goals'));
  assert.ok(enTpl.includes('## Solution'));
  assert.ok(enTpl.includes('## Timeline'));
  assert.ok(enTpl.includes('## Roadmap & Todos'));
  assert.ok(enTpl.includes('## Linked Docs & References'));

  // Fenced code blocks ignored & todos section prioritized
  const fenceSample = [
    '# [tsk-001] Demo',
    '',
    '## 背景与目标',
    '- [ ] 背景里的任务不应该优先于待办段',
    '',
    '## 当前待办与路线图',
    '```markdown',
    '- [ ] code fence backtick item must be ignored',
    '- [x] code fence done item must be ignored',
    '```',
    '~~~txt',
    '- [ ] tilde fence item must be ignored',
    '~~~',
    '- [x] 第一步：SQLite v2 迁移',
    `- [ ] ${'第二步：'.repeat(30)}超出长度截断校验`,
    '- [ ] 第三步：Sidecar API',
    '',
  ].join('\n');
  const parsedFence = parseDossierRoadmapSummary(fenceSample, '2026-12-02T05:00:00.000Z');
  assert.ok(parsedFence);
  assert.equal(parsedFence.done, 1);
  assert.equal(parsedFence.total, 3);
  assert.ok(parsedFence.nextTodo.length <= 120);
  assert.ok(parsedFence.nextTodo.startsWith('第二步：'));
  assert.equal(parsedFence.updatedAt, '2026-12-02T05:00:00.000Z');

  // Create task via manageTasks and run dossier operations under zero-snapshot monitoring
  const created = await manageTasks({
    action: 'create',
    workspacePath: repoZh,
    coordinatorId: 'conv-coord-zh',
    title: '实现任务档案抽屉',
    issueRef: '#49',
  });
  const taskId = created.task.localId;
  assert.equal(taskId, 'tsk-001');

  resetDbPerfStats();

  // 1. Update background & solution
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoZh,
    coordinatorId: 'conv-coord-zh',
    taskId,
    section: 'background',
    mode: 'replace',
    content: '集中展示任务背景、方案、时间线与关联文档。',
  });
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoZh,
    coordinatorId: 'conv-coord-zh',
    taskId,
    section: 'solution',
    mode: 'replace',
    content: '采用 `.agents/tasks/tsk-NNN.md` 搭配 SQLite v2 索引。',
  });

  // 2. Timeline default append prepends at top and auto-formats threadId
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoZh,
    coordinatorId: 'conv-coord-zh',
    taskId,
    section: 'timeline',
    content: '完成 SQLite v2 schema 迁移',
    threadId: 'thr-001',
  });
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoZh,
    coordinatorId: 'conv-coord-zh',
    taskId,
    section: 'timeline',
    content: '完成 Sidecar 档案路由',
    threadId: 'thr-002',
  });

  // 3. Todos update syncs roadmapSummary into SQLite without touching /api/state disk reads
  const todoUpdate = await manageTasks({
    action: 'update_dossier',
    workspacePath: repoZh,
    coordinatorId: 'conv-coord-zh',
    taskId,
    section: 'todos',
    mode: 'replace',
    content: '- [x] 完成迁移\n- [ ] 实现抽屉 UI',
  });
  assert.equal(todoUpdate.task.briefPath, '.agents/tasks/tsk-001.md');
  assert.equal(todoUpdate.task.roadmapSummary.done, 1);
  assert.equal(todoUpdate.task.roadmapSummary.total, 2);
  assert.equal(todoUpdate.task.roadmapSummary.nextTodo, '实现抽屉 UI');

  const dossierPath = join(repoZh, '.agents', 'tasks', 'tsk-001.md');
  assert.equal(existsSync(dossierPath), true);
  const rawMd = readFileSync(dossierPath, 'utf8');
  assert.equal(rawMd.includes('\r'), false, 'written dossier must be strict LF');
  assert.ok(rawMd.includes('（关联 `thr-001`）'));
  assert.ok(rawMd.includes('（关联 `thr-002`）'));
  const idxThr2 = rawMd.indexOf('thr-002');
  const idxThr1 = rawMd.indexOf('thr-001');
  assert.ok(idxThr2 >= 0 && idxThr1 > idxThr2, 'newest timeline entry must be prepended at top');

  // Verify .git/info/exclude protects .agents/tasks/
  const excludeText = readFileSync(join(repoZh, '.git', 'info', 'exclude'), 'utf8');
  assert.ok(excludeText.includes('.agents/tasks/'));
  const gitStatus = execFileSync('git', ['status', '--porcelain'], { cwd: repoZh, encoding: 'utf8' });
  assert.equal(gitStatus.trim(), '', '.agents/tasks/ must remain untracked-ignored in git status');

  // Verify buildCompactTaskSummary + computeTasksDigest carry dossier metadata and /api/state does NOT read disk
  const prevDigest = buildCachedStateSnapshot({ workspacePath: repoZh, coordinatorId: 'conv-coord-zh', compact: true }).tasksDigest;
  writeFileSync(dossierPath, '# Mutated on disk only\n- [ ] Disk only item\n', 'utf8');
  const stateAfterDiskMutation = buildCachedStateSnapshot({
    workspacePath: repoZh,
    coordinatorId: 'conv-coord-zh',
    compact: true,
  });
  assert.equal(
    stateAfterDiskMutation.tasksDigest,
    prevDigest,
    '/api/state cached snapshot MUST NOT read .agents/tasks/*.md from disk',
  );
  assert.equal(stateAfterDiskMutation.tasks[0].roadmapSummary.done, 1);
  assert.equal(stateAfterDiskMutation.tasks[0].roadmapSummary.total, 2);

  // Verify normalizeTaskRecord / cloneTaskRecord / computeTasksDigest include dossier metadata
  const normTask = normalizeTaskRecord(todoUpdate.task);
  const clonedTask = cloneTaskRecord(normTask);
  assert.deepEqual(clonedTask.roadmapSummary, normTask.roadmapSummary);
  clonedTask.roadmapSummary.done = 99;
  assert.equal(normTask.roadmapSummary.done, 1, 'cloneTaskRecord must deep clone roadmapSummary');
  const summaryA = buildCompactTaskSummary(normTask, { tasks: {}, threads: {} });
  const summaryB = buildCompactTaskSummary(
    { ...normTask, roadmapSummary: { ...normTask.roadmapSummary, done: 2 } },
    { tasks: {}, threads: {} },
  );
  assert.notEqual(computeTasksDigest([summaryA], 0), computeTasksDigest([summaryB], 0));

  // Verify > 256 KB write rejection
  assert.throws(
    () =>
      updateTaskDossierSection({
        db,
        task: normTask,
        baseDir: repoZh,
        repoRoot: repoZh,
        scopeKey: scopeZh,
        section: 'full',
        mode: 'replace',
        content: 'x'.repeat(256 * 1024 + 10),
      }),
    /256\s*KB|size limit|exceeds/i,
  );

  // Verify get_dossier & headless project fallback path
  const headlessTask = await manageTasks({
    action: 'create',
    workspaceKey: 'project:proj-headless',
    coordinatorId: 'conv-coord-headless',
    projectId: 'proj-headless',
    title: 'Headless Dossier Task',
  });
  const headlessInit = await manageTasks({
    action: 'get_dossier',
    workspaceKey: 'project:proj-headless',
    coordinatorId: 'conv-coord-headless',
    projectId: 'proj-headless',
    taskId: headlessTask.task.localId,
    createIfMissing: true,
  });
  assert.equal(headlessInit.dossier.exists, true);
  assert.ok(
    headlessInit.dossier.absPath.includes(join(env.stateDir, 'task-dossiers')),
    `headless dossier must live under <stateDir>/task-dossiers/, got ${headlessInit.dossier.absPath}`,
  );
  assert.equal(existsSync(headlessInit.dossier.absPath), true);

  const perf = getDbPerfStats();
  assert.equal(perf.fullSnapshotReads, 0, 'dossier ops must perform zero fullSnapshotReads');
  assert.equal(perf.fullSnapshotWrites, 0, 'dossier ops must perform zero fullSnapshotWrites');
});

test('resolveSafeWorkspaceFilePath & attach_doc / detach_doc enforce path/symlink/URL security boundaries, dedup, and 20-doc cap', async (t) => {
  const env = createTempEnv(t, 'pt-dossier-sec-');
  const repoA = join(env.tempRoot, 'repo-sec');
  const outsideDir = join(env.tempRoot, 'outside-secret');
  initGitRepo(repoA);
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET\n', 'utf8');
  mkdirSync(join(repoA, 'docs'), { recursive: true });
  writeFileSync(join(repoA, 'docs', 'spec.md'), '# Spec\n', 'utf8');
  writeFileSync(join(repoA, 'docs', 'huge.md'), 'a'.repeat(256 * 1024 + 1), 'utf8');

  // Invalid path syntax rejections
  for (const badPath of [
    '',
    '   ',
    'docs/a\x00b.md',
    'docs/a\nb.md',
    'docs/spec.md:ads',
    '/etc/passwd',
    'C:\\Windows\\System32\\drivers\\etc\\hosts',
    '\\\\evil-server\\share\\file.md',
    '../outside-secret/secret.txt',
    'docs/../../outside-secret/secret.txt',
    '.git/config',
    '.GIT/HEAD',
    'docs/.git/info/exclude',
    'docs/spec.md.',
    'docs/spec.md ',
    'docs./spec.md',
    'docs /spec.md',
  ]) {
    assert.throws(() => resolveSafeWorkspaceFilePath(repoA, badPath), `Must reject unsafe path: ${badPath}`);
  }

  // In-workspace symlink/junction pointing into .git must also be rejected (SYMLINK_ESCAPE)
  const gitAliasDir = join(repoA, 'docs', 'git-alias');
  let gitAliasOk = false;
  try {
    symlinkSync(join(repoA, '.git'), gitAliasDir, process.platform === 'win32' ? 'junction' : 'dir');
    gitAliasOk = true;
  } catch {
    gitAliasOk = false;
  }
  if (gitAliasOk) {
    assert.throws(
      () => resolveSafeWorkspaceFilePath(repoA, 'docs/git-alias/HEAD'),
      (err) => err?.code === 'SYMLINK_ESCAPE',
      'In-workspace symlink/junction into .git must be rejected with SYMLINK_ESCAPE',
    );
  }

  // Oversize file rejection (> 256 KB)
  assert.throws(
    () => resolveSafeWorkspaceFilePath(repoA, 'docs/huge.md'),
    /exceeds|256\s*KB|size limit/i,
  );
  // Directory rejection
  assert.throws(() => resolveSafeWorkspaceFilePath(repoA, 'docs'), /not a regular file/i);

  // Ancestor symlink / Windows junction escape rejection
  const linkDir = join(repoA, 'docs', 'escaped-dir');
  let junctionOk = false;
  try {
    symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    junctionOk = true;
  } catch {
    junctionOk = false;
  }
  if (junctionOk) {
    assert.throws(
      () => resolveSafeWorkspaceFilePath(repoA, 'docs/escaped-dir/secret.txt'),
      (err) => err?.code === 'SYMLINK_ESCAPE',
      'Must reject junction/symlink ancestor escape with SYMLINK_ESCAPE',
    );
  }

  // File symlink escape rejection (best-effort if OS permits file symlink creation)
  const linkFile = join(repoA, 'docs', 'escaped-file.txt');
  let fileLinkOk = false;
  try {
    symlinkSync(join(outsideDir, 'secret.txt'), linkFile, 'file');
    fileLinkOk = true;
  } catch {
    fileLinkOk = false;
  }
  if (fileLinkOk) {
    assert.throws(
      () => resolveSafeWorkspaceFilePath(repoA, 'docs/escaped-file.txt'),
      (err) => err?.code === 'SYMLINK_ESCAPE',
      'Must reject symlinked file with SYMLINK_ESCAPE',
    );
  }

  const db = openStoreDb(env.stateDir);
  const scopeKey = normalizeKey(repoA);
  runInWriteTransaction(db, (txDb) => {
    txDb
      .prepare('INSERT INTO coordinators (scope_key, conversation_id, workspace_path, repo_root) VALUES (?, ?, ?, ?)')
      .run(scopeKey, 'conv-coord-sec', repoA, repoA);
  });

  const created = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-sec',
    title: 'Security Doc Test',
  });

  // Unsafe URLs must be rejected
  for (const badUrl of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'http://example.com/insecure',
    'https://example.com/has space',
    'https://example.com/"quote"',
    'https://example.com/<tag>',
    'https://example.com/`cmd`',
    'https://example.com/a\\b',
    `https://example.com/${'a'.repeat(490)}`,
  ]) {
    await assert.rejects(
      () =>
        manageTasks({
          action: 'attach_doc',
          workspacePath: repoA,
          coordinatorId: 'conv-coord-sec',
          taskId: created.task.localId,
          target: badUrl,
        }),
      /invalid|unsafe|https|exceed|rejected|not allowed/i,
      `attach_doc must reject unsafe target ${badUrl}`,
    );
  }

  // Deduplication by (kind, normalizedTarget)
  const a1 = await manageTasks({
    action: 'attach_doc',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-sec',
    taskId: created.task.localId,
    target: './docs/spec.md',
    label: 'Design Spec',
  });
  assert.equal(a1.task.docs.length, 1);
  assert.equal(a1.doc.target, 'docs/spec.md');

  const a1Dup = await manageTasks({
    action: 'attach_doc',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-sec',
    taskId: created.task.localId,
    target: 'docs/spec.md',
  });
  assert.equal(a1Dup.deduplicated, true);
  assert.equal(a1Dup.task.docs.length, 1);

  // Enforce 20-doc limit (19 more -> total 20; 21st rejected)
  for (let i = 2; i <= 20; i += 1) {
    const res = await manageTasks({
      action: 'attach_doc',
      workspacePath: repoA,
      coordinatorId: 'conv-coord-sec',
      taskId: created.task.localId,
      docKind: 'url',
      target: `https://github.com/agy-plugins/APT/issues/${i}`,
      label: `Issue #${i}`,
    });
    assert.equal(res.task.docs.length, i);
  }
  await assert.rejects(
    () =>
      manageTasks({
        action: 'attach_doc',
        workspacePath: repoA,
        coordinatorId: 'conv-coord-sec',
        taskId: created.task.localId,
        docKind: 'url',
        target: 'https://github.com/agy-plugins/APT/issues/21',
      }),
    /20|maximum|limit/i,
  );

  // Detach by docId and by target
  const det1 = await manageTasks({
    action: 'detach_doc',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-sec',
    taskId: created.task.localId,
    docId: a1.doc.id,
  });
  assert.equal(det1.task.docs.length, 19);
  assert.equal(det1.detachedDoc.id, a1.doc.id);

  const det2 = await manageTasks({
    action: 'detach_doc',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-sec',
    taskId: created.task.localId,
    target: 'https://github.com/agy-plugins/APT/issues/2',
  });
  assert.equal(det2.task.docs.length, 18);

  // docKind 'memory' and 'dossier' are accepted
  mkdirSync(join(repoA, '.agents', 'memory'), { recursive: true });
  writeFileSync(join(repoA, '.agents', 'memory', 'arch.md'), '# Arch\n', 'utf8');
  const memDoc = await manageTasks({
    action: 'attach_doc',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-sec',
    taskId: created.task.localId,
    docKind: 'memory',
    target: '.agents/memory/arch.md',
    label: 'Architecture Memory',
  });
  assert.equal(memDoc.doc.kind, 'memory');

  const dossierDoc = await manageTasks({
    action: 'attach_doc',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-sec',
    taskId: created.task.localId,
    docKind: 'dossier',
    target: 'docs/spec.md',
    label: 'Dossier Spec',
  });
  assert.equal(dossierDoc.doc.kind, 'dossier');
});

test('dispatchThread(taskId) copies .agents/tasks/<localId>.md into clean Worktree (dirtyCount=0) and buildWorkerPrompt preserves baseline bytes when no dossier/docs', async (t) => {
  const env = createTempEnv(t, 'pt-dossier-dispatch-');
  const repoA = join(env.tempRoot, 'repo-dispatch');
  initGitRepo(repoA);
  const ls = await startMockLs(t, {
    conversations: {
      'conv-coord-disp': {
        id: 'conv-coord-disp',
        state: { runState: 'RUN_STATE_IDLE' },
        metadata: { projectId: 'proj-disp', environmentId: 'env-1' },
      },
    },
  });
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';

  await initCoordinator({
    workspacePath: repoA,
    conversationId: 'conv-coord-disp',
    projectId: 'proj-disp',
  });

  // Baseline prompt byte-for-byte parity when taskContext has no dossier/docs
  const baselineNoTask = buildWorkerPrompt({
    threadId: 'thr-001',
    localId: 'thr-001',
    title: '实现功能',
    taskPrompt: '请完成任务。',
    repoRoot: repoA,
    worktreePath: join(env.tempRoot, '.worktrees', 'repo-dispatch', 'thr-001'),
    branch: 'thread/thr-001-test',
    baseRef: 'main',
    taskContext: { taskKey: 'pt-x-tsk-001', localId: 'tsk-001', title: '总任务', issueRef: '#49' },
  });
  const baselineWithEmptyDossierFields = buildWorkerPrompt({
    threadId: 'thr-001',
    localId: 'thr-001',
    title: '实现功能',
    taskPrompt: '请完成任务。',
    repoRoot: repoA,
    worktreePath: join(env.tempRoot, '.worktrees', 'repo-dispatch', 'thr-001'),
    branch: 'thread/thr-001-test',
    baseRef: 'main',
    taskContext: {
      taskKey: 'pt-x-tsk-001',
      localId: 'tsk-001',
      title: '总任务',
      issueRef: '#49',
      briefPath: '',
      docs: [],
      roadmapSummary: null,
    },
  });
  assert.equal(baselineWithEmptyDossierFields, baselineNoTask, 'buildWorkerPrompt must remain 100% byte-identical without dossier/docs');
  assert.equal(baselineNoTask.includes('关联任务档案与文档'), false);

  // Create task with dossier + doc, then dispatch a Worktree thread
  const taskRes = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-disp',
    title: '实现任务档案抽屉',
    issueRef: '#49',
  });
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-disp',
    taskId: taskRes.task.localId,
    section: 'todos',
    mode: 'replace',
    content: '- [x] 设计数据结构\n- [ ] 实现 API',
  });
  writeFileSync(join(repoA, 'README.md'), '# Demo\n', 'utf8');
  await manageTasks({
    action: 'attach_doc',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-disp',
    taskId: taskRes.task.localId,
    target: 'README.md',
    label: 'Project README',
  });

  const dispatched = await dispatchThread({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-disp',
    taskId: taskRes.task.localId,
    title: '执行 Worktree 子任务',
    taskPrompt: '请实现后端接口。',
    createWorktree: true,
  });
  assert.equal(dispatched.git.dirtyCount, 0, 'worktree must remain clean (dirtyCount === 0)');
  const wtDossier = join(dispatched.worktreePath, '.agents', 'tasks', `${taskRes.task.localId}.md`);
  assert.equal(existsSync(wtDossier), true, 'syncRulesIntoWorktree must copy .agents/tasks/<localId>.md into worktree');
  const wtGitStatus = execFileSync('git', ['status', '--porcelain'], {
    cwd: dispatched.worktreePath,
    encoding: 'utf8',
  });
  assert.equal(wtGitStatus.trim(), '', 'git status in worktree must ignore .agents/tasks/');

  const sentText =
    ls.sendCalls.at(-1)?.items?.[0]?.text ||
    ls.createCalls.at(-1)?.prompt?.[0]?.text ||
    '';
  const dossierIdx = sentText.indexOf('## 关联任务档案与文档');
  const instrIdx = sentText.indexOf('## 任务指令');
  assert.ok(dossierIdx >= 0 && instrIdx > dossierIdx, 'dossier section must appear before ## 任务指令');
  assert.ok(sentText.includes('Project README'));
  const split = splitWorkerAssignment(sentText);
  assert.ok(split);
  assert.equal(split.taskText, '请实现后端接口。');

  // Custom .agents/tasks/*.md briefPath is prioritized when copying into clean Worktree
  const customTask = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-disp',
    title: '自定义档案路径任务',
  });
  await manageTasks({
    action: 'update_dossier',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-disp',
    taskId: customTask.task.localId,
    briefPath: '.agents/tasks/custom-brief.md',
    section: 'background',
    mode: 'replace',
    content: 'Custom dossier content',
  });
  const customDispatched = await dispatchThread({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-disp',
    taskId: customTask.task.localId,
    title: '自定义路径子任务',
    taskPrompt: '请按自定义档案执行。',
    createWorktree: true,
  });
  assert.equal(customDispatched.git.dirtyCount, 0);
  const wtCustomBrief = join(customDispatched.worktreePath, '.agents', 'tasks', 'custom-brief.md');
  assert.equal(existsSync(wtCustomBrief), true, 'syncRulesIntoWorktree must copy custom .agents/tasks/*.md briefPath');
  assert.ok(readFileSync(wtCustomBrief, 'utf8').includes('Custom dossier content'));
});

test('MCP manage_tasks exposes 11 actions and enforces dossier ops + fail-closed cross-project & retired coordinator guards', async (t) => {
  const env = createTempEnv(t, 'pt-dossier-mcp-');
  const repoA = join(env.tempRoot, 'repo-mcp-a');
  const repoB = join(env.tempRoot, 'repo-mcp-b');
  initGitRepo(repoA);
  initGitRepo(repoB);
  const scopeA = normalizeKey(repoA);
  const scopeB = normalizeKey(repoB);
  const agentLog = join(env.tempRoot, 'agentapi.log');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(env.tempRoot, agentLog);

  mutateRegistry((reg) => {
    reg.coordinators[scopeA] = {
      key: scopeA,
      conversationId: 'conv-a-active',
      projectId: 'proj-a',
      workspacePath: repoA,
      repoRoot: repoA,
      retiredCoordinatorIds: ['conv-a-retired'],
    };
    reg.coordinators[scopeB] = {
      key: scopeB,
      conversationId: 'conv-b-active',
      projectId: 'proj-b',
      workspacePath: repoB,
      repoRoot: repoB,
    };
  });

  writeFileSync(join(repoA, 'DESIGN.md'), '# Design\n', 'utf8');

  const msgs = await callMcpBatch(env, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'create',
          workspacePath: repoA,
          coordinatorId: 'conv-a-active',
          title: 'MCP 档案测试',
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'update_dossier',
          workspacePath: repoA,
          coordinatorId: 'conv-a-active',
          taskId: 'tsk-001',
          section: 'todos',
          mode: 'replace',
          content: '- [x] Done step\n- [ ] Next MCP step',
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'attach_doc',
          workspacePath: repoA,
          coordinatorId: 'conv-a-active',
          taskId: 'tsk-001',
          target: 'DESIGN.md',
          label: 'Design Doc',
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'get_dossier',
          workspacePath: repoA,
          coordinatorId: 'conv-a-active',
          taskId: 'tsk-001',
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'detach_doc',
          workspacePath: repoA,
          coordinatorId: 'conv-a-active',
          taskId: 'tsk-001',
          target: 'DESIGN.md',
        },
      },
    },
    // Fail-closed cross-project & retired coordinator
    {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'get_dossier',
          workspacePath: repoB,
          coordinatorId: 'conv-b-active',
          taskId: 'tsk-001',
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'update_dossier',
          workspacePath: repoA,
          coordinatorId: 'conv-a-retired',
          taskId: 'tsk-001',
          section: 'background',
          content: 'Hijack',
        },
      },
    },
  ]);

  const byId = new Map(msgs.map((m) => [m.id, m.result]));
  const manageTasksTool = byId.get(2).tools.find((x) => x.name === 'manage_tasks');
  assert.deepEqual(manageTasksTool.inputSchema.properties.action.enum, [
    'create',
    'update',
    'list',
    'link_thread',
    'unlink_thread',
    'complete',
    'archive',
    'get_dossier',
    'update_dossier',
    'attach_doc',
    'detach_doc',
  ]);
  for (const prop of ['briefPath', 'section', 'mode', 'content', 'docId', 'docKind', 'label', 'target', 'createIfMissing']) {
    assert.ok(manageTasksTool.inputSchema.properties[prop], `manage_tasks schema must expose ${prop}`);
  }
  assert.ok(manageTasksTool.inputSchema.properties.docKind.enum.includes('memory'));
  assert.ok(manageTasksTool.inputSchema.properties.docKind.enum.includes('dossier'));

  assert.notEqual(byId.get(4).isError, true);
  assert.equal(byId.get(4).structuredContent.task.roadmapSummary.nextTodo, 'Next MCP step');
  assert.notEqual(byId.get(5).isError, true);
  assert.equal(byId.get(5).structuredContent.doc.target, 'DESIGN.md');
  assert.notEqual(byId.get(6).isError, true);
  assert.equal(byId.get(6).structuredContent.dossier.exists, true);
  assert.equal(byId.get(6).structuredContent.dossier.docs.length, 1);
  assert.notEqual(byId.get(7).isError, true);
  assert.equal(byId.get(7).structuredContent.task.docs.length, 0);

  assert.equal(byId.get(8).isError, true, 'cross-project get_dossier must fail closed');
  assert.equal(byId.get(9).isError, true, 'retired coordinator update_dossier must fail closed');
});

test('DOSSIER_SECTION_DEFS.todos new English & Traditional Chinese aliases work in parseDossierRoadmapSummary and update_dossier(section="todos")', async (t) => {
  const env = createTempEnv(t, 'pt-dossier-todos-aliases-');
  const repoDir = join(env.tempRoot, 'repo-aliases');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);
  const db = openStoreDb(env.stateDir);
  runInWriteTransaction(db, (txDb) => {
    txDb
      .prepare(
        'INSERT INTO coordinators (scope_key, conversation_id, workspace_path, repo_root) VALUES (?, ?, ?, ?)',
      )
      .run(scopeKey, 'conv-coord-alias', repoDir, repoDir);
  });

  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-alias',
    title: 'Alias Coverage Task',
  });
  const taskId = created.task.localId;

  const newAliases = [
    'Current Todos & Roadmap',
    'Current Roadmap & Todos',
    '當前待辦與路線圖',
    '待辦與路線圖',
    '待辦事項',
    '路線圖',
  ];

  for (const heading of newAliases) {
    const sampleMd = [
      `# [${taskId}] Alias Coverage`,
      '',
      '## Background & Goals',
      '- [ ] Decoy outside todos section',
      '',
      `## ${heading}`,
      '- [x] Done step',
      '- [ ] Next alias item `thr-113`',
      '',
      '## Linked Docs & References',
      '- Spec',
      '',
    ].join('\n');

    const parsed = parseDossierRoadmapSummary(sampleMd, '2026-12-03T00:00:00.000Z');
    assert.ok(parsed, `parseDossierRoadmapSummary should parse heading "${heading}"`);
    assert.equal(parsed.done, 1, `done count for "${heading}"`);
    assert.equal(parsed.total, 2, `total count for "${heading}"`);
    assert.equal(parsed.nextTodo, 'Next alias item `thr-113`', `nextTodo for "${heading}"`);

    await manageTasks({
      action: 'update_dossier',
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-alias',
      taskId,
      section: 'full',
      mode: 'replace',
      content: sampleMd,
    });
    const updated = await manageTasks({
      action: 'update_dossier',
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-alias',
      taskId,
      section: 'todos',
      mode: 'append',
      content: '- [ ] Appended step',
    });
    const nextContent = updated.dossier.content;
    const h2Count = (nextContent.match(/^##\s+/gm) || []).length;
    assert.equal(h2Count, 3, `update_dossier(section="todos") must update "${heading}" in place without adding a duplicate section`);
    assert.ok(nextContent.includes(`## ${heading}\n\n- [x] Done step\n- [ ] Next alias item \`thr-113\`\n- [ ] Appended step`));
    assert.equal(updated.task.roadmapSummary.total, 3);
    assert.equal(updated.task.roadmapSummary.done, 1);
  }
});

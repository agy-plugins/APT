import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  assertNodeSqliteRuntime,
  BUSY_TIMEOUT_MS,
  checkNodeSqliteRuntime,
  checkpointStoreDb,
  closeStoreDb,
  CURRENT_SCHEMA_VERSION,
  DB_FILENAME,
  getActiveStoreDbInfo,
  getDbCacheStamp,
  getDbPerfStats,
  MIN_NODE_VERSION,
  openRawDatabase,
  openStoreDb,
  readRegistrySnapshotFromDb,
  resetDbPerfStats,
  runInWriteTransaction,
  SCHEMA_TABLES,
  WAL_AUTOCHECKPOINT_PAGES,
  WAL_PASSIVE_WRITE_INTERVAL,
  writeRegistrySnapshotToDb,
} from '../lib/db.mjs';
import {
  archiveExternalCodexSessionsInStore,
  readExternalCodexArchives,
} from '../lib/engines/codex-external-archives.mjs';
import { getStateDir } from '../lib/ls-client.mjs';
import { loadRegistry, saveRegistry } from '../lib/store.mjs';

const execFileAsync = promisify(execFile);
const WORKTREE_ROOT = join(import.meta.dirname, '..');
const DB_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'db.mjs')).href;
const STORE_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'store.mjs')).href;
const LS_CLIENT_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'ls-client.mjs')).href;

function makeIsolatedEnv(t, prefix = 'pt-sqlite-db-') {
  const root = makeTestTempDir(prefix);
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;

  t.after(() => {
    try {
      closeStoreDb();
    } catch {
      // Best-effort close on test cleanup
    }
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    removeTestTempDir(root);
  });

  return { root, geminiDir, appDataDir, stateDir };
}

test('SQLite WAL schema: exact PRAGMA order/values, 13 tables & indexes, user_version + schema_migrations double-check, and FK cascades', (t) => {
  const { stateDir } = makeIsolatedEnv(t, 'pt-sqlite-schema-');
  const db = openStoreDb(stateDir);

  assert.equal(existsSync(join(stateDir, DB_FILENAME)), true);
  assert.equal(Number(db.prepare('PRAGMA busy_timeout').get().timeout), BUSY_TIMEOUT_MS);
  assert.equal(String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
  assert.equal(Number(db.prepare('PRAGMA synchronous').get().synchronous), 1);
  assert.equal(Number(db.prepare('PRAGMA foreign_keys').get().foreign_keys), 1);
  assert.equal(Number(db.prepare('PRAGMA temp_store').get().temp_store), 2);
  assert.equal(Number(db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint), WAL_AUTOCHECKPOINT_PAGES);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), CURRENT_SCHEMA_VERSION);

  const tableRows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
    .all()
    .map((r) => String(r.name));
  for (const tbl of SCHEMA_TABLES) {
    assert.ok(tableRows.includes(tbl), `Missing expected schema table ${tbl}`);
  }
  assert.equal(SCHEMA_TABLES.length, 13);

  const indexRows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
    .all()
    .map((r) => String(r.name));
  for (const idx of [
    'idx_tasks_scope_status',
    'idx_threads_scope_active',
    'idx_threads_active_global',
    'idx_threads_conv_id',
    'idx_threads_coord_active',
    'idx_threads_scope_local_id',
    'idx_ttl_task_order',
    'idx_ttl_scope',
    'idx_decisions_scope_status',
    'idx_decisions_thread',
    'idx_dismissed_auto_thread',
    'idx_wd_pending',
    'idx_ext_codex_scope',
    'idx_locks_expires',
  ]) {
    assert.ok(indexRows.includes(idx), `Missing expected index ${idx}`);
  }

  const migRow = db
    .prepare('SELECT version, applied_at, description FROM schema_migrations WHERE version = ?')
    .get(CURRENT_SCHEMA_VERSION);
  assert.ok(migRow);
  assert.equal(Number(migRow.version), CURRENT_SCHEMA_VERSION);

  // Verify foreign key cascade on task_thread_links & watchdog_threads
  runInWriteTransaction(db, (txDb) => {
    txDb
      .prepare('INSERT INTO tasks (task_key, workspace_key, title) VALUES (?, ?, ?)')
      .run('tsk-fk-1', '/repo-fk', 'FK Task');
    txDb
      .prepare('INSERT INTO threads (thread_id, workspace_key, coordinator_id, title) VALUES (?, ?, ?, ?)')
      .run('thr-fk-1', '/repo-fk', 'coord-fk', 'FK Thread');
    txDb
      .prepare('INSERT INTO task_thread_links (thread_id, task_key, scope_key) VALUES (?, ?, ?)')
      .run('thr-fk-1', 'tsk-fk-1', '/repo-fk');
    txDb
      .prepare('INSERT INTO watchdog_threads (scope_key, thread_id, state) VALUES (?, ?, ?)')
      .run('/repo-fk', 'thr-fk-1', 'watching');
  });

  assert.equal(Number(db.prepare('SELECT COUNT(*) AS cnt FROM task_thread_links').get().cnt), 1);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS cnt FROM watchdog_threads').get().cnt), 1);

  runInWriteTransaction(db, (txDb) => {
    txDb.prepare('DELETE FROM threads WHERE thread_id = ?').run('thr-fk-1');
  });
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS cnt FROM task_thread_links').get().cnt), 0);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS cnt FROM watchdog_threads').get().cnt), 0);

  // Simulate user_version present but schema_migrations row missing -> self-heals on reopen
  runInWriteTransaction(db, (txDb) => {
    txDb.prepare('DELETE FROM schema_migrations').run();
  });
  closeStoreDb(stateDir);
  const reopened = openStoreDb(stateDir);
  const healedMig = reopened
    .prepare('SELECT version FROM schema_migrations WHERE version = ?')
    .get(CURRENT_SCHEMA_VERSION);
  assert.equal(Number(healedMig?.version), CURRENT_SCHEMA_VERSION);
});

test('runInWriteTransaction uses BEGIN IMMEDIATE, rolls back on error, supports nested SAVEPOINT, retries BUSY/LOCKED, and checkpoints cleanly', (t) => {
  const { stateDir } = makeIsolatedEnv(t, 'pt-sqlite-tx-');
  const db = openStoreDb(stateDir);
  resetDbPerfStats();

  // Rollback on uncaught error leaves DB untouched
  assert.throws(() => {
    runInWriteTransaction(db, (txDb) => {
      txDb
        .prepare("INSERT OR REPLACE INTO sequences (kind, scope_key, next_val) VALUES ('global_thread', '__global__', ?)")
        .run(99);
      throw new Error('forced_rollback');
    });
  }, /forced_rollback/);

  const afterRollback = db
    .prepare("SELECT next_val FROM sequences WHERE kind = 'global_thread' AND scope_key = '__global__'")
    .get();
  assert.equal(afterRollback, undefined);

  // Nested SAVEPOINT rollback can be caught cleanly inside outer transaction
  runInWriteTransaction(db, (outerDb) => {
    outerDb
      .prepare("INSERT OR REPLACE INTO sequences (kind, scope_key, next_val) VALUES ('global_thread', '__global__', ?)")
      .run(42);
    assert.throws(() => {
      runInWriteTransaction(outerDb, (innerDb) => {
        innerDb
          .prepare("INSERT OR REPLACE INTO sequences (kind, scope_key, next_val) VALUES ('global_thread', '__global__', ?)")
          .run(777);
        throw new Error('inner_abort');
      });
    }, /inner_abort/);
  });

  const afterNested = db
    .prepare("SELECT next_val FROM sequences WHERE kind = 'global_thread' AND scope_key = '__global__'")
    .get();
  assert.equal(Number(afterNested?.next_val), 42);

  // Transient SQLITE_BUSY / SQLITE_LOCKED retry succeeds cleanly up to maxRetries=3
  let busyAttempts = 0;
  const retryResult = runInWriteTransaction(
    db,
    (txDb) => {
      busyAttempts += 1;
      if (busyAttempts <= 2) {
        const err = new Error('database is locked');
        err.code = 'ERR_SQLITE_ERROR';
        err.errcode = busyAttempts === 1 ? 5 : 6;
        throw err;
      }
      txDb
        .prepare("INSERT OR REPLACE INTO sequences (kind, scope_key, next_val) VALUES ('global_decision', '__global__', ?)")
        .run(7);
      return 'retried_ok';
    },
    { maxRetries: 3, retryDelaysMs: [2, 2, 2] },
  );
  assert.equal(retryResult, 'retried_ok');
  assert.equal(busyAttempts, 3);

  // Exceeding maxRetries throws final BUSY error without corrupting outer connection
  assert.throws(
    () =>
      runInWriteTransaction(
        db,
        () => {
          const err = new Error('database is locked persistent');
          err.errcode = 5;
          throw err;
        },
        { maxRetries: 2, retryDelaysMs: [1, 1] },
      ),
    /database is locked persistent/,
  );

  // Trigger PASSIVE checkpoint interval across WAL_PASSIVE_WRITE_INTERVAL writes + explicit TRUNCATE checkpoint
  for (let i = 0; i < WAL_PASSIVE_WRITE_INTERVAL; i += 1) {
    runInWriteTransaction(db, (txDb) => {
      txDb
        .prepare("INSERT OR REPLACE INTO sequences (kind, scope_key, next_val) VALUES ('project_thread', 'ckpt', ?)")
        .run(i + 1);
    });
  }
  assert.ok(getDbPerfStats().writeTxns >= WAL_PASSIVE_WRITE_INTERVAL + 2);

  const passiveRes = checkpointStoreDb(stateDir, 'PASSIVE');
  assert.equal(passiveRes.ok, true);
  assert.equal(passiveRes.mode, 'PASSIVE');

  const truncateRes = checkpointStoreDb(stateDir, 'TRUNCATE');
  assert.equal(truncateRes.ok, true);
  assert.equal(truncateRes.mode, 'TRUNCATE');
  const walPath = `${join(stateDir, DB_FILENAME)}-wal`;
  if (existsSync(walPath)) {
    assert.equal(statSync(walPath).size, 0);
  }
});

test('single active connection slot synchronously closes old handle on stateDir switch and releases Windows locks for removeTestTempDir', () => {
  const boxA = makeTestTempDir('pt-sqlite-slot-a-');
  const boxB = makeTestTempDir('pt-sqlite-slot-b-');
  const stateA = join(boxA, 'apt');
  const stateB = join(boxB, 'apt');
  try {
    const dbA = openStoreDb(stateA);
    runInWriteTransaction(dbA, (txDb) => {
      writeRegistrySnapshotToDb(txDb, {
        version: 1,
        seq: 1,
        coordinators: {},
        threads: { 'thr-slot-a': { threadId: 'thr-slot-a', workspaceKey: '/a', coordinatorId: 'c1', archived: false } },
        decisions: {},
      });
    });
    assert.equal(getActiveStoreDbInfo().open, true);
    assert.equal(existsSync(join(stateA, DB_FILENAME)), true);

    // Switching to stateB MUST close stateA handle synchronously first -> zero EBUSY on Windows rmSync!
    const dbB = openStoreDb(stateB);
    runInWriteTransaction(dbB, (txDb) => {
      writeRegistrySnapshotToDb(txDb, {
        version: 1,
        seq: 2,
        coordinators: {},
        threads: {},
        decisions: {},
      });
    });

    const removedA = removeTestTempDir(boxA);
    assert.equal(removedA, true, 'Switching active slot must release old Windows SQLite handle immediately');
    assert.equal(existsSync(boxA), false);

    // Removing boxB WITHOUT manual closeStoreDb() must also succeed via test-tmp hook!
    const removedB = removeTestTempDir(boxB);
    assert.equal(removedB, true, 'removeTestTempDir must auto-close active SQLite handle before rmSync');
    assert.equal(existsSync(boxB), false);
    assert.equal(getActiveStoreDbInfo().open, false);
  } finally {
    closeStoreDb();
    removeTestTempDir(boxA);
    removeTestTempDir(boxB);
  }
});

test('3-process Windows WAL concurrency stress test: 2 long-lived writers + 6 short-lived hooks run with zero BUSY errors and 100% consistent state', async (t) => {
  const { root, geminiDir, appDataDir, stateDir } = makeIsolatedEnv(t, 'pt-sqlite-stress-');
  const dbPath = join(stateDir, DB_FILENAME);

  const seedDb = openRawDatabase(dbPath);
  try {
    runInWriteTransaction(seedDb, (txDb) => {
      writeRegistrySnapshotToDb(txDb, {
        version: 1,
        seq: 0,
        decisionSeq: 0,
        projectSeqs: { '/stress-repo': 0 },
        taskSeqs: {},
        coordinators: {
          '/stress-repo': {
            key: '/stress-repo',
            conversationId: 'conv-stress-coord',
            projectId: 'proj-stress',
            workspacePath: '/stress-repo',
          },
        },
        threads: {},
        tasks: {},
        decisions: {},
      });
    });
  } finally {
    seedDb.close();
  }

  const persistentWorkerScript = (workerName, iterations) => `
    import assert from 'node:assert/strict';
    import { openStoreDb, runInWriteTransaction, readRegistrySnapshotFromDb, closeStoreDb } from ${JSON.stringify(DB_URL)};
    const stateDir = ${JSON.stringify(stateDir)};
    const db = openStoreDb(stateDir);
    let busyErrors = 0;
    for (let i = 0; i < ${iterations}; i += 1) {
      try {
        runInWriteTransaction(db, (txDb) => {
          const cur = Number(txDb.prepare("SELECT next_val FROM sequences WHERE kind = 'global_thread' AND scope_key = '__global__'").get()?.next_val || 0);
          const next = cur + 1;
          txDb.prepare("INSERT OR REPLACE INTO sequences (kind, scope_key, next_val) VALUES ('global_thread', '__global__', ?)").run(next);
          const tid = ${JSON.stringify(workerName)} + '-thr-' + i;
          txDb.prepare("INSERT INTO threads (thread_id, workspace_key, coordinator_id, title, row_version) VALUES (?, '/stress-repo', 'conv-stress-coord', ?, 1)")
            .run(tid, tid);
        });
        if (i % 10 === 0) {
          const snap = readRegistrySnapshotFromDb(db);
          assert.ok(snap.seq >= 1);
        }
      } catch (err) {
        busyErrors += 1;
        throw err;
      }
    }
    closeStoreDb(stateDir);
    process.stdout.write(JSON.stringify({ worker: ${JSON.stringify(workerName)}, iterations: ${iterations}, busyErrors }));
  `;

  const hookWorkerScript = (idx) => `
    import { openStoreDb, runInWriteTransaction, closeStoreDb } from ${JSON.stringify(DB_URL)};
    const stateDir = ${JSON.stringify(stateDir)};
    const db = openStoreDb(stateDir);
    runInWriteTransaction(db, (txDb) => {
      const cur = Number(txDb.prepare("SELECT next_val FROM sequences WHERE kind = 'global_thread' AND scope_key = '__global__'").get()?.next_val || 0);
      txDb.prepare("INSERT OR REPLACE INTO sequences (kind, scope_key, next_val) VALUES ('global_thread', '__global__', ?)").run(cur + 1);
      const tid = 'hook-thr-' + ${idx};
      txDb.prepare("INSERT INTO threads (thread_id, workspace_key, coordinator_id, title, row_version) VALUES (?, '/stress-repo', 'conv-stress-coord', ?, 1)")
        .run(tid, tid);
    });
    closeStoreDb(stateDir);
    process.stdout.write(JSON.stringify({ hook: ${idx}, ok: true }));
  `;

  const childEnv = buildTestChildEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    },
    { tempRoot: root },
  );

  const runScript = (script) =>
    execFileAsync(process.execPath, ['--input-type=module', '-e', script], { env: childEnv });

  const writerIterations = 80;
  const hookCount = 6;

  const sidecarPromise = runScript(persistentWorkerScript('sidecar', writerIterations));
  const mcpPromise = runScript(persistentWorkerScript('mcp', writerIterations));
  const hookPromises = Array.from({ length: hookCount }, (_, idx) => runScript(hookWorkerScript(idx)));

  const results = await Promise.all([sidecarPromise, mcpPromise, ...hookPromises]);
  for (const res of results) {
    assert.equal(res.stderr, '');
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.busyErrors || 0, 0);
  }

  const verifyDb = openStoreDb(stateDir);
  const expectedTotal = writerIterations * 2 + hookCount;
  const finalSeq = Number(
    verifyDb.prepare("SELECT next_val FROM sequences WHERE kind = 'global_thread' AND scope_key = '__global__'").get()?.next_val || 0,
  );
  const finalThreadCount = Number(verifyDb.prepare('SELECT COUNT(*) AS cnt FROM threads').get()?.cnt || 0);
  const integrity = verifyDb.prepare('PRAGMA integrity_check').get()?.integrity_check;
  assert.equal(finalSeq, expectedTotal);
  assert.equal(finalThreadCount, expectedTotal);
  assert.equal(integrity, 'ok');
  closeStoreDb(stateDir, { checkpoint: 'TRUNCATE' });
});

test('runtime Node >= 22.13.0 guards, MCP/Sidecar fail-fast on old Node without touching stateDir, and host-state test guard', async (t) => {
  const { root, geminiDir, appDataDir, stateDir } = makeIsolatedEnv(t, 'pt-sqlite-guards-');

  // 1. Unit checks for checkNodeSqliteRuntime & assertNodeSqliteRuntime
  const ok2213 = checkNodeSqliteRuntime({
    nodeVersion: '22.13.0',
    sqliteLoader: () => ({ DatabaseSync: function FakeDb() {} }),
  });
  assert.equal(ok2213.ok, true);

  const ok24 = checkNodeSqliteRuntime({
    nodeVersion: '24.22.0',
    sqliteLoader: () => ({ DatabaseSync: function FakeDb() {} }),
  });
  assert.equal(ok24.ok, true);

  const old20 = checkNodeSqliteRuntime({
    nodeVersion: '20.19.0',
    sqliteLoader: () => null,
  });
  assert.equal(old20.ok, false);
  assert.equal(old20.reason, 'node_version_too_old');
  assert.match(old20.message, new RegExp(MIN_NODE_VERSION.replace(/\./g, '\\.')));

  const border2212 = checkNodeSqliteRuntime({
    nodeVersion: '22.12.9',
    sqliteLoader: () => ({ DatabaseSync: function FakeDb() {} }),
  });
  assert.equal(border2212.ok, false);
  assert.equal(border2212.reason, 'node_version_too_old');

  const noSqlite = checkNodeSqliteRuntime({
    nodeVersion: '24.0.0',
    sqliteLoader: () => ({}),
  });
  assert.equal(noSqlite.ok, false);
  assert.equal(noSqlite.reason, 'sqlite_module_unavailable');
  assert.throws(() => assertNodeSqliteRuntime('mcp', { nodeVersion: '20.18.0', sqliteLoader: () => null }), /\[apt mcp\]/);

  // 2. Host-state dir protection guard (blocks real homedir/.gemini/antigravity/apt in test mode!)
  const realHostApt = join(homedir(), '.gemini', 'antigravity', 'apt');
  assert.throws(
    () => openStoreDb(realHostApt),
    (err) => err?.code === 'FORBIDDEN_HOST_STATE_DIR_IN_TEST',
  );

  // Child process spawned via buildTestChildEnv without ANTIGRAVITY_* overrides also blocks cleanly!
  const unisolatedChild = await new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { loadRegistry } from ${JSON.stringify(STORE_URL)}; loadRegistry();`,
      ],
      {
        env: buildTestChildEnv(
          {
            ANTIGRAVITY_GEMINI_DIR: undefined,
            ANTIGRAVITY_APP_DATA_DIR: undefined,
          },
          { tempRoot: root },
        ),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('close', (code) => resolvePromise({ code, stderr }));
  });
  assert.notEqual(unisolatedChild.code, 0);
  assert.match(unisolatedChild.stderr, /FORBIDDEN_HOST_STATE_DIR_IN_TEST/);

  // 3. MCP & Sidecar fail-fast under mocked Node < 22.13 MUST NOT migrate/touch registry.json
  const legacyRegPath = join(stateDir, 'registry.json');
  const seedLegacyText = JSON.stringify({ version: 1, seq: 99, coordinators: {}, threads: {}, decisions: {} });
  writeFileSync(legacyRegPath, seedLegacyText, 'utf8');

  for (const entryRel of ['mcp/server.mjs', 'sidecars/threads/main.mjs']) {
    const entryUrl = pathToFileURL(join(WORKTREE_ROOT, entryRel)).href;
    const oldNodeProbe = `
      import { register } from 'node:module';
      const loaderCode = \`
        export async function resolve(specifier, ctx, nextResolve) {
          if (specifier === 'sidecar_sdk') {
            return { shortCircuit: true, url: 'pt-stub:sidecar-sdk' };
          }
          return nextResolve(specifier, ctx);
        }
        export async function load(url, ctx, nextLoad) {
          if (url === 'pt-stub:sidecar-sdk') {
            return {
              format: 'module',
              shortCircuit: true,
              source: 'export class Response {} export class SidecarApp { get(){} post(){} run(){} }',
            };
          }
          return nextLoad(url, ctx);
        }
      \`;
      register('data:text/javascript,' + encodeURIComponent(loaderCode));
      Object.defineProperty(process.versions, 'node', { value: '20.18.0', configurable: true });
      await import(${JSON.stringify(entryUrl)});
    `;
    const res = await new Promise((resolvePromise) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', oldNodeProbe], {
        env: buildTestChildEnv(
          {
            ANTIGRAVITY_GEMINI_DIR: geminiDir,
            ANTIGRAVITY_APP_DATA_DIR: appDataDir,
          },
          { tempRoot: root },
        ),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.stdin.end();
      child.on('close', (code) => resolvePromise({ code, stderr }));
    });
    assert.equal(res.code, 1, `${entryRel} must exit 1 on Node < 22.13.0`);
    assert.match(res.stderr, /Node\.js >= 22\.13\.0/);
    assert.equal(readFileSync(legacyRegPath, 'utf8'), seedLegacyText, `${entryRel} must leave registry.json untouched`);
    assert.equal(existsSync(join(stateDir, DB_FILENAME)), false);
  }

  // Silence unused import check for getStateDir/loadRegistry when called in guarded mode
  assert.equal(getStateDir(), stateDir);
  assert.equal(loadRegistry().seq, 99);
});

function runWithStdin(bin, args, env, stdinText) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.end(stdinText);
  });
}

test('run-hook wrappers probe Node >= 22.13 + node:sqlite without draining stdin, block env injection, and preserve fail-open JSON', async (t) => {
  const { root, geminiDir, appDataDir } = makeIsolatedEnv(t, 'pt-sqlite-hook-wrap-');
  const cmdSrc = readFileSync(join(WORKTREE_ROOT, 'scripts', 'run-hook.cmd'), 'utf8');
  const shSrc = readFileSync(join(WORKTREE_ROOT, 'scripts', 'run-hook.sh'), 'utf8');

  // Static checks: strict CRLF on .cmd, strict LF on .sh, zero U+00B7, node:sqlite probe redirects stdin cleanly
  assert.equal(cmdSrc.includes('\r\n'), true, 'run-hook.cmd must preserve CRLF');
  assert.equal(readFileSync(join(WORKTREE_ROOT, 'scripts', 'run-hook.sh')).includes(13), false, 'run-hook.sh must be strict LF');
  assert.equal(cmdSrc.includes('\u00b7'), false);
  assert.equal(shSrc.includes('\u00b7'), false);
  assert.match(cmdSrc, /node:sqlite/);
  assert.match(cmdSrc, /<nul >nul 2>nul/);
  assert.match(cmdSrc, /:try_env_rel/);
  assert.equal(cmdSrc.includes('findstr.exe'), false, 'run-hook.cmd must avoid spawning findstr pipelines');
  assert.match(shSrc, /node:sqlite/);
  assert.match(shSrc, /<\/dev\/null >\/dev\/null 2>&1/);

  if (process.platform === 'win32') {
    const pwnFile = join(root, 'pwned-hook.txt');
    const fakeBin = join(root, 'fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    // Old Node shim ahead in PATH that fails the >=22.13 sqlite probe cleanly without hijacking batch control
    writeFileSync(join(fakeBin, 'node.cmd'), '@echo off\r\nexit /b 1\r\n', 'utf8');

    const isolatedCmdEnv = buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_USER_DATA_DIR: `${root}"&echo PWN1>"${pwnFile}"`,
        NVM_SYMLINK: `${root}&echo PWN2>"${pwnFile}"`,
        PATH: `${fakeBin};${process.env.PATH || ''}`,
        PATHEXT: '.CMD;.EXE;.BAT',
      },
      { tempRoot: root },
    );
    const runOut = await runWithStdin(
      'cmd.exe',
      ['/d', '/c', join(WORKTREE_ROOT, 'scripts', 'run-hook.cmd'), 'PreInvocation'],
      isolatedCmdEnv,
      JSON.stringify({ conversationId: 'conv-hook-nonexistent', prompt: 'hello' }),
    );
    assert.equal(runOut.code, 0, runOut.stderr);
    assert.equal(runOut.stdout.trim(), '{}');
    assert.equal(existsSync(pwnFile), false, 'Metacharacters in env-derived dirs MUST NOT execute');

    // Legitimate Windows directory containing &, !, ^, spaces, and parentheses + agy-node.exe via where agy-node & env
    const trickyUserData = join(root, 'user&amp!bang^car (x86)');
    const trickyBin = join(trickyUserData, 'bin');
    mkdirSync(trickyBin, { recursive: true });
    copyFileSync(process.execPath, join(trickyBin, 'agy-node.exe'));

    const trickyEnvViaVar = buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        PATH: `${fakeBin};${process.env.SystemRoot || 'C:\\Windows'}\\System32`,
        PATHEXT: '.CMD;.EXE;.BAT',
        ProgramFiles: join(root, 'empty-pf'),
        'ProgramFiles(x86)': join(root, 'empty-pf86'),
        LOCALAPPDATA: join(root, 'empty-local'),
        APPDATA: join(root, 'empty-appdata'),
        NVM_SYMLINK: join(root, 'empty-nvm'),
        ANTIGRAVITY_USER_DATA_DIR: trickyUserData,
      },
      { tempRoot: root },
    );
    const trickyVarOut = await runWithStdin(
      'cmd.exe',
      ['/d', '/c', join(WORKTREE_ROOT, 'scripts', 'run-hook.cmd'), 'PreInvocation'],
      trickyEnvViaVar,
      JSON.stringify({ conversationId: 'conv-tricky-env', prompt: 'hello &' }),
    );
    assert.equal(trickyVarOut.code, 0, trickyVarOut.stderr);
    assert.equal(trickyVarOut.stdout.trim(), '{}');

    // Same agy-node.exe discovered through `where agy-node` (validates probe_cand exe compatibility)
    const trickyWhereEnv = buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        PATH: `${fakeBin};${trickyBin};${process.env.SystemRoot || 'C:\\Windows'}\\System32`,
        PATHEXT: '.EXE;.CMD;.BAT',
        ProgramFiles: join(root, 'empty-pf'),
        'ProgramFiles(x86)': join(root, 'empty-pf86'),
        LOCALAPPDATA: join(root, 'empty-local'),
        APPDATA: join(root, 'empty-appdata'),
        NVM_SYMLINK: join(root, 'empty-nvm'),
        ANTIGRAVITY_USER_DATA_DIR: join(root, 'empty-agy'),
      },
      { tempRoot: root },
    );
    const trickyWhereOut = await runWithStdin(
      'cmd.exe',
      ['/d', '/c', join(WORKTREE_ROOT, 'scripts', 'run-hook.cmd'), 'PreInvocation'],
      trickyWhereEnv,
      JSON.stringify({ conversationId: 'conv-tricky-where', prompt: 'hello ^' }),
    );
    assert.equal(trickyWhereOut.code, 0, trickyWhereOut.stderr);
    assert.equal(trickyWhereOut.stdout.trim(), '{}');

    // Fallback to agy-node.cmd when no valid node.exe exists on PATH or fixed dirs (also verifies stdin preserved)
    const mockAgyAppData = join(root, 'mock-agy-appdata');
    const mockAgyBin = join(mockAgyAppData, 'Antigravity', 'bin');
    mkdirSync(mockAgyBin, { recursive: true });
    writeFileSync(
      join(mockAgyBin, 'agy-node.cmd'),
      `@echo off\r\n"${process.execPath}" %*\r\n`,
      'utf8',
    );
    const agyFallbackEnv = buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        PATH: `${fakeBin};${process.env.SystemRoot || 'C:\\Windows'}\\System32`,
        PATHEXT: '.CMD;.EXE;.BAT',
        ProgramFiles: join(root, 'empty-pf'),
        'ProgramFiles(x86)': join(root, 'empty-pf86'),
        LOCALAPPDATA: join(root, 'empty-local'),
        APPDATA: mockAgyAppData,
        NVM_SYMLINK: join(root, 'empty-nvm'),
        ANTIGRAVITY_USER_DATA_DIR: join(root, 'empty-agy'),
      },
      { tempRoot: root },
    );
    const agyOut = await runWithStdin(
      'cmd.exe',
      ['/d', '/c', join(WORKTREE_ROOT, 'scripts', 'run-hook.cmd'), 'PreInvocation'],
      agyFallbackEnv,
      JSON.stringify({ conversationId: 'conv-hook-agy', prompt: 'normal prompt' }),
    );
    assert.equal(agyOut.code, 0, agyOut.stderr);
    assert.equal(agyOut.stdout.trim(), '{}');

    // Verify fail-open JSON when NO valid >=22.13 runtime exists anywhere
    const noRuntimeEnv = buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        PATH: `${fakeBin};${process.env.SystemRoot || 'C:\\Windows'}\\System32`,
        PATHEXT: '.CMD;.EXE;.BAT',
        ProgramFiles: join(root, 'empty-pf'),
        'ProgramFiles(x86)': join(root, 'empty-pf86'),
        LOCALAPPDATA: join(root, 'empty-local'),
        APPDATA: join(root, 'empty-appdata'),
        NVM_SYMLINK: join(root, 'empty-nvm'),
        ANTIGRAVITY_USER_DATA_DIR: join(root, 'empty-agy'),
      },
      { tempRoot: root },
    );
    const stopOut = await runWithStdin(
      'cmd.exe',
      ['/d', '/c', join(WORKTREE_ROOT, 'scripts', 'run-hook.cmd'), 'Stop'],
      noRuntimeEnv,
      '{}',
    );
    assert.equal(stopOut.code, 0);
    assert.equal(stopOut.stdout.trim(), '{"decision":"stop"}');

    const preToolOut = await runWithStdin(
      'cmd.exe',
      ['/d', '/c', join(WORKTREE_ROOT, 'scripts', 'run-hook.cmd'), 'PreToolUse'],
      noRuntimeEnv,
      '{}',
    );
    assert.equal(preToolOut.code, 0);
    assert.equal(preToolOut.stdout.trim(), '{"decision":"allow"}');
  } else {
    const shSyntax = await execFileAsync('sh', ['-n', join(WORKTREE_ROOT, 'scripts', 'run-hook.sh')]);
    assert.equal(shSyntax.stderr, '');
  }

  // Silence unused LS_CLIENT_URL import warning
  assert.ok(LS_CLIENT_URL.includes('ls-client.mjs'));
});

test('P2 review fixes: released inFlightAutoDecisions preserves empty claimedAt, openRawDatabase gets nonzero oe epoch, codex-external-archives blocks host dir early, and PASSIVE shutdown never hangs on concurrent lock', (t) => {
  const { stateDir } = makeIsolatedEnv(t, 'pt-sqlite-p2-fixes-');

  // [P2-1a] Released auto-decision tombstone retains claimedAt === '' cleanly across SQLite WAL round-trip
  const relUpdatedAt = new Date().toISOString();
  saveRegistry({
    version: 1,
    coordinators: {},
    threads: {},
    decisions: {},
    inFlightAutoDecisions: {
      'dec-rel-1': {
        state: 'released',
        token: 'tok-rel-1',
        claimedAt: '',
        updatedAt: relUpdatedAt,
      },
    },
  });
  const loadedReg = loadRegistry({ bypassCache: true });
  assert.deepEqual(loadedReg.inFlightAutoDecisions['dec-rel-1'], {
    state: 'released',
    token: 'tok-rel-1',
    claimedAt: '',
    updatedAt: relUpdatedAt,
  });

  const dbPath = join(stateDir, DB_FILENAME);
  const verifyRaw = openRawDatabase(dbPath, { readonly: true });
  try {
    const lockRow = verifyRaw
      .prepare("SELECT claim_token, state, claimed_at FROM in_flight_locks WHERE lock_kind = 'auto_decision' AND lock_key = 'dec-rel-1'")
      .get();
    assert.equal(lockRow.claim_token, 'tok-rel-1');
    assert.equal(lockRow.state, 'released');
    assert.equal(lockRow.claimed_at, '');
  } finally {
    verifyRaw.close();
  }

  // [P2-1b] Distinct openRawDatabase instances get distinct positive oe epochs in getDbCacheStamp
  const rawConnA = openRawDatabase(dbPath, { readonly: true });
  const rawConnB = openRawDatabase(dbPath, { readonly: true });
  try {
    const stampA = getDbCacheStamp(rawConnA, stateDir);
    const stampB = getDbCacheStamp(rawConnB, stateDir);
    assert.notEqual(stampA, stampB);
    assert.doesNotMatch(stampA, /\|oe:0$/);
    assert.doesNotMatch(stampB, /\|oe:0$/);
  } finally {
    rawConnA.close();
    rawConnB.close();
  }

  // [P2-2] codex-external-archives blocks default host state dir BEFORE mkdirSync/file access
  const realHostApt = join(homedir(), '.gemini', 'antigravity', 'apt');
  assert.throws(
    () => readExternalCodexArchives({ stateDir: realHostApt }),
    (err) => err?.code === 'FORBIDDEN_HOST_STATE_DIR_IN_TEST',
  );
  assert.throws(
    () =>
      archiveExternalCodexSessionsInStore({
        scopeKey: '/repo-sec',
        stateDir: realHostApt,
        entries: [{ sessionId: '019a0000-5555-7000-8000-000000000501', cwd: '/repo-sec' }],
      }),
    (err) => err?.code === 'FORBIDDEN_HOST_STATE_DIR_IN_TEST',
  );

  // [P2-3] Non-blocking PASSIVE + 50ms busy_timeout close never waits 5000ms while another writer holds BEGIN IMMEDIATE
  const lockerDb = openRawDatabase(dbPath);
  try {
    lockerDb.exec('BEGIN IMMEDIATE;');
    openStoreDb(stateDir);
    const tStart = Date.now();
    const closed = closeStoreDb(stateDir, { checkpoint: 'PASSIVE', busyTimeoutMs: 50 });
    const elapsedMs = Date.now() - tStart;
    assert.equal(closed, true);
    assert.ok(elapsedMs < 1000, `Expected non-blocking PASSIVE close < 1000ms, got ${elapsedMs}ms`);
  } finally {
    try {
      lockerDb.exec('ROLLBACK;');
    } catch {
      // Ignore rollback errors
    }
    lockerDb.close();
  }
});

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { assertNotForbiddenHostStateDir, getStateDir } from './ls-client.mjs';
import { ensureSqliteMigrated } from './sqlite-migration.mjs';
import {
  cloneTasksMap,
  formatLocalTaskId,
  isSameScopeKey,
  normalizeDossierWriteLedger,
  normalizeTaskBriefPath,
  normalizeTaskDocs,
  normalizeTaskLabels,
  normalizeTaskRecord,
  normalizeTaskRoadmapSummary,
  normalizeTaskSeqsMap,
  parseUnifiedLocalTaskSeq,
} from './tasks.mjs';

export const DB_FILENAME = 'apt.db';
export const CURRENT_SCHEMA_VERSION = 2;
export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 13;
export const MIN_NODE_VERSION = '22.13.0';
export const BUSY_TIMEOUT_MS = 5000;
export const WAL_AUTOCHECKPOINT_PAGES = 1000;
export const WAL_PASSIVE_THRESHOLD_BYTES = 8 * 1024 * 1024;
export const WAL_PASSIVE_WRITE_INTERVAL = 200;

export const SCHEMA_TABLES = Object.freeze([
  'schema_migrations',
  'sequences',
  'coordinators',
  'retired_coordinators',
  'tasks',
  'threads',
  'task_thread_links',
  'decisions',
  'dismissed_auto_decisions',
  'watchdog_scopes',
  'watchdog_threads',
  'external_codex_archives',
  'in_flight_locks',
]);

const VALID_CHECKPOINT_MODES = new Set(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE']);
const VALID_DECISION_STATUSES = new Set(['pending', 'sending', 'resolved', 'dismissed']);
const VALID_WATCHDOG_STATES = new Set(['watching', 'stalled', 'snoozed', 'cleared']);
const VALID_LOCK_STATES = new Set(['active', 'synced', 'sending', 'released']);
const DEFAULT_RETRY_DELAYS_MS = [25, 75, 150];
const DECISION_CLAIM_STALE_MS = 60_000;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CLOSE_FOR_PATH_SYMBOL = Symbol.for('apt.closeStoreDbForPathSync');

const requireFromHere = createRequire(import.meta.url);
const SLEEP_ARR =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

/** @type {{ stateDir: string, realStateDir: string, dbPath: string, dbKey: string, db: any, writeCount: number, openEpoch: number } | null} */
let activeSlot = null;
let openEpochCounter = 0;
let exitHookRegistered = false;
const writeEpochByKey = new Map();
const archivedEpochByKey = new Map();
const verifiedStoreDbKeys = new Set();
const dbKeyByDb = new WeakMap();
const rawOpenEpochByDb = new WeakMap();
const txDepthByDb = new WeakMap();
const txArchivedTouchedByDb = new WeakMap();
const stmtCacheByDb = new WeakMap();
let configuredBusyTimeoutMs = null;
let configuredSlowWriteLogMs = 0;
let configuredOnSlowWrite = null;
const dbPerfStats = {
  queries: 0,
  writeTxns: 0,
  fullSnapshotReads: 0,
  fullSnapshotWrites: 0,
};

/**
 * Configures process-level store DB runtime defaults (e.g., Sidecar short `busy_timeout` and slow-write callback)
 * without altering the exported `BUSY_TIMEOUT_MS` constant for CLI/MCP/unit-test callers.
 */
export function configureStoreDbRuntime({ busyTimeoutMs, slowWriteLogMs, onSlowWrite } = {}) {
  if (busyTimeoutMs !== undefined) {
    if (busyTimeoutMs === null) {
      configuredBusyTimeoutMs = null;
    } else {
      const parsed = Math.floor(Number(busyTimeoutMs));
      if (Number.isFinite(parsed) && parsed >= 100) {
        configuredBusyTimeoutMs = parsed;
      }
    }
    if (activeSlot?.db) {
      try {
        activeSlot.db.exec(`PRAGMA busy_timeout = ${configuredBusyTimeoutMs ?? BUSY_TIMEOUT_MS};`);
      } catch {
        // Non-fatal runtime pragma update
      }
    }
  }
  if (slowWriteLogMs !== undefined) {
    configuredSlowWriteLogMs = Math.max(0, Math.floor(Number(slowWriteLogMs) || 0));
  }
  if (onSlowWrite !== undefined) {
    configuredOnSlowWrite = typeof onSlowWrite === 'function' ? onSlowWrite : null;
  }
  return {
    busyTimeoutMs: configuredBusyTimeoutMs ?? BUSY_TIMEOUT_MS,
    slowWriteLogMs: configuredSlowWriteLogMs,
    hasOnSlowWrite: Boolean(configuredOnSlowWrite),
  };
}

function markTxTouchedArchived(db) {
  if (db && typeof db === 'object') {
    txArchivedTouchedByDb.set(db, true);
  }
}

function allocateDbInstanceEpoch(db) {
  if (!db) return 0;
  if (rawOpenEpochByDb.has(db)) {
    return rawOpenEpochByDb.get(db);
  }
  openEpochCounter += 1;
  rawOpenEpochByDb.set(db, openEpochCounter);
  return openEpochCounter;
}

function getDbInstanceEpoch(db) {
  if (!db) return 0;
  if (activeSlot && activeSlot.db === db) {
    return activeSlot.openEpoch;
  }
  return allocateDbInstanceEpoch(db);
}

function sleepSyncMs(ms) {
  const dur = Math.max(1, Math.min(2000, Math.floor(Number(ms) || 1)));
  if (SLEEP_ARR) {
    try {
      Atomics.wait(SLEEP_ARR, 0, 0, dur);
      return;
    } catch {
      // Fallback busy wait if Atomics.wait is disallowed on current thread
    }
  }
  const end = Date.now() + dur;
  while (Date.now() < end) {
    // Bounded busy-wait fallback
  }
}

function normalizeFsKey(targetPath) {
  const resolved = resolve(String(targetPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrDescendantPath(ancestorPath, candidatePath) {
  if (!ancestorPath || !candidatePath) return false;
  const normAnc = normalizeFsKey(ancestorPath);
  const normCand = normalizeFsKey(candidatePath);
  if (normCand === normAnc) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const prefix = normAnc.endsWith(sep) ? normAnc : `${normAnc}${sep}`;
  return normCand.startsWith(prefix);
}

function tryRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return '';
  }
}

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function parseSemverTuple(rawVersion) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(rawVersion || '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
  };
}

function defaultLoadNodeSqlite() {
  try {
    if (typeof process.getBuiltinModule === 'function') {
      const mod = process.getBuiltinModule('node:sqlite');
      if (mod && typeof mod.DatabaseSync === 'function') return mod;
    }
  } catch {
    // Fall through to createRequire fallback
  }
  try {
    const mod = requireFromHere('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') return mod;
  } catch {
    return null;
  }
  return null;
}

/**
 * Checks whether the current Node.js runtime meets `>= 22.13.0` and exposes native `node:sqlite`.
 * @param {{ nodeVersion?: string, sqliteLoader?: (() => any) | null }} [opts]
 * @returns {{ ok: boolean, nodeVersion: string, minVersion: string, sqliteOk: boolean, reason: string, message: string }}
 */
export function checkNodeSqliteRuntime({
  nodeVersion = process.versions?.node || '',
  sqliteLoader = null,
} = {}) {
  const cleanVersion = String(nodeVersion || '').trim();
  const parsed = parseSemverTuple(cleanVersion);
  const versionOk = Boolean(
    parsed &&
      (parsed.major > MIN_NODE_MAJOR ||
        (parsed.major === MIN_NODE_MAJOR && parsed.minor >= MIN_NODE_MINOR)),
  );
  let sqliteMod = null;
  try {
    sqliteMod = typeof sqliteLoader === 'function' ? sqliteLoader() : defaultLoadNodeSqlite();
  } catch {
    sqliteMod = null;
  }
  const sqliteOk = Boolean(sqliteMod && typeof sqliteMod.DatabaseSync === 'function');
  if (versionOk && sqliteOk) {
    return {
      ok: true,
      nodeVersion: cleanVersion,
      minVersion: MIN_NODE_VERSION,
      sqliteOk: true,
      reason: '',
      message: '',
    };
  }
  const reason = !versionOk ? 'node_version_too_old' : 'sqlite_module_unavailable';
  const verLabel = cleanVersion ? `v${cleanVersion}` : 'unknown';
  const message =
    `APT requires Node.js >= ${MIN_NODE_VERSION} with native built-in \`node:sqlite\` (current: ${verLabel}, sqlite=${sqliteOk ? 'ok' : 'unavailable'}). ` +
    `Your legacy registry.json was NOT modified. Please upgrade system Node.js to >= ${MIN_NODE_VERSION} (22.13+ LTS or 24 LTS) or place Antigravity's built-in \`agy-node\` earlier in PATH. ` +
    `[需要 Node.js >= ${MIN_NODE_VERSION} 且启用原生内置 node:sqlite（当前版本：${verLabel}）；现有 registry.json 保持原样未修改，请升级系统 Node 至 >= ${MIN_NODE_VERSION} / 24 LTS 或将 Antigravity 内置 agy-node 置于 PATH 前列。]`;
  return {
    ok: false,
    nodeVersion: cleanVersion,
    minVersion: MIN_NODE_VERSION,
    sqliteOk,
    reason,
    message,
  };
}

/**
 * Resolves the native `DatabaseSync` class or throws a bilingual compatibility error.
 */
export function getDatabaseSyncClass(opts = {}) {
  const runtime = checkNodeSqliteRuntime(opts);
  if (!runtime.ok) {
    const err = new Error(runtime.message);
    err.code = runtime.reason;
    throw err;
  }
  const mod = typeof opts?.sqliteLoader === 'function' ? opts.sqliteLoader() : defaultLoadNodeSqlite();
  return mod.DatabaseSync;
}

/**
 * Verifies Node.js >= 22.13.0 and `node:sqlite` availability before touching state storage.
 */
export function assertNodeSqliteRuntime(component = 'apt', opts = {}) {
  const runtime = checkNodeSqliteRuntime(opts);
  if (!runtime.ok) {
    const err = new Error(`[apt ${component}] ${runtime.message}`);
    err.code = runtime.reason;
    throw err;
  }
  return runtime;
}

/**
 * Returns the canonical SQLite database path `<stateDir>/apt.db`.
 */
export function getDbPath(stateDir = '') {
  const base = String(stateDir || '').trim() ? resolve(String(stateDir).trim()) : getStateDir();
  assertNotForbiddenHostStateDir(base, 'db:getDbPath');
  return join(base, DB_FILENAME);
}

/**
 * Validates that `stateDir` and SQLite database files are not symlinks and stay inside `stateDir`.
 */
export function validateSqliteStatePaths(stateDir = '', { createDir = true } = {}) {
  const resolvedStateDir = String(stateDir || '').trim()
    ? resolve(String(stateDir).trim())
    : getStateDir();
  assertNotForbiddenHostStateDir(resolvedStateDir, 'db:validateSqliteStatePaths');
  let dirLst = safeLstat(resolvedStateDir);
  if (!dirLst) {
    if (!createDir) {
      return {
        exists: false,
        stateDir: resolvedStateDir,
        realStateDir: '',
        dbPath: join(resolvedStateDir, DB_FILENAME),
      };
    }
    mkdirSync(resolvedStateDir, { recursive: true });
    dirLst = safeLstat(resolvedStateDir);
  }
  if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    throw new Error('Unsafe APT state directory: symbolic link or non-directory detected.');
  }
  const realStateDir = tryRealpath(resolvedStateDir);
  if (!realStateDir) {
    throw new Error('Unable to resolve canonical APT state directory.');
  }

  for (const name of [DB_FILENAME, `${DB_FILENAME}-wal`, `${DB_FILENAME}-shm`]) {
    const candidate = join(realStateDir, name);
    const lst = safeLstat(candidate);
    if (!lst) continue;
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Unsafe APT SQLite store (${name}): symbolic link or non-file detected.`);
    }
    let realFile = '';
    try {
      realFile = realpathSync(candidate);
    } catch (err) {
      const reLst = safeLstat(candidate);
      if (!reLst) continue;
      if (reLst.isSymbolicLink() || !reLst.isFile()) {
        throw new Error(`Unsafe APT SQLite store (${name}): symbolic link or non-file detected.`);
      }
      if (
        name !== DB_FILENAME &&
        (err?.code === 'ENOENT' || err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EBUSY')
      ) {
        // Ephemeral -wal/-shm sidecars can hit Windows delete-pending/sharing locks while closing concurrently
        continue;
      }
      throw new Error(`Unsafe APT SQLite store (${name}): path escapes APT state directory.`);
    }
    if (!realFile || !isSameOrDescendantPath(realStateDir, dirname(realFile))) {
      throw new Error(`Unsafe APT SQLite store (${name}): path escapes APT state directory.`);
    }
  }

  return {
    exists: Boolean(safeLstat(join(realStateDir, DB_FILENAME))),
    stateDir: resolvedStateDir,
    realStateDir,
    dbPath: join(realStateDir, DB_FILENAME),
  };
}

/**
 * Returns true if the error is a transient SQLite lock/busy error safe to retry.
 */
export function isRetryableSqliteBusyError(err) {
  if (!err) return false;
  const code = Number(err.errcode);
  if (Number.isInteger(code)) {
    const primary = code & 0xff;
    if (primary === 5 || primary === 6) return true;
  }
  const msg = String(err.errstr || err.message || '');
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg);
}

function getWalSizeBytes(dbPath) {
  try {
    const st = statSync(`${dbPath}-wal`);
    return Number(st.size) || 0;
  } catch {
    return 0;
  }
}

function getStatement(db, sql) {
  let cache = stmtCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    stmtCacheByDb.set(db, cache);
  }
  let stmt = cache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    cache.set(sql, stmt);
  }
  return stmt;
}

/**
 * Applies the mandatory APT WAL PRAGMAs in strict order (`busy_timeout` first).
 */
export function applyStorePragmas(db, { busyTimeoutMs = BUSY_TIMEOUT_MS, readonly = false } = {}) {
  const timeout = Math.max(100, Math.floor(Number(busyTimeoutMs) || BUSY_TIMEOUT_MS));
  const runPragmaWithRetry = (sql) => {
    for (let attempt = 0; attempt <= 3; attempt += 1) {
      try {
        db.exec(sql);
        return;
      } catch (err) {
        if (!isRetryableSqliteBusyError(err) || attempt >= 3) throw err;
        sleepSyncMs(DEFAULT_RETRY_DELAYS_MS[Math.min(attempt, DEFAULT_RETRY_DELAYS_MS.length - 1)]);
      }
    }
  };
  runPragmaWithRetry(`PRAGMA busy_timeout = ${timeout};`);
  if (!readonly) {
    runPragmaWithRetry('PRAGMA journal_mode = WAL;');
    runPragmaWithRetry('PRAGMA synchronous = NORMAL;');
  }
  runPragmaWithRetry('PRAGMA foreign_keys = ON;');
  runPragmaWithRetry('PRAGMA temp_store = MEMORY;');
  if (!readonly) {
    runPragmaWithRetry(`PRAGMA wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES};`);
  }
}

const SCHEMA_DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version     INTEGER PRIMARY KEY,
    applied_at  TEXT NOT NULL,
    description TEXT NOT NULL
  );`,

  `CREATE TABLE IF NOT EXISTS sequences (
    kind       TEXT NOT NULL,
    scope_key  TEXT NOT NULL,
    next_val   INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (kind, scope_key)
  ) WITHOUT ROWID;`,

  `CREATE TABLE IF NOT EXISTS coordinators (
    scope_key         TEXT PRIMARY KEY,
    conversation_id   TEXT NOT NULL DEFAULT '',
    project_id        TEXT NOT NULL DEFAULT '',
    project_name      TEXT NOT NULL DEFAULT '',
    workspace_path    TEXT NOT NULL DEFAULT '',
    repo_root         TEXT NOT NULL DEFAULT '',
    default_branch    TEXT NOT NULL DEFAULT '',
    environment_id    TEXT NOT NULL DEFAULT '',
    group_id          TEXT NOT NULL DEFAULT '',
    memory_path       TEXT NOT NULL DEFAULT '',
    title             TEXT NOT NULL DEFAULT '',
    directive_version INTEGER NOT NULL DEFAULT 0,
    last_step_count   INTEGER NOT NULL DEFAULT 0,
    rebind_seq        INTEGER NOT NULL DEFAULT 0,
    rebound_at        TEXT NOT NULL DEFAULT '',
    bound_at          TEXT NOT NULL DEFAULT '',
    created_at        TEXT NOT NULL DEFAULT '',
    updated_at        TEXT NOT NULL DEFAULT '',
    extra_json        TEXT NOT NULL DEFAULT '{}'
  );`,
  `CREATE INDEX IF NOT EXISTS idx_coordinators_conv_id ON coordinators(conversation_id);`,
  `CREATE INDEX IF NOT EXISTS idx_coordinators_project_id ON coordinators(project_id) WHERE project_id != '';`,

  `CREATE TABLE IF NOT EXISTS retired_coordinators (
    scope_key              TEXT NOT NULL,
    retired_conv_id        TEXT NOT NULL,
    target_coordinator_id  TEXT NOT NULL DEFAULT '',
    rebind_seq             INTEGER NOT NULL DEFAULT 0,
    notified_at            TEXT NOT NULL DEFAULT '',
    last_step_count        INTEGER NOT NULL DEFAULT 0,
    retired_at             TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (scope_key, retired_conv_id),
    FOREIGN KEY (scope_key) REFERENCES coordinators(scope_key) ON DELETE CASCADE
  ) WITHOUT ROWID;`,
  `CREATE INDEX IF NOT EXISTS idx_retired_coords_conv ON retired_coordinators(retired_conv_id);`,

  `CREATE TABLE IF NOT EXISTS tasks (
    task_key          TEXT PRIMARY KEY,
    local_id          TEXT NOT NULL DEFAULT '',
    project_seq       INTEGER NOT NULL DEFAULT 0,
    workspace_key     TEXT NOT NULL,
    project_id        TEXT NOT NULL DEFAULT '',
    coordinator_id    TEXT NOT NULL DEFAULT '',
    title             TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'blocked', 'completed', 'archived')),
    issue_ref         TEXT NOT NULL DEFAULT '',
    summary           TEXT NOT NULL DEFAULT '',
    created_at           TEXT NOT NULL DEFAULT '',
    updated_at           TEXT NOT NULL DEFAULT '',
    status_updated_at    TEXT NOT NULL DEFAULT '',
    completed_at         TEXT NOT NULL DEFAULT '',
    archived_at          TEXT NOT NULL DEFAULT '',
    brief_path           TEXT NOT NULL DEFAULT '',
    docs_json            TEXT NOT NULL DEFAULT '[]',
    roadmap_summary_json TEXT NOT NULL DEFAULT '',
    extra_json           TEXT NOT NULL DEFAULT '{}'
  );`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_scope_status ON tasks(workspace_key, status, updated_at DESC);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_scope_local_id ON tasks(workspace_key, local_id) WHERE local_id != '';`,

  `CREATE TABLE IF NOT EXISTS threads (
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
  );`,
  `CREATE INDEX IF NOT EXISTS idx_threads_scope_active ON threads(workspace_key, archived, created_at DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_threads_active_global ON threads(archived, updated_at DESC) WHERE archived = 0;`,
  `CREATE INDEX IF NOT EXISTS idx_threads_conv_id ON threads(conversation_id) WHERE conversation_id != '';`,
  `CREATE INDEX IF NOT EXISTS idx_threads_coord_active ON threads(coordinator_id, archived) WHERE archived = 0;`,
  `CREATE INDEX IF NOT EXISTS idx_threads_scope_local_id ON threads(workspace_key, local_id) WHERE local_id != '';`,

  `CREATE TABLE IF NOT EXISTS task_thread_links (
    thread_id   TEXT PRIMARY KEY,
    task_key    TEXT NOT NULL,
    scope_key   TEXT NOT NULL,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    linked_at   TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE,
    FOREIGN KEY (task_key)  REFERENCES tasks(task_key)   ON DELETE CASCADE
  ) WITHOUT ROWID;`,
  `CREATE INDEX IF NOT EXISTS idx_ttl_task_order ON task_thread_links(task_key, sort_order, linked_at);`,
  `CREATE INDEX IF NOT EXISTS idx_ttl_scope ON task_thread_links(scope_key);`,

  `CREATE TABLE IF NOT EXISTS decisions (
    id                           TEXT PRIMARY KEY,
    workspace_key                TEXT NOT NULL,
    project_id                   TEXT NOT NULL DEFAULT '',
    coordinator_id               TEXT NOT NULL DEFAULT '',
    thread_id                    TEXT NOT NULL DEFAULT '',
    source                       TEXT NOT NULL DEFAULT '',
    title                        TEXT NOT NULL DEFAULT '',
    summary                      TEXT NOT NULL DEFAULT '',
    status                       TEXT NOT NULL DEFAULT 'pending'
                                 CHECK (status IN ('pending', 'sending', 'resolved', 'dismissed')),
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
  );`,
  `CREATE INDEX IF NOT EXISTS idx_decisions_scope_status ON decisions(workspace_key, status, created_at DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_decisions_thread ON decisions(thread_id) WHERE thread_id != '';`,

  `CREATE TABLE IF NOT EXISTS dismissed_auto_decisions (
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
  ) WITHOUT ROWID;`,
  `CREATE INDEX IF NOT EXISTS idx_dismissed_auto_thread ON dismissed_auto_decisions(thread_id, auto_kind);`,

  `CREATE TABLE IF NOT EXISTS watchdog_scopes (
    scope_key                  TEXT PRIMARY KEY,
    coordinator_id             TEXT NOT NULL DEFAULT '',
    last_patrol_at             TEXT NOT NULL DEFAULT '',
    last_patrol_skipped_reason TEXT NOT NULL DEFAULT '',
    last_active_count          INTEGER NOT NULL DEFAULT 0,
    last_stalled_count         INTEGER NOT NULL DEFAULT 0,
    updated_at                 TEXT NOT NULL DEFAULT ''
  ) WITHOUT ROWID;`,

  `CREATE TABLE IF NOT EXISTS watchdog_threads (
    scope_key                         TEXT NOT NULL,
    thread_id                         TEXT NOT NULL,
    state                             TEXT NOT NULL DEFAULT 'watching'
                                      CHECK (state IN ('watching', 'stalled', 'snoozed', 'cleared')),
    stalled                           INTEGER NOT NULL DEFAULT 0 CHECK (stalled IN (0, 1)),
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
    pending_delivery                  INTEGER NOT NULL DEFAULT 0 CHECK (pending_delivery IN (0, 1)),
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
  ) WITHOUT ROWID;`,
  `CREATE INDEX IF NOT EXISTS idx_wd_pending ON watchdog_threads(scope_key, pending_delivery) WHERE pending_delivery = 1;`,

  `CREATE TABLE IF NOT EXISTS external_codex_archives (
    scope_key        TEXT NOT NULL,
    session_id_lower TEXT NOT NULL,
    session_id       TEXT NOT NULL,
    archived_at      TEXT NOT NULL,
    title            TEXT NOT NULL DEFAULT '',
    cwd              TEXT NOT NULL DEFAULT '',
    branch           TEXT NOT NULL DEFAULT '',
    model            TEXT NOT NULL DEFAULT '',
    matched_via      TEXT NOT NULL DEFAULT 'repo' CHECK (matched_via IN ('repo', 'worktree')),
    created_at       TEXT NOT NULL DEFAULT '',
    updated_at       TEXT NOT NULL DEFAULT '',
    file_size        INTEGER NOT NULL DEFAULT 0,
    resume_command   TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (scope_key, session_id_lower)
  ) WITHOUT ROWID;`,
  `CREATE INDEX IF NOT EXISTS idx_ext_codex_scope ON external_codex_archives(scope_key, archived_at DESC);`,

  `CREATE TABLE IF NOT EXISTS in_flight_locks (
    lock_kind    TEXT NOT NULL,
    lock_key     TEXT NOT NULL,
    owner_pid    INTEGER NOT NULL DEFAULT 0,
    claim_token  TEXT NOT NULL DEFAULT '',
    state        TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'synced', 'sending', 'released')),
    meta_json    TEXT NOT NULL DEFAULT '{}',
    claimed_at   TEXT NOT NULL,
    expires_at   INTEGER NOT NULL,
    PRIMARY KEY (lock_kind, lock_key)
  ) WITHOUT ROWID;`,
  `CREATE INDEX IF NOT EXISTS idx_locks_expires ON in_flight_locks(lock_kind, expires_at);`,
];

const TASKS_DOSSIER_COLUMNS = [
  { name: 'brief_path', ddl: "TEXT NOT NULL DEFAULT ''" },
  { name: 'docs_json', ddl: "TEXT NOT NULL DEFAULT '[]'" },
  { name: 'roadmap_summary_json', ddl: "TEXT NOT NULL DEFAULT ''" },
];

/**
 * Idempotently adds v2 task dossier columns (`brief_path`, `docs_json`, `roadmap_summary_json`) inside `BEGIN IMMEDIATE`.
 */
function ensureTasksDossierColumnsInTx(txDb) {
  const cols = new Set(
    txDb
      .prepare('PRAGMA table_info(tasks)')
      .all()
      .map((c) => String(c?.name || '').trim()),
  );
  for (const col of TASKS_DOSSIER_COLUMNS) {
    if (!cols.has(col.name)) {
      txDb.exec(`ALTER TABLE tasks ADD COLUMN ${col.name} ${col.ddl};`);
    }
  }
}

/**
 * Ensures all 13 schema tables/indexes and v2 columns exist via `PRAGMA user_version` + `schema_migrations` double-check inside `BEGIN IMMEDIATE`.
 */
export function ensureStoreSchema(db) {
  const curVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
  if (curVersion >= CURRENT_SCHEMA_VERSION) {
    try {
      const recorded = db
        .prepare('SELECT version FROM schema_migrations WHERE version = ?')
        .get(CURRENT_SCHEMA_VERSION);
      if (recorded) {
        return { version: curVersion, migrated: false };
      }
    } catch {
      // Fall through to BEGIN IMMEDIATE repair/init
    }
  }

  return runInWriteTransaction(db, (txDb) => {
    const insideVer = Number(txDb.prepare('PRAGMA user_version').get()?.user_version || 0);
    if (insideVer >= CURRENT_SCHEMA_VERSION) {
      try {
        const recorded = txDb
          .prepare('SELECT version FROM schema_migrations WHERE version = ?')
          .get(CURRENT_SCHEMA_VERSION);
        if (recorded) {
          return { version: insideVer, migrated: false };
        }
      } catch {
        // Table missing despite user_version; fall through to CREATE IF NOT EXISTS
      }
    }

    for (const ddl of SCHEMA_DDL_STATEMENTS) {
      txDb.exec(ddl);
    }
    ensureTasksDossierColumnsInTx(txDb);
    txDb
      .prepare(
        'INSERT OR IGNORE INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)',
      )
      .run(
        CURRENT_SCHEMA_VERSION,
        new Date().toISOString(),
        'APT SQLite WAL schema v2 (12 domain tables + tasks dossier columns + schema_migrations)',
      );
    if (insideVer < CURRENT_SCHEMA_VERSION) {
      txDb.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
    }
    return { version: CURRENT_SCHEMA_VERSION, migrated: true };
  });
}

function finalizeWriteTxCommit(
  db,
  { skipCheckpoint = false, startedAt = 0, isAsync = false, attempts = 1 } = {},
) {
  const touchedArchived = Boolean(db && txArchivedTouchedByDb.get(db));
  if (db) txArchivedTouchedByDb.delete(db);
  dbPerfStats.writeTxns += 1;
  scopeVariantsCacheByDb.delete(db);

  const committedKey =
    (db && dbKeyByDb.get(db)) || (activeSlot && activeSlot.db === db ? activeSlot.dbKey : '');
  if (committedKey) {
    const prevEpoch = writeEpochByKey.get(committedKey) || 0;
    writeEpochByKey.set(committedKey, prevEpoch + 1);
    if (touchedArchived) {
      const prevArchEpoch = archivedEpochByKey.get(committedKey) || 0;
      archivedEpochByKey.set(committedKey, prevArchEpoch + 1);
    }
  }

  if (activeSlot && activeSlot.db === db) {
    activeSlot.writeCount += 1;
    if (
      !skipCheckpoint &&
      (activeSlot.writeCount % WAL_PASSIVE_WRITE_INTERVAL === 0 ||
        getWalSizeBytes(activeSlot.dbPath) >= WAL_PASSIVE_THRESHOLD_BYTES)
    ) {
      try {
        db.exec('PRAGMA wal_checkpoint(PASSIVE);');
      } catch {
        // Non-blocking passive checkpoint failure is non-fatal
      }
    }
  }

  if (configuredSlowWriteLogMs > 0 && startedAt > 0 && typeof configuredOnSlowWrite === 'function') {
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= configuredSlowWriteLogMs) {
      try {
        configuredOnSlowWrite({ elapsedMs, async: isAsync, attempts });
      } catch {
        // Ignore diagnostic callback failure
      }
    }
  }
}

function runNestedSavepoint(db, fn) {
  const depth = txDepthByDb.get(db) || 0;
  const sp = `apt_sp_${depth}`;
  db.exec(`SAVEPOINT ${sp};`);
  txDepthByDb.set(db, depth + 1);
  try {
    const result = fn(db);
    if (result && typeof result.then === 'function') {
      throw new Error(
        'SQLite write transaction callback must be synchronous (never hold SQLite lock across await).',
      );
    }
    db.exec(`RELEASE SAVEPOINT ${sp};`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
      db.exec(`RELEASE SAVEPOINT ${sp};`);
    } catch {
      // Ignore savepoint rollback failure if connection aborted
    }
    throw err;
  } finally {
    txDepthByDb.set(db, depth);
  }
}

/**
 * Executes `fn(db)` inside an immediate write transaction (`BEGIN IMMEDIATE`) with retry on transient SQLite lock/busy errors.
 * Nested calls automatically use `SAVEPOINT`.
 */
export function runInWriteTransaction(
  db,
  fn,
  { maxRetries = 3, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS, skipCheckpoint = false } = {},
) {
  const depth = txDepthByDb.get(db) || 0;
  if (depth > 0) {
    return runNestedSavepoint(db, fn);
  }

  const txStartedAt = Date.now();
  const maxAttempts = Math.max(0, Math.floor(Number(maxRetries) || 0));
  for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
    let begun = false;
    let committed = false;
    try {
      db.exec('BEGIN IMMEDIATE;');
      begun = true;
      txDepthByDb.set(db, 1);
      txArchivedTouchedByDb.set(db, false);
      const result = fn(db);
      db.exec('COMMIT;');
      committed = true;
      finalizeWriteTxCommit(db, {
        skipCheckpoint,
        startedAt: txStartedAt,
        isAsync: false,
        attempts: attempt + 1,
      });
      return result;
    } catch (err) {
      if (begun && !committed) {
        scopeVariantsCacheByDb.delete(db);
        txArchivedTouchedByDb.delete(db);
        try {
          db.exec('ROLLBACK;');
        } catch {
          // Ignore rollback failure
        }
      }
      if (!committed && isRetryableSqliteBusyError(err) && attempt < maxAttempts) {
        const base =
          retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] || 25;
        const jitter = Math.floor(Math.random() * 15);
        sleepSyncMs(base + jitter);
        continue;
      }
      throw err;
    } finally {
      if (begun) {
        txDepthByDb.set(db, 0);
        if (!committed) txArchivedTouchedByDb.delete(db);
      }
    }
  }
  return undefined;
}

const DEFAULT_ASYNC_RETRY_DELAYS_MS = [30, 80, 160, 300, 500, 800];

/**
 * Non-blocking async variant of `runInWriteTransaction`: runs synchronous `fn(db)` inside
 * `BEGIN IMMEDIATE ... COMMIT` (never holding SQLite locks across `await`), and yields to the
 * Node.js event loop via `setTimeout` when retrying `SQLITE_BUSY`/`SQLITE_LOCKED` contention.
 */
export async function runInWriteTransactionAsync(
  db,
  fn,
  { maxRetries = 6, retryDelaysMs = DEFAULT_ASYNC_RETRY_DELAYS_MS, skipCheckpoint = false } = {},
) {
  const depth = txDepthByDb.get(db) || 0;
  if (depth > 0) {
    return runNestedSavepoint(db, fn);
  }

  let origBusyTimeout = 0;
  try {
    origBusyTimeout = Number(db.prepare('PRAGMA busy_timeout').pluck().get()) || 0;
  } catch {
    origBusyTimeout = configuredBusyTimeoutMs ?? BUSY_TIMEOUT_MS;
  }

  const txStartedAt = Date.now();
  const maxAttempts = Math.max(0, Math.floor(Number(maxRetries) || 0));
  for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
    let begun = false;
    let committed = false;
    try {
      // Acquire write lock non-blockingly (`busy_timeout = 0`) and immediately restore before
      // running callback or awaiting retry delay so concurrent sync callers keep their timeout.
      if (origBusyTimeout > 0) db.exec('PRAGMA busy_timeout = 0;');
      try {
        db.exec('BEGIN IMMEDIATE;');
        begun = true;
      } finally {
        if (origBusyTimeout > 0) {
          try {
            db.exec(`PRAGMA busy_timeout = ${origBusyTimeout};`);
          } catch {
            // Non-fatal PRAGMA restore
          }
        }
      }
      txDepthByDb.set(db, 1);
      txArchivedTouchedByDb.set(db, false);
      const result = fn(db);
      if (result && typeof result.then === 'function') {
        throw new Error(
          'runInWriteTransactionAsync callback must be synchronous (never hold SQLite lock across await).',
        );
      }
      db.exec('COMMIT;');
      committed = true;
      finalizeWriteTxCommit(db, {
        skipCheckpoint,
        startedAt: txStartedAt,
        isAsync: true,
        attempts: attempt + 1,
      });
      return result;
    } catch (err) {
      if (begun && !committed) {
        scopeVariantsCacheByDb.delete(db);
        txArchivedTouchedByDb.delete(db);
        try {
          db.exec('ROLLBACK;');
        } catch {
          // Ignore rollback failure
        }
      }
      if (begun) {
        txDepthByDb.set(db, 0);
        begun = false;
      }
      if (!committed && isRetryableSqliteBusyError(err) && attempt < maxAttempts) {
        const base =
          retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] || 30;
        const jitter = Math.floor(Math.random() * 20);
        await new Promise((resolveWait) => setTimeout(resolveWait, base + jitter));
        continue;
      }
      throw err;
    } finally {
      if (begun) {
        txDepthByDb.set(db, 0);
        if (!committed) txArchivedTouchedByDb.delete(db);
      }
    }
  }
  return undefined;
}

/**
 * Opens a standalone raw `DatabaseSync` connection to `dbPath` (used for staging/rollback checks).
 */
export function openRawDatabase(
  dbPath,
  { readonly = false, skipSchema = false, busyTimeoutMs = BUSY_TIMEOUT_MS } = {},
) {
  const resolvedDbPath = resolve(String(dbPath || ''));
  assertNotForbiddenHostStateDir(dirname(resolvedDbPath), 'db:openRawDatabase');
  const DatabaseSync = getDatabaseSyncClass();
  const db = readonly
    ? new DatabaseSync(resolvedDbPath, { readOnly: true })
    : new DatabaseSync(resolvedDbPath);
  try {
    applyStorePragmas(db, { readonly, busyTimeoutMs });
    if (!readonly && !skipSchema) {
      ensureStoreSchema(db);
    }
    dbKeyByDb.set(db, normalizeFsKey(tryRealpath(resolvedDbPath) || resolvedDbPath));
    allocateDbInstanceEpoch(db);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore close error on failed init
    }
    throw err;
  }
}

function hasResidualLegacyMigrationArtifacts(realStateDir) {
  if (
    existsSync(join(realStateDir, 'registry.json')) ||
    existsSync(join(realStateDir, 'external-codex-archives.json')) ||
    existsSync(join(realStateDir, 'registry.json.lock')) ||
    existsSync(join(realStateDir, 'locks', 'external-codex-archives.lock'))
  ) {
    return true;
  }
  if (!existsSync(join(realStateDir, '.sqlite-migrated.json'))) {
    try {
      return readdirSync(realStateDir).some(
        (name) =>
          name.startsWith('registry.json.pre-sqlite.') ||
          name.startsWith('external-codex-archives.json.pre-sqlite.') ||
          name.startsWith('apt.db.staging.') ||
          name.startsWith('apt.db.migrating-'),
      );
    } catch {
      return false;
    }
  }
  return false;
}

function closeStoreDbIfUnderPath(targetPath) {
  if (!activeSlot || !targetPath) return false;
  const resolved = resolve(String(targetPath));
  const realTarget = tryRealpath(resolved) || resolved;
  const match =
    isSameOrDescendantPath(resolved, activeSlot.dbPath) ||
    isSameOrDescendantPath(resolved, activeSlot.stateDir) ||
    isSameOrDescendantPath(realTarget, activeSlot.dbPath) ||
    isSameOrDescendantPath(realTarget, activeSlot.realStateDir);
  if (!match) return false;
  return closeStoreDb();
}

function ensureLifecycleHooksRegistered() {
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', () => {
      try {
        closeStoreDb('', { checkpoint: 'PASSIVE', busyTimeoutMs: 50 });
      } catch {
        // Top-level try/catch prevents impacting exit code
      }
    });
  }
  globalThis[CLOSE_FOR_PATH_SYMBOL] = closeStoreDbIfUnderPath;
}

/**
 * Opens or reuses the single active SQLite WAL connection for `stateDir`.
 * Synchronously closes any previously open connection when `stateDir` changes.
 */
export function openStoreDb(stateDir = '', opts = {}) {
  assertNodeSqliteRuntime('db');
  ensureLifecycleHooksRegistered();

  const paths = validateSqliteStatePaths(stateDir, { createDir: true });
  const targetDbPath = paths.dbPath;
  const targetKey = normalizeFsKey(targetDbPath);

  if (activeSlot && activeSlot.dbKey === targetKey) {
    if (existsSync(activeSlot.dbPath)) {
      return activeSlot.db;
    }
    closeStoreDb('', { checkpoint: '' });
  } else if (activeSlot && activeSlot.dbKey !== targetKey) {
    closeStoreDb('', { checkpoint: 'TRUNCATE' });
  }

  if (!opts.skipAutoMigration) {
    const dbExists = existsSync(targetDbPath);
    const hasResidual = hasResidualLegacyMigrationArtifacts(paths.realStateDir);
    if (!dbExists || hasResidual || !verifiedStoreDbKeys.has(targetKey)) {
      ensureSqliteMigrated(paths.realStateDir);
      if (existsSync(targetDbPath)) {
        verifiedStoreDbKeys.add(targetKey);
      }
    }
  }

  const effectiveBusyTimeout = opts?.busyTimeoutMs ?? configuredBusyTimeoutMs ?? BUSY_TIMEOUT_MS;
  const db = openRawDatabase(targetDbPath, { busyTimeoutMs: effectiveBusyTimeout });
  verifiedStoreDbKeys.add(targetKey);
  const openEpoch = allocateDbInstanceEpoch(db);
  activeSlot = {
    stateDir: paths.stateDir,
    realStateDir: paths.realStateDir,
    dbPath: targetDbPath,
    dbKey: targetKey,
    db,
    writeCount: 0,
    openEpoch,
  };
  return db;
}

/**
 * Opens the existing SQLite store for `stateDir` only when `apt.db` or residual legacy migration
 * artifacts already exist (prevents hooks/read probes from creating empty DBs in uninitialized dirs).
 */
export function openStoreDbIfExists(stateDir = '', opts = {}) {
  const paths = validateSqliteStatePaths(stateDir, { createDir: false });
  if (!paths.exists && !(paths.realStateDir && hasResidualLegacyMigrationArtifacts(paths.realStateDir))) {
    const fallbackDir = paths.stateDir;
    if (!existsSync(fallbackDir) || !hasResidualLegacyMigrationArtifacts(fallbackDir)) {
      return null;
    }
  }
  return openStoreDb(stateDir, opts);
}

/**
 * Synchronously closes the active SQLite connection (optionally restricted to `stateDir`),
 * running `PRAGMA wal_checkpoint(<mode>)` safely first to release Windows file locks.
 */
export function closeStoreDb(stateDir = '', { checkpoint = 'TRUNCATE', busyTimeoutMs = null } = {}) {
  if (!activeSlot) return false;
  if (stateDir) {
    const resolvedDir = resolve(String(stateDir).trim());
    const realDir = tryRealpath(resolvedDir) || resolvedDir;
    const targetDbKey = normalizeFsKey(join(realDir, DB_FILENAME));
    const dirMatches =
      targetDbKey === activeSlot.dbKey ||
      normalizeFsKey(resolvedDir) === normalizeFsKey(activeSlot.stateDir) ||
      normalizeFsKey(realDir) === normalizeFsKey(activeSlot.realStateDir);
    if (!dirMatches) return false;
  }

  const slot = activeSlot;
  activeSlot = null;
  verifiedStoreDbKeys.delete(slot.dbKey);
  try {
    if (busyTimeoutMs !== null && busyTimeoutMs !== undefined && Number.isFinite(Number(busyTimeoutMs))) {
      const quickTimeout = Math.max(0, Math.floor(Number(busyTimeoutMs)));
      try {
        slot.db.exec(`PRAGMA busy_timeout = ${quickTimeout};`);
      } catch {
        // Non-fatal busy_timeout adjustment during shutdown
      }
    }
    const normMode = String(checkpoint || '').trim().toUpperCase();
    if (VALID_CHECKPOINT_MODES.has(normMode)) {
      try {
        slot.db.exec(`PRAGMA wal_checkpoint(${normMode});`);
      } catch {
        // Non-fatal checkpoint error during close
      }
    }
  } catch {
    // Ignore close pre-cleanup failure
  } finally {
    try {
      slot.db.close();
    } catch {
      // Ignore already-closed handle errors
    }
  }
  return true;
}

/**
 * Runs `PRAGMA wal_checkpoint(<mode>)` on the active or specified store database.
 */
export function checkpointStoreDb(stateDir = '', mode = 'PASSIVE') {
  const normMode = String(mode || 'PASSIVE').trim().toUpperCase();
  if (!VALID_CHECKPOINT_MODES.has(normMode)) {
    throw new Error(`Invalid SQLite checkpoint mode: ${mode}`);
  }
  if (activeSlot) {
    const matchesActive =
      !stateDir ||
      normalizeFsKey(resolve(String(stateDir).trim())) === normalizeFsKey(activeSlot.stateDir) ||
      normalizeFsKey(tryRealpath(resolve(String(stateDir).trim())) || resolve(String(stateDir).trim())) ===
        normalizeFsKey(activeSlot.realStateDir);
    if (matchesActive) {
      const row = activeSlot.db.prepare(`PRAGMA wal_checkpoint(${normMode})`).get();
      return {
        ok: true,
        mode: normMode,
        busy: Number(row?.busy || 0),
        log: Number(row?.log || 0),
        checkpointed: Number(row?.checkpointed || 0),
      };
    }
  }

  const paths = validateSqliteStatePaths(stateDir, { createDir: false });
  if (!paths.exists) {
    return { ok: false, skipped: true, reason: 'db_not_found', mode: normMode, busy: 0, log: 0, checkpointed: 0 };
  }
  const db = openRawDatabase(paths.dbPath, { skipSchema: true });
  try {
    const row = db.prepare(`PRAGMA wal_checkpoint(${normMode})`).get();
    return {
      ok: true,
      mode: normMode,
      busy: Number(row?.busy || 0),
      log: Number(row?.log || 0),
      checkpointed: Number(row?.checkpointed || 0),
    };
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
  }
}

export function getActiveStoreDbInfo() {
  if (!activeSlot) {
    return { open: false, stateDir: '', dbPath: '', writeCount: 0, openEpoch: 0 };
  }
  return {
    open: true,
    stateDir: activeSlot.stateDir,
    dbPath: activeSlot.dbPath,
    writeCount: activeSlot.writeCount,
    openEpoch: activeSlot.openEpoch,
  };
}

export function getDbDataVersion(db) {
  if (!db) return 0;
  try {
    const row = getStatement(db, 'PRAGMA data_version').get();
    return Number(row?.data_version || 0);
  } catch {
    return 0;
  }
}

export function getDbWriteEpoch(stateDirOrDbPath = '') {
  if (!stateDirOrDbPath) {
    return activeSlot ? writeEpochByKey.get(activeSlot.dbKey) || 0 : 0;
  }
  const key = normalizeFsKey(
    String(stateDirOrDbPath).endsWith(DB_FILENAME)
      ? stateDirOrDbPath
      : join(resolve(String(stateDirOrDbPath)), DB_FILENAME),
  );
  return writeEpochByKey.get(key) || 0;
}

export function getDbArchivedEpoch(stateDirOrDbPath = '') {
  if (!stateDirOrDbPath) {
    return activeSlot ? archivedEpochByKey.get(activeSlot.dbKey) || 0 : 0;
  }
  const key = normalizeFsKey(
    String(stateDirOrDbPath).endsWith(DB_FILENAME)
      ? stateDirOrDbPath
      : join(resolve(String(stateDirOrDbPath)), DB_FILENAME),
  );
  return archivedEpochByKey.get(key) || 0;
}

export function getDbArchivedCacheStamp(db, stateDir = '') {
  const mappedKey = db && typeof db === 'object' ? dbKeyByDb.get(db) : '';
  const dbKey =
    mappedKey ||
    (() => {
      const targetDbPath =
        activeSlot && activeSlot.db === db ? activeSlot.dbPath : getDbPath(stateDir);
      const realTarget = tryRealpath(targetDbPath) || targetDbPath;
      return normalizeFsKey(realTarget);
    })();
  return {
    dbKey,
    dv: getDbDataVersion(db),
    ae: archivedEpochByKey.get(dbKey) || 0,
    oe: getDbInstanceEpoch(db),
    inWriteTx: Boolean(db && typeof db === 'object' && (txDepthByDb.get(db) || 0) > 0),
  };
}

export function getDbCacheStamp(db, stateDir = '') {
  const mappedKey = db && typeof db === 'object' ? dbKeyByDb.get(db) : '';
  const dbKey =
    mappedKey ||
    (() => {
      const targetDbPath =
        activeSlot && activeSlot.db === db ? activeSlot.dbPath : getDbPath(stateDir);
      const realTarget = tryRealpath(targetDbPath) || targetDbPath;
      return normalizeFsKey(realTarget);
    })();
  const dv = getDbDataVersion(db);
  const we = writeEpochByKey.get(dbKey) || 0;
  const oe = getDbInstanceEpoch(db);
  return `${dbKey}|dv:${dv}|we:${we}|oe:${oe}`;
}

export function getDbPerfStats() {
  return {
    ...dbPerfStats,
    dbQueries: dbPerfStats.queries,
    dbWriteTxns: dbPerfStats.writeTxns,
    dbFullSnapshotReads: dbPerfStats.fullSnapshotReads,
    dbFullSnapshotWrites: dbPerfStats.fullSnapshotWrites,
  };
}

export function resetDbPerfStats() {
  dbPerfStats.queries = 0;
  dbPerfStats.writeTxns = 0;
  dbPerfStats.fullSnapshotReads = 0;
  dbPerfStats.fullSnapshotWrites = 0;
  verifiedStoreDbKeys.clear();
}

export function buildTaskSnippetFromPrompt(taskPrompt, maxLen = 160) {
  const raw = String(taskPrompt || '').trim();
  if (!raw) return '';
  const cleaned = raw
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/^(?:任务目标|任務目標|Task\s+Objective|Objective|Goal)\s*[:：\-—]?\s*/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return '';
  const cap = Math.max(40, Number(maxLen) || 160);
  return cleaned.length > cap ? `${cleaned.slice(0, cap - 1)}…` : cleaned;
}

function defaultIsPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') return true;
    return false;
  }
}

// ==================== Relational Snapshot Read / Write Helpers ====================

function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(String(raw));
  } catch {
    return fallback;
  }
}

function safeJsonStringifyOrNull(val) {
  if (val === undefined || val === null) return null;
  return JSON.stringify(val);
}

function buildExtraJson(obj, knownKeys, extraMeta = null) {
  const extra = {};
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (UNSAFE_OBJECT_KEYS.has(k) || knownKeys.has(k) || v === undefined) continue;
      extra[k] = v;
    }
  }
  if (extraMeta && typeof extraMeta === 'object') {
    for (const [mk, mv] of Object.entries(extraMeta)) {
      if (mv !== undefined) extra[mk] = mv;
    }
  }
  return Object.keys(extra).length > 0 ? JSON.stringify(extra) : '{}';
}

function buildTaskExtraJson(task, extraMeta = null) {
  const normLabels = normalizeTaskLabels(task?.labels);
  const normLedger = normalizeDossierWriteLedger(task?.dossierWriteLedger);
  const cleanTask =
    task && typeof task === 'object'
      ? { ...task, labels: undefined, dossierWriteLedger: undefined }
      : task;
  return buildExtraJson(cleanTask, TASK_KNOWN_KEYS, {
    ...(extraMeta && typeof extraMeta === 'object' ? extraMeta : {}),
    labels: normLabels.length > 0 ? normLabels : undefined,
    dossierWriteLedger: normLedger.length > 0 ? normLedger : undefined,
  });
}

function mergeExtraProps(target, extraJson) {
  const parsed = safeJsonParse(extraJson, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const meta = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (UNSAFE_OBJECT_KEYS.has(k)) continue;
    if (k.startsWith('_apt')) {
      meta[k] = v;
    } else if (!(k in target)) {
      target[k] = v;
    }
  }
  return meta;
}

const COORDINATOR_KNOWN_KEYS = new Set([
  'key',
  'conversationId',
  'projectId',
  'projectName',
  'workspacePath',
  'repoRoot',
  'defaultBranch',
  'environmentId',
  'groupId',
  'memoryPath',
  'title',
  'directiveVersion',
  'lastStepCount',
  'rebindSeq',
  'reboundAt',
  'boundAt',
  'createdAt',
  'updatedAt',
  'retiredCoordinatorIds',
  'retiredNotified',
]);

const TASK_KNOWN_KEYS = new Set([
  'taskKey',
  'id',
  'localId',
  'projectSeq',
  'workspaceKey',
  'projectId',
  'coordinatorId',
  'title',
  'status',
  'issueRef',
  'summary',
  'threadIds',
  'threadLinks',
  'createdAt',
  'updatedAt',
  'statusUpdatedAt',
  'completedAt',
  'archivedAt',
  'briefPath',
  'docs',
  'roadmapSummary',
]);

const THREAD_KNOWN_KEYS = new Set([
  'threadId',
  'localId',
  'displayId',
  'projectSeq',
  'workspaceKey',
  'workspacePath',
  'repoRoot',
  'projectId',
  'coordinatorId',
  'conversationId',
  'groupId',
  'environmentId',
  'engine',
  'threadType',
  'title',
  'displayTitle',
  'taskSnippet',
  'taskPrompt',
  'lastSummary',
  'completionSummary',
  'branch',
  'baseRef',
  'worktreePath',
  'archived',
  'archivedAt',
  'runState',
  'bucket',
  'waitingReason',
  'hasPendingBgTask',
  'activeTool',
  'toolStepCount',
  'model',
  'modelAlias',
  'modelEnum',
  'resolvedModel',
  'modelDisplayName',
  'modelSwitchBaselineGenCount',
  'pendingModelSwitch',
  'lastSyncedStepIndex',
  'acknowledgedStepIndex',
  'reboundBaselineStepIndex',
  'reboundBaselineAt',
  'coordinatorRebindSeq',
  'coordinatorReboundAt',
  'pushedToCoordinatorAt',
  'notifiedCoordinatorAt',
  'viewedAt',
  'lastCompletedAt',
  'canceledAt',
  'canceledStepIndex',
  'cancelClearedAt',
  'bgTasksKilledAt',
  'rowVersion',
  'createdAt',
  'updatedAt',
  'git',
  'codex',
  'usage',
  'duration',
  'activeToolObj',
  'stepsProgress',
  'stepsList',
  'pendingUserMessages',
  'taskId',
  'taskLinkUpdatedAt',
]);

const DECISION_KNOWN_KEYS = new Set([
  'id',
  'workspaceKey',
  'projectId',
  'coordinatorId',
  'threadId',
  'source',
  'title',
  'summary',
  'status',
  'options',
  'threadLastCommit',
  'resolvedThreadLastCommit',
  'sendingClaimToken',
  'sendingClaimedAt',
  'resolvedAt',
  'resolvedOptionId',
  'resolvedOptionLabel',
  'resolvedCustomMessage',
  'dismissedBy',
  'createdAt',
  'updatedAt',
]);

const DISMISSED_AUTO_KNOWN_KEYS = new Set([
  'key',
  'workspaceKey',
  'threadId',
  'autoKind',
  'lastCommit',
  'dismissedAt',
  'dismissedBy',
  'resolution',
  'resolvedOptionId',
  'resolvedOptionLabel',
  'customMessage',
]);

function readInConsistentSnapshot(db, fn) {
  const depth = txDepthByDb.get(db) || 0;
  if (depth > 0) {
    return fn(db);
  }
  let inTxn = false;
  try {
    db.exec('BEGIN DEFERRED;');
    inTxn = true;
    const out = fn(db);
    db.exec('COMMIT;');
    inTxn = false;
    return out;
  } catch (err) {
    if (inTxn) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
    }
    throw err;
  }
}

function queryAll(db, sql, ...params) {
  dbPerfStats.queries += 1;
  return getStatement(db, sql).all(...params);
}

function queryOne(db, sql, ...params) {
  dbPerfStats.queries += 1;
  return getStatement(db, sql).get(...params);
}

function runStmt(db, sql, ...params) {
  dbPerfStats.queries += 1;
  return getStatement(db, sql).run(...params);
}

const scopeVariantsCacheByDb = new WeakMap();

function flipWinDriveCase(scopeKey) {
  if (!/^[a-zA-Z]:/.test(scopeKey)) return '';
  return scopeKey[0] === scopeKey[0].toLowerCase()
    ? `${scopeKey[0].toUpperCase()}${scopeKey.slice(1)}`
    : `${scopeKey[0].toLowerCase()}${scopeKey.slice(1)}`;
}

function resolveScopeKeyVariants(db, scopeKey = '') {
  const raw = String(scopeKey || '').trim();
  if (!raw) return [];
  if (process.platform !== 'win32') return [raw];
  const targetLower = raw.toLowerCase();
  const swapped = flipWinDriveCase(raw);
  const inWriteTx = (txDepthByDb.get(db) || 0) > 0;
  const stamp = inWriteTx ? '' : getDbCacheStamp(db);
  let cacheEntry = !inWriteTx && db && typeof db === 'object' ? scopeVariantsCacheByDb.get(db) : null;
  if (!inWriteTx && cacheEntry && cacheEntry.stamp === stamp && cacheEntry.map.has(targetLower)) {
    const out = [...cacheEntry.map.get(targetLower)];
    if (!out.includes(raw)) out.push(raw);
    if (swapped && !out.includes(swapped)) out.push(swapped);
    if (targetLower && !out.includes(targetLower)) out.push(targetLower);
    return out;
  }
  const variants = [];
  const pushUnique = (val) => {
    const s = String(val || '').trim();
    if (s && !variants.includes(s)) variants.push(s);
  };
  pushUnique(raw);
  if (swapped) pushUnique(swapped);
  pushUnique(targetLower);
  const extraRows = queryAll(
    db,
    `SELECT scope_key AS k FROM coordinators WHERE lower(scope_key) = ?
     UNION
     SELECT workspace_key AS k FROM tasks WHERE lower(workspace_key) = ?
     UNION
     SELECT workspace_key AS k FROM threads WHERE lower(workspace_key) = ?
     UNION
     SELECT scope_key AS k FROM sequences WHERE lower(scope_key) = ?
     UNION
     SELECT scope_key AS k FROM watchdog_scopes WHERE lower(scope_key) = ?
     UNION
     SELECT scope_key AS k FROM watchdog_threads WHERE lower(scope_key) = ?
     UNION
     SELECT workspace_key AS k FROM decisions WHERE lower(workspace_key) = ?
     UNION
     SELECT workspace_key AS k FROM dismissed_auto_decisions WHERE lower(workspace_key) = ?`,
    targetLower,
    targetLower,
    targetLower,
    targetLower,
    targetLower,
    targetLower,
    targetLower,
    targetLower,
  );
  for (const r of extraRows) {
    pushUnique(r.k);
  }
  if (!inWriteTx && db && typeof db === 'object') {
    if (!cacheEntry || cacheEntry.stamp !== stamp) {
      cacheEntry = { stamp, map: new Map() };
      scopeVariantsCacheByDb.set(db, cacheEntry);
    }
    cacheEntry.map.set(targetLower, [...variants]);
  }
  return variants;
}

function buildScopeWhereIn(columnSql, variants) {
  if (!Array.isArray(variants) || variants.length === 0) {
    return { clause: '1 = 0', params: [] };
  }
  if (variants.length === 1) {
    return { clause: `${columnSql} = ?`, params: [variants[0]] };
  }
  const placeholders = variants.map(() => '?').join(', ');
  return { clause: `${columnSql} IN (${placeholders})`, params: variants };
}

function hydrateCoordinatorRow(r, retiredRows = []) {
  if (!r) return null;
  const c = {
    key: r.scope_key,
    conversationId: r.conversation_id,
    projectId: r.project_id,
    projectName: r.project_name,
    workspacePath: r.workspace_path,
    repoRoot: r.repo_root,
    defaultBranch: r.default_branch,
    environmentId: r.environment_id,
    groupId: r.group_id,
    memoryPath: r.memory_path,
    title: r.title,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  const meta = mergeExtraProps(c, r.extra_json);
  if (r.directive_version > 0 || meta._aptDirectiveVer0) {
    c.directiveVersion = Number(r.directive_version) || 0;
  }
  if (r.last_step_count > 0) {
    c.lastStepCount = Number(r.last_step_count) || 0;
  }
  if (r.rebind_seq > 0) {
    c.rebindSeq = Number(r.rebind_seq) || 0;
  }
  if (r.rebound_at) {
    c.reboundAt = r.rebound_at;
  }
  if (r.bound_at) {
    c.boundAt = r.bound_at;
  }
  if (Array.isArray(meta._aptOmitCoordFields)) {
    for (const f of meta._aptOmitCoordFields) {
      // Never allow omitting the primary key `key` (prevents invisible ghost scopes)
      if (f === 'key') continue;
      delete c[f];
    }
  }
  if (!c.key && r.scope_key) {
    c.key = r.scope_key;
  }

  if (retiredRows.length > 0) {
    const orderIndex = new Map();
    if (Array.isArray(meta._aptRetiredOrder)) {
      meta._aptRetiredOrder.forEach((cid, idx) => orderIndex.set(cid, idx));
    }
    const sortedRet = [...retiredRows].sort((a, b) => {
      const ia = orderIndex.has(a.retired_conv_id)
        ? orderIndex.get(a.retired_conv_id)
        : Number.MAX_SAFE_INTEGER;
      const ib = orderIndex.has(b.retired_conv_id)
        ? orderIndex.get(b.retired_conv_id)
        : Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
      return (Number(a.rebind_seq) || 0) - (Number(b.rebind_seq) || 0);
    });
    const retiredIds = [];
    const retiredNotified = {};
    const explicitRetiredSet = Array.isArray(meta._aptRetiredOrder)
      ? new Set(meta._aptRetiredOrder)
      : null;
    const explicitNotifiedSet = Array.isArray(meta._aptNotifiedIds)
      ? new Set(meta._aptNotifiedIds)
      : null;
    const retiredMeta =
      meta._aptRetiredMeta &&
      typeof meta._aptRetiredMeta === 'object' &&
      !Array.isArray(meta._aptRetiredMeta)
        ? meta._aptRetiredMeta
        : null;
    for (const rr of sortedRet) {
      if (!explicitRetiredSet || explicitRetiredSet.has(rr.retired_conv_id)) {
        retiredIds.push(rr.retired_conv_id);
      }
      const hasNotified = explicitNotifiedSet
        ? explicitNotifiedSet.has(rr.retired_conv_id)
        : Boolean(rr.notified_at || rr.target_coordinator_id);
      if (hasNotified) {
        const rExtra = retiredMeta?.[rr.retired_conv_id];
        retiredNotified[rr.retired_conv_id] = {
          notifiedAt: rr.notified_at || '',
          targetCoordinatorId: rr.target_coordinator_id || '',
          rebindSeq: Number(rr.rebind_seq) || 0,
          lastStepCount: Number(rr.last_step_count) || 0,
          ...(Number.isInteger(rExtra?.lastCheckpointStep) && rExtra.lastCheckpointStep >= 0
            ? { lastCheckpointStep: rExtra.lastCheckpointStep }
            : {}),
          ...(Number.isInteger(rExtra?.lastContextSummaryStep) &&
          rExtra.lastContextSummaryStep >= 0
            ? { lastContextSummaryStep: rExtra.lastContextSummaryStep }
            : {}),
          ...(rExtra?.transcriptProbeState && typeof rExtra.transcriptProbeState === 'object'
            ? { transcriptProbeState: rExtra.transcriptProbeState }
            : {}),
        };
      }
    }
    if (retiredIds.length > 0) c.retiredCoordinatorIds = retiredIds;
    if (Object.keys(retiredNotified).length > 0) c.retiredNotified = retiredNotified;
  }

  return c;
}

function hydrateTaskRow(r, activeLinks = []) {
  if (!r) return null;
  const task = {
    taskKey: r.task_key,
    id: r.local_id || formatLocalTaskId(r.project_seq) || r.task_key,
    localId: r.local_id || formatLocalTaskId(r.project_seq) || r.task_key,
    projectSeq: Number(r.project_seq) || 0,
    workspaceKey: r.workspace_key,
    projectId: r.project_id,
    coordinatorId: r.coordinator_id,
    title: r.title,
    status: r.status || 'active',
    issueRef: r.issue_ref,
    summary: r.summary,
    threadIds: [],
    threadLinks: {},
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    statusUpdatedAt: r.status_updated_at,
    completedAt: r.completed_at,
    archivedAt: r.archived_at,
    briefPath: r.brief_path ? normalizeTaskBriefPath(r.brief_path) : '',
    docs:
      r.docs_json && r.docs_json !== '[]'
        ? normalizeTaskDocs(safeJsonParse(r.docs_json, []))
        : [],
    roadmapSummary: r.roadmap_summary_json
      ? normalizeTaskRoadmapSummary(safeJsonParse(r.roadmap_summary_json, null))
      : null,
  };
  const meta = mergeExtraProps(task, r.extra_json);
  task.labels = normalizeTaskLabels(task.labels);
  if ('dossierWriteLedger' in task) {
    const normLedger = normalizeDossierWriteLedger(task.dossierWriteLedger);
    if (normLedger.length > 0) task.dossierWriteLedger = normLedger;
    else delete task.dossierWriteLedger;
  }
  for (const al of activeLinks) {
    task.threadIds.push(al.thread_id);
    task.threadLinks[al.thread_id] = {
      state: 'linked',
      updatedAt: al.linked_at || task.updatedAt || task.createdAt || '',
    };
  }
  if (Array.isArray(meta._aptOrphanThreadIds)) {
    for (const tid of meta._aptOrphanThreadIds) {
      if (!task.threadIds.includes(tid)) task.threadIds.push(tid);
      if (!task.threadLinks[tid]) {
        task.threadLinks[tid] = {
          state: 'linked',
          updatedAt: task.updatedAt || task.createdAt || '',
        };
      }
    }
  }
  if (meta._aptUnlinkedLinks && typeof meta._aptUnlinkedLinks === 'object') {
    for (const [tid, entry] of Object.entries(meta._aptUnlinkedLinks)) {
      if (!task.threadLinks[tid] && entry && typeof entry === 'object') {
        task.threadLinks[tid] = {
          state: 'unlinked',
          updatedAt: String(entry.updatedAt || ''),
        };
      }
    }
  }
  return task;
}

function hydrateThreadRow(r, linkedRow = null, { omitTaskPrompt = false } = {}) {
  if (!r) return null;
  const t = {
    threadId: r.thread_id,
    workspaceKey: r.workspace_key,
    workspacePath: r.workspace_path,
    repoRoot: r.repo_root,
    projectId: r.project_id,
    coordinatorId: r.coordinator_id,
    conversationId: r.conversation_id,
    groupId: r.group_id,
    environmentId: r.environment_id,
    engine: r.engine || 'antigravity',
    threadType: r.thread_type,
    title: r.title,
    displayTitle: r.display_title,
    ...(omitTaskPrompt ? {} : { taskPrompt: r.task_prompt }),
    lastSummary: r.last_summary,
    completionSummary: r.completion_summary,
    branch: r.branch,
    baseRef: r.base_ref,
    worktreePath: r.worktree_path,
    archived: Boolean(r.archived),
    archivedAt: r.archived_at,
    runState: r.run_state,
    bucket: r.bucket,
    waitingReason: r.waiting_reason,
    hasPendingBgTask: Boolean(r.has_pending_bg_task),
    activeTool: r.active_tool,
    toolStepCount: Number(r.tool_step_count) || 0,
    model: r.model,
    modelAlias: r.model_alias,
    modelEnum: r.model_enum,
    resolvedModel: r.resolved_model,
    modelDisplayName: r.model_display_name,
    reboundBaselineAt: r.rebound_baseline_at,
    coordinatorRebindSeq: Number(r.coordinator_rebind_seq) || 0,
    coordinatorReboundAt: r.coordinator_rebound_at,
    pushedToCoordinatorAt: r.pushed_to_coordinator_at,
    notifiedCoordinatorAt: r.notified_coordinator_at,
    viewedAt: r.viewed_at,
    lastCompletedAt: r.last_completed_at,
    cancelClearedAt: r.cancel_cleared_at,
    bgTasksKilledAt: r.bg_tasks_killed_at,
    rowVersion: Math.max(1, Number(r.row_version) || 1),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  const meta = mergeExtraProps(t, r.extra_json);
  if (r.local_id) t.localId = r.local_id;
  if (r.display_id) t.displayId = r.display_id;
  if (r.project_seq > 0) t.projectSeq = Number(r.project_seq);
  if (omitTaskPrompt) {
    if (r.task_snippet) t.taskSnippet = r.task_snippet;
  } else if (r.task_snippet && meta._aptHasTaskSnippet !== false) {
    t.taskSnippet = r.task_snippet;
  }
  if (r.model_switch_baseline_gen !== null && r.model_switch_baseline_gen !== undefined) {
    t.modelSwitchBaselineGenCount = Number(r.model_switch_baseline_gen);
  }
  if (r.pending_model_switch_json !== null && r.pending_model_switch_json !== undefined) {
    const parsedSwitch = safeJsonParse(r.pending_model_switch_json, null);
    if (parsedSwitch) t.pendingModelSwitch = parsedSwitch;
  }
  if (Number(r.last_synced_step_index) >= 0) {
    t.lastSyncedStepIndex = Number(r.last_synced_step_index);
  }
  if (Number(r.acknowledged_step_index) >= -1) {
    t.acknowledgedStepIndex = Number(r.acknowledged_step_index);
  }
  if (Number(r.rebound_baseline_step_index) >= 0) {
    t.reboundBaselineStepIndex = Number(r.rebound_baseline_step_index);
  }
  if (r.canceled_at) {
    t.canceledAt = r.canceled_at;
  }
  if (Number(r.canceled_step_index) >= 0) {
    t.canceledStepIndex = Number(r.canceled_step_index);
  }

  const nullFields = new Set(Array.isArray(meta._aptNullFields) ? meta._aptNullFields : []);
  const jsonMappings = [
    ['git', r.git_json],
    ['codex', r.codex_json],
    ['usage', r.usage_json],
    ['duration', r.duration_json],
    ['activeToolObj', r.active_tool_obj_json],
    ['stepsProgress', r.steps_progress_json],
    ['stepsList', r.steps_list_json],
    ['pendingUserMessages', r.pending_user_messages_json],
  ];
  for (const [prop, rawJson] of jsonMappings) {
    if (rawJson !== null && rawJson !== undefined) {
      t[prop] = safeJsonParse(rawJson, null);
    } else if (nullFields.has(prop)) {
      t[prop] = null;
    }
  }

  if (Array.isArray(meta._aptOmitThreadFields)) {
    for (const f of meta._aptOmitThreadFields) {
      if (f === 'rowVersion') continue;
      delete t[f];
    }
    if (meta._aptOmitThreadFields.includes('rowVersion')) {
      delete t.rowVersion;
    }
  }
  // Preserve omitTaskPrompt invariant even if _aptHasTaskSnippet was false
  if (omitTaskPrompt) {
    delete t.taskPrompt;
  }

  const resolvedLinkedKey = linkedRow?.task_key ?? r._linked_task_key ?? '';
  const resolvedLinkedAt = linkedRow?.linked_at ?? r._linked_at ?? '';
  if (resolvedLinkedKey) {
    t.taskId = resolvedLinkedKey;
    if (resolvedLinkedAt) t.taskLinkUpdatedAt = resolvedLinkedAt;
  } else if (meta._aptClearedTaskLink) {
    t.taskId = '';
    if (meta._aptTaskLinkUpdatedAt) t.taskLinkUpdatedAt = meta._aptTaskLinkUpdatedAt;
  }

  return t;
}

function hydrateDecisionRow(r) {
  if (!r) return null;
  const d = {
    id: r.id,
    source: r.source || 'explicit',
    workspaceKey: r.workspace_key,
    projectId: r.project_id,
    coordinatorId: r.coordinator_id,
    threadId: r.thread_id,
    threadLastCommit: r.thread_last_commit,
    resolvedThreadLastCommit: r.resolved_thread_last_commit,
    title: r.title,
    summary: r.summary,
    options: safeJsonParse(r.options_json, []),
    status: r.status || 'pending',
    sendingClaimToken: r.sending_claim_token,
    sendingClaimedAt: r.sending_claimed_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedAt: r.resolved_at,
    resolvedOptionId: r.resolved_option_id,
    resolvedOptionLabel: r.resolved_option_label,
    resolvedCustomMessage: r.resolved_custom_message,
    dismissedBy: r.dismissed_by,
  };
  mergeExtraProps(d, r.extra_json);
  return d;
}

function hydrateDismissedAutoDecisionRow(r) {
  if (!r) return null;
  const entry = {
    key: r.auto_key,
    workspaceKey: r.workspace_key,
    threadId: r.thread_id,
    autoKind: r.auto_kind,
    lastCommit: r.last_commit,
    dismissedAt: r.dismissed_at,
    dismissedBy: r.dismissed_by,
  };
  if (r.resolved_option_id) entry.resolvedOptionId = r.resolved_option_id;
  if (r.resolved_option_label) entry.resolvedOptionLabel = r.resolved_option_label;
  if (r.resolution) entry.resolution = r.resolution;
  if (r.custom_message) entry.customMessage = r.custom_message;
  mergeExtraProps(entry, r.extra_json);
  return entry;
}

function hydrateWatchdogScopeObj(sr, fallbackScopeKey = '') {
  if (!sr) {
    return {
      scopeKey: fallbackScopeKey,
      coordinatorId: '',
      lastPatrolAt: '',
      lastPatrolSkippedReason: '',
      lastActiveCount: 0,
      lastStalledCount: 0,
      updatedAt: '',
      threads: {},
    };
  }
  return {
    scopeKey: sr.scope_key || fallbackScopeKey,
    coordinatorId: sr.coordinator_id || '',
    lastPatrolAt: sr.last_patrol_at || '',
    lastPatrolSkippedReason: sr.last_patrol_skipped_reason || '',
    lastActiveCount: Number(sr.last_active_count) || 0,
    lastStalledCount: Number(sr.last_stalled_count) || 0,
    updatedAt: sr.updated_at || '',
    threads: {},
  };
}

function hydrateWatchdogThreadRow(wr) {
  if (!wr) return null;
  return {
    state: wr.state || 'watching',
    stalled: Boolean(wr.stalled),
    stallReason: wr.stall_reason,
    stallFingerprint: wr.stall_fingerprint,
    stalledSinceAt: wr.stalled_since_at,
    stalledDurationMs: Number(wr.stalled_duration_ms) || 0,
    mismatchSinceAt: wr.mismatch_since_at,
    lastProgressAt: wr.last_progress_at,
    lastObservedUpdatedAt: wr.last_observed_updated_at,
    lastObservedStepCount: Number(wr.last_observed_step_count) || 0,
    lastObservedTranscriptSize: Number(wr.last_observed_transcript_size) || 0,
    lastObservedTranscriptMtimeMs: Number(wr.last_observed_transcript_mtime_ms) || 0,
    alertCount: Number(wr.alert_count) || 0,
    lastAlertFingerprint: wr.last_alert_fingerprint,
    lastAlertAt: wr.last_alert_at,
    lastAlertCoordinatorId: wr.last_alert_coordinator_id,
    nextAlertEligibleAt: wr.next_alert_eligible_at,
    pendingDelivery: Boolean(wr.pending_delivery),
    pendingDeliveryReason: wr.pending_delivery_reason,
    pendingDeliveryPayload:
      wr.pending_delivery_payload_json !== null && wr.pending_delivery_payload_json !== undefined
        ? safeJsonParse(wr.pending_delivery_payload_json, null)
        : null,
    deliveryState: wr.delivery_state,
    deliveryClaimToken: wr.delivery_claim_token,
    deliveryClaimedAt: wr.delivery_claimed_at,
    deliveryClaimOwner: wr.delivery_claim_owner,
    snoozedUntil: wr.snoozed_until,
    snoozedFingerprint: wr.snoozed_fingerprint,
    updatedAt: wr.updated_at,
  };
}

/**
 * Reads the complete legacy-compatible `registry` snapshot object from SQLite inside a consistent read transaction.
 */
export function readRegistrySnapshotFromDb(db, { countPerf = true } = {}) {
  if (countPerf) dbPerfStats.fullSnapshotReads += 1;
  return readInConsistentSnapshot(db, (snapDb) => {
    const seqRows = queryAll(snapDb, 'SELECT kind, scope_key, next_val FROM sequences');
    const coordRows = queryAll(snapDb, 'SELECT * FROM coordinators');
    const retiredRows = queryAll(snapDb, 'SELECT * FROM retired_coordinators');
    const taskRows = queryAll(snapDb, 'SELECT * FROM tasks');
    const threadRows = queryAll(snapDb, 'SELECT * FROM threads');
    const linkRows = queryAll(
      snapDb,
      'SELECT thread_id, task_key, scope_key, sort_order, linked_at FROM task_thread_links ORDER BY task_key ASC, sort_order ASC, linked_at ASC',
    );
    const decisionRows = queryAll(snapDb, 'SELECT * FROM decisions');
    const dismissedRows = queryAll(snapDb, 'SELECT * FROM dismissed_auto_decisions');
    const wdScopeRows = queryAll(snapDb, 'SELECT * FROM watchdog_scopes');
    const wdThreadRows = queryAll(snapDb, 'SELECT * FROM watchdog_threads');
    const lockRows = queryAll(
      snapDb,
      "SELECT lock_key, owner_pid, claim_token, state, meta_json, claimed_at FROM in_flight_locks WHERE lock_kind = 'auto_decision'",
    );

    let seq = 0;
    let decisionSeq = 0;
    const projectSeqs = {};
    const taskSeqs = {};
    for (const r of seqRows) {
      const val = Number(r.next_val) || 0;
      if (r.kind === 'global_thread') {
        seq = val;
      } else if (r.kind === 'global_decision') {
        decisionSeq = val;
      } else if (r.kind === 'project_thread' && r.scope_key && val > 0) {
        projectSeqs[r.scope_key] = val;
      } else if (r.kind === 'project_task' && r.scope_key && val > 0) {
        taskSeqs[r.scope_key] = val;
      }
    }

    const retiredByScope = new Map();
    for (const r of retiredRows) {
      if (!retiredByScope.has(r.scope_key)) retiredByScope.set(r.scope_key, []);
      retiredByScope.get(r.scope_key).push(r);
    }

    const coordinators = {};
    for (const r of coordRows) {
      const c = hydrateCoordinatorRow(r, retiredByScope.get(r.scope_key) || []);
      if (c) coordinators[r.scope_key] = c;
    }

    const linksByTask = new Map();
    const linkByThread = new Map();
    for (const lr of linkRows) {
      if (!linksByTask.has(lr.task_key)) linksByTask.set(lr.task_key, []);
      linksByTask.get(lr.task_key).push(lr);
      linkByThread.set(lr.thread_id, lr);
    }

    const tasks = {};
    for (const r of taskRows) {
      const task = hydrateTaskRow(r, linksByTask.get(r.task_key) || []);
      if (task) tasks[r.task_key] = task;
    }

    const threads = {};
    for (const r of threadRows) {
      const t = hydrateThreadRow(r, linkByThread.get(r.thread_id) || null, {
        omitTaskPrompt: false,
      });
      if (t) {
        const meta = safeJsonParse(r.extra_json, null);
        if (!meta || meta._aptHasRowVersion !== true) delete t.rowVersion;
        threads[r.thread_id] = t;
      }
    }

    const decisions = {};
    let maxDecSeq = 0;
    for (const r of decisionRows) {
      const m = /^dec-(\d+)$/i.exec(String(r.id || '').trim());
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > maxDecSeq) maxDecSeq = n;
      }
      const d = hydrateDecisionRow(r);
      if (d) decisions[r.id] = d;
    }

    const dismissedAutoDecisions = {};
    for (const r of dismissedRows) {
      const entry = hydrateDismissedAutoDecisionRow(r);
      if (entry) dismissedAutoDecisions[r.auto_key] = entry;
    }

    const watchdogState = {};
    for (const sr of wdScopeRows) {
      watchdogState[sr.scope_key] = hydrateWatchdogScopeObj(sr);
    }
    for (const wr of wdThreadRows) {
      if (!watchdogState[wr.scope_key]) {
        watchdogState[wr.scope_key] = hydrateWatchdogScopeObj(null, wr.scope_key);
        watchdogState[wr.scope_key].updatedAt = wr.updated_at || '';
      }
      const entry = hydrateWatchdogThreadRow(wr);
      if (entry) watchdogState[wr.scope_key].threads[wr.thread_id] = entry;
    }

    const inFlightAutoDecisions = {};
    for (const lr of lockRows) {
      const meta = safeJsonParse(lr.meta_json, {});
      const hasMetaUpdated = meta && typeof meta === 'object' && 'updatedAt' in meta;
      inFlightAutoDecisions[lr.lock_key] = {
        state: lr.state,
        token: lr.claim_token,
        claimedAt: lr.claimed_at,
        updatedAt: hasMetaUpdated ? String(meta.updatedAt || '') : lr.claimed_at,
      };
    }

    return {
      version: 1,
      seq,
      decisionSeq: Math.max(decisionSeq, maxDecSeq),
      projectSeqs,
      taskSeqs,
      coordinators,
      threads,
      tasks,
      decisions,
      dismissedAutoDecisions,
      inFlightAutoDecisions,
      watchdogState,
    };
  });
}

function collectCoordinatorOmittedFields(c) {
  const fields = [
    'conversationId',
    'projectId',
    'projectName',
    'workspacePath',
    'repoRoot',
    'defaultBranch',
    'environmentId',
    'groupId',
    'memoryPath',
    'title',
    'createdAt',
    'updatedAt',
  ];
  return fields.filter((f) => !(f in c));
}

function collectThreadOmittedAndNullFields(t) {
  const defaultPresent = [
    'workspacePath',
    'repoRoot',
    'projectId',
    'coordinatorId',
    'conversationId',
    'groupId',
    'environmentId',
    'engine',
    'threadType',
    'title',
    'displayTitle',
    'taskPrompt',
    'lastSummary',
    'completionSummary',
    'branch',
    'baseRef',
    'worktreePath',
    'archived',
    'archivedAt',
    'runState',
    'bucket',
    'waitingReason',
    'hasPendingBgTask',
    'activeTool',
    'toolStepCount',
    'model',
    'modelAlias',
    'modelEnum',
    'resolvedModel',
    'modelDisplayName',
    'reboundBaselineAt',
    'coordinatorRebindSeq',
    'coordinatorReboundAt',
    'pushedToCoordinatorAt',
    'notifiedCoordinatorAt',
    'viewedAt',
    'lastCompletedAt',
    'cancelClearedAt',
    'bgTasksKilledAt',
    'createdAt',
    'updatedAt',
  ];
  const omit = defaultPresent.filter((f) => !(f in t));
  const nullFields = [];
  for (const prop of [
    'git',
    'codex',
    'usage',
    'duration',
    'activeToolObj',
    'stepsProgress',
    'stepsList',
    'pendingUserMessages',
  ]) {
    if (prop in t && t[prop] === null) nullFields.push(prop);
  }
  return { omit, nullFields };
}

const COORDINATOR_UPSERT_SQL = `INSERT INTO coordinators (
   scope_key, conversation_id, project_id, project_name, workspace_path,
   repo_root, default_branch, environment_id, group_id, memory_path, title,
   directive_version, last_step_count, rebind_seq, rebound_at, bound_at,
   created_at, updated_at, extra_json
 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(scope_key) DO UPDATE SET
   conversation_id = excluded.conversation_id,
   project_id = excluded.project_id,
   project_name = excluded.project_name,
   workspace_path = excluded.workspace_path,
   repo_root = excluded.repo_root,
   default_branch = excluded.default_branch,
   environment_id = excluded.environment_id,
   group_id = excluded.group_id,
   memory_path = excluded.memory_path,
   title = excluded.title,
   directive_version = excluded.directive_version,
   last_step_count = excluded.last_step_count,
   rebind_seq = excluded.rebind_seq,
   rebound_at = excluded.rebound_at,
   bound_at = excluded.bound_at,
   created_at = excluded.created_at,
   updated_at = excluded.updated_at,
   extra_json = excluded.extra_json`;

const RETIRED_COORD_UPSERT_SQL = `INSERT INTO retired_coordinators (
   scope_key, retired_conv_id, target_coordinator_id, rebind_seq, notified_at, last_step_count, retired_at
 ) VALUES (?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(scope_key, retired_conv_id) DO UPDATE SET
   target_coordinator_id = excluded.target_coordinator_id,
   rebind_seq = excluded.rebind_seq,
   notified_at = excluded.notified_at,
   last_step_count = excluded.last_step_count,
   retired_at = excluded.retired_at`;

const THREAD_UPSERT_SQL = `INSERT INTO threads (
   thread_id, local_id, display_id, project_seq, workspace_key, workspace_path, repo_root,
   project_id, coordinator_id, conversation_id, group_id, environment_id, engine, thread_type,
   title, display_title, task_snippet, task_prompt, last_summary, completion_summary,
   branch, base_ref, worktree_path, archived, archived_at, run_state, bucket, waiting_reason,
   has_pending_bg_task, active_tool, tool_step_count, model, model_alias, model_enum,
   resolved_model, model_display_name, model_switch_baseline_gen, pending_model_switch_json,
   last_synced_step_index, acknowledged_step_index, rebound_baseline_step_index,
   rebound_baseline_at, coordinator_rebind_seq, coordinator_rebound_at,
   pushed_to_coordinator_at, notified_coordinator_at, viewed_at, last_completed_at,
   canceled_at, canceled_step_index, cancel_cleared_at, bg_tasks_killed_at,
   row_version, created_at, updated_at,
   git_json, codex_json, usage_json, duration_json, active_tool_obj_json,
   steps_progress_json, steps_list_json, pending_user_messages_json, extra_json
 ) VALUES (
   ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
   ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
   ?, ?, ?, ?, ?
 )
 ON CONFLICT(thread_id) DO UPDATE SET
   local_id = excluded.local_id,
   display_id = excluded.display_id,
   project_seq = excluded.project_seq,
   workspace_key = excluded.workspace_key,
   workspace_path = excluded.workspace_path,
   repo_root = excluded.repo_root,
   project_id = excluded.project_id,
   coordinator_id = excluded.coordinator_id,
   conversation_id = excluded.conversation_id,
   group_id = excluded.group_id,
   environment_id = excluded.environment_id,
   engine = excluded.engine,
   thread_type = excluded.thread_type,
   title = excluded.title,
   display_title = excluded.display_title,
   task_snippet = excluded.task_snippet,
   task_prompt = excluded.task_prompt,
   last_summary = excluded.last_summary,
   completion_summary = excluded.completion_summary,
   branch = excluded.branch,
   base_ref = excluded.base_ref,
   worktree_path = excluded.worktree_path,
   archived = excluded.archived,
   archived_at = excluded.archived_at,
   run_state = excluded.run_state,
   bucket = excluded.bucket,
   waiting_reason = excluded.waiting_reason,
   has_pending_bg_task = excluded.has_pending_bg_task,
   active_tool = excluded.active_tool,
   tool_step_count = excluded.tool_step_count,
   model = excluded.model,
   model_alias = excluded.model_alias,
   model_enum = excluded.model_enum,
   resolved_model = excluded.resolved_model,
   model_display_name = excluded.model_display_name,
   model_switch_baseline_gen = excluded.model_switch_baseline_gen,
   pending_model_switch_json = excluded.pending_model_switch_json,
   last_synced_step_index = excluded.last_synced_step_index,
   acknowledged_step_index = excluded.acknowledged_step_index,
   rebound_baseline_step_index = excluded.rebound_baseline_step_index,
   rebound_baseline_at = excluded.rebound_baseline_at,
   coordinator_rebind_seq = excluded.coordinator_rebind_seq,
   coordinator_rebound_at = excluded.coordinator_rebound_at,
   pushed_to_coordinator_at = excluded.pushed_to_coordinator_at,
   notified_coordinator_at = excluded.notified_coordinator_at,
   viewed_at = excluded.viewed_at,
   last_completed_at = excluded.last_completed_at,
   canceled_at = excluded.canceled_at,
   canceled_step_index = excluded.canceled_step_index,
   cancel_cleared_at = excluded.cancel_cleared_at,
   bg_tasks_killed_at = excluded.bg_tasks_killed_at,
   row_version = threads.row_version + 1,
   created_at = excluded.created_at,
   updated_at = excluded.updated_at,
   git_json = excluded.git_json,
   codex_json = excluded.codex_json,
   usage_json = excluded.usage_json,
   duration_json = excluded.duration_json,
   active_tool_obj_json = excluded.active_tool_obj_json,
   steps_progress_json = excluded.steps_progress_json,
   steps_list_json = excluded.steps_list_json,
   pending_user_messages_json = excluded.pending_user_messages_json,
   extra_json = excluded.extra_json`;

const TASK_UPSERT_SQL = `INSERT INTO tasks (
   task_key, local_id, project_seq, workspace_key, project_id, coordinator_id,
   title, status, issue_ref, summary, created_at, updated_at,
   status_updated_at, completed_at, archived_at,
   brief_path, docs_json, roadmap_summary_json, extra_json
 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(task_key) DO UPDATE SET
   local_id = excluded.local_id,
   project_seq = excluded.project_seq,
   workspace_key = excluded.workspace_key,
   project_id = excluded.project_id,
   coordinator_id = excluded.coordinator_id,
   title = excluded.title,
   status = excluded.status,
   issue_ref = excluded.issue_ref,
   summary = excluded.summary,
   created_at = excluded.created_at,
   updated_at = excluded.updated_at,
   status_updated_at = excluded.status_updated_at,
   completed_at = excluded.completed_at,
   archived_at = excluded.archived_at,
   brief_path = excluded.brief_path,
   docs_json = excluded.docs_json,
   roadmap_summary_json = excluded.roadmap_summary_json,
   extra_json = excluded.extra_json`;

const DECISION_UPSERT_SQL = `INSERT INTO decisions (
   id, workspace_key, project_id, coordinator_id, thread_id, source, title, summary,
   status, options_json, thread_last_commit, resolved_thread_last_commit,
   sending_claim_token, sending_claimed_at, resolved_at, resolved_option_id,
   resolved_option_label, resolved_custom_message, dismissed_by, created_at, updated_at, extra_json
 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(id) DO UPDATE SET
   workspace_key = excluded.workspace_key,
   project_id = excluded.project_id,
   coordinator_id = excluded.coordinator_id,
   thread_id = excluded.thread_id,
   source = excluded.source,
   title = excluded.title,
   summary = excluded.summary,
   status = excluded.status,
   options_json = excluded.options_json,
   thread_last_commit = excluded.thread_last_commit,
   resolved_thread_last_commit = excluded.resolved_thread_last_commit,
   sending_claim_token = excluded.sending_claim_token,
   sending_claimed_at = excluded.sending_claimed_at,
   resolved_at = excluded.resolved_at,
   resolved_option_id = excluded.resolved_option_id,
   resolved_option_label = excluded.resolved_option_label,
   resolved_custom_message = excluded.resolved_custom_message,
   dismissed_by = excluded.dismissed_by,
   created_at = excluded.created_at,
   updated_at = excluded.updated_at,
   extra_json = excluded.extra_json`;

const DISMISSED_AUTO_UPSERT_SQL = `INSERT INTO dismissed_auto_decisions (
   auto_key, workspace_key, thread_id, auto_kind, last_commit, dismissed_at,
   dismissed_by, resolution, resolved_option_id, resolved_option_label, custom_message, extra_json
 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(auto_key) DO UPDATE SET
   workspace_key = excluded.workspace_key,
   thread_id = excluded.thread_id,
   auto_kind = excluded.auto_kind,
   last_commit = excluded.last_commit,
   dismissed_at = excluded.dismissed_at,
   dismissed_by = excluded.dismissed_by,
   resolution = excluded.resolution,
   resolved_option_id = excluded.resolved_option_id,
   resolved_option_label = excluded.resolved_option_label,
   custom_message = excluded.custom_message,
   extra_json = excluded.extra_json`;

const WD_SCOPE_UPSERT_SQL = `INSERT INTO watchdog_scopes (
   scope_key, coordinator_id, last_patrol_at, last_patrol_skipped_reason,
   last_active_count, last_stalled_count, updated_at
 ) VALUES (?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(scope_key) DO UPDATE SET
   coordinator_id = excluded.coordinator_id,
   last_patrol_at = excluded.last_patrol_at,
   last_patrol_skipped_reason = excluded.last_patrol_skipped_reason,
   last_active_count = excluded.last_active_count,
   last_stalled_count = excluded.last_stalled_count,
   updated_at = excluded.updated_at`;

const WD_THREAD_UPSERT_SQL = `INSERT INTO watchdog_threads (
   scope_key, thread_id, state, stalled, stall_reason, stall_fingerprint,
   stalled_since_at, stalled_duration_ms, mismatch_since_at, last_progress_at,
   last_observed_updated_at, last_observed_step_count, last_observed_transcript_size,
   last_observed_transcript_mtime_ms, alert_count, last_alert_fingerprint, last_alert_at,
   last_alert_coordinator_id, next_alert_eligible_at, pending_delivery, pending_delivery_reason,
   pending_delivery_payload_json, delivery_state, delivery_claim_token, delivery_claimed_at,
   delivery_claim_owner, snoozed_until, snoozed_fingerprint, updated_at
 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(scope_key, thread_id) DO UPDATE SET
   state = excluded.state,
   stalled = excluded.stalled,
   stall_reason = excluded.stall_reason,
   stall_fingerprint = excluded.stall_fingerprint,
   stalled_since_at = excluded.stalled_since_at,
   stalled_duration_ms = excluded.stalled_duration_ms,
   mismatch_since_at = excluded.mismatch_since_at,
   last_progress_at = excluded.last_progress_at,
   last_observed_updated_at = excluded.last_observed_updated_at,
   last_observed_step_count = excluded.last_observed_step_count,
   last_observed_transcript_size = excluded.last_observed_transcript_size,
   last_observed_transcript_mtime_ms = excluded.last_observed_transcript_mtime_ms,
   alert_count = excluded.alert_count,
   last_alert_fingerprint = excluded.last_alert_fingerprint,
   last_alert_at = excluded.last_alert_at,
   last_alert_coordinator_id = excluded.last_alert_coordinator_id,
   next_alert_eligible_at = excluded.next_alert_eligible_at,
   pending_delivery = excluded.pending_delivery,
   pending_delivery_reason = excluded.pending_delivery_reason,
   pending_delivery_payload_json = excluded.pending_delivery_payload_json,
   delivery_state = excluded.delivery_state,
   delivery_claim_token = excluded.delivery_claim_token,
   delivery_claimed_at = excluded.delivery_claimed_at,
   delivery_claim_owner = excluded.delivery_claim_owner,
   snoozed_until = excluded.snoozed_until,
   snoozed_fingerprint = excluded.snoozed_fingerprint,
   updated_at = excluded.updated_at`;

const THREAD_COMPACT_COLUMNS_LIST = [
  't.thread_id',
  't.local_id',
  't.display_id',
  't.project_seq',
  't.workspace_key',
  't.workspace_path',
  't.repo_root',
  't.project_id',
  't.coordinator_id',
  't.conversation_id',
  't.group_id',
  't.environment_id',
  't.engine',
  't.thread_type',
  't.title',
  't.display_title',
  't.task_snippet',
  't.last_summary',
  't.completion_summary',
  't.branch',
  't.base_ref',
  't.worktree_path',
  't.archived',
  't.archived_at',
  't.run_state',
  't.bucket',
  't.waiting_reason',
  't.has_pending_bg_task',
  't.active_tool',
  't.tool_step_count',
  't.model',
  't.model_alias',
  't.model_enum',
  't.resolved_model',
  't.model_display_name',
  't.model_switch_baseline_gen',
  't.pending_model_switch_json',
  't.last_synced_step_index',
  't.acknowledged_step_index',
  't.rebound_baseline_step_index',
  't.rebound_baseline_at',
  't.coordinator_rebind_seq',
  't.coordinator_rebound_at',
  't.pushed_to_coordinator_at',
  't.notified_coordinator_at',
  't.viewed_at',
  't.last_completed_at',
  't.canceled_at',
  't.canceled_step_index',
  't.cancel_cleared_at',
  't.bg_tasks_killed_at',
  't.row_version',
  't.created_at',
  't.updated_at',
  't.git_json',
  't.codex_json',
  't.usage_json',
  't.duration_json',
  't.active_tool_obj_json',
  't.steps_progress_json',
  't.steps_list_json',
  't.pending_user_messages_json',
  't.extra_json',
].join(', ');

function buildCoordinatorWriteTuple(scopeKey, c) {
  const retiredIds = Array.isArray(c.retiredCoordinatorIds)
    ? c.retiredCoordinatorIds.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  const notifiedMap =
    c.retiredNotified && typeof c.retiredNotified === 'object' && !Array.isArray(c.retiredNotified)
      ? c.retiredNotified
      : {};
  const notifiedKeys = Object.keys(notifiedMap).filter(Boolean);
  const retiredMeta = {};
  for (const retId of new Set([...retiredIds, ...notifiedKeys])) {
    const n = notifiedMap[retId];
    if (!n || typeof n !== 'object') continue;
    const extraEntry = {};
    if (Number.isInteger(n.lastCheckpointStep) && n.lastCheckpointStep >= 0) {
      extraEntry.lastCheckpointStep = n.lastCheckpointStep;
    }
    if (Number.isInteger(n.lastContextSummaryStep) && n.lastContextSummaryStep >= 0) {
      extraEntry.lastContextSummaryStep = n.lastContextSummaryStep;
    }
    if (n.transcriptProbeState && typeof n.transcriptProbeState === 'object') {
      extraEntry.transcriptProbeState = n.transcriptProbeState;
    }
    if (Object.keys(extraEntry).length > 0) {
      retiredMeta[retId] = extraEntry;
    }
  }
  const omitCoord = collectCoordinatorOmittedFields(c);
  const extraJson = buildExtraJson(c, COORDINATOR_KNOWN_KEYS, {
    _aptDirectiveVer0: c.directiveVersion === 0 ? true : undefined,
    _aptOmitCoordFields: omitCoord.length > 0 ? omitCoord : undefined,
    _aptRetiredOrder: retiredIds.length > 0 ? retiredIds : undefined,
    _aptNotifiedIds: notifiedKeys.length > 0 ? notifiedKeys : undefined,
    _aptRetiredMeta: Object.keys(retiredMeta).length > 0 ? retiredMeta : undefined,
  });
  return {
    params: [
      scopeKey,
      String(c.conversationId || ''),
      String(c.projectId || ''),
      String(c.projectName || ''),
      String(c.workspacePath || ''),
      String(c.repoRoot || ''),
      String(c.defaultBranch || ''),
      String(c.environmentId || ''),
      String(c.groupId || ''),
      String(c.memoryPath || ''),
      String(c.title || ''),
      Number(c.directiveVersion) || 0,
      Number(c.lastStepCount) || 0,
      Number(c.rebindSeq) || 0,
      String(c.reboundAt || ''),
      String(c.boundAt || ''),
      String(c.createdAt || ''),
      String(c.updatedAt || ''),
      extraJson,
    ],
    retiredRows: [...new Set([...retiredIds, ...notifiedKeys])].map((retId) => {
      const n = notifiedMap[retId];
      return {
        scopeKey,
        retiredConvId: retId,
        targetCoordinatorId: String(n?.targetCoordinatorId || ''),
        rebindSeq: Number(n?.rebindSeq) || 0,
        notifiedAt: String(n?.notifiedAt || ''),
        lastStepCount: Number(n?.lastStepCount) || 0,
        retiredAt: String(n?.retiredAt || c.reboundAt || ''),
      };
    }),
  };
}

function runThreadUpsertInTx(txDb, tid, t) {
  const { omit, nullFields } = collectThreadOmittedAndNullFields(t);
  const hasClearedTaskLink = 'taskId' in t && !String(t.taskId || '').trim();
  const extraJson = buildExtraJson(t, THREAD_KNOWN_KEYS, {
    _aptOmitThreadFields: omit.length > 0 ? omit : undefined,
    _aptNullFields: nullFields.length > 0 ? nullFields : undefined,
    _aptHasTaskSnippet: 'taskSnippet' in t ? true : false,
    _aptHasRowVersion: 'rowVersion' in t ? true : false,
    _aptClearedTaskLink: hasClearedTaskLink ? true : undefined,
    _aptTaskLinkUpdatedAt: hasClearedTaskLink && t.taskLinkUpdatedAt ? String(t.taskLinkUpdatedAt) : undefined,
  });
  const computedSnippet = String(t.taskSnippet || buildTaskSnippetFromPrompt(t.taskPrompt) || '');
  return runStmt(
    txDb,
    THREAD_UPSERT_SQL,
    tid,
    String(t.localId || ''),
    String(t.displayId || ''),
    Number(t.projectSeq) || 0,
    String(t.workspaceKey || ''),
    String(t.workspacePath || ''),
    String(t.repoRoot || ''),
    String(t.projectId || ''),
    String(t.coordinatorId || ''),
    String(t.conversationId || ''),
    String(t.groupId || ''),
    String(t.environmentId || ''),
    String(t.engine || 'antigravity'),
    String(t.threadType || ''),
    String(t.title || ''),
    String(t.displayTitle || ''),
    computedSnippet,
    String(t.taskPrompt || ''),
    String(t.lastSummary || ''),
    String(t.completionSummary || ''),
    String(t.branch || ''),
    String(t.baseRef || ''),
    String(t.worktreePath || ''),
    t.archived ? 1 : 0,
    String(t.archivedAt || ''),
    String(t.runState || ''),
    String(t.bucket || ''),
    String(t.waitingReason || ''),
    t.hasPendingBgTask ? 1 : 0,
    String(t.activeTool || ''),
    Number(t.toolStepCount) || 0,
    String(t.model || ''),
    String(t.modelAlias || ''),
    String(t.modelEnum || ''),
    String(t.resolvedModel || ''),
    String(t.modelDisplayName || ''),
    Number.isInteger(t.modelSwitchBaselineGenCount) ? t.modelSwitchBaselineGenCount : null,
    safeJsonStringifyOrNull(t.pendingModelSwitch),
    Number.isInteger(t.lastSyncedStepIndex) ? t.lastSyncedStepIndex : -1,
    Number.isInteger(t.acknowledgedStepIndex) ? t.acknowledgedStepIndex : -2,
    Number.isInteger(t.reboundBaselineStepIndex) ? t.reboundBaselineStepIndex : -1,
    String(t.reboundBaselineAt || ''),
    Number(t.coordinatorRebindSeq) || 0,
    String(t.coordinatorReboundAt || ''),
    String(t.pushedToCoordinatorAt || ''),
    String(t.notifiedCoordinatorAt || ''),
    String(t.viewedAt || ''),
    String(t.lastCompletedAt || ''),
    String(t.canceledAt || ''),
    Number.isInteger(t.canceledStepIndex) ? t.canceledStepIndex : -1,
    String(t.cancelClearedAt || ''),
    String(t.bgTasksKilledAt || ''),
    Math.max(1, Number(t.rowVersion) || 1),
    String(t.createdAt || ''),
    String(t.updatedAt || ''),
    safeJsonStringifyOrNull(t.git),
    safeJsonStringifyOrNull(t.codex),
    safeJsonStringifyOrNull(t.usage),
    safeJsonStringifyOrNull(t.duration),
    safeJsonStringifyOrNull(t.activeToolObj),
    safeJsonStringifyOrNull(t.stepsProgress),
    safeJsonStringifyOrNull(t.stepsList),
    safeJsonStringifyOrNull(t.pendingUserMessages),
    extraJson,
  );
}

/**
 * Persists a full normalized `registry` snapshot into SQLite inside a single `BEGIN IMMEDIATE` write transaction.
 */
export function writeRegistrySnapshotToDb(db, reg, { nowIso = new Date().toISOString(), countPerf = true } = {}) {
  if (countPerf) dbPerfStats.fullSnapshotWrites += 1;
  return runInWriteTransaction(db, (txDb) => {
    markTxTouchedArchived(txDb);
    const coordsObj = reg?.coordinators && typeof reg.coordinators === 'object' ? reg.coordinators : {};
    const threadsObj = reg?.threads && typeof reg.threads === 'object' ? reg.threads : {};
    const tasksObj = reg?.tasks && typeof reg.tasks === 'object' ? reg.tasks : {};
    const decisionsObj = reg?.decisions && typeof reg.decisions === 'object' ? reg.decisions : {};
    const dismissedObj =
      reg?.dismissedAutoDecisions && typeof reg.dismissedAutoDecisions === 'object'
        ? reg.dismissedAutoDecisions
        : {};
    const inFlightObj =
      reg?.inFlightAutoDecisions && typeof reg.inFlightAutoDecisions === 'object'
        ? reg.inFlightAutoDecisions
        : {};
    const wdObj = reg?.watchdogState && typeof reg.watchdogState === 'object' ? reg.watchdogState : {};

    // 1. Sequences
    const desiredSeqRows = new Map();
    desiredSeqRows.set('global_thread\x00__global__', {
      kind: 'global_thread',
      scopeKey: '__global__',
      val: Math.max(0, Number(reg?.seq) || 0),
    });
    desiredSeqRows.set('global_decision\x00__global__', {
      kind: 'global_decision',
      scopeKey: '__global__',
      val: Math.max(0, Number(reg?.decisionSeq) || 0),
    });
    for (const [sk, rawVal] of Object.entries(reg?.projectSeqs || {})) {
      const val = Math.max(0, Number(rawVal) || 0);
      if (sk && val > 0) {
        desiredSeqRows.set(`project_thread\x00${sk}`, { kind: 'project_thread', scopeKey: sk, val });
      }
    }
    for (const [sk, rawVal] of Object.entries(reg?.taskSeqs || {})) {
      const val = Math.max(0, Number(rawVal) || 0);
      if (sk && val > 0) {
        desiredSeqRows.set(`project_task\x00${sk}`, { kind: 'project_task', scopeKey: sk, val });
      }
    }
    const existingSeqs = queryAll(txDb, 'SELECT kind, scope_key FROM sequences');
    const delSeqStmt = getStatement(txDb, 'DELETE FROM sequences WHERE kind = ? AND scope_key = ?');
    for (const r of existingSeqs) {
      if (!desiredSeqRows.has(`${r.kind}\x00${r.scope_key}`)) {
        delSeqStmt.run(r.kind, r.scope_key);
      }
    }
    const upsertSeqStmt = getStatement(
      txDb,
      `INSERT INTO sequences (kind, scope_key, next_val, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(kind, scope_key) DO UPDATE SET
         next_val = excluded.next_val,
         updated_at = excluded.updated_at`,
    );
    for (const entry of desiredSeqRows.values()) {
      upsertSeqStmt.run(entry.kind, entry.scopeKey, entry.val, nowIso);
    }

    // 2. Coordinators & Retired Coordinators
    const desiredCoords = new Map();
    for (const [ck, c] of Object.entries(coordsObj)) {
      if (!c || typeof c !== 'object' || UNSAFE_OBJECT_KEYS.has(ck)) continue;
      desiredCoords.set(ck, c);
    }
    const existingCoordRows = queryAll(txDb, 'SELECT scope_key FROM coordinators');
    const delCoordStmt = getStatement(txDb, 'DELETE FROM coordinators WHERE scope_key = ?');
    for (const r of existingCoordRows) {
      if (!desiredCoords.has(r.scope_key)) {
        delCoordStmt.run(r.scope_key);
      }
    }
    const upsertCoordStmt = getStatement(txDb, COORDINATOR_UPSERT_SQL);

    const desiredRetired = new Map();
    for (const [ck, c] of desiredCoords.entries()) {
      const { params, retiredRows } = buildCoordinatorWriteTuple(ck, c);
      upsertCoordStmt.run(...params);
      for (const rr of retiredRows) {
        desiredRetired.set(`${ck}\x00${rr.retiredConvId}`, rr);
      }
    }

    const existingRetRows = queryAll(txDb, 'SELECT scope_key, retired_conv_id FROM retired_coordinators');
    const delRetStmt = getStatement(
      txDb,
      'DELETE FROM retired_coordinators WHERE scope_key = ? AND retired_conv_id = ?',
    );
    for (const r of existingRetRows) {
      if (!desiredRetired.has(`${r.scope_key}\x00${r.retired_conv_id}`)) {
        delRetStmt.run(r.scope_key, r.retired_conv_id);
      }
    }
    const upsertRetStmt = getStatement(txDb, RETIRED_COORD_UPSERT_SQL);
    for (const rr of desiredRetired.values()) {
      upsertRetStmt.run(
        rr.scopeKey,
        rr.retiredConvId,
        rr.targetCoordinatorId,
        rr.rebindSeq,
        rr.notifiedAt,
        rr.lastStepCount,
        rr.retiredAt,
      );
    }

    // 3. Threads
    const desiredThreads = new Map();
    for (const [tid, t] of Object.entries(threadsObj)) {
      if (!t || typeof t !== 'object' || UNSAFE_OBJECT_KEYS.has(tid)) continue;
      desiredThreads.set(tid, t);
    }
    const existingThreadRows = queryAll(txDb, 'SELECT thread_id FROM threads');
    const delThreadStmt = getStatement(txDb, 'DELETE FROM threads WHERE thread_id = ?');
    for (const r of existingThreadRows) {
      if (!desiredThreads.has(r.thread_id)) {
        delThreadStmt.run(r.thread_id);
      }
    }
    const upsertThreadStmt = getStatement(txDb, THREAD_UPSERT_SQL);

    for (const [tid, t] of desiredThreads.entries()) {
      const { omit, nullFields } = collectThreadOmittedAndNullFields(t);
      const hasClearedTaskLink = 'taskId' in t && !String(t.taskId || '').trim();
      const extraJson = buildExtraJson(t, THREAD_KNOWN_KEYS, {
        _aptOmitThreadFields: omit.length > 0 ? omit : undefined,
        _aptNullFields: nullFields.length > 0 ? nullFields : undefined,
        _aptHasTaskSnippet: 'taskSnippet' in t ? true : false,
        _aptHasRowVersion: 'rowVersion' in t ? true : false,
        _aptClearedTaskLink: hasClearedTaskLink ? true : undefined,
        _aptTaskLinkUpdatedAt: hasClearedTaskLink && t.taskLinkUpdatedAt ? String(t.taskLinkUpdatedAt) : undefined,
      });
      upsertThreadStmt.run(
        tid,
        String(t.localId || ''),
        String(t.displayId || ''),
        Number(t.projectSeq) || 0,
        String(t.workspaceKey || ''),
        String(t.workspacePath || ''),
        String(t.repoRoot || ''),
        String(t.projectId || ''),
        String(t.coordinatorId || ''),
        String(t.conversationId || ''),
        String(t.groupId || ''),
        String(t.environmentId || ''),
        String(t.engine || 'antigravity'),
        String(t.threadType || ''),
        String(t.title || ''),
        String(t.displayTitle || ''),
        String(t.taskSnippet || buildTaskSnippetFromPrompt(t.taskPrompt) || ''),
        String(t.taskPrompt || ''),
        String(t.lastSummary || ''),
        String(t.completionSummary || ''),
        String(t.branch || ''),
        String(t.baseRef || ''),
        String(t.worktreePath || ''),
        t.archived ? 1 : 0,
        String(t.archivedAt || ''),
        String(t.runState || ''),
        String(t.bucket || ''),
        String(t.waitingReason || ''),
        t.hasPendingBgTask ? 1 : 0,
        String(t.activeTool || ''),
        Number(t.toolStepCount) || 0,
        String(t.model || ''),
        String(t.modelAlias || ''),
        String(t.modelEnum || ''),
        String(t.resolvedModel || ''),
        String(t.modelDisplayName || ''),
        Number.isInteger(t.modelSwitchBaselineGenCount) ? t.modelSwitchBaselineGenCount : null,
        safeJsonStringifyOrNull(t.pendingModelSwitch),
        Number.isInteger(t.lastSyncedStepIndex) ? t.lastSyncedStepIndex : -1,
        Number.isInteger(t.acknowledgedStepIndex) ? t.acknowledgedStepIndex : -2,
        Number.isInteger(t.reboundBaselineStepIndex) ? t.reboundBaselineStepIndex : -1,
        String(t.reboundBaselineAt || ''),
        Number(t.coordinatorRebindSeq) || 0,
        String(t.coordinatorReboundAt || ''),
        String(t.pushedToCoordinatorAt || ''),
        String(t.notifiedCoordinatorAt || ''),
        String(t.viewedAt || ''),
        String(t.lastCompletedAt || ''),
        String(t.canceledAt || ''),
        Number.isInteger(t.canceledStepIndex) ? t.canceledStepIndex : -1,
        String(t.cancelClearedAt || ''),
        String(t.bgTasksKilledAt || ''),
        Math.max(1, Number(t.rowVersion) || 1),
        String(t.createdAt || ''),
        String(t.updatedAt || ''),
        safeJsonStringifyOrNull(t.git),
        safeJsonStringifyOrNull(t.codex),
        safeJsonStringifyOrNull(t.usage),
        safeJsonStringifyOrNull(t.duration),
        safeJsonStringifyOrNull(t.activeToolObj),
        safeJsonStringifyOrNull(t.stepsProgress),
        safeJsonStringifyOrNull(t.stepsList),
        safeJsonStringifyOrNull(t.pendingUserMessages),
        extraJson,
      );
    }

    // 4. Tasks & Task-Thread Links
    const desiredTasks = new Map();
    const seenScopeLocalIds = new Set();
    for (const [tk, task] of Object.entries(tasksObj)) {
      if (!task || typeof task !== 'object' || UNSAFE_OBJECT_KEYS.has(tk)) continue;
      desiredTasks.set(tk, task);
    }
    const existingTaskRows = queryAll(txDb, 'SELECT task_key FROM tasks');
    const delTaskStmt = getStatement(txDb, 'DELETE FROM tasks WHERE task_key = ?');
    for (const r of existingTaskRows) {
      if (!desiredTasks.has(r.task_key)) {
        delTaskStmt.run(r.task_key);
      }
    }
    const upsertTaskStmt = getStatement(
      txDb,
      `INSERT INTO tasks (
         task_key, local_id, project_seq, workspace_key, project_id, coordinator_id,
         title, status, issue_ref, summary, created_at, updated_at,
         status_updated_at, completed_at, archived_at,
         brief_path, docs_json, roadmap_summary_json, extra_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_key) DO UPDATE SET
         local_id = excluded.local_id,
         project_seq = excluded.project_seq,
         workspace_key = excluded.workspace_key,
         project_id = excluded.project_id,
         coordinator_id = excluded.coordinator_id,
         title = excluded.title,
         status = excluded.status,
         issue_ref = excluded.issue_ref,
         summary = excluded.summary,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at,
         status_updated_at = excluded.status_updated_at,
         completed_at = excluded.completed_at,
         archived_at = excluded.archived_at,
         brief_path = excluded.brief_path,
         docs_json = excluded.docs_json,
         roadmap_summary_json = excluded.roadmap_summary_json,
         extra_json = excluded.extra_json`,
    );

    const desiredLinks = new Map(); // threadId -> { threadId, taskKey, scopeKey, sortOrder, linkedAt }
    for (const [tk, task] of desiredTasks.entries()) {
      const wsKey = String(task.workspaceKey || '');
      let localId = String(task.localId || task.id || '');
      if (localId) {
        const uniqKey = `${wsKey}\x00${localId}`;
        if (seenScopeLocalIds.has(uniqKey)) {
          localId = '';
        } else {
          seenScopeLocalIds.add(uniqKey);
        }
      }
      const status = ['active', 'blocked', 'completed', 'archived'].includes(task.status)
        ? task.status
        : 'active';
      const unlinkedLinks = {};
      if (task.threadLinks && typeof task.threadLinks === 'object') {
        for (const [tid, linkEntry] of Object.entries(task.threadLinks)) {
          if (linkEntry?.state === 'unlinked') {
            unlinkedLinks[tid] = { state: 'unlinked', updatedAt: String(linkEntry.updatedAt || '') };
          }
        }
      }
      const orphanThreadIds = [];
      const orderedIds = Array.isArray(task.threadIds) ? task.threadIds : [];
      orderedIds.forEach((rawTid, idx) => {
        const tid = String(rawTid || '').trim();
        if (!tid) return;
        if (!desiredThreads.has(tid)) {
          orphanThreadIds.push(tid);
          return;
        }
        const linkedAt = String(
          task.threadLinks?.[tid]?.updatedAt ||
            desiredThreads.get(tid)?.taskLinkUpdatedAt ||
            task.updatedAt ||
            '',
        );
        desiredLinks.set(tid, {
          threadId: tid,
          taskKey: tk,
          scopeKey: wsKey || String(desiredThreads.get(tid)?.workspaceKey || ''),
          sortOrder: idx,
          linkedAt,
        });
      });

      const extraJson = buildTaskExtraJson(task, {
        _aptUnlinkedLinks: Object.keys(unlinkedLinks).length > 0 ? unlinkedLinks : undefined,
        _aptOrphanThreadIds: orphanThreadIds.length > 0 ? orphanThreadIds : undefined,
      });

      const briefPath = normalizeTaskBriefPath(task.briefPath);
      const docsJson = JSON.stringify(normalizeTaskDocs(task.docs));
      const normRoadmap = normalizeTaskRoadmapSummary(task.roadmapSummary);
      const roadmapJson = normRoadmap ? JSON.stringify(normRoadmap) : '';

      upsertTaskStmt.run(
        tk,
        localId,
        Number(task.projectSeq) || parseUnifiedLocalTaskSeq(localId) || 0,
        wsKey,
        String(task.projectId || ''),
        String(task.coordinatorId || ''),
        String(task.title || ''),
        status,
        String(task.issueRef || ''),
        String(task.summary || ''),
        String(task.createdAt || ''),
        String(task.updatedAt || ''),
        String(task.statusUpdatedAt || ''),
        String(task.completedAt || ''),
        String(task.archivedAt || ''),
        briefPath,
        docsJson,
        roadmapJson,
        extraJson,
      );
    }

    // Also pick up any thread.taskId that points to an existing task even if task.threadIds didn't include it yet
    for (const [tid, t] of desiredThreads.entries()) {
      const targetTaskKey = String(t.taskId || '').trim();
      if (!targetTaskKey || !desiredTasks.has(targetTaskKey) || desiredLinks.has(tid)) continue;
      const targetTask = desiredTasks.get(targetTaskKey);
      if (targetTask?.threadLinks?.[tid]?.state === 'unlinked') continue;
      if (
        t.workspaceKey &&
        targetTask?.workspaceKey &&
        !isSameScopeKey(t.workspaceKey, targetTask.workspaceKey)
      ) {
        continue;
      }
      desiredLinks.set(tid, {
        threadId: tid,
        taskKey: targetTaskKey,
        scopeKey: String(t.workspaceKey || targetTask?.workspaceKey || ''),
        sortOrder: 0,
        linkedAt: String(t.taskLinkUpdatedAt || targetTask?.updatedAt || ''),
      });
    }

    const existingLinkRows = queryAll(txDb, 'SELECT thread_id FROM task_thread_links');
    const delLinkStmt = getStatement(txDb, 'DELETE FROM task_thread_links WHERE thread_id = ?');
    for (const r of existingLinkRows) {
      if (!desiredLinks.has(r.thread_id)) {
        delLinkStmt.run(r.thread_id);
      }
    }
    const upsertLinkStmt = getStatement(
      txDb,
      `INSERT INTO task_thread_links (thread_id, task_key, scope_key, sort_order, linked_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         task_key = excluded.task_key,
         scope_key = excluded.scope_key,
         sort_order = excluded.sort_order,
         linked_at = excluded.linked_at`,
    );
    for (const lk of desiredLinks.values()) {
      upsertLinkStmt.run(lk.threadId, lk.taskKey, lk.scopeKey, lk.sortOrder, lk.linkedAt);
    }

    // 5. Decisions
    const desiredDecisions = new Map();
    for (const [did, d] of Object.entries(decisionsObj)) {
      if (!d || typeof d !== 'object' || UNSAFE_OBJECT_KEYS.has(did)) continue;
      desiredDecisions.set(did, d);
    }
    const existingDecRows = queryAll(txDb, 'SELECT id FROM decisions');
    const delDecStmt = getStatement(txDb, 'DELETE FROM decisions WHERE id = ?');
    for (const r of existingDecRows) {
      if (!desiredDecisions.has(r.id)) {
        delDecStmt.run(r.id);
      }
    }
    const upsertDecStmt = getStatement(
      txDb,
      `INSERT INTO decisions (
         id, workspace_key, project_id, coordinator_id, thread_id, source, title, summary,
         status, options_json, thread_last_commit, resolved_thread_last_commit,
         sending_claim_token, sending_claimed_at, resolved_at, resolved_option_id,
         resolved_option_label, resolved_custom_message, dismissed_by, created_at, updated_at, extra_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         workspace_key = excluded.workspace_key,
         project_id = excluded.project_id,
         coordinator_id = excluded.coordinator_id,
         thread_id = excluded.thread_id,
         source = excluded.source,
         title = excluded.title,
         summary = excluded.summary,
         status = excluded.status,
         options_json = excluded.options_json,
         thread_last_commit = excluded.thread_last_commit,
         resolved_thread_last_commit = excluded.resolved_thread_last_commit,
         sending_claim_token = excluded.sending_claim_token,
         sending_claimed_at = excluded.sending_claimed_at,
         resolved_at = excluded.resolved_at,
         resolved_option_id = excluded.resolved_option_id,
         resolved_option_label = excluded.resolved_option_label,
         resolved_custom_message = excluded.resolved_custom_message,
         dismissed_by = excluded.dismissed_by,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at,
         extra_json = excluded.extra_json`,
    );
    for (const [did, d] of desiredDecisions.entries()) {
      const status = VALID_DECISION_STATUSES.has(d.status) ? d.status : 'pending';
      upsertDecStmt.run(
        did,
        String(d.workspaceKey || ''),
        String(d.projectId || ''),
        String(d.coordinatorId || ''),
        String(d.threadId || ''),
        String(d.source || 'explicit'),
        String(d.title || ''),
        String(d.summary || ''),
        status,
        JSON.stringify(Array.isArray(d.options) ? d.options : []),
        String(d.threadLastCommit || ''),
        String(d.resolvedThreadLastCommit || ''),
        String(d.sendingClaimToken || ''),
        String(d.sendingClaimedAt || ''),
        String(d.resolvedAt || ''),
        String(d.resolvedOptionId || ''),
        String(d.resolvedOptionLabel || ''),
        String(d.resolvedCustomMessage || ''),
        String(d.dismissedBy || ''),
        String(d.createdAt || ''),
        String(d.updatedAt || ''),
        buildExtraJson(d, DECISION_KNOWN_KEYS),
      );
    }

    // 6. Dismissed Auto Decisions
    const desiredDismissed = new Map();
    for (const [ak, entry] of Object.entries(dismissedObj)) {
      if (!entry || typeof entry !== 'object' || UNSAFE_OBJECT_KEYS.has(ak)) continue;
      desiredDismissed.set(ak, entry);
    }
    const existingDisRows = queryAll(txDb, 'SELECT auto_key FROM dismissed_auto_decisions');
    const delDisStmt = getStatement(txDb, 'DELETE FROM dismissed_auto_decisions WHERE auto_key = ?');
    for (const r of existingDisRows) {
      if (!desiredDismissed.has(r.auto_key)) {
        delDisStmt.run(r.auto_key);
      }
    }
    const upsertDisStmt = getStatement(
      txDb,
      `INSERT INTO dismissed_auto_decisions (
         auto_key, workspace_key, thread_id, auto_kind, last_commit, dismissed_at,
         dismissed_by, resolution, resolved_option_id, resolved_option_label, custom_message, extra_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(auto_key) DO UPDATE SET
         workspace_key = excluded.workspace_key,
         thread_id = excluded.thread_id,
         auto_kind = excluded.auto_kind,
         last_commit = excluded.last_commit,
         dismissed_at = excluded.dismissed_at,
         dismissed_by = excluded.dismissed_by,
         resolution = excluded.resolution,
         resolved_option_id = excluded.resolved_option_id,
         resolved_option_label = excluded.resolved_option_label,
         custom_message = excluded.custom_message,
         extra_json = excluded.extra_json`,
    );
    for (const [ak, e] of desiredDismissed.entries()) {
      upsertDisStmt.run(
        ak,
        String(e.workspaceKey || ''),
        String(e.threadId || ''),
        String(e.autoKind || ''),
        String(e.lastCommit || ''),
        String(e.dismissedAt || ''),
        String(e.dismissedBy || ''),
        String(e.resolution || ''),
        String(e.resolvedOptionId || ''),
        String(e.resolvedOptionLabel || ''),
        String(e.customMessage || ''),
        buildExtraJson(e, DISMISSED_AUTO_KNOWN_KEYS),
      );
    }

    // 7. Watchdog Scopes & Watchdog Threads
    const desiredWdScopes = new Map();
    const desiredWdThreads = new Map();
    for (const [sk, sc] of Object.entries(wdObj)) {
      if (!sc || typeof sc !== 'object' || UNSAFE_OBJECT_KEYS.has(sk)) continue;
      desiredWdScopes.set(sk, sc);
      const thMap = sc.threads && typeof sc.threads === 'object' ? sc.threads : {};
      for (const [tid, entry] of Object.entries(thMap)) {
        if (!entry || typeof entry !== 'object' || !desiredThreads.has(tid)) continue;
        desiredWdThreads.set(`${sk}\x00${tid}`, { scopeKey: sk, threadId: tid, entry });
      }
    }
    const existingWdScopes = queryAll(txDb, 'SELECT scope_key FROM watchdog_scopes');
    const delWdScopeStmt = getStatement(txDb, 'DELETE FROM watchdog_scopes WHERE scope_key = ?');
    for (const r of existingWdScopes) {
      if (!desiredWdScopes.has(r.scope_key)) {
        delWdScopeStmt.run(r.scope_key);
      }
    }
    const upsertWdScopeStmt = getStatement(
      txDb,
      `INSERT INTO watchdog_scopes (
         scope_key, coordinator_id, last_patrol_at, last_patrol_skipped_reason,
         last_active_count, last_stalled_count, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET
         coordinator_id = excluded.coordinator_id,
         last_patrol_at = excluded.last_patrol_at,
         last_patrol_skipped_reason = excluded.last_patrol_skipped_reason,
         last_active_count = excluded.last_active_count,
         last_stalled_count = excluded.last_stalled_count,
         updated_at = excluded.updated_at`,
    );
    for (const [sk, sc] of desiredWdScopes.entries()) {
      upsertWdScopeStmt.run(
        sk,
        String(sc.coordinatorId || ''),
        String(sc.lastPatrolAt || ''),
        String(sc.lastPatrolSkippedReason || ''),
        Number(sc.lastActiveCount) || 0,
        Number(sc.lastStalledCount) || 0,
        String(sc.updatedAt || ''),
      );
    }

    const existingWdThreads = queryAll(txDb, 'SELECT scope_key, thread_id FROM watchdog_threads');
    const delWdThreadStmt = getStatement(
      txDb,
      'DELETE FROM watchdog_threads WHERE scope_key = ? AND thread_id = ?',
    );
    for (const r of existingWdThreads) {
      if (!desiredWdThreads.has(`${r.scope_key}\x00${r.thread_id}`)) {
        delWdThreadStmt.run(r.scope_key, r.thread_id);
      }
    }
    const upsertWdThreadStmt = getStatement(
      txDb,
      `INSERT INTO watchdog_threads (
         scope_key, thread_id, state, stalled, stall_reason, stall_fingerprint,
         stalled_since_at, stalled_duration_ms, mismatch_since_at, last_progress_at,
         last_observed_updated_at, last_observed_step_count, last_observed_transcript_size,
         last_observed_transcript_mtime_ms, alert_count, last_alert_fingerprint, last_alert_at,
         last_alert_coordinator_id, next_alert_eligible_at, pending_delivery, pending_delivery_reason,
         pending_delivery_payload_json, delivery_state, delivery_claim_token, delivery_claimed_at,
         delivery_claim_owner, snoozed_until, snoozed_fingerprint, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key, thread_id) DO UPDATE SET
         state = excluded.state,
         stalled = excluded.stalled,
         stall_reason = excluded.stall_reason,
         stall_fingerprint = excluded.stall_fingerprint,
         stalled_since_at = excluded.stalled_since_at,
         stalled_duration_ms = excluded.stalled_duration_ms,
         mismatch_since_at = excluded.mismatch_since_at,
         last_progress_at = excluded.last_progress_at,
         last_observed_updated_at = excluded.last_observed_updated_at,
         last_observed_step_count = excluded.last_observed_step_count,
         last_observed_transcript_size = excluded.last_observed_transcript_size,
         last_observed_transcript_mtime_ms = excluded.last_observed_transcript_mtime_ms,
         alert_count = excluded.alert_count,
         last_alert_fingerprint = excluded.last_alert_fingerprint,
         last_alert_at = excluded.last_alert_at,
         last_alert_coordinator_id = excluded.last_alert_coordinator_id,
         next_alert_eligible_at = excluded.next_alert_eligible_at,
         pending_delivery = excluded.pending_delivery,
         pending_delivery_reason = excluded.pending_delivery_reason,
         pending_delivery_payload_json = excluded.pending_delivery_payload_json,
         delivery_state = excluded.delivery_state,
         delivery_claim_token = excluded.delivery_claim_token,
         delivery_claimed_at = excluded.delivery_claimed_at,
         delivery_claim_owner = excluded.delivery_claim_owner,
         snoozed_until = excluded.snoozed_until,
         snoozed_fingerprint = excluded.snoozed_fingerprint,
         updated_at = excluded.updated_at`,
    );
    for (const { scopeKey, threadId, entry } of desiredWdThreads.values()) {
      const state = VALID_WATCHDOG_STATES.has(entry.state) ? entry.state : 'watching';
      upsertWdThreadStmt.run(
        scopeKey,
        threadId,
        state,
        entry.stalled ? 1 : 0,
        String(entry.stallReason || ''),
        String(entry.stallFingerprint || ''),
        String(entry.stalledSinceAt || ''),
        Number(entry.stalledDurationMs) || 0,
        String(entry.mismatchSinceAt || ''),
        String(entry.lastProgressAt || ''),
        String(entry.lastObservedUpdatedAt || ''),
        Number(entry.lastObservedStepCount) || 0,
        Number(entry.lastObservedTranscriptSize) || 0,
        Number(entry.lastObservedTranscriptMtimeMs) || 0,
        Number(entry.alertCount) || 0,
        String(entry.lastAlertFingerprint || ''),
        String(entry.lastAlertAt || ''),
        String(entry.lastAlertCoordinatorId || ''),
        String(entry.nextAlertEligibleAt || ''),
        entry.pendingDelivery ? 1 : 0,
        String(entry.pendingDeliveryReason || ''),
        safeJsonStringifyOrNull(entry.pendingDeliveryPayload),
        String(entry.deliveryState || ''),
        String(entry.deliveryClaimToken || ''),
        String(entry.deliveryClaimedAt || ''),
        String(entry.deliveryClaimOwner || ''),
        String(entry.snoozedUntil || ''),
        String(entry.snoozedFingerprint || ''),
        String(entry.updatedAt || ''),
      );
    }

    // 8. In-flight auto decision locks
    const desiredLocks = new Map();
    for (const [lk, entry] of Object.entries(inFlightObj)) {
      if (!entry || typeof entry !== 'object' || UNSAFE_OBJECT_KEYS.has(lk)) continue;
      desiredLocks.set(lk, entry);
    }
    const existingLockRows = queryAll(
      txDb,
      "SELECT lock_key FROM in_flight_locks WHERE lock_kind = 'auto_decision'",
    );
    const delLockStmt = getStatement(
      txDb,
      "DELETE FROM in_flight_locks WHERE lock_kind = 'auto_decision' AND lock_key = ?",
    );
    for (const r of existingLockRows) {
      if (!desiredLocks.has(r.lock_key)) {
        delLockStmt.run(r.lock_key);
      }
    }
    const upsertLockStmt = getStatement(
      txDb,
      `INSERT INTO in_flight_locks (
         lock_kind, lock_key, owner_pid, claim_token, state, meta_json, claimed_at, expires_at
       ) VALUES ('auto_decision', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(lock_kind, lock_key) DO UPDATE SET
         owner_pid = excluded.owner_pid,
         claim_token = excluded.claim_token,
         state = excluded.state,
         meta_json = excluded.meta_json,
         claimed_at = excluded.claimed_at,
         expires_at = excluded.expires_at`,
    );
    for (const [lk, entry] of desiredLocks.entries()) {
      const state = VALID_LOCK_STATES.has(entry.state) ? entry.state : 'sending';
      const rawClaimedAt = String(entry.claimedAt ?? '');
      const updatedAt = String(entry.updatedAt || rawClaimedAt || nowIso);
      const refIso = String(entry.updatedAt || rawClaimedAt || nowIso);
      const refMs = Date.parse(refIso);
      const safeRefMs = Number.isFinite(refMs) ? refMs : Date.now();
      upsertLockStmt.run(
        lk,
        process.pid,
        String(entry.token || ''),
        state,
        JSON.stringify({ updatedAt }),
        rawClaimedAt,
        safeRefMs + DECISION_CLAIM_STALE_MS,
      );
    }

    return {
      coordinators: desiredCoords.size,
      retiredCoordinators: desiredRetired.size,
      tasks: desiredTasks.size,
      threads: desiredThreads.size,
      taskThreadLinks: desiredLinks.size,
      decisions: desiredDecisions.size,
      dismissedAutoDecisions: desiredDismissed.size,
      watchdogScopes: desiredWdScopes.size,
      watchdogThreads: desiredWdThreads.size,
      inFlightLocks: desiredLocks.size,
    };
  });
}

/**
 * Reads external soft-archive records into a legacy `{ version: 1, scopes }` object.
 * Pass `{ codexOnly: true }` when exporting legacy `v2.2.x` snapshots so `claude:` keys are excluded.
 */
export function readExternalArchivesFromDb(db, { codexOnly = false } = {}) {
  const rows = queryAll(
    db,
    'SELECT * FROM external_codex_archives ORDER BY scope_key ASC, session_id_lower ASC',
  );
  const scopes = Object.create(null);
  for (const r of rows) {
    if (UNSAFE_OBJECT_KEYS.has(r.scope_key) || UNSAFE_OBJECT_KEYS.has(r.session_id_lower)) {
      continue;
    }
    if (codexOnly && String(r.session_id_lower || '').toLowerCase().startsWith('claude:')) {
      continue;
    }
    if (!scopes[r.scope_key]) {
      scopes[r.scope_key] = { sessions: Object.create(null) };
    }
    scopes[r.scope_key].sessions[r.session_id_lower] = {
      sessionId: r.session_id,
      archivedAt: r.archived_at,
      title: r.title,
      cwd: r.cwd,
      branch: r.branch,
      model: r.model,
      matchedVia: r.matched_via === 'worktree' ? 'worktree' : 'repo',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      fileSize: Number(r.file_size) || 0,
      resumeCommand: r.resume_command || `codex resume ${r.session_id}`,
    };
  }
  return { version: 1, scopes };
}

/**
 * Lists soft-archived external Codex session rows for a single `scopeKey` directly via SQL index.
 */
export function queryExternalArchivesByScope(db, scopeKey) {
  return queryAll(
    db,
    'SELECT * FROM external_codex_archives WHERE scope_key = ? ORDER BY session_id_lower ASC',
    scopeKey,
  );
}

/**
 * Replaces or inserts external Codex archive entries into `external_codex_archives`.
 */
export function writeExternalArchivesToDb(db, doc) {
  return runInWriteTransaction(db, (txDb) => {
    const scopesObj = doc?.scopes && typeof doc.scopes === 'object' ? doc.scopes : {};
    const desired = new Map();
    for (const [scopeKey, scopeVal] of Object.entries(scopesObj)) {
      if (!scopeKey || UNSAFE_OBJECT_KEYS.has(scopeKey)) continue;
      const sessions = scopeVal?.sessions && typeof scopeVal.sessions === 'object' ? scopeVal.sessions : {};
      for (const [sidLower, rec] of Object.entries(sessions)) {
        if (!sidLower || UNSAFE_OBJECT_KEYS.has(sidLower) || !rec || !rec.sessionId) continue;
        desired.set(`${scopeKey}\x00${sidLower}`, { scopeKey, sidLower, rec });
      }
    }

    const existingRows = queryAll(
      txDb,
      'SELECT scope_key, session_id_lower FROM external_codex_archives',
    );
    const delStmt = getStatement(
      txDb,
      'DELETE FROM external_codex_archives WHERE scope_key = ? AND session_id_lower = ?',
    );
    for (const r of existingRows) {
      if (!desired.has(`${r.scope_key}\x00${r.session_id_lower}`)) {
        delStmt.run(r.scope_key, r.session_id_lower);
      }
    }

    const upsertStmt = getStatement(
      txDb,
      `INSERT INTO external_codex_archives (
         scope_key, session_id_lower, session_id, archived_at, title, cwd,
         branch, model, matched_via, created_at, updated_at, file_size, resume_command
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key, session_id_lower) DO UPDATE SET
         session_id = excluded.session_id,
         archived_at = excluded.archived_at,
         title = excluded.title,
         cwd = excluded.cwd,
         branch = excluded.branch,
         model = excluded.model,
         matched_via = excluded.matched_via,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at,
         file_size = excluded.file_size,
         resume_command = excluded.resume_command`,
    );
    for (const { scopeKey, sidLower, rec } of desired.values()) {
      upsertStmt.run(
        scopeKey,
        sidLower,
        String(rec.sessionId || ''),
        String(rec.archivedAt || ''),
        String(rec.title || ''),
        String(rec.cwd || ''),
        String(rec.branch || ''),
        String(rec.model || ''),
        rec.matchedVia === 'worktree' ? 'worktree' : 'repo',
        String(rec.createdAt || ''),
        String(rec.updatedAt || ''),
        Math.max(0, Number(rec.fileSize) || 0),
        String(rec.resumeCommand || `codex resume ${rec.sessionId}`),
      );
    }
    return desired.size;
  });
}

// ==================== Fine-Grained Repository Reads & Writes (Stage 2) ====================

function parseJsonObject(raw) {
  const parsed = safeJsonParse(raw, null);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function queryThreadLinksByTaskKeys(db, taskKeys = []) {
  const keys = [...new Set(taskKeys.map((k) => String(k || '').trim()).filter(Boolean))];
  if (keys.length === 0) return new Map();
  const placeholders = keys.map(() => '?').join(', ');
  const linkRows = queryAll(
    db,
    `SELECT thread_id, task_key, scope_key, sort_order, linked_at
     FROM task_thread_links
     WHERE task_key IN (${placeholders})
     ORDER BY task_key ASC, sort_order ASC, linked_at ASC`,
    ...keys,
  );
  const byTask = new Map();
  for (const lr of linkRows) {
    if (!byTask.has(lr.task_key)) byTask.set(lr.task_key, []);
    byTask.get(lr.task_key).push(lr);
  }
  return byTask;
}

function findMatchingThreadLinksForSingleThread(txDb, tid, t) {
  // Helper for updating extra_json when taskId is cleared/set without full snapshot
  return queryOne(txDb, 'SELECT task_key, scope_key, sort_order, linked_at FROM task_thread_links WHERE thread_id = ?', tid);
}

export function querySequencesForScope(db, scopeKey = '') {
  const variants = scopeKey ? resolveScopeKeyVariants(db, scopeKey) : [];
  const rows = queryAll(db, 'SELECT kind, scope_key, next_val FROM sequences');
  let seq = 0;
  let decisionSeq = 0;
  let projectSeq = 0;
  let taskSeq = 0;
  for (const r of rows) {
    const val = Number(r.next_val) || 0;
    if (r.kind === 'global_thread') {
      seq = Math.max(seq, val);
    } else if (r.kind === 'global_decision') {
      decisionSeq = Math.max(decisionSeq, val);
    } else if (
      r.kind === 'project_thread' &&
      scopeKey &&
      (variants.includes(r.scope_key) ||
        (process.platform === 'win32' &&
          String(r.scope_key || '').toLowerCase() === String(scopeKey).toLowerCase()))
    ) {
      projectSeq = Math.max(projectSeq, val);
    } else if (
      r.kind === 'project_task' &&
      scopeKey &&
      (variants.includes(r.scope_key) ||
        (process.platform === 'win32' &&
          String(r.scope_key || '').toLowerCase() === String(scopeKey).toLowerCase()))
    ) {
      taskSeq = Math.max(taskSeq, val);
    }
  }
  return { seq, decisionSeq, projectSeq, taskSeq };
}

export function queryCoordinatorByScope(db, scopeKey) {
  const variants = resolveScopeKeyVariants(db, scopeKey);
  if (variants.length === 0) return null;
  const { clause, params } = buildScopeWhereIn('scope_key', variants);
  const coordRow = queryOne(db, `SELECT * FROM coordinators WHERE ${clause} LIMIT 1`, ...params);
  if (!coordRow) return null;
  const retiredRows = queryAll(
    db,
    'SELECT * FROM retired_coordinators WHERE scope_key = ?',
    coordRow.scope_key,
  );
  return hydrateCoordinatorRow(coordRow, retiredRows);
}

export function queryCoordinatorByConversationId(db, conversationId) {
  const convId = String(conversationId || '').trim();
  if (!convId) return null;
  const coordRow = queryOne(
    db,
    'SELECT * FROM coordinators WHERE conversation_id = ? LIMIT 1',
    convId,
  );
  if (!coordRow) return null;
  const retiredRows = queryAll(
    db,
    'SELECT * FROM retired_coordinators WHERE scope_key = ?',
    coordRow.scope_key,
  );
  return {
    scopeKey: coordRow.scope_key,
    coordinator: hydrateCoordinatorRow(coordRow, retiredRows),
  };
}

export function queryCoordinatorByProjectId(db, projectId) {
  const pid = String(projectId || '').trim();
  if (!pid) return null;
  const coordRow = queryOne(
    db,
    'SELECT * FROM coordinators WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1',
    pid,
  );
  if (!coordRow) return null;
  const retiredRows = queryAll(
    db,
    'SELECT * FROM retired_coordinators WHERE scope_key = ?',
    coordRow.scope_key,
  );
  return {
    scopeKey: coordRow.scope_key,
    coordinator: hydrateCoordinatorRow(coordRow, retiredRows),
  };
}

export function queryAllCoordinators(db) {
  const coordRows = queryAll(db, 'SELECT * FROM coordinators');
  const retiredRows = queryAll(db, 'SELECT * FROM retired_coordinators');
  const retiredByScope = new Map();
  for (const r of retiredRows) {
    if (!retiredByScope.has(r.scope_key)) retiredByScope.set(r.scope_key, []);
    retiredByScope.get(r.scope_key).push(r);
  }
  const coordinators = {};
  for (const r of coordRows) {
    const c = hydrateCoordinatorRow(r, retiredByScope.get(r.scope_key) || []);
    if (c) coordinators[r.scope_key] = c;
  }
  return coordinators;
}

export function queryRetiredCoordinator(db, retiredConvId) {
  const cid = String(retiredConvId || '').trim();
  if (!cid) return [];
  const rows = queryAll(
    db,
    `SELECT rc.*, c.conversation_id AS active_conversation_id, c.project_id AS c_project_id,
            c.project_name AS c_project_name, c.workspace_path AS c_workspace_path,
            c.repo_root AS c_repo_root, c.default_branch AS c_default_branch,
            c.environment_id AS c_environment_id, c.group_id AS c_group_id,
            c.memory_path AS c_memory_path, c.title AS c_title,
            c.directive_version AS c_directive_version, c.last_step_count AS c_last_step_count,
            c.rebind_seq AS c_rebind_seq, c.rebound_at AS c_rebound_at, c.bound_at AS c_bound_at,
            c.created_at AS c_created_at, c.updated_at AS c_updated_at, c.extra_json AS c_extra_json
     FROM retired_coordinators rc
     JOIN coordinators c ON c.scope_key = rc.scope_key
     WHERE rc.retired_conv_id = ?
     ORDER BY rc.rebind_seq DESC, rc.retired_at DESC`,
    cid,
  );
  const results = [];
  for (const r of rows) {
    const retiredRows = queryAll(
      db,
      'SELECT * FROM retired_coordinators WHERE scope_key = ?',
      r.scope_key,
    );
    const coordinator = hydrateCoordinatorRow(
      {
        scope_key: r.scope_key,
        conversation_id: r.active_conversation_id,
        project_id: r.c_project_id,
        project_name: r.c_project_name,
        workspace_path: r.c_workspace_path,
        repo_root: r.c_repo_root,
        default_branch: r.c_default_branch,
        environment_id: r.c_environment_id,
        group_id: r.c_group_id,
        memory_path: r.c_memory_path,
        title: r.c_title,
        directive_version: r.c_directive_version,
        last_step_count: r.c_last_step_count,
        rebind_seq: r.c_rebind_seq,
        rebound_at: r.c_rebound_at,
        bound_at: r.c_bound_at,
        created_at: r.c_created_at,
        updated_at: r.c_updated_at,
        extra_json: r.c_extra_json,
      },
      retiredRows,
    );
    results.push({
      scopeKey: r.scope_key,
      retiredConvId: r.retired_conv_id,
      targetCoordinatorId: r.target_coordinator_id || coordinator?.conversationId || '',
      rebindSeq: Number(r.rebind_seq) || 0,
      notifiedAt: r.notified_at || '',
      lastStepCount: Number(r.last_step_count) || 0,
      retiredAt: r.retired_at || '',
      coordinator,
    });
  }
  return results;
}

export function updateCoordinatorStepCount(db, scopeKey, stepCount, nowIso = new Date().toISOString()) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return false;
  const nextCount = Math.max(0, Math.floor(Number(stepCount) || 0));
  return runInWriteTransaction(db, (txDb) => {
    const info = runStmt(
      txDb,
      'UPDATE coordinators SET last_step_count = ?, updated_at = ? WHERE scope_key = ?',
      nextCount,
      String(nowIso || ''),
      cleanScope,
    );
    return Number(info?.changes || 0) > 0;
  });
}

export function updateCoordinatorHookState(
  db,
  scopeKey,
  {
    stepCount,
    hasStepCount = false,
    lastCheckpointStep,
    lastContextSummaryStep,
    transcriptProbeState,
    promptMountState,
  } = {},
  nowIso = new Date().toISOString(),
) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return false;
  return runInWriteTransaction(db, (txDb) => {
    const row = queryOne(
      txDb,
      'SELECT last_step_count, extra_json FROM coordinators WHERE scope_key = ?',
      cleanScope,
    );
    if (!row) return false;
    const nextStepCount = hasStepCount
      ? Math.max(0, Math.floor(Number(stepCount) || 0))
      : Number(row.last_step_count) || 0;
    const extra = safeJsonParse(row.extra_json, null);
    const nextExtra =
      extra && typeof extra === 'object' && !Array.isArray(extra) ? { ...extra } : {};
    if (Number.isInteger(lastCheckpointStep) && lastCheckpointStep >= 0) {
      nextExtra.lastCheckpointStep = lastCheckpointStep;
    }
    if (Number.isInteger(lastContextSummaryStep) && lastContextSummaryStep >= 0) {
      nextExtra.lastContextSummaryStep = lastContextSummaryStep;
    }
    if (transcriptProbeState && typeof transcriptProbeState === 'object') {
      nextExtra.transcriptProbeState = transcriptProbeState;
    }
    if (promptMountState !== undefined) {
      if (promptMountState && typeof promptMountState === 'object' && !Array.isArray(promptMountState)) {
        nextExtra.promptMountState = promptMountState;
      } else {
        delete nextExtra.promptMountState;
      }
    }
    const extraJson = Object.keys(nextExtra).length > 0 ? JSON.stringify(nextExtra) : '{}';
    const info = runStmt(
      txDb,
      'UPDATE coordinators SET last_step_count = ?, updated_at = ?, extra_json = ? WHERE scope_key = ?',
      nextStepCount,
      String(nowIso || ''),
      extraJson,
      cleanScope,
    );
    return Number(info?.changes || 0) > 0;
  });
}

export function upsertCoordinator(db, scopeKey, coordinator) {
  const cleanScope = String(scopeKey || coordinator?.key || '').trim();
  if (!cleanScope || !coordinator || typeof coordinator !== 'object') return null;
  return runInWriteTransaction(db, (txDb) => {
    const { params, retiredRows } = buildCoordinatorWriteTuple(cleanScope, coordinator);
    runStmt(txDb, COORDINATOR_UPSERT_SQL, ...params);

    const existingRet = queryAll(
      txDb,
      'SELECT retired_conv_id FROM retired_coordinators WHERE scope_key = ?',
      cleanScope,
    );
    const desiredRetIds = new Set(retiredRows.map((rr) => rr.retiredConvId));
    for (const r of existingRet) {
      if (!desiredRetIds.has(r.retired_conv_id)) {
        runStmt(
          txDb,
          'DELETE FROM retired_coordinators WHERE scope_key = ? AND retired_conv_id = ?',
          cleanScope,
          r.retired_conv_id,
        );
      }
    }
    for (const rr of retiredRows) {
      runStmt(
        txDb,
        RETIRED_COORD_UPSERT_SQL,
        rr.scopeKey,
        rr.retiredConvId,
        rr.targetCoordinatorId,
        rr.rebindSeq,
        rr.notifiedAt,
        rr.lastStepCount,
        rr.retiredAt,
      );
    }
    return queryCoordinatorByScope(txDb, cleanScope);
  });
}

export function upsertRetiredCoordinatorNotice(db, scopeKey, retiredConvId, notice = {}) {
  const cleanScope = String(scopeKey || '').trim();
  const cleanRetired = String(retiredConvId || '').trim();
  if (!cleanScope || !cleanRetired) return false;
  return runInWriteTransaction(db, (txDb) => {
    const coord = queryCoordinatorByScope(txDb, cleanScope);
    if (!coord) return false;
    const curIds = Array.isArray(coord.retiredCoordinatorIds) ? [...coord.retiredCoordinatorIds] : [];
    if (!curIds.includes(cleanRetired)) curIds.push(cleanRetired);
    const curNotified =
      coord.retiredNotified && typeof coord.retiredNotified === 'object'
        ? { ...coord.retiredNotified }
        : {};
    const prevEntry = curNotified[cleanRetired] || {};
    const nextLastCheckpointStep = Number.isInteger(notice.lastCheckpointStep)
      ? notice.lastCheckpointStep
      : Number.isInteger(prevEntry.lastCheckpointStep)
        ? prevEntry.lastCheckpointStep
        : -1;
    const nextLastContextSummaryStep = Number.isInteger(notice.lastContextSummaryStep)
      ? notice.lastContextSummaryStep
      : Number.isInteger(prevEntry.lastContextSummaryStep)
        ? prevEntry.lastContextSummaryStep
        : -1;
    const nextProbeState =
      notice.transcriptProbeState && typeof notice.transcriptProbeState === 'object'
        ? notice.transcriptProbeState
        : prevEntry.transcriptProbeState;
    curNotified[cleanRetired] = {
      ...prevEntry,
      notifiedAt: String(notice.notifiedAt || prevEntry.notifiedAt || new Date().toISOString()),
      targetCoordinatorId: String(
        notice.targetCoordinatorId || coord.conversationId || prevEntry.targetCoordinatorId || '',
      ),
      rebindSeq: Number(notice.rebindSeq ?? coord.rebindSeq ?? 0) || 0,
      lastStepCount: Number(notice.lastStepCount ?? coord.lastStepCount ?? 0) || 0,
      ...(nextLastCheckpointStep >= 0 ? { lastCheckpointStep: nextLastCheckpointStep } : {}),
      ...(nextLastContextSummaryStep >= 0
        ? { lastContextSummaryStep: nextLastContextSummaryStep }
        : {}),
      ...(nextProbeState && typeof nextProbeState === 'object'
        ? { transcriptProbeState: nextProbeState }
        : {}),
    };
    const nextCoord = {
      ...coord,
      retiredCoordinatorIds: curIds,
      retiredNotified: curNotified,
    };
    const { params, retiredRows } = buildCoordinatorWriteTuple(cleanScope, nextCoord);
    runStmt(txDb, COORDINATOR_UPSERT_SQL, ...params);
    for (const rr of retiredRows) {
      if (rr.retiredConvId === cleanRetired) {
        runStmt(
          txDb,
          RETIRED_COORD_UPSERT_SQL,
          rr.scopeKey,
          rr.retiredConvId,
          rr.targetCoordinatorId,
          rr.rebindSeq,
          rr.notifiedAt,
          rr.lastStepCount,
          rr.retiredAt,
        );
      }
    }
    return true;
  });
}

export function queryActiveThreadsByScope(
  db,
  scopeKey = '',
  { includeTaskPrompt = false } = {},
) {
  const selectCols = includeTaskPrompt ? 't.*' : THREAD_COMPACT_COLUMNS_LIST;
  const cleanScope = String(scopeKey || '').trim();
  let rows;
  if (cleanScope) {
    const variants = resolveScopeKeyVariants(db, cleanScope);
    const { clause, params } = buildScopeWhereIn('t.workspace_key', variants);
    rows = queryAll(
      db,
      `SELECT ${selectCols}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
       FROM threads t
       LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
       WHERE ${clause} AND t.archived = 0
       ORDER BY t.created_at DESC`,
      ...params,
    );
  } else {
    rows = queryAll(
      db,
      `SELECT ${selectCols}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
       FROM threads t
       LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
       WHERE t.archived = 0
       ORDER BY t.updated_at DESC`,
    );
  }
  return rows.map((r) => hydrateThreadRow(r, null, { omitTaskPrompt: !includeTaskPrompt }));
}

export function queryActiveThreadsByCoordinator(
  db,
  coordinatorId,
  { includeTaskPrompt = false } = {},
) {
  const cid = String(coordinatorId || '').trim();
  if (!cid) return [];
  const selectCols = includeTaskPrompt ? 't.*' : THREAD_COMPACT_COLUMNS_LIST;
  const rows = queryAll(
    db,
    `SELECT ${selectCols}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
     FROM threads t
     LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
     WHERE t.coordinator_id = ? AND t.archived = 0
     ORDER BY t.created_at DESC`,
    cid,
  );
  return rows.map((r) => hydrateThreadRow(r, null, { omitTaskPrompt: !includeTaskPrompt }));
}

export function queryAllRunningThreads(db) {
  if (!db) return [];
  const rows = queryAll(
    db,
    `SELECT *
     FROM threads
     WHERE archived = 0
       AND (bucket = 'working' OR run_state = 'RUN_STATE_RUNNING' OR has_pending_bg_task = 1)
     ORDER BY updated_at DESC`,
  );
  return rows.map((r) => hydrateThreadRow(r, null, { omitTaskPrompt: true }));
}

const EXCLUDE_INTERNAL_THREADS_SQL =
  "(extra_json IS NULL OR extra_json = '{}' OR COALESCE(CASE WHEN json_valid(extra_json) THEN json_extract(extra_json, '$.purpose') ELSE '' END, '') != 'task_dossier_refresh')";
const EXCLUDE_INTERNAL_THREADS_T_SQL =
  "(t.extra_json IS NULL OR t.extra_json = '{}' OR COALESCE(CASE WHEN json_valid(t.extra_json) THEN json_extract(t.extra_json, '$.purpose') ELSE '' END, '') != 'task_dossier_refresh')";

export function countArchivedThreadsByScope(
  db,
  scopeKey = '',
  { includeInternal = false } = {},
) {
  const cleanScope = String(scopeKey || '').trim();
  const internalFilter = includeInternal ? '' : ` AND ${EXCLUDE_INTERNAL_THREADS_SQL}`;
  if (!cleanScope) {
    const row = queryOne(
      db,
      `SELECT COUNT(*) AS cnt FROM threads WHERE archived = 1${internalFilter}`,
    );
    return Number(row?.cnt || 0);
  }
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const { clause, params } = buildScopeWhereIn('workspace_key', variants);
  const row = queryOne(
    db,
    `SELECT COUNT(*) AS cnt FROM threads WHERE ${clause} AND archived = 1${internalFilter}`,
    ...params,
  );
  return Number(row?.cnt || 0);
}

export function queryArchivedThreadsPage(
  db,
  scopeKey = '',
  { limit = 50, offset = 0, includeTaskPrompt = false, includeInternal = false } = {},
) {
  const selectCols = includeTaskPrompt ? 't.*' : THREAD_COMPACT_COLUMNS_LIST;
  const cleanScope = String(scopeKey || '').trim();
  const numericLimit = Number(limit);
  const hasLimit = Number.isFinite(numericLimit) && numericLimit > 0;
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const limitSql = hasLimit ? ' LIMIT ? OFFSET ?' : '';
  const limitParams = hasLimit ? [Math.floor(numericLimit), safeOffset] : [];
  const internalFilter = includeInternal ? '' : ` AND ${EXCLUDE_INTERNAL_THREADS_T_SQL}`;

  let rows;
  if (cleanScope) {
    const variants = resolveScopeKeyVariants(db, cleanScope);
    const firstWhere = buildScopeWhereIn('t.workspace_key', variants);
    rows = queryAll(
      db,
      `SELECT ${selectCols}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
       FROM threads t
       LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
       WHERE ${firstWhere.clause} AND t.archived = 1${internalFilter}
       ORDER BY t.archived_at DESC, t.updated_at DESC, t.created_at DESC${limitSql}`,
      ...firstWhere.params,
      ...limitParams,
    );
  } else {
    rows = queryAll(
      db,
      `SELECT ${selectCols}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
       FROM threads t
       LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
       WHERE t.archived = 1${internalFilter}
       ORDER BY t.archived_at DESC, t.updated_at DESC, t.created_at DESC${limitSql}`,
      ...limitParams,
    );
  }
  return rows.map((r) => hydrateThreadRow(r, null, { omitTaskPrompt: !includeTaskPrompt }));
}

export function queryScopeArchivedFingerprintInDb(
  db,
  scopeKey = '',
  { includeInternal = false } = {},
) {
  const cleanScope = String(scopeKey || '').trim();
  const internalFilter = includeInternal ? '' : ` AND ${EXCLUDE_INTERNAL_THREADS_T_SQL}`;
  const baseSql = `SELECT COUNT(*) AS cnt,
            COALESCE(SUM(t.row_version), 0) AS sum_rv,
            COALESCE(MAX(t.row_version), 0) AS max_rv,
            COALESCE(MIN(t.thread_id), '') AS min_tid,
            COALESCE(MAX(t.thread_id), '') AS max_tid,
            COALESCE(MAX(t.updated_at), '') AS max_upd,
            COALESCE(MAX(t.archived_at), '') AS max_arch,
            COALESCE(COUNT(l.task_key), 0) AS lnk_cnt,
            COALESCE(MAX(l.linked_at), '') AS max_lnk,
            COALESCE(MIN(l.task_key), '') AS min_tk,
            COALESCE(MAX(l.task_key), '') AS max_tk,
            COALESCE(MAX(tk.updated_at), '') AS max_tk_upd
     FROM threads t
     LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
     LEFT JOIN tasks tk ON tk.task_key = l.task_key`;
  let row;
  if (!cleanScope) {
    row = queryOne(db, `${baseSql} WHERE t.archived = 1${internalFilter}`);
  } else {
    const variants = resolveScopeKeyVariants(db, cleanScope);
    const where = buildScopeWhereIn('t.workspace_key', variants);
    row = queryOne(
      db,
      `${baseSql} WHERE ${where.clause} AND t.archived = 1${internalFilter}`,
      ...where.params,
    );
  }
  const count = Number(row?.cnt || 0);
  if (count === 0) {
    return { count: 0, fingerprint: '0:empty' };
  }
  const fingerprint = [
    count,
    Number(row?.sum_rv || 0),
    Number(row?.max_rv || 0),
    String(row?.min_tid || ''),
    String(row?.max_tid || ''),
    String(row?.max_upd || ''),
    String(row?.max_arch || ''),
    Number(row?.lnk_cnt || 0),
    String(row?.max_lnk || ''),
    String(row?.min_tk || ''),
    String(row?.max_tk || ''),
    String(row?.max_tk_upd || ''),
  ].join('\x00');
  return { count, fingerprint };
}

export function queryArchivedDigestRowsByScope(
  db,
  scopeKey = '',
  { includeInternal = false } = {},
) {
  const cleanScope = String(scopeKey || '').trim();
  const internalFilter = includeInternal ? '' : ` AND ${EXCLUDE_INTERNAL_THREADS_T_SQL}`;
  const baseSql = `SELECT t.thread_id, t.local_id, t.project_seq, t.workspace_key, t.conversation_id, t.updated_at,
            t.title, t.last_summary, t.completion_summary, t.task_snippet, t.branch, t.worktree_path,
            t.pushed_to_coordinator_at, t.notified_coordinator_at, t.engine, t.model_display_name, t.bucket,
            t.git_json, t.usage_json, t.duration_json, t.extra_json,
            l.task_key AS _linked_task_key, l.linked_at AS _linked_at,
            tk.local_id AS _linked_task_local_id, tk.project_seq AS _linked_task_project_seq,
            tk.workspace_key AS _linked_task_workspace_key
     FROM threads t
     LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
     LEFT JOIN tasks tk ON tk.task_key = l.task_key`;
  if (!cleanScope) {
    return queryAll(
      db,
      `${baseSql} WHERE t.archived = 1${internalFilter} ORDER BY t.thread_id ASC`,
    );
  }
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const where = buildScopeWhereIn('t.workspace_key', variants);
  return queryAll(
    db,
    `${baseSql} WHERE ${where.clause} AND t.archived = 1${internalFilter} ORDER BY t.thread_id ASC`,
    ...where.params,
  );
}

export function queryThreadProjectSeqSlotsInScope(db, scopeKey) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return [];
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const where = buildScopeWhereIn('workspace_key', variants);
  return queryAll(
    db,
    `SELECT thread_id, project_seq, local_id, created_at FROM threads WHERE ${where.clause}`,
    ...where.params,
  );
}

export function hasScopeThreadMatchingCallerInDb(db, scopeKey, callerId) {
  const cleanScope = String(scopeKey || '').trim();
  const cleanCaller = String(callerId || '').trim();
  if (!cleanScope || !cleanCaller) return false;
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const { clause, params } = buildScopeWhereIn('workspace_key', variants);
  const row = queryOne(
    db,
    `SELECT 1 AS hit FROM threads WHERE ${clause} AND (coordinator_id = ? OR conversation_id = ?) LIMIT 1`,
    ...params,
    cleanCaller,
    cleanCaller,
  );
  return Boolean(row);
}

export function healRegistryPathsInDb(
  db,
  {
    pollutedCoordinatorKeys = [],
    coordinatorMemoryPatches = [],
    codexThreadPatches = [],
    claudeThreadPatches = [],
  } = {},
) {
  const hasPolluted = Array.isArray(pollutedCoordinatorKeys) && pollutedCoordinatorKeys.length > 0;
  const hasMemPatches = Array.isArray(coordinatorMemoryPatches) && coordinatorMemoryPatches.length > 0;
  const hasCodexPatches = Array.isArray(codexThreadPatches) && codexThreadPatches.length > 0;
  const hasClaudePatches = Array.isArray(claudeThreadPatches) && claudeThreadPatches.length > 0;
  if (!hasPolluted && !hasMemPatches && !hasCodexPatches && !hasClaudePatches) return false;

  return runInWriteTransaction(db, (txDb) => {
    let changed = false;
    if (hasPolluted) {
      for (const rawKey of pollutedCoordinatorKeys) {
        const ck = String(rawKey || '').trim();
        if (!ck) continue;
        runStmt(txDb, 'DELETE FROM retired_coordinators WHERE scope_key = ?', ck);
        const delCoord = runStmt(txDb, 'DELETE FROM coordinators WHERE scope_key = ?', ck);
        if ((delCoord?.changes || 0) > 0) changed = true;
      }
    }
    if (hasMemPatches) {
      for (const patch of coordinatorMemoryPatches) {
        if (!patch || !patch.scopeKey || !patch.oldPath || !patch.newPath) continue;
        const upd = runStmt(
          txDb,
          'UPDATE coordinators SET memory_path = ? WHERE scope_key = ? AND memory_path = ?',
          String(patch.newPath),
          String(patch.scopeKey),
          String(patch.oldPath),
        );
        if ((upd?.changes || 0) > 0) changed = true;
      }
    }
    if (hasCodexPatches) {
      for (const patch of codexThreadPatches) {
        const tid = String(patch?.threadId || '').trim();
        const fields = Array.isArray(patch?.fields) ? patch.fields : [];
        if (!tid || fields.length === 0) continue;
        const row = queryOne(txDb, 'SELECT codex_json, archived FROM threads WHERE thread_id = ?', tid);
        if (!row?.codex_json) continue;
        let codexObj;
        try {
          codexObj = JSON.parse(row.codex_json);
        } catch {
          codexObj = null;
        }
        if (!codexObj || typeof codexObj !== 'object' || Array.isArray(codexObj)) continue;
        let dirty = false;
        for (const f of fields) {
          if (f?.field && f.oldPath && f.newPath && codexObj[f.field] === f.oldPath) {
            codexObj[f.field] = f.newPath;
            dirty = true;
          }
        }
        if (dirty) {
          const upd = runStmt(
            txDb,
            'UPDATE threads SET codex_json = ?, row_version = row_version + 1 WHERE thread_id = ?',
            JSON.stringify(codexObj),
            tid,
          );
          if ((upd?.changes || 0) > 0) {
            changed = true;
            if (row.archived) markTxTouchedArchived(txDb);
          }
        }
      }
    }
    if (hasClaudePatches) {
      for (const patch of claudeThreadPatches) {
        const tid = String(patch?.threadId || '').trim();
        const fields = Array.isArray(patch?.fields) ? patch.fields : [];
        if (!tid || fields.length === 0) continue;
        const row = queryOne(txDb, 'SELECT extra_json, archived FROM threads WHERE thread_id = ?', tid);
        if (!row?.extra_json) continue;
        let extraObj;
        try {
          extraObj = JSON.parse(row.extra_json);
        } catch {
          extraObj = null;
        }
        if (!extraObj || typeof extraObj !== 'object' || Array.isArray(extraObj)) continue;
        const claudeObj = extraObj.claude;
        if (!claudeObj || typeof claudeObj !== 'object' || Array.isArray(claudeObj)) continue;
        let dirty = false;
        for (const f of fields) {
          if (f?.field && f.oldPath && f.newPath && claudeObj[f.field] === f.oldPath) {
            claudeObj[f.field] = f.newPath;
            dirty = true;
          }
        }
        if (dirty) {
          const upd = runStmt(
            txDb,
            'UPDATE threads SET extra_json = ?, row_version = row_version + 1 WHERE thread_id = ?',
            JSON.stringify(extraObj),
            tid,
          );
          if ((upd?.changes || 0) > 0) {
            changed = true;
            if (row.archived) markTxTouchedArchived(txDb);
          }
        }
      }
    }
    return changed;
  });
}

export function queryThreadById(db, threadId, { includeTaskPrompt = true } = {}) {
  const tid = String(threadId || '').trim();
  if (!tid) return null;
  const selectCols = includeTaskPrompt ? 't.*' : THREAD_COMPACT_COLUMNS_LIST;
  const row = queryOne(
    db,
    `SELECT ${selectCols}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
     FROM threads t
     LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
     WHERE t.thread_id = ? LIMIT 1`,
    tid,
  );
  return row ? hydrateThreadRow(row, null, { omitTaskPrompt: !includeTaskPrompt }) : null;
}

export function queryThreadsByIds(db, threadIds = [], { includeTaskPrompt = false } = {}) {
  const ids = [
    ...new Set(
      (Array.isArray(threadIds) ? threadIds : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean),
    ),
  ];
  if (ids.length === 0) return [];
  const selectCols = includeTaskPrompt ? 't.*' : THREAD_COMPACT_COLUMNS_LIST;
  const CHUNK_SIZE = 500;
  const out = [];
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = queryAll(
      db,
      `SELECT ${selectCols}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
       FROM threads t
       LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
       WHERE t.thread_id IN (${placeholders})`,
      ...chunk,
    );
    for (const r of rows) {
      out.push(hydrateThreadRow(r, null, { omitTaskPrompt: !includeTaskPrompt }));
    }
  }
  return out;
}

export function queryThreadByConversationId(db, conversationId, { includeTaskPrompt = true } = {}) {
  const cid = String(conversationId || '').trim();
  if (!cid) return null;
  const selectCols = includeTaskPrompt ? 't.*' : THREAD_COMPACT_COLUMNS_LIST;
  const row = queryOne(
    db,
    `SELECT ${selectCols}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
     FROM threads t
     LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
     WHERE t.conversation_id = ?
     ORDER BY t.archived ASC, t.updated_at DESC
     LIMIT 1`,
    cid,
  );
  return row ? hydrateThreadRow(row, null, { omitTaskPrompt: !includeTaskPrompt }) : null;
}

export function hasArchivedAgyThreadsEligibleForReconcile(
  db,
  { scopeKey = '', minArchivedBeforeIso = '', minArchivedAgeMs = 0, nowMs = Date.now(), includeInternal = false } = {},
) {
  const cleanScope = String(scopeKey || '').trim();
  const scopeWhere = cleanScope
    ? buildScopeWhereIn('t.workspace_key', resolveScopeKeyVariants(db, cleanScope))
    : null;
  const internalFilter = includeInternal ? '' : ` AND ${EXCLUDE_INTERNAL_THREADS_T_SQL}`;
  const cutoffIso =
    String(minArchivedBeforeIso || '').trim() ||
    (Number.isFinite(Number(minArchivedAgeMs)) && Number(minArchivedAgeMs) > 0
      ? new Date(nowMs - Number(minArchivedAgeMs)).toISOString()
      : '');
  const row = queryOne(
    db,
    `SELECT 1 AS hit
     FROM threads t
     WHERE t.archived = 1
       AND t.conversation_id != ''
       AND (t.engine = 'antigravity' OR t.engine = '' OR t.engine IS NULL)${
         cutoffIso ? " AND (t.archived_at = '' OR t.archived_at <= ?)" : ''
       }${scopeWhere ? ` AND ${scopeWhere.clause}` : ''}${internalFilter}
     LIMIT 1`,
    ...(cutoffIso ? [cutoffIso] : []),
    ...(scopeWhere ? scopeWhere.params : []),
  );
  return Boolean(row?.hit);
}

export function queryArchivedAgyThreadsByConversationIds(
  db,
  conversationIds = [],
  { scopeKey = '', includeTaskPrompt = false, includeInternal = false } = {},
) {
  const cids = [
    ...new Set(
      (Array.isArray(conversationIds) ? conversationIds : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean),
    ),
  ];
  if (cids.length === 0) return [];
  const selectCols = includeTaskPrompt ? 't.*' : THREAD_COMPACT_COLUMNS_LIST;
  const cleanScope = String(scopeKey || '').trim();
  const scopeWhere = cleanScope
    ? buildScopeWhereIn('t.workspace_key', resolveScopeKeyVariants(db, cleanScope))
    : null;
  const internalFilter = includeInternal ? '' : ` AND ${EXCLUDE_INTERNAL_THREADS_T_SQL}`;
  const CHUNK_SIZE = 500;
  const out = [];
  for (let i = 0; i < cids.length; i += CHUNK_SIZE) {
    const chunk = cids.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = queryAll(
      db,
      `SELECT ${selectCols}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
       FROM threads t
       LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
       WHERE t.conversation_id != ''
         AND t.conversation_id IN (${placeholders})
         AND t.archived = 1
         AND (t.engine = 'antigravity' OR t.engine = '' OR t.engine IS NULL)${
           scopeWhere ? ` AND ${scopeWhere.clause}` : ''
         }${internalFilter}`,
      ...chunk,
      ...(scopeWhere ? scopeWhere.params : []),
    );
    for (const r of rows) {
      out.push(hydrateThreadRow(r, null, { omitTaskPrompt: !includeTaskPrompt }));
    }
  }
  return out;
}

export function queryThreadByLocalIdInScope(
  db,
  scopeKey,
  localId,
  { includeTaskPrompt = true } = {},
) {
  const cleanScope = String(scopeKey || '').trim();
  const cleanLocal = String(localId || '').trim();
  if (!cleanScope || !cleanLocal) return null;
  const selectCols = includeTaskPrompt ? 't.*' : THREAD_COMPACT_COLUMNS_LIST;
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const { clause, params } = buildScopeWhereIn('t.workspace_key', variants);
  const row = queryOne(
    db,
    `SELECT ${selectCols}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
     FROM threads t
     LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
     WHERE ${clause} AND lower(t.local_id) = ?
     ORDER BY t.archived ASC, t.updated_at DESC
     LIMIT 1`,
    ...params,
    cleanLocal.toLowerCase(),
  );
  return row ? hydrateThreadRow(row, null, { omitTaskPrompt: !includeTaskPrompt }) : null;
}

export function queryThreadByProjectSeqInScope(
  db,
  scopeKey,
  projectSeq,
  { includeTaskPrompt = true } = {},
) {
  const cleanScope = String(scopeKey || '').trim();
  const seqNum = Math.floor(Number(projectSeq) || 0);
  if (!cleanScope || seqNum <= 0) return null;
  const selectCols = includeTaskPrompt ? 't.*' : THREAD_COMPACT_COLUMNS_LIST;
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const { clause, params } = buildScopeWhereIn('t.workspace_key', variants);
  const row = queryOne(
    db,
    `SELECT ${selectCols}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
     FROM threads t
     LEFT JOIN task_thread_links l ON l.thread_id = t.thread_id
     WHERE ${clause} AND t.project_seq = ?
     ORDER BY t.archived ASC, t.updated_at DESC
     LIMIT 1`,
    ...params,
    seqNum,
  );
  return row ? hydrateThreadRow(row, null, { omitTaskPrompt: !includeTaskPrompt }) : null;
}

export function queryThreadWorktreePathsByScope(db, scopeKey) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return [];
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const { clause, params } = buildScopeWhereIn('workspace_key', variants);
  const rows = queryAll(
    db,
    `SELECT DISTINCT worktree_path FROM threads WHERE ${clause} AND worktree_path != ''`,
    ...params,
  );
  return rows.map((r) => String(r.worktree_path || '')).filter(Boolean);
}

export function queryThreadConversationIdsByScope(db, scopeKey) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return [];
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const { clause, params } = buildScopeWhereIn('workspace_key', variants);
  const rows = queryAll(
    db,
    `SELECT DISTINCT thread_id, local_id, title, conversation_id, engine, codex_json, extra_json
     FROM threads
     WHERE ${clause}`,
    ...params,
  );
  return rows.map((r) => {
    const codexObj = safeJsonParse(r.codex_json, null);
    const extraObj = safeJsonParse(r.extra_json, null);
    const claudeObj = extraObj && typeof extraObj.claude === 'object' ? extraObj.claude : null;
    return {
      threadId: String(r.thread_id || ''),
      localId: String(r.local_id || ''),
      title: String(r.title || ''),
      conversationId: String(r.conversation_id || ''),
      engine: String(r.engine || 'antigravity'),
      codexRunDir: String(codexObj?.runDir || ''),
      claudeRunDir: String(claudeObj?.runDir || ''),
    };
  });
}

export function queryCodexManagedSessionIds(db) {
  const rows = queryAll(
    db,
    "SELECT codex_json FROM threads WHERE engine = 'codex' AND codex_json IS NOT NULL",
  );
  const ids = new Set();
  for (const r of rows) {
    const parsed = safeJsonParse(r.codex_json, null);
    const sid = String(parsed?.sessionId || '').trim().toLowerCase();
    if (sid) ids.add(sid);
  }
  return ids;
}

function syncSingleThreadTaskLinkInTx(txDb, tid, thread, nowIso) {
  const existingLink = findMatchingThreadLinksForSingleThread(txDb, tid, thread);
  const nextTaskKey = String(thread.taskId || '').trim();
  const prevTaskKey = String(existingLink?.task_key || '').trim();
  if (prevTaskKey && prevTaskKey !== nextTaskKey) {
    markTxTouchedArchived(txDb);
    runStmt(txDb, 'DELETE FROM task_thread_links WHERE thread_id = ?', tid);
    const prevTaskRow = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', prevTaskKey);
    if (prevTaskRow) {
      const prevExtra = parseJsonObject(prevTaskRow.extra_json);
      const unlinked =
        prevExtra._aptUnlinkedLinks && typeof prevExtra._aptUnlinkedLinks === 'object'
          ? { ...prevExtra._aptUnlinkedLinks }
          : {};
      unlinked[tid] = { state: 'unlinked', updatedAt: nowIso };
      prevExtra._aptUnlinkedLinks = unlinked;
      runStmt(
        txDb,
        'UPDATE tasks SET updated_at = ?, extra_json = ? WHERE task_key = ?',
        nowIso,
        JSON.stringify(prevExtra),
        prevTaskKey,
      );
    }
  }
  if (nextTaskKey) {
    const taskRow = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', nextTaskKey);
    if (taskRow) {
      markTxTouchedArchived(txDb);
      const linkedAt = String(thread.taskLinkUpdatedAt || existingLink?.linked_at || nowIso);
      const maxOrderRow = queryOne(
        txDb,
        'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM task_thread_links WHERE task_key = ?',
        nextTaskKey,
      );
      const nextSort =
        prevTaskKey === nextTaskKey
          ? Number(existingLink?.sort_order || 0)
          : (Number(maxOrderRow?.max_order ?? -1) || 0) + 1;
      runStmt(
        txDb,
        `INSERT INTO task_thread_links (thread_id, task_key, scope_key, sort_order, linked_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           task_key = excluded.task_key,
           scope_key = excluded.scope_key,
           sort_order = excluded.sort_order,
           linked_at = excluded.linked_at`,
        tid,
        nextTaskKey,
        String(taskRow.workspace_key || thread.workspaceKey || ''),
        nextSort,
        linkedAt,
      );
      const targetExtra = parseJsonObject(taskRow.extra_json);
      let extraDirty = false;
      if (targetExtra._aptUnlinkedLinks && targetExtra._aptUnlinkedLinks[tid]) {
        delete targetExtra._aptUnlinkedLinks[tid];
        if (Object.keys(targetExtra._aptUnlinkedLinks).length === 0) {
          delete targetExtra._aptUnlinkedLinks;
        }
        extraDirty = true;
      }
      if (Array.isArray(targetExtra._aptOrphanThreadIds)) {
        const filtered = targetExtra._aptOrphanThreadIds.filter((id) => id !== tid);
        if (filtered.length !== targetExtra._aptOrphanThreadIds.length) {
          if (filtered.length > 0) targetExtra._aptOrphanThreadIds = filtered;
          else delete targetExtra._aptOrphanThreadIds;
          extraDirty = true;
        }
      }
      if (extraDirty) {
        runStmt(
          txDb,
          'UPDATE tasks SET extra_json = ? WHERE task_key = ?',
          JSON.stringify(targetExtra),
          nextTaskKey,
        );
      }
    }
  } else if (existingLink) {
    markTxTouchedArchived(txDb);
    runStmt(txDb, 'DELETE FROM task_thread_links WHERE thread_id = ?', tid);
  }
}

export function upsertThreadInDb(
  db,
  thread,
  { expectedRowVersion = null, syncTaskLink = false, nowIso = new Date().toISOString() } = {},
) {
  const tid = String(thread?.threadId || '').trim();
  if (!tid) return { ok: false, error: 'missing_thread_id' };
  return runInWriteTransaction(db, (txDb) => {
    const existing = queryOne(
      txDb,
      'SELECT row_version, task_prompt, archived FROM threads WHERE thread_id = ?',
      tid,
    );
    if (expectedRowVersion != null && existing && Number(existing.row_version || 1) !== expectedRowVersion) {
      return {
        ok: false,
        conflict: true,
        currentRowVersion: Number(existing.row_version || 1),
      };
    }
    const toWrite =
      !('taskPrompt' in thread) && existing
        ? { ...thread, taskPrompt: String(existing.task_prompt || '') }
        : thread;
    if (Boolean(existing?.archived) || Boolean(toWrite.archived)) {
      markTxTouchedArchived(txDb);
    }
    runThreadUpsertInTx(txDb, tid, toWrite);
    if (syncTaskLink) {
      syncSingleThreadTaskLinkInTx(txDb, tid, toWrite, nowIso);
    }
    return {
      ok: true,
      thread: queryThreadById(txDb, tid, { includeTaskPrompt: true }),
    };
  });
}

export function updateThreadFieldsOptimistic(
  db,
  threadId,
  updaterOrPatch,
  {
    expectedRowVersion = null,
    requireUnarchived = false,
    syncTaskLink = false,
    nowIso = new Date().toISOString(),
  } = {},
) {
  const tid = String(threadId || '').trim();
  if (!tid) return { ok: false, notFound: true };
  return runInWriteTransaction(db, (txDb) => {
    const current = queryThreadById(txDb, tid, { includeTaskPrompt: true });
    if (!current) return { ok: false, notFound: true };
    if (requireUnarchived && current.archived) {
      return { ok: false, archived: true, thread: current };
    }
    if (expectedRowVersion != null && Number(current.rowVersion || 1) !== expectedRowVersion) {
      return { ok: false, conflict: true, thread: current };
    }
    const next =
      typeof updaterOrPatch === 'function'
        ? updaterOrPatch(structuredClone(current))
        : { ...current, ...(updaterOrPatch || {}) };
    if (!next || typeof next !== 'object') {
      return { ok: true, skipped: true, thread: current };
    }
    if (Boolean(current.archived) || Boolean(next.archived)) {
      markTxTouchedArchived(txDb);
    }
    runThreadUpsertInTx(txDb, tid, next);
    if (syncTaskLink) {
      syncSingleThreadTaskLinkInTx(txDb, tid, next, nowIso);
    }
    return {
      ok: true,
      thread: queryThreadById(txDb, tid, { includeTaskPrompt: true }),
    };
  });
}

export function markThreadReadInDb(
  db,
  threadId,
  { viewedAt = '', acknowledgedStepIndex = null, ackMode = 'monotonic' } = {},
) {
  const tid = String(threadId || '').trim();
  if (!tid) return { ok: false, notFound: true };
  return runInWriteTransaction(db, (txDb) => {
    const row = queryOne(
      txDb,
      'SELECT viewed_at, acknowledged_step_index, archived FROM threads WHERE thread_id = ?',
      tid,
    );
    if (!row) return { ok: false, notFound: true };
    const curViewed = String(row.viewed_at || '');
    const curAck = Number.isInteger(row.acknowledged_step_index)
      ? row.acknowledged_step_index
      : -2;
    const nextViewed =
      viewedAt && (!curViewed || viewedAt > curViewed) ? viewedAt : curViewed;
    let nextAck = curAck;
    if (Number.isInteger(acknowledgedStepIndex) && acknowledgedStepIndex >= -1) {
      nextAck =
        ackMode === 'exact'
          ? acknowledgedStepIndex
          : Math.max(curAck, acknowledgedStepIndex);
    }
    if (nextViewed !== curViewed || nextAck !== curAck) {
      if (row.archived) markTxTouchedArchived(txDb);
      runStmt(
        txDb,
        'UPDATE threads SET viewed_at = ?, acknowledged_step_index = ?, row_version = row_version + 1 WHERE thread_id = ?',
        nextViewed,
        nextAck,
        tid,
      );
    }
    return {
      ok: true,
      changed: nextViewed !== curViewed || nextAck !== curAck,
      viewedAt: nextViewed,
      acknowledgedStepIndex: nextAck,
      thread: queryThreadById(txDb, tid, { includeTaskPrompt: true }),
    };
  });
}

export function allocateAndInsertThreadInDb(
  db,
  threadBuilderFn,
  { scopeKey = '', nowIso = new Date().toISOString() } = {},
) {
  return runInWriteTransaction(db, (txDb) => {
    const seqRow = queryOne(
      txDb,
      "SELECT next_val FROM sequences WHERE kind = 'global_thread' AND scope_key = '__global__'",
    );
    const maxGlobalRow = queryAll(txDb, 'SELECT thread_id FROM threads');
    let maxGlobal = Math.max(0, Number(seqRow?.next_val || 0));
    for (const r of maxGlobalRow) {
      const m = /^thr-(\d+)$/i.exec(String(r.thread_id || '').trim());
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > maxGlobal) maxGlobal = n;
      }
    }
    const nextSeq = maxGlobal + 1;
    const cleanScope = String(scopeKey || '').trim();
    let nextProjectSeq = 1;
    if (cleanScope) {
      const seqVariants = resolveScopeKeyVariants(txDb, cleanScope);
      const { clause, params } = buildScopeWhereIn('workspace_key', seqVariants);
      const scopeRows = queryAll(
        txDb,
        `SELECT thread_id, project_seq, local_id FROM threads WHERE ${clause}`,
        ...params,
      );
      const projSeqRow =
        process.platform === 'win32'
          ? queryOne(
              txDb,
              "SELECT COALESCE(MAX(next_val), 0) AS next_val FROM sequences WHERE kind = 'project_thread' AND lower(scope_key) = ?",
              cleanScope.toLowerCase(),
            )
          : queryOne(
              txDb,
              "SELECT next_val FROM sequences WHERE kind = 'project_thread' AND scope_key = ?",
              cleanScope,
            );
      let maxProj = Math.max(0, Number(projSeqRow?.next_val || 0));
      for (const r of scopeRows) {
        const ps = Number(r.project_seq) || 0;
        if (ps > maxProj) maxProj = ps;
        const lm = /^#(\d+)$/.exec(String(r.local_id || '').trim());
        if (lm) {
          const ln = Number(lm[1]);
          if (Number.isFinite(ln) && ln > maxProj) maxProj = ln;
        }
      }
      nextProjectSeq = maxProj + 1;
    }

    const built = threadBuilderFn({
      seq: nextSeq,
      projectSeq: nextProjectSeq,
      threadId: `thr-${String(nextSeq).padStart(3, '0')}`,
      localId: `#${nextProjectSeq}`,
    });
    if (!built || typeof built !== 'object') {
      throw new Error('allocateAndInsertThreadInDb requires threadBuilderFn to return a thread object');
    }

    runStmt(
      txDb,
      `INSERT INTO sequences (kind, scope_key, next_val, updated_at)
       VALUES ('global_thread', '__global__', ?, ?)
       ON CONFLICT(kind, scope_key) DO UPDATE SET
         next_val = excluded.next_val,
         updated_at = excluded.updated_at`,
      nextSeq,
      nowIso,
    );
    if (cleanScope) {
      runStmt(
        txDb,
        `INSERT INTO sequences (kind, scope_key, next_val, updated_at)
         VALUES ('project_thread', ?, ?, ?)
         ON CONFLICT(kind, scope_key) DO UPDATE SET
           next_val = excluded.next_val,
           updated_at = excluded.updated_at`,
        cleanScope,
        nextProjectSeq,
        nowIso,
      );
    }

    if (built.archived) markTxTouchedArchived(txDb);
    runThreadUpsertInTx(txDb, built.threadId, built);
    if (built.taskId) {
      syncSingleThreadTaskLinkInTx(txDb, built.threadId, built, nowIso);
    }
    return queryThreadById(txDb, built.threadId, { includeTaskPrompt: true });
  });
}

// ---------- Fine-grained Tasks Queries & Atomic Mutations ----------

export function queryTasksByScope(db, scopeKey, { includeArchived = true } = {}) {
  const cleanScope = String(scopeKey || '').trim();
  let rows;
  if (cleanScope) {
    const variants = resolveScopeKeyVariants(db, cleanScope);
    const { clause, params } = buildScopeWhereIn('workspace_key', variants);
    const statusFilter = includeArchived ? '' : " AND status != 'archived'";
    rows = queryAll(
      db,
      `SELECT * FROM tasks WHERE ${clause}${statusFilter} ORDER BY updated_at DESC`,
      ...params,
    );
  } else {
    const statusFilter = includeArchived ? '' : " WHERE status != 'archived'";
    rows = queryAll(db, `SELECT * FROM tasks${statusFilter} ORDER BY updated_at DESC`);
  }
  const linksByTask = queryThreadLinksByTaskKeys(
    db,
    rows.map((r) => r.task_key),
  );
  return rows.map((r) => hydrateTaskRow(r, linksByTask.get(r.task_key) || []));
}

export function queryTasksByKeys(db, taskKeys = []) {
  const keys = [...new Set(taskKeys.map((k) => String(k || '').trim()).filter(Boolean))];
  if (keys.length === 0) return {};
  const placeholders = keys.map(() => '?').join(', ');
  const rows = queryAll(db, `SELECT * FROM tasks WHERE task_key IN (${placeholders})`, ...keys);
  const linksByTask = queryThreadLinksByTaskKeys(db, keys);
  const out = {};
  for (const r of rows) {
    out[r.task_key] = hydrateTaskRow(r, linksByTask.get(r.task_key) || []);
  }
  return out;
}

export function queryTaskByRefInScope(db, scopeKey, taskRef) {
  const ref = String(taskRef || '').trim();
  if (!ref) return null;
  let row = queryOne(db, 'SELECT * FROM tasks WHERE task_key = ? LIMIT 1', ref);
  if (row) {
    if (
      scopeKey &&
      row.workspace_key &&
      String(row.workspace_key).toLowerCase() !== String(scopeKey).toLowerCase()
    ) {
      return null;
    }
    const linksByTask = queryThreadLinksByTaskKeys(db, [row.task_key]);
    return hydrateTaskRow(row, linksByTask.get(row.task_key) || []);
  }
  if (!scopeKey) return null;
  const variants = resolveScopeKeyVariants(db, scopeKey);
  const { clause, params } = buildScopeWhereIn('workspace_key', variants);
  row = queryOne(
    db,
    `SELECT * FROM tasks WHERE ${clause} AND lower(local_id) = ? LIMIT 1`,
    ...params,
    ref.toLowerCase(),
  );
  if (!row) {
    const seqMatch = /^(?:tsk-0*)?(\d+)$/i.exec(ref);
    if (seqMatch) {
      row = queryOne(
        db,
        `SELECT * FROM tasks WHERE ${clause} AND project_seq = ? LIMIT 1`,
        ...params,
        Number(seqMatch[1]),
      );
    }
  }
  if (!row) return null;
  const linksByTask = queryThreadLinksByTaskKeys(db, [row.task_key]);
  return hydrateTaskRow(row, linksByTask.get(row.task_key) || []);
}

export function queryArchivedTasksCountByScope(db, scopeKey) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) {
    const row = queryOne(db, "SELECT COUNT(*) AS cnt FROM tasks WHERE status = 'archived'");
    return Number(row?.cnt || 0);
  }
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const { clause, params } = buildScopeWhereIn('workspace_key', variants);
  const row = queryOne(
    db,
    `SELECT COUNT(*) AS cnt FROM tasks WHERE ${clause} AND status = 'archived'`,
    ...params,
  );
  return Number(row?.cnt || 0);
}

/**
 * Query raw archived task SQL rows in `scopeKey` (returning `[]` when `scopeKey` is empty).
 * @param {any} db
 * @param {string} scopeKey
 * @returns {object[]}
 */
export function queryArchivedTasksRawRowsByScope(db, scopeKey) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return [];
  const cols = `task_key, local_id, project_seq, workspace_key, project_id, coordinator_id,
    title, status, issue_ref, summary, created_at, updated_at, status_updated_at,
    completed_at, archived_at, brief_path, docs_json, roadmap_summary_json, extra_json`;
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const { clause, params } = buildScopeWhereIn('workspace_key', variants);
  return queryAll(
    db,
    `SELECT ${cols} FROM tasks WHERE ${clause} AND status = 'archived' ORDER BY task_key ASC`,
    ...params,
  );
}

/**
 * Hydrate raw archived task SQL rows without thread links for `archivedTasksDigest` calculation.
 * @param {object[]} [rows]
 * @returns {object[]}
 */
export function hydrateArchivedTaskDigestRows(rows = []) {
  return Array.isArray(rows) ? rows.map((r) => hydrateTaskRow(r, [])) : [];
}

/**
 * Query archived task rows in `scopeKey` hydrated without thread links for `archivedTasksDigest` calculation.
 * Returns `[]` immediately when `scopeKey` is empty.
 * @param {any} db
 * @param {string} scopeKey
 * @returns {object[]}
 */
export function queryArchivedTasksForDigestByScope(db, scopeKey) {
  return hydrateArchivedTaskDigestRows(queryArchivedTasksRawRowsByScope(db, scopeKey));
}

export function queryArchivedLinkedThreadsForActiveTasks(db, scopeKey) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return [];
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const { clause, params } = buildScopeWhereIn('tk.workspace_key', variants);
  const rows = queryAll(
    db,
    `SELECT ${THREAD_COMPACT_COLUMNS_LIST}, l.task_key AS _linked_task_key, l.linked_at AS _linked_at
     FROM task_thread_links l
     JOIN tasks tk ON tk.task_key = l.task_key
     JOIN threads t ON t.thread_id = l.thread_id
     WHERE ${clause} AND tk.status != 'archived' AND t.archived = 1`,
    ...params,
  );
  return rows.map((r) => hydrateThreadRow(r, null, { omitTaskPrompt: true }));
}

function upsertTaskRowInTx(txDb, taskKey, task, { syncLinks = false, existingThreadIds = null } = {}) {
  markTxTouchedArchived(txDb);
  const wsKey = String(task.workspaceKey || '');
  const localId = String(task.localId || task.id || '');
  const status = ['active', 'blocked', 'completed', 'archived'].includes(task.status)
    ? task.status
    : 'active';
  const unlinkedLinks = {};
  if (task.threadLinks && typeof task.threadLinks === 'object') {
    for (const [tid, entry] of Object.entries(task.threadLinks)) {
      if (entry?.state === 'unlinked') {
        unlinkedLinks[tid] = { state: 'unlinked', updatedAt: String(entry.updatedAt || '') };
      }
    }
  }
  const orphanIds = [];
  const orderedIds = Array.isArray(task.threadIds) ? task.threadIds : [];
  const knownThreadSet =
    existingThreadIds ||
    new Set(
      orderedIds.length > 0
        ? queryAll(
            txDb,
            `SELECT thread_id FROM threads WHERE thread_id IN (${orderedIds.map(() => '?').join(', ')})`,
            ...orderedIds,
          ).map((r) => r.thread_id)
        : [],
    );
  const validLinkedIds = [];
  for (const rawTid of orderedIds) {
    const tid = String(rawTid || '').trim();
    if (!tid) continue;
    if (!knownThreadSet.has(tid)) orphanIds.push(tid);
    else validLinkedIds.push(tid);
  }
  const extraJson = buildTaskExtraJson(task, {
    _aptUnlinkedLinks: Object.keys(unlinkedLinks).length > 0 ? unlinkedLinks : undefined,
    _aptOrphanThreadIds: orphanIds.length > 0 ? orphanIds : undefined,
  });
  const briefPath = normalizeTaskBriefPath(task.briefPath);
  const docsJson = JSON.stringify(normalizeTaskDocs(task.docs));
  const normRoadmap = normalizeTaskRoadmapSummary(task.roadmapSummary);
  const roadmapJson = normRoadmap ? JSON.stringify(normRoadmap) : '';
  runStmt(
    txDb,
    TASK_UPSERT_SQL,
    taskKey,
    localId,
    Number(task.projectSeq) || parseUnifiedLocalTaskSeq(localId) || 0,
    wsKey,
    String(task.projectId || ''),
    String(task.coordinatorId || ''),
    String(task.title || ''),
    status,
    String(task.issueRef || ''),
    String(task.summary || ''),
    String(task.createdAt || ''),
    String(task.updatedAt || ''),
    String(task.statusUpdatedAt || ''),
    String(task.completedAt || ''),
    String(task.archivedAt || ''),
    briefPath,
    docsJson,
    roadmapJson,
    extraJson,
  );
  if (syncLinks) {
    const prevRows = queryAll(txDb, 'SELECT thread_id FROM task_thread_links WHERE task_key = ?', taskKey);
    const desiredSet = new Set(validLinkedIds);
    for (const r of prevRows) {
      if (!desiredSet.has(r.thread_id)) {
        runStmt(txDb, 'DELETE FROM task_thread_links WHERE task_key = ? AND thread_id = ?', taskKey, r.thread_id);
      }
    }
    validLinkedIds.forEach((tid, idx) => {
      const linkedAt = String(task.threadLinks?.[tid]?.updatedAt || task.updatedAt || task.createdAt || '');
      runStmt(
        txDb,
        `INSERT INTO task_thread_links (thread_id, task_key, scope_key, sort_order, linked_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           task_key = excluded.task_key,
           scope_key = excluded.scope_key,
           sort_order = excluded.sort_order,
           linked_at = excluded.linked_at`,
        tid,
        taskKey,
        wsKey,
        idx,
        linkedAt,
      );
    });
  }
}

export function upsertTaskInDb(db, taskKey, task, { syncLinks = true } = {}) {
  const cleanKey = String(taskKey || task?.taskKey || '').trim();
  if (!cleanKey || !task || typeof task !== 'object') return null;
  return runInWriteTransaction(db, (txDb) => {
    upsertTaskRowInTx(txDb, cleanKey, task, { syncLinks });
    const row = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', cleanKey);
    const linksByTask = queryThreadLinksByTaskKeys(txDb, [cleanKey]);
    return row ? hydrateTaskRow(row, linksByTask.get(cleanKey) || []) : null;
  });
}

export function allocateAndCreateTaskWithLinksInDb(
  db,
  { scopeKey, taskBuilderFn, threadIdsToLink = [], nowIso = new Date().toISOString() },
) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) throw new Error('allocateAndCreateTaskWithLinksInDb requires scopeKey');
  return runInWriteTransaction(db, (txDb) => {
    const seqRow =
      process.platform === 'win32'
        ? queryOne(
            txDb,
            "SELECT COALESCE(MAX(next_val), 0) AS next_val FROM sequences WHERE kind = 'project_task' AND lower(scope_key) = ?",
            cleanScope.toLowerCase(),
          )
        : queryOne(
            txDb,
            "SELECT next_val FROM sequences WHERE kind = 'project_task' AND scope_key = ?",
            cleanScope,
          );
    const variants = resolveScopeKeyVariants(txDb, cleanScope);
    const { clause, params } = buildScopeWhereIn('workspace_key', variants);
    const existingTasks = queryAll(
      txDb,
      `SELECT task_key, project_seq, local_id FROM tasks WHERE ${clause}`,
      ...params,
    );
    let maxSeq = Math.max(0, Number(seqRow?.next_val || 0));
    for (const r of existingTasks) {
      const ps = Number(r.project_seq) || parseUnifiedLocalTaskSeq(r.local_id) || 0;
      if (ps > maxSeq) maxSeq = ps;
    }
    const nextProjectSeq = maxSeq + 1;
    const localId = formatLocalTaskId(nextProjectSeq);
    const existingGlobalKeys = new Set(
      queryAll(txDb, 'SELECT task_key FROM tasks').map((r) => r.task_key),
    );
    const built = taskBuilderFn({
      projectSeq: nextProjectSeq,
      localId,
      existingTaskKeys: existingGlobalKeys,
    });
    const taskKey = String(built.taskKey || '').trim();
    if (!taskKey) throw new Error('taskBuilderFn must return taskKey');

    runStmt(
      txDb,
      `INSERT INTO sequences (kind, scope_key, next_val, updated_at)
       VALUES ('project_task', ?, ?, ?)
       ON CONFLICT(kind, scope_key) DO UPDATE SET
         next_val = excluded.next_val,
         updated_at = excluded.updated_at`,
      cleanScope,
      nextProjectSeq,
      nowIso,
    );
    upsertTaskRowInTx(txDb, taskKey, built, { syncLinks: false });

    const movedPrevTaskKeys = [];
    if (Array.isArray(threadIdsToLink) && threadIdsToLink.length > 0) {
      const linkRes = linkThreadsToTaskInTx(txDb, {
        taskKey,
        scopeKey: cleanScope,
        threadIds: threadIdsToLink,
        nowIso,
      });
      movedPrevTaskKeys.push(...linkRes.previousTaskKeys);
    }
    const row = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', taskKey);
    const linksByTask = queryThreadLinksByTaskKeys(txDb, [taskKey]);
    return {
      task: hydrateTaskRow(row, linksByTask.get(taskKey) || []),
      previousTaskKeys: movedPrevTaskKeys,
    };
  });
}

function linkThreadsToTaskInTx(txDb, { taskKey, scopeKey = '', threadIds = [], nowIso = new Date().toISOString() }) {
  const cleanTaskKey = String(taskKey || '').trim();
  const taskRow = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', cleanTaskKey);
  if (!taskRow) return { ok: false, notFound: true, previousTaskKeys: [] };
  const existingTaskLinks = queryAll(
    txDb,
    'SELECT thread_id, sort_order FROM task_thread_links WHERE task_key = ? ORDER BY sort_order ASC',
    cleanTaskKey,
  );
  let nextOrder =
    existingTaskLinks.length > 0
      ? Math.max(...existingTaskLinks.map((l) => Number(l.sort_order) || 0)) + 1
      : 0;
  const previousTaskKeys = new Set();
  const taskExtra = parseJsonObject(taskRow.extra_json);
  const unlinkedMap =
    taskExtra._aptUnlinkedLinks && typeof taskExtra._aptUnlinkedLinks === 'object'
      ? { ...taskExtra._aptUnlinkedLinks }
      : {};
  const changedThreadIds = [];

  for (const rawTid of threadIds) {
    const tid = String(rawTid || '').trim();
    if (!tid) continue;
    const prevLink = queryOne(
      txDb,
      'SELECT task_key FROM task_thread_links WHERE thread_id = ?',
      tid,
    );
    const prevTaskKey = String(prevLink?.task_key || '').trim();
    if (prevTaskKey && prevTaskKey !== cleanTaskKey) {
      previousTaskKeys.add(prevTaskKey);
      const prevTaskRow = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', prevTaskKey);
      if (prevTaskRow) {
        const prevExtra = parseJsonObject(prevTaskRow.extra_json);
        const prevUnlinked =
          prevExtra._aptUnlinkedLinks && typeof prevExtra._aptUnlinkedLinks === 'object'
            ? { ...prevExtra._aptUnlinkedLinks }
            : {};
        prevUnlinked[tid] = { state: 'unlinked', updatedAt: nowIso };
        prevExtra._aptUnlinkedLinks = prevUnlinked;
        runStmt(
          txDb,
          'UPDATE tasks SET updated_at = ?, extra_json = ? WHERE task_key = ?',
          nowIso,
          JSON.stringify(prevExtra),
          prevTaskKey,
        );
      }
    }
    const existingRow = queryOne(
      txDb,
      'SELECT extra_json FROM threads WHERE thread_id = ?',
      tid,
    );
    if (!existingRow) continue;
    const tExtra = parseJsonObject(existingRow.extra_json);
    if ('_aptClearedTaskLink' in tExtra || '_aptTaskLinkUpdatedAt' in tExtra) {
      delete tExtra._aptClearedTaskLink;
      delete tExtra._aptTaskLinkUpdatedAt;
      runStmt(
        txDb,
        'UPDATE threads SET updated_at = ?, row_version = row_version + 1, extra_json = ? WHERE thread_id = ?',
        nowIso,
        Object.keys(tExtra).length > 0 ? JSON.stringify(tExtra) : '{}',
        tid,
      );
    } else {
      runStmt(
        txDb,
        'UPDATE threads SET updated_at = ?, row_version = row_version + 1 WHERE thread_id = ?',
        nowIso,
        tid,
      );
    }
    const sortOrder = prevTaskKey === cleanTaskKey
      ? Number(existingTaskLinks.find((l) => l.thread_id === tid)?.sort_order ?? nextOrder)
      : nextOrder++;
    runStmt(
      txDb,
      `INSERT INTO task_thread_links (thread_id, task_key, scope_key, sort_order, linked_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         task_key = excluded.task_key,
         scope_key = excluded.scope_key,
         sort_order = excluded.sort_order,
         linked_at = excluded.linked_at`,
      tid,
      cleanTaskKey,
      String(taskRow.workspace_key || scopeKey || ''),
      sortOrder,
      nowIso,
    );
    if (tid in unlinkedMap) delete unlinkedMap[tid];
    changedThreadIds.push(tid);
  }

  if (Object.keys(unlinkedMap).length > 0) taskExtra._aptUnlinkedLinks = unlinkedMap;
  else delete taskExtra._aptUnlinkedLinks;
  runStmt(
    txDb,
    'UPDATE tasks SET updated_at = ?, extra_json = ? WHERE task_key = ?',
    nowIso,
    Object.keys(taskExtra).length > 0 ? JSON.stringify(taskExtra) : '{}',
    cleanTaskKey,
  );
  return {
    ok: true,
    changedThreadIds,
    previousTaskKeys: [...previousTaskKeys],
  };
}

export function linkThreadsToTaskInDb(db, { taskKey, scopeKey = '', threadIds = [], nowIso = new Date().toISOString() }) {
  return runInWriteTransaction(db, (txDb) => {
    markTxTouchedArchived(txDb);
    const res = linkThreadsToTaskInTx(txDb, { taskKey, scopeKey, threadIds, nowIso });
    if (!res.ok) return res;
    const row = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', taskKey);
    const linksByTask = queryThreadLinksByTaskKeys(txDb, [taskKey]);
    return {
      ...res,
      task: row ? hydrateTaskRow(row, linksByTask.get(taskKey) || []) : null,
    };
  });
}

export function unlinkThreadsFromTaskInDb(
  db,
  { taskKey, threadIds = [], nowIso = new Date().toISOString() },
) {
  const cleanTaskKey = String(taskKey || '').trim();
  return runInWriteTransaction(db, (txDb) => {
    const taskRow = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', cleanTaskKey);
    if (!taskRow) return { ok: false, notFound: true };
    markTxTouchedArchived(txDb);
    const taskExtra = parseJsonObject(taskRow.extra_json);
    const unlinkedMap =
      taskExtra._aptUnlinkedLinks && typeof taskExtra._aptUnlinkedLinks === 'object'
        ? { ...taskExtra._aptUnlinkedLinks }
        : {};
    const unlinkedIds = [];
    for (const rawTid of threadIds) {
      const tid = String(rawTid || '').trim();
      if (!tid) continue;
      const existingLink = queryOne(
        txDb,
        'SELECT task_key FROM task_thread_links WHERE thread_id = ?',
        tid,
      );
      if (existingLink && existingLink.task_key === cleanTaskKey) {
        runStmt(txDb, 'DELETE FROM task_thread_links WHERE thread_id = ? AND task_key = ?', tid, cleanTaskKey);
      }
      unlinkedMap[tid] = { state: 'unlinked', updatedAt: nowIso };
      const thrRow = queryOne(txDb, 'SELECT extra_json FROM threads WHERE thread_id = ?', tid);
      if (thrRow) {
        const tExtra = parseJsonObject(thrRow.extra_json);
        tExtra._aptClearedTaskLink = true;
        tExtra._aptTaskLinkUpdatedAt = nowIso;
        runStmt(
          txDb,
          'UPDATE threads SET updated_at = ?, row_version = row_version + 1, extra_json = ? WHERE thread_id = ?',
          nowIso,
          JSON.stringify(tExtra),
          tid,
        );
      }
      unlinkedIds.push(tid);
    }
    if (Array.isArray(taskExtra._aptOrphanThreadIds)) {
      const rmSet = new Set(unlinkedIds);
      const kept = taskExtra._aptOrphanThreadIds.filter((id) => !rmSet.has(id));
      if (kept.length > 0) taskExtra._aptOrphanThreadIds = kept;
      else delete taskExtra._aptOrphanThreadIds;
    }
    taskExtra._aptUnlinkedLinks = unlinkedMap;
    runStmt(
      txDb,
      'UPDATE tasks SET updated_at = ?, extra_json = ? WHERE task_key = ?',
      nowIso,
      JSON.stringify(taskExtra),
      cleanTaskKey,
    );
    const row = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', cleanTaskKey);
    const linksByTask = queryThreadLinksByTaskKeys(txDb, [cleanTaskKey]);
    return {
      ok: true,
      unlinkedIds,
      task: row ? hydrateTaskRow(row, linksByTask.get(cleanTaskKey) || []) : null,
    };
  });
}

/**
 * Single-row transaction updating task dossier metadata (`brief_path`, `docs_json`, `roadmap_summary_json`, `updated_at`)
 * without touching full registry snapshots.
 */
export function updateTaskDossierFieldsInDb(
  db,
  taskKey,
  { briefPath, docs, roadmapSummary, updatedAt, extraUpdater = null } = {},
) {
  const cleanKey = String(taskKey || '').trim();
  if (!cleanKey) return null;
  return runInWriteTransaction(db, (txDb) => {
    const row = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', cleanKey);
    if (!row) return null;
    if (row.status === 'archived') {
      markTxTouchedArchived(txDb);
    }
    const nextBriefPath =
      briefPath !== undefined ? normalizeTaskBriefPath(briefPath) : String(row.brief_path || '');
    const nextDocsJson =
      docs !== undefined ? JSON.stringify(normalizeTaskDocs(docs)) : String(row.docs_json || '[]');
    let nextRoadmapJson = String(row.roadmap_summary_json || '');
    if (roadmapSummary !== undefined) {
      const norm = normalizeTaskRoadmapSummary(roadmapSummary);
      nextRoadmapJson = norm ? JSON.stringify(norm) : '';
    }
    const nextUpdatedAt =
      updatedAt !== undefined ? String(updatedAt || row.updated_at || '') : String(row.updated_at || '');
    let nextExtraJson = String(row.extra_json ?? '{}');
    if (typeof extraUpdater === 'function') {
      const curExtra = parseJsonObject(row.extra_json);
      const updatedExtra = extraUpdater({ ...curExtra }, row);
      if (updatedExtra && typeof updatedExtra === 'object' && !Array.isArray(updatedExtra)) {
        nextExtraJson = Object.keys(updatedExtra).length > 0 ? JSON.stringify(updatedExtra) : '{}';
      }
    }
    runStmt(
      txDb,
      'UPDATE tasks SET brief_path = ?, docs_json = ?, roadmap_summary_json = ?, updated_at = ?, extra_json = ? WHERE task_key = ?',
      nextBriefPath,
      nextDocsJson,
      nextRoadmapJson,
      nextUpdatedAt,
      nextExtraJson,
      cleanKey,
    );
    const updatedRow = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', cleanKey);
    const linksByTask = queryThreadLinksByTaskKeys(txDb, [cleanKey]);
    return updatedRow ? hydrateTaskRow(updatedRow, linksByTask.get(cleanKey) || []) : null;
  });
}

/**
 * Lightweight targeted update of `tasks.extra_json.lastDossierRefresh` without full-snapshot I/O.
 */
export function updateTaskLastDossierRefreshInDb(db, taskKey, refreshOrUpdater) {
  const cleanKey = String(taskKey || '').trim();
  if (!cleanKey) return null;
  return runInWriteTransaction(db, (txDb) => {
    const row = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', cleanKey);
    if (!row) return null;
    if (row.status === 'archived') {
      markTxTouchedArchived(txDb);
    }
    const extra = parseJsonObject(row.extra_json);
    const current =
      extra.lastDossierRefresh &&
      typeof extra.lastDossierRefresh === 'object' &&
      !Array.isArray(extra.lastDossierRefresh)
        ? { ...extra.lastDossierRefresh }
        : null;
    const nextRefresh =
      typeof refreshOrUpdater === 'function'
        ? refreshOrUpdater(current, row)
        : refreshOrUpdater;
    if (nextRefresh === undefined) {
      const linksByTask = queryThreadLinksByTaskKeys(txDb, [cleanKey]);
      return hydrateTaskRow(row, linksByTask.get(cleanKey) || []);
    }
    if (nextRefresh === null) {
      delete extra.lastDossierRefresh;
    } else {
      extra.lastDossierRefresh = { ...nextRefresh };
    }
    const nextExtraJson = Object.keys(extra).length > 0 ? JSON.stringify(extra) : '{}';
    runStmt(
      txDb,
      'UPDATE tasks SET extra_json = ? WHERE task_key = ?',
      nextExtraJson,
      cleanKey,
    );
    const updatedRow = queryOne(txDb, 'SELECT * FROM tasks WHERE task_key = ?', cleanKey);
    const linksByTask = queryThreadLinksByTaskKeys(txDb, [cleanKey]);
    return updatedRow ? hydrateTaskRow(updatedRow, linksByTask.get(cleanKey) || []) : null;
  });
}

// ---------- Fine-grained Decisions & Dismissed Auto Decisions ----------

export function queryDecisionsByScope(db, scopeKey = '', { statuses = null } = {}) {
  const cleanScope = String(scopeKey || '').trim();
  const statusList = Array.isArray(statuses)
    ? statuses.map((s) => String(s || '').trim()).filter((s) => VALID_DECISION_STATUSES.has(s))
    : [];
  const statusClause =
    statusList.length > 0
      ? `status IN (${statusList.map(() => '?').join(', ')})`
      : '';
  let rows;
  if (cleanScope) {
    const variants = resolveScopeKeyVariants(db, cleanScope);
    const { clause, params } = buildScopeWhereIn('workspace_key', variants);
    const fullWhere = statusClause ? `${clause} AND ${statusClause}` : clause;
    rows = queryAll(
      db,
      `SELECT * FROM decisions WHERE ${fullWhere} ORDER BY created_at DESC`,
      ...params,
      ...statusList,
    );
  } else {
    const fullWhere = statusClause ? ` WHERE ${statusClause}` : '';
    rows = queryAll(db, `SELECT * FROM decisions${fullWhere} ORDER BY created_at DESC`, ...statusList);
  }
  return rows.map(hydrateDecisionRow);
}

export function queryPendingDecisionsByScope(db, scopeKey = '') {
  return queryDecisionsByScope(db, scopeKey, { statuses: ['pending', 'sending'] });
}

export function queryDecisionById(db, decisionId) {
  const did = String(decisionId || '').trim();
  if (!did) return null;
  const row = queryOne(db, 'SELECT * FROM decisions WHERE id = ? LIMIT 1', did);
  return row ? hydrateDecisionRow(row) : null;
}

export function queryResolvedExplicitDecisionForCommit(db, { threadId, commit }) {
  const tid = String(threadId || '').trim();
  const c = String(commit || '').trim();
  if (!tid || !c) return null;
  const row = queryOne(
    db,
    "SELECT * FROM decisions WHERE thread_id = ? AND status = 'resolved' AND resolved_thread_last_commit = ? LIMIT 1",
    tid,
    c,
  );
  return row ? hydrateDecisionRow(row) : null;
}

export function queryDismissedAutoDecisionsByScope(db, scopeKey = '') {
  const cleanScope = String(scopeKey || '').trim();
  let rows;
  if (cleanScope) {
    const variants = resolveScopeKeyVariants(db, cleanScope);
    const { clause, params } = buildScopeWhereIn('workspace_key', variants);
    rows = queryAll(db, `SELECT * FROM dismissed_auto_decisions WHERE ${clause}`, ...params);
  } else {
    rows = queryAll(db, 'SELECT * FROM dismissed_auto_decisions');
  }
  const out = {};
  for (const r of rows) {
    out[r.auto_key] = hydrateDismissedAutoDecisionRow(r);
  }
  return out;
}

export function queryDismissedAutoDecisionByKey(db, autoKey) {
  const ak = String(autoKey || '').trim();
  if (!ak) return null;
  const row = queryOne(db, 'SELECT * FROM dismissed_auto_decisions WHERE auto_key = ? LIMIT 1', ak);
  return row ? hydrateDismissedAutoDecisionRow(row) : null;
}

export function queryDismissedAutoDecisionsByThreadKind(db, threadId, autoKind = '') {
  const tid = String(threadId || '').trim();
  if (!tid) return [];
  const rows = autoKind
    ? queryAll(
        db,
        'SELECT * FROM dismissed_auto_decisions WHERE thread_id = ? AND auto_kind = ?',
        tid,
        String(autoKind),
      )
    : queryAll(db, 'SELECT * FROM dismissed_auto_decisions WHERE thread_id = ?', tid);
  return rows.map(hydrateDismissedAutoDecisionRow);
}

function upsertDecisionInTx(txDb, did, d) {
  const status = VALID_DECISION_STATUSES.has(d.status) ? d.status : 'pending';
  runStmt(
    txDb,
    DECISION_UPSERT_SQL,
    did,
    String(d.workspaceKey || ''),
    String(d.projectId || ''),
    String(d.coordinatorId || ''),
    String(d.threadId || ''),
    String(d.source || 'explicit'),
    String(d.title || ''),
    String(d.summary || ''),
    status,
    JSON.stringify(Array.isArray(d.options) ? d.options : []),
    String(d.threadLastCommit || ''),
    String(d.resolvedThreadLastCommit || ''),
    String(d.sendingClaimToken || ''),
    String(d.sendingClaimedAt || ''),
    String(d.resolvedAt || ''),
    String(d.resolvedOptionId || ''),
    String(d.resolvedOptionLabel || ''),
    String(d.resolvedCustomMessage || ''),
    String(d.dismissedBy || ''),
    String(d.createdAt || ''),
    String(d.updatedAt || ''),
    buildExtraJson(d, DECISION_KNOWN_KEYS),
  );
}

export function upsertDecisionInDb(db, decision) {
  const did = String(decision?.id || '').trim();
  if (!did) return null;
  return runInWriteTransaction(db, (txDb) => {
    upsertDecisionInTx(txDb, did, decision);
    return queryDecisionById(txDb, did);
  });
}

export function createDecisionInDb(db, builderFn, { nowIso = new Date().toISOString() } = {}) {
  return runInWriteTransaction(db, (txDb) => {
    const seqRow = queryOne(
      txDb,
      "SELECT next_val FROM sequences WHERE kind = 'global_decision' AND scope_key = '__global__'",
    );
    const existingRows = queryAll(txDb, 'SELECT id FROM decisions');
    let maxSeq = Math.max(0, Number(seqRow?.next_val || 0));
    for (const r of existingRows) {
      const m = /^dec-(\d+)$/i.exec(String(r.id || '').trim());
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
      }
    }
    const nextSeq = maxSeq + 1;
    const decision = builderFn({
      decisionSeq: nextSeq,
      id: `dec-${String(nextSeq).padStart(3, '0')}`,
    });
    if (!decision || !decision.id) throw new Error('createDecisionInDb requires valid decision.id');
    runStmt(
      txDb,
      `INSERT INTO sequences (kind, scope_key, next_val, updated_at)
       VALUES ('global_decision', '__global__', ?, ?)
       ON CONFLICT(kind, scope_key) DO UPDATE SET
         next_val = excluded.next_val,
         updated_at = excluded.updated_at`,
      nextSeq,
      nowIso,
    );
    upsertDecisionInTx(txDb, decision.id, decision);
    return queryDecisionById(txDb, decision.id);
  });
}

export function claimExplicitDecisionInDb(
  db,
  decisionId,
  { token, nowIso = new Date().toISOString(), staleMs = DECISION_CLAIM_STALE_MS } = {},
) {
  const did = String(decisionId || '').trim();
  if (!did) return { ok: false, notFound: true };
  return runInWriteTransaction(db, (txDb) => {
    const cur = queryDecisionById(txDb, did);
    if (!cur) return { ok: false, notFound: true };
    if (cur.status === 'resolved' || cur.status === 'dismissed') {
      return { ok: false, terminal: true, decision: cur };
    }
    if (cur.status === 'sending') {
      const claimedMs = Date.parse(String(cur.sendingClaimedAt || cur.updatedAt || ''));
      const nowMs = Date.parse(nowIso) || Date.now();
      const stale = Number.isFinite(claimedMs) ? nowMs - claimedMs >= staleMs : true;
      if (!stale && cur.sendingClaimToken && cur.sendingClaimToken !== token) {
        return { ok: false, conflict: true, decision: cur };
      }
    }
    const next = {
      ...cur,
      status: 'sending',
      sendingClaimToken: String(token || ''),
      sendingClaimedAt: nowIso,
      updatedAt: nowIso,
    };
    upsertDecisionInTx(txDb, did, next);
    return { ok: true, decision: queryDecisionById(txDb, did) };
  });
}

export function releaseExplicitDecisionClaimInDb(
  db,
  decisionId,
  { token, nowIso = new Date().toISOString() } = {},
) {
  const did = String(decisionId || '').trim();
  if (!did) return false;
  return runInWriteTransaction(db, (txDb) => {
    const cur = queryDecisionById(txDb, did);
    if (!cur || cur.status !== 'sending') return false;
    if (token && cur.sendingClaimToken && cur.sendingClaimToken !== token) return false;
    upsertDecisionInTx(txDb, did, {
      ...cur,
      status: 'pending',
      sendingClaimToken: '',
      sendingClaimedAt: '',
      updatedAt: nowIso,
    });
    return true;
  });
}

export function resolveDecisionInDb(
  db,
  decisionId,
  patch,
  { expectedClaimToken = '', nowIso = new Date().toISOString() } = {},
) {
  const did = String(decisionId || '').trim();
  if (!did) return { ok: false, notFound: true };
  return runInWriteTransaction(db, (txDb) => {
    const cur = queryDecisionById(txDb, did);
    if (!cur) return { ok: false, notFound: true };
    if (
      expectedClaimToken &&
      cur.sendingClaimToken &&
      cur.sendingClaimToken !== expectedClaimToken
    ) {
      return { ok: false, conflict: true, decision: cur };
    }
    const next =
      typeof patch === 'function'
        ? patch(cur)
        : {
            ...cur,
            ...(patch || {}),
            sendingClaimToken: '',
            sendingClaimedAt: '',
            updatedAt: String(patch?.updatedAt || nowIso),
          };
    upsertDecisionInTx(txDb, did, next);
    return { ok: true, decision: queryDecisionById(txDb, did) };
  });
}

export function upsertDismissedAutoDecisionInDb(db, autoKey, entry) {
  const ak = String(autoKey || entry?.key || '').trim();
  if (!ak || !entry || typeof entry !== 'object') return null;
  return runInWriteTransaction(db, (txDb) => {
    runStmt(
      txDb,
      DISMISSED_AUTO_UPSERT_SQL,
      ak,
      String(entry.workspaceKey || ''),
      String(entry.threadId || ''),
      String(entry.autoKind || ''),
      String(entry.lastCommit || ''),
      String(entry.dismissedAt || ''),
      String(entry.dismissedBy || ''),
      String(entry.resolution || ''),
      String(entry.resolvedOptionId || ''),
      String(entry.resolvedOptionLabel || ''),
      String(entry.customMessage || ''),
      buildExtraJson(entry, DISMISSED_AUTO_KNOWN_KEYS),
    );
    return queryDismissedAutoDecisionByKey(txDb, ak);
  });
}

// ---------- Fine-grained Watchdog Queries & SQL CAS Writes ----------

export function queryWatchdogStateByScope(db, scopeKey) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return null;
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const { clause, params } = buildScopeWhereIn('scope_key', variants);
  const scopeRow = queryOne(db, `SELECT * FROM watchdog_scopes WHERE ${clause} LIMIT 1`, ...params);
  const threadRows = queryAll(db, `SELECT * FROM watchdog_threads WHERE ${clause}`, ...params);
  if (!scopeRow && threadRows.length === 0) return null;
  const out = hydrateWatchdogScopeObj(scopeRow, cleanScope);
  for (const wr of threadRows) {
    out.threads[wr.thread_id] = hydrateWatchdogThreadRow(wr);
  }
  return out;
}

export function queryAllWatchdogStates(db) {
  const scopeRows = queryAll(db, 'SELECT * FROM watchdog_scopes');
  const threadRows = queryAll(db, 'SELECT * FROM watchdog_threads');
  const watchdogState = {};
  for (const sr of scopeRows) {
    watchdogState[sr.scope_key] = hydrateWatchdogScopeObj(sr);
  }
  for (const wr of threadRows) {
    if (!watchdogState[wr.scope_key]) {
      watchdogState[wr.scope_key] = hydrateWatchdogScopeObj(null, wr.scope_key);
      watchdogState[wr.scope_key].updatedAt = wr.updated_at || '';
    }
    watchdogState[wr.scope_key].threads[wr.thread_id] = hydrateWatchdogThreadRow(wr);
  }
  return watchdogState;
}

export function queryWatchdogThread(db, scopeKey, threadId) {
  const cleanScope = String(scopeKey || '').trim();
  const tid = String(threadId || '').trim();
  if (!cleanScope || !tid) return null;
  const row = queryOne(
    db,
    'SELECT * FROM watchdog_threads WHERE scope_key = ? AND thread_id = ? LIMIT 1',
    cleanScope,
    tid,
  );
  return row ? hydrateWatchdogThreadRow(row) : null;
}

export function queryWatchdogPendingDeliveriesByScope(db, scopeKey) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return [];
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const { clause, params } = buildScopeWhereIn('scope_key', variants);
  const rows = queryAll(
    db,
    `SELECT * FROM watchdog_threads WHERE ${clause} AND pending_delivery = 1`,
    ...params,
  );
  return rows.map((wr) => ({
    scopeKey: wr.scope_key,
    threadId: wr.thread_id,
    entry: hydrateWatchdogThreadRow(wr),
  }));
}

function upsertWatchdogScopeInTx(txDb, scopeKey, sc) {
  runStmt(
    txDb,
    WD_SCOPE_UPSERT_SQL,
    scopeKey,
    String(sc.coordinatorId || ''),
    String(sc.lastPatrolAt || ''),
    String(sc.lastPatrolSkippedReason || ''),
    Number(sc.lastActiveCount) || 0,
    Number(sc.lastStalledCount) || 0,
    String(sc.updatedAt || ''),
  );
}

function upsertWatchdogThreadInTx(txDb, scopeKey, threadId, entry) {
  const state = VALID_WATCHDOG_STATES.has(entry.state) ? entry.state : 'watching';
  runStmt(
    txDb,
    WD_THREAD_UPSERT_SQL,
    scopeKey,
    threadId,
    state,
    entry.stalled ? 1 : 0,
    String(entry.stallReason || ''),
    String(entry.stallFingerprint || ''),
    String(entry.stalledSinceAt || ''),
    Number(entry.stalledDurationMs) || 0,
    String(entry.mismatchSinceAt || ''),
    String(entry.lastProgressAt || ''),
    String(entry.lastObservedUpdatedAt || ''),
    Number(entry.lastObservedStepCount) || 0,
    Number(entry.lastObservedTranscriptSize) || 0,
    Number(entry.lastObservedTranscriptMtimeMs) || 0,
    Number(entry.alertCount) || 0,
    String(entry.lastAlertFingerprint || ''),
    String(entry.lastAlertAt || ''),
    String(entry.lastAlertCoordinatorId || ''),
    String(entry.nextAlertEligibleAt || ''),
    entry.pendingDelivery ? 1 : 0,
    String(entry.pendingDeliveryReason || ''),
    safeJsonStringifyOrNull(entry.pendingDeliveryPayload),
    String(entry.deliveryState || ''),
    String(entry.deliveryClaimToken || ''),
    String(entry.deliveryClaimedAt || ''),
    String(entry.deliveryClaimOwner || ''),
    String(entry.snoozedUntil || ''),
    String(entry.snoozedFingerprint || ''),
    String(entry.updatedAt || ''),
  );
}

export function upsertWatchdogScopeInDb(db, scopeKey, scopeObj) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return null;
  return runInWriteTransaction(db, (txDb) => {
    upsertWatchdogScopeInTx(txDb, cleanScope, scopeObj || {});
    return queryWatchdogStateByScope(txDb, cleanScope);
  });
}

export function upsertWatchdogThreadInDb(db, scopeKey, threadId, entry) {
  const cleanScope = String(scopeKey || '').trim();
  const tid = String(threadId || '').trim();
  if (!cleanScope || !tid || !entry) return null;
  return runInWriteTransaction(db, (txDb) => {
    const scopeExists = queryOne(
      txDb,
      'SELECT scope_key FROM watchdog_scopes WHERE scope_key = ?',
      cleanScope,
    );
    if (!scopeExists) {
      upsertWatchdogScopeInTx(txDb, cleanScope, { updatedAt: entry.updatedAt || new Date().toISOString() });
    }
    const threadExists = queryOne(txDb, 'SELECT thread_id FROM threads WHERE thread_id = ?', tid);
    if (!threadExists) return null;
    upsertWatchdogThreadInTx(txDb, cleanScope, tid, entry);
    return queryWatchdogThread(txDb, cleanScope, tid);
  });
}

export function persistWatchdogPatrolInDb(
  db,
  { scopeKey, scopeUpdaterFn, nowIso = new Date().toISOString() },
) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return null;
  return runInWriteTransaction(db, (txDb) => {
    const currentScope = queryWatchdogStateByScope(txDb, cleanScope) || hydrateWatchdogScopeObj(null, cleanScope);
    const result = scopeUpdaterFn(currentScope, txDb);
    if (!result || result.skip) return currentScope;
    const nextScope = result.scopeState || currentScope;
    const storageScopeKey = nextScope.scopeKey || cleanScope;
    upsertWatchdogScopeInTx(txDb, storageScopeKey, { ...nextScope, updatedAt: nextScope.updatedAt || nowIso });

    const existingThreadRows = queryAll(
      txDb,
      'SELECT thread_id FROM watchdog_threads WHERE scope_key = ?',
      storageScopeKey,
    );
    const existingSet = new Set(existingThreadRows.map((r) => r.thread_id));
    const desiredMap = nextScope.threads && typeof nextScope.threads === 'object' ? nextScope.threads : {};
    for (const prevTid of existingSet) {
      if (!(prevTid in desiredMap)) {
        runStmt(
          txDb,
          'DELETE FROM watchdog_threads WHERE scope_key = ? AND thread_id = ?',
          storageScopeKey,
          prevTid,
        );
      }
    }
    const validThreadIds = new Set(
      Object.keys(desiredMap).length > 0
        ? queryAll(
            txDb,
            `SELECT thread_id FROM threads WHERE thread_id IN (${Object.keys(desiredMap).map(() => '?').join(', ')})`,
            ...Object.keys(desiredMap),
          ).map((r) => r.thread_id)
        : [],
    );
    for (const [tid, entry] of Object.entries(desiredMap)) {
      if (!entry || !validThreadIds.has(tid)) continue;
      upsertWatchdogThreadInTx(txDb, storageScopeKey, tid, entry);
    }
    return queryWatchdogStateByScope(txDb, storageScopeKey);
  });
}

export function claimWatchdogDeliveryInDb(
  db,
  {
    scopeKey,
    coordinatorId = '',
    targetThreadIds = null,
    owner = 'pre_invocation',
    claimToken,
    nowMs = Date.now(),
    nowIso = new Date(nowMs).toISOString(),
    staleMs = 60_000,
    isDeliveryClaimActiveFn = null,
  },
) {
  const cleanScope = String(scopeKey || '').trim();
  const token = String(claimToken || '').trim();
  if (!cleanScope || !token) return [];
  const targetSet = Array.isArray(targetThreadIds) && targetThreadIds.length > 0
    ? new Set(targetThreadIds.map((x) => String(x || '').trim()).filter(Boolean))
    : null;

  return runInWriteTransaction(db, (txDb) => {
    const variants = resolveScopeKeyVariants(txDb, cleanScope);
    const { clause, params } = buildScopeWhereIn('scope_key', variants);
    const pendingRows = queryAll(
      txDb,
      `SELECT * FROM watchdog_threads WHERE ${clause} AND pending_delivery = 1 ORDER BY stalled_since_at ASC, thread_id ASC`,
      ...params,
    );
    const claimed = [];
    for (const wr of pendingRows) {
      const entry = hydrateWatchdogThreadRow(wr);
      if (targetSet && !targetSet.has(wr.thread_id)) continue;
      if (!entry.pendingDelivery || !entry.pendingDeliveryPayload) continue;
      const coordMatches =
        !coordinatorId ||
        !entry.lastAlertCoordinatorId ||
        entry.lastAlertCoordinatorId === coordinatorId;
      if (!coordMatches && !targetSet) continue;
      const alreadyActive = isDeliveryClaimActiveFn
        ? isDeliveryClaimActiveFn(entry, nowMs)
        : Boolean(
            entry.deliveryState === 'delivering' &&
              entry.deliveryClaimToken &&
              (() => {
                const ms = Date.parse(String(entry.deliveryClaimedAt || ''));
                return Number.isFinite(ms) ? nowMs - ms < staleMs : true;
              })(),
          );
      if (alreadyActive && entry.deliveryClaimToken !== token) continue;

      const updatedEntry = {
        ...entry,
        deliveryState: 'delivering',
        deliveryClaimToken: token,
        deliveryClaimedAt: nowIso,
        deliveryClaimOwner: String(owner || ''),
        updatedAt: nowIso,
      };
      upsertWatchdogThreadInTx(txDb, wr.scope_key, wr.thread_id, updatedEntry);
      claimed.push({
        scopeKey: wr.scope_key,
        threadId: wr.thread_id,
        entry: updatedEntry,
        payload: updatedEntry.pendingDeliveryPayload,
      });
    }
    return claimed;
  });
}

export function finalizeWatchdogDeliveryInDb(
  db,
  scopeKey,
  items = [],
  { claimToken = '', coordinatorId = '', nowIso = new Date().toISOString() } = {},
) {
  const token = String(claimToken || '').trim();
  return runInWriteTransaction(db, (txDb) => {
    let finalized = 0;
    for (const item of items) {
      const itemScope = String(item?.scopeKey || scopeKey || '').trim();
      const tid = String(item?.threadId || '').trim();
      if (!itemScope || !tid) continue;
      const cur = queryWatchdogThread(txDb, itemScope, tid);
      if (!cur) continue;
      if (token && cur.deliveryClaimToken && cur.deliveryClaimToken !== token) continue;
      upsertWatchdogThreadInTx(txDb, itemScope, tid, {
        ...cur,
        pendingDelivery: false,
        pendingDeliveryReason: '',
        pendingDeliveryPayload: null,
        deliveryState: '',
        deliveryClaimToken: '',
        deliveryClaimedAt: '',
        deliveryClaimOwner: '',
        ...(coordinatorId ? { lastAlertCoordinatorId: coordinatorId } : {}),
        updatedAt: nowIso,
      });
      finalized += 1;
    }
    return finalized;
  });
}

export function rollbackWatchdogDeliveryInDb(
  db,
  scopeKey,
  items = [],
  { claimToken = '', nowIso = new Date().toISOString() } = {},
) {
  const token = String(claimToken || '').trim();
  return runInWriteTransaction(db, (txDb) => {
    let rolledBack = 0;
    for (const item of items) {
      const itemScope = String(item?.scopeKey || scopeKey || '').trim();
      const tid = String(item?.threadId || '').trim();
      if (!itemScope || !tid) continue;
      const cur = queryWatchdogThread(txDb, itemScope, tid);
      if (!cur) continue;
      if (token && cur.deliveryClaimToken !== token) continue;
      upsertWatchdogThreadInTx(txDb, itemScope, tid, {
        ...cur,
        deliveryState: '',
        deliveryClaimToken: '',
        deliveryClaimedAt: '',
        deliveryClaimOwner: '',
        updatedAt: nowIso,
      });
      rolledBack += 1;
    }
    return rolledBack;
  });
}

export function mutateWatchdogThreadInDb(db, scopeKey, threadId, mutatorFn, { createScopeIfMissing = true, nowIso = new Date().toISOString() } = {}) {
  const cleanScope = String(scopeKey || '').trim();
  const tid = String(threadId || '').trim();
  if (!cleanScope || !tid) return null;
  return runInWriteTransaction(db, (txDb) => {
    const variants = resolveScopeKeyVariants(txDb, cleanScope);
    const { clause, params } = buildScopeWhereIn('scope_key', variants);
    const scopeRow = queryOne(txDb, `SELECT scope_key FROM watchdog_scopes WHERE ${clause} LIMIT 1`, ...params);
    const existingRows = queryAll(
      txDb,
      `SELECT * FROM watchdog_threads WHERE ${clause} AND thread_id = ? ORDER BY updated_at DESC`,
      ...params,
      tid,
    );
    const matchedRow =
      existingRows.find((r) => r.scope_key === (scopeRow?.scope_key || cleanScope)) ||
      existingRows[0] ||
      null;
    const effectiveScope = matchedRow?.scope_key || scopeRow?.scope_key || cleanScope;
    if (!scopeRow && !matchedRow && !createScopeIfMissing) {
      return null;
    }
    if (!scopeRow) {
      upsertWatchdogScopeInTx(txDb, effectiveScope, { updatedAt: nowIso });
    }
    const cur = matchedRow ? hydrateWatchdogThreadRow(matchedRow) : null;
    const next = mutatorFn(cur, { scopeKey: effectiveScope, txDb });
    if (!next) return null;
    const threadExists = queryOne(txDb, 'SELECT thread_id FROM threads WHERE thread_id = ?', tid);
    if (!threadExists) return null;
    for (const staleRow of existingRows) {
      if (staleRow.scope_key !== effectiveScope) {
        runStmt(
          txDb,
          'DELETE FROM watchdog_threads WHERE scope_key = ? AND thread_id = ?',
          staleRow.scope_key,
          tid,
        );
      }
    }
    upsertWatchdogThreadInTx(txDb, effectiveScope, tid, next);
    return queryWatchdogThread(txDb, effectiveScope, tid);
  });
}

// ---------- Unified `in_flight_locks` (sync_claim & auto_decision) ----------

function isInFlightLockReclaimable(
  row,
  {
    nowMs = Date.now(),
    pidGraceMs = 2000,
    isPidAliveFn = defaultIsPidAlive,
    reclaimSyncedOnDeadPid = false,
  } = {},
) {
  if (!row || row.state === 'released') return true;
  const expiresAt = Number(row.expires_at) || 0;
  if (expiresAt > 0 && expiresAt <= nowMs) return true;
  if (row.state === 'synced' && !reclaimSyncedOnDeadPid) return false;
  const ownerPid = Number(row.owner_pid) || 0;
  const claimedAtMs = Date.parse(String(row.claimed_at || ''));
  const ageMs = Number.isFinite(claimedAtMs) ? Math.max(0, nowMs - claimedAtMs) : 0;
  if (ownerPid > 0 && ownerPid !== process.pid && ageMs >= pidGraceMs && !isPidAliveFn(ownerPid)) {
    return true;
  }
  return false;
}

export function queryActiveInFlightLockInDb(
  db,
  {
    lockKind,
    lockKey,
    nowMs = Date.now(),
    pidGraceMs = 2000,
    isPidAliveFn = defaultIsPidAlive,
  } = {},
) {
  const kind = String(lockKind || '').trim();
  const key = String(lockKey || '').trim();
  if (!kind || !key) return null;
  const existing = queryOne(
    db,
    'SELECT * FROM in_flight_locks WHERE lock_kind = ? AND lock_key = ?',
    kind,
    key,
  );
  if (!existing) return null;
  if (
    isInFlightLockReclaimable(existing, {
      nowMs,
      pidGraceMs,
      isPidAliveFn,
      reclaimSyncedOnDeadPid: kind !== 'sync_claim',
    })
  ) {
    return null;
  }
  return existing;
}

export function claimInFlightLockInDb(
  db,
  {
    lockKind,
    lockKey,
    ownerPid = process.pid,
    claimToken = '',
    state = 'sending',
    meta = {},
    nowMs = Date.now(),
    ttlMs = DECISION_CLAIM_STALE_MS,
    pidGraceMs = 2000,
    isPidAliveFn = defaultIsPidAlive,
    allowSameClaimToken = false,
  },
) {
  const kind = String(lockKind || '').trim();
  const key = String(lockKey || '').trim();
  if (!kind || !key) return { claimed: false, reason: 'invalid_key' };
  const validState = VALID_LOCK_STATES.has(state) ? state : 'sending';
  const nowIso = new Date(nowMs).toISOString();
  return runInWriteTransaction(db, (txDb) => {
    const existing = queryOne(
      txDb,
      'SELECT * FROM in_flight_locks WHERE lock_kind = ? AND lock_key = ?',
      kind,
      key,
    );
    const sameOwnerReupdate = Boolean(
      allowSameClaimToken && existing && claimToken && existing.claim_token === claimToken,
    );
    if (allowSameClaimToken === 'existing_only' && !sameOwnerReupdate) {
      return {
        claimed: false,
        reason: existing ? 'claim_token_mismatch' : 'lock_not_held',
        existing: existing || null,
      };
    }
    if (
      existing &&
      !sameOwnerReupdate &&
      !isInFlightLockReclaimable(existing, {
        nowMs,
        pidGraceMs,
        isPidAliveFn,
        reclaimSyncedOnDeadPid: kind !== 'sync_claim',
      })
    ) {
      return {
        claimed: false,
        reason: existing.state === 'synced' ? 'already_synced' : 'already_claimed',
        existing,
      };
    }
    const nextMeta =
      meta && typeof meta === 'object' ? { updatedAt: nowIso, ...meta } : { updatedAt: nowIso };
    runStmt(
      txDb,
      `INSERT INTO in_flight_locks (
         lock_kind, lock_key, owner_pid, claim_token, state, meta_json, claimed_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(lock_kind, lock_key) DO UPDATE SET
         owner_pid = excluded.owner_pid,
         claim_token = excluded.claim_token,
         state = excluded.state,
         meta_json = excluded.meta_json,
         claimed_at = excluded.claimed_at,
         expires_at = excluded.expires_at`,
      kind,
      key,
      Math.max(0, Math.floor(Number(ownerPid) || 0)),
      String(claimToken || ''),
      validState,
      JSON.stringify(nextMeta),
      nowIso,
      nowMs + Math.max(1000, Number(ttlMs) || DECISION_CLAIM_STALE_MS),
    );
    return {
      claimed: true,
      reclaimed: Boolean(existing),
      claimToken: String(claimToken || ''),
      claimedAt: nowIso,
      expiresAt: nowMs + Math.max(1000, Number(ttlMs) || DECISION_CLAIM_STALE_MS),
    };
  });
}

export function releaseInFlightLockInDb(
  db,
  {
    lockKind,
    lockKey,
    claimToken = '',
    preserveTombstone = false,
    nowIso = new Date().toISOString(),
  },
) {
  const kind = String(lockKind || '').trim();
  const key = String(lockKey || '').trim();
  if (!kind || !key) return false;
  return runInWriteTransaction(db, (txDb) => {
    const existing = queryOne(
      txDb,
      'SELECT claim_token, state FROM in_flight_locks WHERE lock_kind = ? AND lock_key = ?',
      kind,
      key,
    );
    if (!existing) return false;
    if (claimToken && existing.claim_token && existing.claim_token !== claimToken) {
      return false;
    }
    if (preserveTombstone) {
      if (existing.state !== 'sending') return false;
      runStmt(
        txDb,
        `UPDATE in_flight_locks
         SET state = 'released', claim_token = '', claimed_at = '', meta_json = ?
         WHERE lock_kind = ? AND lock_key = ?`,
        JSON.stringify({ updatedAt: nowIso }),
        kind,
        key,
      );
      return true;
    }
    runStmt(txDb, 'DELETE FROM in_flight_locks WHERE lock_kind = ? AND lock_key = ?', kind, key);
    return true;
  });
}

function sanitizeScopedLockMeta(meta = {}) {
  const clean = {};
  if (meta && typeof meta === 'object') {
    for (const [k, v] of Object.entries(meta)) {
      if (UNSAFE_OBJECT_KEYS.has(k) || k === 'prevCooldown' || k === 'phase' || v === undefined) {
        continue;
      }
      clean[k] = v;
    }
  }
  return clean;
}

function buildCompactCooldownMeta(meta = {}, { sig = '', sentAtMs = 0, updatedAt = '' } = {}) {
  return {
    ...sanitizeScopedLockMeta(meta),
    updatedAt: String(updatedAt || ''),
    phase: 'cooldown',
    sig: String(sig || ''),
    sentAtMs: Number(sentAtMs) || 0,
  };
}

function normalizeCooldownSnapshot(meta = {}, { sig = '', sentAtMs = 0, claimedAt = '', expiresAt = 0 } = {}) {
  const cleanSig = String(sig || '');
  const cleanSentAtMs = Number(sentAtMs) || 0;
  const cleanClaimedAt = String(claimedAt || '');
  return {
    sig: cleanSig,
    sentAtMs: cleanSentAtMs,
    claimedAt: cleanClaimedAt,
    expiresAt: Number(expiresAt) || 0,
    meta: buildCompactCooldownMeta(meta, {
      sig: cleanSig,
      sentAtMs: cleanSentAtMs,
      updatedAt: String(meta?.updatedAt || cleanClaimedAt || ''),
    }),
  };
}

function extractPrevCooldownSnapshot(existing, existingMeta, nowMs) {
  if (!existing || existing.state !== 'synced' || existingMeta?.phase !== 'cooldown') {
    return null;
  }
  const expiresAt = Number(existing.expires_at) || 0;
  if (expiresAt <= nowMs) return null;
  return normalizeCooldownSnapshot(existingMeta, {
    sig: existingMeta.sig,
    sentAtMs: existingMeta.sentAtMs,
    claimedAt: existing.claimed_at,
    expiresAt,
  });
}

/**
 * Prunes expired `in_flight_locks` rows for a given `lock_kind` using `idx_locks_expires`.
 */
export function pruneExpiredInFlightLocksInDb(
  db,
  { lockKind, nowMs = Date.now() } = {},
) {
  const kind = String(lockKind || '').trim();
  if (!kind) return 0;
  const effNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return runInWriteTransaction(db, (txDb) => {
    const info = runStmt(
      txDb,
      'DELETE FROM in_flight_locks WHERE lock_kind = ? AND expires_at > 0 AND expires_at <= ?',
      kind,
      effNow,
    );
    return Number(info?.changes || 0);
  });
}

/**
 * Atomically acquires an exclusive in-flight operation lock in `in_flight_locks`.
 * Reclaims dead-PID or expired locks immediately, prunes expired rows for `lockKind`,
 * and preserves any active `cooldown` snapshot (`prevCooldown`) across the transition
 * so callers can still match signatures and restore cooldown on deduplication/failure.
 */
export function acquireScopedOperationLockInDb(
  db,
  {
    lockKind,
    lockKey,
    ownerPid = process.pid,
    claimToken = '',
    meta = {},
    nowMs = Date.now(),
    ttlMs = DECISION_CLAIM_STALE_MS,
    pidGraceMs = 0,
    isPidAliveFn = defaultIsPidAlive,
  } = {},
) {
  const kind = String(lockKind || '').trim();
  const key = String(lockKey || '').trim();
  if (!kind || !key) return { claimed: false, reason: 'invalid_key', prevCooldown: null };
  const effNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const effTtlMs = Math.max(1, Math.floor(Number(ttlMs) || DECISION_CLAIM_STALE_MS));
  const nowIso = new Date(effNow).toISOString();
  const expiresAt = effNow + effTtlMs;
  const token = String(claimToken || '');

  return runInWriteTransaction(db, (txDb) => {
    runStmt(
      txDb,
      'DELETE FROM in_flight_locks WHERE lock_kind = ? AND expires_at > 0 AND expires_at <= ?',
      kind,
      effNow,
    );
    const existing = queryOne(
      txDb,
      'SELECT * FROM in_flight_locks WHERE lock_kind = ? AND lock_key = ?',
      kind,
      key,
    );
    let prevCooldown = null;
    let isCooldownRow = false;
    if (existing) {
      const existingMeta = parseJsonObject(existing.meta_json);
      const expMs = Number(existing.expires_at) || 0;
      isCooldownRow = existing.state === 'synced' && existingMeta.phase === 'cooldown';
      if (expMs > 0 && expMs <= effNow) {
        prevCooldown = null;
      } else if (isCooldownRow) {
        prevCooldown = extractPrevCooldownSnapshot(existing, existingMeta, effNow);
      } else {
        const reclaimable = isInFlightLockReclaimable(existing, {
          nowMs: effNow,
          pidGraceMs,
          isPidAliveFn,
          reclaimSyncedOnDeadPid: true,
        });
        if (!reclaimable) {
          return {
            claimed: false,
            reason: 'in_progress',
            existing,
            prevCooldown: null,
          };
        }
        const carried = existingMeta.prevCooldown;
        if (carried && typeof carried === 'object' && Number(carried.expiresAt) > effNow) {
          prevCooldown = normalizeCooldownSnapshot(carried.meta || {}, {
            sig: carried.sig,
            sentAtMs: carried.sentAtMs,
            claimedAt: carried.claimedAt,
            expiresAt: carried.expiresAt,
          });
        }
      }
    }

    const nextMeta = {
      ...sanitizeScopedLockMeta(meta),
      updatedAt: nowIso,
      phase: 'in_flight',
      ...(prevCooldown ? { prevCooldown } : {}),
    };

    runStmt(
      txDb,
      `INSERT INTO in_flight_locks (
         lock_kind, lock_key, owner_pid, claim_token, state, meta_json, claimed_at, expires_at
       ) VALUES (?, ?, ?, ?, 'sending', ?, ?, ?)
       ON CONFLICT(lock_kind, lock_key) DO UPDATE SET
         owner_pid = excluded.owner_pid,
         claim_token = excluded.claim_token,
         state = excluded.state,
         meta_json = excluded.meta_json,
         claimed_at = excluded.claimed_at,
         expires_at = excluded.expires_at`,
      kind,
      key,
      Math.max(0, Math.floor(Number(ownerPid) || 0)),
      token,
      JSON.stringify(nextMeta),
      nowIso,
      expiresAt,
    );
    return {
      claimed: true,
      reclaimed: Boolean(existing && !isCooldownRow),
      claimToken: token,
      claimedAt: nowIso,
      expiresAt,
      prevCooldown,
    };
  });
}

/**
 * Transitions an active scoped operation lock (`claimToken`) into an ownerless (`owner_pid = 0`)
 * short-TTL `cooldown` row (`state = 'synced'`, `meta_json.phase = 'cooldown'`) after successful delivery.
 */
export function transitionScopedOperationLockToCooldownInDb(
  db,
  {
    lockKind,
    lockKey,
    claimToken = '',
    sig = '',
    meta = {},
    nowMs = Date.now(),
    cooldownMs = 3500,
  } = {},
) {
  const kind = String(lockKind || '').trim();
  const key = String(lockKey || '').trim();
  if (!kind || !key) return { transitioned: false, reason: 'invalid_key' };
  const effNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const effCooldownMs = Math.max(1, Math.floor(Number(cooldownMs) || 3500));
  const nowIso = new Date(effNow).toISOString();
  const expiresAt = effNow + effCooldownMs;
  const token = String(claimToken || '');
  const nextMeta = buildCompactCooldownMeta(meta, {
    sig,
    sentAtMs: effNow,
    updatedAt: nowIso,
  });

  return runInWriteTransaction(db, (txDb) => {
    runStmt(
      txDb,
      'DELETE FROM in_flight_locks WHERE lock_kind = ? AND expires_at > 0 AND expires_at <= ?',
      kind,
      effNow,
    );
    const existing = queryOne(
      txDb,
      'SELECT claim_token FROM in_flight_locks WHERE lock_kind = ? AND lock_key = ?',
      kind,
      key,
    );
    if (token && (!existing || existing.claim_token !== token)) {
      return {
        transitioned: false,
        reason: existing ? 'claim_token_mismatch' : 'lock_not_held',
      };
    }
    runStmt(
      txDb,
      `INSERT INTO in_flight_locks (
         lock_kind, lock_key, owner_pid, claim_token, state, meta_json, claimed_at, expires_at
       ) VALUES (?, ?, 0, '', 'synced', ?, ?, ?)
       ON CONFLICT(lock_kind, lock_key) DO UPDATE SET
         owner_pid = excluded.owner_pid,
         claim_token = excluded.claim_token,
         state = excluded.state,
         meta_json = excluded.meta_json,
         claimed_at = excluded.claimed_at,
         expires_at = excluded.expires_at`,
      kind,
      key,
      JSON.stringify(nextMeta),
      nowIso,
      expiresAt,
    );
    return { transitioned: true, expiresAt };
  });
}

/**
 * Releases an active scoped operation lock (`claimToken`) by deleting it, or restoring a
 * still-valid `restoreCooldown` snapshot when the current attempt deduplicated or failed.
 */
export function releaseScopedOperationLockInDb(
  db,
  {
    lockKind,
    lockKey,
    claimToken = '',
    restoreCooldown = null,
    nowMs = Date.now(),
  } = {},
) {
  const kind = String(lockKind || '').trim();
  const key = String(lockKey || '').trim();
  if (!kind || !key) return false;
  const effNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const nowIso = new Date(effNow).toISOString();
  const token = String(claimToken || '');

  return runInWriteTransaction(db, (txDb) => {
    const existing = queryOne(
      txDb,
      'SELECT claim_token FROM in_flight_locks WHERE lock_kind = ? AND lock_key = ?',
      kind,
      key,
    );
    if (!existing) return false;
    if (token && existing.claim_token !== token) {
      return false;
    }
    const hasValidRestore = Boolean(
      restoreCooldown &&
        typeof restoreCooldown === 'object' &&
        Number(restoreCooldown.expiresAt) > effNow &&
        typeof restoreCooldown.sig === 'string' &&
        restoreCooldown.sig.length > 0,
    );
    if (hasValidRestore) {
      const restoredClaimedAt = String(restoreCooldown.claimedAt || nowIso);
      const restoredMeta = buildCompactCooldownMeta(restoreCooldown.meta || {}, {
        sig: restoreCooldown.sig,
        sentAtMs: Number(restoreCooldown.sentAtMs) || 0,
        updatedAt: restoredClaimedAt,
      });
      runStmt(
        txDb,
        `UPDATE in_flight_locks
         SET owner_pid = 0,
             claim_token = '',
             state = 'synced',
             meta_json = ?,
             claimed_at = ?,
             expires_at = ?
         WHERE lock_kind = ? AND lock_key = ?`,
        JSON.stringify(restoredMeta),
        restoredClaimedAt,
        Math.floor(Number(restoreCooldown.expiresAt)),
        kind,
        key,
      );
      return true;
    }
    runStmt(txDb, 'DELETE FROM in_flight_locks WHERE lock_kind = ? AND lock_key = ?', kind, key);
    return true;
  });
}

export function claimCompletionSyncLocksInDb(
  db,
  {
    keys = [],
    threadId = '',
    stepIndex = -1,
    bodyHash = '',
    ownerPid = process.pid,
    claimToken = '',
    nowMs = Date.now(),
    ttlMs = 30_000,
    pidGraceMs = 2000,
    isPidAliveFn = defaultIsPidAlive,
  },
) {
  const cleanKeys = [...new Set(keys.map((k) => String(k || '').trim()).filter(Boolean))];
  if (cleanKeys.length === 0) return { claimed: true, keys: [], claimToken };
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = nowMs + Math.max(1000, Number(ttlMs) || 30_000);
  return runInWriteTransaction(db, (txDb) => {
    for (const key of cleanKeys) {
      const existing = queryOne(
        txDb,
        "SELECT * FROM in_flight_locks WHERE lock_kind = 'sync_claim' AND lock_key = ?",
        key,
      );
      if (
        existing &&
        !isInFlightLockReclaimable(existing, {
          nowMs,
          pidGraceMs,
          isPidAliveFn,
          reclaimSyncedOnDeadPid: false,
        })
      ) {
        return {
          claimed: false,
          conflictKey: key,
          reason: existing.state === 'synced' ? 'already_synced' : 'already_claimed',
          existing,
        };
      }
    }
    const metaJson = JSON.stringify({
      threadId: String(threadId || ''),
      stepIndex: Number(stepIndex),
      bodyHash: String(bodyHash || ''),
      updatedAt: nowIso,
    });
    for (const key of cleanKeys) {
      runStmt(
        txDb,
        `INSERT INTO in_flight_locks (
           lock_kind, lock_key, owner_pid, claim_token, state, meta_json, claimed_at, expires_at
         ) VALUES ('sync_claim', ?, ?, ?, 'active', ?, ?, ?)
         ON CONFLICT(lock_kind, lock_key) DO UPDATE SET
           owner_pid = excluded.owner_pid,
           claim_token = excluded.claim_token,
           state = 'active',
           meta_json = excluded.meta_json,
           claimed_at = excluded.claimed_at,
           expires_at = excluded.expires_at`,
        key,
        Math.max(0, Math.floor(Number(ownerPid) || 0)),
        String(claimToken || ''),
        metaJson,
        nowIso,
        expiresAt,
      );
    }
    return {
      claimed: true,
      keys: cleanKeys,
      claimToken: String(claimToken || ''),
      claimedAt: nowIso,
      expiresAt,
    };
  });
}

export function markCompletionSyncLocksSyncedInDb(
  db,
  {
    keys = [],
    claimToken = '',
    threadId = '',
    stepIndex = -1,
    bodyHash = '',
    nowMs = Date.now(),
    ttlMs = 30_000,
  },
) {
  const cleanKeys = [...new Set(keys.map((k) => String(k || '').trim()).filter(Boolean))];
  if (cleanKeys.length === 0) return 0;
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = nowMs + Math.max(1000, Number(ttlMs) || 30_000);
  const metaJson = JSON.stringify({
    threadId: String(threadId || ''),
    stepIndex: Number(stepIndex),
    bodyHash: String(bodyHash || ''),
    syncedAt: nowIso,
    updatedAt: nowIso,
  });
  return runInWriteTransaction(db, (txDb) => {
    let updated = 0;
    for (const key of cleanKeys) {
      runStmt(
        txDb,
        `INSERT INTO in_flight_locks (
           lock_kind, lock_key, owner_pid, claim_token, state, meta_json, claimed_at, expires_at
         ) VALUES ('sync_claim', ?, ?, ?, 'synced', ?, ?, ?)
         ON CONFLICT(lock_kind, lock_key) DO UPDATE SET
           state = 'synced',
           meta_json = excluded.meta_json,
           expires_at = excluded.expires_at`,
        key,
        process.pid,
        String(claimToken || ''),
        metaJson,
        nowIso,
        expiresAt,
      );
      updated += 1;
    }
    return updated;
  });
}

export function releaseCompletionSyncLocksInDb(
  db,
  { keys = [], claimToken = '', states = ['active'] } = {},
) {
  const cleanKeys = [...new Set(keys.map((k) => String(k || '').trim()).filter(Boolean))];
  if (cleanKeys.length === 0) return 0;
  const allowedStates = new Set(Array.isArray(states) && states.length > 0 ? states : ['active']);
  return runInWriteTransaction(db, (txDb) => {
    let deleted = 0;
    for (const key of cleanKeys) {
      const existing = queryOne(
        txDb,
        "SELECT state, claim_token FROM in_flight_locks WHERE lock_kind = 'sync_claim' AND lock_key = ?",
        key,
      );
      if (!existing) continue;
      if (!allowedStates.has(existing.state)) continue;
      if (claimToken && existing.claim_token && existing.claim_token !== claimToken) continue;
      const info = runStmt(
        txDb,
        "DELETE FROM in_flight_locks WHERE lock_kind = 'sync_claim' AND lock_key = ?",
        key,
      );
      deleted += Number(info?.changes || 0);
    }
    return deleted;
  });
}

export function queryCompletionSyncLocksByThread(db, threadId) {
  const tid = String(threadId || '').trim();
  if (!tid) return [];
  return queryAll(
    db,
    "SELECT * FROM in_flight_locks WHERE lock_kind = 'sync_claim' AND lock_key >= ? AND lock_key < ? ORDER BY lock_key ASC",
    `${tid}:`,
    `${tid};`,
  );
}

export function hasActiveSyncClaimInDb(
  db,
  threadId,
  { nowMs = Date.now(), pidGraceMs = 2000, isPidAliveFn = defaultIsPidAlive } = {},
) {
  const tid = String(threadId || '').trim();
  if (!tid) return false;
  const rows = queryAll(
    db,
    "SELECT lock_key, owner_pid, state, claimed_at, expires_at FROM in_flight_locks WHERE lock_kind = 'sync_claim' AND lock_key >= ? AND lock_key < ?",
    `${tid}:`,
    `${tid};`,
  );
  for (const row of rows) {
    if (row.state !== 'active') continue;
    if (
      !isInFlightLockReclaimable(row, {
        nowMs,
        pidGraceMs,
        isPidAliveFn,
        reclaimSyncedOnDeadPid: false,
      })
    ) {
      return true;
    }
  }
  return false;
}

function isSyncClaimActiveForPrune(
  row,
  { nowMs = Date.now(), isPidAliveFn = defaultIsPidAlive, protectSamePid = false } = {},
) {
  if (!row || row.state === 'released') return false;
  const expiresAt = Number(row.expires_at) || 0;
  if (expiresAt <= nowMs) return false;
  const ownerPid = Number(row.owner_pid) || 0;
  if (ownerPid > 0) {
    if (ownerPid === process.pid) {
      return Boolean(protectSamePid);
    }
    return isPidAliveFn(ownerPid);
  }
  // Protect corrupt / unknown-PID entries within expiry TTL just like legacy unparseable claims
  return true;
}

export function pruneSyncClaimsInDb(
  db,
  {
    threadId = '',
    nowMs = Date.now(),
    maxAgeMs = 7 * 24 * 60 * 60 * 1000,
    isPidAliveFn = defaultIsPidAlive,
    deleteAllForThread = false,
  } = {},
) {
  const tid = String(threadId || '').trim();
  const effectiveNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const effectiveMaxAgeMs =
    Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) > 0
      ? Number(maxAgeMs)
      : 7 * 24 * 60 * 60 * 1000;

  return runInWriteTransaction(db, (txDb) => {
    if (tid && deleteAllForThread) {
      const info = runStmt(
        txDb,
        "DELETE FROM in_flight_locks WHERE lock_kind = 'sync_claim' AND lock_key >= ? AND lock_key < ?",
        `${tid}:`,
        `${tid};`,
      );
      const removed = Number(info?.changes || 0);
      return { pruned: removed, scanned: removed };
    }
    if (tid) {
      const rows = queryAll(
        txDb,
        "SELECT lock_key, owner_pid, state, claimed_at, expires_at FROM in_flight_locks WHERE lock_kind = 'sync_claim' AND lock_key >= ? AND lock_key < ?",
        `${tid}:`,
        `${tid};`,
      );
      let pruned = 0;
      for (const row of rows) {
        if (isSyncClaimActiveForPrune(row, { nowMs: effectiveNow, isPidAliveFn })) continue;
        const info = runStmt(
          txDb,
          "DELETE FROM in_flight_locks WHERE lock_kind = 'sync_claim' AND lock_key = ?",
          row.lock_key,
        );
        pruned += Number(info?.changes || 0);
      }
      return { pruned, scanned: rows.length };
    }

    const rows = queryAll(
      txDb,
      "SELECT lock_key, owner_pid, state, meta_json, claimed_at, expires_at FROM in_flight_locks WHERE lock_kind = 'sync_claim'",
    );
    if (rows.length === 0) {
      return { pruned: 0, scanned: 0 };
    }
    const parsedRows = rows.map((row) => {
      const meta = safeJsonParse(row.meta_json, {});
      let ownerTid = String(meta?.threadId || '').trim();
      if (!ownerTid) {
        const idx = String(row.lock_key || '').indexOf(':');
        if (idx > 0) ownerTid = String(row.lock_key).slice(0, idx);
      }
      return { row, ownerTid };
    });
    const candidateTids = [...new Set(parsedRows.map((x) => x.ownerTid).filter(Boolean))];
    const archivedSet = new Set(
      candidateTids.length > 0
        ? queryAll(
            txDb,
            `SELECT thread_id FROM threads WHERE archived = 1 AND thread_id IN (${candidateTids.map(() => '?').join(', ')})`,
            ...candidateTids,
          ).map((r) => r.thread_id)
        : [],
    );
    let pruned = 0;
    for (const { row, ownerTid } of parsedRows) {
      const isArchivedOwner = Boolean(ownerTid && archivedSet.has(ownerTid));
      const claimedAtMs = Date.parse(String(row.claimed_at || ''));
      const ageMs = Number.isFinite(claimedAtMs) ? effectiveNow - claimedAtMs : 0;
      const isExpiredAge = Number.isFinite(ageMs) && ageMs > effectiveMaxAgeMs;
      if (!isArchivedOwner && !isExpiredAge && Number(row.expires_at || 0) > effectiveNow) {
        continue;
      }
      if (isSyncClaimActiveForPrune(row, { nowMs: effectiveNow, isPidAliveFn })) {
        continue;
      }
      const info = runStmt(
        txDb,
        "DELETE FROM in_flight_locks WHERE lock_kind = 'sync_claim' AND lock_key = ?",
        row.lock_key,
      );
      pruned += Number(info?.changes || 0);
    }
    return { pruned, scanned: rows.length };
  });
}

// ---------- Fine-grained External Codex Archives ----------

export function queryExternalArchivesByIds(db, scopeKey, sessionIdLowers = []) {
  const cleanScope = String(scopeKey || '').trim();
  const ids = [...new Set(
    (Array.isArray(sessionIdLowers) ? sessionIdLowers : [])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  )];
  if (!cleanScope || ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(', ');
  return queryAll(
    db,
    `SELECT * FROM external_codex_archives WHERE scope_key = ? AND session_id_lower IN (${placeholders})`,
    cleanScope,
    ...ids,
  );
}

export function countExternalCodexArchivesByScope(db, scopeKey, { excludeSessionIds = [] } = {}) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return 0;
  const excluded = [...new Set(
    (Array.isArray(excludeSessionIds) ? excludeSessionIds : [...(excludeSessionIds || [])])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  )];
  if (excluded.length === 0) {
    const row = queryOne(
      db,
      'SELECT COUNT(*) AS cnt FROM external_codex_archives WHERE scope_key = ?',
      cleanScope,
    );
    return Number(row?.cnt || 0);
  }
  const placeholders = excluded.map(() => '?').join(', ');
  const row = queryOne(
    db,
    `SELECT COUNT(*) AS cnt FROM external_codex_archives WHERE scope_key = ? AND session_id_lower NOT IN (${placeholders})`,
    cleanScope,
    ...excluded,
  );
  return Number(row?.cnt || 0);
}

export function upsertExternalCodexArchivesInDb(db, entries = []) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && e.scopeKey && e.record?.sessionId) : [];
  if (list.length === 0) return 0;
  return runInWriteTransaction(db, (txDb) => {
    let written = 0;
    for (const item of list) {
      const scopeKey = String(item.scopeKey || '').trim();
      const rec = item.record;
      const sidLower = String(item.sessionIdLower || rec.sessionId || '').trim().toLowerCase();
      if (!scopeKey || !sidLower || UNSAFE_OBJECT_KEYS.has(scopeKey) || UNSAFE_OBJECT_KEYS.has(sidLower)) {
        continue;
      }
      runStmt(
        txDb,
        `INSERT INTO external_codex_archives (
           scope_key, session_id_lower, session_id, archived_at, title, cwd,
           branch, model, matched_via, created_at, updated_at, file_size, resume_command
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key, session_id_lower) DO UPDATE SET
           session_id = excluded.session_id,
           archived_at = excluded.archived_at,
           title = excluded.title,
           cwd = excluded.cwd,
           branch = excluded.branch,
           model = excluded.model,
           matched_via = excluded.matched_via,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           file_size = excluded.file_size,
           resume_command = excluded.resume_command`,
        scopeKey,
        sidLower,
        String(rec.sessionId || ''),
        String(rec.archivedAt || ''),
        String(rec.title || ''),
        String(rec.cwd || ''),
        String(rec.branch || ''),
        String(rec.model || ''),
        rec.matchedVia === 'worktree' ? 'worktree' : 'repo',
        String(rec.createdAt || ''),
        String(rec.updatedAt || ''),
        Math.max(0, Number(rec.fileSize) || 0),
        String(rec.resumeCommand || `codex resume ${rec.sessionId}`),
      );
      written += 1;
    }
    return written;
  });
}

export function deleteExternalCodexArchivesInDb(db, targets = []) {
  const items = Array.isArray(targets) ? targets : [targets];
  const pairs = [];
  for (const t of items) {
    if (!t || typeof t !== 'object') continue;
    const scopeKey = String(t.scopeKey || '').trim();
    if (!scopeKey) continue;
    if (Array.isArray(t.sessionIdLowers)) {
      for (const s of t.sessionIdLowers) {
        const sl = String(s || '').trim().toLowerCase();
        if (sl) pairs.push({ scopeKey, sidLower: sl });
      }
    } else if (t.sessionIdLower || t.sessionId) {
      const sl = String(t.sessionIdLower || t.sessionId || '').trim().toLowerCase();
      if (sl) pairs.push({ scopeKey, sidLower: sl });
    }
  }
  if (pairs.length === 0) return 0;
  return runInWriteTransaction(db, (txDb) => {
    let deleted = 0;
    for (const { scopeKey, sidLower } of pairs) {
      const info = runStmt(
        txDb,
        'DELETE FROM external_codex_archives WHERE scope_key = ? AND session_id_lower = ?',
        scopeKey,
        sidLower,
      );
      deleted += Number(info?.changes || 0);
    }
    return deleted;
  });
}

// ---------- Lightweight Index / Scope / Auto-Decision Helpers ----------

export function queryAllThreadPathDescriptors(db) {
  return queryAll(
    db,
    'SELECT thread_id, workspace_key, workspace_path, repo_root, worktree_path, project_id FROM threads',
  );
}

export function hasAnyThreadOrDecisionInScope(db, scopeKey) {
  const cleanScope = String(scopeKey || '').trim();
  if (!cleanScope) return { hasThreads: false, hasDecisions: false };
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const tWhere = buildScopeWhereIn('workspace_key', variants);
  const thrHit = queryOne(
    db,
    `SELECT 1 AS hit FROM threads WHERE ${tWhere.clause} LIMIT 1`,
    ...tWhere.params,
  );
  const decHit = queryOne(
    db,
    `SELECT 1 AS hit FROM decisions WHERE ${tWhere.clause} LIMIT 1`,
    ...tWhere.params,
  );
  return {
    hasThreads: Boolean(thrHit),
    hasDecisions: Boolean(decHit),
  };
}

export function hasScopeProjectIdConflictInDb(db, scopeKey, expectedProjectId) {
  const cleanScope = String(scopeKey || '').trim();
  const cleanProjId = String(expectedProjectId || '').trim();
  if (!cleanScope || !cleanProjId || cleanProjId === 'outside-of-project') return false;
  const variants = resolveScopeKeyVariants(db, cleanScope);
  const cWhere = buildScopeWhereIn('scope_key', variants);
  const coordConflict = queryOne(
    db,
    `SELECT 1 AS hit FROM coordinators WHERE ${cWhere.clause} AND project_id != '' AND project_id != 'outside-of-project' AND project_id != ? LIMIT 1`,
    ...cWhere.params,
    cleanProjId,
  );
  if (coordConflict) return true;
  const wWhere = buildScopeWhereIn('workspace_key', variants);
  const thrConflict = queryOne(
    db,
    `SELECT 1 AS hit FROM threads WHERE ${wWhere.clause} AND project_id != '' AND project_id != 'outside-of-project' AND project_id != ? LIMIT 1`,
    ...wWhere.params,
    cleanProjId,
  );
  if (thrConflict) return true;
  const decConflict = queryOne(
    db,
    `SELECT 1 AS hit FROM decisions WHERE ${wWhere.clause} AND project_id != '' AND project_id != 'outside-of-project' AND project_id != ? LIMIT 1`,
    ...wWhere.params,
    cleanProjId,
  );
  return Boolean(decConflict);
}

export function queryDistinctScopesByProjectIdInDb(db, projectId) {
  const pid = String(projectId || '').trim();
  if (!pid || pid === 'outside-of-project') return [];
  const rows = queryAll(
    db,
    `SELECT DISTINCT workspace_key FROM threads WHERE project_id = ? AND workspace_key != ''
     UNION
     SELECT DISTINCT workspace_key FROM tasks WHERE project_id = ? AND workspace_key != ''`,
    pid,
    pid,
  );
  return rows.map((r) => String(r.workspace_key || '')).filter(Boolean);
}

export function hasThreadWithLocalSeqGloballyInDb(db, targetSeq) {
  const seqNum = Math.floor(Number(targetSeq) || 0);
  if (seqNum <= 0) return false;
  const bySeq = queryOne(db, 'SELECT 1 AS hit FROM threads WHERE project_seq = ? LIMIT 1', seqNum);
  if (bySeq) return true;
  const padded = `thr-${String(seqNum).padStart(3, '0')}`;
  const unpadded = `thr-${seqNum}`;
  const hashId = `#${seqNum}`;
  const byLocal = queryOne(
    db,
    'SELECT 1 AS hit FROM threads WHERE lower(local_id) IN (?, ?, ?) LIMIT 1',
    padded.toLowerCase(),
    unpadded.toLowerCase(),
    hashId.toLowerCase(),
  );
  return Boolean(byLocal);
}

export function queryInFlightAutoDecisions(db, lockKeys = null) {
  let rows;
  if (Array.isArray(lockKeys)) {
    const cleanKeys = [...new Set(lockKeys.map((k) => String(k || '').trim()).filter(Boolean))];
    if (cleanKeys.length === 0) return {};
    const placeholders = cleanKeys.map(() => '?').join(', ');
    rows = queryAll(
      db,
      `SELECT lock_key, owner_pid, claim_token, state, meta_json, claimed_at
       FROM in_flight_locks
       WHERE lock_kind = 'auto_decision' AND lock_key IN (${placeholders})`,
      ...cleanKeys,
    );
  } else {
    rows = queryAll(
      db,
      "SELECT lock_key, owner_pid, claim_token, state, meta_json, claimed_at FROM in_flight_locks WHERE lock_kind = 'auto_decision'",
    );
  }
  const out = {};
  for (const lr of rows) {
    const meta = parseJsonObject(lr.meta_json);
    const hasMetaUpdated = 'updatedAt' in meta;
    out[lr.lock_key] = {
      state: lr.state,
      token: lr.claim_token,
      claimedAt: lr.claimed_at,
      updatedAt: hasMetaUpdated ? String(meta.updatedAt || '') : lr.claimed_at,
    };
  }
  return out;
}

export function normalizeLegacyRegistryHelpers() {
  return { cloneTasksMap, normalizeTaskRecord, normalizeTaskSeqsMap };
}

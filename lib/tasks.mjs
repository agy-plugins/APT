import { createHash } from 'node:crypto';
import { isAbsolute, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  allocateAndCreateTaskWithLinksInDb,
  hasAnyThreadOrDecisionInScope,
  linkThreadsToTaskInDb,
  openStoreDb,
  queryActiveThreadsByScope,
  queryArchivedLinkedThreadsForActiveTasks,
  queryArchivedTasksCountByScope,
  queryCoordinatorByConversationId,
  queryCoordinatorByProjectId,
  queryCoordinatorByScope,
  queryDistinctScopesByProjectIdInDb,
  queryTaskByRefInScope,
  queryTasksByKeys,
  queryTasksByScope,
  queryThreadByConversationId,
  queryThreadById,
  runInWriteTransaction,
  unlinkThreadsFromTaskInDb,
  upsertTaskInDb,
} from './db.mjs';

export const TASK_STATUSES = new Set(['active', 'blocked', 'completed', 'archived']);
export const TASK_CREATE_STATUSES = new Set(['active', 'blocked']);
export const TASK_ACTION_SET = new Set([
  'task_create',
  'task_update',
  'task_complete',
  'task_archive',
  'task_reopen',
  'task_link_thread',
  'task_unlink_thread',
]);
const TASK_ACTION_ALIAS_MAP = {
  task_create: 'task_create',
  create: 'task_create',
  task_update: 'task_update',
  update: 'task_update',
  task_complete: 'task_complete',
  complete: 'task_complete',
  task_archive: 'task_archive',
  archive: 'task_archive',
  task_reopen: 'task_reopen',
  reopen: 'task_reopen',
  task_link_thread: 'task_link_thread',
  link_thread: 'task_link_thread',
  task_unlink_thread: 'task_unlink_thread',
  unlink_thread: 'task_unlink_thread',
  list: 'task_list',
  task_list: 'task_list',
};
export const TASK_LINK_PRUNE_MS = 7 * 24 * 60 * 60 * 1000;
export const TASK_TITLE_MAX_LEN = 140;
export const TASK_SUMMARY_MAX_LEN = 400;
export const TASK_COMPACT_SUMMARY_MAX_LEN = 200;
export const TASK_ISSUE_REF_MAX_LEN = 200;

const LOCAL_TASK_ID_RE = /^tsk-(\d+)$/i;
const INTERNAL_SCOPED_TASK_KEY_RE = /^pt-[a-f0-9]+-tsk-(\d+)(?:-(\d+))?$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ISSUE_HASH_RE = /^#\d{1,12}$/;
const ISSUE_REPO_HASH_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}#\d{1,12}$/;
const ISSUE_SHORT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:#\d{1,12})?$/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

const TASK_STATUS_PRIORITY = {
  active: 0,
  blocked: 1,
  completed: 2,
  archived: 3,
};

const TASK_SORT_ORDER = {
  active: 0,
  blocked: 1,
  completed: 2,
  archived: 3,
};

function parsePositiveSeq(val) {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function parseBooleanParam(val, defaultVal = false) {
  if (val === undefined || val === null || val === '') return defaultVal;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  return defaultVal;
}

export function isFilesystemPathKey(key) {
  const s = String(key || '').trim();
  if (!s || s.startsWith('project:') || s.startsWith('conv:') || s.startsWith('__')) return false;
  return /[\\/]/.test(s) || /^[A-Za-z]:/.test(s);
}

export function uriToPath(uriOrPath) {
  if (!uriOrPath) return '';
  const s = String(uriOrPath).trim();
  if (!/^file:/i.test(s)) return s;
  let stripped = s;
  if (/^file:\/\/localhost(?=\/|$)/i.test(stripped)) {
    stripped = stripped.replace(/^file:\/\/localhost/i, '');
  } else if (/^file:\/\//i.test(stripped)) {
    stripped = stripped.replace(/^file:\/\//i, '');
  } else {
    stripped = stripped.replace(/^file:/i, '');
  }
  if (!stripped) return '';
  let p = stripped;
  try {
    p = decodeURIComponent(stripped);
  } catch {
    p = stripped.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  return normalize(p);
}

export function normalizeKey(p) {
  if (!p) return '__global__';
  const raw = uriToPath(p);
  if (!raw) return '__global__';
  const clean = resolve(raw);
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

export function parseStrictWorkspaceInput(rawInput) {
  if (typeof rawInput !== 'string') return '';
  const s = rawInput.trim();
  if (!s || CONTROL_CHAR_RE.test(s)) return '';
  let decodedPath = s;
  if (/^file:/i.test(s)) {
    if (!/^file:\/\/\/|^file:\/\/localhost\//i.test(s)) {
      return '';
    }
    if (/[?#]/.test(s)) {
      return '';
    }
    if (/%(?![0-9A-Fa-f]{2})/.test(s)) {
      return '';
    }
    try {
      decodedPath = fileURLToPath(s);
    } catch {
      return '';
    }
    if (!decodedPath || CONTROL_CHAR_RE.test(decodedPath)) {
      return '';
    }
  }
  const clean = normalize(decodedPath);
  if (process.platform === 'win32') {
    if (!/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(clean)) {
      return '';
    }
  } else if (!isAbsolute(clean)) {
    return '';
  }
  return clean;
}

export function normalizeScopeKeyForMatch(raw) {
  const s = String(raw || '').trim();
  if (!s || s === '*') return '';
  return isFilesystemPathKey(s) ? normalizeKey(s) : s;
}

export function isSameScopeKey(a, b) {
  const na = normalizeScopeKeyForMatch(a);
  const nb = normalizeScopeKeyForMatch(b);
  return Boolean(na && nb && na === nb);
}

export function normalizeTaskScopeKey(raw) {
  if (typeof raw !== 'string') return '';
  if (CONTROL_CHAR_RE.test(raw)) return '';
  const s = raw.trim();
  if (
    !s ||
    s === '*' ||
    s === '__global__' ||
    s === '__proto__' ||
    s === 'constructor' ||
    s === 'prototype'
  ) {
    return '';
  }
  if (s.startsWith('project:') || s.startsWith('conv:')) {
    const colonIdx = s.indexOf(':');
    return s.slice(colonIdx + 1).trim() ? s : '';
  }
  if (!isFilesystemPathKey(s)) {
    return '';
  }
  const strictPath = parseStrictWorkspaceInput(s);
  if (!strictPath) return '';
  return normalizeKey(strictPath);
}

export function isSameTaskScopeKey(a, b) {
  const na = normalizeTaskScopeKey(a);
  const nb = normalizeTaskScopeKey(b);
  return Boolean(na && nb && na === nb);
}

/**
 * Format a positive project-local task sequence as `tsk-NNN`.
 * @param {number} projectSeq
 * @returns {string}
 */
export function formatLocalTaskId(projectSeq) {
  const n = parsePositiveSeq(projectSeq);
  return n > 0 ? `tsk-${String(n).padStart(3, '0')}` : '';
}

/**
 * Parse a `tsk-NNN` project-local task ID into its numeric sequence, or 0 if invalid.
 * @param {string} raw
 * @returns {number}
 */
export function parseUnifiedLocalTaskSeq(raw) {
  const m = LOCAL_TASK_ID_RE.exec(String(raw || '').trim());
  if (!m) return 0;
  return parsePositiveSeq(m[1]);
}

/**
 * Return true when `raw` matches the `tsk-NNN` project-local task ID format.
 * @param {string} raw
 * @returns {boolean}
 */
export function isUnifiedLocalTaskId(raw) {
  return parseUnifiedLocalTaskSeq(raw) > 0;
}

function extractTaskSeqFromKey(taskKey) {
  const m = INTERNAL_SCOPED_TASK_KEY_RE.exec(String(taskKey || '').trim());
  return m ? parsePositiveSeq(m[1]) : 0;
}

/**
 * Return the canonical project-local display ID (`tsk-NNN`) for a task record.
 * @param {object|null|undefined} task
 * @returns {string}
 */
export function getTaskDisplayId(task) {
  if (!task || typeof task !== 'object') return '';
  const localNum = parseUnifiedLocalTaskSeq(task.localId || task.id);
  if (localNum > 0) return formatLocalTaskId(localNum);
  const seq = parsePositiveSeq(task.projectSeq);
  if (seq > 0) return formatLocalTaskId(seq);
  const keySeq = extractTaskSeqFromKey(task.taskKey);
  if (keySeq > 0) return formatLocalTaskId(keySeq);
  return String(task.localId || task.id || task.taskKey || '').trim();
}

export function isTerminalTaskStatus(status) {
  return status === 'completed' || status === 'archived';
}

export function normalizeTaskStatus(raw, fallback = 'active') {
  const s = String(raw || '').trim().toLowerCase();
  return TASK_STATUSES.has(s) ? s : fallback;
}

/**
 * Return an ISO timestamp guaranteed to sort strictly after `prevIso`.
 * @param {string} prevIso
 * @param {string} [candidateIso]
 * @returns {string}
 */
export function nextIsoAfter(prevIso, candidateIso = new Date().toISOString()) {
  const prev = String(prevIso || '').trim();
  const cand = String(candidateIso || '').trim() || new Date().toISOString();
  if (!prev || cand > prev) return cand;
  const prevMs = Date.parse(prev);
  return Number.isFinite(prevMs) ? new Date(prevMs + 1).toISOString() : `${prev}!`;
}

function sanitizeSingleLineTaskText(raw, maxLen = 0) {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/`+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!maxLen) return cleaned;
  return cleaned.slice(0, maxLen).trim();
}

export function sanitizeTaskTitle(raw, { required = false } = {}) {
  const cleaned = sanitizeSingleLineTaskText(raw, TASK_TITLE_MAX_LEN);
  if (required && !cleaned) {
    throw new Error('`title` is required.');
  }
  return cleaned;
}

export function sanitizeTaskSummary(raw, maxLen = TASK_SUMMARY_MAX_LEN) {
  const cleaned = sanitizeSingleLineTaskText(raw, 0);
  if (!cleaned) return '';
  const cap = Math.max(40, Number(maxLen) || TASK_SUMMARY_MAX_LEN);
  return cleaned.length > cap ? `${cleaned.slice(0, Math.max(1, cap - 3))}...` : cleaned;
}

/**
 * Validate and sanitize an optional issue reference (`#N`, `owner/repo#N`, short key, or `https://` URL).
 * Rejects control characters and unsafe URI schemes such as `javascript:` or `data:`.
 * @param {string|null|undefined} raw
 * @returns {string}
 */
export function sanitizeTaskIssueRef(raw) {
  if (raw === undefined || raw === null) return '';
  const rawStr = String(raw);
  if (CONTROL_CHAR_RE.test(rawStr)) {
    throw new Error('Invalid issueRef: control characters are not allowed.');
  }
  const s = rawStr.trim();
  if (!s) return '';
  if (s.length > TASK_ISSUE_REF_MAX_LEN) {
    throw new Error(`Invalid issueRef: must not exceed ${TASK_ISSUE_REF_MAX_LEN} characters.`);
  }
  if (/^https:\/\//i.test(s)) {
    if (/[\s"'<>`\\]/.test(s)) {
      throw new Error(
        'Invalid issueRef: https:// URL must not contain whitespace, quotes, backticks, angle brackets, or backslashes.',
      );
    }
    let parsed;
    try {
      parsed = new URL(s);
    } catch {
      throw new Error('Invalid issueRef: malformed https:// URL.');
    }
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      throw new Error('Invalid issueRef: https:// URL must specify a valid host.');
    }
    return s;
  }
  if (SCHEME_PREFIX_RE.test(s)) {
    throw new Error(
      'Invalid issueRef: unsafe or unsupported protocol; only https:// URLs, #N, owner/repo#N, or short issue IDs are allowed.',
    );
  }
  if (ISSUE_HASH_RE.test(s) || ISSUE_REPO_HASH_RE.test(s) || ISSUE_SHORT_ID_RE.test(s)) {
    return s;
  }
  throw new Error(
    'Invalid issueRef: expected #N, owner/repo#N, short identifier, or https:// URL.',
  );
}

export function normalizeTaskSeqsMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const normKey = normalizeTaskScopeKey(k);
    const seq = parsePositiveSeq(v);
    if (!normKey || seq <= 0) continue;
    if (!out[normKey] || seq > out[normKey]) {
      out[normKey] = seq;
    }
  }
  return out;
}

export function mergeTaskSeqsMaps(memMap, diskMap) {
  const out = normalizeTaskSeqsMap(memMap);
  const diskNorm = normalizeTaskSeqsMap(diskMap);
  for (const [k, seq] of Object.entries(diskNorm)) {
    if (!out[k] || seq > out[k]) {
      out[k] = seq;
    }
  }
  return out;
}

function buildNormalizedThreadLinks(rawLinks, rawThreadIds, fallbackUpdatedAt = '') {
  const links = {};
  if (rawLinks && typeof rawLinks === 'object' && !Array.isArray(rawLinks)) {
    for (const [tid, entry] of Object.entries(rawLinks)) {
      const cleanTid = String(tid || '').trim();
      if (!cleanTid || !entry || typeof entry !== 'object') continue;
      const state = entry.state === 'unlinked' ? 'unlinked' : entry.state === 'linked' ? 'linked' : '';
      if (!state) continue;
      links[cleanTid] = {
        state,
        updatedAt: String(entry.updatedAt || fallbackUpdatedAt || '').trim(),
      };
    }
  }
  const orderedIds = Array.isArray(rawThreadIds) ? rawThreadIds : [];
  for (const rawTid of orderedIds) {
    const tid = String(rawTid || '').trim();
    if (!tid) continue;
    if (!links[tid]) {
      links[tid] = {
        state: 'linked',
        updatedAt: String(fallbackUpdatedAt || '').trim(),
      };
    }
  }
  return links;
}

function pruneExpiredThreadLinks(links, nowMs = Date.now()) {
  const out = {};
  for (const [tid, entry] of Object.entries(links || {})) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.state === 'unlinked') {
      const tsMs = Date.parse(String(entry.updatedAt || ''));
      if (!Number.isFinite(tsMs) || nowMs - tsMs > TASK_LINK_PRUNE_MS) {
        continue;
      }
    }
    out[tid] = { state: entry.state, updatedAt: String(entry.updatedAt || '') };
  }
  return out;
}

function rebuildOrderedThreadIds(links, ...orderCandidates) {
  const seen = new Set();
  const threadIds = [];
  for (const list of orderCandidates) {
    if (!Array.isArray(list)) continue;
    for (const rawTid of list) {
      const tid = String(rawTid || '').trim();
      if (!tid || seen.has(tid)) continue;
      if (links[tid]?.state === 'linked') {
        seen.add(tid);
        threadIds.push(tid);
      }
    }
  }
  for (const [tid, entry] of Object.entries(links || {})) {
    if (seen.has(tid) || entry?.state !== 'linked') continue;
    seen.add(tid);
    threadIds.push(tid);
  }
  return threadIds;
}

function getTaskStatusTimestamp(task) {
  if (!task || typeof task !== 'object') return '';
  if (task.statusUpdatedAt) return String(task.statusUpdatedAt);
  const status = normalizeTaskStatus(task.status);
  if (isTerminalTaskStatus(status)) {
    return String(task.archivedAt || task.completedAt || task.updatedAt || task.createdAt || '');
  }
  return String(task.createdAt || '');
}

/**
 * Normalize and clone a task record, optionally pruning expired `unlinked` tombstones.
 * @param {object} task
 * @param {{ nowMs?: number, pruneExpired?: boolean }} [opts]
 * @returns {object|null}
 */
export function normalizeTaskRecord(task, { nowMs = Date.now(), pruneExpired = false } = {}) {
  if (!task || typeof task !== 'object') return null;
  const taskKey = String(task.taskKey || '').trim();
  if (!taskKey) return null;
  const seq =
    parsePositiveSeq(task.projectSeq) ||
    parseUnifiedLocalTaskSeq(task.localId || task.id) ||
    extractTaskSeqFromKey(taskKey);
  const localId =
    (parseUnifiedLocalTaskSeq(task.localId || task.id) > 0
      ? formatLocalTaskId(parseUnifiedLocalTaskSeq(task.localId || task.id))
      : formatLocalTaskId(seq)) || String(task.localId || task.id || taskKey).trim();
  const status = normalizeTaskStatus(task.status, 'active');
  const createdAt = String(task.createdAt || task.updatedAt || '').trim();
  const updatedAt = String(task.updatedAt || createdAt || '').trim();
  const statusUpdatedAt = String(task.statusUpdatedAt || updatedAt || createdAt || '').trim();
  const rawLinks = buildNormalizedThreadLinks(task.threadLinks, task.threadIds, updatedAt || createdAt);
  const threadLinks = pruneExpired ? pruneExpiredThreadLinks(rawLinks, nowMs) : rawLinks;
  const threadIds = rebuildOrderedThreadIds(threadLinks, task.threadIds);

  return {
    taskKey,
    id: localId,
    localId,
    projectSeq: seq,
    workspaceKey: normalizeTaskScopeKey(task.workspaceKey) || String(task.workspaceKey || '').trim(),
    projectId:
      task.projectId && task.projectId !== 'outside-of-project'
        ? String(task.projectId).trim()
        : '',
    coordinatorId: String(task.coordinatorId || '').trim(),
    title: sanitizeSingleLineTaskText(task.title, TASK_TITLE_MAX_LEN),
    status,
    issueRef: String(task.issueRef || '')
      .replace(/[\x00-\x1f\x7f"'<>`\\]+/g, ' ')
      .replace(/\s+/g, '')
      .trim()
      .slice(0, TASK_ISSUE_REF_MAX_LEN),
    summary: sanitizeSingleLineTaskText(task.summary, TASK_SUMMARY_MAX_LEN),
    threadIds,
    threadLinks,
    createdAt,
    updatedAt,
    statusUpdatedAt,
    completedAt: status === 'completed' || status === 'archived' ? String(task.completedAt || '') : '',
    archivedAt: status === 'archived' ? String(task.archivedAt || '') : '',
  };
}

export function cloneTaskRecord(task) {
  if (!task || typeof task !== 'object') return null;
  const clonedLinks = {};
  if (task.threadLinks && typeof task.threadLinks === 'object' && !Array.isArray(task.threadLinks)) {
    for (const [tid, entry] of Object.entries(task.threadLinks)) {
      if (!entry || typeof entry !== 'object') continue;
      clonedLinks[tid] = { ...entry };
    }
  }
  return {
    ...task,
    threadIds: Array.isArray(task.threadIds) ? [...task.threadIds] : [],
    threadLinks: clonedLinks,
  };
}

export function cloneTasksMap(tasksMap) {
  const out = {};
  if (!tasksMap || typeof tasksMap !== 'object' || Array.isArray(tasksMap)) return out;
  for (const [k, v] of Object.entries(tasksMap)) {
    const cloned = cloneTaskRecord(v);
    if (cloned) out[k] = cloned;
  }
  return out;
}

function mergeSingleTaskRecord(memRaw, diskRaw, { nowMs = Date.now(), coordinators = null } = {}) {
  const memTask = normalizeTaskRecord(memRaw, { nowMs, pruneExpired: false });
  const diskTask = normalizeTaskRecord(diskRaw, { nowMs, pruneExpired: false });
  if (!memTask) return diskTask ? normalizeTaskRecord(diskTask, { nowMs, pruneExpired: true }) : null;
  if (!diskTask) return normalizeTaskRecord(memTask, { nowMs, pruneExpired: true });

  const memUpdated = String(memTask.updatedAt || memTask.createdAt || '');
  const diskUpdated = String(diskTask.updatedAt || diskTask.createdAt || '');
  const diskMetaWins = diskUpdated > memUpdated;
  const metaWinner = diskMetaWins ? diskTask : memTask;
  const metaLoser = diskMetaWins ? memTask : diskTask;

  const memStatusTs = getTaskStatusTimestamp(memTask);
  const diskStatusTs = getTaskStatusTimestamp(diskTask);
  let statusWinner;
  if (diskStatusTs > memStatusTs) {
    statusWinner = diskTask;
  } else if (memStatusTs > diskStatusTs) {
    statusWinner = memTask;
  } else {
    statusWinner =
      (TASK_STATUS_PRIORITY[diskTask.status] || 0) >= (TASK_STATUS_PRIORITY[memTask.status] || 0)
        ? diskTask
        : memTask;
  }

  const finalStatus = statusWinner.status;
  const finalStatusUpdatedAt =
    statusWinner.statusUpdatedAt ||
    (diskStatusTs >= memStatusTs ? diskStatusTs : memStatusTs) ||
    metaWinner.updatedAt;
  const newerCompletedAt =
    String(diskTask.completedAt || '') > String(memTask.completedAt || '')
      ? String(diskTask.completedAt || '')
      : String(memTask.completedAt || '');
  const finalCompletedAt =
    finalStatus === 'completed'
      ? statusWinner.completedAt || finalStatusUpdatedAt
      : finalStatus === 'archived'
        ? statusWinner.completedAt || newerCompletedAt
        : '';
  const finalArchivedAt =
    finalStatus === 'archived' ? statusWinner.archivedAt || finalStatusUpdatedAt : '';

  const mergedLinksRaw = {};
  const allTids = new Set([
    ...Object.keys(diskTask.threadLinks || {}),
    ...Object.keys(memTask.threadLinks || {}),
  ]);
  for (const tid of allTids) {
    const dEntry = diskTask.threadLinks?.[tid];
    const mEntry = memTask.threadLinks?.[tid];
    if (!dEntry) {
      mergedLinksRaw[tid] = { ...mEntry };
    } else if (!mEntry) {
      mergedLinksRaw[tid] = { ...dEntry };
    } else {
      const dTs = String(dEntry.updatedAt || '');
      const mTs = String(mEntry.updatedAt || '');
      if (dTs > mTs) {
        mergedLinksRaw[tid] = { ...dEntry };
      } else if (mTs > dTs) {
        mergedLinksRaw[tid] = { ...mEntry };
      } else {
        mergedLinksRaw[tid] =
          dEntry.state === 'unlinked' ? { ...dEntry } : mEntry.state === 'unlinked' ? { ...mEntry } : { ...mEntry };
      }
    }
  }
  const mergedLinks = pruneExpiredThreadLinks(mergedLinksRaw, nowMs);
  const mergedThreadIds = rebuildOrderedThreadIds(
    mergedLinks,
    metaWinner.threadIds,
    metaLoser.threadIds,
  );

  const scopeKey = metaWinner.workspaceKey || metaLoser.workspaceKey;
  let coordinatorId = metaWinner.coordinatorId || metaLoser.coordinatorId || '';
  if (finalStatus !== 'archived' && coordinators && scopeKey) {
    const scopeCoord =
      coordinators[scopeKey] ||
      Object.values(coordinators).find((c) => c && isSameTaskScopeKey(c.key, scopeKey)) ||
      null;
    if (
      scopeCoord?.conversationId &&
      Array.isArray(scopeCoord.retiredCoordinatorIds) &&
      scopeCoord.retiredCoordinatorIds.includes(coordinatorId)
    ) {
      coordinatorId = scopeCoord.conversationId;
    }
  }

  const createdAt =
    memTask.createdAt && diskTask.createdAt
      ? memTask.createdAt <= diskTask.createdAt
        ? memTask.createdAt
        : diskTask.createdAt
      : memTask.createdAt || diskTask.createdAt;
  const maxUpdatedAt =
    [memUpdated, diskUpdated, finalStatusUpdatedAt].sort().pop() || metaWinner.updatedAt;

  return {
    taskKey: metaWinner.taskKey,
    id: metaWinner.localId || metaLoser.localId,
    localId: metaWinner.localId || metaLoser.localId,
    projectSeq: metaWinner.projectSeq || metaLoser.projectSeq,
    workspaceKey: scopeKey,
    projectId: metaWinner.projectId || metaLoser.projectId || '',
    coordinatorId,
    title: metaWinner.title || metaLoser.title,
    status: finalStatus,
    issueRef: metaWinner.issueRef,
    summary: metaWinner.summary,
    threadIds: mergedThreadIds,
    threadLinks: mergedLinks,
    createdAt,
    updatedAt: maxUpdatedAt,
    statusUpdatedAt: finalStatusUpdatedAt,
    completedAt: finalCompletedAt,
    archivedAt: finalArchivedAt,
  };
}

/**
 * Merge memory and disk `tasks` maps with status monotonicity and `threadLinks` tombstone reconciliation.
 * @param {object} memMap
 * @param {object} diskMap
 * @param {{ nowMs?: number, coordinators?: object }} [opts]
 * @returns {object}
 */
export function mergeTasksMaps(memMap, diskMap, { nowMs = Date.now(), coordinators = null } = {}) {
  const out = {};
  const m = memMap && typeof memMap === 'object' && !Array.isArray(memMap) ? memMap : {};
  const d = diskMap && typeof diskMap === 'object' && !Array.isArray(diskMap) ? diskMap : {};
  const allKeys = new Set([...Object.keys(d), ...Object.keys(m)]);
  for (const tk of allKeys) {
    const merged = mergeSingleTaskRecord(m[tk], d[tk], { nowMs, coordinators });
    if (merged) out[tk] = merged;
  }
  return out;
}

/**
 * Monotonically reconcile `taskId` and `taskLinkUpdatedAt` on a thread record during `saveRegistry()`.
 * Prevents stale snapshots from resurrecting an old `taskId` over a newer `""` unlink state.
 * @param {object} memT
 * @param {object} diskT
 */
export function mergeThreadTaskLinkFields(memT, diskT) {
  if (!memT || !diskT) return;
  const diskAt = String(diskT.taskLinkUpdatedAt || '');
  const memAt = String(memT.taskLinkUpdatedAt || '');
  const diskTaskId = String(diskT.taskId || '').trim();
  const memTaskId = String(memT.taskId || '').trim();

  if (diskAt > memAt) {
    if (diskTaskId) {
      memT.taskId = diskTaskId;
    } else if ('taskId' in memT || 'taskId' in diskT) {
      memT.taskId = '';
    }
    memT.taskLinkUpdatedAt = diskAt;
  } else if (diskAt === memAt) {
    if (!diskAt && !memTaskId && diskTaskId) {
      memT.taskId = diskTaskId;
    } else if (diskAt && memTaskId !== diskTaskId && !diskTaskId) {
      memT.taskId = '';
    }
  }
}

/**
 * Bidirectionally converge `threads[*].taskId` and `tasks[*].threadLinks` / `threadIds` after merging
 * concurrent registry writes. Preserves the strict `1 Task : N Threads` unique ownership invariant.
 * @param {object} reg
 * @param {{ nowMs?: number }} [opts]
 */
export function reconcileThreadTaskLinksInRegistry(reg, { nowMs = Date.now() } = {}) {
  if (!reg || typeof reg !== 'object' || !reg.tasks || !reg.threads) return;
  const tasks = reg.tasks;
  const threads = reg.threads;

  // Pass 1: if a thread's current task already holds a strictly newer unlink tombstone, honor it
  for (const thread of Object.values(threads)) {
    if (!thread || typeof thread !== 'object') continue;
    const tid = String(thread.threadId || '').trim();
    const ownerKey = String(thread.taskId || '').trim();
    if (!tid || !ownerKey) continue;
    const ownerTask = tasks[ownerKey];
    if (!ownerTask || typeof ownerTask !== 'object') continue;
    if (
      thread.workspaceKey &&
      ownerTask.workspaceKey &&
      !isSameScopeKey(thread.workspaceKey, ownerTask.workspaceKey)
    ) {
      continue;
    }
    const ownerLink = ownerTask.threadLinks?.[tid];
    const threadTs = String(thread.taskLinkUpdatedAt || '').trim();
    if (ownerLink?.state === 'unlinked' && String(ownerLink.updatedAt || '') > threadTs) {
      thread.taskId = '';
      thread.taskLinkUpdatedAt = String(ownerLink.updatedAt || '');
    }
  }

  // Pass 2: demote older `linked` entries in sibling same-scope tasks when `thread.taskId` has newer state
  for (const thread of Object.values(threads)) {
    if (!thread || typeof thread !== 'object') continue;
    const tid = String(thread.threadId || '').trim();
    if (!tid) continue;
    const ownerKey = String(thread.taskId || '').trim();
    const threadTs = String(thread.taskLinkUpdatedAt || '').trim();
    if (!threadTs) continue;

    for (const task of Object.values(tasks)) {
      if (!task || typeof task !== 'object' || task.taskKey === ownerKey) continue;
      if (
        thread.workspaceKey &&
        task.workspaceKey &&
        !isSameScopeKey(thread.workspaceKey, task.workspaceKey)
      ) {
        continue;
      }
      const hasLinksObj =
        task.threadLinks && typeof task.threadLinks === 'object' && !Array.isArray(task.threadLinks);
      const linkEntry = hasLinksObj ? task.threadLinks[tid] : null;
      const inThreadIds = Array.isArray(task.threadIds) && task.threadIds.includes(tid);
      const isClaimedLinked = linkEntry ? linkEntry.state === 'linked' : inThreadIds;
      if (!isClaimedLinked) continue;

      const linkTs = String(linkEntry?.updatedAt || '').trim();
      if (!linkTs || threadTs > linkTs) {
        if (!hasLinksObj) task.threadLinks = {};
        task.threadLinks[tid] = { state: 'unlinked', updatedAt: threadTs };
        task.threadLinks = pruneExpiredThreadLinks(task.threadLinks, nowMs);
        task.threadIds = rebuildOrderedThreadIds(task.threadLinks, task.threadIds);
        if (!task.updatedAt || threadTs > String(task.updatedAt || '')) {
          task.updatedAt = threadTs;
        }
      }
    }
  }
}

function computeScopeMaxExistingTaskSeq(reg, workspaceKey) {
  const normScope = normalizeTaskScopeKey(workspaceKey);
  if (!normScope || !reg?.tasks || typeof reg.tasks !== 'object') return 0;
  let maxSeq = 0;
  for (const task of Object.values(reg.tasks)) {
    if (!task || typeof task !== 'object' || !isSameTaskScopeKey(task.workspaceKey, normScope)) continue;
    const seq = parsePositiveSeq(task.projectSeq);
    if (seq > maxSeq) maxSeq = seq;
    const localNum = parseUnifiedLocalTaskSeq(task.localId || task.id);
    if (localNum > maxSeq) maxSeq = localNum;
    const keyNum = extractTaskSeqFromKey(task.taskKey);
    if (keyNum > maxSeq) maxSeq = keyNum;
  }
  return maxSeq;
}

/**
 * Allocate the next monotonically increasing project-local task sequence inside `reg.taskSeqs`.
 * @param {object} reg
 * @param {string} workspaceKey
 * @returns {number}
 */
export function allocateNextTaskSeqInReg(reg, workspaceKey) {
  const normScope = normalizeTaskScopeKey(workspaceKey);
  if (!normScope) return 0;
  const normalized = normalizeTaskSeqsMap(reg.taskSeqs);
  const storedVal = normalized[normScope] || 0;
  const maxExisting = computeScopeMaxExistingTaskSeq(reg, normScope);
  const nextSeq = Math.max(storedVal, maxExisting) + 1;
  normalized[normScope] = nextSeq;
  reg.taskSeqs = normalized;
  return nextSeq;
}

/**
 * Allocate a globally unique internal task key `pt-<scopeHash8>-tsk-NNN`.
 * @param {object} reg
 * @param {string} workspaceKey
 * @param {string} [localId]
 * @param {number} [reservedSeq]
 * @returns {string}
 */
export function allocateInternalTaskKeyInReg(reg, workspaceKey, localId = '', reservedSeq = 1) {
  const normScope = normalizeTaskScopeKey(workspaceKey) || '__global__';
  const scopeHash = createHash('sha1').update(normScope).digest('hex').slice(0, 8);
  const idPart = localId || formatLocalTaskId(reservedSeq || 1);
  const base = `pt-${scopeHash}-${idPart}`;
  if (!reg?.tasks || !reg.tasks[base]) return base;
  let suffix = Math.max(2, Number(reservedSeq) || 2);
  while (reg.tasks[`${base}-${suffix}`]) suffix++;
  return `${base}-${suffix}`;
}

/**
 * Resolve a task by `tsk-NNN` or internal `taskKey` strictly inside `scopeKey` (fail-closed on cross-project).
 * @param {object} reg
 * @param {string} scopeKey
 * @param {string} taskIdRef
 * @param {{ expectedProjectId?: string }} [opts]
 * @returns {object}
 */
export function resolveScopedTaskTarget(reg, scopeKey, taskIdRef, { expectedProjectId = '' } = {}) {
  const rawRef = String(taskIdRef || '').trim();
  const normScope = normalizeTaskScopeKey(scopeKey);
  if (!normScope) {
    throw new Error(`Unable to resolve project scope for task "${rawRef || '(empty)'}" (fail-closed).`);
  }
  if (!rawRef) {
    throw new Error('`taskId` is required.');
  }
  const tasksMap = reg?.tasks && typeof reg.tasks === 'object' ? reg.tasks : {};
  const scopeTasks = Object.values(tasksMap).filter(
    (t) => t && typeof t === 'object' && isSameTaskScopeKey(t.workspaceKey, normScope),
  );

  let matched = null;
  const targetSeq = parseUnifiedLocalTaskSeq(rawRef);
  if (targetSeq > 0) {
    matched =
      scopeTasks.find(
        (t) =>
          parsePositiveSeq(t.projectSeq) === targetSeq ||
          parseUnifiedLocalTaskSeq(t.localId || t.id) === targetSeq,
      ) || null;
  }
  if (!matched) {
    matched = scopeTasks.find((t) => t.taskKey === rawRef) || null;
  }

  if (!matched) {
    const globalHit =
      tasksMap[rawRef] ||
      Object.values(tasksMap).find((t) => t && t.taskKey === rawRef) ||
      null;
    if (globalHit && globalHit.workspaceKey && !isSameTaskScopeKey(globalHit.workspaceKey, normScope)) {
      throw new Error(
        `Cross-project access denied: task "${getTaskDisplayId(globalHit) || rawRef}" belongs to a different project scope than "${normScope}".`,
      );
    }
    throw new Error(`Task not found in project scope "${normScope}": ${rawRef}`);
  }

  const cleanExpectedProj =
    expectedProjectId && expectedProjectId !== 'outside-of-project'
      ? String(expectedProjectId).trim()
      : '';
  const taskProj =
    matched.projectId && matched.projectId !== 'outside-of-project'
      ? String(matched.projectId).trim()
      : '';
  if (cleanExpectedProj && taskProj && taskProj !== cleanExpectedProj) {
    throw new Error(
      `Cross-project access denied: task "${getTaskDisplayId(matched) || matched.taskKey}" belongs to a different project than "${cleanExpectedProj}".`,
    );
  }
  return matched;
}

function collectTaskLinkedThreads(reg, task, threadOverlayById = null) {
  const scopeKey = normalizeTaskScopeKey(task.workspaceKey);
  const links = task.threadLinks && typeof task.threadLinks === 'object' ? task.threadLinks : {};
  const ordered = [];
  const seen = new Set();

  const tryPush = (tid) => {
    const cleanTid = String(tid || '').trim();
    if (!cleanTid || seen.has(cleanTid)) return;
    if (links[cleanTid]?.state === 'unlinked') return;
    const rawT = threadOverlayById?.get(cleanTid) || reg?.threads?.[cleanTid] || null;
    if (!rawT || typeof rawT !== 'object') return;
    if (rawT.workspaceKey && scopeKey && !isSameTaskScopeKey(rawT.workspaceKey, scopeKey)) return;
    const rawTaskId = String(rawT.taskId || '').trim();
    if ((rawTaskId && rawTaskId !== task.taskKey) || (!rawTaskId && rawT.taskLinkUpdatedAt)) return;
    seen.add(cleanTid);
    ordered.push(rawT);
  };

  for (const tid of Array.isArray(task.threadIds) ? task.threadIds : []) {
    tryPush(tid);
  }
  for (const t of Object.values(reg?.threads || {})) {
    if (!t || typeof t !== 'object') continue;
    if (t.taskId === task.taskKey) {
      tryPush(t.threadId);
    }
  }
  if (threadOverlayById) {
    for (const t of threadOverlayById.values()) {
      if (t && t.taskId === task.taskKey) {
        tryPush(t.threadId);
      }
    }
  }
  return ordered;
}

/**
 * Compute per-state thread counts for a task record.
 * @param {object[]} threads
 * @param {{ hasPendingCleanupWorktree?: Function }} [opts]
 * @returns {{ total: number, active: number, running: number, waiting: number, idle: number, archived: number, pendingWorktree: number }}
 */
export function computeTaskThreadCounts(threads = [], { hasPendingCleanupWorktree } = {}) {
  const counts = {
    total: 0,
    active: 0,
    running: 0,
    waiting: 0,
    idle: 0,
    archived: 0,
    pendingWorktree: 0,
  };
  for (const th of Array.isArray(threads) ? threads : []) {
    if (!th || typeof th !== 'object') continue;
    counts.total += 1;
    if (th.archived) {
      counts.archived += 1;
      const isPendingWt =
        typeof hasPendingCleanupWorktree === 'function'
          ? hasPendingCleanupWorktree(th)
          : Boolean(String(th.worktreePath || '').trim() && th.git?.exists !== false);
      if (isPendingWt) counts.pendingWorktree += 1;
      continue;
    }
    counts.active += 1;
    if (th.runState === 'RUN_STATE_RUNNING' || Boolean(th.hasPendingBgTask) || th.bucket === 'working') {
      counts.running += 1;
    } else if (th.bucket === 'waiting' || (Boolean(th.codex?.abnormalExit) && !th.canceledAt)) {
      counts.waiting += 1;
    } else {
      counts.idle += 1;
    }
  }
  return counts;
}

function sortTaskSummaries(list) {
  return [...list].sort((a, b) => {
    const oa = TASK_SORT_ORDER[a.status] ?? 9;
    const ob = TASK_SORT_ORDER[b.status] ?? 9;
    if (oa !== ob) return oa - ob;
    const ua = String(a.updatedAt || a.createdAt || '');
    const ub = String(b.updatedAt || b.createdAt || '');
    if (ua !== ub) return ub.localeCompare(ua);
    const sa = parsePositiveSeq(a.projectSeq);
    const sb = parsePositiveSeq(b.projectSeq);
    if (sa !== sb) return sb - sa;
    return String(a.taskKey || '').localeCompare(String(b.taskKey || ''));
  });
}

function buildCompactTaskSummary(task, reg, { threadOverlayById = null, decorateThread = null, hasPendingCleanupWorktree = null, summaryMaxLen = TASK_COMPACT_SUMMARY_MAX_LEN } = {}) {
  const localId = getTaskDisplayId(task);
  const rawLinked = collectTaskLinkedThreads(reg, task, threadOverlayById);
  const linked =
    typeof decorateThread === 'function'
      ? rawLinked.map((th) => decorateThread(th, reg))
      : rawLinked;
  const counts = computeTaskThreadCounts(linked, { hasPendingCleanupWorktree });
  const rawSummary = String(task.summary || '').trim();
  const compactSummary =
    summaryMaxLen > 0 && rawSummary.length > summaryMaxLen
      ? `${rawSummary.slice(0, Math.max(1, summaryMaxLen - 3))}...`
      : rawSummary;

  return {
    taskKey: task.taskKey,
    id: localId,
    localId,
    projectSeq: parsePositiveSeq(task.projectSeq),
    workspaceKey: task.workspaceKey,
    projectId: task.projectId || '',
    coordinatorId: task.coordinatorId || '',
    title: task.title,
    status: normalizeTaskStatus(task.status, 'active'),
    issueRef: task.issueRef || '',
    summary: compactSummary,
    threadIds: linked.map((th) => th.threadId),
    createdAt: task.createdAt || '',
    updatedAt: task.updatedAt || '',
    statusUpdatedAt: task.statusUpdatedAt || task.updatedAt || '',
    completedAt: task.completedAt || '',
    ...(task.archivedAt ? { archivedAt: task.archivedAt } : {}),
    counts,
  };
}

function computeTasksDigest(tasks, archivedTasksCount = 0) {
  const list = Array.isArray(tasks) ? tasks : [];
  const archCount = Number(archivedTasksCount) || 0;
  if (list.length === 0 && archCount === 0) return '0:0:empty';
  const sorted = [...list].sort((a, b) => String(a.taskKey || '').localeCompare(String(b.taskKey || '')));
  const hash = createHash('sha1');
  hash.update(`arch:${archCount}\n`);
  for (const t of sorted) {
    const c = t.counts || {};
    hash.update(
      [
        t.taskKey || '',
        t.localId || '',
        t.title || '',
        t.status || '',
        t.issueRef || '',
        t.summary || '',
        t.coordinatorId || '',
        t.updatedAt || '',
        t.statusUpdatedAt || '',
        t.completedAt || '',
        (t.threadIds || []).join(','),
        c.total || 0,
        c.active || 0,
        c.running || 0,
        c.waiting || 0,
        c.idle || 0,
        c.archived || 0,
        c.pendingWorktree || 0,
      ].join('\x00'),
    );
    hash.update('\n');
  }
  return `${sorted.length}:${archCount}:${hash.digest('hex').slice(0, 16)}`;
}

/**
 * Build the slim `/api/state` tasks payload (non-archived lightweight summaries + digest + archived count).
 * @param {object} reg
 * @param {string} scopeKey
 * @param {object[]|null} [threadsOverride]
 * @param {{ decorateThread?: Function, hasPendingCleanupWorktree?: Function }} [opts]
 * @returns {{ tasks: object[], tasksDigest: string, archivedTasksCount: number }}
 */
export function buildStateTasksPayload(reg, scopeKey, threadsOverride = null, opts = {}) {
  if (reg && !reg.tasks && !reg.coordinators && !reg.threads && (reg.reg || reg.scopeKey)) {
    const obj = reg;
    return buildStateTasksPayload(obj.reg, obj.scopeKey, obj.threads || null, obj);
  }
  const normScope = normalizeTaskScopeKey(scopeKey);
  if (!normScope || !reg?.tasks || typeof reg.tasks !== 'object') {
    return { tasks: [], tasksDigest: '0:0:empty', archivedTasksCount: 0 };
  }
  let threadOverlayById = null;
  if (Array.isArray(threadsOverride) && threadsOverride.length > 0) {
    threadOverlayById = new Map();
    for (const th of threadsOverride) {
      if (th?.threadId) threadOverlayById.set(th.threadId, th);
    }
  }
  const precomputedArchived = Number.isInteger(reg?.__archivedTasksCount) ? reg.__archivedTasksCount : null;
  let archivedTasksCount = precomputedArchived !== null ? precomputedArchived : 0;
  const activeSummaries = [];
  for (const rawTask of Object.values(reg.tasks)) {
    if (!rawTask || typeof rawTask !== 'object' || !isSameTaskScopeKey(rawTask.workspaceKey, normScope)) {
      continue;
    }
    const status = normalizeTaskStatus(rawTask.status, 'active');
    if (status === 'archived') {
      if (precomputedArchived === null) {
        archivedTasksCount += 1;
      }
      continue;
    }
    activeSummaries.push(
      buildCompactTaskSummary(rawTask, reg, {
        threadOverlayById,
        decorateThread: opts.decorateThread,
        hasPendingCleanupWorktree: opts.hasPendingCleanupWorktree,
        summaryMaxLen: TASK_COMPACT_SUMMARY_MAX_LEN,
      }),
    );
  }
  const sorted = sortTaskSummaries(activeSummaries);
  return {
    tasks: sorted,
    tasksDigest: computeTasksDigest(sorted, archivedTasksCount),
    archivedTasksCount,
  };
}

function linkThreadIntoTaskRecords(reg, targetTask, threadRecord, nowIso, { forceReassign = true } = {}) {
  const prevTaskKey = String(threadRecord.taskId || '').trim();
  const targetKey = targetTask.taskKey;
  let linkTs = nextIsoAfter(threadRecord.taskLinkUpdatedAt, nowIso);
  linkTs = nextIsoAfter(targetTask.threadLinks?.[threadRecord.threadId]?.updatedAt, linkTs);
  linkTs = nextIsoAfter(targetTask.updatedAt, linkTs);

  let previousTaskId = '';
  let previousTaskLocalId = '';

  if (prevTaskKey && prevTaskKey !== targetKey) {
    const prevTask = reg.tasks?.[prevTaskKey] || null;
    if (!forceReassign && prevTask) {
      throw new Error(
        `Thread "${threadRecord.localId || threadRecord.threadId}" is already linked to task "${getTaskDisplayId(prevTask) || prevTaskKey}".`,
      );
    }
    if (prevTask) {
      linkTs = nextIsoAfter(prevTask.threadLinks?.[threadRecord.threadId]?.updatedAt, linkTs);
      linkTs = nextIsoAfter(prevTask.updatedAt, linkTs);
      if (!prevTask.threadLinks || typeof prevTask.threadLinks !== 'object') prevTask.threadLinks = {};
      prevTask.threadLinks[threadRecord.threadId] = { state: 'unlinked', updatedAt: linkTs };
      prevTask.threadIds = (Array.isArray(prevTask.threadIds) ? prevTask.threadIds : []).filter(
        (id) => id !== threadRecord.threadId,
      );
      prevTask.updatedAt = linkTs;
      previousTaskId = prevTask.taskKey;
      previousTaskLocalId = getTaskDisplayId(prevTask);
    } else {
      previousTaskId = prevTaskKey;
    }
  }

  for (const otherTask of Object.values(reg.tasks || {})) {
    if (!otherTask || otherTask.taskKey === targetKey || otherTask.taskKey === prevTaskKey) continue;
    if (!isSameTaskScopeKey(otherTask.workspaceKey, targetTask.workspaceKey)) continue;
    const hasRef =
      (Array.isArray(otherTask.threadIds) && otherTask.threadIds.includes(threadRecord.threadId)) ||
      otherTask.threadLinks?.[threadRecord.threadId]?.state === 'linked';
    if (!hasRef) continue;
    if (!forceReassign) {
      throw new Error(
        `Thread "${threadRecord.localId || threadRecord.threadId}" is already linked to task "${getTaskDisplayId(otherTask) || otherTask.taskKey}".`,
      );
    }
    const cleanTs = nextIsoAfter(otherTask.updatedAt, linkTs);
    if (!otherTask.threadLinks || typeof otherTask.threadLinks !== 'object') otherTask.threadLinks = {};
    otherTask.threadLinks[threadRecord.threadId] = { state: 'unlinked', updatedAt: cleanTs };
    otherTask.threadIds = (Array.isArray(otherTask.threadIds) ? otherTask.threadIds : []).filter(
      (id) => id !== threadRecord.threadId,
    );
    otherTask.updatedAt = cleanTs;
    if (!previousTaskId) {
      previousTaskId = otherTask.taskKey;
      previousTaskLocalId = getTaskDisplayId(otherTask);
    }
  }

  if (!targetTask.threadLinks || typeof targetTask.threadLinks !== 'object') {
    targetTask.threadLinks = {};
  }
  targetTask.threadLinks[threadRecord.threadId] = { state: 'linked', updatedAt: linkTs };
  if (!Array.isArray(targetTask.threadIds)) targetTask.threadIds = [];
  if (!targetTask.threadIds.includes(threadRecord.threadId)) {
    targetTask.threadIds.push(threadRecord.threadId);
  }
  targetTask.updatedAt = linkTs;
  threadRecord.taskId = targetKey;
  threadRecord.taskLinkUpdatedAt = linkTs;

  return { previousTaskId, previousTaskLocalId, linkTs };
}

/**
 * Link a newly dispatched thread to an already-validated task inside an active `mutateRegistry()` block.
 * @param {object} reg
 * @param {string} taskKey
 * @param {object} threadRecord
 * @param {string} nowIso
 */
export function linkDispatchedThreadInReg(reg, taskKey, threadRecord, nowIso) {
  if (!reg || !taskKey || !threadRecord?.threadId) return null;
  const targetTask = reg.tasks?.[taskKey] || null;
  if (!targetTask) return null;
  return linkThreadIntoTaskRecords(reg, targetTask, threadRecord, nowIso, { forceReassign: true });
}

function buildRemainingActiveThreadsSummary(reg, task, { decorateThread, getThreadDisplayId } = {}) {
  const linked = collectTaskLinkedThreads(reg, task);
  const active = [];
  for (const rawT of linked) {
    if (!rawT || rawT.archived) continue;
    const dec = typeof decorateThread === 'function' ? decorateThread(rawT, reg) : rawT;
    const localId = typeof getThreadDisplayId === 'function' ? getThreadDisplayId(dec) : dec.localId || dec.threadId;
    active.push({
      threadId: dec.threadId,
      localId,
      title: dec.title || '',
      runState: dec.runState || '',
      bucket: dec.bucket || '',
      worktreePath: dec.worktreePath || '',
      branch: dec.branch || '',
      hasWorktree: Boolean(dec.worktreePath),
    });
  }
  return active;
}

function parseThreadRefListInput(threadId, threadIds) {
  const refs = [];
  if (threadId !== undefined && threadId !== null && String(threadId).trim()) {
    refs.push(String(threadId).trim());
  }
  if (threadIds !== undefined && threadIds !== null && threadIds !== '') {
    let arr;
    if (Array.isArray(threadIds)) {
      arr = threadIds;
    } else if (typeof threadIds === 'string') {
      const s = threadIds.trim();
      if (s.startsWith('[')) {
        try {
          arr = JSON.parse(s);
        } catch {
          throw new Error('Invalid `threadIds` JSON array.');
        }
      } else {
        arr = s ? [s] : [];
      }
    } else {
      throw new Error('`threadIds` must be an array of thread references.');
    }
    if (!Array.isArray(arr)) {
      throw new Error('`threadIds` must be an array of thread references.');
    }
    for (const item of arr) {
      if (typeof item !== 'string' && typeof item !== 'number') {
        throw new Error('Each item in `threadIds` must be a non-empty string.');
      }
      const clean = String(item).trim();
      if (clean) refs.push(clean);
    }
  }
  return [...new Set(refs)];
}

/**
 * Run an async worker across items with a bounded concurrency cap and ordered results.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, limit, worker) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const cap = Math.max(1, Math.min(Number(limit) || 1, items.length));
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: cap }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Create a Coordinator task orchestration service wired to store persistence & scope primitives.
 * @param {object} deps
 * @returns {{ manageTasks: Function, listTasksForScope: Function, executeTaskAction: Function }}
 */
export function createTaskService(deps) {
  const {
    loadRegistry,
    mutateRegistry,
    resolveProjectScope,
    resolveScopedThreadTarget,
    assertNotRetiredCoordinator,
    decorateThreadRecord,
    toCompactThreadRecord,
    getThreadDisplayId,
    hasPendingCleanupWorktree,
    parseAndValidateRawScopeInputs,
    finalizeAuthorizedCoordinatorScope,
    assertValidConversationIdFormat,
    lookupCoordinatorForScope,
    inferScopeKeyFromRegistry,
    archiveThread,
    inspectThreadRunningState,
    useSqliteDirect = false,
  } = deps;

  function makeDbAuthCtx(db = openStoreDb()) {
    return {
      __isDbScopeContext: true,
      __db: db,
      coordinators: {},
      threads: {},
      tasks: {},
    };
  }

  function loadScopeTasksCtxFromDb(db, scopeKey, { extraThreadIds = [] } = {}) {
    const coord = queryCoordinatorByScope(db, scopeKey);
    const scopeTasksList = queryTasksByScope(db, scopeKey, { includeArchived: true });
    const activeThreads = queryActiveThreadsByScope(db, scopeKey, { includeTaskPrompt: false });
    const archivedLinked = queryArchivedLinkedThreadsForActiveTasks(db, scopeKey);
    const threadsMap = {};
    for (const th of activeThreads) {
      if (th?.threadId) threadsMap[th.threadId] = th;
    }
    for (const th of archivedLinked) {
      if (th?.threadId && !threadsMap[th.threadId]) threadsMap[th.threadId] = th;
    }
    const wantedIds = new Set(extraThreadIds.filter(Boolean));
    for (const tk of scopeTasksList) {
      for (const tid of Array.isArray(tk?.threadIds) ? tk.threadIds : []) {
        if (tid && !threadsMap[tid]) wantedIds.add(tid);
      }
    }
    for (const tid of wantedIds) {
      if (threadsMap[tid]) continue;
      const th = queryThreadById(db, tid, { includeTaskPrompt: false });
      if (th?.threadId) threadsMap[th.threadId] = th;
    }
    const tasksMap = {};
    for (const tk of scopeTasksList) {
      if (tk?.taskKey) tasksMap[tk.taskKey] = tk;
    }
    return {
      __isDbScopeContext: true,
      __db: db,
      coordinators: coord ? { [coord.key]: coord } : {},
      tasks: tasksMap,
      threads: threadsMap,
    };
  }

  function resolveScopedTaskInDb(db, scopeKey, taskIdRef, { expectedProjectId = '' } = {}) {
    const rawRef = String(taskIdRef || '').trim();
    const normScope = normalizeTaskScopeKey(scopeKey);
    if (!normScope) {
      throw new Error(`Unable to resolve project scope for task "${rawRef || '(empty)'}" (fail-closed).`);
    }
    if (!rawRef) {
      throw new Error('`taskId` is required.');
    }
    const matched = queryTaskByRefInScope(db, normScope, rawRef);
    if (!matched) {
      const globalHit = queryTasksByKeys(db, [rawRef])[rawRef] || null;
      if (globalHit && globalHit.workspaceKey && !isSameTaskScopeKey(globalHit.workspaceKey, normScope)) {
        throw new Error(
          `Cross-project access denied: task "${getTaskDisplayId(globalHit) || rawRef}" belongs to a different project scope than "${normScope}".`,
        );
      }
      throw new Error(`Task not found in project scope "${normScope}": ${rawRef}`);
    }
    const cleanExpectedProj =
      expectedProjectId && expectedProjectId !== 'outside-of-project'
        ? String(expectedProjectId).trim()
        : '';
    const taskProj =
      matched.projectId && matched.projectId !== 'outside-of-project'
        ? String(matched.projectId).trim()
        : '';
    if (cleanExpectedProj && taskProj && taskProj !== cleanExpectedProj) {
      throw new Error(
        `Cross-project access denied: task "${getTaskDisplayId(matched) || matched.taskKey}" belongs to a different project than "${cleanExpectedProj}".`,
      );
    }
    return matched;
  }

  function buildSingleTaskFormatCtxFromDb(db, task, extraThreads = []) {
    const threadsMap = {};
    for (const th of extraThreads) {
      if (th?.threadId) threadsMap[th.threadId] = th;
    }
    for (const tid of Array.isArray(task?.threadIds) ? task.threadIds : []) {
      if (!tid || threadsMap[tid]) continue;
      const th = queryThreadById(db, tid, { includeTaskPrompt: false });
      if (th?.threadId) threadsMap[th.threadId] = th;
    }
    const coord = task?.workspaceKey ? queryCoordinatorByScope(db, task.workspaceKey) : null;
    return {
      __isDbScopeContext: true,
      __db: db,
      coordinators: coord ? { [coord.key]: coord } : {},
      tasks: task?.taskKey ? { [task.taskKey]: task } : {},
      threads: threadsMap,
    };
  }

  async function resolveTaskScope(params = {}, actionLabel = 'task operation', { reg = null } = {}) {
    const activeReg = reg || (useSqliteDirect ? makeDbAuthCtx() : loadRegistry({ bypassCache: true }));
    const isDbCtx = Boolean(activeReg?.__isDbScopeContext);
    const db = isDbCtx ? activeReg.__db || openStoreDb() : null;
    const { rawWsPath, rawWsKey, rawCoordId, rawConvId, rawProjId } =
      parseAndValidateRawScopeInputs(params, actionLabel);

    if (rawWsPath && !parseStrictWorkspaceInput(rawWsPath)) {
      throw new Error(
        `Invalid workspacePath "${rawWsPath}" for ${actionLabel}: expected an absolute path or valid file:// URI without query/fragment (fail-closed).`,
      );
    }
    const normRawWsKey = rawWsKey ? normalizeTaskScopeKey(rawWsKey) : '';
    if (rawWsKey && !normRawWsKey) {
      throw new Error(`Invalid workspaceKey "${rawWsKey}" for ${actionLabel} (fail-closed).`);
    }

    assertNotRetiredCoordinator(activeReg, {
      coordinatorId: rawCoordId,
      conversationId: rawConvId,
    });

    const isKnownCoordConv = (cid) =>
      Boolean(
        cid &&
          (isDbCtx
            ? queryCoordinatorByConversationId(db, cid)
            : Object.values(activeReg.coordinators || {}).some((c) => c?.conversationId === cid)),
      );
    const isKnownWorkerConv = (cid) =>
      Boolean(
        cid &&
          (isDbCtx
            ? queryThreadByConversationId(db, cid, { includeTaskPrompt: false })
            : Object.values(activeReg.threads || {}).some((t) => t?.conversationId === cid)),
      );

    if (rawCoordId && isKnownWorkerConv(rawCoordId) && !isKnownCoordConv(rawCoordId)) {
      throw new Error(
        `Conversation "${rawCoordId}" is a worker thread session and cannot be assigned as Coordinator for ${actionLabel} (fail-closed).`,
      );
    }

    const hasPathOrKeyOrProj = Boolean(rawWsPath || rawWsKey || rawProjId);
    if (!hasPathOrKeyOrProj && (rawCoordId || rawConvId)) {
      const ids = [...new Set([rawConvId, rawCoordId].filter(Boolean))];
      if (!ids.some((cid) => isKnownCoordConv(cid))) {
        if (ids.some((cid) => isKnownWorkerConv(cid))) {
          throw new Error(
            `Worker thread conversation cannot authorize ${actionLabel} without a registered Coordinator scope (fail-closed).`,
          );
        }
        throw new Error(`Unable to resolve project scope for ${actionLabel} (fail-closed).`);
      }
    }

    let resolvedScope =
      rawWsPath || rawCoordId || rawConvId || rawProjId
        ? await resolveProjectScope({
            workspacePath: rawWsPath,
            conversationId: rawConvId || rawCoordId,
            coordinatorId: rawCoordId,
            projectId: rawProjId,
            reg: activeReg,
          })
        : { scopeKey: '', scopeKind: '', baseDir: '', projectId: '' };

    if (!resolvedScope.scopeKey && normRawWsKey) {
      const matchedCoord = lookupCoordinatorForScope(activeReg, { scopeKey: normRawWsKey });
      if (matchedCoord) {
        resolvedScope = await resolveProjectScope({
          workspacePath: matchedCoord.repoRoot || matchedCoord.workspacePath || '',
          coordinatorId: matchedCoord.conversationId || '',
          projectId: matchedCoord.projectId || '',
          reg: activeReg,
        });
      } else {
        const hasKnownScopeData = isDbCtx
          ? hasAnyThreadOrDecisionInScope(db, normRawWsKey) ||
            queryTasksByScope(db, normRawWsKey, { includeArchived: true }).length > 0
          : Object.values(activeReg.threads || {}).some((t) => t && isSameTaskScopeKey(t.workspaceKey, normRawWsKey)) ||
            Object.values(activeReg.tasks || {}).some((tk) => tk && isSameTaskScopeKey(tk.workspaceKey, normRawWsKey));
        if (
          normRawWsKey.startsWith('project:') ||
          (isFilesystemPathKey(normRawWsKey) && parseStrictWorkspaceInput(normRawWsKey)) ||
          (normRawWsKey.startsWith('conv:') && hasKnownScopeData)
        ) {
          resolvedScope = { ...resolvedScope, scopeKey: normRawWsKey };
        }
      }
    }

    const effectiveScopeKey = normalizeTaskScopeKey(resolvedScope.scopeKey);
    if (!effectiveScopeKey) {
      throw new Error(`Unable to resolve project scope for ${actionLabel} (fail-closed).`);
    }
    if (normRawWsKey && !isSameTaskScopeKey(normRawWsKey, effectiveScopeKey)) {
      throw new Error(
        `Cross-project access denied: workspaceKey "${rawWsKey}" belongs to a different project scope than "${effectiveScopeKey}".`,
      );
    }

    for (const cid of [rawCoordId, rawConvId].filter(Boolean)) {
      const coordMatch = isDbCtx
        ? queryCoordinatorByConversationId(db, cid)?.coordinator || null
        : Object.values(activeReg.coordinators || {}).find((c) => c && c.conversationId === cid);
      if (coordMatch?.key && !isSameTaskScopeKey(coordMatch.key, effectiveScopeKey)) {
        throw new Error(
          `Cross-project access denied: coordinator "${cid}" belongs to a different project scope than "${effectiveScopeKey}".`,
        );
      }
      const threadMatch = isDbCtx
        ? queryThreadByConversationId(db, cid, { includeTaskPrompt: false })
        : Object.values(activeReg.threads || {}).find((t) => t && t.conversationId === cid);
      if (threadMatch?.workspaceKey && !isSameTaskScopeKey(threadMatch.workspaceKey, effectiveScopeKey)) {
        throw new Error(
          `Cross-project access denied: conversation "${cid}" belongs to a different project scope than "${effectiveScopeKey}".`,
        );
      }
    }

    if (rawProjId) {
      const projCoord = isDbCtx
        ? queryCoordinatorByProjectId(db, rawProjId)?.coordinator || null
        : Object.values(activeReg.coordinators || {}).find(
            (c) => c && c.projectId === rawProjId && c.key,
          );
      if (projCoord?.key && !isSameTaskScopeKey(projCoord.key, effectiveScopeKey)) {
        throw new Error(
          `Cross-project access denied: project "${rawProjId}" belongs to a different scope than "${effectiveScopeKey}".`,
        );
      }
      if (!projCoord) {
        const hasForeignScope = isDbCtx
          ? queryDistinctScopesByProjectIdInDb(db, rawProjId).some(
              (wk) => wk && !isSameTaskScopeKey(wk, effectiveScopeKey),
            )
          : Boolean(
              Object.values(activeReg.threads || {}).find(
                (t) =>
                  t &&
                  t.projectId === rawProjId &&
                  t.workspaceKey &&
                  !isSameTaskScopeKey(t.workspaceKey, effectiveScopeKey),
              ) ||
                Object.values(activeReg.tasks || {}).find(
                  (tk) =>
                    tk &&
                    tk.projectId === rawProjId &&
                    tk.workspaceKey &&
                    !isSameTaskScopeKey(tk.workspaceKey, effectiveScopeKey),
                ),
            );
        if (hasForeignScope) {
          throw new Error(
            `Cross-project access denied: project "${rawProjId}" belongs to a different scope than "${effectiveScopeKey}".`,
          );
        }
      }
    }

    const scopeCoord = lookupCoordinatorForScope(activeReg, {
      scopeKey: effectiveScopeKey,
      workspacePath: rawWsPath || resolvedScope.baseDir || '',
      projectId: rawProjId || resolvedScope.projectId || '',
    });
    if (
      rawProjId &&
      scopeCoord?.projectId &&
      scopeCoord.projectId !== 'outside-of-project' &&
      scopeCoord.projectId !== rawProjId
    ) {
      throw new Error(
        `Cross-project access denied: project "${rawProjId}" does not match coordinator project "${scopeCoord.projectId}".`,
      );
    }
    if (rawCoordId) {
      if (!scopeCoord?.conversationId) {
        throw new Error(
          `Project scope "${effectiveScopeKey}" has no bound Coordinator; cannot accept coordinatorId "${rawCoordId}" for ${actionLabel} (fail-closed).`,
        );
      }
      if (rawCoordId !== scopeCoord.conversationId) {
        throw new Error(
          `Target coordinator "${rawCoordId}" does not match the active Coordinator for this project scope.`,
        );
      }
    }
    if (rawConvId && !scopeCoord?.conversationId && isKnownWorkerConv(rawConvId)) {
      throw new Error(
        `Conversation "${rawConvId}" is a worker thread session and cannot authorize unbound project "${effectiveScopeKey}" (fail-closed).`,
      );
    }

    const effectiveProjectId =
      rawProjId ||
      (scopeCoord?.projectId && scopeCoord.projectId !== 'outside-of-project'
        ? scopeCoord.projectId
        : '') ||
      (resolvedScope.projectId && resolvedScope.projectId !== 'outside-of-project'
        ? resolvedScope.projectId
        : '') ||
      '';
    const effectiveCoordinatorId = scopeCoord?.conversationId
      ? String(scopeCoord.conversationId).trim()
      : '';

    return {
      reg: activeReg,
      scopeKey: effectiveScopeKey,
      projectId: effectiveProjectId,
      coordinatorId: effectiveCoordinatorId,
      workspacePath: rawWsPath || resolvedScope.baseDir || '',
      rawWsKey,
      rawCoordId,
      rawConvId,
      rawProjId,
    };
  }

  async function resolveScopedThreadsBatch(refs, scopeCtx, reg) {
    const resolved = [];
    const seenIds = new Set();
    for (const ref of refs) {
      const target = await resolveScopedThreadTarget({
        threadId: ref,
        workspacePath: scopeCtx.workspacePath,
        workspaceKey: scopeCtx.scopeKey,
        coordinatorId: scopeCtx.rawCoordId || scopeCtx.coordinatorId,
        conversationId: scopeCtx.rawConvId,
        projectId: scopeCtx.rawProjId || scopeCtx.projectId,
        requireScope: true,
        reg,
      });
      if (!target?.thread?.threadId) {
        throw new Error(`Thread not found: ${ref}`);
      }
      if (!isSameTaskScopeKey(target.thread.workspaceKey, scopeCtx.scopeKey)) {
        throw new Error(
          `Cross-project access denied: thread "${getThreadDisplayId(target.thread) || target.thread.threadId}" belongs to a different project scope than "${scopeCtx.scopeKey}".`,
        );
      }
      const cleanProj = scopeCtx.rawProjId || scopeCtx.projectId;
      const thrProj =
        target.thread.projectId && target.thread.projectId !== 'outside-of-project'
          ? String(target.thread.projectId).trim()
          : '';
      if (cleanProj && thrProj && thrProj !== cleanProj) {
        throw new Error(
          `Cross-project access denied: thread "${getThreadDisplayId(target.thread) || target.thread.threadId}" belongs to a different project than "${cleanProj}".`,
        );
      }
      if (!seenIds.has(target.thread.threadId)) {
        seenIds.add(target.thread.threadId);
        resolved.push(target.thread);
      }
    }
    return resolved;
  }

  function formatFullTaskResult(task, reg, { includeThreads = false } = {}) {
    const summary = buildCompactTaskSummary(task, reg, {
      decorateThread: decorateThreadRecord,
      hasPendingCleanupWorktree,
      summaryMaxLen: 0,
    });
    if (includeThreads) {
      const linked = collectTaskLinkedThreads(reg, task).map((th) =>
        toCompactThreadRecord(decorateThreadRecord(th, reg)),
      );
      summary.threads = linked;
    }
    return summary;
  }

  function mutateCreateTask({ scopeCtx, title, summary, issueRef, status, resolvedThreadIds }) {
    const cleanTitle = sanitizeTaskTitle(title, { required: true });
    const cleanSummary = sanitizeTaskSummary(summary, TASK_SUMMARY_MAX_LEN);
    const cleanIssueRef = sanitizeTaskIssueRef(issueRef);
    const rawStatus = status !== undefined && status !== null && status !== '' ? String(status).trim().toLowerCase() : 'active';
    if (!TASK_CREATE_STATUSES.has(rawStatus)) {
      throw new Error(`Invalid initial task status "${status}". Expected "active" or "blocked".`);
    }

    if (useSqliteDirect) {
      const db = openStoreDb();
      return runInWriteTransaction(db, (txDb) => {
        assertNotRetiredCoordinator(makeDbAuthCtx(txDb), {
          coordinatorId: scopeCtx.rawCoordId || scopeCtx.coordinatorId,
          conversationId: scopeCtx.rawConvId,
        });
        const verifiedThreads = [];
        const prevTaskKeys = new Set();
        for (const tid of resolvedThreadIds) {
          const freshT = queryThreadById(txDb, tid, { includeTaskPrompt: false });
          if (!freshT || !isSameTaskScopeKey(freshT.workspaceKey, scopeCtx.scopeKey)) {
            throw new Error(`Thread "${tid}" is unavailable in scope "${scopeCtx.scopeKey}".`);
          }
          verifiedThreads.push(freshT);
          if (freshT.taskId) prevTaskKeys.add(freshT.taskId);
        }
        const prevTasksMap = prevTaskKeys.size > 0 ? queryTasksByKeys(txDb, [...prevTaskKeys]) : {};
        let monotoneNow = new Date().toISOString();
        for (const freshT of verifiedThreads) {
          monotoneNow = nextIsoAfter(freshT.taskLinkUpdatedAt, monotoneNow);
        }
        for (const prevTask of Object.values(prevTasksMap)) {
          monotoneNow = nextIsoAfter(prevTask?.updatedAt, monotoneNow);
        }
        const created = allocateAndCreateTaskWithLinksInDb(txDb, {
          scopeKey: scopeCtx.scopeKey,
          nowIso: monotoneNow,
          threadIdsToLink: resolvedThreadIds,
          taskBuilderFn: ({ projectSeq, localId, existingTaskKeys }) => {
            const keyCtx = {
              tasks: Object.fromEntries([...existingTaskKeys].map((k) => [k, true])),
            };
            const taskKey = allocateInternalTaskKeyInReg(keyCtx, scopeCtx.scopeKey, localId, projectSeq);
            return {
              taskKey,
              id: localId,
              localId,
              projectSeq,
              workspaceKey: scopeCtx.scopeKey,
              projectId: scopeCtx.projectId || '',
              coordinatorId: scopeCtx.coordinatorId || '',
              title: cleanTitle,
              status: rawStatus,
              issueRef: cleanIssueRef,
              summary: cleanSummary,
              threadIds: [],
              threadLinks: {},
              createdAt: monotoneNow,
              updatedAt: monotoneNow,
              statusUpdatedAt: monotoneNow,
              completedAt: '',
              archivedAt: '',
            };
          },
        });
        const reassigned = [];
        for (const freshT of verifiedThreads) {
          const prevTaskId = String(freshT.taskId || '').trim();
          if (prevTaskId && prevTaskId !== created.task.taskKey) {
            const prevTask = prevTasksMap[prevTaskId] || null;
            reassigned.push({
              threadId: freshT.threadId,
              localId: getThreadDisplayId(freshT),
              previousTaskId: prevTaskId,
              previousTaskLocalId: prevTask ? getTaskDisplayId(prevTask) : '',
            });
          }
        }
        const refreshedThreads = resolvedThreadIds
          .map((tid) => queryThreadById(txDb, tid, { includeTaskPrompt: false }))
          .filter(Boolean);
        const fmtCtx = buildSingleTaskFormatCtxFromDb(txDb, created.task, refreshedThreads);
        return {
          task: formatFullTaskResult(created.task, fmtCtx),
          linkedThreadIds: [...(created.task.threadIds || [])],
          reassigned,
        };
      });
    }

    return mutateRegistry((freshReg) => {
      assertNotRetiredCoordinator(freshReg, {
        coordinatorId: scopeCtx.rawCoordId || scopeCtx.coordinatorId,
        conversationId: scopeCtx.rawConvId,
      });

      const verifiedThreads = [];
      for (const tid of resolvedThreadIds) {
        const freshT = freshReg.threads?.[tid];
        if (!freshT || !isSameTaskScopeKey(freshT.workspaceKey, scopeCtx.scopeKey)) {
          throw new Error(`Thread "${tid}" is unavailable in scope "${scopeCtx.scopeKey}".`);
        }
        verifiedThreads.push(freshT);
      }

      if (!freshReg.tasks || typeof freshReg.tasks !== 'object' || Array.isArray(freshReg.tasks)) {
        freshReg.tasks = {};
      }
      const nextSeq = allocateNextTaskSeqInReg(freshReg, scopeCtx.scopeKey);
      const localId = formatLocalTaskId(nextSeq);
      const taskKey = allocateInternalTaskKeyInReg(freshReg, scopeCtx.scopeKey, localId, nextSeq);
      const now = new Date().toISOString();

      const newTask = {
        taskKey,
        id: localId,
        localId,
        projectSeq: nextSeq,
        workspaceKey: scopeCtx.scopeKey,
        projectId: scopeCtx.projectId || '',
        coordinatorId: scopeCtx.coordinatorId || '',
        title: cleanTitle,
        status: rawStatus,
        issueRef: cleanIssueRef,
        summary: cleanSummary,
        threadIds: [],
        threadLinks: {},
        createdAt: now,
        updatedAt: now,
        statusUpdatedAt: now,
        completedAt: '',
        archivedAt: '',
      };
      freshReg.tasks[taskKey] = newTask;

      const reassigned = [];
      for (const freshT of verifiedThreads) {
        const linkRes = linkThreadIntoTaskRecords(freshReg, newTask, freshT, now, {
          forceReassign: true,
        });
        if (linkRes.previousTaskId) {
          reassigned.push({
            threadId: freshT.threadId,
            localId: getThreadDisplayId(freshT),
            previousTaskId: linkRes.previousTaskId,
            previousTaskLocalId: linkRes.previousTaskLocalId,
          });
        }
      }

      return {
        task: formatFullTaskResult(newTask, freshReg),
        linkedThreadIds: [...newTask.threadIds],
        reassigned,
      };
    });
  }

  function mutateUpdateTask({
    scopeCtx,
    taskId,
    title,
    summary,
    issueRef,
    status,
    forceReopen = false,
  }) {
    const cleanTaskId = String(taskId || '').trim();
    if (!cleanTaskId) {
      throw new Error('`taskId` is required.');
    }
    const hasTitle = title !== undefined;
    const hasSummary = summary !== undefined;
    const hasIssueRef = issueRef !== undefined;
    const hasStatus = forceReopen || (status !== undefined && status !== null && status !== '');
    if (!hasTitle && !hasSummary && !hasIssueRef && !hasStatus) {
      throw new Error('Provide at least one field to update (`title`, `summary`, `issueRef`, or `status`).');
    }

    const nextTitle = hasTitle ? sanitizeTaskTitle(title, { required: true }) : undefined;
    const nextSummary = hasSummary ? sanitizeTaskSummary(summary, TASK_SUMMARY_MAX_LEN) : undefined;
    const nextIssueRef = hasIssueRef ? sanitizeTaskIssueRef(issueRef) : undefined;
    let nextStatus;
    if (forceReopen) {
      nextStatus = 'active';
    } else if (hasStatus) {
      const normalized = String(status).trim().toLowerCase();
      if (!TASK_STATUSES.has(normalized)) {
        throw new Error(
          `Invalid task status "${status}". Expected one of: active, blocked, completed, archived.`,
        );
      }
      nextStatus = normalized;
    }

    if (useSqliteDirect) {
      const db = openStoreDb();
      return runInWriteTransaction(db, (txDb) => {
        const authCtx = makeDbAuthCtx(txDb);
        assertNotRetiredCoordinator(authCtx, {
          coordinatorId: scopeCtx.rawCoordId || scopeCtx.coordinatorId,
          conversationId: scopeCtx.rawConvId,
        });
        if (scopeCtx.rawCoordId && typeof lookupCoordinatorForScope === 'function') {
          const coordRecord = lookupCoordinatorForScope(authCtx, {
            scopeKey: scopeCtx.scopeKey,
            workspacePath: scopeCtx.workspacePath || '',
            projectId: scopeCtx.rawProjId || scopeCtx.projectId || '',
          });
          const registeredCoordId = String(coordRecord?.conversationId || '').trim();
          if (
            !coordRecord ||
            !registeredCoordId ||
            (coordRecord.key && !isSameTaskScopeKey(coordRecord.key, scopeCtx.scopeKey))
          ) {
            throw new Error(
              'No active Coordinator conversation found for this project scope. Bind a Coordinator first.',
            );
          }
          if (scopeCtx.rawCoordId !== registeredCoordId) {
            throw new Error(
              `Target coordinator "${scopeCtx.rawCoordId}" does not match the active Coordinator for this project scope.`,
            );
          }
          if (queryThreadByConversationId(txDb, registeredCoordId, { includeTaskPrompt: false })) {
            throw new Error(
              `Conversation "${registeredCoordId}" is a worker thread session and cannot authorize task update (fail-closed).`,
            );
          }
        }
        const existing = resolveScopedTaskInDb(txDb, scopeCtx.scopeKey, cleanTaskId, {
          expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
        });

        const now = new Date().toISOString();
        const prevStatus = normalizeTaskStatus(existing.status, 'active');
        let updatedAt = nextIsoAfter(existing.updatedAt, now);

        if (hasTitle) existing.title = nextTitle;
        if (hasSummary) existing.summary = nextSummary;
        if (hasIssueRef) existing.issueRef = nextIssueRef;
        if (hasStatus) {
          const statusTs = nextIsoAfter(existing.statusUpdatedAt, updatedAt);
          existing.status = nextStatus;
          existing.statusUpdatedAt = statusTs;
          updatedAt = nextIsoAfter(updatedAt, statusTs);
          if (nextStatus === 'completed') {
            existing.completedAt = statusTs;
            existing.archivedAt = '';
          } else if (nextStatus === 'archived') {
            if (!existing.completedAt && prevStatus === 'completed') {
              existing.completedAt = existing.statusUpdatedAt;
            }
            existing.archivedAt = statusTs;
          } else {
            existing.completedAt = '';
            existing.archivedAt = '';
          }
        }
        existing.updatedAt = updatedAt;
        const savedTask = upsertTaskInDb(txDb, existing.taskKey, existing, { syncLinks: false }) || existing;
        const scopeActiveThreads = queryActiveThreadsByScope(txDb, scopeCtx.scopeKey, {
          includeTaskPrompt: false,
        });
        const fmtCtx = buildSingleTaskFormatCtxFromDb(txDb, savedTask, scopeActiveThreads);
        const remainingActiveThreads =
          nextStatus === 'completed' || nextStatus === 'archived'
            ? buildRemainingActiveThreadsSummary(fmtCtx, savedTask, {
                decorateThread: decorateThreadRecord,
                getThreadDisplayId,
              })
            : undefined;

        return {
          previousStatus: prevStatus,
          task: formatFullTaskResult(savedTask, fmtCtx),
          ...(remainingActiveThreads !== undefined
            ? {
                remainingActiveThreads,
                remainingActiveCount: remainingActiveThreads.length,
              }
            : {}),
        };
      });
    }

    return mutateRegistry((freshReg) => {
      assertNotRetiredCoordinator(freshReg, {
        coordinatorId: scopeCtx.rawCoordId || scopeCtx.coordinatorId,
        conversationId: scopeCtx.rawConvId,
      });
      if (scopeCtx.rawCoordId && typeof lookupCoordinatorForScope === 'function') {
        const coordRecord = lookupCoordinatorForScope(freshReg, {
          scopeKey: scopeCtx.scopeKey,
          workspacePath: scopeCtx.workspacePath || '',
          projectId: scopeCtx.rawProjId || scopeCtx.projectId || '',
        });
        const registeredCoordId = String(coordRecord?.conversationId || '').trim();
        if (
          !coordRecord ||
          !registeredCoordId ||
          (coordRecord.key && !isSameTaskScopeKey(coordRecord.key, scopeCtx.scopeKey))
        ) {
          throw new Error(
            'No active Coordinator conversation found for this project scope. Bind a Coordinator first.',
          );
        }
        if (scopeCtx.rawCoordId !== registeredCoordId) {
          throw new Error(
            `Target coordinator "${scopeCtx.rawCoordId}" does not match the active Coordinator for this project scope.`,
          );
        }
        if (Object.values(freshReg.threads || {}).some((t) => t?.conversationId === registeredCoordId)) {
          throw new Error(
            `Conversation "${registeredCoordId}" is a worker thread session and cannot authorize task update (fail-closed).`,
          );
        }
      }
      const existing = resolveScopedTaskTarget(freshReg, scopeCtx.scopeKey, cleanTaskId, {
        expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
      });

      const now = new Date().toISOString();
      const prevStatus = normalizeTaskStatus(existing.status, 'active');
      let updatedAt = nextIsoAfter(existing.updatedAt, now);

      if (hasTitle) existing.title = nextTitle;
      if (hasSummary) existing.summary = nextSummary;
      if (hasIssueRef) existing.issueRef = nextIssueRef;
      if (hasStatus) {
        const statusTs = nextIsoAfter(existing.statusUpdatedAt, updatedAt);
        existing.status = nextStatus;
        existing.statusUpdatedAt = statusTs;
        updatedAt = nextIsoAfter(updatedAt, statusTs);
        if (nextStatus === 'completed') {
          existing.completedAt = statusTs;
          existing.archivedAt = '';
        } else if (nextStatus === 'archived') {
          if (!existing.completedAt && prevStatus === 'completed') {
            existing.completedAt = existing.statusUpdatedAt;
          }
          existing.archivedAt = statusTs;
        } else {
          existing.completedAt = '';
          existing.archivedAt = '';
        }
      }
      existing.updatedAt = updatedAt;

      const remainingActiveThreads =
        nextStatus === 'completed' || nextStatus === 'archived'
          ? buildRemainingActiveThreadsSummary(freshReg, existing, {
              decorateThread: decorateThreadRecord,
              getThreadDisplayId,
            })
          : undefined;

      return {
        previousStatus: prevStatus,
        task: formatFullTaskResult(existing, freshReg),
        ...(remainingActiveThreads !== undefined
          ? {
              remainingActiveThreads,
              remainingActiveCount: remainingActiveThreads.length,
            }
          : {}),
      };
    });
  }

  function resolveTaskThreadDisplayId(threadRec, reg, fallbackId = '') {
    const dec = typeof decorateThreadRecord === 'function' ? decorateThreadRecord(threadRec, reg) : threadRec;
    return (
      (typeof getThreadDisplayId === 'function' ? getThreadDisplayId(dec) : dec?.localId) ||
      fallbackId ||
      threadRec?.threadId
    );
  }

  function isThreadLinkedActiveInScope(reg, taskKey, scopeKey, th) {
    if (!th || th.archived) return false;
    if (!isSameTaskScopeKey(th.workspaceKey, scopeKey)) return false;
    const thrTaskId = String(th.taskId || '').trim();
    if (thrTaskId && thrTaskId !== taskKey) return false;
    const taskRec = reg?.tasks?.[taskKey] || null;
    if (
      taskRec &&
      (taskRec.threadLinks?.[th.threadId]?.state === 'unlinked' ||
        (!thrTaskId && th.taskLinkUpdatedAt))
    ) {
      return false;
    }
    return true;
  }

  async function archiveTaskWithThreads({ scopeCtx, taskId, summary, reg }) {
    const cleanTaskId = String(taskId || '').trim();
    if (!cleanTaskId) {
      throw new Error('`taskId` is required.');
    }
    if (typeof archiveThread !== 'function') {
      throw new Error('Thread archival dependency is unavailable.');
    }

    const db = useSqliteDirect ? openStoreDb() : null;
    const baseReg = useSqliteDirect
      ? loadScopeTasksCtxFromDb(db, scopeCtx.scopeKey)
      : reg || loadRegistry({ bypassCache: true });
    assertNotRetiredCoordinator(baseReg, {
      coordinatorId: scopeCtx.rawCoordId || scopeCtx.coordinatorId,
      conversationId: scopeCtx.rawConvId,
    });
    const existingTask = resolveScopedTaskTarget(baseReg, scopeCtx.scopeKey, cleanTaskId, {
      expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
    });

    const candidateThreads = collectTaskLinkedThreads(baseReg, existingTask).filter(
      (th) => th && !th.archived,
    );

    const archivedThreadIds = [];
    const skippedRunningThreadIds = [];
    const failedThreads = [];
    let worktreeRemovedCount = 0;
    let worktreePreservedCount = 0;

    const latestProbeReg = useSqliteDirect
      ? loadScopeTasksCtxFromDb(db, scopeCtx.scopeKey, {
          extraThreadIds: candidateThreads.map((c) => c.threadId),
        })
      : loadRegistry({ bypassCache: true });
    const activeCandidates = [];
    for (const cand of candidateThreads) {
      const latestT = useSqliteDirect
        ? queryThreadById(db, cand.threadId, { includeTaskPrompt: false })
        : latestProbeReg.threads?.[cand.threadId] || null;
      if (!isThreadLinkedActiveInScope(latestProbeReg, existingTask.taskKey, scopeCtx.scopeKey, latestT)) {
        continue;
      }
      const fallbackDisplayId = resolveTaskThreadDisplayId(cand, baseReg, cand.threadId);
      const displayId = resolveTaskThreadDisplayId(latestT, latestProbeReg, fallbackDisplayId);
      activeCandidates.push({ cand, thread: latestT, displayId });
    }

    // Bounded-concurrency live state probing; isolate single-thread probe errors so one failure never blocks siblings.
    const inspectedCandidates = await mapWithConcurrency(activeCandidates, 6, async (item) => {
      try {
        let liveState;
        if (typeof inspectThreadRunningState === 'function') {
          liveState = await inspectThreadRunningState(item.thread, { reg: latestProbeReg });
        } else {
          const isRunning =
            item.thread.runState === 'RUN_STATE_RUNNING' ||
            item.thread.bucket === 'working' ||
            Boolean(item.thread.hasPendingBgTask);
          liveState = {
            exists: true,
            archived: Boolean(item.thread.archived),
            running: isRunning,
            thread: item.thread,
          };
        }
        return { ...item, liveState, probeErr: null };
      } catch (err) {
        return { ...item, liveState: null, probeErr: err };
      }
    });

    for (const entry of inspectedCandidates) {
      if (entry.probeErr) {
        failedThreads.push({
          threadId: entry.displayId,
          error: entry.probeErr?.message || String(entry.probeErr || 'Failed to inspect thread state'),
        });
        continue;
      }
      const { liveState } = entry;
      if (liveState?.probeError) {
        failedThreads.push({
          threadId: entry.displayId,
          error: String(liveState.probeError),
        });
        continue;
      }
      if (!liveState?.exists || liveState.archived) {
        continue;
      }
      if (liveState.running) {
        skippedRunningThreadIds.push(entry.displayId);
        continue;
      }

      const freshReg = useSqliteDirect
        ? (() => {
            const ft = queryTasksByKeys(db, [existingTask.taskKey])[existingTask.taskKey] || null;
            const thr = queryThreadById(db, entry.thread.threadId, { includeTaskPrompt: false });
            const coord = queryCoordinatorByScope(db, scopeCtx.scopeKey);
            return {
              __isDbScopeContext: true,
              __db: db,
              coordinators: coord ? { [coord.key]: coord } : {},
              tasks: ft ? { [ft.taskKey]: ft } : {},
              threads: thr ? { [thr.threadId]: thr } : {},
            };
          })()
        : loadRegistry({ bypassCache: true });
      const freshT = freshReg.threads?.[entry.thread.threadId] || null;
      if (!isThreadLinkedActiveInScope(freshReg, existingTask.taskKey, scopeCtx.scopeKey, freshT)) {
        continue;
      }
      const displayId = resolveTaskThreadDisplayId(freshT, freshReg, entry.displayId);
      if (
        freshT.runState === 'RUN_STATE_RUNNING' ||
        freshT.bucket === 'working' ||
        Boolean(freshT.hasPendingBgTask)
      ) {
        skippedRunningThreadIds.push(displayId);
        continue;
      }

      const targetThread = liveState.thread || freshT;
      const hadWorktree = Boolean(String(targetThread.worktreePath || '').trim());
      try {
        const archRes = await archiveThread(targetThread.threadId, {
          removeWorktree: true,
          deleteBranch: true,
          forceWorktree: false,
          workspacePath: scopeCtx.workspacePath,
          workspaceKey: scopeCtx.scopeKey,
          coordinatorId: scopeCtx.rawCoordId || scopeCtx.coordinatorId,
          conversationId: scopeCtx.rawConvId,
          projectId: scopeCtx.rawProjId || scopeCtx.projectId,
          requireScope: true,
        });
        const archDisplayId =
          archRes?.localId ||
          (archRes?.thread && typeof getThreadDisplayId === 'function'
            ? getThreadDisplayId(archRes.thread)
            : '') ||
          displayId;
        archivedThreadIds.push(archDisplayId);
        if (archRes?.worktreeRemoved) {
          worktreeRemovedCount += 1;
        } else if (hadWorktree && !archRes?.pruned) {
          worktreePreservedCount += 1;
        }
      } catch (err) {
        failedThreads.push({
          threadId: displayId,
          error: err?.message || String(err || 'Failed to archive thread'),
        });
      }
    }

    const taskArchiveRes = mutateUpdateTask({
      scopeCtx,
      taskId: existingTask.taskKey,
      ...(summary !== undefined ? { summary } : {}),
      status: 'archived',
    });

    return {
      ...taskArchiveRes,
      archiveThreads: true,
      threadArchiveSummary: {
        archivedThreadIds,
        skippedRunningThreadIds,
        failedThreads,
        worktreeRemovedCount,
        worktreePreservedCount,
      },
    };
  }

  function mutateLinkThreads({ scopeCtx, taskId, resolvedThreadIds, forceReassign = true }) {
    const cleanTaskId = String(taskId || '').trim();
    if (!cleanTaskId) {
      throw new Error('`taskId` is required.');
    }
    if (!resolvedThreadIds.length) {
      throw new Error('`threadId` or non-empty `threadIds` is required.');
    }
    if (useSqliteDirect) {
      const db = openStoreDb();
      return runInWriteTransaction(db, (txDb) => {
        assertNotRetiredCoordinator(makeDbAuthCtx(txDb), {
          coordinatorId: scopeCtx.rawCoordId || scopeCtx.coordinatorId,
          conversationId: scopeCtx.rawConvId,
        });
        const targetTask = resolveScopedTaskInDb(txDb, scopeCtx.scopeKey, cleanTaskId, {
          expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
        });
        const verifiedThreads = [];
        const prevTaskKeys = new Set();
        for (const tid of resolvedThreadIds) {
          const freshT = queryThreadById(txDb, tid, { includeTaskPrompt: false });
          if (!freshT || !isSameTaskScopeKey(freshT.workspaceKey, scopeCtx.scopeKey)) {
            throw new Error(`Thread "${tid}" is unavailable in scope "${scopeCtx.scopeKey}".`);
          }
          const curTaskKey = String(freshT.taskId || '').trim();
          if (curTaskKey && curTaskKey !== targetTask.taskKey) {
            const existingPrev = queryTasksByKeys(txDb, [curTaskKey])[curTaskKey] || null;
            if (!forceReassign && existingPrev) {
              throw new Error(
                `Thread "${getThreadDisplayId(freshT) || freshT.threadId}" is already linked to task "${getTaskDisplayId(existingPrev)}".`,
              );
            }
            if (existingPrev) prevTaskKeys.add(curTaskKey);
          }
          verifiedThreads.push(freshT);
        }

        const prevTasksMap = prevTaskKeys.size > 0 ? queryTasksByKeys(txDb, [...prevTaskKeys]) : {};
        let monotoneNow = nextIsoAfter(targetTask.updatedAt, new Date().toISOString());
        for (const freshT of verifiedThreads) {
          monotoneNow = nextIsoAfter(freshT.taskLinkUpdatedAt, monotoneNow);
          monotoneNow = nextIsoAfter(targetTask.threadLinks?.[freshT.threadId]?.updatedAt, monotoneNow);
        }
        for (const pt of Object.values(prevTasksMap)) {
          monotoneNow = nextIsoAfter(pt?.updatedAt, monotoneNow);
        }

        const linkRes = linkThreadsToTaskInDb(txDb, {
          taskKey: targetTask.taskKey,
          scopeKey: scopeCtx.scopeKey,
          threadIds: resolvedThreadIds,
          nowIso: monotoneNow,
        });
        const updatedTask = linkRes?.task || targetTask;

        const reassigned = [];
        const linkedThreadIds = [];
        const linkedThreadLocalIds = [];
        const refreshedThreads = [];
        for (const prevT of verifiedThreads) {
          const refreshedT = queryThreadById(txDb, prevT.threadId, { includeTaskPrompt: false }) || prevT;
          refreshedThreads.push(refreshedT);
          linkedThreadIds.push(refreshedT.threadId);
          linkedThreadLocalIds.push(getThreadDisplayId(refreshedT) || refreshedT.threadId);
          const oldTaskId = String(prevT.taskId || '').trim();
          if (oldTaskId && oldTaskId !== updatedTask.taskKey) {
            const prevTask = prevTasksMap[oldTaskId] || null;
            reassigned.push({
              threadId: refreshedT.threadId,
              localId: getThreadDisplayId(refreshedT) || refreshedT.threadId,
              previousTaskId: oldTaskId,
              previousTaskLocalId: prevTask ? getTaskDisplayId(prevTask) : '',
            });
          }
        }

        const fmtCtx = buildSingleTaskFormatCtxFromDb(txDb, updatedTask, refreshedThreads);
        return {
          task: formatFullTaskResult(updatedTask, fmtCtx),
          linkedThreadIds,
          linkedThreadLocalIds,
          previousTaskId: reassigned[0]?.previousTaskId || '',
          previousTaskLocalId: reassigned[0]?.previousTaskLocalId || '',
          reassigned,
        };
      });
    }

    return mutateRegistry((freshReg) => {
      assertNotRetiredCoordinator(freshReg, {
        coordinatorId: scopeCtx.rawCoordId || scopeCtx.coordinatorId,
        conversationId: scopeCtx.rawConvId,
      });
      const targetTask = resolveScopedTaskTarget(freshReg, scopeCtx.scopeKey, cleanTaskId, {
        expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
      });
      const verifiedThreads = [];
      for (const tid of resolvedThreadIds) {
        const freshT = freshReg.threads?.[tid];
        if (!freshT || !isSameTaskScopeKey(freshT.workspaceKey, scopeCtx.scopeKey)) {
          throw new Error(`Thread "${tid}" is unavailable in scope "${scopeCtx.scopeKey}".`);
        }
        if (!forceReassign) {
          const curTaskKey = String(freshT.taskId || '').trim();
          if (curTaskKey && curTaskKey !== targetTask.taskKey && freshReg.tasks?.[curTaskKey]) {
            throw new Error(
              `Thread "${getThreadDisplayId(freshT) || freshT.threadId}" is already linked to task "${getTaskDisplayId(freshReg.tasks[curTaskKey])}".`,
            );
          }
        }
        verifiedThreads.push(freshT);
      }

      const now = new Date().toISOString();
      const reassigned = [];
      const linkedThreadIds = [];
      const linkedThreadLocalIds = [];
      for (const freshT of verifiedThreads) {
        const linkRes = linkThreadIntoTaskRecords(freshReg, targetTask, freshT, now, {
          forceReassign,
        });
        linkedThreadIds.push(freshT.threadId);
        linkedThreadLocalIds.push(getThreadDisplayId(freshT) || freshT.threadId);
        if (linkRes.previousTaskId) {
          reassigned.push({
            threadId: freshT.threadId,
            localId: getThreadDisplayId(freshT) || freshT.threadId,
            previousTaskId: linkRes.previousTaskId,
            previousTaskLocalId: linkRes.previousTaskLocalId,
          });
        }
      }

      return {
        task: formatFullTaskResult(targetTask, freshReg),
        linkedThreadIds,
        linkedThreadLocalIds,
        previousTaskId: reassigned[0]?.previousTaskId || '',
        previousTaskLocalId: reassigned[0]?.previousTaskLocalId || '',
        reassigned,
      };
    });
  }

  function mutateUnlinkThreads({ scopeCtx, taskId = '', resolvedThreadIds }) {
    if (!resolvedThreadIds.length) {
      throw new Error('`threadId` or non-empty `threadIds` is required.');
    }
    const cleanTaskId = String(taskId || '').trim();
    if (useSqliteDirect) {
      const db = openStoreDb();
      return runInWriteTransaction(db, (txDb) => {
        assertNotRetiredCoordinator(makeDbAuthCtx(txDb), {
          coordinatorId: scopeCtx.rawCoordId || scopeCtx.coordinatorId,
          conversationId: scopeCtx.rawConvId,
        });
        const expectedTask = cleanTaskId
          ? resolveScopedTaskInDb(txDb, scopeCtx.scopeKey, cleanTaskId, {
              expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
            })
          : null;

        const verifiedThreads = [];
        for (const tid of resolvedThreadIds) {
          const freshT = queryThreadById(txDb, tid, { includeTaskPrompt: false });
          if (!freshT || !isSameTaskScopeKey(freshT.workspaceKey, scopeCtx.scopeKey)) {
            throw new Error(`Thread "${tid}" is unavailable in scope "${scopeCtx.scopeKey}".`);
          }
          if (expectedTask) {
            const isLinkedToExpected =
              freshT.taskId === expectedTask.taskKey ||
              (Array.isArray(expectedTask.threadIds) && expectedTask.threadIds.includes(freshT.threadId));
            if (!isLinkedToExpected) {
              throw new Error(
                `Thread "${getThreadDisplayId(freshT) || freshT.threadId}" is not linked to task "${getTaskDisplayId(expectedTask)}".`,
              );
            }
          }
          verifiedThreads.push(freshT);
        }

        const now = new Date().toISOString();
        const scopeTasks = queryTasksByScope(txDb, scopeCtx.scopeKey, { includeArchived: true });
        const tasksByKey = Object.fromEntries(scopeTasks.map((tk) => [tk.taskKey, tk]));
        const tidsByOwner = new Map();
        const unlinkedThreadIds = [];
        const unlinkedThreadLocalIds = [];
        const unlinkedFromTaskIds = [];
        const touchedTasks = new Map();

        let globalUnlinkTs = now;
        for (const freshT of verifiedThreads) {
          const ownerKeys = new Set();
          if (freshT.taskId) ownerKeys.add(freshT.taskId);
          if (expectedTask) ownerKeys.add(expectedTask.taskKey);
          for (const taskRec of scopeTasks) {
            if (
              (Array.isArray(taskRec.threadIds) && taskRec.threadIds.includes(freshT.threadId)) ||
              taskRec.threadLinks?.[freshT.threadId]?.state === 'linked'
            ) {
              ownerKeys.add(taskRec.taskKey);
            }
          }
          globalUnlinkTs = nextIsoAfter(freshT.taskLinkUpdatedAt, globalUnlinkTs);
          for (const okKey of ownerKeys) {
            const owner = tasksByKey[okKey];
            if (!owner) continue;
            globalUnlinkTs = nextIsoAfter(owner.threadLinks?.[freshT.threadId]?.updatedAt, globalUnlinkTs);
            globalUnlinkTs = nextIsoAfter(owner.updatedAt, globalUnlinkTs);
            if (!tidsByOwner.has(okKey)) tidsByOwner.set(okKey, []);
            tidsByOwner.get(okKey).push(freshT.threadId);
            if (!unlinkedFromTaskIds.includes(okKey)) unlinkedFromTaskIds.push(okKey);
          }
          unlinkedThreadIds.push(freshT.threadId);
          unlinkedThreadLocalIds.push(getThreadDisplayId(freshT) || freshT.threadId);
        }

        for (const [okKey, tids] of tidsByOwner.entries()) {
          const res = unlinkThreadsFromTaskInDb(txDb, {
            taskKey: okKey,
            threadIds: tids,
            nowIso: globalUnlinkTs,
          });
          if (res?.task) touchedTasks.set(okKey, res.task);
        }

        const primaryTaskKey = expectedTask?.taskKey || [...touchedTasks.keys()][0] || '';
        const refreshedPrimary = primaryTaskKey
          ? touchedTasks.get(primaryTaskKey) || queryTasksByKeys(txDb, [primaryTaskKey])[primaryTaskKey] || null
          : null;
        const fmtCtx = refreshedPrimary ? buildSingleTaskFormatCtxFromDb(txDb, refreshedPrimary) : makeDbAuthCtx(txDb);
        return {
          ...(refreshedPrimary ? { task: formatFullTaskResult(refreshedPrimary, fmtCtx) } : {}),
          unlinkedThreadIds,
          unlinkedThreadLocalIds,
          unlinkedFromTaskIds,
        };
      });
    }

    return mutateRegistry((freshReg) => {
      assertNotRetiredCoordinator(freshReg, {
        coordinatorId: scopeCtx.rawCoordId || scopeCtx.coordinatorId,
        conversationId: scopeCtx.rawConvId,
      });
      const expectedTask = cleanTaskId
        ? resolveScopedTaskTarget(freshReg, scopeCtx.scopeKey, cleanTaskId, {
            expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
          })
        : null;

      const verifiedThreads = [];
      for (const tid of resolvedThreadIds) {
        const freshT = freshReg.threads?.[tid];
        if (!freshT || !isSameTaskScopeKey(freshT.workspaceKey, scopeCtx.scopeKey)) {
          throw new Error(`Thread "${tid}" is unavailable in scope "${scopeCtx.scopeKey}".`);
        }
        if (expectedTask) {
          const isLinkedToExpected =
            freshT.taskId === expectedTask.taskKey ||
            (Array.isArray(expectedTask.threadIds) && expectedTask.threadIds.includes(freshT.threadId));
          if (!isLinkedToExpected) {
            throw new Error(
              `Thread "${getThreadDisplayId(freshT) || freshT.threadId}" is not linked to task "${getTaskDisplayId(expectedTask)}".`,
            );
          }
        }
        verifiedThreads.push(freshT);
      }

      const now = new Date().toISOString();
      const unlinkedThreadIds = [];
      const unlinkedThreadLocalIds = [];
      const unlinkedFromTaskIds = [];
      const touchedTasks = new Map();

      for (const freshT of verifiedThreads) {
        const ownerKeys = new Set();
        if (freshT.taskId) ownerKeys.add(freshT.taskId);
        if (expectedTask) ownerKeys.add(expectedTask.taskKey);
        for (const taskRec of Object.values(freshReg.tasks || {})) {
          if (!taskRec || !isSameTaskScopeKey(taskRec.workspaceKey, scopeCtx.scopeKey)) continue;
          if (
            (Array.isArray(taskRec.threadIds) && taskRec.threadIds.includes(freshT.threadId)) ||
            taskRec.threadLinks?.[freshT.threadId]?.state === 'linked'
          ) {
            ownerKeys.add(taskRec.taskKey);
          }
        }

        let unlinkTs = nextIsoAfter(freshT.taskLinkUpdatedAt, now);
        for (const okKey of ownerKeys) {
          const owner = freshReg.tasks?.[okKey];
          if (!owner) continue;
          unlinkTs = nextIsoAfter(owner.threadLinks?.[freshT.threadId]?.updatedAt, unlinkTs);
          unlinkTs = nextIsoAfter(owner.updatedAt, unlinkTs);
        }

        for (const okKey of ownerKeys) {
          const owner = freshReg.tasks?.[okKey];
          if (!owner) continue;
          if (!owner.threadLinks || typeof owner.threadLinks !== 'object') owner.threadLinks = {};
          owner.threadLinks[freshT.threadId] = { state: 'unlinked', updatedAt: unlinkTs };
          owner.threadIds = (Array.isArray(owner.threadIds) ? owner.threadIds : []).filter(
            (id) => id !== freshT.threadId,
          );
          owner.updatedAt = unlinkTs;
          touchedTasks.set(owner.taskKey, owner);
          if (!unlinkedFromTaskIds.includes(owner.taskKey)) {
            unlinkedFromTaskIds.push(owner.taskKey);
          }
        }

        freshT.taskId = '';
        freshT.taskLinkUpdatedAt = unlinkTs;
        unlinkedThreadIds.push(freshT.threadId);
        unlinkedThreadLocalIds.push(getThreadDisplayId(freshT) || freshT.threadId);
      }

      const primaryTask = expectedTask || [...touchedTasks.values()][0] || null;
      return {
        ...(primaryTask ? { task: formatFullTaskResult(primaryTask, freshReg) } : {}),
        unlinkedThreadIds,
        unlinkedThreadLocalIds,
        unlinkedFromTaskIds,
      };
    });
  }

  function buildScopedTaskListResult(scopeCtx, params = {}, regOverride = null) {
    const reg = regOverride || scopeCtx.reg;
    const rawTaskId = String(params.taskId || '').trim();
    const rawStatus = String(params.status || '').trim().toLowerCase();
    if (rawStatus && rawStatus !== 'all' && !TASK_STATUSES.has(rawStatus)) {
      throw new Error(
        `Invalid task status filter "${params.status}". Expected active, blocked, completed, archived, or all.`,
      );
    }
    const includeArchived =
      parseBooleanParam(params.includeArchived, false) ||
      rawStatus === 'archived' ||
      rawStatus === 'all';
    const includeThreads =
      params.includeThreads !== undefined &&
      params.includeThreads !== null &&
      params.includeThreads !== ''
        ? parseBooleanParam(params.includeThreads, Boolean(rawTaskId))
        : Boolean(rawTaskId);

    const statePayload = buildStateTasksPayload(reg, scopeCtx.scopeKey, null, {
      decorateThread: decorateThreadRecord,
      hasPendingCleanupWorktree,
    });

    if (rawTaskId) {
      const target = resolveScopedTaskTarget(reg, scopeCtx.scopeKey, rawTaskId, {
        expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
      });
      const item = formatFullTaskResult(target, reg, { includeThreads });
      return {
        ok: true,
        scopeKey: scopeCtx.scopeKey,
        projectId: scopeCtx.projectId,
        task: item,
        tasks: [item],
        total: 1,
        archivedTasksCount: statePayload.archivedTasksCount,
        tasksDigest: statePayload.tasksDigest,
      };
    }

    const items = [];
    for (const rawTask of Object.values(reg.tasks || {})) {
      if (!rawTask || typeof rawTask !== 'object' || !isSameTaskScopeKey(rawTask.workspaceKey, scopeCtx.scopeKey)) {
        continue;
      }
      const status = normalizeTaskStatus(rawTask.status, 'active');
      if (!includeArchived && status === 'archived') continue;
      if (rawStatus && rawStatus !== 'all' && status !== rawStatus) continue;
      items.push(formatFullTaskResult(rawTask, reg, { includeThreads }));
    }
    const sorted = sortTaskSummaries(items);

    return {
      ok: true,
      scopeKey: scopeCtx.scopeKey,
      projectId: scopeCtx.projectId,
      tasks: sorted,
      total: sorted.length,
      archivedTasksCount: statePayload.archivedTasksCount,
      tasksDigest: statePayload.tasksDigest,
    };
  }

  async function listTasksForScope(params = {}) {
    const scopeCtx = await resolveTaskScope(params, 'list tasks');
    const regForList = useSqliteDirect
      ? loadScopeTasksCtxFromDb(openStoreDb(), scopeCtx.scopeKey)
      : scopeCtx.reg;
    return buildScopedTaskListResult(scopeCtx, params, regForList);
  }

  async function runCanonicalTaskAction(canonicalAction, { scopeCtx, params = {}, reg }) {
    if (canonicalAction === 'task_list') {
      return buildScopedTaskListResult(scopeCtx, params, reg);
    }

    if (canonicalAction === 'task_create') {
      const refs = parseThreadRefListInput(params.threadId, params.threadIds);
      const resolvedThreads = refs.length
        ? await resolveScopedThreadsBatch(refs, scopeCtx, reg)
        : [];
      return mutateCreateTask({
        scopeCtx,
        title: params.title,
        summary: params.summary ?? '',
        issueRef: params.issueRef ?? '',
        status: params.status,
        resolvedThreadIds: resolvedThreads.map((t) => t.threadId),
      });
    }

    if (canonicalAction === 'task_update') {
      return mutateUpdateTask({
        scopeCtx,
        taskId: params.taskId,
        title: params.title,
        summary: params.summary,
        issueRef: params.issueRef,
        status: params.status,
      });
    }

    if (canonicalAction === 'task_complete') {
      return mutateUpdateTask({
        scopeCtx,
        taskId: params.taskId,
        ...(params.summary !== undefined ? { summary: params.summary } : {}),
        status: 'completed',
      });
    }

    if (canonicalAction === 'task_archive') {
      if (params.archiveThreads === true) {
        return archiveTaskWithThreads({
          scopeCtx,
          taskId: params.taskId,
          summary: params.summary,
          reg,
        });
      }
      return mutateUpdateTask({
        scopeCtx,
        taskId: params.taskId,
        ...(params.summary !== undefined ? { summary: params.summary } : {}),
        status: 'archived',
      });
    }

    if (canonicalAction === 'task_reopen') {
      return mutateUpdateTask({
        scopeCtx,
        taskId: params.taskId,
        ...(params.summary !== undefined ? { summary: params.summary } : {}),
        forceReopen: true,
      });
    }

    if (canonicalAction === 'task_link_thread') {
      const refs = parseThreadRefListInput(params.threadId, params.threadIds);
      if (!refs.length) {
        throw new Error('`threadId` or `threadIds` is required for task_link_thread.');
      }
      const resolvedThreads = await resolveScopedThreadsBatch(refs, scopeCtx, reg);
      const forceReassign = parseBooleanParam(params.forceReassign, true);
      return mutateLinkThreads({
        scopeCtx,
        taskId: params.taskId,
        resolvedThreadIds: resolvedThreads.map((t) => t.threadId),
        forceReassign,
      });
    }

    // task_unlink_thread
    const refs = parseThreadRefListInput(params.threadId, params.threadIds);
    if (!refs.length) {
      throw new Error('`threadId` or `threadIds` is required for task_unlink_thread.');
    }
    const resolvedThreads = await resolveScopedThreadsBatch(refs, scopeCtx, reg);
    return mutateUnlinkThreads({
      scopeCtx,
      taskId: params.taskId || '',
      resolvedThreadIds: resolvedThreads.map((t) => t.threadId),
    });
  }

  async function manageTasks(args = {}) {
    const action = String(args.action || '').trim().toLowerCase();
    if (!['create', 'update', 'list', 'link_thread', 'unlink_thread', 'complete', 'archive'].includes(action)) {
      throw new Error(
        `Invalid action "${args.action || ''}". Expected one of: create, update, list, link_thread, unlink_thread, complete, archive.`,
      );
    }

    if (action === 'list') {
      return listTasksForScope(args);
    }

    const scopeCtx = await resolveTaskScope(args, `manage_tasks(${action})`);
    const canonicalAction = TASK_ACTION_ALIAS_MAP[action];
    const safeParams = action === 'archive' ? { ...args, archiveThreads: false } : args;
    const res = await runCanonicalTaskAction(canonicalAction, {
      scopeCtx,
      params: safeParams,
      reg: scopeCtx.reg,
    });
    return { ok: true, action, scopeKey: scopeCtx.scopeKey, ...res };
  }

  async function executeTaskAction(params = {}) {
    const requestedAction = String(params?.action || '').trim().toLowerCase();
    const canonicalAction = TASK_ACTION_ALIAS_MAP[requestedAction] || '';
    if (!canonicalAction) {
      throw new Error(
        `Unsupported or missing task action: ${requestedAction || '(empty)'}. Expected one of: ${[...TASK_ACTION_SET].join(', ')}.`,
      );
    }

    const { rawWsPath, rawWsKey, rawCoordId, rawConvId, rawProjId } =
      parseAndValidateRawScopeInputs(params, requestedAction);

    if (rawWsPath && !parseStrictWorkspaceInput(rawWsPath)) {
      throw new Error(
        `Invalid workspacePath "${rawWsPath}" for ${requestedAction}: expected an absolute path or valid file:// URI without query/fragment (fail-closed).`,
      );
    }
    const normRawWsKey = rawWsKey ? normalizeTaskScopeKey(rawWsKey) : '';
    if (rawWsKey && !normRawWsKey) {
      throw new Error(`Invalid workspaceKey "${rawWsKey}" for ${requestedAction} (fail-closed).`);
    }
    if (typeof assertValidConversationIdFormat === 'function') {
      if (rawCoordId) assertValidConversationIdFormat(rawCoordId, 'coordinatorId');
      if (rawConvId) assertValidConversationIdFormat(rawConvId, 'conversationId');
    }

    const activeReg = useSqliteDirect ? makeDbAuthCtx() : loadRegistry({ bypassCache: true });
    const isDbCtx = Boolean(activeReg?.__isDbScopeContext);
    const db = isDbCtx ? activeReg.__db || openStoreDb() : null;
    assertNotRetiredCoordinator(activeReg, {
      coordinatorId: rawCoordId,
      conversationId: rawConvId,
    });

    const isKnownCoordConv = (cid) =>
      Boolean(
        cid &&
          (isDbCtx
            ? queryCoordinatorByConversationId(db, cid)
            : Object.values(activeReg.coordinators || {}).some((c) => c?.conversationId === cid)),
      );
    const isKnownWorkerConv = (cid) =>
      Boolean(
        cid &&
          (isDbCtx
            ? queryThreadByConversationId(db, cid, { includeTaskPrompt: false })
            : Object.values(activeReg.threads || {}).some((t) => t?.conversationId === cid)),
      );

    if (rawCoordId && isKnownWorkerConv(rawCoordId) && !isKnownCoordConv(rawCoordId)) {
      throw new Error(
        `Conversation "${rawCoordId}" is a worker thread session and cannot be assigned as Coordinator for ${requestedAction} (fail-closed).`,
      );
    }
    if (rawConvId && isKnownWorkerConv(rawConvId) && !isKnownCoordConv(rawConvId)) {
      throw new Error(
        `Worker thread conversation "${rawConvId}" cannot authorize ${requestedAction} (fail-closed).`,
      );
    }
    const hasPathOrKeyOrProj = Boolean(rawWsPath || normRawWsKey || rawProjId);
    if (!hasPathOrKeyOrProj && (rawCoordId || rawConvId)) {
      const ids = [...new Set([rawConvId, rawCoordId].filter(Boolean))];
      if (!ids.some((cid) => isKnownCoordConv(cid))) {
        throw new Error(`Unable to resolve project scope for ${requestedAction} (fail-closed).`);
      }
    }

    const preScope =
      rawWsPath || rawCoordId || rawConvId || rawProjId
        ? await resolveProjectScope({
            workspacePath: rawWsPath,
            conversationId: rawConvId || rawCoordId,
            coordinatorId: rawCoordId,
            projectId: rawProjId,
            reg: activeReg,
          })
        : null;

    const auth = await finalizeAuthorizedCoordinatorScope({
      reg: activeReg,
      scope: preScope,
      rawWsPath,
      rawWsKey: normRawWsKey || rawWsKey,
      rawCoordId,
      rawConvId,
      rawProjId,
      rejectWorkerTarget: true,
      actionLabel: requestedAction,
    });

    const effectiveScopeKey = normalizeTaskScopeKey(auth.scopeKey);
    if (!effectiveScopeKey) {
      throw new Error(`Unable to resolve project scope for ${requestedAction} (fail-closed).`);
    }

    const scopeCtx = {
      reg: auth.reg,
      scopeKey: effectiveScopeKey,
      projectId:
        rawProjId ||
        (auth.coordRecord?.projectId && auth.coordRecord.projectId !== 'outside-of-project'
          ? auth.coordRecord.projectId
          : '') ||
        (auth.scope?.projectId && auth.scope.projectId !== 'outside-of-project'
          ? auth.scope.projectId
          : '') ||
        '',
      coordinatorId: auth.registeredCoordId,
      workspacePath: rawWsPath || auth.scope?.baseDir || auth.coordRecord?.repoRoot || auth.coordRecord?.workspacePath || '',
      rawWsKey: normRawWsKey || rawWsKey,
      rawCoordId: rawCoordId || auth.registeredCoordId,
      rawConvId,
      rawProjId,
    };

    const effectiveRegForAction =
      isDbCtx && canonicalAction === 'task_list'
        ? loadScopeTasksCtxFromDb(db, effectiveScopeKey)
        : auth.reg;

    const res = await runCanonicalTaskAction(canonicalAction, {
      scopeCtx: { ...scopeCtx, reg: effectiveRegForAction },
      params,
      reg: effectiveRegForAction,
    });
    return {
      ok: true,
      action: requestedAction,
      scopeKey: scopeCtx.scopeKey,
      coordinatorId: auth.registeredCoordId,
      ...res,
    };
  }

  return {
    manageTasks,
    listTasksForScope,
    executeTaskAction,
  };
}

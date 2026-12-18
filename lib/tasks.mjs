import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  allocateAndCreateTaskWithLinksInDb,
  claimInFlightLockInDb,
  hasAnyThreadOrDecisionInScope,
  linkThreadsToTaskInDb,
  openStoreDb,
  queryActiveThreadsByScope,
  queryActiveInFlightLockInDb,
  queryArchivedLinkedThreadsForActiveTasks,
  queryArchivedTasksForDigestByScope,
  queryCoordinatorByConversationId,
  queryCoordinatorByProjectId,
  queryCoordinatorByScope,
  queryDistinctScopesByProjectIdInDb,
  queryPendingDecisionsByScope,
  queryTaskByRefInScope,
  queryTasksByKeys,
  queryTasksByScope,
  queryThreadByConversationId,
  queryThreadById,
  queryThreadByLocalIdInScope,
  queryThreadsByIds,
  releaseInFlightLockInDb,
  runInWriteTransaction,
  unlinkThreadsFromTaskInDb,
  updateTaskDossierFieldsInDb,
  updateTaskLastDossierRefreshInDb,
  updateThreadFieldsOptimistic,
  upsertTaskInDb,
} from './db.mjs';
import { getThreadEngineType, normalizeEngineType } from './engines/index.mjs';
import { assertNotTmpdirWorkspaceInDefaultHostState, getAppDataDir, getStateDir } from './ls-client.mjs';
import {
  ensureGitExcludeSync,
  withMemoryLock,
  writeMemoryFileAtomic,
} from './memory.mjs';
import {
  DOSSIER_LOCALE_ZH_RE,
  DOSSIER_SECTION_DEFS,
  DOSSIER_SECTION_ORDER,
  TASK_TODO_ACTIONS,
  TASK_TODO_LINE_RE,
  TASK_TODO_LIST_DEFAULT_LIMIT,
  TASK_TODO_LIST_MAX_LIMIT,
  TASK_TODO_TEXT_MAX_LEN,
  TASK_TODO_THREAD_REF_RE,
  TODO_CRUD_ACTIONS,
  applyChecklistDocTodoMutation,
  applyTodoMutationToMarkdown,
  applyTodoOpsToMarkdown,
  attachTodoOccurrences,
  buildDossierError,
  computeDossierContentSha256,
  detectDossierLang,
  detectTodoPriorityTag,
  extractMarkdownDocumentTitle,
  extractTodoLinkedThreadIds,
  isDossierPlaceholderTextLine,
  measureTodoIndentWidth,
  normalizeEol,
  parseDossierRoadmapSummary,
  parseNonNegativeIntSelector,
  parseOptionalBooleanStrict,
  parseTaskDossierTodos,
  parseTodoLineHashSelector,
  queryTodosFromScanned,
  resolveDossierSectionKeyFromHeading,
  resolveTodoSelector,
  scanMarkdownTodos,
  scanTaskDossierTodos,
  splitLinesPreservingEol,
  stepFenceState,
  stripTrailingHeadingHashes,
  trimEdgeBlankLines,
  trimEdgeNewlines,
  trimTrailingNewlines,
  validateTodoNoteLineInput,
  validateTodoNotesArray,
  validateTodoTextInput,
} from './task-todos.mjs';

export {
  TASK_TODO_TEXT_MAX_LEN,
  TODO_CRUD_ACTIONS,
  applyChecklistDocTodoMutation,
  applyTodoMutationToMarkdown,
  applyTodoOpsToMarkdown,
  computeDossierContentSha256,
  extractMarkdownDocumentTitle,
  parseDossierRoadmapSummary,
  parseTaskDossierTodos,
  queryTodosFromScanned,
  scanMarkdownTodos,
  scanTaskDossierTodos,
};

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
export const TASK_TITLE_MAX_LEN = 140;
export const TASK_SUMMARY_MAX_LEN = 400;
export const TASK_COMPACT_SUMMARY_MAX_LEN = 200;
export const TASK_ISSUE_REF_MAX_LEN = 200;
export const TASK_LABELS_MAX_COUNT = 12;
export const TASK_LABEL_MAX_LEN = 32;
export const TASK_DOSSIER_MAX_BYTES = 256 * 1024;
export const TASK_DOCS_MAX_COUNT = 20;
export const TASK_DOC_URL_MAX_LEN = 500;
export const TASK_DOC_LABEL_MAX_LEN = 120;
export const TASK_ROADMAP_NEXT_TODO_MAX_LEN = 120;
export const VALID_TASK_DOC_KINDS = new Set(['file', 'doc', 'plan', 'spec', 'reference', 'memory', 'dossier', 'url']);
export const TASK_DOSSIER_SECTIONS = new Set(['background', 'solution', 'timeline', 'todos', 'docs', 'full']);
export const DOSSIER_BEGIN_MARKER = '<!-- APT_DOSSIER_BEGIN -->';
export const DOSSIER_END_MARKER = '<!-- APT_DOSSIER_END -->';
export const DOSSIER_DELTA_BEGIN_MARKER = '<!-- APT_DOSSIER_DELTA_BEGIN -->';
export const DOSSIER_DELTA_END_MARKER = '<!-- APT_DOSSIER_DELTA_END -->';
export const DOSSIER_REFRESH_MODES = new Set(['delta', 'full']);
export function normalizeOptionalDossierRefreshMode(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw buildDossierError(
      'Invalid `refreshMode`: expected "delta" or "full".',
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  const norm = raw.trim().toLowerCase();
  if (!norm) return '';
  if (!DOSSIER_REFRESH_MODES.has(norm)) {
    throw buildDossierError(
      `Invalid refreshMode "${raw}". Expected "delta" or "full".`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  return norm;
}
export const THREAD_PURPOSE_TASK_DOSSIER_REFRESH = 'task_dossier_refresh';

export const DOSSIER_AUTO_REFRESH_MODES = new Set(['off', 'milestone', 'complete_only']);
export const DOSSIER_AUTO_REFRESH_DEFAULTS = Object.freeze({
  mode: 'complete_only',
  cooldownMs: 5 * 60 * 1000,
  requireReview: false,
});
export const DOSSIER_AUTO_REFRESH_LIMITS = Object.freeze({
  cooldownMs: Object.freeze({ min: 60_000, max: 3_600_000 }),
});
const DOSSIER_AUTO_TIMELINE_EVENT_KINDS = new Set([
  'thread_completed',
  'thread_archived',
  'task_completed',
  'task_reopened',
  'doc_attached',
]);
const DOSSIER_AUTO_TIMELINE_RECENT_KEYS_MAX = 64;
const DOSSIER_AUTO_PROJECT_LOCK_TTL_MS = 30_000;
const DOSSIER_WRITE_LEDGER_MAX = 32;
const DOSSIER_LEDGER_TOUCHED_TODO_IDS_MAX = 256;
const DOSSIER_LEDGER_SHA256_RE = /^[0-9a-f]{64}$/;
const DOSSIER_LEDGER_REPLAYABLE_KINDS = new Set([
  'timeline_sync',
  'doc_attached',
  'task_lifecycle',
]);
const DOSSIER_LEDGER_KINDS = new Set([
  'timeline_sync',
  'doc_attached',
  'doc_detached',
  'task_lifecycle',
  'todo_edit',
  'todo_crud',
  'coordinator_update',
  'bg_refresh_apply',
  'background_refresh',
  'review_apply',
  'dossier_init',
]);
const DOSSIER_CONFLICT_DETAIL_KINDS = new Set([
  'external_manual',
  'todo_overlap',
  'section_overlap',
  'timeline_sync',
]);
const DOSSIER_DELTA_TIMELINE_MAX = 20;
const DOSSIER_DELTA_TIMELINE_ITEM_MAX_LEN = 500;
const DOSSIER_DELTA_SUMMARY_MAX_LEN = 300;
const DOSSIER_DELTA_TODO_OPS_MAX = 50;
const DOSSIER_DELTA_SECTION_MAX_BYTES = 32 * 1024;
const DOSSIER_DELTA_DOCS_MAX = 10;
const DOSSIER_DELTA_ALLOWED_SECTIONS = new Set(['background', 'solution']);
export const MAX_DOSSIER_REFRESH_PROMPT_BYTES = 96 * 1024;
const DOSSIER_RECENT_MANUAL_WRITE_SILENCE_MS = 120_000;
const DOSSIER_SKELETON_TRIGGER_BYTES = 32 * 1024;
const DOSSIER_SKELETON_MAX_BYTES = 16 * 1024;
const DOSSIER_PROMPT_HEADER_MAX_BYTES = 6 * 1024;
const DOSSIER_PROMPT_DOCS_MAX_BYTES = 4 * 1024;
const DOSSIER_PROMPT_THREADS_MAX_BYTES = 36 * 1024;
const DOSSIER_PROMPT_DOSSIER_MAX_BYTES = 48 * 1024;
const DOSSIER_PROMPT_HISTORY_CAP = 15;

export function parseDossierRequireReviewFlag(rawVal) {
  if (rawVal === undefined || rawVal === null || rawVal === '') return null;
  if (typeof rawVal === 'boolean') return rawVal;
  if (typeof rawVal === 'number') {
    if (rawVal === 1) return true;
    if (rawVal === 0) return false;
    return null;
  }
  if (typeof rawVal !== 'string') return null;
  const s = rawVal.trim().toLowerCase();
  if (!s || s === 'inherit' || s === 'default' || s === 'global') return null;
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on' || s === 'review' || s === 'manual') {
    return true;
  }
  if (s === 'false' || s === '0' || s === 'no' || s === 'off' || s === 'auto') {
    return false;
  }
  return null;
}

export function validateDossierAutoRefreshPatchInput(rawPatch, { isProjectOverride = false } = {}) {
  if (rawPatch === null) {
    return { ok: true, value: null };
  }
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    return { ok: false, error: 'Invalid dossierAutoRefresh payload: expected an object or null.' };
  }
  if ('requireReview' in rawPatch && rawPatch.requireReview !== undefined) {
    const rr = rawPatch.requireReview;
    const isInheritToken =
      rr === null ||
      rr === '' ||
      (typeof rr === 'string' &&
        ['inherit', 'default', 'global'].includes(rr.trim().toLowerCase()));
    if (
      (!isProjectOverride && isInheritToken) ||
      (!isInheritToken && parseDossierRequireReviewFlag(rr) === null)
    ) {
      return {
        ok: false,
        error: `Invalid dossierAutoRefresh.requireReview value: expected boolean${isProjectOverride ? ' or inherit/null' : ''}.`,
      };
    }
  }
  return { ok: true, value: rawPatch };
}

function clampDossierCooldownMs(rawVal) {
  if (rawVal === undefined || rawVal === null || rawVal === '') return null;
  const s = String(rawVal).trim().toLowerCase();
  if (!s || s === 'inherit' || s === 'default' || s === 'global') return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n)) return null;
  return Math.min(
    DOSSIER_AUTO_REFRESH_LIMITS.cooldownMs.max,
    Math.max(DOSSIER_AUTO_REFRESH_LIMITS.cooldownMs.min, Math.round(n)),
  );
}

/**
 * Normalize and clamp task dossier auto-refresh settings (`mode`, `cooldownMs` / `cooldownMin`, `requireReview`).
 */
export function normalizeDossierAutoRefreshConfig(raw, { isProjectOverride = false } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawMode = String(src.mode ?? '').trim().toLowerCase();
  const validMode = DOSSIER_AUTO_REFRESH_MODES.has(rawMode) ? rawMode : '';

  let parsedCooldown = null;
  if ('cooldownMs' in src) {
    parsedCooldown = clampDossierCooldownMs(src.cooldownMs);
  }
  if (parsedCooldown === null && 'cooldownMin' in src) {
    const rawMin = src.cooldownMin;
    if (rawMin !== undefined && rawMin !== null && rawMin !== '') {
      const minStr = String(rawMin).trim().toLowerCase();
      if (minStr && minStr !== 'inherit' && minStr !== 'default' && minStr !== 'global') {
        const minNum = Number(rawMin);
        if (Number.isFinite(minNum)) {
          parsedCooldown = clampDossierCooldownMs(minNum * 60_000);
        }
      }
    }
  }

  const parsedRequireReview =
    'requireReview' in src ? parseDossierRequireReviewFlag(src.requireReview) : null;

  if (isProjectOverride) {
    const out = {};
    if (validMode) out.mode = validMode;
    if (parsedCooldown !== null) out.cooldownMs = parsedCooldown;
    if (parsedRequireReview !== null) out.requireReview = parsedRequireReview;
    return out;
  }

  return {
    mode: validMode || DOSSIER_AUTO_REFRESH_DEFAULTS.mode,
    cooldownMs:
      parsedCooldown !== null ? parsedCooldown : DOSSIER_AUTO_REFRESH_DEFAULTS.cooldownMs,
    requireReview:
      parsedRequireReview !== null
        ? parsedRequireReview
        : DOSSIER_AUTO_REFRESH_DEFAULTS.requireReview,
  };
}

export function hasDossierAutoRefreshOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return Object.keys(normalizeDossierAutoRefreshConfig(raw, { isProjectOverride: true })).length > 0;
}

export function mergeDossierAutoRefreshPatch(
  existingRaw,
  patchRaw,
  { isProjectOverride = false } = {},
) {
  if (patchRaw === null) {
    return isProjectOverride
      ? null
      : normalizeDossierAutoRefreshConfig({}, { isProjectOverride: false });
  }
  const prev =
    existingRaw && typeof existingRaw === 'object' && !Array.isArray(existingRaw)
      ? existingRaw
      : {};
  const patch =
    patchRaw && typeof patchRaw === 'object' && !Array.isArray(patchRaw) ? patchRaw : {};
  const merged = {};
  if ('mode' in patch) {
    merged.mode = patch.mode;
  } else if ('mode' in prev) {
    merged.mode = prev.mode;
  }
  if ('cooldownMs' in patch && patch.cooldownMs !== undefined) {
    merged.cooldownMs = patch.cooldownMs;
    if (
      (patch.cooldownMs === null || patch.cooldownMs === '') &&
      'cooldownMin' in patch &&
      patch.cooldownMin !== undefined
    ) {
      merged.cooldownMin = patch.cooldownMin;
    }
  } else if ('cooldownMin' in patch && patch.cooldownMin !== undefined) {
    merged.cooldownMin = patch.cooldownMin;
  } else if ('cooldownMs' in prev) {
    merged.cooldownMs = prev.cooldownMs;
  } else if ('cooldownMin' in prev) {
    merged.cooldownMin = prev.cooldownMin;
  }
  if ('requireReview' in patch && patch.requireReview !== undefined) {
    merged.requireReview = patch.requireReview;
  } else if ('requireReview' in prev) {
    merged.requireReview = prev.requireReview;
  }
  return normalizeDossierAutoRefreshConfig(merged, { isProjectOverride });
}

export function resolveEffectiveDossierAutoRefreshConfig(
  settings = null,
  scopeKey = '',
  workspacePath = '',
) {
  const doc = settings && typeof settings === 'object' ? settings : {};
  const globalCfg = normalizeDossierAutoRefreshConfig(doc.dossierAutoRefresh, {
    isProjectOverride: false,
  });

  let projectRaw = null;
  const projectsMap = doc.projects && typeof doc.projects === 'object' ? doc.projects : null;
  if (projectsMap && (scopeKey || workspacePath)) {
    const candidates = [scopeKey, workspacePath].filter(Boolean);
    for (const c of candidates) {
      if (Object.prototype.hasOwnProperty.call(projectsMap, c) && projectsMap[c]?.dossierAutoRefresh) {
        projectRaw = projectsMap[c].dossierAutoRefresh;
        break;
      }
    }
    if (!projectRaw) {
      const normalizedTargets = new Set(
        candidates
          .map((c) => (isFilesystemPathKey(c) ? normalizeKey(c) : String(c).trim()))
          .filter(Boolean),
      );
      for (const [k, v] of Object.entries(projectsMap)) {
        if (!v || typeof v !== 'object' || !v.dossierAutoRefresh) continue;
        const nk = isFilesystemPathKey(k) ? normalizeKey(k) : String(k).trim();
        if (normalizedTargets.has(nk)) {
          projectRaw = v.dossierAutoRefresh;
          break;
        }
      }
    }
  }

  const projectOverride = normalizeDossierAutoRefreshConfig(projectRaw, {
    isProjectOverride: true,
  });
  const hasProjectOverride = Object.keys(projectOverride).length > 0;
  const merged = normalizeDossierAutoRefreshConfig(
    { ...globalCfg, ...projectOverride },
    { isProjectOverride: false },
  );
  return {
    ...merged,
    cooldownMin: Math.round(merged.cooldownMs / 60_000),
    source: hasProjectOverride ? 'project' : 'global',
    hasProjectOverride,
    global: globalCfg,
    project: projectOverride,
  };
}

export function isTaskDossierRefreshThread(thread) {
  return Boolean(
    thread &&
      typeof thread === 'object' &&
      thread.purpose === THREAD_PURPOSE_TASK_DOSSIER_REFRESH,
  );
}

export function normalizeDossierTriggerSource(raw) {
  const norm = String(raw || '').trim().toLowerCase();
  if (norm === 'auto' || norm === 'coordinator') return norm;
  return 'manual';
}

export function buildDossierCandidatePreview(content, maxChars = 400) {
  const clean = normalizeEol(String(content || ''))
    .replace(/\u00b7+/g, '-')
    .trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function sanitizeTouchedSections(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const s = String(item || '').trim().toLowerCase();
    if (!s || !TASK_DOSSIER_SECTIONS.has(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 6) break;
  }
  return out;
}

function sanitizeTouchedTodoIdsWithOverflow(
  raw,
  { maxCount = DOSSIER_LEDGER_TOUCHED_TODO_IDS_MAX, initialOverflow = false } = {},
) {
  let overflow = Boolean(initialOverflow);
  if (!Array.isArray(raw) || raw.length === 0) {
    return { todoIds: [], overflow };
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const s = typeof item === 'string' ? item.replace(/[\r\n\x00-\x1f\x7f]+/g, '').trim() : '';
    if (!s || seen.has(s)) continue;
    seen.add(s);
    if (out.length >= maxCount) {
      overflow = true;
      break;
    }
    out.push(s.slice(0, 64));
  }
  return { todoIds: out, overflow };
}

function sanitizeTouchedTodoIds(raw, maxCount = DOSSIER_LEDGER_TOUCHED_TODO_IDS_MAX) {
  return sanitizeTouchedTodoIdsWithOverflow(raw, { maxCount }).todoIds;
}

function sanitizeDossierLedgerDocEntry(rawDoc) {
  if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) return null;
  const norm = normalizeTaskDocEntry(rawDoc);
  if (!norm) return null;
  return {
    kind: norm.kind,
    label: norm.label,
    target: norm.target,
  };
}

function normalizeDossierWriteLedgerEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawBefore = raw.beforeHash === undefined || raw.beforeHash === null ? '' : String(raw.beforeHash).trim().toLowerCase();
  if (rawBefore !== '' && !DOSSIER_LEDGER_SHA256_RE.test(rawBefore)) return null;
  const afterHash = String(raw.afterHash || '').trim().toLowerCase();
  if (!DOSSIER_LEDGER_SHA256_RE.test(afterHash)) return null;
  const kind = String(raw.kind || '').trim().toLowerCase();
  if (!DOSSIER_LEDGER_KINDS.has(kind)) return null;
  const ts = typeof raw.ts === 'string' ? raw.ts.replace(/[\r\n\x00-\x1f\x7f]+/g, '').trim().slice(0, 64) : '';
  const threadId =
    typeof raw.threadId === 'string'
      ? raw.threadId.replace(/[\r\n\x00-\x1f\x7f]+/g, '').trim().slice(0, 96)
      : '';
  const seqNum = Number(raw.seq);
  const seq = Number.isInteger(seqNum) && seqNum > 0 ? seqNum : 0;
  const touchedSections = sanitizeTouchedSections(raw.touchedSections);
  const { todoIds: touchedTodoIds, overflow: todosTouchedOverflow } =
    sanitizeTouchedTodoIdsWithOverflow(raw.touchedTodoIds, {
      maxCount: DOSSIER_LEDGER_TOUCHED_TODO_IDS_MAX,
      initialOverflow: raw.todosTouchedOverflow === true,
    });

  const entry = {
    ...(seq > 0 ? { seq } : {}),
    beforeHash: rawBefore,
    afterHash,
    kind,
    ts,
    ...(threadId ? { threadId } : {}),
    ...(touchedSections.length > 0 ? { touchedSections } : {}),
    ...(touchedTodoIds.length > 0 ? { touchedTodoIds } : {}),
    ...(todosTouchedOverflow ? { todosTouchedOverflow: true } : {}),
  };
  const sectionMode =
    typeof raw.sectionMode === 'string' ? raw.sectionMode.trim().toLowerCase() : '';
  if (sectionMode === 'append' || sectionMode === 'replace') {
    entry.sectionMode = sectionMode;
  }
  const refreshProtocol =
    typeof raw.refreshProtocol === 'string' ? raw.refreshProtocol.trim().toLowerCase() : '';
  if (refreshProtocol === 'delta_v1' || refreshProtocol === 'full_v1') {
    entry.refreshProtocol = refreshProtocol;
  }
  if (kind === 'doc_detached') {
    const docEntry = sanitizeDossierLedgerDocEntry(raw.docEntry);
    const rawDocTarget =
      typeof raw.docTarget === 'string'
        ? raw.docTarget.replace(/[\r\n\x00-\x1f\x7f]+/g, '').trim().slice(0, TASK_DOC_URL_MAX_LEN)
        : '';
    const docTarget = rawDocTarget || docEntry?.target || '';
    if (docTarget) entry.docTarget = docTarget;
    if (docEntry) entry.docEntry = docEntry;
  }
  if (DOSSIER_LEDGER_REPLAYABLE_KINDS.has(kind)) {
    const eventKind =
      typeof raw.eventKind === 'string'
        ? raw.eventKind.replace(/[\r\n\x00-\x1f\x7f]+/g, '').trim().toLowerCase().slice(0, 48)
        : '';
    const entryLine =
      typeof raw.entryLine === 'string'
        ? normalizeEol(raw.entryLine).replace(/\n+/g, ' ').replace(/\u00b7+/g, '-').trim().slice(0, 500)
        : '';
    const docEntry = sanitizeDossierLedgerDocEntry(raw.docEntry);
    if (eventKind) entry.eventKind = eventKind;
    if (entryLine) entry.entryLine = entryLine;
    if (docEntry) entry.docEntry = docEntry;
  }
  return entry;
}

export function normalizeDossierWriteLedger(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  for (const item of raw) {
    const clean = normalizeDossierWriteLedgerEntry(item);
    if (clean) out.push(clean);
  }
  return out.slice(-DOSSIER_WRITE_LEDGER_MAX);
}

function appendDossierWriteLedgerInExtra(extra, entryInput) {
  const target = extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {};
  const prev = normalizeDossierWriteLedger(target.dossierWriteLedger);
  const maxSeq = prev.reduce((acc, item) => Math.max(acc, Number(item.seq) || 0), 0);
  const clean = normalizeDossierWriteLedgerEntry({
    ...entryInput,
    seq: maxSeq + 1,
  });
  if (clean) {
    target.dossierWriteLedger = [...prev, clean].slice(-DOSSIER_WRITE_LEDGER_MAX);
  }
  return target;
}

function findContiguousDossierLedgerChain(entries, expectedBaseSha256, currentSha256) {
  const m = Array.isArray(entries) ? entries.length : 0;
  if (m === 0) return null;
  for (let startIdx = m - 1; startIdx >= 0; startIdx -= 1) {
    const first = entries[startIdx];
    if (!first || first.beforeHash !== expectedBaseSha256) continue;
    if (first.afterHash === currentSha256) {
      return [first];
    }
    const visited = new Uint8Array(m);
    const parent = new Int32Array(m);
    parent.fill(-1);
    const queue = [startIdx];
    visited[startIdx] = 1;
    let qHead = 0;
    while (qHead < queue.length) {
      const u = queue[qHead++];
      const needBefore = entries[u].afterHash;
      for (let v = u + 1; v < m; v += 1) {
        if (visited[v] || entries[v].beforeHash !== needBefore) continue;
        visited[v] = 1;
        parent[v] = u;
        if (entries[v].afterHash === currentSha256) {
          const chain = [];
          let cur = v;
          while (cur >= 0) {
            chain.push(entries[cur]);
            cur = parent[cur];
          }
          chain.reverse();
          return chain;
        }
        queue.push(v);
      }
    }
  }
  return null;
}

function classifyNonReplayableConflictSource(chain) {
  if (!Array.isArray(chain) || chain.length === 0) return 'external_manual';
  const nonReplayable = chain.filter(
    (h) => !DOSSIER_LEDGER_REPLAYABLE_KINDS.has(h.kind) || !String(h.entryLine || '').trim(),
  );
  for (let i = nonReplayable.length - 1; i >= 0; i -= 1) {
    const kind = nonReplayable[i].kind;
    if (kind === 'todo_edit' || kind === 'todo_crud') return 'todo_edit';
    if (
      kind === 'coordinator_update' ||
      kind === 'bg_refresh_apply' ||
      kind === 'background_refresh' ||
      kind === 'review_apply' ||
      kind === 'dossier_init'
    ) {
      return 'coordinator_update';
    }
  }
  return 'external_manual';
}

/**
 * Resolve the canonical `conflictSource` from an `evaluateDossierHashChain()` result, falling
 * back to `'timeline_sync'` only when a full replayable Layer 1 chain exists.
 */
function resolveChainFallbackConflictSource(chainEval) {
  const direct = String(chainEval?.conflictSource || '').trim();
  if (direct) return direct;
  return chainEval?.kind === 'replayable' ? 'timeline_sync' : 'external_manual';
}

/**
 * Recompute `conflictSource` relative to an authoritative base snapshot hash (`baseSha256` ->
 * `currentSha256`) so subsequent Layer 1 writes never mask an earlier manual/explicit conflict.
 */
function resolveConflictSourceFromBase({
  ledger = [],
  baseSha256 = undefined,
  currentSha256 = '',
  baseLedgerSeq = null,
  fallbackSource = 'external_manual',
} = {}) {
  const expBase =
    baseSha256 !== undefined && baseSha256 !== null
      ? String(baseSha256).trim().toLowerCase()
      : '';
  const curSha = String(currentSha256 || '').trim().toLowerCase();
  if (!expBase || expBase === curSha) {
    return String(fallbackSource || 'external_manual').trim() || 'external_manual';
  }
  const chainEval = evaluateDossierHashChain({
    ledger,
    expectedBaseSha256: expBase,
    currentSha256: curSha,
    baseLedgerSeq,
  });
  return resolveChainFallbackConflictSource(chainEval);
}

export function normalizeDossierConflictDetail(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = String(raw.kind || '').trim().toLowerCase();
  if (!DOSSIER_CONFLICT_DETAIL_KINDS.has(kind)) return null;
  const todoIds = sanitizeTouchedTodoIds(raw.todoIds);
  const sections = sanitizeTouchedSections(raw.sections);
  return {
    kind,
    todoIds,
    sections,
  };
}

/**
 * Evaluate the hash chain from `expectedBaseSha256` to `currentSha256` against the bounded
 * task dossier write ledger.
 *
 * @returns {{ kind: 'exact'|'replayable'|'blocked'|'broken', replayHops: object[], chainEntries: object[], conflictSource: string }}
 */
export function evaluateDossierHashChain({
  ledger = [],
  expectedBaseSha256 = undefined,
  currentSha256 = '',
  baseLedgerSeq = null,
} = {}) {
  if (expectedBaseSha256 === undefined || expectedBaseSha256 === null) {
    return { kind: 'exact', replayHops: [], chainEntries: [], conflictSource: '' };
  }
  const expBase = String(expectedBaseSha256).trim().toLowerCase();
  const curSha = String(currentSha256 || '').trim().toLowerCase();
  if (expBase === curSha) {
    return { kind: 'exact', replayHops: [], chainEntries: [], conflictSource: '' };
  }

  const entries = normalizeDossierWriteLedger(ledger);
  const hasSeqEntries = entries.some((e) => Number.isInteger(e.seq) && e.seq > 0);
  const scopedEntries =
    Number.isInteger(baseLedgerSeq) && baseLedgerSeq >= 0 && hasSeqEntries
      ? entries.filter((e) => !Number.isInteger(e.seq) || e.seq <= 0 || e.seq > baseLedgerSeq)
      : entries;

  const chain = findContiguousDossierLedgerChain(scopedEntries, expBase, curSha);
  if (!chain || chain.length === 0) {
    return { kind: 'broken', replayHops: [], chainEntries: [], conflictSource: 'external_manual' };
  }
  const allReplayable = chain.every(
    (h) => DOSSIER_LEDGER_REPLAYABLE_KINDS.has(h.kind) && Boolean(String(h.entryLine || '').trim()),
  );
  if (allReplayable) {
    return { kind: 'replayable', replayHops: chain, chainEntries: chain, conflictSource: '' };
  }
  return {
    kind: 'blocked',
    replayHops: [],
    chainEntries: chain,
    conflictSource: classifyNonReplayableConflictSource(chain),
  };
}

const DOSSIER_DRAFT_SHA256_RE = /^[0-9a-f]{64}$/;
const DOSSIER_DRAFT_LOCAL_ID_RE = /^[a-zA-Z0-9._-]+$/;

function assertPathStrictlyInsideBase(baseAbs, targetAbs, label = 'draft path') {
  const rel = relative(baseAbs, targetAbs);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw buildDossierError(`Refusing unsafe ${label} outside allowed draft directory.`, {
      code: 'unsafe_path',
      statusCode: 400,
    });
  }
  return rel;
}

function assertNonSymlinkDirWithin(rootReal, dirAbs, label = 'draft directory') {
  const st = lstatSync(dirAbs);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw buildDossierError(`Refusing symlink or non-directory ${label}.`, {
      code: 'unsafe_path',
      statusCode: 400,
    });
  }
  const realDir = realpathSync(dirAbs);
  if (realDir !== rootReal) {
    assertPathStrictlyInsideBase(rootReal, realDir, label);
  }
  return realDir;
}

export function resolveTaskDossierDraftDir({ stateDir = '', scopeKey = '', task = null } = {}) {
  const effStateDir = String(stateDir || getStateDir() || '').trim();
  if (!effStateDir) {
    throw buildDossierError('State directory unavailable for task dossier drafts.', {
      code: 'scope_required',
      statusCode: 403,
    });
  }
  const effectiveScope = normalizeTaskScopeKey(scopeKey || task?.workspaceKey || '') ||
    String(scopeKey || task?.workspaceKey || '').trim();
  if (!effectiveScope) {
    throw buildDossierError('Project scope is required for task dossier drafts.', {
      code: 'scope_required',
      statusCode: 403,
    });
  }
  const stateAbs = resolve(effStateDir);
  const draftRootAbs = resolve(stateAbs, 'task-dossier-drafts');
  assertPathStrictlyInsideBase(stateAbs, draftRootAbs, 'draft root');
  const scopeHash16 = hashScopeKey16(effectiveScope);
  if (!/^[0-9a-f]{16}$/.test(scopeHash16)) {
    throw buildDossierError('Invalid scope hash for task dossier draft directory.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const scopeDirAbs = resolve(draftRootAbs, scopeHash16);
  assertPathStrictlyInsideBase(draftRootAbs, scopeDirAbs, 'scope draft directory');
  return {
    stateDir: stateAbs,
    draftRootAbs,
    scopeHash16,
    scopeDirAbs,
  };
}

export function resolveTaskDossierDraftPath({
  stateDir = '',
  scopeKey = '',
  task = null,
  candidateSha256 = '',
} = {}) {
  const localId = getTaskDisplayId(task) || sanitizeSingleLineTaskText(task?.taskKey || '', 40);
  if (
    !localId ||
    localId === '.' ||
    localId === '..' ||
    !DOSSIER_DRAFT_LOCAL_ID_RE.test(localId)
  ) {
    throw buildDossierError('Cannot resolve safe localId for task dossier draft.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const cleanSha = String(candidateSha256 || '').trim().toLowerCase();
  if (!DOSSIER_DRAFT_SHA256_RE.test(cleanSha)) {
    throw buildDossierError('Valid 64-char hex candidateSha256 is required for dossier draft.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const sha16 = cleanSha.slice(0, 16);
  const { draftRootAbs, scopeHash16, scopeDirAbs } = resolveTaskDossierDraftDir({
    stateDir,
    scopeKey,
    task,
  });
  const fileName = `${localId}.${sha16}.md`;
  const absPath = resolve(scopeDirAbs, fileName);
  assertPathStrictlyInsideBase(scopeDirAbs, absPath, 'draft file');
  assertPathStrictlyInsideBase(draftRootAbs, absPath, 'draft file');
  return {
    localId,
    candidateSha256: cleanSha,
    candidateSha16: sha16,
    fileName,
    draftRootAbs,
    scopeHash16,
    scopeDirAbs,
    absPath,
  };
}

export function cleanupTaskDossierDraftFiles({
  stateDir = '',
  scopeKey = '',
  task = null,
  keepCandidateSha256 = '',
} = {}) {
  let removed = 0;
  try {
    const localId = getTaskDisplayId(task) || sanitizeSingleLineTaskText(task?.taskKey || '', 40);
    if (!localId || localId === '.' || localId === '..' || !DOSSIER_DRAFT_LOCAL_ID_RE.test(localId)) {
      return { removed: 0 };
    }
    const dirInfo = resolveTaskDossierDraftDir({ stateDir, scopeKey, task });
    if (!existsSync(dirInfo.draftRootAbs) || !existsSync(dirInfo.scopeDirAbs)) {
      return { removed: 0 };
    }
    const rootSt = lstatSync(dirInfo.draftRootAbs);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return { removed: 0 };
    const realRoot = realpathSync(dirInfo.draftRootAbs);
    const realScopeDir = assertNonSymlinkDirWithin(realRoot, dirInfo.scopeDirAbs, 'scope draft directory');
    const keepSha = String(keepCandidateSha256 || '').trim().toLowerCase();
    const keepFileName = DOSSIER_DRAFT_SHA256_RE.test(keepSha)
      ? `${localId}.${keepSha.slice(0, 16)}.md`
      : '';
    const prefix = `${localId}.`;
    const tmpPrefix = `.pt-draft-${localId}.`;
    for (const entryName of readdirSync(realScopeDir)) {
      const isTargetDraft =
        entryName.startsWith(prefix) &&
        entryName.endsWith('.md') &&
        /^[0-9a-f]{16}\.md$/.test(entryName.slice(prefix.length));
      const isLeftoverTmp = entryName.startsWith(tmpPrefix) && entryName.endsWith('.tmp');
      if (!isTargetDraft && !isLeftoverTmp) continue;
      if (keepFileName && entryName === keepFileName) continue;
      const candidatePath = resolve(realScopeDir, entryName);
      try {
        assertPathStrictlyInsideBase(realScopeDir, candidatePath, 'draft cleanup target');
        const fst = lstatSync(candidatePath);
        if (fst.isSymbolicLink() || !fst.isFile()) continue;
        unlinkSync(candidatePath);
        removed += 1;
      } catch {
        // Best-effort cleanup of stale draft files
      }
    }
  } catch {
    // Non-fatal draft cleanup
  }
  return { removed };
}

export function writeTaskDossierPendingDraft({
  stateDir = '',
  scopeKey = '',
  task = null,
  content = '',
  candidateSha256 = '',
} = {}) {
  const normContent = normalizeEol(String(content ?? ''));
  if (!normContent.trim()) {
    throw buildDossierError('Cannot stage empty dossier pending review draft.', {
      code: 'invalid_dossier_output',
      statusCode: 400,
    });
  }
  if (normContent.includes('\0')) {
    throw buildDossierError('Dossier pending review draft contains NUL byte.', {
      code: 'invalid_dossier_output',
      statusCode: 400,
    });
  }
  const byteSize = Buffer.byteLength(normContent, 'utf8');
  if (byteSize > TASK_DOSSIER_MAX_BYTES) {
    throw buildDossierError(
      `Dossier pending review draft exceeds 256 KB limit (${byteSize} > ${TASK_DOSSIER_MAX_BYTES} bytes).`,
      { code: 'FILE_TOO_LARGE', statusCode: 400 },
    );
  }
  const computedSha = computeDossierContentSha256(normContent);
  const expectedSha = candidateSha256
    ? String(candidateSha256).trim().toLowerCase()
    : computedSha;
  if (expectedSha !== computedSha) {
    throw buildDossierError('Candidate dossier checksum mismatch while staging draft.', {
      code: 'candidate_mismatch',
      statusCode: 400,
    });
  }

  const info = resolveTaskDossierDraftPath({
    stateDir,
    scopeKey,
    task,
    candidateSha256: computedSha,
  });

  mkdirSync(info.scopeDirAbs, { recursive: true });
  const rootSt = lstatSync(info.draftRootAbs);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw buildDossierError('Refusing symlink or non-directory draft root.', {
      code: 'unsafe_path',
      statusCode: 400,
    });
  }
  const realRoot = realpathSync(info.draftRootAbs);
  const realScopeDir = assertNonSymlinkDirWithin(realRoot, info.scopeDirAbs, 'scope draft directory');
  const realTarget = resolve(realScopeDir, info.fileName);
  assertPathStrictlyInsideBase(realScopeDir, realTarget, 'draft target');
  if (existsSync(realTarget)) {
    const existingSt = lstatSync(realTarget);
    if (existingSt.isSymbolicLink() || !existingSt.isFile()) {
      throw buildDossierError('Refusing symlink or non-regular draft file.', {
        code: 'unsafe_path',
        statusCode: 400,
      });
    }
  }

  const tmpPath = resolve(
    realScopeDir,
    `.pt-draft-${info.localId}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`,
  );
  assertPathStrictlyInsideBase(realScopeDir, tmpPath, 'draft temp file');
  writeFileSync(tmpPath, normContent, 'utf8');
  try {
    renameSync(tmpPath, realTarget);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }

  cleanupTaskDossierDraftFiles({
    stateDir,
    scopeKey,
    task,
    keepCandidateSha256: computedSha,
  });

  return {
    absPath: realTarget,
    candidateSha256: computedSha,
    candidateSha16: info.candidateSha16,
    byteSize,
  };
}

export function readTaskDossierPendingDraft({
  stateDir = '',
  scopeKey = '',
  task = null,
  expectedCandidateSha256 = '',
} = {}) {
  const cleanSha = String(expectedCandidateSha256 || '').trim().toLowerCase();
  if (!DOSSIER_DRAFT_SHA256_RE.test(cleanSha)) {
    return {
      exists: false,
      draftMissing: true,
      checksumMismatch: false,
      valid: false,
      content: '',
      actualSha256: '',
      byteSize: 0,
      absPath: '',
    };
  }
  let info;
  try {
    info = resolveTaskDossierDraftPath({
      stateDir,
      scopeKey,
      task,
      candidateSha256: cleanSha,
    });
  } catch {
    return {
      exists: false,
      draftMissing: true,
      checksumMismatch: false,
      valid: false,
      content: '',
      actualSha256: '',
      byteSize: 0,
      absPath: '',
    };
  }

  let st;
  try {
    st = lstatSync(info.absPath);
  } catch {
    return {
      exists: false,
      draftMissing: true,
      checksumMismatch: false,
      valid: false,
      content: '',
      actualSha256: '',
      byteSize: 0,
      absPath: info.absPath,
    };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > TASK_DOSSIER_MAX_BYTES) {
    return {
      exists: true,
      draftMissing: true,
      checksumMismatch: false,
      valid: false,
      content: '',
      actualSha256: '',
      byteSize: Number(st.size) || 0,
      absPath: info.absPath,
    };
  }
  try {
    const realRoot = realpathSync(info.draftRootAbs);
    const realScopeDir = assertNonSymlinkDirWithin(realRoot, info.scopeDirAbs, 'scope draft directory');
    const realFile = realpathSync(info.absPath);
    assertPathStrictlyInsideBase(realScopeDir, realFile, 'draft file');
    const raw = readFileSync(realFile, 'utf8');
    if (raw.includes('\0')) {
      return {
        exists: true,
        draftMissing: false,
        checksumMismatch: true,
        valid: false,
        content: '',
        actualSha256: '',
        byteSize: Buffer.byteLength(raw, 'utf8'),
        absPath: realFile,
      };
    }
    const normContent = normalizeEol(raw);
    const byteSize = Buffer.byteLength(normContent, 'utf8');
    if (byteSize > TASK_DOSSIER_MAX_BYTES || !normContent.trim()) {
      return {
        exists: true,
        draftMissing: false,
        checksumMismatch: true,
        valid: false,
        content: '',
        actualSha256: '',
        byteSize,
        absPath: realFile,
      };
    }
    const actualSha256 = computeDossierContentSha256(normContent);
    if (actualSha256 !== cleanSha) {
      return {
        exists: true,
        draftMissing: false,
        checksumMismatch: true,
        valid: false,
        content: '',
        actualSha256,
        byteSize,
        absPath: realFile,
      };
    }
    return {
      exists: true,
      draftMissing: false,
      checksumMismatch: false,
      valid: true,
      content: normContent,
      actualSha256,
      byteSize,
      absPath: realFile,
    };
  } catch {
    return {
      exists: false,
      draftMissing: true,
      checksumMismatch: false,
      valid: false,
      content: '',
      actualSha256: '',
      byteSize: 0,
      absPath: info.absPath,
    };
  }
}

function stripPairedMarkersLinear(text, beginMarker, endMarker) {
  const src = String(text || '');
  if (!src || !beginMarker || !endMarker) return src;
  let out = '';
  let pos = 0;
  while (pos < src.length) {
    const start = src.indexOf(beginMarker, pos);
    if (start < 0) {
      out += src.slice(pos);
      break;
    }
    out += src.slice(pos, start);
    const end = src.indexOf(endMarker, start + beginMarker.length);
    if (end < 0) {
      out += src.slice(start);
      break;
    }
    pos = end + endMarker.length;
  }
  return out;
}

export function buildDossierReviewSummary(
  rawText = '',
  candidateContent = '',
  fallback = '',
  deltaSummary = '',
) {
  const cleanDeltaSum = sanitizeSingleLineTaskText(deltaSummary, 200).replace(/\u00b7+/g, '-');
  if (cleanDeltaSum) {
    return cleanDeltaSum;
  }
  const normRaw = normalizeEol(String(rawText || ''));
  const step1 = stripPairedMarkersLinear(normRaw, DOSSIER_BEGIN_MARKER, DOSSIER_END_MARKER);
  const step2 = stripPairedMarkersLinear(step1, DOSSIER_DELTA_BEGIN_MARKER, DOSSIER_DELTA_END_MARKER);
  const stripped = stripPairedMarkersLinear(step2, '```', '```').trim();
  const cleanNote = sanitizeSingleLineTaskText(stripped, 200);
  if (cleanNote && cleanNote.length >= 4 && !/^#{1,6}$/.test(cleanNote)) {
    return cleanNote.replace(/\u00b7+/g, '-');
  }
  const cleanFallback = sanitizeSingleLineTaskText(fallback, 200);
  if (cleanFallback) {
    return cleanFallback.replace(/\u00b7+/g, '-');
  }
  const lines = normalizeEol(String(candidateContent || ''))
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('<!--'));
  if (lines.length > 0) {
    return sanitizeSingleLineTaskText(lines[0], 160).replace(/\u00b7+/g, '-');
  }
  return '';
}
export const TASK_MANAGE_ACTIONS = Object.freeze([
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

const LOCAL_TASK_ID_RE = /^tsk-(\d+)$/i;
const INTERNAL_SCOPED_TASK_KEY_RE = /^pt-[a-f0-9]+-tsk-(\d+)(?:-(\d+))?$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ISSUE_HASH_RE = /^#\d{1,12}$/;
const ISSUE_REPO_HASH_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}#\d{1,12}$/;
const ISSUE_SHORT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:#\d{1,12})?$/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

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

function buildInvalidLabelsError(message) {
  const err = new Error(message);
  err.code = 'invalid_request';
  err.statusCode = 400;
  return err;
}

function isWellFormedUnicodeString(str) {
  if (typeof str.isWellFormed === 'function') {
    return str.isWellFormed();
  }
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(str);
}

/**
 * Normalize and deduplicate task labels (`string[]`, max 12 labels, each <= 32 chars).
 * With `options.strict === true`, rejects non-array inputs, non-string elements,
 * malformed UTF-16 surrogates, control characters, middle dots (U+00B7),
 * >32-char items, and >12 distinct labels.
 * By default (`strict: false`), tolerantly filters and truncates (preserving valid UTF-16 pairs).
 *
 * @param {unknown} raw
 * @param {{ strict?: boolean }|null|undefined} [options]
 * @returns {string[]}
 */
export function normalizeTaskLabels(raw, options = {}) {
  const strict = Boolean(options?.strict);
  if (!Array.isArray(raw)) {
    if (strict) {
      throw buildInvalidLabelsError('Invalid labels: expected an array of strings.');
    }
    return [];
  }

  const out = [];
  const seenLower = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') {
      if (strict) {
        throw buildInvalidLabelsError('Invalid labels: each label must be a string.');
      }
      continue;
    }
    if (strict && !isWellFormedUnicodeString(item)) {
      throw buildInvalidLabelsError('Invalid labels: malformed Unicode surrogate pair is not allowed.');
    }
    if (CONTROL_CHAR_RE.test(item)) {
      if (strict) {
        throw buildInvalidLabelsError('Invalid labels: control characters are not allowed.');
      }
    }
    if (item.includes('\u00b7')) {
      if (strict) {
        throw buildInvalidLabelsError('Invalid labels: U+00B7 middle dot is not allowed.');
      }
    }
    const cleaned = (
      strict
        ? item
        : item.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\u00b7+/g, '-')
    )
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) continue;

    let finalLabel = cleaned;
    if (finalLabel.length > TASK_LABEL_MAX_LEN) {
      if (strict) {
        throw buildInvalidLabelsError(
          `Invalid labels: label #${out.length + 1} (length ${finalLabel.length}) must not exceed ${TASK_LABEL_MAX_LEN} characters.`,
        );
      }
      finalLabel = finalLabel
        .slice(0, TASK_LABEL_MAX_LEN)
        .replace(/[\uD800-\uDBFF]$/, '')
        .trim();
      if (!finalLabel) continue;
    }

    const lowerKey = finalLabel.toLowerCase();
    if (seenLower.has(lowerKey)) continue;

    if (out.length >= TASK_LABELS_MAX_COUNT) {
      if (strict) {
        throw buildInvalidLabelsError(
          `Invalid labels: must not exceed ${TASK_LABELS_MAX_COUNT} labels per task.`,
        );
      }
      break;
    }
    seenLower.add(lowerKey);
    out.push(finalLabel);
  }
  return out;
}

/**
 * Strictly validate and normalize task labels on write paths.
 * @param {unknown} raw
 * @returns {string[]}
 */
export function sanitizeTaskLabels(raw) {
  return normalizeTaskLabels(raw, { strict: true });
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

const WINDOWS_RESERVED_SEGMENT_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return '';
  }
}

function normalizePathCompare(p) {
  const resolved = resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathWithinRoot(childPath, rootPath) {
  const child = normalizePathCompare(childPath);
  const root = normalizePathCompare(rootPath);
  if (child === root) return true;
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return child.startsWith(rootPrefix);
}

function assertNoDotGitInRealRelative(rootReal, candidateReal, relLabel) {
  const relFromRoot = relative(rootReal, candidateReal);
  if (!relFromRoot) return;
  const segs = relFromRoot.split(/[\\/]+/).filter(Boolean);
  if (segs.some((s) => s.toLowerCase() === '.git')) {
    throw buildDossierError(
      `Path "${relLabel}" resolves inside forbidden ".git" directory.`,
      { code: 'SYMLINK_ESCAPE', statusCode: 403 },
    );
  }
}

export function hashScopeKey16(scopeKey) {
  return createHash('sha1')
    .update(String(scopeKey || '__global__'))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Validate and normalize a workspace-relative path, rejecting control chars, NUL, ADS `:`,
 * absolute/UNC paths, `..`, `.git/`, POSIX symlinks, Windows Junctions, non-regular files, and >256KB files.
 */
export function resolveSafeWorkspaceFilePath(baseDir, rawRelPath, opts = {}) {
  const cleanBase = String(baseDir ?? '').trim();
  if (!cleanBase || CONTROL_CHAR_RE.test(cleanBase)) {
    throw buildDossierError('Valid workspace base directory is required.', { code: 'invalid_request', statusCode: 400 });
  }
  if (typeof rawRelPath !== 'string') {
    throw buildDossierError('Relative file path must be a string.', { code: 'invalid_request', statusCode: 400 });
  }
  if (CONTROL_CHAR_RE.test(rawRelPath) || rawRelPath.includes('\0')) {
    throw buildDossierError('Invalid file path: control characters or NUL bytes are forbidden.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const trimmed = rawRelPath.trim();
  if (!trimmed) {
    throw buildDossierError('File path is required.', { code: 'invalid_request', statusCode: 400 });
  }
  if (rawRelPath !== rawRelPath.trimEnd()) {
    throw buildDossierError('Invalid file path: path segments cannot end with a space.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (trimmed.includes(':')) {
    throw buildDossierError('Invalid file path: drive prefixes, schemes, and NTFS ADS colons are forbidden.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (/^[\\/]/.test(trimmed) || isAbsolute(trimmed)) {
    throw buildDossierError('Invalid file path: absolute or UNC paths are forbidden.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }

  const rawSegments = trimmed.split(/[\\/]+/);
  const cleanSegments = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw buildDossierError('Invalid file path: ".." traversal is forbidden.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (seg.toLowerCase() === '.git') {
      throw buildDossierError('Invalid file path: ".git" paths are forbidden.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (/[. ]$/.test(seg)) {
      throw buildDossierError('Invalid file path: path segments cannot end with a dot or space.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (WINDOWS_RESERVED_SEGMENT_RE.test(seg)) {
      throw buildDossierError(`Invalid file path: reserved device name "${seg}" is forbidden.`, {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    throw buildDossierError('File path must reference a relative file.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }

  const baseResolved = resolve(cleanBase);
  const baseLst = safeLstat(baseResolved);
  if (!baseLst || baseLst.isSymbolicLink() || !baseLst.isDirectory()) {
    throw buildDossierError('Workspace root is missing, non-directory, or a symbolic link.', {
      code: 'SYMLINK_ESCAPE',
      statusCode: 403,
    });
  }
  const rootReal = safeRealpath(baseResolved);
  if (!rootReal) {
    throw buildDossierError('Unable to resolve workspace realpath.', {
      code: 'SYMLINK_ESCAPE',
      statusCode: 403,
    });
  }

  const relPath = cleanSegments.join('/');
  const absPath = resolve(baseResolved, ...cleanSegments);
  if (!isPathWithinRoot(absPath, baseResolved)) {
    throw buildDossierError(`Path "${relPath}" escapes workspace root.`, {
      code: 'SYMLINK_ESCAPE',
      statusCode: 403,
    });
  }

  // Walk every existing ancestor directory to block POSIX symlinks and Windows Junctions
  let curDir = baseResolved;
  for (let i = 0; i < cleanSegments.length - 1; i += 1) {
    curDir = join(curDir, cleanSegments[i]);
    const dirLst = safeLstat(curDir);
    if (!dirLst) break;
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
      throw buildDossierError(
        `Refusing symlink/junction or non-directory ancestor "${cleanSegments.slice(0, i + 1).join('/')}".`,
        { code: 'SYMLINK_ESCAPE', statusCode: 403 },
      );
    }
    const dirReal = safeRealpath(curDir);
    if (!dirReal || !isPathWithinRoot(dirReal, rootReal)) {
      throw buildDossierError(
        `Ancestor directory "${cleanSegments.slice(0, i + 1).join('/')}" resolves outside workspace boundary.`,
        { code: 'SYMLINK_ESCAPE', statusCode: 403 },
      );
    }
    assertNoDotGitInRealRelative(rootReal, dirReal, cleanSegments.slice(0, i + 1).join('/'));
  }

  const targetLst = safeLstat(absPath);
  if (targetLst) {
    if (targetLst.isSymbolicLink()) {
      throw buildDossierError(`Refusing symlinked file "${relPath}".`, {
        code: 'SYMLINK_ESCAPE',
        statusCode: 403,
      });
    }
    if (!targetLst.isFile()) {
      throw buildDossierError(`Target path "${relPath}" is not a regular file.`, {
        code: 'NOT_A_FILE',
        statusCode: 400,
      });
    }
    const targetReal = safeRealpath(absPath);
    if (!targetReal || !isPathWithinRoot(targetReal, rootReal)) {
      throw buildDossierError(`File "${relPath}" resolves outside workspace boundary.`, {
        code: 'SYMLINK_ESCAPE',
        statusCode: 403,
      });
    }
    assertNoDotGitInRealRelative(rootReal, targetReal, relPath);
    const maxBytes = opts.maxBytes !== undefined ? Number(opts.maxBytes) : TASK_DOSSIER_MAX_BYTES;
    if (Number.isFinite(maxBytes) && maxBytes > 0 && targetLst.size > maxBytes) {
      throw buildDossierError(
        `File "${relPath}" exceeds 256 KB size limit (${targetLst.size} > ${maxBytes} bytes).`,
        { code: 'FILE_TOO_LARGE', statusCode: 400 },
      );
    }
  } else if (opts.requireExists) {
    throw buildDossierError(`File not found: "${relPath}".`, {
      code: 'ENOENT',
      statusCode: 404,
    });
  }

  return {
    ok: true,
    relPath,
    absPath,
    fileUri: pathToFileURL(absPath).href,
    rootReal,
    exists: Boolean(targetLst),
    byteSize: targetLst ? Number(targetLst.size) || 0 : 0,
    updatedAt: targetLst && Number.isFinite(targetLst.mtimeMs) ? new Date(targetLst.mtimeMs).toISOString() : '',
  };
}

export const CHECKLIST_DOC_MAX_BYTES = 512 * 1024;
const TASK_TODO_MOUNTED_DOCS_MAX = 40;
const VALID_BRAIN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertAncestorDirsNonSymlink(rootPath, rootReal, targetAbs, labelPath) {
  const relFromRoot = relative(rootPath, targetAbs);
  if (!relFromRoot || isAbsolute(relFromRoot) || relFromRoot === '..' || relFromRoot.startsWith(`..${sep}`)) {
    throw buildDossierError(`Path "${labelPath}" escapes allowed root.`, {
      code: 'SYMLINK_ESCAPE',
      statusCode: 403,
    });
  }
  const segs = relFromRoot.split(/[\\/]+/).filter(Boolean);
  let curDir = rootPath;
  for (let i = 0; i < segs.length - 1; i += 1) {
    curDir = join(curDir, segs[i]);
    const dirLst = safeLstat(curDir);
    if (!dirLst) {
      throw buildDossierError(`Checklist file not found: "${labelPath}".`, {
        code: 'ENOENT',
        statusCode: 404,
      });
    }
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
      throw buildDossierError(
        `Refusing symlink/junction or non-directory ancestor "${segs.slice(0, i + 1).join('/')}".`,
        { code: 'SYMLINK_ESCAPE', statusCode: 403 },
      );
    }
    const dirReal = safeRealpath(curDir);
    if (!dirReal || !isPathWithinRoot(dirReal, rootReal)) {
      throw buildDossierError(
        `Ancestor directory "${segs.slice(0, i + 1).join('/')}" resolves outside allowed root.`,
        { code: 'SYMLINK_ESCAPE', statusCode: 403 },
      );
    }
    assertNoDotGitInRealRelative(rootReal, dirReal, labelPath);
  }
}

/**
 * Validate and resolve an external or workspace Markdown checklist path (`<= 512 KB`, existing regular `.md`),
 * strictly whitelisted to either the bound workspace root or `<appDataDir>/brain/<valid-uuid>/*.md`.
 */
export function resolveSafeChecklistDocPath(rawPath, { baseDir = '', appDataDir = '' } = {}) {
  if (typeof rawPath !== 'string') {
    throw buildDossierError('Checklist file path must be a string.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (CONTROL_CHAR_RE.test(rawPath) || rawPath.includes('\0')) {
    throw buildDossierError('Invalid checklist path: control characters or NUL bytes are forbidden.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const trimmedRaw = rawPath.trim();
  if (!trimmedRaw) {
    throw buildDossierError('Checklist file path is required.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (rawPath !== rawPath.trimEnd()) {
    throw buildDossierError('Invalid checklist path: trailing whitespace is forbidden.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }

  let candidate = trimmedRaw;
  if (/^file:/i.test(candidate)) {
    if (/[?#]/.test(candidate)) {
      throw buildDossierError('Invalid file:// URI: query and fragment are forbidden.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(candidate);
    } catch {
      throw buildDossierError('Invalid file:// URI for checklist path.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (parsedUrl.protocol !== 'file:' || (parsedUrl.hostname && parsedUrl.hostname.toLowerCase() !== 'localhost')) {
      throw buildDossierError('Invalid file:// URI: non-local hosts are forbidden.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    try {
      candidate = fileURLToPath(parsedUrl);
    } catch {
      throw buildDossierError('Malformed file:// URI for checklist path.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (CONTROL_CHAR_RE.test(candidate) || candidate.includes('\0')) {
      throw buildDossierError('Invalid checklist path: decoded URI contains control characters.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
  }

  if (/^\\\\/.test(candidate)) {
    throw buildDossierError('Invalid checklist path: UNC network paths are forbidden.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (process.platform === 'win32' && /^[\\/]/.test(candidate)) {
    throw buildDossierError('Invalid checklist path: drive-relative root paths are forbidden.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }

  // Strip valid Windows drive prefix only for colon/ADS and segment inspection
  let segBody = candidate;
  const hasWinDrive = process.platform === 'win32' && /^[a-zA-Z]:[\\/]/.test(candidate);
  if (hasWinDrive) {
    segBody = candidate.slice(3);
  }
  if (segBody.includes(':')) {
    throw buildDossierError('Invalid checklist path: schemes or NTFS ADS colons are forbidden.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }

  const rawSegments = segBody.split(/[\\/]+/);
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw buildDossierError('Invalid checklist path: ".." traversal is forbidden.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (seg.toLowerCase() === '.git') {
      throw buildDossierError('Invalid checklist path: ".git" paths are forbidden.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (/[. ]$/.test(seg)) {
      throw buildDossierError('Invalid checklist path: path segments cannot end with a dot or space.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (WINDOWS_RESERVED_SEGMENT_RE.test(seg)) {
      throw buildDossierError(`Invalid checklist path: reserved device name "${seg}" is forbidden.`, {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
  }

  const fileBase = basename(candidate);
  if (!fileBase || fileBase.length <= 3 || !fileBase.toLowerCase().endsWith('.md')) {
    throw buildDossierError('Checklist file must be an existing .md Markdown file.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }

  const cleanBase = String(baseDir || '').trim();
  const isAbsInput = isAbsolute(candidate) || /^[\\/]/.test(candidate);
  if (!isAbsInput && !cleanBase) {
    throw buildDossierError('A bound project workspace or absolute brain path is required.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const absCandidate = isAbsInput ? resolve(candidate) : resolve(cleanBase, candidate);

  const effAppDataDir = String(appDataDir || (typeof getAppDataDir === 'function' ? getAppDataDir() : '') || '').trim();
  const candidates = [];

  if (cleanBase && !CONTROL_CHAR_RE.test(cleanBase)) {
    const wsBase = resolve(cleanBase);
    const wsLst = safeLstat(wsBase);
    const wsReal = wsLst && !wsLst.isSymbolicLink() && wsLst.isDirectory() ? safeRealpath(wsBase) : '';
    if (wsReal) {
      candidates.push({ kind: 'workspace', basePath: wsBase, baseReal: wsReal });
    }
  }
  if (effAppDataDir && !CONTROL_CHAR_RE.test(effAppDataDir)) {
    const brainBase = resolve(effAppDataDir, 'brain');
    const brainLst = safeLstat(brainBase);
    const brainReal =
      brainLst && !brainLst.isSymbolicLink() && brainLst.isDirectory() ? safeRealpath(brainBase) : '';
    if (brainReal) {
      candidates.push({ kind: 'brain', basePath: brainBase, baseReal: brainReal });
    }
  }

  let matchedRoot = null;
  for (const rootInfo of candidates) {
    if (isPathWithinRoot(absCandidate, rootInfo.basePath)) {
      matchedRoot = rootInfo;
      break;
    }
  }
  if (!matchedRoot) {
    throw buildDossierError(
      'Checklist path is outside allowed boundaries (only bound workspace or Antigravity brain UUID directories are permitted).',
      { code: 'SYMLINK_ESCAPE', statusCode: 403 },
    );
  }

  if (normalizePathCompare(absCandidate) === normalizePathCompare(matchedRoot.basePath)) {
    throw buildDossierError('Checklist path must point to a .md file, not a root directory.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }

  assertAncestorDirsNonSymlink(matchedRoot.basePath, matchedRoot.baseReal, absCandidate, candidate);

  const targetLst = safeLstat(absCandidate);
  if (!targetLst) {
    throw buildDossierError(`Checklist file not found: "${candidate}".`, {
      code: 'ENOENT',
      statusCode: 404,
    });
  }
  if (targetLst.isSymbolicLink()) {
    throw buildDossierError(`Refusing symlinked checklist file "${candidate}".`, {
      code: 'SYMLINK_ESCAPE',
      statusCode: 403,
    });
  }
  if (!targetLst.isFile()) {
    throw buildDossierError(`Checklist path "${candidate}" is not a regular file.`, {
      code: 'NOT_A_FILE',
      statusCode: 400,
    });
  }

  const targetReal = safeRealpath(absCandidate);
  if (!targetReal || !isPathWithinRoot(targetReal, matchedRoot.baseReal)) {
    throw buildDossierError(`Checklist file "${candidate}" resolves outside allowed boundary.`, {
      code: 'SYMLINK_ESCAPE',
      statusCode: 403,
    });
  }
  assertNoDotGitInRealRelative(matchedRoot.baseReal, targetReal, candidate);
  if (!basename(targetReal).toLowerCase().endsWith('.md')) {
    throw buildDossierError('Resolved checklist file must end with .md.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }

  const relFromRealRoot = relative(matchedRoot.baseReal, targetReal).split(/[\\/]+/).filter(Boolean);
  if (matchedRoot.kind === 'brain') {
    if (
      relFromRealRoot.length !== 2 ||
      !VALID_BRAIN_UUID_RE.test(relFromRealRoot[0]) ||
      relFromRealRoot.some((seg) => seg.startsWith('.'))
    ) {
      throw buildDossierError(
        'Brain checklist path must reside directly inside <appDataDir>/brain/<valid-uuid>/*.md without dot-segments or subdirectories.',
        { code: 'SYMLINK_ESCAPE', statusCode: 403 },
      );
    }
  }

  if (targetLst.size > CHECKLIST_DOC_MAX_BYTES) {
    throw buildDossierError(
      `Checklist file "${fileBase}" exceeds 512 KB size limit (${targetLst.size} > ${CHECKLIST_DOC_MAX_BYTES} bytes).`,
      { code: 'FILE_TOO_LARGE', statusCode: 400 },
    );
  }

  return {
    ok: true,
    rootKind: matchedRoot.kind,
    absPath: targetReal,
    requestedPath: absCandidate,
    relPath: relFromRealRoot.join('/'),
    fileName: basename(targetReal),
    fileUri: pathToFileURL(targetReal).href,
    rootReal: matchedRoot.baseReal,
    exists: true,
    byteSize: Number(targetLst.size) || 0,
    updatedAt: Number.isFinite(targetLst.mtimeMs) ? new Date(targetLst.mtimeMs).toISOString() : '',
  };
}

export function normalizeTaskBriefPath(raw) {
  if (typeof raw !== 'string' || raw !== raw.trimEnd()) return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300 || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('\0')) return '';
  if (trimmed.includes(':') || /^[\\/]/.test(trimmed) || isAbsolute(trimmed)) return '';
  const segs = [];
  for (const part of trimmed.split(/[\\/]+/)) {
    if (!part || part === '.') continue;
    if (part === '..' || part.toLowerCase() === '.git' || /[. ]$/.test(part) || WINDOWS_RESERVED_SEGMENT_RE.test(part)) return '';
    segs.push(part);
  }
  return segs.join('/');
}

export function validateTaskDocUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw buildDossierError('Invalid URL: expected a string.', { code: 'invalid_request', statusCode: 400 });
  }
  if (CONTROL_CHAR_RE.test(rawUrl) || rawUrl.includes('\0')) {
    throw buildDossierError('Invalid URL: control characters are not allowed.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const s = rawUrl.trim();
  if (!s) {
    throw buildDossierError('URL target is required.', { code: 'invalid_request', statusCode: 400 });
  }
  if (s.length > TASK_DOC_URL_MAX_LEN) {
    throw buildDossierError(`Invalid URL: must not exceed ${TASK_DOC_URL_MAX_LEN} characters.`, {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (!/^https:\/\//i.test(s)) {
    throw buildDossierError('Invalid URL: only https:// URLs are allowed.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (/[\s"'<>`\\]/.test(s)) {
    throw buildDossierError(
      'Invalid URL: https:// URL must not contain whitespace, quotes, backticks, angle brackets, or backslashes.',
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw buildDossierError('Invalid URL: malformed https:// URL.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    throw buildDossierError('Invalid URL: https:// URL must specify a valid host.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  return parsed.toString();
}

function buildDeterministicDocId(kind, target) {
  const norm =
    kind === 'url'
      ? String(target || '')
      : process.platform === 'win32'
        ? String(target || '').toLowerCase()
        : String(target || '');
  return `doc-${createHash('sha1').update(`${kind}\x00${norm}`).digest('hex').slice(0, 10)}`;
}

function normalizeDocDedupKey(kind, target) {
  const k = String(kind || 'file').trim().toLowerCase();
  const t = k === 'url' ? String(target || '').trim() : process.platform === 'win32' ? String(target || '').toLowerCase() : String(target || '');
  return `${k}\x00${t}`;
}

export function normalizeTaskDocEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const rawKind = String(entry.kind || '').trim().toLowerCase();
  const rawTarget = String(entry.target || '').trim();
  if (!rawTarget || CONTROL_CHAR_RE.test(rawTarget) || rawTarget.includes('\0')) return null;

  let kind = rawKind || (/^https:\/\//i.test(rawTarget) ? 'url' : 'file');
  if (!VALID_TASK_DOC_KINDS.has(kind)) return null;

  let target = '';
  if (kind === 'url') {
    try {
      target = validateTaskDocUrl(rawTarget);
    } catch {
      return null;
    }
  } else {
    target = normalizeTaskBriefPath(rawTarget);
    if (!target) return null;
  }

  const rawId = String(entry.id || '').trim();
  const id =
    rawId && /^[a-zA-Z0-9._-]{1,64}$/.test(rawId) && !['__proto__', 'constructor', 'prototype'].includes(rawId)
      ? rawId
      : buildDeterministicDocId(kind, target);
  const fallbackLabel = kind === 'url' ? target.slice(0, TASK_DOC_LABEL_MAX_LEN) : basename(target).slice(0, TASK_DOC_LABEL_MAX_LEN);
  const label = sanitizeSingleLineTaskText(entry.label || fallbackLabel, TASK_DOC_LABEL_MAX_LEN) || fallbackLabel;
  const addedAt = String(entry.addedAt || entry.updatedAt || '').trim();
  return { id, kind, label, target, ...(addedAt ? { addedAt } : {}) };
}

export function normalizeTaskDocs(rawDocs) {
  if (!Array.isArray(rawDocs)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of rawDocs) {
    const norm = normalizeTaskDocEntry(raw);
    if (!norm) continue;
    const dk = normalizeDocDedupKey(norm.kind, norm.target);
    if (seen.has(dk)) continue;
    seen.add(dk);
    out.push(norm);
    if (out.length >= TASK_DOCS_MAX_COUNT) break;
  }
  return out;
}

export function normalizeTaskRoadmapSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const total = Math.floor(Number(raw.total));
  if (!Number.isFinite(total) || total <= 0) return null;
  const rawDone = Math.floor(Number(raw.done) || 0);
  const done = Math.max(0, Math.min(total, rawDone));
  const nextTodo = sanitizeSingleLineTaskText(raw.nextTodo || '', TASK_ROADMAP_NEXT_TODO_MAX_LEN);
  const updatedAt = String(raw.updatedAt || '').trim();
  return { done, total, nextTodo, updatedAt };
}

export const TASK_TODO_ADVANCE_MAX_ITEMS = 50;
export const TASK_TODO_ADVANCE_NOTE_MAX_LEN = 1200;
export const TODO_ADVANCE_COOLDOWN_MS = 3500;
const TODO_ADVANCE_RECENT_MAX = 256;

export const TODO_DOC_PARSE_CACHE_MAX = 128;
const TODO_DOC_CACHE_RACY_MS = 3000;
const LIVE_TASK_ROADMAP_CACHE_MAX = 256;
const SCOPE_TODO_SUMMARY_MEMO_MAX = 64;
const SCOPE_TODO_SUMMARY_MEMO_TTL_MS = 1000;
const todoDocParseCache = new Map();
const liveTaskRoadmapCache = new Map();
const scopeTodoSummaryMemo = new Map();
let todoDocParseCacheHits = 0;
let todoDocParseCacheMisses = 0;

function buildLiveTaskRoadmapCacheKey(scopeKey, taskKey) {
  const s = normalizeTaskScopeKey(scopeKey) || String(scopeKey || '').trim();
  const k = String(taskKey || '').trim();
  if (!s || !k) return '';
  return `${s}\x00${k}`;
}

function getLiveTaskRoadmapCache(scopeKey, taskKey) {
  const key = buildLiveTaskRoadmapCacheKey(scopeKey, taskKey);
  if (!key || !liveTaskRoadmapCache.has(key)) return undefined;
  const hit = liveTaskRoadmapCache.get(key);
  liveTaskRoadmapCache.delete(key);
  liveTaskRoadmapCache.set(key, hit);
  if (!hit || !hit.hasValue) return undefined;
  return hit.summary ? { ...hit.summary } : null;
}

function setLiveTaskRoadmapCache(scopeKey, taskKey, summary) {
  const key = buildLiveTaskRoadmapCacheKey(scopeKey, taskKey);
  if (!key) return;
  const normalized = normalizeTaskRoadmapSummary(summary);
  if (liveTaskRoadmapCache.has(key)) {
    liveTaskRoadmapCache.delete(key);
  } else {
    while (liveTaskRoadmapCache.size >= LIVE_TASK_ROADMAP_CACHE_MAX) {
      const oldest = liveTaskRoadmapCache.keys().next().value;
      if (oldest === undefined) break;
      liveTaskRoadmapCache.delete(oldest);
    }
  }
  liveTaskRoadmapCache.set(key, {
    hasValue: true,
    summary: normalized ? { ...normalized } : null,
  });
}

function deleteLiveTaskRoadmapCache(scopeKey, taskKey) {
  const key = buildLiveTaskRoadmapCacheKey(scopeKey, taskKey);
  if (key) liveTaskRoadmapCache.delete(key);
}

function syncLiveTaskRoadmapFallbackCache(scopeKey, taskKey, currentSummary) {
  const normalized = normalizeTaskRoadmapSummary(currentSummary);
  if (normalized) {
    setLiveTaskRoadmapCache(scopeKey, taskKey, normalized);
  } else {
    deleteLiveTaskRoadmapCache(scopeKey, taskKey);
  }
  return currentSummary;
}

export function resetLiveTaskRoadmapCache() {
  liveTaskRoadmapCache.clear();
  scopeTodoSummaryMemo.clear();
}

export function invalidateScopeTodoSummaryMemo(scopeKey = '') {
  const norm = scopeKey ? normalizeTaskScopeKey(scopeKey) || String(scopeKey).trim() : '';
  if (!norm) {
    scopeTodoSummaryMemo.clear();
    return;
  }
  const prefix = `${norm}\x00`;
  for (const key of [...scopeTodoSummaryMemo.keys()]) {
    if (key.startsWith(prefix)) scopeTodoSummaryMemo.delete(key);
  }
}

export function resetTodoDocParseCache() {
  todoDocParseCache.clear();
  liveTaskRoadmapCache.clear();
  scopeTodoSummaryMemo.clear();
  todoDocParseCacheHits = 0;
  todoDocParseCacheMisses = 0;
}

export function getTodoDocParseCacheStats() {
  return {
    size: todoDocParseCache.size,
    max: TODO_DOC_PARSE_CACHE_MAX,
    hits: todoDocParseCacheHits,
    misses: todoDocParseCacheMisses,
  };
}

export function invalidateTodoDocParseCache(absPath) {
  scopeTodoSummaryMemo.clear();
  if (!absPath) return;
  const resolved = resolve(String(absPath));
  const real = safeRealpath(resolved) || resolved;
  for (const candidate of [normalizePathCompare(resolved), normalizePathCompare(real)]) {
    if (!candidate) continue;
    todoDocParseCache.delete(candidate);
    todoDocParseCache.delete(`${candidate}::all=1`);
    todoDocParseCache.delete(`${candidate}::all=0`);
  }
}

function getTodoDocStatSig(absPath, nowMs = Date.now()) {
  try {
    const st = statSync(absPath);
    const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
    const latestMs = Math.max(Number(st.mtimeMs) || 0, Number(st.ctimeMs) || 0);
    const racy = nowMs - latestMs < TODO_DOC_CACHE_RACY_MS;
    return {
      exists: true,
      sig,
      racy,
      byteSize: Number(st.size) || 0,
      updatedAt: Number.isFinite(st.mtimeMs) ? new Date(st.mtimeMs).toISOString() : '',
    };
  } catch {
    return { exists: false, sig: 'missing', racy: false, byteSize: 0, updatedAt: '' };
  }
}

function readAndParseTodoDocCached(
  absPath,
  { maxBytes = CHECKLIST_DOC_MAX_BYTES, fallbackTitle = '', includeAllSections = true } = {},
) {
  const resolved = resolve(String(absPath || ''));
  if (!resolved) {
    return { exists: false, tooLarge: false, contentSha256: '', title: fallbackTitle, scanned: null, realPath: '' };
  }
  const realPath = safeRealpath(resolved) || resolved;
  const includeAll = Boolean(includeAllSections);
  const normReal = normalizePathCompare(realPath);
  const cacheKey = `${normReal}::all=${includeAll ? 1 : 0}`;
  const nowMs = Date.now();
  const statInfo = getTodoDocStatSig(realPath, nowMs);

  if (!statInfo.exists) {
    todoDocParseCache.delete(`${normReal}::all=1`);
    todoDocParseCache.delete(`${normReal}::all=0`);
    return {
      exists: false,
      tooLarge: false,
      contentSha256: '',
      title: fallbackTitle,
      scanned: null,
      realPath,
      byteSize: 0,
      updatedAt: '',
    };
  }
  if (maxBytes > 0 && statInfo.byteSize > maxBytes) {
    return {
      exists: true,
      tooLarge: true,
      contentSha256: '',
      title: fallbackTitle,
      scanned: null,
      realPath,
      byteSize: statInfo.byteSize,
      updatedAt: statInfo.updatedAt,
    };
  }
  if (!statInfo.racy && todoDocParseCache.has(cacheKey)) {
    const hit = todoDocParseCache.get(cacheKey);
    if (hit && hit.sig === statInfo.sig) {
      todoDocParseCache.delete(cacheKey);
      todoDocParseCache.set(cacheKey, hit);
      todoDocParseCacheHits += 1;
      return {
        ...hit,
        title: hit.title || fallbackTitle,
        cacheHit: true,
      };
    }
  }

  todoDocParseCacheMisses += 1;
  let rawContent = '';
  try {
    rawContent = readFileSync(realPath, 'utf8');
  } catch {
    todoDocParseCache.delete(`${normReal}::all=1`);
    todoDocParseCache.delete(`${normReal}::all=0`);
    return {
      exists: false,
      tooLarge: false,
      contentSha256: '',
      title: fallbackTitle,
      scanned: null,
      realPath,
      byteSize: 0,
      updatedAt: '',
    };
  }
  const contentSha256 = computeDossierContentSha256(rawContent);
  const scanned = scanTaskDossierTodos(rawContent, { includeAllSections: includeAll });
  const title = extractMarkdownDocumentTitle(rawContent, '');
  const postStat = getTodoDocStatSig(realPath, Date.now());
  const effectiveUpdatedAt = postStat.updatedAt || statInfo.updatedAt;
  const roadmapSummary = parseDossierRoadmapSummary(rawContent, effectiveUpdatedAt);
  const allTodosList = Array.isArray(scanned?.todos) ? scanned.todos : [];
  let allDoneCount = 0;
  for (const td of allTodosList) {
    if (td && td.checked) allDoneCount += 1;
  }
  const allTotalCount = allTodosList.length;
  const allOpenCount = Math.max(0, allTotalCount - allDoneCount);
  const entry = {
    exists: true,
    tooLarge: false,
    realPath,
    sig: postStat.sig,
    contentSha256,
    title,
    scanned,
    roadmapSummary,
    allTotalCount,
    allDoneCount,
    allOpenCount,
    byteSize: postStat.byteSize || statInfo.byteSize,
    updatedAt: effectiveUpdatedAt,
  };
  if (postStat.exists && !postStat.racy && postStat.sig === statInfo.sig) {
    if (todoDocParseCache.has(cacheKey)) {
      todoDocParseCache.delete(cacheKey);
    } else {
      while (todoDocParseCache.size >= TODO_DOC_PARSE_CACHE_MAX) {
        const oldest = todoDocParseCache.keys().next().value;
        if (oldest === undefined) break;
        todoDocParseCache.delete(oldest);
      }
    }
    todoDocParseCache.set(cacheKey, entry);
  }
  return {
    ...entry,
    title: entry.title || fallbackTitle,
    cacheHit: false,
  };
}

function sanitizeTodoTextForPrompt(text) {
  return String(text ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\u00b7+/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildTodoAdvanceCoordinatorPrompt({
  localId,
  title,
  status,
  issueRef = '',
  briefPath = '',
  todos = [],
  leadingCommand = '',
  quotedNote = '',
  locale = 'en',
}) {
  const loc = locale === 'zh-CN' || locale === 'zh-TW' ? locale : 'en';
  const cmdPrefix = leadingCommand ? `${leadingCommand}\n\n` : '';
  const todoLines = todos.map((td) => {
    const cleanText = sanitizeTodoTextForPrompt(td.text);
    return `- [#${td.todoIndex}] [ ] ${cleanText}`;
  });

  if (loc === 'zh-CN') {
    return {
      sendTitle: sanitizeSingleLineTaskText(
        `[看板推进待办] ${localId} (${todos.length} 项)`,
        160,
      ),
      message:
        cmdPrefix +
        [
          `[BOARD_TODO_ADVANCE] 用户已在 APT 看板选择任务 **\`${localId}\`**（${title}）的以下待办条目，请求协调推进执行：`,
          `- **任务状态**: \`${status}\`${issueRef ? ` | **关联 Issue**: \`${issueRef}\`` : ''}`,
          `- **档案路径**: \`${briefPath}\``,
          `- **待推进条目 (${todos.length})**:`,
          ...todoLines,
          quotedNote ? `- **用户补充要求**:\n${quotedNote}` : '',
          '- **执行建议**:',
          `  1. 请结合任务 \`${localId}\` 的上下文与最新进展，判断上述待办应由你直接处理（仅限文档/记忆/协调决策）还是通过 \`dispatch_thread(taskId="${localId}", ...)\` 派发隔离 Worker 线程并行推进。`,
          `  2. 推进或完成后，请优先调用 \`manage_task_todos\` 更新对应条目的勾选状态（如需更新背景或方案全文，可再调用 \`manage_tasks(action="update_dossier", taskId="${localId}", ...)\`）。`,
        ]
          .filter(Boolean)
          .join('\n'),
    };
  }

  if (loc === 'zh-TW') {
    return {
      sendTitle: sanitizeSingleLineTaskText(
        `[看板推進待辦] ${localId} (${todos.length} 項)`,
        160,
      ),
      message:
        cmdPrefix +
        [
          `[BOARD_TODO_ADVANCE] 使用者已在 APT 看板選擇任務 **\`${localId}\`**（${title}）的以下待辦條目，請求協調推進執行：`,
          `- **任務狀態**: \`${status}\`${issueRef ? ` | **關聯 Issue**: \`${issueRef}\`` : ''}`,
          `- **檔案路徑**: \`${briefPath}\``,
          `- **待推進條目 (${todos.length})**:`,
          ...todoLines,
          quotedNote ? `- **使用者補充要求**:\n${quotedNote}` : '',
          '- **執行建議**:',
          `  1. 請結合任務 \`${localId}\` 的上下文與最新進展，判斷上述待辦應由你直接處理（僅限文件/記憶/協調決策）或透過 \`dispatch_thread(taskId="${localId}", ...)\` 派發隔離 Worker 執行緒平行推進。`,
          `  2. 推進或完成後，請優先呼叫 \`manage_task_todos\` 更新對應條目的勾選狀態（如需更新背景或方案全文，可再呼叫 \`manage_tasks(action="update_dossier", taskId="${localId}", ...)\`）。`,
        ]
          .filter(Boolean)
          .join('\n'),
    };
  }

  return {
    sendTitle: sanitizeSingleLineTaskText(
      `[Board Todo Advance] ${localId} (${todos.length} item${todos.length === 1 ? '' : 's'})`,
      160,
    ),
    message:
      cmdPrefix +
      [
        `[BOARD_TODO_ADVANCE] The user selected the following pending roadmap todo item(s) on the APT board for task **\`${localId}\`** (${title}) and requested advancing them:`,
        `- **Status**: \`${status}\`${issueRef ? ` | **Issue**: \`${issueRef}\`` : ''}`,
        `- **Dossier Path**: \`${briefPath}\``,
        `- **Selected Todos (${todos.length})**:`,
        ...todoLines,
        quotedNote ? `- **User Note**:\n${quotedNote}` : '',
        '- **Next Steps**:',
        `  1. Review the context and latest progress of task \`${localId}\`, then either handle coordination/doc updates directly or dispatch isolated Worker thread(s) via \`dispatch_thread(taskId="${localId}", ...)\`.`,
        `  2. Once progressed or completed, prefer \`manage_task_todos\` to update todo status/notes (and use \`manage_tasks(action="update_dossier", taskId="${localId}", ...)\` if solution/background also needs updates).`,
      ]
        .filter(Boolean)
        .join('\n'),
  };
}

function stripSingleOuterMarkdownFence(normText, allowedInfos = ['', 'markdown', 'md']) {
  const lines = String(normText || '').trim().split('\n');
  if (lines.length < 3) return '';
  const firstFence = stepFenceState(lines[0], null);
  if (!firstFence) return '';
  const infoMatch = /^\s*(?:`{3,}|~{3,})(.*)$/.exec(lines[0]);
  const info = String(infoMatch?.[1] || '').trim().toLowerCase();
  if (!allowedInfos.includes(info)) return '';
  let fence = firstFence;
  let closedAt = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const nextFence = stepFenceState(lines[i], fence);
    if (nextFence === null) {
      closedAt = i;
      break;
    }
    fence = nextFence;
  }
  if (closedAt !== lines.length - 1) return '';
  return lines.slice(1, closedAt).join('\n');
}

function scanDossierMarkerPairs(
  normText,
  beginMarker = DOSSIER_BEGIN_MARKER,
  endMarker = DOSSIER_END_MARKER,
) {
  const lines = String(normText || '').split('\n');
  let fence = null;
  let openLines = null;
  const pairs = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      if (openLines !== null) {
        openLines.push(line);
      }
      continue;
    }

    const trimmed = line.trim();
    if (trimmed === beginMarker) {
      openLines = [];
      continue;
    }
    if (trimmed.startsWith(beginMarker)) {
      const rest = trimmed.slice(beginMarker.length);
      if (rest.endsWith(endMarker)) {
        pairs.push(rest.slice(0, -endMarker.length));
        openLines = null;
      } else {
        openLines = rest.trim() ? [rest.trimStart()] : [];
      }
      continue;
    }

    if (openLines !== null) {
      if (trimmed === endMarker) {
        pairs.push(openLines.join('\n'));
        openLines = null;
        continue;
      }
      if (trimmed.endsWith(endMarker)) {
        const prefix = line.slice(0, line.lastIndexOf(endMarker));
        if (prefix.trim()) openLines.push(prefix.trimEnd());
        pairs.push(openLines.join('\n'));
        openLines = null;
        continue;
      }
      openLines.push(line);
    }
  }
  return pairs;
}

function hasValidDossierMarkdown(markdown) {
  const lines = String(markdown || '').split('\n');
  let fence = null;
  for (const line of lines) {
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    if (/^#{1,6}\s+\S/.test(line)) {
      return true;
    }
  }
  return false;
}

export function hasBalancedMarkdownFences(markdown) {
  const lines = String(markdown || '').split('\n');
  let fence = null;
  for (const line of lines) {
    fence = stepFenceState(line, fence);
  }
  return fence === null;
}

function countCanonicalH2Sections(markdown) {
  const lines = String(markdown || '').split('\n');
  let fence = null;
  const matchedKeys = new Set();
  for (const line of lines) {
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    const h2 = /^##\s+(.+)$/.exec(line);
    if (!h2) continue;
    const h2Title = h2[1].trimEnd();
    if (!h2Title) continue;
    const key = resolveDossierSectionKeyFromHeading(h2Title);
    if (key) matchedKeys.add(key);
  }
  return matchedKeys.size;
}

/**
 * Extract the consolidated Task Dossier Markdown enclosed in `<!-- APT_DOSSIER_BEGIN -->` /
 * `<!-- APT_DOSSIER_END -->`, skipping fenced code block examples, selecting the last pair,
 * optionally peeling a single outer markdown code fence once, and enforcing LF, non-empty,
 * NUL-free, valid Markdown, and <= 256 KB constraints.
 * When explicit markers are omitted, accepts a strict fallback 5-section document starting
 * with `# [tsk-NNN]` (>= 4 standard H2 sections, balanced fences, <= 256 KB) flagged with
 * `fallbackParsed: true` so callers force `pending_review` instead of auto-overwriting disk.
 */
export function extractDossierBlockFromText(rawText, { expectedTaskLocalId = '' } = {}) {
  if (typeof rawText !== 'string') {
    return {
      ok: false,
      content: '',
      sha256: '',
      byteSize: 0,
      fallbackParsed: false,
      hasBeginMarker: false,
      hasEndMarker: false,
      errorCode: 'invalid_dossier_output',
      error: 'Assistant output must be a string.',
    };
  }
  if (rawText.includes('\0')) {
    return {
      ok: false,
      content: '',
      sha256: '',
      byteSize: 0,
      fallbackParsed: false,
      hasBeginMarker: rawText.includes(DOSSIER_BEGIN_MARKER),
      hasEndMarker: rawText.includes(DOSSIER_END_MARKER),
      errorCode: 'invalid_dossier_output',
      error: 'Dossier output contains NUL byte.',
    };
  }
  const norm = normalizeEol(rawText);
  const hasBeginMarker = norm.includes(DOSSIER_BEGIN_MARKER);
  const hasEndMarker = norm.includes(DOSSIER_END_MARKER);
  let pairs = scanDossierMarkerPairs(norm);
  if (pairs.length === 0) {
    const unwrapped = stripSingleOuterMarkdownFence(norm);
    if (unwrapped) {
      pairs = scanDossierMarkerPairs(unwrapped);
    }
  }
  if (pairs.length === 0) {
    const fallbackCandidateRaw = trimEdgeNewlines(stripSingleOuterMarkdownFence(norm) || norm);
    const h1Match = /^#\s+\[(tsk-\d+)\](?:\s|$)/i.exec(fallbackCandidateRaw);
    const expId = String(expectedTaskLocalId || '').trim().toLowerCase();
    const idMatches = Boolean(h1Match) && (!expId || h1Match[1].toLowerCase() === expId);
    const candidateDoc = `${fallbackCandidateRaw}\n`;
    const fallbackBytes = Buffer.byteLength(candidateDoc, 'utf8');
    if (
      idMatches &&
      fallbackCandidateRaw.trim() &&
      !candidateDoc.includes('\0') &&
      fallbackBytes <= TASK_DOSSIER_MAX_BYTES &&
      hasBalancedMarkdownFences(candidateDoc) &&
      countCanonicalH2Sections(candidateDoc) >= 4 &&
      hasValidDossierMarkdown(candidateDoc)
    ) {
      return {
        ok: true,
        content: candidateDoc,
        sha256: computeDossierContentSha256(candidateDoc),
        byteSize: fallbackBytes,
        fallbackParsed: true,
        hasBeginMarker,
        hasEndMarker,
        errorCode: '',
        error: '',
      };
    }

    return {
      ok: false,
      content: '',
      sha256: '',
      byteSize: 0,
      fallbackParsed: false,
      hasBeginMarker,
      hasEndMarker,
      errorCode: 'dossier_markers_missing',
      error: `Missing valid ${DOSSIER_BEGIN_MARKER} ... ${DOSSIER_END_MARKER} block in assistant output.`,
    };
  }
  const pickedRaw = String(pairs[pairs.length - 1] || '');
  const trimmedBody = trimEdgeNewlines(pickedRaw);
  if (!trimmedBody.trim()) {
    return {
      ok: false,
      content: '',
      sha256: '',
      byteSize: 0,
      fallbackParsed: false,
      hasBeginMarker,
      hasEndMarker,
      errorCode: 'dossier_empty',
      error: 'Extracted dossier block is empty.',
    };
  }
  const finalContent = `${trimmedBody}\n`;
  if (finalContent.includes('\0')) {
    return {
      ok: false,
      content: '',
      sha256: '',
      byteSize: 0,
      fallbackParsed: false,
      hasBeginMarker,
      hasEndMarker,
      errorCode: 'invalid_dossier_output',
      error: 'Extracted dossier content contains NUL byte.',
    };
  }
  const byteSize = Buffer.byteLength(finalContent, 'utf8');
  if (byteSize > TASK_DOSSIER_MAX_BYTES) {
    return {
      ok: false,
      content: '',
      sha256: '',
      byteSize,
      fallbackParsed: false,
      hasBeginMarker,
      hasEndMarker,
      errorCode: 'dossier_too_large',
      error: `Extracted dossier exceeds 256 KB limit (${byteSize} > ${TASK_DOSSIER_MAX_BYTES} bytes).`,
    };
  }
  if (!hasValidDossierMarkdown(finalContent)) {
    return {
      ok: false,
      content: '',
      sha256: '',
      byteSize,
      fallbackParsed: false,
      hasBeginMarker,
      hasEndMarker,
      errorCode: 'invalid_dossier_markdown',
      error: 'Extracted dossier block must contain valid Markdown headings.',
    };
  }
  return {
    ok: true,
    content: finalContent,
    sha256: computeDossierContentSha256(finalContent),
    byteSize,
    fallbackParsed: false,
    hasBeginMarker,
    hasEndMarker,
    errorCode: '',
    error: '',
  };
}

const FORBIDDEN_DELTA_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DELTA_TOP_LEVEL_KEYS = new Set([
  'version',
  'summary',
  'timelinePrepend',
  'todoOps',
  'sectionUpdates',
  'docsAdd',
]);
const DELTA_INSERT_OP_KEYS = new Set([
  'op',
  'text',
  'checked',
  'notes',
  'position',
  'sectionHeading',
  'afterTodoId',
  'beforeTodoId',
  'parentTodoId',
  'createSectionIfMissing',
]);
const DELTA_UPDATE_OP_KEYS = new Set([
  'op',
  'todoId',
  'checked',
  'text',
  'notes',
  'appendNote',
  'moveTo',
]);
const DELTA_MOVETO_KEYS = new Set([
  'position',
  'sectionHeading',
  'afterTodoId',
  'beforeTodoId',
  'parentTodoId',
  'createSectionIfMissing',
]);
const DELTA_DELETE_OP_KEYS = new Set(['op', 'todoId', 'todoIds', 'cascade']);
const DELTA_SECTION_UPDATE_KEYS = new Set(['mode', 'content']);
const DELTA_DOC_ADD_KEYS = new Set(['kind', 'label', 'target']);
const DELTA_TIMELINE_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function isPlainDeltaObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function assertNoPrototypePollutionKeys(val, depth = 0) {
  if (depth > 24) {
    throw buildDossierError('Dossier delta JSON exceeds maximum nesting depth.', {
      code: 'invalid_dossier_delta',
      statusCode: 400,
    });
  }
  if (!val || typeof val !== 'object') return;
  if (Array.isArray(val)) {
    for (const item of val) {
      assertNoPrototypePollutionKeys(item, depth + 1);
    }
    return;
  }
  for (const key of Object.getOwnPropertyNames(val)) {
    if (FORBIDDEN_DELTA_PROTO_KEYS.has(key)) {
      throw buildDossierError(`Forbidden key "${key}" in dossier delta JSON.`, {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    assertNoPrototypePollutionKeys(val[key], depth + 1);
  }
}

function assertAllowedDeltaKeys(obj, allowedSet, label) {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_DELTA_PROTO_KEYS.has(key) || !allowedSet.has(key)) {
      throw buildDossierError(`Unsupported field "${key}" in ${label}.`, {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
  }
}

function validateDeltaStrictTodoId(rawId, fieldName = 'todoId') {
  if (typeof rawId !== 'string' || !rawId.trim()) {
    throw buildDossierError(`\`${fieldName}\` must be a non-empty todoId string.`, {
      code: 'invalid_dossier_delta',
      statusCode: 400,
    });
  }
  const parsed = parseTodoLineHashSelector(rawId, fieldName);
  if (!parsed.hash || parsed.hash.length !== 16 || parsed.occ === null) {
    throw buildDossierError(
      `Invalid \`${fieldName}\` "${rawId}": expected 16-char lineHash#<occurrence> anchor.`,
      { code: 'invalid_dossier_delta', statusCode: 400 },
    );
  }
  return `${parsed.hash}#${parsed.occ}`;
}

function validateDeltaSectionHeading(rawHeading, fieldName = 'sectionHeading') {
  if (rawHeading === undefined || rawHeading === null || rawHeading === '') return '';
  if (typeof rawHeading !== 'string' || CONTROL_CHAR_RE.test(rawHeading) || rawHeading.includes('\0')) {
    throw buildDossierError(`Invalid \`${fieldName}\`: expected single-line heading.`, {
      code: 'invalid_dossier_delta',
      statusCode: 400,
    });
  }
  const cleaned = rawHeading.replace(/^#+\s*/, '').replace(/\u00b7+/g, '-').trim();
  if (cleaned.length > 120) {
    throw buildDossierError(`\`${fieldName}\` exceeds 120 chars.`, {
      code: 'invalid_dossier_delta',
      statusCode: 400,
    });
  }
  return cleaned;
}

function validateDeltaPlacementFields(rawObj, labelPrefix) {
  const out = {};
  const anchors = [];
  for (const key of ['afterTodoId', 'beforeTodoId', 'parentTodoId']) {
    if (rawObj[key] !== undefined && rawObj[key] !== null && rawObj[key] !== '') {
      out[key] = validateDeltaStrictTodoId(rawObj[key], `${labelPrefix}.${key}`);
      anchors.push(key);
    }
  }
  if (anchors.length > 1) {
    throw buildDossierError(
      `${labelPrefix} may specify at most one of afterTodoId, beforeTodoId, parentTodoId.`,
      { code: 'invalid_dossier_delta', statusCode: 400 },
    );
  }
  if (rawObj.position !== undefined && rawObj.position !== null && rawObj.position !== '') {
    if (typeof rawObj.position !== 'string') {
      throw buildDossierError(`${labelPrefix}.position must be "top" or "bottom".`, {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    const pos = rawObj.position.trim().toLowerCase();
    if (pos !== 'top' && pos !== 'bottom') {
      throw buildDossierError(`${labelPrefix}.position must be "top" or "bottom".`, {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    out.position = pos;
  }
  if (rawObj.sectionHeading !== undefined && rawObj.sectionHeading !== null && rawObj.sectionHeading !== '') {
    out.sectionHeading = validateDeltaSectionHeading(
      rawObj.sectionHeading,
      `${labelPrefix}.sectionHeading`,
    );
  }
  if (rawObj.createSectionIfMissing !== undefined) {
    const flag = parseOptionalBooleanStrict(
      rawObj.createSectionIfMissing,
      `${labelPrefix}.createSectionIfMissing`,
    );
    if (flag !== undefined) out.createSectionIfMissing = flag;
  }
  return out;
}

function validateDeltaTodoOp(rawOp, idx) {
  if (!isPlainDeltaObject(rawOp)) {
    throw buildDossierError(`todoOps[${idx}] must be an object.`, {
      code: 'invalid_dossier_delta',
      statusCode: 400,
    });
  }
  const opKind = typeof rawOp.op === 'string' ? rawOp.op.trim().toLowerCase() : '';
  if (opKind === 'insert') {
    assertAllowedDeltaKeys(rawOp, DELTA_INSERT_OP_KEYS, `todoOps[${idx}]`);
    const cleanText = validateTodoTextInput(rawOp.text).replace(/\u00b7+/g, '-');
    const cleanOp = { op: 'insert', text: cleanText };
    const checked = parseOptionalBooleanStrict(rawOp.checked, `todoOps[${idx}].checked`);
    if (checked !== undefined) cleanOp.checked = checked;
    if (rawOp.notes !== undefined) {
      cleanOp.notes = validateTodoNotesArray(rawOp.notes, `todoOps[${idx}].notes`).map((n) =>
        n.replace(/\u00b7+/g, '-'),
      );
    }
    Object.assign(cleanOp, validateDeltaPlacementFields(rawOp, `todoOps[${idx}]`));
    return cleanOp;
  }
  if (opKind === 'update') {
    assertAllowedDeltaKeys(rawOp, DELTA_UPDATE_OP_KEYS, `todoOps[${idx}]`);
    const todoId = validateDeltaStrictTodoId(rawOp.todoId, `todoOps[${idx}].todoId`);
    const cleanOp = { op: 'update', todoId };
    const checked = parseOptionalBooleanStrict(rawOp.checked, `todoOps[${idx}].checked`);
    if (checked !== undefined) cleanOp.checked = checked;
    if (rawOp.text !== undefined) {
      cleanOp.text = validateTodoTextInput(rawOp.text).replace(/\u00b7+/g, '-');
    }
    if (rawOp.notes !== undefined && rawOp.appendNote !== undefined) {
      throw buildDossierError(`todoOps[${idx}] cannot combine notes and appendNote.`, {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    if (rawOp.notes !== undefined) {
      cleanOp.notes = validateTodoNotesArray(rawOp.notes, `todoOps[${idx}].notes`).map((n) =>
        n.replace(/\u00b7+/g, '-'),
      );
    }
    if (rawOp.appendNote !== undefined) {
      cleanOp.appendNote = validateTodoNoteLineInput(
        rawOp.appendNote,
        `todoOps[${idx}].appendNote`,
      ).replace(/\u00b7+/g, '-');
    }
    if (rawOp.moveTo !== undefined && rawOp.moveTo !== null) {
      if (!isPlainDeltaObject(rawOp.moveTo)) {
        throw buildDossierError(`todoOps[${idx}].moveTo must be an object.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      assertAllowedDeltaKeys(rawOp.moveTo, DELTA_MOVETO_KEYS, `todoOps[${idx}].moveTo`);
      cleanOp.moveTo = validateDeltaPlacementFields(rawOp.moveTo, `todoOps[${idx}].moveTo`);
    }
    if (
      cleanOp.checked === undefined &&
      cleanOp.text === undefined &&
      cleanOp.notes === undefined &&
      cleanOp.appendNote === undefined &&
      cleanOp.moveTo === undefined
    ) {
      throw buildDossierError(
        `todoOps[${idx}] update requires at least one of checked, text, notes, appendNote, or moveTo.`,
        { code: 'invalid_dossier_delta', statusCode: 400 },
      );
    }
    return cleanOp;
  }
  if (opKind === 'delete') {
    assertAllowedDeltaKeys(rawOp, DELTA_DELETE_OP_KEYS, `todoOps[${idx}]`);
    const cleanOp = { op: 'delete' };
    const cascade = parseOptionalBooleanStrict(rawOp.cascade, `todoOps[${idx}].cascade`);
    if (cascade !== undefined) cleanOp.cascade = cascade;
    if (rawOp.todoIds !== undefined) {
      if (!Array.isArray(rawOp.todoIds) || rawOp.todoIds.length === 0) {
        throw buildDossierError(`todoOps[${idx}].todoIds must be a non-empty array.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      if (rawOp.todoIds.length > TASK_TODO_DELETE_MAX_COUNT) {
        throw buildDossierError(
          `todoOps[${idx}].todoIds exceeds ${TASK_TODO_DELETE_MAX_COUNT} items.`,
          { code: 'invalid_dossier_delta', statusCode: 400 },
        );
      }
      cleanOp.todoIds = rawOp.todoIds.map((entry, j) => {
        if (typeof entry === 'string') {
          return validateDeltaStrictTodoId(entry, `todoOps[${idx}].todoIds[${j}]`);
        }
        if (isPlainDeltaObject(entry)) {
          assertAllowedDeltaKeys(entry, new Set(['todoId']), `todoOps[${idx}].todoIds[${j}]`);
          return validateDeltaStrictTodoId(entry.todoId, `todoOps[${idx}].todoIds[${j}].todoId`);
        }
        throw buildDossierError(`todoOps[${idx}].todoIds[${j}] must be a todoId string.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      });
    } else if (rawOp.todoId !== undefined) {
      cleanOp.todoId = validateDeltaStrictTodoId(rawOp.todoId, `todoOps[${idx}].todoId`);
    } else {
      throw buildDossierError(`todoOps[${idx}] delete requires todoId or todoIds.`, {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    return cleanOp;
  }
  throw buildDossierError(`Invalid todoOps[${idx}].op "${rawOp.op || ''}".`, {
    code: 'invalid_dossier_delta',
    statusCode: 400,
  });
}

function validateAndNormalizeDossierDelta(rawObj, { nowIso = '' } = {}) {
  assertNoPrototypePollutionKeys(rawObj);
  if (!isPlainDeltaObject(rawObj)) {
    throw buildDossierError('Dossier delta payload must be a JSON object.', {
      code: 'invalid_dossier_delta',
      statusCode: 400,
    });
  }
  assertAllowedDeltaKeys(rawObj, DELTA_TOP_LEVEL_KEYS, 'dossier delta');
  if (rawObj.version !== 1) {
    throw buildDossierError(`Unsupported dossier delta version "${rawObj.version}". Expected 1.`, {
      code: 'invalid_dossier_delta',
      statusCode: 400,
    });
  }

  let summary = '';
  if (rawObj.summary !== undefined && rawObj.summary !== null) {
    if (typeof rawObj.summary !== 'string' || rawObj.summary.includes('\0')) {
      throw buildDossierError('Invalid delta `summary`: expected clean string.', {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    summary = sanitizeSingleLineTaskText(rawObj.summary, DOSSIER_DELTA_SUMMARY_MAX_LEN).replace(
      /\u00b7+/g,
      '-',
    );
  }

  const timelinePrepend = [];
  if (rawObj.timelinePrepend !== undefined && rawObj.timelinePrepend !== null) {
    if (!Array.isArray(rawObj.timelinePrepend)) {
      throw buildDossierError('`timelinePrepend` must be an array of strings.', {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    if (rawObj.timelinePrepend.length > DOSSIER_DELTA_TIMELINE_MAX) {
      throw buildDossierError(
        `\`timelinePrepend\` exceeds ${DOSSIER_DELTA_TIMELINE_MAX} items limit.`,
        { code: 'invalid_dossier_delta', statusCode: 400 },
      );
    }
    for (let i = 0; i < rawObj.timelinePrepend.length; i += 1) {
      const item = rawObj.timelinePrepend[i];
      if (typeof item !== 'string' || item.includes('\0') || DELTA_TIMELINE_CTRL_RE.test(item)) {
        throw buildDossierError(`Invalid timelinePrepend[${i}]: expected clean string.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      const normItem = normalizeEol(item).replace(/\u00b7+/g, '-').trim();
      if (!normItem || normItem.length > DOSSIER_DELTA_TIMELINE_ITEM_MAX_LEN) {
        throw buildDossierError(
          `timelinePrepend[${i}] must be 1..${DOSSIER_DELTA_TIMELINE_ITEM_MAX_LEN} chars.`,
          { code: 'invalid_dossier_delta', statusCode: 400 },
        );
      }
      if (!hasBalancedMarkdownFences(normItem)) {
        throw buildDossierError(`timelinePrepend[${i}] contains unbalanced code fences.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      if (normItem.split('\n').some((l) => /^#{1,6}(?:\s|$)/.test(l))) {
        throw buildDossierError(`timelinePrepend[${i}] must not contain Markdown headings.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      const formatted = formatTimelineEntryText(normItem, { nowIso });
      timelinePrepend.push(formatted);
    }
  }

  const todoOps = [];
  if (rawObj.todoOps !== undefined && rawObj.todoOps !== null) {
    if (!Array.isArray(rawObj.todoOps)) {
      throw buildDossierError('`todoOps` must be an array.', {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    if (rawObj.todoOps.length > DOSSIER_DELTA_TODO_OPS_MAX) {
      throw buildDossierError(`\`todoOps\` exceeds ${DOSSIER_DELTA_TODO_OPS_MAX} items limit.`, {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    for (let i = 0; i < rawObj.todoOps.length; i += 1) {
      todoOps.push(validateDeltaTodoOp(rawObj.todoOps[i], i));
    }
  }

  const sectionUpdates = {};
  if (rawObj.sectionUpdates !== undefined && rawObj.sectionUpdates !== null) {
    if (!isPlainDeltaObject(rawObj.sectionUpdates)) {
      throw buildDossierError('`sectionUpdates` must be a plain object.', {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    for (const secKey of Object.getOwnPropertyNames(rawObj.sectionUpdates)) {
      if (!DOSSIER_DELTA_ALLOWED_SECTIONS.has(secKey)) {
        throw buildDossierError(
          `Section "${secKey}" is forbidden in delta sectionUpdates. Only "background" and "solution" are allowed.`,
          { code: 'invalid_dossier_delta', statusCode: 400 },
        );
      }
      const rawUpd = rawObj.sectionUpdates[secKey];
      if (!isPlainDeltaObject(rawUpd)) {
        throw buildDossierError(`sectionUpdates.${secKey} must be an object.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      assertAllowedDeltaKeys(rawUpd, DELTA_SECTION_UPDATE_KEYS, `sectionUpdates.${secKey}`);
      const updMode = typeof rawUpd.mode === 'string' ? rawUpd.mode.trim().toLowerCase() : '';
      if (updMode !== 'append' && updMode !== 'replace') {
        throw buildDossierError(
          `Invalid mode "${rawUpd.mode || ''}" in sectionUpdates.${secKey}. Expected "append" or "replace".`,
          { code: 'invalid_dossier_delta', statusCode: 400 },
        );
      }
      if (typeof rawUpd.content !== 'string' || rawUpd.content.includes('\0')) {
        throw buildDossierError(`Invalid content in sectionUpdates.${secKey}.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      const cleanContent = normalizeEol(rawUpd.content).replace(/\u00b7+/g, '-');
      if (updMode === 'append' && !cleanContent.trim()) {
        throw buildDossierError(`sectionUpdates.${secKey} append content cannot be empty.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      const secBytes = Buffer.byteLength(cleanContent, 'utf8');
      if (secBytes > DOSSIER_DELTA_SECTION_MAX_BYTES) {
        throw buildDossierError(
          `sectionUpdates.${secKey} exceeds 32 KB limit (${secBytes} bytes).`,
          { code: 'invalid_dossier_delta', statusCode: 400 },
        );
      }
      if (!hasBalancedMarkdownFences(cleanContent)) {
        throw buildDossierError(
          `sectionUpdates.${secKey} contains unbalanced Markdown code fences.`,
          { code: 'invalid_dossier_delta', statusCode: 400 },
        );
      }
      if (cleanContent.split('\n').some((l) => /^##(?:\s|$)/.test(l))) {
        throw buildDossierError(
          `sectionUpdates.${secKey} must not contain level-2 (##) headings.`,
          { code: 'invalid_dossier_delta', statusCode: 400 },
        );
      }
      sectionUpdates[secKey] = {
        mode: updMode,
        content: cleanContent,
      };
    }
  }

  const docsAdd = [];
  if (rawObj.docsAdd !== undefined && rawObj.docsAdd !== null) {
    if (!Array.isArray(rawObj.docsAdd)) {
      throw buildDossierError('`docsAdd` must be an array.', {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    if (rawObj.docsAdd.length > DOSSIER_DELTA_DOCS_MAX) {
      throw buildDossierError(`\`docsAdd\` exceeds ${DOSSIER_DELTA_DOCS_MAX} items limit.`, {
        code: 'invalid_dossier_delta',
        statusCode: 400,
      });
    }
    const seenDocKeys = new Set();
    for (let i = 0; i < rawObj.docsAdd.length; i += 1) {
      const rawDoc = rawObj.docsAdd[i];
      if (!isPlainDeltaObject(rawDoc)) {
        throw buildDossierError(`docsAdd[${i}] must be an object.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      assertAllowedDeltaKeys(rawDoc, DELTA_DOC_ADD_KEYS, `docsAdd[${i}]`);
      if (typeof rawDoc.target !== 'string' || !rawDoc.target.trim() || rawDoc.target.includes('\0') || CONTROL_CHAR_RE.test(rawDoc.target)) {
        throw buildDossierError(`Invalid docsAdd[${i}].target.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      if (rawDoc.kind !== undefined && (typeof rawDoc.kind !== 'string' || !VALID_TASK_DOC_KINDS.has(rawDoc.kind.trim().toLowerCase()))) {
        throw buildDossierError(`Invalid docsAdd[${i}].kind "${rawDoc.kind}".`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      if (rawDoc.label !== undefined && (typeof rawDoc.label !== 'string' || rawDoc.label.includes('\0') || CONTROL_CHAR_RE.test(rawDoc.label))) {
        throw buildDossierError(`Invalid docsAdd[${i}].label.`, {
          code: 'invalid_dossier_delta',
          statusCode: 400,
        });
      }
      const cleanDoc = sanitizeDossierLedgerDocEntry({
        kind: rawDoc.kind || '',
        label: rawDoc.label ? rawDoc.label.replace(/\u00b7+/g, '-') : '',
        target: rawDoc.target,
      });
      if (!cleanDoc) {
        throw buildDossierError(
          `docsAdd[${i}] target "${rawDoc.target}" failed path/URL security validation.`,
          { code: 'invalid_dossier_delta', statusCode: 400 },
        );
      }
      const dk = normalizeDocDedupKey(cleanDoc.kind, cleanDoc.target);
      if (!seenDocKeys.has(dk)) {
        seenDocKeys.add(dk);
        docsAdd.push(cleanDoc);
      }
    }
  }

  const noOp =
    timelinePrepend.length === 0 &&
    todoOps.length === 0 &&
    Object.keys(sectionUpdates).length === 0 &&
    docsAdd.length === 0;

  return {
    noOp,
    delta: {
      version: 1,
      summary,
      timelinePrepend,
      todoOps,
      sectionUpdates,
      docsAdd,
    },
  };
}

/**
 * Dual-protocol extractor for background dossier refresh outputs:
 * - Prefers structured Delta JSON wrapped in `<!-- APT_DOSSIER_DELTA_BEGIN --> ... <!-- APT_DOSSIER_DELTA_END -->`
 * - Falls back seamlessly to `<!-- APT_DOSSIER_BEGIN --> ... <!-- APT_DOSSIER_END -->` (`full_v1`)
 * - Preserves Phase 1 markerless 5-section `# [tsk-NNN]` fallback (`fallbackParsed: true`)
 */
export function extractDossierRefreshOutput(
  rawText,
  { expectedTaskLocalId = '', expectedMode = 'full', nowIso = '' } = {},
) {
  if (typeof rawText !== 'string') {
    return {
      ok: false,
      protocol: expectedMode === 'delta' ? 'delta_v1' : 'full_v1',
      noOp: false,
      delta: null,
      content: '',
      sha256: '',
      byteSize: 0,
      fallbackParsed: false,
      hasBeginMarker: false,
      hasEndMarker: false,
      errorCode: 'invalid_dossier_output',
      error: 'Assistant output must be a string.',
    };
  }
  if (rawText.includes('\0')) {
    return {
      ok: false,
      protocol: expectedMode === 'delta' ? 'delta_v1' : 'full_v1',
      noOp: false,
      delta: null,
      content: '',
      sha256: '',
      byteSize: 0,
      fallbackParsed: false,
      hasBeginMarker:
        rawText.includes(DOSSIER_DELTA_BEGIN_MARKER) || rawText.includes(DOSSIER_BEGIN_MARKER),
      hasEndMarker:
        rawText.includes(DOSSIER_DELTA_END_MARKER) || rawText.includes(DOSSIER_END_MARKER),
      errorCode: 'invalid_dossier_output',
      error: 'Dossier output contains NUL byte.',
    };
  }

  const norm = normalizeEol(rawText);
  let deltaPairs = scanDossierMarkerPairs(
    norm,
    DOSSIER_DELTA_BEGIN_MARKER,
    DOSSIER_DELTA_END_MARKER,
  );
  if (deltaPairs.length === 0) {
    const unwrappedOuter = stripSingleOuterMarkdownFence(norm, [
      '',
      'markdown',
      'md',
      'json',
      'text',
      'txt',
    ]);
    if (unwrappedOuter) {
      deltaPairs = scanDossierMarkerPairs(
        unwrappedOuter,
        DOSSIER_DELTA_BEGIN_MARKER,
        DOSSIER_DELTA_END_MARKER,
      );
    }
  }

  if (deltaPairs.length > 0) {
    const pickedRaw = String(deltaPairs[deltaPairs.length - 1] || '');
    let jsonCandidate = trimEdgeNewlines(pickedRaw);
    const innerUnwrapped = stripSingleOuterMarkdownFence(jsonCandidate, [
      '',
      'json',
      'jsonc',
      'text',
      'txt',
    ]);
    if (innerUnwrapped) {
      jsonCandidate = trimEdgeNewlines(innerUnwrapped);
    }
    if (!jsonCandidate.trim()) {
      return {
        ok: false,
        protocol: 'delta_v1',
        noOp: false,
        delta: null,
        content: '',
        sha256: '',
        byteSize: 0,
        fallbackParsed: false,
        hasBeginMarker: true,
        hasEndMarker: true,
        errorCode: 'invalid_dossier_delta',
        error: 'Extracted dossier delta block is empty.',
      };
    }
    let parsedJson;
    try {
      parsedJson = JSON.parse(jsonCandidate, (k, v) => {
        if (FORBIDDEN_DELTA_PROTO_KEYS.has(k)) {
          throw buildDossierError(`Forbidden key "${k}" in dossier delta JSON.`, {
            code: 'invalid_dossier_delta',
            statusCode: 400,
          });
        }
        return v;
      });
    } catch (parseErr) {
      return {
        ok: false,
        protocol: 'delta_v1',
        noOp: false,
        delta: null,
        content: '',
        sha256: '',
        byteSize: Buffer.byteLength(jsonCandidate, 'utf8'),
        fallbackParsed: false,
        hasBeginMarker: true,
        hasEndMarker: true,
        errorCode: parseErr?.code || 'invalid_dossier_delta',
        error: parseErr?.message || 'Failed to parse dossier delta JSON.',
      };
    }
    try {
      const { noOp, delta } = validateAndNormalizeDossierDelta(parsedJson, { nowIso });
      return {
        ok: true,
        protocol: 'delta_v1',
        noOp,
        delta,
        content: '',
        sha256: '',
        byteSize: Buffer.byteLength(jsonCandidate, 'utf8'),
        fallbackParsed: false,
        hasBeginMarker: true,
        hasEndMarker: true,
        errorCode: '',
        error: '',
      };
    } catch (valErr) {
      return {
        ok: false,
        protocol: 'delta_v1',
        noOp: false,
        delta: null,
        content: '',
        sha256: '',
        byteSize: Buffer.byteLength(jsonCandidate, 'utf8'),
        fallbackParsed: false,
        hasBeginMarker: true,
        hasEndMarker: true,
        errorCode: valErr?.code || 'invalid_dossier_delta',
        error: valErr?.message || 'Invalid dossier delta schema.',
      };
    }
  }

  // Backward-compatible full_v1 extraction (or markerless 5-section fallback)
  let fullPairs = scanDossierMarkerPairs(norm, DOSSIER_BEGIN_MARKER, DOSSIER_END_MARKER);
  if (fullPairs.length === 0) {
    const unwrappedFull = stripSingleOuterMarkdownFence(norm);
    if (unwrappedFull) {
      fullPairs = scanDossierMarkerPairs(unwrappedFull, DOSSIER_BEGIN_MARKER, DOSSIER_END_MARKER);
    }
  }
  const hasPartialDeltaMarker =
    norm.includes(DOSSIER_DELTA_BEGIN_MARKER) || norm.includes(DOSSIER_DELTA_END_MARKER);
  if (fullPairs.length === 0 && hasPartialDeltaMarker) {
    return {
      ok: false,
      protocol: 'delta_v1',
      noOp: false,
      delta: null,
      content: '',
      sha256: '',
      byteSize: 0,
      fallbackParsed: false,
      hasBeginMarker: norm.includes(DOSSIER_DELTA_BEGIN_MARKER),
      hasEndMarker: norm.includes(DOSSIER_DELTA_END_MARKER),
      errorCode: 'dossier_markers_missing',
      error: `Missing valid ${DOSSIER_DELTA_BEGIN_MARKER} ... ${DOSSIER_DELTA_END_MARKER} block in assistant output.`,
    };
  }

  const fullRes = extractDossierBlockFromText(rawText, { expectedTaskLocalId });
  if (fullRes.ok) {
    return {
      ...fullRes,
      protocol: 'full_v1',
      noOp: false,
      delta: null,
    };
  }
  return {
    ...fullRes,
    protocol: expectedMode === 'delta' ? 'delta_v1' : 'full_v1',
    noOp: false,
    delta: null,
  };
}

function findUnclosedMarkdownFence(text) {
  const norm = normalizeEol(text || '');
  if (!norm) return null;
  const lines = norm.split('\n');
  let fence = null;
  for (const line of lines) {
    fence = stepFenceState(line, fence);
  }
  return fence;
}

function closeUnclosedMarkdownFence(text) {
  const norm = normalizeEol(text || '');
  if (!norm) return '';
  const fence = findUnclosedMarkdownFence(norm);
  if (!fence) return norm;
  return `${norm}\n${fence.ch.repeat(fence.len)}`;
}

function computeMaxBacktickRun(text) {
  const s = String(text ?? '');
  let maxRun = 0;
  let cur = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) === 96 /* '`' */) {
      cur += 1;
      if (cur > maxRun) maxRun = cur;
    } else if (cur !== 0) {
      cur = 0;
    }
  }
  return maxRun;
}

function truncateUtf8BudgetAndCloseFences(text, maxBytes, suffix = '') {
  let clipped = truncateUtf8ToBytes(text, maxBytes, suffix);
  const openFence = findUnclosedMarkdownFence(clipped);
  if (!openFence) return clipped;
  const closingOverhead = openFence.len + 1;
  if (Buffer.byteLength(clipped, 'utf8') + closingOverhead > maxBytes && maxBytes > closingOverhead + 64) {
    clipped = truncateUtf8ToBytes(text, maxBytes - closingOverhead, suffix);
  }
  return closeUnclosedMarkdownFence(clipped);
}

function buildDossierSkeletonForPrompt({ cleanDossier, briefPath, totalBytes, isZh }) {
  const lineCount = cleanDossier ? cleanDossier.split('\n').length : 0;
  const sectionsMeta = listDossierSectionsMeta(cleanDossier);
  const bgLines = extractDossierSectionLines(cleanDossier, 'background');
  const solLines = extractDossierSectionLines(cleanDossier, 'solution');
  const tlLines = extractDossierSectionLines(cleanDossier, 'timeline').filter((l) => l.trim());
  const scannedTodos = scanTaskDossierTodos(cleanDossier);

  const sectionDirLines = sectionsMeta.map(
    (s) =>
      `- \`## ${s.heading}\`${s.key ? ` (${s.key})` : ''}: lines ${s.startLine}-${s.endLine} (${s.byteSize} bytes)`,
  );
  const bgExcerpt = closeUnclosedMarkdownFence(
    truncateUtf8ToBytes(bgLines.join('\n').trim(), 1200, '\n...(truncated)...'),
  );
  const solExcerpt = closeUnclosedMarkdownFence(
    truncateUtf8ToBytes(solLines.join('\n').trim(), 1200, '\n...(truncated)...'),
  );
  const tlHeadRaw = tlLines.slice(0, 15).map((l) => truncateUtf8ToBytes(l, 360));
  const tlOmitted = Math.max(0, tlLines.length - tlHeadRaw.length);
  const tlHead =
    tlHeadRaw.length > 0 ? closeUnclosedMarkdownFence(tlHeadRaw.join('\n')).split('\n') : [];
  const todoChecklistLines = scannedTodos.todos.map(
    (td) => `- [${td.checked ? 'x' : ' '}] ${truncateUtf8ToBytes(td.text, 240)} (\`${td.todoId}\`)`,
  );

  const parts = isZh
    ? [
        `> [大档案自适应骨架化] 当前档案 \`${briefPath}\` 总大小 ${totalBytes} bytes（${lineCount} 行），已超过 32 KB。以下为结构化骨架（<= 16 KB）；若具备只读文件工具，可按需使用 \`read_file\` 读取具体行号范围。`,
        '',
        '### 章节行号与字节索引',
        ...(sectionDirLines.length > 0 ? sectionDirLines : ['- （无二级章节）']),
        '',
        '### 背景与目标（首屏摘要）',
        bgExcerpt || '_暂无_',
        '',
        '### 解决方案（首屏摘要）',
        solExcerpt || '_暂无_',
        '',
        `### 处理经过（时间线，最近 ${tlHead.length} / 共 ${tlLines.length} 条）`,
        ...(tlHead.length > 0 ? tlHead : ['_暂无_']),
        ...(tlOmitted > 0 ? [`- ...（更早 ${tlOmitted} 行已省略）`] : []),
        '',
        `### 当前待办与路线图 (${todoChecklistLines.length})`,
        ...(todoChecklistLines.length > 0 ? todoChecklistLines : ['- _暂无待办_']),
      ]
    : [
        `> [Large Dossier Skeleton] \`${briefPath}\` is ${totalBytes} bytes (${lineCount} lines, > 32 KB). Below is a compact <= 16 KB structural skeleton; read-only tools may inspect specific line ranges via \`read_file\`.`,
        '',
        '### Section Directory (Line Ranges & Bytes)',
        ...(sectionDirLines.length > 0 ? sectionDirLines : ['- (none)']),
        '',
        '### Background & Goals (Head Excerpt)',
        bgExcerpt || '_empty_',
        '',
        '### Solution (Head Excerpt)',
        solExcerpt || '_empty_',
        '',
        `### Timeline (Latest ${tlHead.length} of ${tlLines.length} lines)`,
        ...(tlHead.length > 0 ? tlHead : ['_empty_']),
        ...(tlOmitted > 0 ? [`- ...(${tlOmitted} earlier lines omitted)`] : []),
        '',
        `### Roadmap & Todos (${todoChecklistLines.length})`,
        ...(todoChecklistLines.length > 0 ? todoChecklistLines : ['- _empty_']),
      ];

  const clipped = truncateUtf8ToBytes(
    parts.join('\n'),
    Math.max(1024, DOSSIER_SKELETON_MAX_BYTES - 16),
    '\n...(skeleton clipped)...',
  );
  return closeUnclosedMarkdownFence(clipped);
}

function buildBudgetedThreadsSection({
  linkedThreads = [],
  lastSuccessfulRefreshAt = '',
  isZh = false,
  budgetBytes = DOSSIER_PROMPT_THREADS_MAX_BYTES,
}) {
  const annotated = (Array.isArray(linkedThreads) ? linkedThreads : [])
    .filter(Boolean)
    .map((th) => ({
      th,
      tsMs: parseIsoTimestampMs(
        th.lastCompletedAt || th.archivedAt || th.updatedAt || th.createdAt || '',
      ),
      seq: parsePositiveSeq(th.projectSeq),
      tid: String(th.threadId || ''),
    }));
  annotated.sort((a, b) => {
    if (a.tsMs !== b.tsMs) return b.tsMs - a.tsMs;
    if (a.seq !== b.seq) return b.seq - a.seq;
    return b.tid.localeCompare(a.tid);
  });

  const heading = isZh
    ? `## 关联线程增量窗口与摘要 (${annotated.length})`
    : `## Linked Threads Incremental Window & Summaries (${annotated.length})`;
  if (annotated.length === 0) {
    return `${heading}\n${isZh ? '- （暂无关联线程）' : '- (none)'}`;
  }

  const watermarkMs = parseIsoTimestampMs(lastSuccessfulRefreshAt);
  const deltaThreads = [];
  const historyThreads = [];
  for (const item of annotated) {
    if (watermarkMs > 0 && item.tsMs > 0 && item.tsMs <= watermarkMs) {
      historyThreads.push(item.th);
    } else {
      deltaThreads.push(item.th);
    }
  }

  const formatThreadFull = (th) => {
    const tid = String(th.localId || th.displayId || th.threadId || '').trim();
    const st = th.archived ? 'archived' : th.bucket || th.runState || 'idle';
    const eng = th.engine || 'antigravity';
    const branch = th.branch ? ` | branch=${th.branch}` : '';
    const commit = th.git?.lastCommit ? ` | commit=${th.git.lastCommit}` : '';
    const tsHint = String(th.lastCompletedAt || th.archivedAt || th.updatedAt || '').slice(0, 19);
    const tsPart = tsHint ? ` | ${tsHint}` : '';
    const sum = sanitizeSingleLineTaskText(
      th.completionSummary || th.lastSummary || th.taskSnippet || '',
      240,
    );
    return `- \`${tid}\` [${st} | ${eng}${branch}${commit}${tsPart}] ${sanitizeSingleLineTaskText(th.title || '', 100)}${sum ? `\n  > ${sum}` : ''}`;
  };

  const formatThreadCompact = (th) => {
    const tid = String(th.localId || th.displayId || th.threadId || '').trim();
    const st = th.archived ? 'archived' : th.bucket || th.runState || 'idle';
    const tsHint = String(th.lastCompletedAt || th.archivedAt || th.updatedAt || '').slice(0, 10);
    return `- \`${tid}\` [${st}${tsHint ? ` | ${tsHint}` : ''}] ${sanitizeSingleLineTaskText(th.title || '', 90)}`;
  };

  const footerReserveBytes = 220;
  const maxBodyBytes = Math.max(512, budgetBytes - footerReserveBytes);
  const lines = [heading];
  if (watermarkMs > 0) {
    lines.push(
      isZh
        ? `> 增量水位线: ${lastSuccessfulRefreshAt}（增量线程 ${deltaThreads.length} 条，历史线程 ${historyThreads.length} 条）`
        : `> Incremental watermark: ${lastSuccessfulRefreshAt} (${deltaThreads.length} new/updated, ${historyThreads.length} historical)`,
    );
  }
  let usedBytes = Buffer.byteLength(lines.join('\n'), 'utf8');
  let shownCount = 0;

  for (const th of deltaThreads) {
    const line = formatThreadFull(th);
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (usedBytes + lineBytes > maxBodyBytes && shownCount > 0) break;
    lines.push(line);
    usedBytes += lineBytes;
    shownCount += 1;
  }

  let historyShown = 0;
  const historySlice = historyThreads.slice(0, DOSSIER_PROMPT_HISTORY_CAP);
  for (const th of historySlice) {
    const line = formatThreadCompact(th);
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (usedBytes + lineBytes > maxBodyBytes && shownCount > 0) break;
    if (historyShown === 0 && watermarkMs > 0) {
      const subHead = isZh ? '### 历史线程精简摘要（最近）' : '### Recent Historical Threads';
      lines.push(subHead);
      usedBytes += Buffer.byteLength(subHead, 'utf8') + 1;
    }
    lines.push(line);
    usedBytes += lineBytes;
    shownCount += 1;
    historyShown += 1;
  }

  const omitted = annotated.length - shownCount;
  if (omitted > 0) {
    lines.push(
      isZh
        ? `- ...显示最新 ${shownCount} / 共 ${annotated.length} 条关联线程，其余 ${omitted} 条更早历史已省略。`
        : `- ...showing latest ${shownCount} of ${annotated.length} linked threads (${omitted} older historical threads omitted).`,
    );
  }

  return truncateUtf8BudgetAndCloseFences(
    lines.join('\n'),
    budgetBytes,
    '\n...(threads clipped)...',
  );
}

/**
 * Return true when a dossier file is missing, blank, or still an untouched template from `init`.
 */
export function isTaskDossierEmptyOrTemplate(markdown) {
  const norm = normalizeEol(markdown || '').trim();
  if (!norm) return true;
  const scannedTodos = scanTaskDossierTodos(norm, { includeAllSections: true });
  if (scannedTodos.todos.length > 0) return false;

  const sectionsMeta = listDossierSectionsMeta(norm);
  for (const meta of sectionsMeta) {
    if (!meta.key) {
      const customLines = extractDossierSectionLines(norm, meta.heading);
      if (customLines.some((l) => l.trim())) return false;
    }
  }

  for (const secKey of ['background', 'solution', 'docs']) {
    const lines = extractDossierSectionLines(norm, secKey);
    if (lines.some((l) => !isDossierSectionPlaceholderLine(l))) return false;
  }

  const tlLines = extractDossierSectionLines(norm, 'timeline');
  for (const line of tlLines) {
    if (isDossierSectionPlaceholderLine(line)) continue;
    if (/^-\s+\[\d{4}-\d{2}-\d{2}\]\s+(?:创建任务档案|Task dossier initialized)\s*$/i.test(line.trim())) {
      continue;
    }
    return false;
  }
  return true;
}

function buildDeltaDossierContextForPrompt({
  cleanDossier,
  briefPath,
  totalBytes,
  isZh,
  budgetBytes = DOSSIER_PROMPT_DOSSIER_MAX_BYTES,
}) {
  const lineCount = cleanDossier ? cleanDossier.split('\n').length : 0;
  const sectionsMeta = listDossierSectionsMeta(cleanDossier);
  const bgLines = extractDossierSectionLines(cleanDossier, 'background');
  const solLines = extractDossierSectionLines(cleanDossier, 'solution');
  const tlLines = extractDossierSectionLines(cleanDossier, 'timeline').filter((l) => l.trim());
  const docLines = extractDossierSectionLines(cleanDossier, 'docs').filter((l) => l.trim());
  const scannedTodos = scanTaskDossierTodos(cleanDossier, { includeAllSections: false });

  const sectionDirLines = sectionsMeta.map(
    (s) =>
      `- \`## ${s.heading}\`${s.key ? ` (${s.key})` : ''}: lines ${s.startLine}-${s.endLine} (${s.byteSize} bytes)`,
  );

  const headerLines = isZh
    ? [
        `## 当前任务档案增量上下文（原文 ${totalBytes} bytes，${lineCount} 行）`,
        `> 档案 \`${briefPath}\` 仅摘要展示各章节与完整 \`todoId\` 清单；请仅在 JSON 中输出有变化的部分。`,
        '',
        '### 章节索引',
        ...(sectionDirLines.length > 0 ? sectionDirLines : ['- （无二级章节）']),
      ]
    : [
        `## Current Dossier Context for Delta (${totalBytes} bytes, ${lineCount} lines)`,
        `> Compact structural context for \`${briefPath}\` with exact \`todoId\` anchors; output only changed fields in Delta JSON.`,
        '',
        '### Section Directory',
        ...(sectionDirLines.length > 0 ? sectionDirLines : ['- (none)']),
      ];
  const headerBlock = headerLines.join('\n');
  const headerBytes = Buffer.byteLength(headerBlock, 'utf8');
  const minNarrativeBytes = Math.min(8192, Math.floor(budgetBytes * 0.2));
  const todoBudget = Math.max(4096, budgetBytes - headerBytes - minNarrativeBytes - 16);
  const todoCount = scannedTodos.todos.length;
  const perTodoTextBytes = Math.max(
    36,
    Math.min(220, Math.floor(todoBudget / Math.max(1, todoCount)) - 36),
  );

  const buildFormattedTodoEntries = (textMaxBytes) =>
    scannedTodos.todos.map((td) => {
      const indentPad = '  '.repeat(Math.min(4, Math.max(0, Number(td.depth) || 0)));
      const line = `${indentPad}- [${td.checked ? 'x' : ' '}] ${truncateUtf8ToBytes(td.text, textMaxBytes)} (\`${td.todoId}\`)`;
      return { checked: Boolean(td.checked), line };
    });

  const todoHeading = isZh
    ? `### 当前待办与路线图（含完整 todoId，共 ${todoCount} 项）`
    : `### Roadmap & Todos (with exact todoId, ${todoCount} items)`;
  const headingBytes = Buffer.byteLength(todoHeading, 'utf8');
  let todoEntries = buildFormattedTodoEntries(perTodoTextBytes);
  let todoSection = [
    todoHeading,
    ...(todoEntries.length > 0 ? todoEntries.map((e) => e.line) : [isZh ? '- _暂无待办_' : '- _empty_']),
  ].join('\n');

  if (Buffer.byteLength(todoSection, 'utf8') > todoBudget && todoCount > 0) {
    if (todoCount <= 600) {
      const tightTextBytes = Math.max(
        20,
        Math.floor((todoBudget - headingBytes - 32) / Math.max(1, todoCount)) - 42,
      );
      if (tightTextBytes < perTodoTextBytes) {
        todoEntries = buildFormattedTodoEntries(tightTextBytes);
        todoSection = [todoHeading, ...todoEntries.map((e) => e.line)].join('\n');
      }
    }
    if (Buffer.byteLength(todoSection, 'utf8') > todoBudget) {
      const noticeReserve = 120;
      const availBytes = Math.max(256, todoBudget - headingBytes - noticeReserve);
      const keepMask = new Uint8Array(todoEntries.length);
      let usedBytes = 0;
      for (let i = 0; i < todoEntries.length; i += 1) {
        if (todoEntries[i].checked) continue;
        const bLen = Buffer.byteLength(todoEntries[i].line, 'utf8') + 1;
        if (usedBytes + bLen <= availBytes) {
          keepMask[i] = 1;
          usedBytes += bLen;
        }
      }
      for (let i = 0; i < todoEntries.length; i += 1) {
        if (!todoEntries[i].checked) continue;
        const bLen = Buffer.byteLength(todoEntries[i].line, 'utf8') + 1;
        if (usedBytes + bLen <= availBytes) {
          keepMask[i] = 1;
          usedBytes += bLen;
        }
      }
      const keptLines = [];
      let keptCount = 0;
      for (let i = 0; i < todoEntries.length; i += 1) {
        if (keepMask[i]) {
          keptLines.push(todoEntries[i].line);
          keptCount += 1;
        }
      }
      const omittedTodos = Math.max(0, todoEntries.length - keptCount);
      const omittedLine = isZh
        ? `- ...（受预算限制省略 ${omittedTodos} 项，已优先保留未勾选待办）`
        : `- ...(${omittedTodos} todo items omitted under budget; unchecked prioritized)`;
      todoSection = truncateUtf8BudgetAndCloseFences(
        [todoHeading, ...keptLines, ...(omittedTodos > 0 ? [omittedLine] : [])].join('\n'),
        todoBudget,
        '\n...(todos clipped)...',
      );
    }
  }

  const excerptCap = totalBytes > DOSSIER_SKELETON_TRIGGER_BYTES ? 1200 : 3000;
  const bgExcerpt = closeUnclosedMarkdownFence(
    truncateUtf8ToBytes(bgLines.join('\n').trim(), excerptCap, '\n...(truncated)...'),
  );
  const solExcerpt = closeUnclosedMarkdownFence(
    truncateUtf8ToBytes(solLines.join('\n').trim(), excerptCap, '\n...(truncated)...'),
  );
  const tlHeadRaw = tlLines.slice(0, 15).map((l) => truncateUtf8ToBytes(l, 360));
  const tlOmitted = Math.max(0, tlLines.length - tlHeadRaw.length);
  const tlHead =
    tlHeadRaw.length > 0 ? closeUnclosedMarkdownFence(tlHeadRaw.join('\n')).split('\n') : [];
  const docHeadLines = docLines.slice(0, 25).map((l) => truncateUtf8ToBytes(l, 240));

  const narrativeBlock = (isZh
    ? [
        '### 背景与目标（当前摘要）',
        bgExcerpt || '_暂无_',
        '',
        '### 解决方案（当前摘要）',
        solExcerpt || '_暂无_',
        '',
        `### 处理经过（最近 ${tlHead.length} / 共 ${tlLines.length} 条）`,
        ...(tlHead.length > 0 ? tlHead : ['_暂无_']),
        ...(tlOmitted > 0 ? [`- ...（更早 ${tlOmitted} 行已省略）`] : []),
        '',
        `### 关联文档条目 (${docLines.length})`,
        ...(docHeadLines.length > 0 ? docHeadLines : ['_暂无_']),
      ]
    : [
        '### Background & Goals (Current Excerpt)',
        bgExcerpt || '_empty_',
        '',
        '### Solution (Current Excerpt)',
        solExcerpt || '_empty_',
        '',
        `### Timeline (Latest ${tlHead.length} of ${tlLines.length} lines)`,
        ...(tlHead.length > 0 ? tlHead : ['_empty_']),
        ...(tlOmitted > 0 ? [`- ...(${tlOmitted} earlier lines omitted)`] : []),
        '',
        `### Linked Docs Section (${docLines.length})`,
        ...(docHeadLines.length > 0 ? docHeadLines : ['_empty_']),
      ]
  ).join('\n');

  const prefixBlock = `${headerBlock}\n\n${todoSection}`;
  const prefixBytes = Buffer.byteLength(prefixBlock, 'utf8');
  const narrativeBudget = Math.max(256, budgetBytes - prefixBytes - 4);
  const clippedNarrative = truncateUtf8BudgetAndCloseFences(
    narrativeBlock,
    narrativeBudget,
    '\n...(context clipped)...',
  );
  return closeUnclosedMarkdownFence(`${prefixBlock}\n\n${clippedNarrative}`);
}

/**
 * Build the strict read-only prompt sent to the background side session for task dossier consolidation.
 * Places output markers contract within the top 2 KB and mathematically enforces <= 96 KB UTF-8 budget.
 */
export function buildDossierRefreshPrompt({
  task = {},
  dossierContent = '',
  briefPath = '',
  linkedThreads = [],
  docs = [],
  userNote = '',
  locale = 'en',
  baseDir = '',
  repoRoot = '',
  lastSuccessfulRefreshAt = '',
  refreshMode = 'full',
} = {}) {
  const normRefreshMode = normalizeOptionalDossierRefreshMode(refreshMode) || 'full';
  const isDeltaMode = normRefreshMode === 'delta';
  const localId = getTaskDisplayId(task) || String(task.localId || task.taskKey || 'task').trim();
  const title = sanitizeSingleLineTaskText(task.title || localId, TASK_TITLE_MAX_LEN) || localId;
  const compactHeaderTitle = truncateUtf8ToBytes(title, 220);
  const status = normalizeTaskStatus(task.status, 'active');
  const issueRef = String(task.issueRef || '').trim();
  const labels = normalizeTaskLabels(task.labels);
  const labelsFormatted = labels
    .map((l) => sanitizeSingleLineTaskText(l, TASK_LABEL_MAX_LEN))
    .filter(Boolean)
    .map((l) => `\`${l}\``)
    .join(', ');
  const isZh =
    locale === 'zh-CN' ||
    locale === 'zh-TW' ||
    detectDossierLang(task, `${dossierContent || ''}\n${userNote || ''}`) === 'zh';

  const cleanNote = sanitizeSingleLineTaskText(userNote || '', 300);
  const workspaceHint = truncateUtf8ToBytes(repoRoot || baseDir || '', 400);
  const resolvedBriefPath = briefPath || `.agents/tasks/${localId}.md`;

  const topContractLines = isDeltaMode
    ? isZh
      ? [
          `# 后台只读任务档案增量整理: [${localId}] ${compactHeaderTitle}`,
          '',
          '## 严格只读红线（必须遵守）',
          '- 本会话是 **后台只读 side 会话**，严禁创建、编辑、写入或删除任何文件，严禁执行有副作用的命令。',
          '- 严禁调用 `manage_tasks`、`manage_task_todos`、`update_project_memory`、`dispatch_thread` 或 `manage_decisions`。',
          '- 仅在最后一条回复输出结构化增量 JSON；**未发生实质变更的字段留空或省略，严禁重写整个 5 段式文档**。',
          '',
          '## 输出格式要求（严格校验）',
          `输出 \`"version": 1\` 增量 JSON 并严格包裹在独立行 \`${DOSSIER_DELTA_BEGIN_MARKER}\` 与 \`${DOSSIER_DELTA_END_MARKER}\` 之间（\`todoOps\` 必须引用精确 \`todoId\`，严禁裸索引；\`sectionUpdates\` 仅允许 \`background\`/\`solution\`）：`,
          '```text',
          DOSSIER_DELTA_BEGIN_MARKER,
          '{"version":1,"summary":"...","timelinePrepend":["- [YYYY-MM-DD] ..."],"todoOps":[{"op":"insert|update|delete","todoId":"<hash16>#0"}],"sectionUpdates":{"background":{"mode":"append|replace","content":"..."}},"docsAdd":[{"kind":"doc","label":"...","target":"..."}]}',
          DOSSIER_DELTA_END_MARKER,
          '```',
        ]
      : [
          `# Background Read-Only Task Dossier Delta Consolidation: [${localId}] ${compactHeaderTitle}`,
          '',
          '## Strict Read-Only Rules (Mandatory)',
          '- This is an isolated **read-only background side session**. You MUST NOT create, edit, write, or delete any files, or run mutating commands.',
          '- Do NOT call `manage_tasks`, `manage_task_todos`, `update_project_memory`, `dispatch_thread`, or `manage_decisions`.',
          '- Output only a structured JSON delta in your final message; **omit unchanged fields and NEVER rewrite the entire 5-section dossier**.',
          '',
          '## Output Format Requirements (Strictly Validated)',
          `Output \`"version": 1\` JSON strictly between standalone \`${DOSSIER_DELTA_BEGIN_MARKER}\` and \`${DOSSIER_DELTA_END_MARKER}\` lines (\`todoOps\` must use exact \`todoId\`, never bare indices; \`sectionUpdates\` allows only \`background\`/\`solution\`):`,
          '```text',
          DOSSIER_DELTA_BEGIN_MARKER,
          '{"version":1,"summary":"...","timelinePrepend":["- [YYYY-MM-DD] ..."],"todoOps":[{"op":"insert|update|delete","todoId":"<hash16>#0"}],"sectionUpdates":{"background":{"mode":"append|replace","content":"..."}},"docsAdd":[{"kind":"doc","label":"...","target":"..."}]}',
          DOSSIER_DELTA_END_MARKER,
          '```',
        ]
    : isZh
      ? [
          `# 后台只读任务档案汇总: [${localId}] ${compactHeaderTitle}`,
          '',
          '## 严格只读红线（必须遵守）',
          '- 本会话是 **后台只读 side 会话**，严禁创建、编辑、写入或删除任何文件，严禁执行任何有副作用的命令（如 `git commit`/`write_file`/`edit_file`）。',
          '- 严禁调用 `manage_tasks`、`manage_task_todos`、`update_project_memory`、`dispatch_thread` 或 `manage_decisions`。',
          '- 如需核对关联文档或代码事实，仅可使用只读工具查阅；最终必须且仅在最后一条回复中输出整理后的完整 Markdown 档案。',
          '',
          '## 输出格式要求（严格校验）',
          `请在最终回复中输出完整的 **5 段式任务档案 Markdown**（\`# [${localId}] ...\`、元信息及 5 个标准二级章节），并严格包裹在独立行 \`${DOSSIER_BEGIN_MARKER}\` 与 \`${DOSSIER_END_MARKER}\` 之间，总大小 <= 256 KB 且勿含 U+00B7 中圆点：`,
          '```text',
          DOSSIER_BEGIN_MARKER,
          '...在此输出完整 5 段式任务档案 Markdown...',
          DOSSIER_END_MARKER,
          '```',
        ]
      : [
          `# Background Read-Only Task Dossier Consolidation: [${localId}] ${compactHeaderTitle}`,
          '',
          '## Strict Read-Only Rules (Mandatory)',
          '- This is an isolated **read-only background side session**. You MUST NOT create, edit, write, or delete any files, and MUST NOT run mutating commands.',
          '- Do NOT call `manage_tasks`, `manage_task_todos`, `update_project_memory`, `dispatch_thread`, or `manage_decisions`.',
          '- You may use read-only inspection tools if needed; output the consolidated dossier strictly in your final assistant message.',
          '',
          '## Output Format Requirements (Strictly Validated)',
          `Output the complete **5-section Task Dossier Markdown** (\`# [${localId}] ...\` + 5 standard H2 headings) strictly between standalone lines \`${DOSSIER_BEGIN_MARKER}\` and \`${DOSSIER_END_MARKER}\` (<= 256 KB, no U+00B7 middle dots):`,
          '```text',
          DOSSIER_BEGIN_MARKER,
          '...complete 5-section task dossier Markdown here...',
          DOSSIER_END_MARKER,
          '```',
        ];

  const metaLines = isZh
    ? [
        '## 任务元信息',
        `- **任务 ID**: \`${localId}\``,
        `- **任务标题**: ${title}`,
        `- **状态**: \`${status}\`${issueRef ? ` | **关联 Issue**: \`${issueRef}\`` : ''}`,
        ...(labelsFormatted ? [`- **标签**: ${labelsFormatted}`] : []),
        `- **档案路径**: \`${resolvedBriefPath}\``,
        workspaceHint ? `- **只读工作区参考路径**: \`${workspaceHint}\`` : '',
        cleanNote ? `- **用户补充要求**: ${cleanNote}` : '',
      ].filter((line) => line !== '')
    : [
        '## Task Metadata',
        `- **Task ID**: \`${localId}\``,
        `- **Title**: ${title}`,
        `- **Status**: \`${status}\`${issueRef ? ` | **Issue**: \`${issueRef}\`` : ''}`,
        ...(labelsFormatted ? [`- **Labels**: ${labelsFormatted}`] : []),
        `- **Dossier Path**: \`${resolvedBriefPath}\``,
        workspaceHint ? `- **Read-Only Workspace Path**: \`${workspaceHint}\`` : '',
        cleanNote ? `- **Additional Instruction**: ${cleanNote}` : '',
      ].filter((line) => line !== '');

  const topBlock = topContractLines.join('\n');
  const metaRoom = Math.max(512, DOSSIER_PROMPT_HEADER_MAX_BYTES - Buffer.byteLength(topBlock, 'utf8') - 8);
  const metaBlock = truncateUtf8BudgetAndCloseFences(
    metaLines.join('\n'),
    metaRoom,
    '\n...(meta clipped)...',
  );
  const headerSection = `${topBlock}\n\n${metaBlock}`;

  // Dossier context bucket (<= 48 KB; > 32 KB switches to <= 16 KB structural skeleton; delta mode prioritizes compact skeleton + complete todoId list)
  const cleanDossier = normalizeEol(dossierContent || '').trim();
  const cleanDossierBytes = Buffer.byteLength(cleanDossier, 'utf8');
  let dossierSection = '';
  if (!cleanDossier) {
    dossierSection = isZh
      ? '## 当前任务档案全文（尚不存在，请按标准 5 段式初始化）\n（当前磁盘暂无任务档案文件）'
      : '## Current Dossier Content (Not yet initialized)\n(No dossier file currently exists on disk)';
  } else if (isDeltaMode) {
    dossierSection = buildDeltaDossierContextForPrompt({
      cleanDossier,
      briefPath: resolvedBriefPath,
      totalBytes: cleanDossierBytes,
      isZh,
      budgetBytes: DOSSIER_PROMPT_DOSSIER_MAX_BYTES,
    });
  } else if (cleanDossierBytes <= DOSSIER_SKELETON_TRIGGER_BYTES) {
    const outerFence = '`'.repeat(Math.max(3, computeMaxBacktickRun(cleanDossier) + 1));
    dossierSection = isZh
      ? `## 当前任务档案全文\n${outerFence}markdown\n${cleanDossier}\n${outerFence}`
      : `## Current Dossier Content\n${outerFence}markdown\n${cleanDossier}\n${outerFence}`;
  } else {
    const skeletonBody = buildDossierSkeletonForPrompt({
      cleanDossier,
      briefPath: resolvedBriefPath,
      totalBytes: cleanDossierBytes,
      isZh,
    });
    dossierSection = isZh
      ? `## 当前任务档案骨架（原文 ${cleanDossierBytes} bytes > 32 KB）\n${skeletonBody}`
      : `## Current Dossier Skeleton (Original ${cleanDossierBytes} bytes > 32 KB)\n${skeletonBody}`;
  }
  dossierSection = truncateUtf8BudgetAndCloseFences(
    dossierSection,
    DOSSIER_PROMPT_DOSSIER_MAX_BYTES,
    '\n...(truncated)...',
  );

  // Linked threads bucket (<= 36 KB)
  let threadsSection = buildBudgetedThreadsSection({
    linkedThreads,
    lastSuccessfulRefreshAt,
    isZh,
    budgetBytes: DOSSIER_PROMPT_THREADS_MAX_BYTES,
  });

  // Linked docs bucket (<= 4 KB, max 20)
  const normDocs = normalizeTaskDocs(docs.length > 0 ? docs : task.docs).slice(0, TASK_DOCS_MAX_COUNT);
  const rawDocLines = normDocs.map((d) =>
    d.kind === 'url'
      ? `- **${d.label}** (\`url\`): ${d.target}`
      : `- **${d.label}** (\`${d.kind}\`): \`${d.target}\``,
  );
  const docsHeading = isZh
    ? `## 关联文档与链接 (${rawDocLines.length})`
    : `## Linked Docs & References (${rawDocLines.length})`;
  let docsSection = `${docsHeading}\n${(rawDocLines.length > 0 ? rawDocLines : [isZh ? '- （暂无关联文档）' : '- (none)']).join('\n')}`;
  docsSection = truncateUtf8BudgetAndCloseFences(
    docsSection,
    DOSSIER_PROMPT_DOCS_MAX_BYTES,
    '\n...(docs clipped)...',
  );

  const footerSection = isDeltaMode
    ? isZh
      ? `## 输出提醒\n请在最后一条回复中用独立行 \`${DOSSIER_DELTA_BEGIN_MARKER}\` 与 \`${DOSSIER_DELTA_END_MARKER}\` 包裹 JSON 增量，仅含变更字段。`
      : `## Output Reminder\nWrap your delta JSON between standalone \`${DOSSIER_DELTA_BEGIN_MARKER}\` and \`${DOSSIER_DELTA_END_MARKER}\` lines, omitting unchanged fields.`
    : isZh
      ? `## 输出提醒\n请在最后一条回复中用独立行 \`${DOSSIER_BEGIN_MARKER}\` 与 \`${DOSSIER_END_MARKER}\` 包裹完整 5 段式档案，保留已勾选 \`[x]\` 与准确事实。`
      : `## Output Reminder\nWrap your complete 5-section dossier Markdown between standalone \`${DOSSIER_BEGIN_MARKER}\` and \`${DOSSIER_END_MARKER}\` lines, keeping checked \`[x]\` items and verified facts.`;

  const assemblePrompt = () =>
    [headerSection, '', dossierSection, '', threadsSection, '', docsSection, '', footerSection].join('\n');

  let assembled = assemblePrompt();
  const overBytes = Buffer.byteLength(assembled, 'utf8') - MAX_DOSSIER_REFRESH_PROMPT_BYTES;
  if (overBytes > 0) {
    // Trim dossierSection and threadsSection dynamically without ever touching top contract or header
    const curDossierBytes = Buffer.byteLength(dossierSection, 'utf8');
    const curThreadsBytes = Buffer.byteLength(threadsSection, 'utf8');
    const trimFromDossier = Math.min(overBytes + 64, Math.max(0, curDossierBytes - 4096));
    if (trimFromDossier > 0) {
      dossierSection = truncateUtf8BudgetAndCloseFences(
        dossierSection,
        curDossierBytes - trimFromDossier,
        '\n...(budget clipped)...',
      );
      assembled = assemblePrompt();
    }
    const stillOver = Buffer.byteLength(assembled, 'utf8') - MAX_DOSSIER_REFRESH_PROMPT_BYTES;
    if (stillOver > 0 && curThreadsBytes > 2048) {
      threadsSection = truncateUtf8BudgetAndCloseFences(
        threadsSection,
        Math.max(1024, curThreadsBytes - stillOver - 64),
        '\n...(budget clipped)...',
      );
      assembled = assemblePrompt();
    }
  }

  return closeUnclosedMarkdownFence(assembled);
}

/**
 * Build the 5-section standard Task Dossier Markdown template in Chinese or English based on task title.
 */
export function buildTaskDossierTemplate(task = {}, opts = {}) {
  const localId = getTaskDisplayId(task) || String(task.localId || task.taskKey || 'task').trim();
  const title = sanitizeSingleLineTaskText(task.title || localId, TASK_TITLE_MAX_LEN) || localId;
  const lang = opts.lang || detectDossierLang(task, opts.hintText || '');
  const status = normalizeTaskStatus(task.status, 'active');
  const issueRef = String(task.issueRef || '').trim();
  const labels = normalizeTaskLabels(task.labels);
  const labelsFormatted = labels
    .map((l) => sanitizeSingleLineTaskText(l, TASK_LABEL_MAX_LEN))
    .filter(Boolean)
    .map((l) => `\`${l}\``)
    .join(', ');
  const summary = String(task.summary || '').trim();
  const today = String(opts.nowIso || new Date().toISOString()).slice(0, 10);

  const metaLines =
    lang === 'zh'
      ? [
          `- **任务 ID**: \`${localId}\``,
          `- **状态**: \`${status}\``,
          issueRef ? `- **关联 Issue**: \`${issueRef}\`` : '',
          labelsFormatted ? `- **标签**: ${labelsFormatted}` : '',
        ].filter(Boolean)
      : [
          `- **Task ID**: \`${localId}\``,
          `- **Status**: \`${status}\``,
          issueRef ? `- **Issue**: \`${issueRef}\`` : '',
          labelsFormatted ? `- **Labels**: ${labelsFormatted}` : '',
        ].filter(Boolean);

  const docs = Array.isArray(task.docs) ? normalizeTaskDocs(task.docs) : [];
  const docLines =
    docs.length > 0
      ? docs.map((d) =>
          d.kind === 'url'
            ? `- [${d.label}](${d.target})`
            : `- **${d.label}**: \`${d.target}\``,
        )
      : [DOSSIER_SECTION_DEFS.docs[lang === 'zh' ? 'placeholderZh' : 'placeholderEn']];

  const bgBody = summary || DOSSIER_SECTION_DEFS.background[lang === 'zh' ? 'placeholderZh' : 'placeholderEn'];
  const solBody = DOSSIER_SECTION_DEFS.solution[lang === 'zh' ? 'placeholderZh' : 'placeholderEn'];
  const timelineBody =
    lang === 'zh' ? `- [${today}] 创建任务档案` : `- [${today}] Task dossier initialized`;
  const todosBody = DOSSIER_SECTION_DEFS.todos[lang === 'zh' ? 'placeholderZh' : 'placeholderEn'];

  const headings = DOSSIER_SECTION_DEFS;
  const hKey = lang === 'zh' ? 'zh' : 'en';

  return [
    `# [${localId}] ${title}`,
    '',
    ...metaLines,
    '',
    `## ${headings.background[hKey]}`,
    '',
    bgBody,
    '',
    `## ${headings.solution[hKey]}`,
    '',
    solBody,
    '',
    `## ${headings.timeline[hKey]}`,
    '',
    timelineBody,
    '',
    `## ${headings.todos[hKey]}`,
    '',
    todosBody,
    '',
    `## ${headings.docs[hKey]}`,
    '',
    ...docLines,
    '',
  ].join('\n');
}

function isDossierSectionPlaceholderLine(line) {
  const s = String(line || '').trim();
  if (!s) return true;
  for (const def of Object.values(DOSSIER_SECTION_DEFS)) {
    if (s === def.placeholderZh || s === def.placeholderEn) return true;
  }
  return false;
}

function formatTimelineEntryText(rawContent, { threadId = '', lang = 'zh', nowIso = '' } = {}) {
  const today = String(nowIso || new Date().toISOString()).slice(0, 10);
  const trimmed = normalizeEol(rawContent || '').trim();
  if (!trimmed) {
    throw buildDossierError('Timeline content cannot be empty.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const cleanThread = String(threadId || '').trim();
  const alreadyHasThread = cleanThread && trimmed.includes(cleanThread);
  const threadSuffix =
    cleanThread && !alreadyHasThread
      ? lang === 'zh'
        ? `（关联 \`${cleanThread}\`）`
        : ` (linked \`${cleanThread}\`)`
      : '';

  const lines = trimmed.split('\n');
  const first = lines[0];
  if (/^\s*[-*+]\s+\[\d{4}-\d{2}-\d{2}\]/.test(first)) {
    lines[0] = `${first.trimEnd()}${threadSuffix}`;
  } else if (/^\s*[-*+]\s+/.test(first)) {
    lines[0] = `- [${today}] ${first.replace(/^\s*[-*+]\s+/, '').trimEnd()}${threadSuffix}`;
  } else {
    lines[0] = `- [${today}] ${first.trim()}${threadSuffix}`;
  }
  return lines.join('\n');
}

function applySectionEditToMarkdown(
  existingMarkdown,
  { section, mode, content, task, threadId = '', nowIso = '' },
) {
  const normText = normalizeEol(existingMarkdown || '');
  const lang = detectDossierLang(task, `${normText}\n${content || ''}`);
  if (section === 'full') {
    const cleanBody = normalizeEol(content ?? '');
    if (mode === 'append') {
      const base = normText.trimEnd();
      const next = base ? `${base}\n\n${cleanBody.trim()}\n` : `${cleanBody.trim()}\n`;
      return next;
    }
    const trimmedCleanBody = trimTrailingNewlines(cleanBody);
    return trimmedCleanBody ? `${trimmedCleanBody}\n` : '';
  }

  const def = DOSSIER_SECTION_DEFS[section];
  if (!def) {
    throw buildDossierError(
      `Invalid dossier section "${section}". Expected background, solution, timeline, todos, docs, or full.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }

  const rawContent = normalizeEol(content ?? '').trim();
  if (mode === 'append' && !rawContent) {
    throw buildDossierError('Content is required when appending to a dossier section.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }

  const formattedPayload =
    section === 'timeline' && mode === 'append'
      ? formatTimelineEntryText(rawContent, { threadId, lang, nowIso })
      : rawContent;

  const lines = normText ? normText.split('\n') : [];
  let fence = null;
  let targetStartIdx = -1;
  let targetEndIdx = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const nextFence = stepFenceState(lines[i], fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    const hMatch = /^##\s+(.+)$/.exec(lines[i]);
    if (!hMatch) continue;
    const hTitle = hMatch[1].trimEnd();
    if (!hTitle) continue;
    const matchedKey = resolveDossierSectionKeyFromHeading(hTitle);
    if (targetStartIdx < 0) {
      if (matchedKey === section) {
        targetStartIdx = i;
      }
    } else {
      targetEndIdx = i;
      break;
    }
  }

  const headingLine = `## ${def[lang === 'zh' ? 'zh' : 'en']}`;
  if (targetStartIdx < 0) {
    const prefix = normText.trimEnd();
    const sectionBody = formattedPayload || def[lang === 'zh' ? 'placeholderZh' : 'placeholderEn'];
    return `${prefix ? `${prefix}\n\n` : ''}${headingLine}\n\n${sectionBody}\n`;
  }

  const beforeLines = lines.slice(0, targetStartIdx + 1);
  const existingBodyLines = lines.slice(targetStartIdx + 1, targetEndIdx);
  const afterLines = lines.slice(targetEndIdx);

  const nonBlankBody = existingBodyLines
    .map((l) => l)
    .filter((l, idx, arr) => {
      if (idx === 0 && !l.trim()) return false;
      if (idx === arr.length - 1 && !l.trim()) return false;
      return true;
    });
  const strippedBody = nonBlankBody.filter((l) => !isDossierSectionPlaceholderLine(l));

  let nextBodyLines;
  if (mode === 'replace') {
    nextBodyLines = formattedPayload
      ? formattedPayload.split('\n')
      : [def[lang === 'zh' ? 'placeholderZh' : 'placeholderEn']];
  } else if (section === 'timeline') {
    // Prepend newest timeline entry at the top of the section
    nextBodyLines = [
      ...formattedPayload.split('\n'),
      ...(strippedBody.length > 0 ? strippedBody : []),
    ];
  } else {
    nextBodyLines = [
      ...(strippedBody.length > 0 ? strippedBody : []),
      ...formattedPayload.split('\n'),
    ];
  }

  const assembled = [
    ...beforeLines,
    '',
    ...nextBodyLines,
    ...(afterLines.length > 0 ? ['', ...afterLines] : []),
  ];
  const trimmedAssembled = trimTrailingNewlines(assembled.join('\n'));
  return trimmedAssembled ? `${trimmedAssembled}\n` : '\n';
}

function readDossierFileCapped(absPath, byteSize, maxBytes = TASK_DOSSIER_MAX_BYTES) {
  if (!existsSync(absPath)) {
    return { content: '', truncated: false, byteSize: 0 };
  }
  const actualSize = Number(byteSize) || 0;
  if (actualSize <= maxBytes) {
    return {
      content: normalizeEol(readFileSync(absPath, 'utf8')),
      truncated: false,
      byteSize: actualSize,
    };
  }
  const buf = Buffer.allocUnsafe(maxBytes);
  let bytesRead = 0;
  const fd = openSync(absPath, 'r');
  try {
    bytesRead = readSync(fd, buf, 0, maxBytes, 0);
  } finally {
    closeSync(fd);
  }
  const rawDecoded = buf.subarray(0, bytesRead).toString('utf8');
  let decEnd = rawDecoded.length;
  while (decEnd > 0 && rawDecoded.charCodeAt(decEnd - 1) === 0xFFFD) decEnd -= 1;
  const decoded = decEnd === rawDecoded.length ? rawDecoded : rawDecoded.slice(0, decEnd);
  return {
    content: normalizeEol(decoded),
    truncated: true,
    byteSize: actualSize,
  };
}

/**
 * Resolve the dossier file location for either a workspace-backed project (`.agents/tasks/<localId>.md`)
 * or a workspace-less project (`<stateDir>/task-dossiers/<scopeHash16>/<localId>.md`).
 */
export function resolveTaskDossierLocation({
  task,
  baseDir = '',
  scopeKey = '',
  stateDir = '',
  briefPathOverride = '',
} = {}) {
  const localId = getTaskDisplayId(task) || sanitizeSingleLineTaskText(task?.taskKey || '', 40);
  if (!localId || !/^[a-zA-Z0-9._-]+$/.test(localId)) {
    throw buildDossierError('Cannot resolve safe localId for task dossier.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const cleanBase = String(baseDir || '').trim();
  const cleanOverride = String(briefPathOverride || '').trim();
  if (cleanBase) {
    const defaultBriefPath = `.agents/tasks/${localId}.md`;
    const candidateRel = cleanOverride || normalizeTaskBriefPath(task?.briefPath) || defaultBriefPath;
    const resolved = resolveSafeWorkspaceFilePath(cleanBase, candidateRel, { maxBytes: 0 });
    return {
      hasWorkspace: true,
      baseRoot: cleanBase,
      defaultBriefPath,
      relBriefPath: resolved.relPath,
      absPath: resolved.absPath,
      fileUri: resolved.fileUri,
      exists: resolved.exists,
      byteSize: resolved.byteSize,
      updatedAt: resolved.updatedAt,
      isDefaultTasksDir: resolved.relPath.startsWith('.agents/tasks/'),
    };
  }

  const effStateDir = String(stateDir || getStateDir() || '').trim();
  if (!effStateDir) {
    throw buildDossierError('State directory unavailable for workspace-less task dossier.', {
      code: 'scope_required',
      statusCode: 403,
    });
  }
  mkdirSync(effStateDir, { recursive: true });
  const scopeHash16 = hashScopeKey16(scopeKey || task?.workspaceKey || '');
  const defaultBriefPath = `task-dossiers/${scopeHash16}/${localId}.md`;
  if (cleanOverride) {
    const normOverride = normalizeTaskBriefPath(cleanOverride);
    if (normOverride !== defaultBriefPath && normOverride !== `${localId}.md`) {
      throw buildDossierError(
        'Custom briefPath outside task-dossiers scope is forbidden for workspace-less projects.',
        { code: 'invalid_request', statusCode: 400 },
      );
    }
  }
  const resolved = resolveSafeWorkspaceFilePath(effStateDir, defaultBriefPath, { maxBytes: 0 });
  return {
    hasWorkspace: false,
    baseRoot: effStateDir,
    defaultBriefPath,
    relBriefPath: defaultBriefPath,
    absPath: resolved.absPath,
    fileUri: resolved.fileUri,
    exists: resolved.exists,
    byteSize: resolved.byteSize,
    updatedAt: resolved.updatedAt,
    isDefaultTasksDir: false,
  };
}

function normalizeExpectedSha256(value) {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim().toLowerCase();
  return trimmed || undefined;
}

/**
 * Atomically read, update a section (or full document), enforce LF + 256KB limits, ensure `.git/info/exclude`,
 * and sync `brief_path` / `roadmap_summary_json` / `updated_at` into SQLite via a single-row transaction.
 */
export function updateTaskDossierSection({
  db = null,
  task,
  baseDir = '',
  repoRoot = '',
  scopeKey = '',
  stateDir = '',
  briefPath = '',
  section = '',
  mode = '',
  content = '',
  threadId = '',
  createIfMissing = true,
  skipDbSync = false,
  writeSource = 'coordinator_update',
  callerSource = '',
  touchedTodoIds = null,
  expectedBaseSha256 = undefined,
  strictBaseSha256 = false,
  nowIso = new Date().toISOString(),
} = {}) {
  if (!task || typeof task !== 'object' || !task.taskKey) {
    throw buildDossierError('Valid task record is required for dossier update.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const normSection = String(section || '').trim().toLowerCase();
  if (!TASK_DOSSIER_SECTIONS.has(normSection)) {
    throw buildDossierError(
      `Invalid dossier section "${section}". Expected one of: background, solution, timeline, todos, docs, full.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  const normMode = mode
    ? String(mode).trim().toLowerCase()
    : normSection === 'timeline'
      ? 'append'
      : 'replace';
  if (normMode !== 'append' && normMode !== 'replace') {
    throw buildDossierError(`Invalid mode "${mode}". Expected "append" or "replace".`, {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const normWriteSource = DOSSIER_LEDGER_KINDS.has(String(writeSource || '').trim().toLowerCase())
    ? String(writeSource).trim().toLowerCase()
    : 'coordinator_update';
  const normExpectedBaseSha = normalizeExpectedSha256(expectedBaseSha256);

  const loc = resolveTaskDossierLocation({
    task,
    baseDir,
    scopeKey: scopeKey || task.workspaceKey,
    stateDir,
    briefPathOverride: briefPath,
  });

  const writeResult = withMemoryLock(loc.absPath, () => {
    const activeDb = db || (!skipDbSync ? openStoreDb() : null);
    const latestTask =
      activeDb && task.taskKey ? queryTasksByKeys(activeDb, [task.taskKey])[task.taskKey] || task : task;

    const freshCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, { maxBytes: 0 });
    let baseMarkdown = '';
    let currentContent = '';
    let currentSha256 = '';
    if (freshCheck.exists) {
      if (freshCheck.byteSize > TASK_DOSSIER_MAX_BYTES) {
        throw buildDossierError(
          `Existing dossier "${loc.relBriefPath}" exceeds 256 KB limit (${freshCheck.byteSize} bytes).`,
          { code: 'FILE_TOO_LARGE', statusCode: 400 },
        );
      }
      currentContent = normalizeEol(readFileSync(freshCheck.absPath, 'utf8'));
      currentSha256 = computeDossierContentSha256(currentContent);
      baseMarkdown = currentContent;
    } else {
      if (!createIfMissing && !(normSection === 'full' && normMode === 'replace')) {
        throw buildDossierError(`Task dossier does not exist at "${loc.relBriefPath}".`, {
          code: 'ENOENT',
          statusCode: 404,
        });
      }
      baseMarkdown =
        normSection === 'full' && normMode === 'replace'
          ? ''
          : buildTaskDossierTemplate(latestTask, { nowIso, hintText: content });
    }

    const nextMarkdown = applySectionEditToMarkdown(baseMarkdown, {
      section: normSection,
      mode: normMode,
      content,
      task: latestTask,
      threadId,
      nowIso,
    });
    const nextBytes = Buffer.byteLength(nextMarkdown, 'utf8');
    if (nextBytes > TASK_DOSSIER_MAX_BYTES) {
      throw buildDossierError(
        `Dossier content exceeds 256 KB limit (${nextBytes} > ${TASK_DOSSIER_MAX_BYTES} bytes).`,
        { code: 'FILE_TOO_LARGE', statusCode: 400 },
      );
    }

    if (
      normExpectedBaseSha !== undefined &&
      currentSha256 !== normExpectedBaseSha &&
      (strictBaseSha256 || currentContent !== nextMarkdown)
    ) {
      const chainEval = evaluateDossierHashChain({
        ledger: latestTask?.dossierWriteLedger,
        expectedBaseSha256: normExpectedBaseSha,
        currentSha256,
      });
      const conflictSource = resolveChainFallbackConflictSource(chainEval);
      return {
        conflict: true,
        currentSha256,
        expectedBaseSha256: normExpectedBaseSha,
        conflictSource,
      };
    }

    const nextSha256 = computeDossierContentSha256(nextMarkdown);
    const bytesChanged = !freshCheck.exists || currentSha256 !== nextSha256;
    if (bytesChanged) {
      writeMemoryFileAtomic(freshCheck.absPath, nextMarkdown);
      invalidateTodoDocParseCache(freshCheck.absPath);
    }
    if (loc.hasWorkspace && loc.isDefaultTasksDir) {
      ensureGitExcludeSync(repoRoot || baseDir, ['.agents/tasks/']);
    }
    const roadmapSummary = parseDossierRoadmapSummary(nextMarkdown, nowIso);
    if (latestTask?.taskKey) {
      setLiveTaskRoadmapCache(latestTask.workspaceKey || scopeKey, latestTask.taskKey, roadmapSummary);
    }
    const nextUpdatedAt = nextIsoAfter(latestTask.updatedAt, nowIso);
    const ledgerTouchedSections =
      normSection === 'full' ? [...DOSSIER_SECTION_ORDER] : [normSection];
    const { todoIds: cleanTouchedTodoIds, overflow: cleanTodosTouchedOverflow } =
      sanitizeTouchedTodoIdsWithOverflow(touchedTodoIds);
    const normCaller = String(callerSource || '').trim().toLowerCase();
    const isManualOrCoordKind =
      normWriteSource === 'coordinator_update' ||
      normWriteSource === 'todo_edit' ||
      normWriteSource === 'todo_crud' ||
      normWriteSource === 'review_apply';
    const isCoordDirectWrite =
      normWriteSource === 'coordinator_update' &&
      normCaller !== 'remote_ui' &&
      normCaller !== 'sidecar';
    let updatedTask = null;
    if (!skipDbSync && activeDb) {
      updatedTask = updateTaskDossierFieldsInDb(activeDb, latestTask.taskKey, {
        briefPath: loc.relBriefPath,
        roadmapSummary,
        updatedAt: nextUpdatedAt,
        extraUpdater: bytesChanged || isManualOrCoordKind
          ? (extra) => {
              if (bytesChanged) {
                appendDossierWriteLedgerInExtra(extra, {
                  beforeHash: currentSha256,
                  afterHash: nextSha256,
                  kind: normWriteSource,
                  sectionMode: normMode,
                  ...(threadId && (normWriteSource === 'bg_refresh_apply' || normWriteSource === 'background_refresh')
                    ? { threadId }
                    : {}),
                  touchedSections: ledgerTouchedSections,
                  ...(cleanTouchedTodoIds.length > 0 ? { touchedTodoIds: cleanTouchedTodoIds } : {}),
                  ...(cleanTodosTouchedOverflow ? { todosTouchedOverflow: true } : {}),
                  ts: nextUpdatedAt,
                });
                if (isManualOrCoordKind) {
                  extra.lastManualOrCoordWriteAt = nextUpdatedAt;
                }
                if (isCoordDirectWrite) {
                  extra.lastCoordinatorSyncedAt = nextUpdatedAt;
                }
              }
              return extra;
            }
          : null,
      });
    }
    return {
      conflict: false,
      markdown: nextMarkdown,
      contentSha256: nextSha256,
      byteSize: nextBytes,
      roadmapSummary,
      updatedTask,
      latestTask,
      nextUpdatedAt,
      absPath: freshCheck.absPath,
      fileUri: freshCheck.fileUri,
      relBriefPath: loc.relBriefPath,
      defaultBriefPath: loc.defaultBriefPath,
    };
  });

  if (writeResult.conflict) {
    return {
      ok: false,
      conflict: true,
      currentSha256: writeResult.currentSha256,
      expectedBaseSha256: writeResult.expectedBaseSha256,
      conflictSource: writeResult.conflictSource,
    };
  }

  const parsedTodos = parseTaskDossierTodos(writeResult.markdown);
  const resolvedTask = writeResult.updatedTask || {
    ...(writeResult.latestTask || task),
    briefPath: writeResult.relBriefPath,
    roadmapSummary: writeResult.roadmapSummary,
    updatedAt: writeResult.nextUpdatedAt,
  };

  return {
    ok: true,
    section: normSection,
    mode: normMode,
    task: resolvedTask,
    dossier: {
      exists: true,
      briefPath: writeResult.relBriefPath,
      defaultBriefPath: writeResult.defaultBriefPath,
      absPath: writeResult.absPath,
      fileUri: writeResult.fileUri,
      content: writeResult.markdown,
      contentSha256: writeResult.contentSha256,
      truncated: false,
      byteSize: writeResult.byteSize,
      updatedAt: resolvedTask?.updatedAt || nowIso,
      roadmapSummary: writeResult.roadmapSummary,
      todos: parsedTodos.todos,
      hasTodosSection: parsedTodos.hasTodosSection,
      docs: resolvedTask?.docs || normalizeTaskDocs(task.docs),
    },
  };
}

/**
 * Idempotently ensure the 5-section task dossier exists on disk without overwriting existing content.
 */
export function ensureTaskDossierFileInitialized({
  db = null,
  task,
  baseDir = '',
  repoRoot = '',
  scopeKey = '',
  stateDir = '',
  briefPath = '',
  skipDbSync = false,
  nowIso = new Date().toISOString(),
} = {}) {
  const loc = resolveTaskDossierLocation({
    task,
    baseDir,
    scopeKey: scopeKey || task?.workspaceKey,
    stateDir,
    briefPathOverride: briefPath,
  });

  const result = withMemoryLock(loc.absPath, () => {
    const targetDb = !skipDbSync && task?.taskKey ? db || openStoreDb() : null;
    const latestTask =
      targetDb && task?.taskKey ? queryTasksByKeys(targetDb, [task.taskKey])[task.taskKey] || task : task;

    const check = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, { maxBytes: 0 });
    let created = false;
    let content = '';
    let byteSize = check.byteSize;
    let truncated = false;
    let updatedAt = check.updatedAt || nowIso;

    if (check.exists) {
      const readRes = readDossierFileCapped(check.absPath, check.byteSize);
      content = readRes.content;
      truncated = readRes.truncated;
      byteSize = readRes.byteSize;
    } else {
      content = buildTaskDossierTemplate(latestTask, { nowIso });
      byteSize = Buffer.byteLength(content, 'utf8');
      writeMemoryFileAtomic(check.absPath, content);
      invalidateTodoDocParseCache(check.absPath);
      created = true;
      updatedAt = nowIso;
    }

    if (loc.hasWorkspace && loc.isDefaultTasksDir) {
      ensureGitExcludeSync(repoRoot || baseDir, ['.agents/tasks/']);
    }

    const roadmapSummary = parseDossierRoadmapSummary(content, updatedAt);
    if (latestTask?.taskKey) {
      setLiveTaskRoadmapCache(latestTask.workspaceKey || scopeKey, latestTask.taskKey, roadmapSummary);
    }
    const contentSha256 = computeDossierContentSha256(content);
    let updatedTask = latestTask;
    if (!skipDbSync && targetDb && latestTask?.taskKey) {
      const prevRoadmapJson = JSON.stringify(latestTask.roadmapSummary || null);
      const nextRoadmapJson = JSON.stringify(roadmapSummary || null);
      if (
        created ||
        latestTask.briefPath !== loc.relBriefPath ||
        prevRoadmapJson !== nextRoadmapJson
      ) {
        const effUpdatedAt = created ? nextIsoAfter(latestTask.updatedAt, nowIso) : latestTask.updatedAt || nowIso;
        updatedTask =
          updateTaskDossierFieldsInDb(targetDb, latestTask.taskKey, {
            briefPath: loc.relBriefPath,
            roadmapSummary,
            updatedAt: effUpdatedAt,
            extraUpdater: created
              ? (extra) =>
                  appendDossierWriteLedgerInExtra(extra, {
                    beforeHash: '',
                    afterHash: contentSha256,
                    kind: 'dossier_init',
                    ts: effUpdatedAt,
                  })
              : null,
          }) || latestTask;
      }
    }

    return {
      created,
      alreadyExisted: !created,
      content,
      contentSha256,
      truncated,
      byteSize,
      updatedAt,
      roadmapSummary,
      updatedTask,
      absPath: check.absPath,
      fileUri: check.fileUri,
      relBriefPath: loc.relBriefPath,
      defaultBriefPath: loc.defaultBriefPath,
    };
  });

  const parsedTodos = parseTaskDossierTodos(result.content);

  return {
    created: result.created,
    alreadyExisted: result.alreadyExisted,
    task: result.updatedTask,
    dossier: {
      exists: true,
      briefPath: result.relBriefPath,
      defaultBriefPath: result.defaultBriefPath,
      absPath: result.absPath,
      fileUri: result.fileUri,
      content: result.content,
      contentSha256: result.contentSha256,
      truncated: result.truncated,
      byteSize: result.byteSize,
      updatedAt: result.updatedAt,
      roadmapSummary: result.roadmapSummary,
      todos: parsedTodos.todos,
      hasTodosSection: parsedTodos.hasTodosSection,
      docs: normalizeTaskDocs(result.updatedTask?.docs),
    },
  };
}

export function resolveLastSuccessfulRefreshIso(rawBg) {
  if (!rawBg || typeof rawBg !== 'object' || Array.isArray(rawBg)) return '';
  const explicit = String(rawBg.lastSuccessfulRefreshAt || '').trim();
  if (explicit) return explicit;
  const st = String(rawBg.status || '').trim().toLowerCase();
  if (st === 'applied' || st === 'ok') {
    return String(rawBg.appliedAt || rawBg.finishedAt || '').trim();
  }
  return '';
}

/**
 * Truncate string strictly at UTF-16 codepoint boundaries so UTF-8 byte length <= maxBytes
 * without splitting surrogate pairs or multibyte characters (zero U+FFFD).
 */
export function truncateUtf8ToBytes(str, maxBytes, suffix = '') {
  const text = String(str ?? '');
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (!text || limit <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;

  const cleanSuffix = String(suffix ?? '');
  const suffixBytes = cleanSuffix ? Buffer.byteLength(cleanSuffix, 'utf8') : 0;
  if (suffixBytes >= limit) {
    let out = '';
    let used = 0;
    for (const ch of cleanSuffix) {
      const b = Buffer.byteLength(ch, 'utf8');
      if (used + b > limit) break;
      out += ch;
      used += b;
    }
    return out;
  }

  const targetBytes = limit - suffixBytes;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    let mid = (lo + hi + 1) >> 1;
    if (mid > 0) {
      const prevCode = text.charCodeAt(mid - 1);
      if (prevCode >= 0xD800 && prevCode <= 0xDBFF && mid < text.length) {
        if (mid === lo + 1) {
          const pairEnd = Math.min(text.length, mid + 1);
          if (Buffer.byteLength(text.slice(0, pairEnd), 'utf8') <= targetBytes) {
            lo = pairEnd;
          } else {
            hi = lo;
          }
          continue;
        }
        mid -= 1;
      }
    }
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= targetBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let sliced = text.slice(0, lo);
  if (sliced.length > 0) {
    const last = sliced.charCodeAt(sliced.length - 1);
    if (last >= 0xD800 && last <= 0xDBFF) {
      sliced = sliced.slice(0, -1);
    }
  }
  return `${sliced}${cleanSuffix}`;
}

function listDossierSectionsMeta(markdown) {
  const norm = normalizeEol(markdown || '');
  if (!norm) return [];
  const lines = norm.split('\n');
  const out = [];
  let fence = null;
  let cur = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    const hMatch = /^##\s+(.+)$/.exec(line);
    if (!hMatch) continue;
    const hTitle = hMatch[1].trimEnd();
    if (!hTitle) continue;
    if (cur) {
      cur.endLine = i;
      cur.byteSize = Buffer.byteLength(lines.slice(cur.startLine - 1, i).join('\n'), 'utf8');
      out.push(cur);
    }
    const rawHeading = stripTrailingHeadingHashes(hTitle);
    cur = {
      key: resolveDossierSectionKeyFromHeading(rawHeading) || '',
      heading: rawHeading,
      startLine: i + 1,
      endLine: lines.length,
      byteSize: 0,
    };
  }
  if (cur) {
    cur.endLine = lines.length;
    cur.byteSize = Buffer.byteLength(lines.slice(cur.startLine - 1).join('\n'), 'utf8');
    out.push(cur);
  }
  return out;
}

function extractDossierSectionSlice(markdown, sectionKey) {
  const normKey = String(sectionKey || '').trim().toLowerCase();
  if (!normKey || normKey === 'full') return normalizeEol(markdown || '');
  const lines = normalizeEol(markdown || '').split('\n');
  let fence = null;
  let inTarget = false;
  const out = [];
  for (const line of lines) {
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      if (inTarget) out.push(line);
      continue;
    }
    const hMatch = /^##\s+(.+)$/.exec(line);
    if (hMatch) {
      const hTitle = hMatch[1].trimEnd();
      if (hTitle) {
        const matchedKey = resolveDossierSectionKeyFromHeading(hTitle);
        if (inTarget) break;
        if (matchedKey === normKey) {
          inTarget = true;
          out.push(line);
        }
        continue;
      }
    }
    if (inTarget) {
      out.push(line);
    }
  }
  const trimmedSlice = out.length > 0 ? trimTrailingNewlines(out.join('\n')) : '';
  return trimmedSlice ? `${trimmedSlice}\n` : '';
}

function parseIsoTimestampMs(iso) {
  if (!iso) return 0;
  const ms = Date.parse(String(iso));
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function sanitizeTimelineSummaryText(raw, maxLen = 160) {
  const cleaned = String(raw ?? '')
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .replace(/\u00b7+/g, '-')
    .replace(/`+/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
}

function extractDossierSectionLines(markdown, targetSectionKey) {
  const lines = normalizeEol(markdown || '').split('\n');
  let fence = null;
  let inTarget = false;
  const out = [];
  for (const line of lines) {
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      if (inTarget) out.push(line);
      continue;
    }
    const hMatch = /^##\s+(.+)$/.exec(line);
    if (hMatch) {
      const hTitle = hMatch[1].trimEnd();
      if (hTitle) {
        const matchedKey = resolveDossierSectionKeyFromHeading(hTitle);
        if (inTarget) break;
        if (matchedKey === targetSectionKey) {
          inTarget = true;
        }
        continue;
      }
    }
    if (inTarget) {
      out.push(line);
    }
  }
  return out;
}

function extractTimelineSectionLines(markdown) {
  return extractDossierSectionLines(markdown, 'timeline');
}

function hasDossierSectionHeading(markdown, targetSectionKey) {
  const lines = normalizeEol(markdown || '').split('\n');
  let fence = null;
  for (const line of lines) {
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    const hMatch = /^##\s+(.+)$/.exec(line);
    if (hMatch && hMatch[1].trimEnd() && resolveDossierSectionKeyFromHeading(hMatch[1].trimEnd()) === targetSectionKey) {
      return true;
    }
  }
  return false;
}

function insertSectionInCanonicalDossierOrder(markdown, sectionKey, bodyLines, task = {}) {
  const norm = normalizeEol(markdown || '');
  const lines = norm ? norm.split('\n') : [];
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const targetOrderIdx = DOSSIER_SECTION_ORDER.indexOf(sectionKey);
  const lang = detectDossierLang(task, norm);
  const headingLine = `## ${DOSSIER_SECTION_DEFS[sectionKey][lang === 'zh' ? 'zh' : 'en']}`;

  let fence = null;
  let insertBeforeIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const nextFence = stepFenceState(lines[i], fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    const hMatch = /^##\s+(.+)$/.exec(lines[i]);
    if (!hMatch) continue;
    const hTitle = hMatch[1].trimEnd();
    if (!hTitle) continue;
    const matchedKey = resolveDossierSectionKeyFromHeading(hTitle);
    const matchedOrderIdx = DOSSIER_SECTION_ORDER.indexOf(matchedKey);
    if (matchedOrderIdx > targetOrderIdx) {
      insertBeforeIdx = i;
      break;
    }
  }

  if (insertBeforeIdx >= 0) {
    const before = lines.slice(0, insertBeforeIdx);
    while (before.length > 0 && !before[before.length - 1].trim()) before.pop();
    const after = lines.slice(insertBeforeIdx);
    const assembled = [...before, ...(before.length > 0 ? [''] : []), headingLine, '', ...bodyLines, '', ...after];
    const trimmedOrderDoc = trimTrailingNewlines(assembled.join('\n'));
    return trimmedOrderDoc ? `${trimmedOrderDoc}\n` : '\n';
  }

  const prefix = lines.join('\n').trimEnd();
  return `${prefix ? `${prefix}\n\n` : ''}${headingLine}\n\n${bodyLines.join('\n')}\n`;
}

function escapeRegExpLiteral(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatDossierDocLine(docEntry) {
  if (!docEntry || typeof docEntry !== 'object') return '';
  const kind = String(docEntry.kind || 'file').trim().toLowerCase();
  const target = String(docEntry.target || '').trim();
  if (!target) return '';
  const label = sanitizeSingleLineTaskText(docEntry.label || target, TASK_DOC_LABEL_MAX_LEN) || target;
  return kind === 'url' ? `- [${label}](${target})` : `- **${label}**: \`${target}\``;
}

function isDocEntryPresentInDocsSection(docsLines, docEntry) {
  const target = String(docEntry?.target || '').trim();
  if (!target) return true;
  const expectedLine = formatDossierDocLine(docEntry).trim();
  const flags = docEntry.kind !== 'url' && process.platform === 'win32' ? 'i' : '';
  const targetRe = new RegExp(
    `(?:^|[\\s\`(\\[*:<])${escapeRegExpLiteral(target)}(?:$|[\\s\`)\\],;>])`,
    flags,
  );
  let fence = null;
  for (const line of docsLines) {
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (expectedLine && trimmed === expectedLine) return true;
    if (targetRe.test(line)) return true;
  }
  return false;
}

/**
 * Verify whether a replayed ledger `docEntry` still belongs to the live `task.docs` list
 * (skips restoring docs that were explicitly removed via `detach_doc`).
 */
function isDocEntryActiveOnTask(task, docEntry) {
  if (!Array.isArray(task?.docs)) return true;
  const kind = String(docEntry?.kind || 'file').trim().toLowerCase();
  const target = String(docEntry?.target || '').trim();
  if (!target) return false;
  const isUrl = kind === 'url';
  const expectedKey = isUrl
    ? normalizeDocDedupKey('url', target)
    : normalizeDocDedupKey('file', target);
  for (const rawDoc of task.docs) {
    if (!rawDoc || typeof rawDoc !== 'object') continue;
    const dKind = String(rawDoc.kind || 'file').trim().toLowerCase();
    const dTarget = String(rawDoc.target || '').trim();
    if (!dTarget) continue;
    if (isUrl || dKind === 'url') {
      if (normalizeDocDedupKey(dKind, dTarget) === expectedKey) return true;
    } else if (normalizeDocDedupKey('file', dTarget) === expectedKey) {
      return true;
    }
  }
  return false;
}

/**
 * Verify that replayed timeline lines and still-active docs remain extractable from their target
 * sections (guards against AI output with unclosed code fences swallowing downstream headings).
 */
export function verifyReplayedDossierCandidate(mergedMarkdown, replayHops = [], task = {}) {
  const hops = (Array.isArray(replayHops) ? replayHops : []).filter(
    (h) => h && DOSSIER_LEDGER_REPLAYABLE_KINDS.has(h.kind),
  );
  if (hops.length === 0) return { ok: true };
  const timelineLines = extractTimelineSectionLines(mergedMarkdown);
  const docsLines = extractDossierSectionLines(mergedMarkdown, 'docs');
  for (const hop of hops) {
    const entryLine = String(hop.entryLine || '').trim();
    if (entryLine && !timelineLines.some((l) => l.trim() === entryLine)) {
      return {
        ok: false,
        reason: 'timeline_extraction_failed',
        entryLine,
      };
    }
    if (hop.docEntry && hop.docEntry.target && isDocEntryActiveOnTask(task, hop.docEntry)) {
      if (!isDocEntryPresentInDocsSection(docsLines, hop.docEntry)) {
        return {
          ok: false,
          reason: 'docs_extraction_failed',
          target: hop.docEntry.target,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * Deterministically replay Layer 1 incremental ledger entries onto an AI-generated candidate
 * dossier draft without losing existing 5-section ordering, duplicates, or re-adding detached docs.
 */
export function replayDossierLedgerOntoCandidate(candidateMarkdown, replayHops = [], task = {}) {
  let working = normalizeEol(candidateMarkdown || '');
  if (working && !working.endsWith('\n')) working += '\n';

  for (const hop of Array.isArray(replayHops) ? replayHops : []) {
    if (!hop || !DOSSIER_LEDGER_REPLAYABLE_KINDS.has(hop.kind)) continue;
    const entryLine = String(hop.entryLine || '').trim();
    if (entryLine) {
      const existingTimelineLines = extractTimelineSectionLines(working);
      if (!existingTimelineLines.some((l) => l.trim() === entryLine)) {
        if (hasDossierSectionHeading(working, 'timeline')) {
          working = applySectionEditToMarkdown(working, {
            section: 'timeline',
            mode: 'append',
            content: entryLine,
            task,
            threadId: '',
            nowIso: hop.ts || '',
          });
        } else {
          working = insertSectionInCanonicalDossierOrder(working, 'timeline', [entryLine], task);
        }
      }
    }

    if (hop.docEntry && hop.docEntry.target && isDocEntryActiveOnTask(task, hop.docEntry)) {
      const docLine = formatDossierDocLine(hop.docEntry);
      if (docLine) {
        const existingDocsLines = extractDossierSectionLines(working, 'docs');
        if (!isDocEntryPresentInDocsSection(existingDocsLines, hop.docEntry)) {
          if (hasDossierSectionHeading(working, 'docs')) {
            working = applySectionEditToMarkdown(working, {
              section: 'docs',
              mode: 'append',
              content: docLine,
              task,
              threadId: '',
              nowIso: hop.ts || '',
            });
          } else {
            working = insertSectionInCanonicalDossierOrder(working, 'docs', [docLine], task);
          }
        }
      }
    }
  }
  return working;
}

function buildDeltaDocMatchKey(docEntry) {
  if (!docEntry || typeof docEntry !== 'object') return '';
  const kind = String(docEntry.kind || 'file').trim().toLowerCase();
  const target = String(docEntry.target || '').trim();
  if (!target) return '';
  if (kind === 'url' || /^https:\/\//i.test(target)) {
    return `url\x00${target.toLowerCase()}`;
  }
  const cleanRel = normalizeTaskBriefPath(target) || target;
  return `file\x00${process.platform === 'win32' ? cleanRel.toLowerCase() : cleanRel}`;
}

function collectDetachedDocTargetsFromLedger(ledger, { task = null } = {}) {
  const entries = normalizeDossierWriteLedger(ledger);
  const detached = new Set();
  for (const entry of entries) {
    if (entry.kind === 'doc_detached') {
      const target = entry.docTarget || entry.docEntry?.target || '';
      const key = buildDeltaDocMatchKey({ kind: entry.docEntry?.kind || 'file', target });
      if (key) detached.add(key);
    } else if (entry.kind === 'doc_attached' && entry.docEntry?.target) {
      const key = buildDeltaDocMatchKey(entry.docEntry);
      if (key) detached.delete(key);
    }
  }
  const activeDocs = normalizeTaskDocs(task?.docs);
  for (const activeDoc of activeDocs) {
    const key = buildDeltaDocMatchKey(activeDoc);
    if (key) detached.delete(key);
  }
  return detached;
}

function normalizeExtraDetachedDocTargets(rawTargets) {
  const out = new Set();
  if (!rawTargets) return out;
  const iter = rawTargets instanceof Set || Array.isArray(rawTargets) ? rawTargets : [];
  for (const item of iter) {
    if (typeof item === 'string' && item.trim()) {
      const clean = item.trim();
      if (clean.startsWith('file\x00') || clean.startsWith('url\x00')) {
        out.add(clean);
        continue;
      }
      const key = buildDeltaDocMatchKey({
        kind: /^https:\/\//i.test(clean) ? 'url' : 'file',
        target: clean,
      });
      if (key) out.add(key);
    } else if (item && typeof item === 'object' && item.target) {
      const key = buildDeltaDocMatchKey(item);
      if (key) out.add(key);
    }
  }
  return out;
}

function extractLineHash16FromTodoId(rawId) {
  const s = String(rawId || '').trim().toLowerCase();
  if (!s) return { hash16: '', occ: null, normId: '' };
  const idx = s.indexOf('#');
  const hash16 = idx >= 0 ? s.slice(0, idx) : s;
  const occPart = idx >= 0 ? s.slice(idx + 1) : '';
  const occ = occPart && /^\d+$/.test(occPart) ? Number(occPart) : null;
  const normId = occ !== null ? `${hash16}#${occ}` : hash16;
  return { hash16, occ, normId };
}

function collectDeltaReferencedTodoIds(todoOps) {
  const refs = [];
  if (!Array.isArray(todoOps)) return refs;
  const pushRef = (rawId, opIndex, opKind) => {
    if (typeof rawId !== 'string' || !rawId.trim()) return;
    const { hash16, occ, normId } = extractLineHash16FromTodoId(rawId);
    if (!hash16) return;
    refs.push({ rawId: rawId.trim(), hash16, occ, normId, opIndex, opKind });
  };
  for (let i = 0; i < todoOps.length; i += 1) {
    const op = todoOps[i];
    if (!op || typeof op !== 'object') continue;
    const kind = String(op.op || '').trim().toLowerCase();
    if (kind === 'insert') {
      pushRef(op.afterTodoId, i, kind);
      pushRef(op.beforeTodoId, i, kind);
      pushRef(op.parentTodoId, i, kind);
    } else if (kind === 'update') {
      pushRef(op.todoId, i, kind);
      if (op.moveTo && typeof op.moveTo === 'object') {
        pushRef(op.moveTo.afterTodoId, i, kind);
        pushRef(op.moveTo.beforeTodoId, i, kind);
        pushRef(op.moveTo.parentTodoId, i, kind);
      }
    } else if (kind === 'delete') {
      if (Array.isArray(op.todoIds)) {
        for (const entry of op.todoIds) {
          pushRef(typeof entry === 'string' ? entry : entry?.todoId, i, kind);
        }
      } else {
        pushRef(op.todoId, i, kind);
      }
    }
  }
  return refs;
}

function extractConcurrentWriteSets(chainEval, extraDetachedDocTargets = null) {
  const dirtySections = new Set();
  const dirtyTodoIds = new Set();
  const dirtyLineHashPrefixes = new Set();
  let todosSectionReplaced = false;
  const detachedTargets = normalizeExtraDetachedDocTargets(extraDetachedDocTargets);

  const addDirtyTodoId = (rawId) => {
    const { hash16, normId } = extractLineHash16FromTodoId(rawId);
    if (!hash16) return;
    dirtyLineHashPrefixes.add(hash16);
    if (normId) dirtyTodoIds.add(normId);
  };

  const chainEntries =
    Array.isArray(chainEval?.chainEntries) && chainEval.chainEntries.length > 0
      ? chainEval.chainEntries
      : Array.isArray(chainEval?.replayHops)
        ? chainEval.replayHops
        : [];

  for (const entry of chainEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = String(entry.kind || '').trim().toLowerCase();
    const sections = Array.isArray(entry.touchedSections) ? entry.touchedSections : [];
    const todoIds = Array.isArray(entry.touchedTodoIds) ? entry.touchedTodoIds : [];
    const proto = String(entry.refreshProtocol || '').trim().toLowerCase();
    const secMode = String(entry.sectionMode || '').trim().toLowerCase();

    if (kind === 'todo_edit' || kind === 'todo_crud') {
      if (entry.todosTouchedOverflow === true || todoIds.length === 0) {
        todosSectionReplaced = true;
      } else {
        for (const id of todoIds) addDirtyTodoId(id);
      }
      continue;
    }

    if (kind === 'doc_detached') {
      const target = entry.docTarget || entry.docEntry?.target || '';
      const dk = buildDeltaDocMatchKey({ kind: entry.docEntry?.kind || 'file', target });
      if (dk) detachedTargets.add(dk);
      continue;
    }

    if (kind === 'doc_attached') {
      if (entry.docEntry?.target) {
        const dk = buildDeltaDocMatchKey(entry.docEntry);
        if (dk) detachedTargets.delete(dk);
      }
      continue;
    }

    if (kind === 'timeline_sync' || kind === 'task_lifecycle') {
      continue;
    }

    if (
      kind === 'coordinator_update' ||
      kind === 'bg_refresh_apply' ||
      kind === 'background_refresh' ||
      kind === 'review_apply' ||
      kind === 'dossier_init'
    ) {
      if ((kind === 'bg_refresh_apply' || kind === 'background_refresh') && proto === 'delta_v1') {
        for (const sec of sections) {
          if (sec === 'background' || sec === 'solution') {
            dirtySections.add(sec);
          } else if (sec === 'full') {
            dirtySections.add('full');
            dirtySections.add('background');
            dirtySections.add('solution');
            dirtySections.add('timeline');
            dirtySections.add('docs');
            todosSectionReplaced = true;
          } else if (sec === 'todos') {
            if (entry.todosTouchedOverflow === true || todoIds.length === 0) {
              todosSectionReplaced = true;
            } else {
              for (const id of todoIds) addDirtyTodoId(id);
            }
          }
        }
        continue;
      }

      if (sections.length === 0) {
        dirtySections.add('full');
        dirtySections.add('background');
        dirtySections.add('solution');
        dirtySections.add('timeline');
        dirtySections.add('docs');
        todosSectionReplaced = true;
        continue;
      }

      for (const sec of sections) {
        if (sec === 'timeline' && secMode === 'append') {
          continue;
        }
        if (sec === 'todos') {
          todosSectionReplaced = true;
          for (const id of todoIds) addDirtyTodoId(id);
        } else if (sec === 'full') {
          dirtySections.add('full');
          dirtySections.add('background');
          dirtySections.add('solution');
          dirtySections.add('timeline');
          dirtySections.add('docs');
          todosSectionReplaced = true;
        } else if (sec) {
          dirtySections.add(sec);
        }
      }
    }
  }

  return {
    dirtySections,
    dirtyTodoIds,
    dirtyLineHashPrefixes,
    todosSectionReplaced,
    detachedTargets,
  };
}

function normalizeTodoDedupText(rawText) {
  return String(rawText || '').trim().replace(/\s+/g, ' ');
}

function applyDeltaPartsToMarkdown(
  startMarkdown,
  delta,
  {
    task = null,
    nowIso = '',
    detachedTargets = new Set(),
    skipConflictingSections = new Set(),
    skipTodoOps = false,
  } = {},
) {
  let working = normalizeEol(startMarkdown || '');
  if (!working.trim()) {
    working = buildTaskDossierTemplate(task || {}, { nowIso });
  }
  if (working && !working.endsWith('\n')) working += '\n';

  const touchedSections = new Set();
  const touchedTodoIds = [];
  const seenTouchedIds = new Set();
  const pushTouchedTodo = (id) => {
    const s = String(id || '').trim();
    if (s && !seenTouchedIds.has(s)) {
      seenTouchedIds.add(s);
      touchedTodoIds.push(s);
    }
  };

  // 1. sectionUpdates (background / solution only)
  const sectionUpdates = delta.sectionUpdates || {};
  for (const secKey of ['background', 'solution']) {
    const upd = sectionUpdates[secKey];
    if (!upd || skipConflictingSections.has(secKey)) continue;
    if (hasDossierSectionHeading(working, secKey)) {
      working = applySectionEditToMarkdown(working, {
        section: secKey,
        mode: upd.mode,
        content: upd.content,
        task,
        threadId: '',
        nowIso,
      });
    } else {
      const lang = detectDossierLang(task || {}, working);
      const bodyLines = upd.content.trim()
        ? upd.content.split('\n')
        : [DOSSIER_SECTION_DEFS[secKey][lang === 'zh' ? 'placeholderZh' : 'placeholderEn']];
      working = insertSectionInCanonicalDossierOrder(working, secKey, bodyLines, task || {});
    }
    touchedSections.add(secKey);
  }

  // 2. timelinePrepend (dedup against existing timeline lines, prepend in order)
  const timelinePrepend = Array.isArray(delta.timelinePrepend) ? delta.timelinePrepend : [];
  if (timelinePrepend.length > 0 && !skipConflictingSections.has('timeline')) {
    const existingTimelineLines = extractTimelineSectionLines(working);
    const existingTrimmed = new Set(existingTimelineLines.map((l) => l.trim()).filter(Boolean));
    const toPrepend = [];
    const seenBatch = new Set();
    for (const rawEntry of timelinePrepend) {
      const cleanEntry = normalizeEol(rawEntry || '').trim();
      if (!cleanEntry) continue;
      const firstLine = cleanEntry.split('\n')[0].trim();
      if (existingTrimmed.has(cleanEntry) || existingTrimmed.has(firstLine) || seenBatch.has(cleanEntry)) {
        continue;
      }
      seenBatch.add(cleanEntry);
      toPrepend.push(cleanEntry);
    }
    if (toPrepend.length > 0) {
      const normalizedPrepend = toPrepend.map((entryText) =>
        /^\s*[-*+]\s+\[\d{4}-\d{2}-\d{2}\]/.test(entryText)
          ? entryText
          : formatTimelineEntryText(entryText, { nowIso }),
      );
      const joinedTimeline = normalizedPrepend.join('\n');
      if (hasDossierSectionHeading(working, 'timeline')) {
        working = applySectionEditToMarkdown(working, {
          section: 'timeline',
          mode: 'append',
          content: joinedTimeline,
          task,
          threadId: '',
          nowIso,
        });
      } else {
        working = insertSectionInCanonicalDossierOrder(
          working,
          'timeline',
          joinedTimeline.split('\n'),
          task || {},
        );
      }
      touchedSections.add('timeline');
    }
  }

  // 3. todoOps (via unified applyTodoOpsToMarkdown batch engine with mild insert dedup)
  const todoOps = !skipTodoOps && Array.isArray(delta.todoOps) ? delta.todoOps : [];
  if (todoOps.length > 0) {
    const scannedBefore = scanTaskDossierTodos(working, {
      includeAllSections: false,
    });
    const beforeMaps = buildTodoLookupMaps(scannedBefore);
    const batchDeletedIndices = new Set();
    for (const op of todoOps) {
      if (op.op !== 'delete') continue;
      const delIds = Array.isArray(op.todoIds) ? op.todoIds : [op.todoId];
      for (const rawId of delIds) {
        const { hash16, occ } = extractLineHash16FromTodoId(rawId);
        const td = resolveTodoFromMaps(beforeMaps, hash16, occ);
        if (!td) continue;
        const spanEnd = op.cascade === true ? td.subtreeEndIndex : td.todoIndex + 1;
        for (let k = td.todoIndex; k < spanEnd; k += 1) {
          batchDeletedIndices.add(k);
        }
      }
    }

    const existingAllTexts = new Set();
    const existingByHeading = new Map();
    const existingByParent = new Map();
    for (const td of scannedBefore.todos) {
      if (batchDeletedIndices.has(td.todoIndex)) continue;
      const normText = normalizeTodoDedupText(td.text);
      existingAllTexts.add(normText);
      const hKey = String(td.sectionHeading || '').trim().toLowerCase();
      if (!existingByHeading.has(hKey)) existingByHeading.set(hKey, new Set());
      existingByHeading.get(hKey).add(normText);
      const pKey = String(td.parentTodoId || '').trim().toLowerCase();
      if (pKey) {
        if (!existingByParent.has(pKey)) existingByParent.set(pKey, new Set());
        existingByParent.get(pKey).add(normText);
      }
    }

    const filteredOps = [];
    for (const op of todoOps) {
      if (op.op === 'insert') {
        const normTxt = normalizeTodoDedupText(op.text);
        if (op.parentTodoId) {
          const pKey = String(op.parentTodoId).trim().toLowerCase();
          const pSet = existingByParent.get(pKey);
          if (pSet && pSet.has(normTxt)) continue;
          if (!existingByParent.has(pKey)) existingByParent.set(pKey, new Set());
          existingByParent.get(pKey).add(normTxt);
        } else if (op.sectionHeading) {
          const hKey = String(op.sectionHeading).trim().toLowerCase();
          const hSet = existingByHeading.get(hKey);
          if (hSet && hSet.has(normTxt)) continue;
          if (!existingByHeading.has(hKey)) existingByHeading.set(hKey, new Set());
          existingByHeading.get(hKey).add(normTxt);
          existingAllTexts.add(normTxt);
        } else {
          if (existingAllTexts.has(normTxt)) continue;
          existingAllTexts.add(normTxt);
        }
      }
      filteredOps.push(op);
    }

    if (filteredOps.length > 0) {
      if (!scannedBefore.hasTodosSection) {
        const lang = detectDossierLang(task || {}, working);
        const placeholder =
          DOSSIER_SECTION_DEFS.todos[lang === 'zh' ? 'placeholderZh' : 'placeholderEn'];
        working = insertSectionInCanonicalDossierOrder(working, 'todos', [placeholder], task || {});
      }
      const todoRes = applyTodoOpsToMarkdown(working, {
        action: 'batch',
        ops: filteredOps,
        includeAllSections: false,
        isDossier: true,
        task,
      });
      working = todoRes.markdown;
      touchedSections.add('todos');
      for (const tid of todoRes.touchedTodoIds || []) {
        pushTouchedTodo(tid);
      }
    }
  }

  // 4. docsAdd (idempotent + skips detached docs, single batched write)
  const docsAdd = Array.isArray(delta.docsAdd) ? delta.docsAdd : [];
  if (docsAdd.length > 0) {
    const batchDocsLines = [...extractDossierSectionLines(working, 'docs')];
    const docLinesToAdd = [];
    for (const docEntry of docsAdd) {
      const dk = buildDeltaDocMatchKey(docEntry);
      if (dk && detachedTargets.has(dk)) continue;
      if (isDocEntryPresentInDocsSection(batchDocsLines, docEntry)) continue;
      const docLine = formatDossierDocLine(docEntry);
      if (!docLine) continue;
      docLinesToAdd.push(docLine);
      batchDocsLines.push(docLine);
    }
    if (docLinesToAdd.length > 0) {
      if (hasDossierSectionHeading(working, 'docs')) {
        working = applySectionEditToMarkdown(working, {
          section: 'docs',
          mode: 'append',
          content: docLinesToAdd.join('\n'),
          task,
          threadId: '',
          nowIso,
        });
      } else {
        working = insertSectionInCanonicalDossierOrder(working, 'docs', docLinesToAdd, task || {});
      }
      touchedSections.add('docs');
    }
  }

  const cleanBody = trimTrailingNewlines(normalizeEol(working));
  const finalMarkdown = cleanBody ? `${cleanBody}\n` : '';
  return {
    markdown: finalMarkdown,
    touchedSections: [...touchedSections],
    touchedTodoIds,
  };
}

function buildDeltaConflictPreviewMarkdown({
  currentContent = '',
  delta,
  baseContent = '',
  conflictDetail = null,
  detachedTargets = new Set(),
  task = null,
  nowIso = '',
}) {
  const normCurrent = normalizeEol(currentContent || '');
  const normBase = normalizeEol(baseContent || '');
  if (normBase.trim()) {
    try {
      const baseRes = applyDeltaPartsToMarkdown(normBase, delta, {
        task,
        nowIso,
        detachedTargets,
      });
      if (
        baseRes.markdown &&
        baseRes.markdown !== normCurrent &&
        !baseRes.markdown.includes('\0') &&
        hasBalancedMarkdownFences(baseRes.markdown) &&
        Buffer.byteLength(baseRes.markdown, 'utf8') <= TASK_DOSSIER_MAX_BYTES
      ) {
        return baseRes.markdown;
      }
    } catch {
      // Fall through to non-conflicting partial preview on currentContent
    }
  }

  let preview = normCurrent;
  try {
    const partialRes = applyDeltaPartsToMarkdown(normCurrent, delta, {
      task,
      nowIso,
      detachedTargets,
      skipTodoOps: conflictDetail?.kind === 'todo_overlap' || conflictDetail?.kind === 'external_manual',
    });
    if (
      partialRes.markdown &&
      !partialRes.markdown.includes('\0') &&
      hasBalancedMarkdownFences(partialRes.markdown) &&
      Buffer.byteLength(partialRes.markdown, 'utf8') <= TASK_DOSSIER_MAX_BYTES
    ) {
      preview = partialRes.markdown;
    }
  } catch {
    // Keep normCurrent as base for conflict hint
  }

  if (preview === normCurrent || !preview.trim()) {
    const datePrefix = String(nowIso || new Date().toISOString()).slice(0, 10);
    const kindLabel = String(conflictDetail?.kind || 'conflict');
    const detailParts = [];
    if (Array.isArray(conflictDetail?.todoIds) && conflictDetail.todoIds.length > 0) {
      detailParts.push(`todos: ${conflictDetail.todoIds.join(', ')}`);
    }
    if (Array.isArray(conflictDetail?.sections) && conflictDetail.sections.length > 0) {
      detailParts.push(`sections: ${conflictDetail.sections.join(', ')}`);
    }
    const hintSummary = delta?.summary ? ` - ${delta.summary}` : '';
    const conflictLine = `- [${datePrefix}] [Delta 冲突待审阅: ${kindLabel}${detailParts.length ? ` (${detailParts.join('; ')})` : ''}]${hintSummary}`.replace(
      /\u00b7+/g,
      '-',
    );
    try {
      const hintApplied = hasDossierSectionHeading(preview || normCurrent, 'timeline')
        ? applySectionEditToMarkdown(preview || normCurrent, {
            section: 'timeline',
            mode: 'append',
            content: conflictLine,
            task,
            threadId: '',
            nowIso,
          })
        : insertSectionInCanonicalDossierOrder(preview || normCurrent, 'timeline', [conflictLine], task || {});
      if (
        hintApplied &&
        !hintApplied.includes('\0') &&
        Buffer.byteLength(hintApplied, 'utf8') <= TASK_DOSSIER_MAX_BYTES
      ) {
        preview = hintApplied;
      }
    } catch {
      // Non-fatal fallback
    }
  }
  const cleanPreview = trimTrailingNewlines(normalizeEol(preview));
  return cleanPreview ? `${cleanPreview}\n` : '';
}

function buildTodoLookupMaps(scanned) {
  const byId = new Map();
  const byHash = new Map();
  for (const td of scanned?.todos || []) {
    if (!td) continue;
    const tid = String(td.todoId || '').trim().toLowerCase();
    if (tid) byId.set(tid, td);
    const lh = String(td.lineHash || '').trim().toLowerCase();
    if (lh) {
      let arr = byHash.get(lh);
      if (!arr) {
        arr = [];
        byHash.set(lh, arr);
      }
      arr.push(td);
    }
  }
  return { byId, byHash };
}

function resolveTodoFromMaps(maps, hash16, occ) {
  if (!maps || !hash16) return null;
  if (occ !== null && occ !== undefined) {
    return maps.byId.get(`${hash16}#${occ}`) || null;
  }
  return maps.byHash.get(hash16)?.[0] || null;
}

/**
 * Pure Rebase-on-Latest semantic merge engine for structured `delta_v1` updates.
 * Applies disjoint concurrent edits losslessly on `currentContent` (`S_now`),
 * blocks external broken chains fail-closed, and stops ABA `#occurrence` drift via
 * 16-char `<lineHash16>` prefix tracking.
 */
export function applyDossierDeltaToMarkdown({
  currentContent = '',
  delta,
  baseContent = '',
  chainEval = null,
  detachedDocTargets = null,
  task = null,
  nowIso = new Date().toISOString(),
} = {}) {
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) {
    throw buildDossierError('Valid structured delta object is required.', {
      code: 'invalid_dossier_delta',
      statusCode: 400,
    });
  }
  const normCurrent = normalizeEol(currentContent || '');
  const effChain = chainEval || { kind: 'exact', replayHops: [], chainEntries: [], conflictSource: '' };
  const implicitDetached =
    detachedDocTargets == null && task?.dossierWriteLedger
      ? collectDetachedDocTargetsFromLedger(task.dossierWriteLedger, { task })
      : null;
  const effDetachedTargets = implicitDetached
    ? [...implicitDetached]
    : detachedDocTargets;
  const {
    dirtySections,
    dirtyTodoIds,
    dirtyLineHashPrefixes,
    todosSectionReplaced,
    detachedTargets,
  } = extractConcurrentWriteSets(effChain, effDetachedTargets);

  if (effChain.kind === 'broken') {
    const conflictDetail = { kind: 'external_manual', todoIds: [], sections: [] };
    const candidateContent = buildDeltaConflictPreviewMarkdown({
      currentContent: normCurrent,
      delta,
      baseContent,
      conflictDetail,
      detachedTargets,
      task,
      nowIso,
    });
    const candidateSha256 = candidateContent ? computeDossierContentSha256(candidateContent) : '';
    return {
      ok: false,
      conflict: true,
      rebasedOnLatest: false,
      noNetChange: false,
      content: '',
      sha256: '',
      byteSize: 0,
      candidateContent,
      candidateSha256,
      touchedSections: [],
      touchedTodoIds: [],
      conflictSource: 'external_manual',
      conflictDetail,
      errorCode: 'dossier_conflict',
      error: 'Task dossier changed externally outside tracked MCP ledger.',
    };
  }

  const conflictingSections = [];
  for (const sec of Object.keys(delta.sectionUpdates || {})) {
    if (dirtySections.has('full') || dirtySections.has(sec)) {
      conflictingSections.push(sec);
    }
  }
  if (
    Array.isArray(delta.timelinePrepend) &&
    delta.timelinePrepend.length > 0 &&
    (dirtySections.has('full') || dirtySections.has('timeline'))
  ) {
    conflictingSections.push('timeline');
  }

  const conflictingTodoIds = [];
  const todoOps = Array.isArray(delta.todoOps) ? delta.todoOps : [];
  if (todoOps.length > 0) {
    const refs = collectDeltaReferencedTodoIds(todoOps);
    if (todosSectionReplaced) {
      if (refs.length > 0) {
        for (const r of refs) conflictingTodoIds.push(r.rawId);
      } else {
        conflictingTodoIds.push('todos');
      }
    } else if (refs.length > 0) {
      const scannedNow = scanTaskDossierTodos(normCurrent, { includeAllSections: false });
      const scannedNowMaps = buildTodoLookupMaps(scannedNow);
      const scannedBase = baseContent
        ? scanTaskDossierTodos(normalizeEol(baseContent), { includeAllSections: false })
        : null;
      const scannedBaseMaps = scannedBase ? buildTodoLookupMaps(scannedBase) : null;

      for (const ref of refs) {
        const isDirtyId = dirtyTodoIds.has(ref.normId);
        const isDirtyPrefix = dirtyLineHashPrefixes.has(ref.hash16);
        const foundNow = resolveTodoFromMaps(scannedNowMaps, ref.hash16, ref.occ);
        if (isDirtyId || isDirtyPrefix || !foundNow) {
          conflictingTodoIds.push(ref.rawId);
        }
      }

      for (const op of todoOps) {
        if (op.op !== 'delete' || op.cascade !== true) continue;
        const delIds = Array.isArray(op.todoIds) ? op.todoIds : [op.todoId];
        for (const rawId of delIds) {
          const { hash16, occ } = extractLineHash16FromTodoId(rawId);
          const tdNow = resolveTodoFromMaps(scannedNowMaps, hash16, occ);
          if (tdNow) {
            for (let k = tdNow.todoIndex; k < tdNow.subtreeEndIndex; k += 1) {
              const node = scannedNow.todos[k];
              if (
                dirtyTodoIds.has(node.todoId.toLowerCase()) ||
                dirtyLineHashPrefixes.has(node.lineHash.toLowerCase())
              ) {
                conflictingTodoIds.push(node.todoId);
              }
            }
          }
          if (scannedBase && scannedBaseMaps) {
            const tdBase = resolveTodoFromMaps(scannedBaseMaps, hash16, occ);
            if (tdBase) {
              for (let k = tdBase.todoIndex; k < tdBase.subtreeEndIndex; k += 1) {
                const node = scannedBase.todos[k];
                if (
                  dirtyTodoIds.has(node.todoId.toLowerCase()) ||
                  dirtyLineHashPrefixes.has(node.lineHash.toLowerCase())
                ) {
                  conflictingTodoIds.push(node.todoId);
                }
              }
            }
          }
        }
      }
    }
  }

  if (conflictingSections.length > 0 || conflictingTodoIds.length > 0) {
    const conflictKind = conflictingTodoIds.length > 0 ? 'todo_overlap' : 'section_overlap';
    const conflictDetail = normalizeDossierConflictDetail({
      kind: conflictKind,
      todoIds: conflictingTodoIds,
      sections: conflictingSections,
    });
    const conflictSource =
      effChain.conflictSource || (conflictKind === 'todo_overlap' ? 'todo_edit' : 'coordinator_update');
    const candidateContent = buildDeltaConflictPreviewMarkdown({
      currentContent: normCurrent,
      delta,
      baseContent,
      conflictDetail,
      detachedTargets,
      task,
      nowIso,
    });
    const candidateSha256 = candidateContent ? computeDossierContentSha256(candidateContent) : '';
    return {
      ok: false,
      conflict: true,
      rebasedOnLatest: false,
      noNetChange: false,
      content: '',
      sha256: '',
      byteSize: 0,
      candidateContent,
      candidateSha256,
      touchedSections: [],
      touchedTodoIds: [],
      conflictSource,
      conflictDetail,
      errorCode: 'dossier_conflict',
      error: `Delta refresh conflicted with concurrent edits (${conflictKind}).`,
    };
  }

  let applied;
  try {
    applied = applyDeltaPartsToMarkdown(normCurrent, delta, {
      task,
      nowIso,
      detachedTargets,
    });
  } catch (applyErr) {
    const errCode = String(applyErr?.code || '').trim();
    if (
      errCode === 'todo_has_children' ||
      errCode === 'invalid_todo_reorder_hierarchy' ||
      errCode === 'batch_conflict' ||
      errCode === 'dossier_conflict' ||
      errCode === 'section_not_found'
    ) {
      const refs = collectDeltaReferencedTodoIds(todoOps);
      const conflictDetail = normalizeDossierConflictDetail({
        kind: 'todo_overlap',
        todoIds: refs.map((r) => r.rawId),
        sections: [],
      });
      const candidateContent = buildDeltaConflictPreviewMarkdown({
        currentContent: normCurrent,
        delta,
        baseContent,
        conflictDetail,
        detachedTargets,
        task,
        nowIso,
      });
      return {
        ok: false,
        conflict: true,
        rebasedOnLatest: false,
        noNetChange: false,
        content: '',
        sha256: '',
        byteSize: 0,
        candidateContent,
        candidateSha256: candidateContent ? computeDossierContentSha256(candidateContent) : '',
        touchedSections: [],
        touchedTodoIds: [],
        conflictSource: effChain.conflictSource || 'todo_edit',
        conflictDetail,
        errorCode: 'dossier_conflict',
        error: applyErr.message || 'Todo operation conflicted with current dossier state.',
      };
    }
    throw applyErr;
  }

  const finalContent = applied.markdown;
  if (finalContent.includes('\0')) {
    throw buildDossierError('Merged dossier output contains NUL byte.', {
      code: 'invalid_dossier_output',
      statusCode: 400,
    });
  }
  if (!hasBalancedMarkdownFences(finalContent)) {
    throw buildDossierError('Merged dossier output has unbalanced Markdown code fences.', {
      code: 'invalid_dossier_markdown',
      statusCode: 400,
    });
  }
  const finalBytes = Buffer.byteLength(finalContent, 'utf8');
  if (finalBytes > TASK_DOSSIER_MAX_BYTES) {
    throw buildDossierError(
      `Merged dossier exceeds 256 KB limit (${finalBytes} > ${TASK_DOSSIER_MAX_BYTES} bytes).`,
      { code: 'FILE_TOO_LARGE', statusCode: 400 },
    );
  }
  const finalSha256 = computeDossierContentSha256(finalContent);
  const currentNormBody = trimTrailingNewlines(normCurrent);
  const currentNormalizedSha = currentNormBody
    ? computeDossierContentSha256(`${currentNormBody}\n`)
    : '';
  const chainEntriesLen = Array.isArray(effChain.chainEntries)
    ? effChain.chainEntries.length
    : Array.isArray(effChain.replayHops)
      ? effChain.replayHops.length
      : 0;

  return {
    ok: true,
    conflict: false,
    rebasedOnLatest: effChain.kind !== 'exact' && chainEntriesLen > 0,
    noNetChange: Boolean(currentNormalizedSha && finalSha256 === currentNormalizedSha),
    content: finalContent,
    sha256: finalSha256,
    byteSize: finalBytes,
    candidateContent: finalContent,
    candidateSha256: finalSha256,
    touchedSections: applied.touchedSections,
    touchedTodoIds: applied.touchedTodoIds,
    conflictSource: '',
    conflictDetail: null,
    errorCode: '',
    error: '',
  };
}

/**
 * Lock-protected hash-chain verification + lossless replay / delta rebase merge for background
 * dossier refresh finalization (handles both `requireReview=false` auto-apply and `requireReview=true` staging).
 */
export function resolveAndApplyBackgroundDossierCandidate({
  db = null,
  task,
  baseDir = '',
  repoRoot = '',
  scopeKey = '',
  stateDir = '',
  briefPath = '',
  candidateContent = '',
  delta = null,
  noOp = false,
  baseContent = '',
  refreshProtocol = '',
  detachedDocTargets = null,
  expectedBaseSha256 = '',
  baseLedgerSeq = null,
  requireReview = false,
  threadId = '',
  nowIso = new Date().toISOString(),
} = {}) {
  const activeDb = db || openStoreDb();
  const effStateDir = String(stateDir || getStateDir() || '').trim();
  const effScope = normalizeTaskScopeKey(scopeKey || task?.workspaceKey || '') || String(scopeKey || task?.workspaceKey || '').trim();
  const loc = resolveTaskDossierLocation({
    task,
    baseDir,
    scopeKey: effScope,
    stateDir: effStateDir,
    briefPathOverride: briefPath,
  });

  const isDeltaMode = Boolean(delta && typeof delta === 'object' && !Array.isArray(delta)) || Boolean(noOp);
  const effProtocol = refreshProtocol || (isDeltaMode ? 'delta_v1' : 'full_v1');
  const cleanCandBody = trimTrailingNewlines(normalizeEol(candidateContent ?? ''));
  const candContent = cleanCandBody ? `${cleanCandBody}\n` : '';
  const rawCandidateSha256 = computeDossierContentSha256(candContent);
  const cleanThreadId = String(threadId || '').trim();
  const expBase =
    expectedBaseSha256 !== undefined && expectedBaseSha256 !== null
      ? String(expectedBaseSha256).trim().toLowerCase()
      : '';

  return withMemoryLock(loc.absPath, () => {
    const latestTask =
      (task?.taskKey ? queryTasksByKeys(activeDb, [task.taskKey])[task.taskKey] : null) || task;
    const freshCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, { maxBytes: 0 });
    let currentContent = '';
    let currentSha256 = '';
    if (freshCheck.exists) {
      if (freshCheck.byteSize > TASK_DOSSIER_MAX_BYTES) {
        return {
          status: 'failed',
          conflict: false,
          currentSha256: '',
          effectiveBaseSha256: expBase,
          candidateContent: candContent,
          candidateSha256: rawCandidateSha256,
          candidateBytes: Buffer.byteLength(candContent, 'utf8'),
          candidatePreview: buildDossierCandidatePreview(candContent),
          replayedCount: 0,
          conflictSource: '',
          conflictDetail: null,
          task: latestTask,
          errorCode: 'FILE_TOO_LARGE',
          error: `Existing dossier "${loc.relBriefPath}" exceeds 256 KB limit (${freshCheck.byteSize} bytes).`,
        };
      }
      currentContent = normalizeEol(readFileSync(freshCheck.absPath, 'utf8'));
      currentSha256 = computeDossierContentSha256(currentContent);
    }

    if (isDeltaMode) {
      const deltaObj = delta && typeof delta === 'object' ? delta : {
        version: 1,
        summary: '',
        timelinePrepend: [],
        todoOps: [],
        sectionUpdates: {},
        docsAdd: [],
      };
      const isEmptyDelta =
        Boolean(noOp) ||
        ((deltaObj.timelinePrepend?.length || 0) === 0 &&
          (deltaObj.todoOps?.length || 0) === 0 &&
          Object.keys(deltaObj.sectionUpdates || {}).length === 0 &&
          (deltaObj.docsAdd?.length || 0) === 0);

      if (isEmptyDelta) {
        cleanupTaskDossierDraftFiles({
          stateDir: effStateDir,
          scopeKey: effScope,
          task: latestTask,
        });
        return {
          status: 'ok',
          conflict: false,
          noOp: true,
          rebasedOnLatest: false,
          currentSha256,
          effectiveBaseSha256: currentSha256 || expBase,
          candidateContent: '',
          candidateSha256: '',
          candidateBytes: 0,
          candidatePreview: '',
          replayedCount: 0,
          conflictSource: '',
          conflictDetail: null,
          task: latestTask,
          errorCode: '',
          error: '',
        };
      }

      const normalizedLedger = normalizeDossierWriteLedger(latestTask?.dossierWriteLedger);
      const tailEntry = normalizedLedger.length > 0 ? normalizedLedger[normalizedLedger.length - 1] : null;
      const isSameThreadTailApply = Boolean(
        !requireReview &&
          cleanThreadId &&
          freshCheck.exists &&
          currentSha256 &&
          tailEntry &&
          (tailEntry.kind === 'bg_refresh_apply' || tailEntry.kind === 'background_refresh') &&
          tailEntry.threadId === cleanThreadId &&
          tailEntry.afterHash === currentSha256,
      );
      if (isSameThreadTailApply) {
        if (loc.hasWorkspace && loc.isDefaultTasksDir) {
          ensureGitExcludeSync(repoRoot || baseDir, ['.agents/tasks/']);
        }
        const idempRoadmap = parseDossierRoadmapSummary(currentContent, nowIso);
        const prevRoadmapJson = JSON.stringify(latestTask.roadmapSummary || null);
        const nextRoadmapJson = JSON.stringify(idempRoadmap || null);
        let syncedTask = latestTask;
        if (latestTask.briefPath !== loc.relBriefPath || prevRoadmapJson !== nextRoadmapJson) {
          syncedTask =
            updateTaskDossierFieldsInDb(activeDb, latestTask.taskKey, {
              briefPath: loc.relBriefPath,
              roadmapSummary: idempRoadmap,
              updatedAt: latestTask.updatedAt || nowIso,
              extraUpdater: null,
            }) || latestTask;
        }
        cleanupTaskDossierDraftFiles({
          stateDir: effStateDir,
          scopeKey: effScope,
          task: latestTask,
        });
        return {
          status: 'applied',
          conflict: false,
          noOp: false,
          rebasedOnLatest: false,
          currentSha256,
          effectiveBaseSha256: currentSha256,
          candidateContent: currentContent,
          candidateSha256: currentSha256,
          candidateBytes: Buffer.byteLength(currentContent, 'utf8'),
          candidatePreview: buildDossierCandidatePreview(currentContent),
          replayedCount: 0,
          conflictSource: '',
          conflictDetail: null,
          task: syncedTask,
          errorCode: '',
          error: '',
        };
      }

      const chain = evaluateDossierHashChain({
        ledger: latestTask?.dossierWriteLedger,
        expectedBaseSha256: expBase,
        currentSha256,
        baseLedgerSeq,
      });
      const ledgerDetached = collectDetachedDocTargetsFromLedger(latestTask?.dossierWriteLedger, {
        task: latestTask,
      });
      const callerDetached = normalizeExtraDetachedDocTargets(detachedDocTargets);
      const allDetached = new Set([...ledgerDetached, ...callerDetached]);

      let mergeRes;
      try {
        mergeRes = applyDossierDeltaToMarkdown({
          currentContent,
          delta: deltaObj,
          baseContent,
          chainEval: chain,
          detachedDocTargets: allDetached,
          task: latestTask,
          nowIso,
        });
      } catch (mergeErr) {
        return {
          status: 'failed',
          conflict: false,
          noOp: false,
          rebasedOnLatest: false,
          currentSha256,
          effectiveBaseSha256: expBase,
          candidateContent: '',
          candidateSha256: '',
          candidateBytes: 0,
          candidatePreview: '',
          replayedCount: 0,
          conflictSource: '',
          conflictDetail: null,
          task: latestTask,
          errorCode: mergeErr?.code || 'dossier_write_failed',
          error: mergeErr?.message || 'Failed to apply dossier delta.',
        };
      }

      if (!mergeRes.ok || mergeRes.conflict) {
        const conflictCand = mergeRes.candidateContent || '';
        const conflictSha = mergeRes.candidateSha256 || (conflictCand ? computeDossierContentSha256(conflictCand) : '');
        const conflictBytes = conflictCand ? Buffer.byteLength(conflictCand, 'utf8') : 0;
        const conflictPreview = buildDossierCandidatePreview(conflictCand);
        if (requireReview) {
          if (effStateDir && conflictCand && conflictSha) {
            try {
              writeTaskDossierPendingDraft({
                stateDir: effStateDir,
                scopeKey: effScope,
                task: latestTask,
                content: conflictCand,
                candidateSha256: conflictSha,
              });
            } catch (draftErr) {
              return {
                status: 'failed',
                conflict: false,
                currentSha256,
                effectiveBaseSha256: expBase,
                candidateContent: conflictCand,
                candidateSha256: conflictSha,
                candidateBytes: conflictBytes,
                candidatePreview: conflictPreview,
                replayedCount: 0,
                conflictSource: mergeRes.conflictSource || 'external_manual',
                conflictDetail: mergeRes.conflictDetail || null,
                task: latestTask,
                errorCode: draftErr?.code || 'draft_write_failed',
                error: draftErr?.message || 'Failed to stage pending review draft.',
              };
            }
          }
          return {
            status: 'pending_review',
            conflict: false,
            rebasedOnLatest: false,
            currentSha256,
            effectiveBaseSha256: expBase,
            candidateContent: conflictCand,
            candidateSha256: conflictSha,
            candidateBytes: conflictBytes,
            candidatePreview: conflictPreview,
            replayedCount: 0,
            conflictSource: mergeRes.conflictSource || 'external_manual',
            conflictDetail: mergeRes.conflictDetail || null,
            task: latestTask,
            errorCode: '',
            error: '',
          };
        }

        if (effStateDir && conflictCand.trim() && conflictSha) {
          try {
            writeTaskDossierPendingDraft({
              stateDir: effStateDir,
              scopeKey: effScope,
              task: latestTask,
              content: conflictCand,
              candidateSha256: conflictSha,
            });
          } catch {
            // Non-fatal conflict draft staging
          }
        }
        return {
          status: 'conflict',
          conflict: true,
          rebasedOnLatest: false,
          currentSha256,
          effectiveBaseSha256: expBase,
          candidateContent: conflictCand,
          candidateSha256: conflictSha,
          candidateBytes: conflictBytes,
          candidatePreview: conflictPreview,
          replayedCount: 0,
          conflictSource: mergeRes.conflictSource || 'external_manual',
          conflictDetail: mergeRes.conflictDetail || null,
          task: latestTask,
          errorCode: 'dossier_conflict',
          error: mergeRes.error || 'Task dossier changed on disk while background refresh was running.',
        };
      }

      if (mergeRes.noNetChange) {
        cleanupTaskDossierDraftFiles({
          stateDir: effStateDir,
          scopeKey: effScope,
          task: latestTask,
        });
        return {
          status: 'ok',
          conflict: false,
          noOp: true,
          rebasedOnLatest: mergeRes.rebasedOnLatest,
          currentSha256,
          effectiveBaseSha256: currentSha256 || expBase,
          candidateContent: mergeRes.content,
          candidateSha256: mergeRes.sha256,
          candidateBytes: mergeRes.byteSize,
          candidatePreview: buildDossierCandidatePreview(mergeRes.content),
          replayedCount: mergeRes.rebasedOnLatest ? (chain.chainEntries?.length || 0) : 0,
          conflictSource: '',
          conflictDetail: null,
          task: latestTask,
          errorCode: '',
          error: '',
        };
      }

      if (requireReview) {
        try {
          writeTaskDossierPendingDraft({
            stateDir: effStateDir,
            scopeKey: effScope,
            task: latestTask,
            content: mergeRes.content,
            candidateSha256: mergeRes.sha256,
          });
          return {
            status: 'pending_review',
            conflict: false,
            rebasedOnLatest: mergeRes.rebasedOnLatest,
            currentSha256,
            effectiveBaseSha256: currentSha256,
            candidateContent: mergeRes.content,
            candidateSha256: mergeRes.sha256,
            candidateBytes: mergeRes.byteSize,
            candidatePreview: buildDossierCandidatePreview(mergeRes.content),
            replayedCount: mergeRes.rebasedOnLatest ? (chain.chainEntries?.length || 0) : 0,
            conflictSource: '',
            conflictDetail: null,
            task: latestTask,
            errorCode: '',
            error: '',
          };
        } catch (draftErr) {
          return {
            status: 'failed',
            conflict: false,
            rebasedOnLatest: false,
            currentSha256,
            effectiveBaseSha256: expBase,
            candidateContent: mergeRes.content,
            candidateSha256: mergeRes.sha256,
            candidateBytes: mergeRes.byteSize,
            candidatePreview: buildDossierCandidatePreview(mergeRes.content),
            replayedCount: 0,
            conflictSource: '',
            conflictDetail: null,
            task: latestTask,
            errorCode: draftErr?.code || 'draft_write_failed',
            error: draftErr?.message || 'Failed to stage pending review draft.',
          };
        }
      }

      const finalContent = mergeRes.content;
      const finalSha256 = mergeRes.sha256;
      const finalBytes = mergeRes.byteSize;
      const bytesChanged = !freshCheck.exists || currentSha256 !== finalSha256;
      if (bytesChanged) {
        writeMemoryFileAtomic(freshCheck.absPath, finalContent);
        invalidateTodoDocParseCache(freshCheck.absPath);
      }
      if (loc.hasWorkspace && loc.isDefaultTasksDir) {
        ensureGitExcludeSync(repoRoot || baseDir, ['.agents/tasks/']);
      }
      const roadmapSummary = parseDossierRoadmapSummary(finalContent, nowIso);
      if (latestTask?.taskKey) {
        setLiveTaskRoadmapCache(latestTask.workspaceKey, latestTask.taskKey, roadmapSummary);
      }
      const nextUpdatedAt = nextIsoAfter(latestTask.updatedAt, nowIso);
      const prevRoadmapJson = JSON.stringify(latestTask.roadmapSummary || null);
      const nextRoadmapJson = JSON.stringify(roadmapSummary || null);
      let updatedTask = latestTask;
      if (bytesChanged || latestTask.briefPath !== loc.relBriefPath || prevRoadmapJson !== nextRoadmapJson) {
        updatedTask =
          updateTaskDossierFieldsInDb(activeDb, latestTask.taskKey, {
            briefPath: loc.relBriefPath,
            roadmapSummary,
            updatedAt: bytesChanged ? nextUpdatedAt : latestTask.updatedAt || nextUpdatedAt,
            extraUpdater: bytesChanged
              ? (extra) =>
                  appendDossierWriteLedgerInExtra(extra, {
                    beforeHash: currentSha256,
                    afterHash: finalSha256,
                    kind: 'bg_refresh_apply',
                    refreshProtocol: effProtocol,
                    ...(cleanThreadId ? { threadId: cleanThreadId } : {}),
                    touchedSections: mergeRes.touchedSections,
                    ...(mergeRes.touchedTodoIds.length > 0
                      ? { touchedTodoIds: mergeRes.touchedTodoIds }
                      : {}),
                    ts: nextUpdatedAt,
                  })
              : null,
          }) || latestTask;
      }
      cleanupTaskDossierDraftFiles({
        stateDir: effStateDir,
        scopeKey: effScope,
        task: latestTask,
      });
      return {
        status: 'applied',
        conflict: false,
        noOp: false,
        rebasedOnLatest: mergeRes.rebasedOnLatest,
        currentSha256: finalSha256,
        effectiveBaseSha256: finalSha256,
        candidateContent: finalContent,
        candidateSha256: finalSha256,
        candidateBytes: finalBytes,
        candidatePreview: buildDossierCandidatePreview(finalContent),
        replayedCount: mergeRes.rebasedOnLatest ? (chain.chainEntries?.length || 0) : 0,
        conflictSource: '',
        conflictDetail: null,
        task: updatedTask,
        errorCode: '',
        error: '',
      };
    }

    const chain = evaluateDossierHashChain({
      ledger: latestTask?.dossierWriteLedger,
      expectedBaseSha256: expBase,
      currentSha256,
      baseLedgerSeq,
    });

    if (requireReview) {
      const isNoopBase = Boolean(
        (currentSha256 && rawCandidateSha256 === currentSha256) ||
          (expBase && rawCandidateSha256 === expBase),
      );
      if (isNoopBase) {
        cleanupTaskDossierDraftFiles({
          stateDir: effStateDir,
          scopeKey: effScope,
          task: latestTask,
        });
        return {
          status: 'ok',
          conflict: false,
          currentSha256,
          effectiveBaseSha256: currentSha256 || expBase,
          candidateContent: candContent,
          candidateSha256: rawCandidateSha256,
          candidateBytes: Buffer.byteLength(candContent, 'utf8'),
          candidatePreview: buildDossierCandidatePreview(candContent),
          replayedCount: 0,
          conflictSource: '',
          task: latestTask,
          errorCode: '',
          error: '',
        };
      }

      let stagedContent = candContent;
      let stagedSha256 = rawCandidateSha256;
      let effectiveBaseSha256 = expBase;
      let replayedCount = 0;
      let conflictSource = '';

      if (chain.kind === 'replayable') {
        const replayed = replayDossierLedgerOntoCandidate(candContent, chain.replayHops, latestTask);
        const verifyRes = verifyReplayedDossierCandidate(replayed, chain.replayHops, latestTask);
        if (!verifyRes.ok) {
          conflictSource = 'timeline_sync';
        } else {
          stagedContent = replayed;
          const mergedBytes = Buffer.byteLength(stagedContent, 'utf8');
          if (mergedBytes > TASK_DOSSIER_MAX_BYTES) {
            return {
              status: 'failed',
              conflict: false,
              currentSha256,
              effectiveBaseSha256: expBase,
              candidateContent: candContent,
              candidateSha256: rawCandidateSha256,
              candidateBytes: Buffer.byteLength(candContent, 'utf8'),
              candidatePreview: buildDossierCandidatePreview(candContent),
              replayedCount: 0,
              conflictSource: '',
              task: latestTask,
              errorCode: 'dossier_too_large',
              error: `Merged dossier exceeds 256 KB limit (${mergedBytes} > ${TASK_DOSSIER_MAX_BYTES} bytes).`,
            };
          }
          stagedSha256 = computeDossierContentSha256(stagedContent);
          replayedCount = chain.replayHops.length;
          effectiveBaseSha256 = currentSha256;
          if (currentSha256 && stagedSha256 === currentSha256) {
            cleanupTaskDossierDraftFiles({
              stateDir: effStateDir,
              scopeKey: effScope,
              task: latestTask,
            });
            return {
              status: 'ok',
              conflict: false,
              currentSha256,
              effectiveBaseSha256: currentSha256,
              candidateContent: stagedContent,
              candidateSha256: stagedSha256,
              candidateBytes: mergedBytes,
              candidatePreview: buildDossierCandidatePreview(stagedContent),
              replayedCount,
              conflictSource: '',
              task: latestTask,
              errorCode: '',
              error: '',
            };
          }
        }
      } else if (chain.kind === 'blocked' || chain.kind === 'broken') {
        conflictSource = chain.conflictSource || 'external_manual';
      }

      try {
        writeTaskDossierPendingDraft({
          stateDir: effStateDir,
          scopeKey: effScope,
          task: latestTask,
          content: stagedContent,
          candidateSha256: stagedSha256,
        });
        return {
          status: 'pending_review',
          conflict: false,
          currentSha256,
          effectiveBaseSha256,
          candidateContent: stagedContent,
          candidateSha256: stagedSha256,
          candidateBytes: Buffer.byteLength(stagedContent, 'utf8'),
          candidatePreview: buildDossierCandidatePreview(stagedContent),
          replayedCount,
          conflictSource,
          task: latestTask,
          errorCode: '',
          error: '',
        };
      } catch (draftErr) {
        return {
          status: 'failed',
          conflict: false,
          currentSha256,
          effectiveBaseSha256,
          candidateContent: stagedContent,
          candidateSha256: stagedSha256,
          candidateBytes: Buffer.byteLength(stagedContent, 'utf8'),
          candidatePreview: buildDossierCandidatePreview(stagedContent),
          replayedCount,
          conflictSource,
          task: latestTask,
          errorCode: draftErr?.code || 'draft_write_failed',
          error: draftErr?.message || 'Failed to stage pending review draft.',
        };
      }
    }

    // requireReview === false (auto-apply path)
    // Idempotency recovery: if disk already contains our exact candidate or the tail ledger entry
    // was written by this exact background refresh thread, settle as applied with zero extra I/O.
    const normalizedLedger = normalizeDossierWriteLedger(latestTask?.dossierWriteLedger);
    const tailEntry = normalizedLedger.length > 0 ? normalizedLedger[normalizedLedger.length - 1] : null;
    const isExactDiskCandidate = Boolean(
      freshCheck.exists && currentSha256 && currentSha256 === rawCandidateSha256,
    );
    const isSameThreadTailApply = Boolean(
      cleanThreadId &&
        freshCheck.exists &&
        currentSha256 &&
        tailEntry &&
        (tailEntry.kind === 'bg_refresh_apply' || tailEntry.kind === 'background_refresh') &&
        tailEntry.threadId === cleanThreadId &&
        tailEntry.afterHash === currentSha256,
    );
    if (isExactDiskCandidate || isSameThreadTailApply) {
      if (loc.hasWorkspace && loc.isDefaultTasksDir) {
        ensureGitExcludeSync(repoRoot || baseDir, ['.agents/tasks/']);
      }
      const idempRoadmap = parseDossierRoadmapSummary(currentContent, nowIso);
      const prevRoadmapJson = JSON.stringify(latestTask.roadmapSummary || null);
      const nextRoadmapJson = JSON.stringify(idempRoadmap || null);
      let syncedTask = latestTask;
      if (latestTask.briefPath !== loc.relBriefPath || prevRoadmapJson !== nextRoadmapJson) {
        syncedTask =
          updateTaskDossierFieldsInDb(activeDb, latestTask.taskKey, {
            briefPath: loc.relBriefPath,
            roadmapSummary: idempRoadmap,
            updatedAt: latestTask.updatedAt || nowIso,
            extraUpdater: null,
          }) || latestTask;
      }
      cleanupTaskDossierDraftFiles({
        stateDir: effStateDir,
        scopeKey: effScope,
        task: latestTask,
      });
      return {
        status: 'applied',
        conflict: false,
        currentSha256,
        effectiveBaseSha256: currentSha256,
        candidateContent: currentContent,
        candidateSha256: currentSha256,
        candidateBytes: Buffer.byteLength(currentContent, 'utf8'),
        candidatePreview: buildDossierCandidatePreview(currentContent),
        replayedCount: 0,
        conflictSource: '',
        task: syncedTask,
        errorCode: '',
        error: '',
      };
    }

    const stageConflictDraftBestEffort = () => {
      if (!effStateDir || !candContent.trim()) return;
      try {
        writeTaskDossierPendingDraft({
          stateDir: effStateDir,
          scopeKey: effScope,
          task: latestTask,
          content: candContent,
          candidateSha256: rawCandidateSha256,
        });
      } catch {
        // Non-fatal fallback: keep persisting conflict metadata even if draft staging fails
      }
    };

    if (chain.kind === 'blocked' || chain.kind === 'broken') {
      stageConflictDraftBestEffort();
      return {
        status: 'conflict',
        conflict: true,
        currentSha256,
        effectiveBaseSha256: expBase,
        candidateContent: candContent,
        candidateSha256: rawCandidateSha256,
        candidateBytes: Buffer.byteLength(candContent, 'utf8'),
        candidatePreview: buildDossierCandidatePreview(candContent),
        replayedCount: 0,
        conflictSource: chain.conflictSource || 'external_manual',
        task: latestTask,
        errorCode: 'dossier_conflict',
        error: 'Task dossier changed on disk while background refresh was running.',
      };
    }

    let finalContent = candContent;
    let replayedCount = 0;
    if (chain.kind === 'replayable') {
      finalContent = replayDossierLedgerOntoCandidate(candContent, chain.replayHops, latestTask);
      const verifyRes = verifyReplayedDossierCandidate(finalContent, chain.replayHops, latestTask);
      if (!verifyRes.ok) {
        stageConflictDraftBestEffort();
        return {
          status: 'conflict',
          conflict: true,
          currentSha256,
          effectiveBaseSha256: expBase,
          candidateContent: candContent,
          candidateSha256: rawCandidateSha256,
          candidateBytes: Buffer.byteLength(candContent, 'utf8'),
          candidatePreview: buildDossierCandidatePreview(candContent),
          replayedCount: 0,
          conflictSource: 'timeline_sync',
          task: latestTask,
          errorCode: 'dossier_conflict',
          error:
            'Replayed Layer 1 timeline entries could not be verified inside candidate dossier sections (e.g. unclosed code fence).',
        };
      }
      replayedCount = chain.replayHops.length;
    }

    const finalBytes = Buffer.byteLength(finalContent, 'utf8');
    if (finalBytes > TASK_DOSSIER_MAX_BYTES) {
      return {
        status: 'failed',
        conflict: false,
        currentSha256,
        effectiveBaseSha256: expBase,
        candidateContent: candContent,
        candidateSha256: rawCandidateSha256,
        candidateBytes: Buffer.byteLength(candContent, 'utf8'),
        candidatePreview: buildDossierCandidatePreview(candContent),
        replayedCount,
        conflictSource: '',
        task: latestTask,
        errorCode: 'FILE_TOO_LARGE',
        error: `Dossier content exceeds 256 KB limit (${finalBytes} > ${TASK_DOSSIER_MAX_BYTES} bytes).`,
      };
    }

    const finalSha256 = computeDossierContentSha256(finalContent);
    const bytesChanged = !freshCheck.exists || currentSha256 !== finalSha256;
    if (bytesChanged) {
      writeMemoryFileAtomic(freshCheck.absPath, finalContent);
      invalidateTodoDocParseCache(freshCheck.absPath);
    }
    if (loc.hasWorkspace && loc.isDefaultTasksDir) {
      ensureGitExcludeSync(repoRoot || baseDir, ['.agents/tasks/']);
    }

    const roadmapSummary = parseDossierRoadmapSummary(finalContent, nowIso);
    if (latestTask?.taskKey) {
      setLiveTaskRoadmapCache(latestTask.workspaceKey, latestTask.taskKey, roadmapSummary);
    }
    const nextUpdatedAt = nextIsoAfter(latestTask.updatedAt, nowIso);
    const prevRoadmapJson = JSON.stringify(latestTask.roadmapSummary || null);
    const nextRoadmapJson = JSON.stringify(roadmapSummary || null);
    let updatedTask = latestTask;
    if (bytesChanged || latestTask.briefPath !== loc.relBriefPath || prevRoadmapJson !== nextRoadmapJson) {
      updatedTask =
        updateTaskDossierFieldsInDb(activeDb, latestTask.taskKey, {
          briefPath: loc.relBriefPath,
          roadmapSummary,
          updatedAt: bytesChanged ? nextUpdatedAt : latestTask.updatedAt || nextUpdatedAt,
          extraUpdater: bytesChanged
            ? (extra) =>
                appendDossierWriteLedgerInExtra(extra, {
                  beforeHash: currentSha256,
                  afterHash: finalSha256,
                  kind: 'bg_refresh_apply',
                  ...(cleanThreadId ? { threadId: cleanThreadId } : {}),
                  touchedSections: [...DOSSIER_SECTION_ORDER],
                  ts: nextUpdatedAt,
                })
            : null,
        }) || latestTask;
    }

    cleanupTaskDossierDraftFiles({
      stateDir: effStateDir,
      scopeKey: effScope,
      task: latestTask,
    });

    return {
      status: 'applied',
      conflict: false,
      currentSha256: finalSha256,
      effectiveBaseSha256: finalSha256,
      candidateContent: finalContent,
      candidateSha256: finalSha256,
      candidateBytes: finalBytes,
      candidatePreview: buildDossierCandidatePreview(finalContent),
      replayedCount,
      conflictSource: '',
      task: updatedTask,
      errorCode: '',
      error: '',
    };
  });
}

/**
 * Lock-protected `apply_pending_review` writer that evaluates `current.baseSha256 -> currentSha256`,
 * losslessly replays Layer 1-only increments onto `draftContent` when waiting for review, and fails
 * closed with exact `conflictSource` attribution if manual/explicit edits occurred.
 */
function applyPendingReviewDossierWithReplay({
  db = null,
  task,
  baseDir = '',
  repoRoot = '',
  scopeKey = '',
  briefPath = '',
  draftContent = '',
  expectedCurrentSha = '',
  expectedCandidateSha = '',
  baseLedgerSeq = null,
  nowIso = new Date().toISOString(),
} = {}) {
  const activeDb = db || openStoreDb();
  const effScope = normalizeTaskScopeKey(scopeKey || task?.workspaceKey || '') || String(scopeKey || task?.workspaceKey || '').trim();
  const loc = resolveTaskDossierLocation({
    task,
    baseDir,
    scopeKey: effScope,
    briefPathOverride: briefPath,
  });

  return withMemoryLock(loc.absPath, () => {
    const latestTask =
      (task?.taskKey ? queryTasksByKeys(activeDb, [task.taskKey])[task.taskKey] : null) || task;
    const curBg = latestTask?.lastDossierRefresh;
    if (curBg?.status === 'running') {
      return { refreshRunning: true };
    }
    if (!curBg || curBg.status !== 'pending_review' || String(curBg.dismissedAt || '').trim()) {
      return { conflict: true, reason: 'no_pending_review' };
    }
    const storedCandSha = String(curBg.candidateSha256 || '').trim().toLowerCase();
    if (!storedCandSha || storedCandSha !== expectedCandidateSha) {
      return {
        conflict: true,
        reason: 'candidate_mismatch',
        candidateSha256: storedCandSha,
      };
    }

    const freshCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, { maxBytes: 0 });
    let currentContent = '';
    let currentSha256 = '';
    if (freshCheck.exists) {
      if (freshCheck.byteSize > TASK_DOSSIER_MAX_BYTES) {
        throw buildDossierError(
          `Existing dossier "${loc.relBriefPath}" exceeds 256 KB limit (${freshCheck.byteSize} bytes).`,
          { code: 'FILE_TOO_LARGE', statusCode: 400 },
        );
      }
      currentContent = normalizeEol(readFileSync(freshCheck.absPath, 'utf8'));
      currentSha256 = computeDossierContentSha256(currentContent);
    }

    const reviewChain = evaluateDossierHashChain({
      ledger: latestTask?.dossierWriteLedger,
      expectedBaseSha256: curBg.baseSha256,
      currentSha256,
      baseLedgerSeq,
    });
    const expectedChain = evaluateDossierHashChain({
      ledger: latestTask?.dossierWriteLedger,
      expectedBaseSha256: expectedCurrentSha,
      currentSha256,
      baseLedgerSeq,
    });

    let finalCandidate = draftContent;
    if (reviewChain.kind === 'replayable') {
      if (expectedCurrentSha !== currentSha256 && expectedChain.kind !== 'replayable') {
        return {
          conflict: true,
          reason: 'disk_mismatch',
          currentSha256,
          conflictSource: resolveConflictSourceFromBase({
            ledger: latestTask?.dossierWriteLedger,
            baseSha256: curBg.baseSha256,
            currentSha256,
            baseLedgerSeq,
            fallbackSource: resolveChainFallbackConflictSource(expectedChain),
          }),
        };
      }
      finalCandidate = replayDossierLedgerOntoCandidate(
        draftContent,
        reviewChain.replayHops,
        latestTask,
      );
      const verifyRes = verifyReplayedDossierCandidate(
        finalCandidate,
        reviewChain.replayHops,
        latestTask,
      );
      if (!verifyRes.ok) {
        return {
          conflict: true,
          reason: 'disk_mismatch',
          currentSha256,
          conflictSource: 'timeline_sync',
        };
      }
    } else if (reviewChain.kind === 'exact') {
      if (expectedCurrentSha !== currentSha256) {
        return {
          conflict: true,
          reason: 'disk_mismatch',
          currentSha256,
          conflictSource: resolveChainFallbackConflictSource(expectedChain),
        };
      }
    } else {
      // Blocked or broken chain relative to `curBg.baseSha256`: fail closed unless the caller
      // explicitly confirmed against the exact latest disk hash `currentSha256`.
      if (expectedCurrentSha !== currentSha256) {
        return {
          conflict: true,
          reason: 'disk_mismatch',
          currentSha256,
          conflictSource: resolveConflictSourceFromBase({
            ledger: latestTask?.dossierWriteLedger,
            baseSha256: curBg.baseSha256,
            currentSha256,
            baseLedgerSeq,
            fallbackSource: resolveChainFallbackConflictSource(reviewChain),
          }),
        };
      }
    }

    const nextMarkdown = applySectionEditToMarkdown(currentContent, {
      section: 'full',
      mode: 'replace',
      content: finalCandidate,
      task: latestTask,
      threadId: '',
      nowIso,
    });
    const nextBytes = Buffer.byteLength(nextMarkdown, 'utf8');
    if (nextBytes > TASK_DOSSIER_MAX_BYTES) {
      throw buildDossierError(
        `Dossier content exceeds 256 KB limit (${nextBytes} > ${TASK_DOSSIER_MAX_BYTES} bytes).`,
        { code: 'FILE_TOO_LARGE', statusCode: 400 },
      );
    }

    const nextSha256 = computeDossierContentSha256(nextMarkdown);
    const bytesChanged = !freshCheck.exists || currentSha256 !== nextSha256;
    if (bytesChanged) {
      writeMemoryFileAtomic(freshCheck.absPath, nextMarkdown);
      invalidateTodoDocParseCache(freshCheck.absPath);
    }
    if (loc.hasWorkspace && loc.isDefaultTasksDir) {
      ensureGitExcludeSync(repoRoot || baseDir, ['.agents/tasks/']);
    }
    const lockedNowIso = nextIsoAfter(latestTask.updatedAt, nowIso);
    const roadmapSummary = parseDossierRoadmapSummary(nextMarkdown, lockedNowIso);
    if (latestTask?.taskKey) {
      setLiveTaskRoadmapCache(latestTask.workspaceKey, latestTask.taskKey, roadmapSummary);
    }
    const updatedTask = updateTaskDossierFieldsInDb(activeDb, latestTask.taskKey, {
      briefPath: loc.relBriefPath,
      roadmapSummary,
      updatedAt: lockedNowIso,
      extraUpdater: bytesChanged
        ? (extra) => {
            appendDossierWriteLedgerInExtra(extra, {
              beforeHash: currentSha256,
              afterHash: nextSha256,
              kind: 'review_apply',
              touchedSections: [...DOSSIER_SECTION_ORDER],
              ts: lockedNowIso,
            });
            extra.lastManualOrCoordWriteAt = lockedNowIso;
            return extra;
          }
        : null,
    });

    return {
      ok: true,
      conflict: false,
      contentSha256: nextSha256,
      updatedTask: updatedTask || latestTask,
      replayedCount: reviewChain.kind === 'replayable' ? reviewChain.replayHops.length : 0,
    };
  });
}

/**
 * Shared crash/archive recovery helper synchronizing `task.lastDossierRefresh` and any missing
 * pending draft from an already-archived `task_dossier_refresh` side thread.
 */
export function healTaskLastDossierRefreshFromArchivedThread({
  db,
  scopeKey = '',
  task,
  archivedSideThread,
  briefPathOverride = '',
  baseDir = '',
  effCfg = null,
  extractSideThreadRawOutput = null,
  getThreadDisplayId = null,
  sanitizeModelDisplayText = null,
} = {}) {
  if (!db || !task || !archivedSideThread || !archivedSideThread.archived) return false;
  const curBg = task.lastDossierRefresh;
  if (!curBg || curBg.status !== 'running' || curBg.threadId !== archivedSideThread.threadId) {
    return false;
  }
  const sideStatus = String(archivedSideThread.dossierRefreshStatus || '').trim();
  if (!sideStatus || sideStatus === 'running') {
    return false;
  }

  const effScope = normalizeTaskScopeKey(scopeKey || archivedSideThread.workspaceKey || task.workspaceKey || '') ||
    String(scopeKey || archivedSideThread.workspaceKey || task.workspaceKey || '').trim();
  const effStateDir = typeof getStateDir === 'function' ? String(getStateDir() || '').trim() : '';
  const effBriefOverride = String(
    briefPathOverride || archivedSideThread.dossierRefreshBriefPath || task.briefPath || '',
  ).trim();
  let currentSha256 = '';
  try {
    const loc = resolveTaskDossierLocation({
      task,
      baseDir,
      scopeKey: effScope,
      stateDir: effStateDir,
      briefPathOverride: effBriefOverride,
    });
    currentSha256 = withMemoryLock(loc.absPath, () => {
      const check = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, { maxBytes: 0 });
      if (!check.exists || check.byteSize > TASK_DOSSIER_MAX_BYTES) return '';
      return computeDossierContentSha256(readFileSync(check.absPath, 'utf8'));
    });
  } catch {
    currentSha256 = String(curBg.currentSha256 || '');
  }

  const cfg = effCfg || DOSSIER_AUTO_REFRESH_DEFAULTS;
  const requireReview = Boolean(cfg?.requireReview);
  const finishedAt = String(
    archivedSideThread.dossierRefreshFinishedAt ||
      archivedSideThread.archivedAt ||
      archivedSideThread.updatedAt ||
      new Date().toISOString(),
  );

  let effectiveSideStatus = sideStatus;
  let candidateSha256 = String(archivedSideThread.dossierCandidateSha256 || '').trim().toLowerCase();
  let candidateBytes = Number(curBg.candidateBytes) || 0;
  let candidatePreview = String(curBg.candidatePreview || '');
  let reviewSummary = String(curBg.summary || '');
  let effectiveBaseSha256 = String(
    archivedSideThread.dossierEffectiveBaseSha256 ||
      archivedSideThread.dossierBaseSha256 ||
      curBg.baseSha256 ||
      '',
  )
    .trim()
    .toLowerCase();
  let conflictSource = String(
    archivedSideThread.dossierConflictSource || curBg.conflictSource || '',
  ).trim();
  let conflictDetail = normalizeDossierConflictDetail(
    archivedSideThread.dossierConflictDetail ?? curBg.conflictDetail,
  );
  let rebasedOnLatest = Boolean(
    archivedSideThread.dossierRebasedOnLatest ?? curBg.rebasedOnLatest,
  );
  let refreshProtocol = String(
    archivedSideThread.dossierRefreshProtocol || curBg.refreshProtocol || 'full_v1',
  );
  const expectedRefreshMode = String(
    archivedSideThread.dossierRefreshMode ||
      curBg.refreshMode ||
      (refreshProtocol === 'delta_v1' ? 'delta' : 'full'),
  );

  const taskLocalId = getTaskDisplayId(task);
  let rawOut = null;
  let extractedCand = null;
  let rawOutputBytes = Number(curBg.rawOutputBytes) || 0;
  let hasBeginMarker = typeof curBg.hasBeginMarker === 'boolean' ? curBg.hasBeginMarker : undefined;
  let hasEndMarker = typeof curBg.hasEndMarker === 'boolean' ? curBg.hasEndMarker : undefined;
  let fallbackParsed = Boolean(
    archivedSideThread.dossierFallbackParsed ?? curBg.fallbackParsed,
  );
  if (
    (sideStatus === 'pending_review' ||
      sideStatus === 'applied' ||
      sideStatus === 'conflict' ||
      sideStatus === 'ok' ||
      sideStatus === 'failed') &&
    typeof extractSideThreadRawOutput === 'function'
  ) {
    try {
      rawOut = extractSideThreadRawOutput(archivedSideThread);
      if (rawOut?.rawText) {
        rawOutputBytes = Buffer.byteLength(String(rawOut.rawText), 'utf8');
      }
      const ext = extractDossierRefreshOutput(rawOut?.rawText || '', {
        expectedTaskLocalId: taskLocalId,
        expectedMode: expectedRefreshMode,
        nowIso: finishedAt,
      });
      hasBeginMarker = ext.hasBeginMarker;
      hasEndMarker = ext.hasEndMarker;
      if (ext.protocol) refreshProtocol = ext.protocol;
      if (ext.ok) {
        extractedCand = ext;
        if (ext.fallbackParsed) fallbackParsed = true;
        if (ext.protocol === 'delta_v1') {
          if (ext.noOp && effectiveSideStatus === 'pending_review') {
            effectiveSideStatus = 'ok';
          }
          if (!reviewSummary) {
            reviewSummary = buildDossierReviewSummary(
              rawOut?.rawText || '',
              '',
              archivedSideThread.lastSummary || '',
              ext.delta?.summary || '',
            );
          }
        } else {
          if (!candidateSha256) candidateSha256 = ext.sha256;
          candidateBytes = ext.byteSize;
          candidatePreview = buildDossierCandidatePreview(ext.content);
          if (!reviewSummary) {
            reviewSummary = buildDossierReviewSummary(
              rawOut?.rawText || '',
              ext.content,
              archivedSideThread.lastSummary || '',
            );
          }
        }
      }
    } catch {
      // Non-fatal candidate metadata fallback
    }
  }
  if (fallbackParsed && effectiveSideStatus === 'applied') {
    effectiveSideStatus = 'pending_review';
  }

  const rawStartBaseSha = String(archivedSideThread.dossierBaseSha256 ?? curBg.baseSha256 ?? '')
    .trim()
    .toLowerCase();
  if (effectiveSideStatus === 'pending_review') {
    const existingValidDraft =
      candidateSha256 && effStateDir
        ? readTaskDossierPendingDraft({
            stateDir: effStateDir,
            scopeKey: effScope,
            task,
            expectedCandidateSha256: candidateSha256,
          })
        : { valid: false };
    if (existingValidDraft.valid) {
      candidateBytes = existingValidDraft.byteSize;
      candidatePreview = buildDossierCandidatePreview(existingValidDraft.content);
      if (!reviewSummary) {
        reviewSummary = buildDossierReviewSummary(
          rawOut?.rawText || '',
          existingValidDraft.content,
          archivedSideThread.lastSummary || '',
          extractedCand?.delta?.summary || '',
        );
      }
    } else if (extractedCand?.protocol === 'delta_v1' && extractedCand.noOp) {
      effectiveSideStatus = 'ok';
      conflictSource = '';
      conflictDetail = null;
      cleanupTaskDossierDraftFiles({
        stateDir: effStateDir,
        scopeKey: effScope,
        task,
      });
    } else if (
      requireReview &&
      extractedCand?.protocol !== 'delta_v1' &&
      ((currentSha256 && candidateSha256 && currentSha256 === candidateSha256) ||
        (rawStartBaseSha && candidateSha256 && rawStartBaseSha === candidateSha256))
    ) {
      effectiveSideStatus = 'ok';
      conflictSource = '';
      conflictDetail = null;
      cleanupTaskDossierDraftFiles({
        stateDir: effStateDir,
        scopeKey: effScope,
        task,
      });
    } else if (extractedCand?.ok && effStateDir) {
      try {
        const res = resolveAndApplyBackgroundDossierCandidate({
          db,
          task,
          baseDir,
          repoRoot: baseDir,
          scopeKey: effScope,
          stateDir: effStateDir,
          briefPath: effBriefOverride,
          candidateContent: extractedCand.content || '',
          delta: extractedCand.delta || null,
          noOp: Boolean(extractedCand.noOp),
          refreshProtocol: extractedCand.protocol || refreshProtocol,
          expectedBaseSha256: rawStartBaseSha,
          baseLedgerSeq: Number.isInteger(archivedSideThread.dossierBaseLedgerSeq)
            ? archivedSideThread.dossierBaseLedgerSeq
            : null,
          requireReview: true,
          nowIso: finishedAt,
        });
        if (res.status === 'ok' || res.status === 'pending_review') {
          effectiveSideStatus = res.status;
          currentSha256 = res.currentSha256;
          effectiveBaseSha256 = res.effectiveBaseSha256 || effectiveBaseSha256;
          candidateSha256 = res.candidateSha256;
          candidateBytes = res.candidateBytes;
          candidatePreview = res.candidatePreview;
          conflictSource = res.conflictSource || '';
          conflictDetail = res.conflictDetail || null;
          rebasedOnLatest = Boolean(res.rebasedOnLatest);
          reviewSummary = buildDossierReviewSummary(
            rawOut?.rawText || '',
            res.candidateContent,
            archivedSideThread.lastSummary || '',
            extractedCand?.delta?.summary || '',
          );
        }
      } catch {
        // Best-effort draft heal
      }
    }
  }

  if (effectiveSideStatus === 'conflict' && extractedCand?.ok && effStateDir) {
    try {
      const existingConflictDraft =
        candidateSha256
          ? readTaskDossierPendingDraft({
              stateDir: effStateDir,
              scopeKey: effScope,
              task,
              expectedCandidateSha256: candidateSha256,
            })
          : { exists: false, valid: false };
      if (!existingConflictDraft.valid && !existingConflictDraft.exists) {
        if (extractedCand.protocol === 'delta_v1' && extractedCand.delta) {
          const loc = resolveTaskDossierLocation({
            task,
            baseDir,
            scopeKey: effScope,
            stateDir: effStateDir,
            briefPathOverride: effBriefOverride,
          });
          const diskCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, { maxBytes: 0 });
          const diskMd =
            diskCheck.exists && diskCheck.byteSize <= TASK_DOSSIER_MAX_BYTES
              ? normalizeEol(readFileSync(diskCheck.absPath, 'utf8'))
              : '';
          const baseSeq = Number.isInteger(archivedSideThread.dossierBaseLedgerSeq)
            ? archivedSideThread.dossierBaseLedgerSeq
            : null;
          const chain = evaluateDossierHashChain({
            ledger: task.dossierWriteLedger,
            expectedBaseSha256: rawStartBaseSha,
            currentSha256,
            baseLedgerSeq: baseSeq,
          });
          const detached = collectDetachedDocTargetsFromLedger(task.dossierWriteLedger, {
            task,
          });
          const mergeRes = applyDossierDeltaToMarkdown({
            currentContent: diskMd,
            delta: extractedCand.delta,
            chainEval: chain,
            detachedDocTargets: detached,
            task,
            nowIso: finishedAt,
          });
          const draftContent = mergeRes.candidateContent || mergeRes.content || '';
          const draftSha = mergeRes.candidateSha256 || mergeRes.sha256 || '';
          if (draftContent && draftSha) {
            writeTaskDossierPendingDraft({
              stateDir: effStateDir,
              scopeKey: effScope,
              task,
              content: draftContent,
              candidateSha256: draftSha,
            });
            candidateSha256 = draftSha;
            candidateBytes = Buffer.byteLength(draftContent, 'utf8');
            candidatePreview = buildDossierCandidatePreview(draftContent);
            if (!conflictSource && mergeRes.conflictSource) {
              conflictSource = mergeRes.conflictSource;
            }
            if (!conflictDetail && mergeRes.conflictDetail) {
              conflictDetail = mergeRes.conflictDetail;
            }
          }
        } else if (extractedCand.content && extractedCand.sha256) {
          writeTaskDossierPendingDraft({
            stateDir: effStateDir,
            scopeKey: effScope,
            task,
            content: extractedCand.content,
            candidateSha256: extractedCand.sha256,
          });
        }
      }
    } catch {
      // Best-effort conflict draft staging during crash/archive heal
    }
  } else if (
    effStateDir &&
    (effectiveSideStatus === 'applied' ||
      effectiveSideStatus === 'ok' ||
      effectiveSideStatus === 'failed' ||
      effectiveSideStatus === 'canceled')
  ) {
    cleanupTaskDossierDraftFiles({
      stateDir: effStateDir,
      scopeKey: effScope,
      task,
    });
  }

  if (effectiveSideStatus === 'conflict' && !conflictSource && rawStartBaseSha && currentSha256) {
    const evalChain = evaluateDossierHashChain({
      ledger: task.dossierWriteLedger,
      expectedBaseSha256: rawStartBaseSha,
      currentSha256,
      baseLedgerSeq: Number.isInteger(archivedSideThread.dossierBaseLedgerSeq)
        ? archivedSideThread.dossierBaseLedgerSeq
        : null,
    });
    conflictSource = evalChain.conflictSource || 'external_manual';
  }
  if (effectiveSideStatus === 'applied' || effectiveSideStatus === 'ok' || effectiveSideStatus === 'canceled') {
    conflictSource = '';
    conflictDetail = null;
  }

  if (
    effectiveSideStatus !== sideStatus ||
    (candidateSha256 && candidateSha256 !== String(archivedSideThread.dossierCandidateSha256 || '').trim().toLowerCase()) ||
    conflictSource !== String(archivedSideThread.dossierConflictSource || '').trim() ||
    effectiveBaseSha256 !== String(archivedSideThread.dossierEffectiveBaseSha256 || '').trim().toLowerCase()
  ) {
    try {
      updateThreadFieldsOptimistic(
        db,
        archivedSideThread.threadId,
        {
          dossierRefreshStatus: effectiveSideStatus,
          ...(candidateSha256 ? { dossierCandidateSha256: candidateSha256 } : {}),
          ...(effectiveBaseSha256 ? { dossierEffectiveBaseSha256: effectiveBaseSha256 } : {}),
          dossierConflictSource: conflictSource,
          dossierConflictDetail: conflictDetail,
        },
        { nowIso: finishedAt },
      );
    } catch {
      // Non-fatal thread status alignment
    }
  }

  const hasCand = Boolean(
    candidateSha256 &&
      (effectiveSideStatus === 'applied' ||
        effectiveSideStatus === 'conflict' ||
        effectiveSideStatus === 'pending_review'),
  );
  const triggerSource = normalizeDossierTriggerSource(
    archivedSideThread.dossierRefreshTriggerSource || curBg?.triggerSource,
  );
  const rawModelText = String(
    curBg.model ||
      archivedSideThread.modelDisplayName ||
      archivedSideThread.codex?.model ||
      archivedSideThread.claude?.model ||
      archivedSideThread.resolvedModel ||
      archivedSideThread.modelEnum ||
      '',
  );
  const modelLabel = (
    typeof sanitizeModelDisplayText === 'function' ? sanitizeModelDisplayText(rawModelText) : rawModelText
  )
    .replace(/\u00b7+/g, '-')
    .trim();
  const resolvedLocalId =
    (typeof getThreadDisplayId === 'function' ? getThreadDisplayId(archivedSideThread) : '') ||
    archivedSideThread.localId ||
    String(curBg.localId || archivedSideThread.threadId);

  const prevLastSuccessAt = resolveLastSuccessfulRefreshIso(curBg);
  const nextLastSuccessAt =
    effectiveSideStatus === 'applied' || effectiveSideStatus === 'ok'
      ? finishedAt
      : prevLastSuccessAt;
  const promptBytes =
    Number(archivedSideThread.dossierPromptBytes ?? curBg.promptBytes) || 0;
  const refreshMode = String(
    archivedSideThread.dossierRefreshMode ||
      curBg.refreshMode ||
      (refreshProtocol === 'delta_v1' ? 'delta' : 'full'),
  );

  const healedRecord = {
    status: effectiveSideStatus,
    mode: String(
      curBg.mode ||
        (triggerSource === 'auto' ? cfg?.mode || DOSSIER_AUTO_REFRESH_DEFAULTS.mode : 'manual'),
    ),
    threadId: archivedSideThread.threadId,
    localId: resolvedLocalId,
    conversationId: String(archivedSideThread.conversationId || curBg.conversationId || ''),
    engine: getThreadEngineType(archivedSideThread),
    model: modelLabel,
    summary: reviewSummary,
    triggerSource,
    autoReason: String(archivedSideThread.dossierRefreshAutoReason || curBg?.autoReason || ''),
    startedAt: String(
      archivedSideThread.dossierRefreshStartedAt ||
        curBg.startedAt ||
        archivedSideThread.createdAt ||
        finishedAt,
    ),
    finishedAt,
    generatedAt: finishedAt,
    updatedAt: finishedAt,
    baseSha256: effectiveBaseSha256,
    currentSha256,
    appliedAt:
      effectiveSideStatus === 'applied' || effectiveSideStatus === 'ok'
        ? String(archivedSideThread.dossierAppliedAt || '')
        : '',
    errorCode:
      effectiveSideStatus === 'pending_review' || effectiveSideStatus === 'ok'
        ? ''
        : String(archivedSideThread.dossierErrorCode || ''),
    error:
      effectiveSideStatus === 'pending_review' || effectiveSideStatus === 'ok'
        ? ''
        : String(archivedSideThread.dossierError || ''),
    ...(conflictSource ? { conflictSource } : {}),
    ...(conflictDetail ? { conflictDetail } : {}),
    activeTool: '',
    toolStepCount: Number(archivedSideThread.toolStepCount ?? curBg.toolStepCount) || 0,
    hasCandidate: hasCand,
    candidateBytes: hasCand ? candidateBytes : 0,
    candidatePreview: hasCand ? candidatePreview : '',
    ...(candidateSha256 ? { candidateSha256 } : {}),
    requireReview: Boolean(requireReview || effectiveSideStatus === 'pending_review' || fallbackParsed),
    fallbackParsed: Boolean(fallbackParsed),
    ...(promptBytes > 0 ? { promptBytes } : {}),
    ...(rawOutputBytes > 0 ? { rawOutputBytes } : {}),
    ...(typeof hasBeginMarker === 'boolean' ? { hasBeginMarker } : {}),
    ...(typeof hasEndMarker === 'boolean' ? { hasEndMarker } : {}),
    refreshMode,
    refreshProtocol,
    ...(rebasedOnLatest ? { rebasedOnLatest: true } : {}),
    ...(nextLastSuccessAt ? { lastSuccessfulRefreshAt: nextLastSuccessAt } : {}),
    dismissedAt: '',
  };

  updateTaskLastDossierRefreshInDb(db, task.taskKey, (current) => {
    if (
      !current ||
      current.status !== 'running' ||
      current.threadId !== archivedSideThread.threadId
    ) {
      return undefined;
    }
    return healedRecord;
  });
  try {
    releaseInFlightLockInDb(db, {
      lockKind: 'task_dossier_refresh',
      lockKey: task.taskKey,
      claimToken: String(archivedSideThread.dossierRefreshLockToken || ''),
      preserveTombstone: false,
    });
  } catch {
    // Best-effort lock cleanup
  }
  return true;
}

/**
 * Layer 1 deterministic zero-token dossier timeline sync: appends concise 1-line lifecycle events
 * without touching user-authored sections, HTML comments, or unscaffolded missing dossier files.
 */
export function appendDeterministicDossierTimelineEvent({
  db = null,
  task = null,
  taskKey = '',
  thread = null,
  eventKind = '',
  eventKey = '',
  summaryText = '',
  worktreeRemoved = false,
  docLabel = '',
  docEntry = null,
  baseDir = '',
  repoRoot = '',
  scopeKey = '',
  stateDir = '',
  autoScaffold = false,
  nowIso = new Date().toISOString(),
} = {}) {
  if (thread && isTaskDossierRefreshThread(thread)) {
    return { ok: true, skipped: true, reason: 'internal_refresh_thread' };
  }
  const normKind = String(eventKind || '').trim().toLowerCase();
  if (normKind === 'task_dossier_refresh') {
    return { ok: true, skipped: true, reason: 'internal_refresh_thread' };
  }
  if (!DOSSIER_AUTO_TIMELINE_EVENT_KINDS.has(normKind)) {
    return { ok: true, skipped: true, reason: 'unsupported_event_kind' };
  }

  const activeDb = db || openStoreDb();
  const lookupKey = String(taskKey || task?.taskKey || '').trim();
  if (!lookupKey) {
    return { ok: true, skipped: true, reason: 'task_not_found' };
  }
  const dbTask = queryTasksByKeys(activeDb, [lookupKey])[lookupKey] || null;
  const targetTask =
    dbTask || (task && typeof task === 'object' && task.taskKey === lookupKey ? task : null);
  if (!targetTask || !targetTask.taskKey) {
    return { ok: true, skipped: true, reason: 'task_not_found' };
  }

  const resolvedScopeKey = normalizeTaskScopeKey(scopeKey || targetTask.workspaceKey || '');
  if (!resolvedScopeKey) {
    return { ok: true, skipped: true, reason: 'task_not_found' };
  }
  if (scopeKey && targetTask.workspaceKey && !isSameTaskScopeKey(scopeKey, targetTask.workspaceKey)) {
    return { ok: true, skipped: true, reason: 'task_not_found' };
  }

  const cleanEventKey = String(eventKey || '')
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, 240);
  const existingKeys = Array.isArray(targetTask.recentEventKeys) ? targetTask.recentEventKeys : [];
  if (cleanEventKey && existingKeys.includes(cleanEventKey)) {
    return { ok: true, skipped: true, reason: 'duplicate_event' };
  }

  let effectiveBaseDir = String(baseDir || '').trim();
  let effectiveRepoRoot = String(repoRoot || '').trim();
  if (!effectiveBaseDir) {
    const coord = queryCoordinatorByScope(activeDb, resolvedScopeKey);
    effectiveBaseDir =
      coord?.repoRoot ||
      coord?.workspacePath ||
      thread?.repoRoot ||
      thread?.workspacePath ||
      (isFilesystemPathKey(resolvedScopeKey) ? resolvedScopeKey : '') ||
      '';
    if (!effectiveRepoRoot) {
      effectiveRepoRoot = coord?.repoRoot || thread?.repoRoot || effectiveBaseDir;
    }
  }
  if (effectiveBaseDir && !existsSync(effectiveBaseDir)) {
    return { ok: true, skipped: true, reason: 'dossier_missing' };
  }

  const loc = resolveTaskDossierLocation({
    task: targetTask,
    baseDir: effectiveBaseDir,
    scopeKey: resolvedScopeKey,
    stateDir,
  });

  const effIso = String(nowIso || '').trim() || new Date().toISOString();
  const todayMatch = /^(\d{4}-\d{2}-\d{2})/.exec(effIso);
  const today = todayMatch ? todayMatch[1] : new Date().toISOString().slice(0, 10);

  const lockOut = withMemoryLock(loc.absPath, () => {
    const latestDbTask =
      queryTasksByKeys(activeDb, [targetTask.taskKey])[targetTask.taskKey] || targetTask;
    const latestKeys = Array.isArray(latestDbTask.recentEventKeys)
      ? latestDbTask.recentEventKeys
      : [];
    if (cleanEventKey && latestKeys.includes(cleanEventKey)) {
      return { skipped: true, reason: 'duplicate_event' };
    }

    const freshCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, { maxBytes: 0 });
    if (!freshCheck.exists && !autoScaffold) {
      return { skipped: true, reason: 'dossier_missing' };
    }
    if (freshCheck.exists && freshCheck.byteSize > TASK_DOSSIER_MAX_BYTES) {
      return { skipped: true, reason: 'dossier_too_large' };
    }

    const existingMd = freshCheck.exists ? normalizeEol(readFileSync(freshCheck.absPath, 'utf8')) : '';
    const beforeHash = freshCheck.exists ? computeDossierContentSha256(existingMd) : '';
    const baseMarkdown = existingMd || buildTaskDossierTemplate(latestDbTask, { nowIso: effIso });
    const lang = detectDossierLang(latestDbTask, existingMd || baseMarkdown);

    const hasThread = Boolean(
      thread && (thread.threadId || thread.localId || thread.displayId || thread.projectSeq),
    );
    const seqNum = Number(thread?.projectSeq) || 0;
    const rawTid = hasThread
      ? String(
          thread.localId ||
            thread.displayId ||
            (seqNum > 0 ? `thr-${String(seqNum).padStart(3, '0')}` : '') ||
            thread.threadId ||
            '',
        ).trim()
      : '';
    const tid =
      rawTid
        .replace(/[\x00-\x1f\x7f`]+/g, '')
        .replace(/\u00b7+/g, '-')
        .trim() || (hasThread ? 'thread' : '');

    const rawThreadTitle = hasThread
      ? sanitizeSingleLineTaskText(thread?.title || '', 80)
          .replace(/\u00b7+/g, '-')
          .trim()
      : '';
    const titleNote =
      rawThreadTitle && rawThreadTitle !== tid
        ? lang === 'zh'
          ? `（${rawThreadTitle}）`
          : ` (${rawThreadTitle})`
        : '';

    const rawSum =
      summaryText ||
      (normKind === 'thread_completed'
        ? thread?.completionSummary || thread?.lastSummary || ''
        : '');
    const cleanSummary = sanitizeTimelineSummaryText(rawSum, 160);
    const summaryNote = cleanSummary
      ? lang === 'zh'
        ? `：${cleanSummary}`
        : `: ${cleanSummary}`
      : '';
    const cleanDocLabel =
      sanitizeTimelineSummaryText(docLabel || '', 120) || (lang === 'zh' ? '文档' : 'document');

    let entryLine = '';
    if (normKind === 'thread_completed') {
      entryLine =
        lang === 'zh'
          ? `- [${today}] \`${tid}\` 完成执行${titleNote}${summaryNote}`
          : `- [${today}] \`${tid}\` completed${titleNote}${summaryNote}`;
    } else if (normKind === 'thread_archived') {
      entryLine =
        lang === 'zh'
          ? `- [${today}] \`${tid}\` 已归档${worktreeRemoved ? '并清理 Worktree' : ''}${titleNote}`
          : `- [${today}] \`${tid}\` archived${worktreeRemoved ? ' & cleaned Worktree' : ''}${titleNote}`;
    } else if (normKind === 'task_completed') {
      entryLine =
        lang === 'zh'
          ? `- [${today}] 任务状态更新为 \`completed\``
          : `- [${today}] Task marked \`completed\``;
    } else if (normKind === 'task_reopened') {
      entryLine =
        lang === 'zh'
          ? `- [${today}] 任务重新打开为 \`active\``
          : `- [${today}] Task reopened as \`active\``;
    } else if (normKind === 'doc_attached') {
      entryLine =
        lang === 'zh'
          ? `- [${today}] 关联文档：${cleanDocLabel}`
          : `- [${today}] Linked document: ${cleanDocLabel}`;
    }
    entryLine = entryLine.replace(/\u00b7+/g, '-');

    const timelineLines = extractTimelineSectionLines(existingMd);
    if (timelineLines.some((line) => line.trim() === entryLine.trim())) {
      return { skipped: true, reason: 'duplicate_timeline_line' };
    }

    const nextMarkdown = applySectionEditToMarkdown(baseMarkdown, {
      section: 'timeline',
      mode: 'append',
      content: entryLine,
      task: latestDbTask,
      threadId: '',
      nowIso: effIso,
    });
    const nextBytes = Buffer.byteLength(nextMarkdown, 'utf8');
    if (nextBytes > TASK_DOSSIER_MAX_BYTES) {
      return { skipped: true, reason: 'dossier_too_large' };
    }

    writeMemoryFileAtomic(freshCheck.absPath, nextMarkdown);
    invalidateTodoDocParseCache(freshCheck.absPath);
    if (loc.hasWorkspace && loc.isDefaultTasksDir) {
      ensureGitExcludeSync(effectiveRepoRoot || effectiveBaseDir, ['.agents/tasks/']);
    }

    const roadmapSummary = parseDossierRoadmapSummary(nextMarkdown, effIso);
    if (latestDbTask?.taskKey) {
      setLiveTaskRoadmapCache(
        latestDbTask.workspaceKey,
        latestDbTask.taskKey,
        roadmapSummary,
      );
    }
    const effUpdatedAt = nextIsoAfter(latestDbTask.updatedAt, effIso);
    const autoSyncRecord = {
      updatedAt: effUpdatedAt,
      eventKind: normKind,
      eventKey: cleanEventKey,
      threadId: hasThread ? String(thread.threadId || '').trim() : '',
      localId: hasThread && (normKind === 'thread_completed' || normKind === 'thread_archived') ? tid : '',
    };

    const nextSha256 = computeDossierContentSha256(nextMarkdown);
    const ledgerKind =
      normKind === 'doc_attached'
        ? 'doc_attached'
        : normKind === 'task_completed' || normKind === 'task_reopened'
          ? 'task_lifecycle'
          : 'timeline_sync';
    const cleanDocEntry = normKind === 'doc_attached' ? sanitizeDossierLedgerDocEntry(docEntry) : null;

    const updatedTask =
      updateTaskDossierFieldsInDb(activeDb, latestDbTask.taskKey, {
        briefPath: latestDbTask.briefPath || loc.relBriefPath,
        roadmapSummary,
        updatedAt: effUpdatedAt,
        extraUpdater: (extra) => {
          const prevKeys = Array.isArray(extra.recentEventKeys)
            ? extra.recentEventKeys.map((k) => String(k || '').trim()).filter(Boolean)
            : [];
          if (cleanEventKey) {
            const deduped = prevKeys.filter((k) => k !== cleanEventKey);
            deduped.push(cleanEventKey);
            extra.recentEventKeys = deduped.slice(-DOSSIER_AUTO_TIMELINE_RECENT_KEYS_MAX);
          }
          extra.lastDossierAutoSync = autoSyncRecord;
          if (!freshCheck.exists || beforeHash !== nextSha256) {
            appendDossierWriteLedgerInExtra(extra, {
              beforeHash,
              afterHash: nextSha256,
              kind: ledgerKind,
              eventKind: normKind,
              ts: effUpdatedAt,
              entryLine,
              touchedSections: normKind === 'doc_attached' ? ['timeline', 'docs'] : ['timeline'],
              ...(cleanDocEntry ? { docEntry: cleanDocEntry } : {}),
            });
          }
          return extra;
        },
      }) || {
        ...latestDbTask,
        briefPath: latestDbTask.briefPath || loc.relBriefPath,
        roadmapSummary,
        updatedAt: effUpdatedAt,
        lastDossierAutoSync: autoSyncRecord,
      };

    return {
      skipped: false,
      appended: true,
      eventKind: normKind,
      eventKey: cleanEventKey,
      entryLine,
      briefPath: loc.relBriefPath,
      task: updatedTask,
      lastDossierAutoSync: autoSyncRecord,
    };
  });

  if (lockOut.skipped) {
    return { ok: true, skipped: true, reason: lockOut.reason };
  }
  return {
    ok: true,
    skipped: false,
    appended: true,
    eventKind: lockOut.eventKind,
    eventKey: lockOut.eventKey,
    entryLine: lockOut.entryLine,
    briefPath: lockOut.briefPath,
    task: lockOut.task,
    lastDossierAutoSync: lockOut.lastDossierAutoSync,
  };
}

/**
 * Normalize and clone a task record.
 * @param {object} task
 * @returns {object|null}
 */
export function normalizeTaskRecord(task) {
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
  const threadLinks = buildNormalizedThreadLinks(task.threadLinks, task.threadIds, updatedAt || createdAt);
  const threadIds = rebuildOrderedThreadIds(threadLinks, task.threadIds);
  const ledger = normalizeDossierWriteLedger(task.dossierWriteLedger);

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
    labels: normalizeTaskLabels(task.labels),
    summary: sanitizeSingleLineTaskText(task.summary, TASK_SUMMARY_MAX_LEN),
    threadIds,
    threadLinks,
    createdAt,
    updatedAt,
    statusUpdatedAt,
    completedAt: status === 'completed' || status === 'archived' ? String(task.completedAt || '') : '',
    archivedAt: status === 'archived' ? String(task.archivedAt || '') : '',
    briefPath: normalizeTaskBriefPath(task.briefPath),
    docs: normalizeTaskDocs(task.docs),
    roadmapSummary: normalizeTaskRoadmapSummary(task.roadmapSummary),
    ...(task.lastDossierRefresh &&
    typeof task.lastDossierRefresh === 'object' &&
    !Array.isArray(task.lastDossierRefresh)
      ? {
          lastDossierRefresh: {
            ...task.lastDossierRefresh,
            ...(normalizeDossierConflictDetail(task.lastDossierRefresh.conflictDetail)
              ? {
                  conflictDetail: normalizeDossierConflictDetail(
                    task.lastDossierRefresh.conflictDetail,
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(task.lastDossierAutoSync &&
    typeof task.lastDossierAutoSync === 'object' &&
    !Array.isArray(task.lastDossierAutoSync)
      ? { lastDossierAutoSync: { ...task.lastDossierAutoSync } }
      : {}),
    ...(typeof task.lastDossierAutoTriggerAt === 'string' && task.lastDossierAutoTriggerAt
      ? { lastDossierAutoTriggerAt: task.lastDossierAutoTriggerAt }
      : {}),
    ...(typeof task.lastManualOrCoordWriteAt === 'string' && task.lastManualOrCoordWriteAt
      ? { lastManualOrCoordWriteAt: task.lastManualOrCoordWriteAt }
      : {}),
    ...(typeof task.lastCoordinatorSyncedAt === 'string' && task.lastCoordinatorSyncedAt
      ? { lastCoordinatorSyncedAt: task.lastCoordinatorSyncedAt }
      : {}),
    ...(Array.isArray(task.recentEventKeys)
      ? { recentEventKeys: task.recentEventKeys.slice(-DOSSIER_AUTO_TIMELINE_RECENT_KEYS_MAX) }
      : {}),
    ...(ledger.length > 0 ? { dossierWriteLedger: ledger } : {}),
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
  const clonedDocs = Array.isArray(task.docs) ? task.docs.filter((d) => d && typeof d === 'object').map((d) => ({ ...d })) : [];
  const clonedRoadmap =
    task.roadmapSummary && typeof task.roadmapSummary === 'object' && !Array.isArray(task.roadmapSummary)
      ? { ...task.roadmapSummary }
      : null;
  const clonedRefresh =
    task.lastDossierRefresh &&
    typeof task.lastDossierRefresh === 'object' &&
    !Array.isArray(task.lastDossierRefresh)
      ? {
          ...task.lastDossierRefresh,
          ...(normalizeDossierConflictDetail(task.lastDossierRefresh.conflictDetail)
            ? {
                conflictDetail: normalizeDossierConflictDetail(
                  task.lastDossierRefresh.conflictDetail,
                ),
              }
            : {}),
        }
      : undefined;
  const clonedAutoSync =
    task.lastDossierAutoSync &&
    typeof task.lastDossierAutoSync === 'object' &&
    !Array.isArray(task.lastDossierAutoSync)
      ? { ...task.lastDossierAutoSync }
      : undefined;
  const clonedLedger = normalizeDossierWriteLedger(task.dossierWriteLedger);
  const cloned = {
    ...task,
    labels: normalizeTaskLabels(task.labels),
    threadIds: Array.isArray(task.threadIds) ? [...task.threadIds] : [],
    threadLinks: clonedLinks,
    briefPath: normalizeTaskBriefPath(task.briefPath),
    docs: clonedDocs,
    roadmapSummary: clonedRoadmap,
    ...(clonedRefresh !== undefined ? { lastDossierRefresh: clonedRefresh } : {}),
    ...(clonedAutoSync !== undefined ? { lastDossierAutoSync: clonedAutoSync } : {}),
    ...(Array.isArray(task.recentEventKeys)
      ? { recentEventKeys: [...task.recentEventKeys] }
      : {}),
  };
  if (clonedLedger.length > 0) {
    cloned.dossierWriteLedger = clonedLedger;
  } else {
    delete cloned.dossierWriteLedger;
  }
  return cloned;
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

function buildThreadsByTaskKeyIndex(reg, threadOverlayById = null) {
  const byTaskKey = new Map();
  const seenByTaskKey = new Map();
  const addEntry = (taskKey, rawT) => {
    const cleanTaskKey = String(taskKey || '').trim();
    const cleanTid = String(rawT?.threadId || '').trim();
    if (!cleanTaskKey || !cleanTid) return;
    let seen = seenByTaskKey.get(cleanTaskKey);
    if (!seen) {
      seen = new Set();
      seenByTaskKey.set(cleanTaskKey, seen);
    }
    if (seen.has(cleanTid)) return;
    seen.add(cleanTid);
    let list = byTaskKey.get(cleanTaskKey);
    if (!list) {
      list = [];
      byTaskKey.set(cleanTaskKey, list);
    }
    list.push(rawT);
  };
  for (const t of Object.values(reg?.threads || {})) {
    if (!t || typeof t !== 'object') continue;
    const tid = String(t.threadId || '').trim();
    const resolved =
      (tid && threadOverlayById?.get(tid)) || (tid && reg?.threads?.[tid]) || t;
    if (resolved && typeof resolved === 'object') {
      // Bucket by effective post-overlay taskId so overlay unlinks never leak and reassignments keep base traversal order
      const resolvedTaskKey = String(resolved.taskId || '').trim();
      if (resolvedTaskKey) {
        addEntry(resolvedTaskKey, resolved);
      }
    }
  }
  if (threadOverlayById) {
    for (const t of threadOverlayById.values()) {
      if (!t || typeof t !== 'object') continue;
      const tkKey = String(t.taskId || '').trim();
      if (!tkKey) continue;
      const tid = String(t.threadId || '').trim();
      const resolved =
        (tid && threadOverlayById.get(tid)) || (tid && reg?.threads?.[tid]) || null;
      if (resolved && typeof resolved === 'object') {
        const resolvedTaskKey = String(resolved.taskId || '').trim();
        if (resolvedTaskKey !== tkKey) continue;
        addEntry(resolvedTaskKey, resolved);
      }
    }
  }
  return byTaskKey;
}

function collectTaskLinkedThreads(reg, task, threadOverlayById = null, threadsByTaskKey = null) {
  const scopeKey = normalizeTaskScopeKey(task.workspaceKey);
  const links = task.threadLinks && typeof task.threadLinks === 'object' ? task.threadLinks : {};
  const ordered = [];
  const seen = new Set();

  const pushResolved = (cleanTid, rawT) => {
    if (!cleanTid || seen.has(cleanTid)) return;
    if (links[cleanTid]?.state === 'unlinked') return;
    if (!rawT || typeof rawT !== 'object' || isTaskDossierRefreshThread(rawT)) return;
    if (rawT.workspaceKey && scopeKey && !isSameTaskScopeKey(rawT.workspaceKey, scopeKey)) return;
    const rawTaskId = String(rawT.taskId || '').trim();
    if ((rawTaskId && rawTaskId !== task.taskKey) || (!rawTaskId && rawT.taskLinkUpdatedAt)) return;
    seen.add(cleanTid);
    ordered.push(rawT);
  };

  const tryPush = (tid) => {
    const cleanTid = String(tid || '').trim();
    if (!cleanTid || seen.has(cleanTid)) return;
    const rawT = threadOverlayById?.get(cleanTid) || reg?.threads?.[cleanTid] || null;
    pushResolved(cleanTid, rawT);
  };

  for (const tid of Array.isArray(task.threadIds) ? task.threadIds : []) {
    tryPush(tid);
  }
  if (threadsByTaskKey && typeof threadsByTaskKey.get === 'function') {
    const indexed = threadsByTaskKey.get(task.taskKey);
    if (Array.isArray(indexed)) {
      for (const rawT of indexed) {
        pushResolved(String(rawT?.threadId || '').trim(), rawT);
      }
    }
    return ordered;
  }
  for (const t of Object.values(reg?.threads || {})) {
    if (!t || typeof t !== 'object') continue;
    const tid = String(t.threadId || '').trim();
    const resolved = (tid && threadOverlayById?.get(tid)) || t;
    if (String(resolved.taskId || '').trim() === task.taskKey) {
      pushResolved(tid, resolved);
    }
  }
  if (threadOverlayById) {
    for (const t of threadOverlayById.values()) {
      if (t && String(t.taskId || '').trim() === task.taskKey) {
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
    } else if (
      th.bucket === 'waiting' ||
      ((Boolean(th.codex?.abnormalExit) || Boolean(th.claude?.abnormalExit)) && !th.canceledAt)
    ) {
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

function resolveBaseDirFromTasksReg(reg, scopeKey = '', explicitBaseDir = '') {
  const cleanExplicit = String(explicitBaseDir || '').trim();
  if (cleanExplicit && !cleanExplicit.startsWith('project:') && !cleanExplicit.startsWith('conv:')) {
    return parseStrictWorkspaceInput(cleanExplicit) || cleanExplicit;
  }
  const normScope = normalizeTaskScopeKey(scopeKey);
  const coords =
    reg?.coordinators && typeof reg.coordinators === 'object' ? Object.values(reg.coordinators) : [];
  for (const c of coords) {
    if (!c || typeof c !== 'object') continue;
    if (normScope && c.key && !isSameTaskScopeKey(c.key, normScope)) continue;
    const cand = String(c.repoRoot || c.workspacePath || '').trim();
    if (cand && !cand.startsWith('project:') && !cand.startsWith('conv:')) {
      return parseStrictWorkspaceInput(cand) || cand;
    }
  }
  if (normScope && isFilesystemPathKey(normScope)) {
    return parseStrictWorkspaceInput(normScope) || normScope;
  }
  return '';
}

function resolveLiveTaskRoadmapSummaryFromDisk(
  task,
  reg,
  { scopeKey = '', baseDir = '', stateDir = '', currentSummary = null } = {},
) {
  if (!task || typeof task !== 'object' || !task.taskKey) return currentSummary;
  const effScope = normalizeTaskScopeKey(scopeKey || task.workspaceKey || '');
  const effBase = resolveBaseDirFromTasksReg(reg, effScope, baseDir);
  const effState = String(stateDir || '').trim();
  if (!effBase && !effState) {
    return syncLiveTaskRoadmapFallbackCache(effScope, task.taskKey, currentSummary);
  }
  try {
    const loc = resolveTaskDossierLocation({
      task,
      baseDir: effBase,
      scopeKey: effScope,
      stateDir: effState,
    });
    if (!loc || !loc.exists) {
      return syncLiveTaskRoadmapFallbackCache(effScope, task.taskKey, currentSummary);
    }
    const parsed = readAndParseTodoDocCached(loc.absPath, {
      maxBytes: TASK_DOSSIER_MAX_BYTES,
      fallbackTitle: task.title || '',
    });
    if (!parsed || !parsed.exists || parsed.tooLarge) {
      return syncLiveTaskRoadmapFallbackCache(effScope, task.taskKey, currentSummary);
    }
    const normalized = normalizeTaskRoadmapSummary(parsed.roadmapSummary);
    setLiveTaskRoadmapCache(effScope, task.taskKey, normalized);
    return normalized;
  } catch {
    return syncLiveTaskRoadmapFallbackCache(effScope, task.taskKey, currentSummary);
  }
}

export function buildCompactTaskSummary(task, reg, { threadOverlayById = null, threadsByTaskKey = null, scopeSeqCache = null, decorateThread = null, hasPendingCleanupWorktree = null, summaryMaxLen = TASK_COMPACT_SUMMARY_MAX_LEN, baseDir = '', stateDir = '', resolveDiskRoadmapSummary = false, useLiveRoadmapCache = false } = {}) {
  const localId = getTaskDisplayId(task);
  const rawLinked = collectTaskLinkedThreads(reg, task, threadOverlayById, threadsByTaskKey);
  const linked =
    typeof decorateThread === 'function'
      ? rawLinked.map((th) => (scopeSeqCache ? decorateThread(th, reg, scopeSeqCache) : decorateThread(th, reg)))
      : rawLinked;
  const counts = computeTaskThreadCounts(linked, { hasPendingCleanupWorktree });
  const rawSummary = String(task.summary || '').trim();
  const compactSummary =
    summaryMaxLen > 0 && rawSummary.length > summaryMaxLen
      ? `${rawSummary.slice(0, Math.max(1, summaryMaxLen - 3))}...`
      : rawSummary;
  const docs = normalizeTaskDocs(task.docs).map((d) => ({ ...d }));
  let roadmapSummary;
  if (resolveDiskRoadmapSummary) {
    roadmapSummary = resolveLiveTaskRoadmapSummaryFromDisk(task, reg, {
      scopeKey: task.workspaceKey,
      baseDir,
      stateDir,
      currentSummary: normalizeTaskRoadmapSummary(task.roadmapSummary),
    });
  } else if (useLiveRoadmapCache) {
    const cachedRm = getLiveTaskRoadmapCache(task.workspaceKey, task.taskKey);
    roadmapSummary = cachedRm !== undefined ? cachedRm : normalizeTaskRoadmapSummary(task.roadmapSummary);
  } else {
    roadmapSummary = normalizeTaskRoadmapSummary(task.roadmapSummary);
  }
  const rawRefresh =
    task.lastDossierRefresh &&
    typeof task.lastDossierRefresh === 'object' &&
    !Array.isArray(task.lastDossierRefresh)
      ? task.lastDossierRefresh
      : null;
  const isPendingReview =
    String(rawRefresh?.status || '').trim() === 'pending_review' &&
    !String(rawRefresh?.dismissedAt || '').trim();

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
    labels: normalizeTaskLabels(task.labels),
    summary: compactSummary,
    briefPath: normalizeTaskBriefPath(task.briefPath),
    docs,
    roadmapSummary,
    ...(isPendingReview
      ? {
          dossierPendingReview: {
            status: 'pending_review',
            candidateSha256: String(rawRefresh.candidateSha256 || ''),
            baseSha256: String(rawRefresh.baseSha256 || ''),
            triggerSource: normalizeDossierTriggerSource(rawRefresh.triggerSource),
            generatedAt: String(rawRefresh.generatedAt || rawRefresh.finishedAt || ''),
            threadId: String(rawRefresh.threadId || ''),
          },
        }
      : {}),
    threadIds: linked.map((th) => th.threadId),
    createdAt: task.createdAt || '',
    updatedAt: task.updatedAt || '',
    statusUpdatedAt: task.statusUpdatedAt || task.updatedAt || '',
    completedAt: task.completedAt || '',
    ...(task.archivedAt ? { archivedAt: task.archivedAt } : {}),
    counts,
  };
}

export function computeTasksDigest(tasks, archivedTasksCount = 0) {
  const list = Array.isArray(tasks) ? tasks : [];
  const archCount = Number(archivedTasksCount) || 0;
  if (list.length === 0 && archCount === 0) return '0:0:empty';
  const sorted = [...list].sort((a, b) => String(a.taskKey || '').localeCompare(String(b.taskKey || '')));
  const hash = createHash('sha1');
  hash.update(`arch:${archCount}\n`);
  for (const t of sorted) {
    const c = t.counts || {};
    const docsSig = Array.isArray(t.docs)
      ? t.docs.map((d) => `${d.id || ''}:${d.kind || ''}:${d.target || ''}:${d.label || ''}`).join('|')
      : '';
    const rm = t.roadmapSummary && typeof t.roadmapSummary === 'object' ? t.roadmapSummary : null;
    const roadmapSig = rm ? `${rm.done || 0}/${rm.total || 0}:${rm.nextTodo || ''}` : '';
    const pr =
      t.dossierPendingReview && typeof t.dossierPendingReview === 'object'
        ? t.dossierPendingReview
        : t.lastDossierRefresh?.status === 'pending_review' && !t.lastDossierRefresh?.dismissedAt
          ? t.lastDossierRefresh
          : null;
    const pendingReviewSig =
      pr && pr.status === 'pending_review'
        ? `pending_review:${pr.candidateSha256 || ''}:${pr.baseSha256 || ''}:${pr.triggerSource || ''}`
        : '';
    const labelsSig = normalizeTaskLabels(t.labels).join('\x1f');
    hash.update(
      [
        t.taskKey || '',
        t.localId || '',
        t.title || '',
        t.status || '',
        t.issueRef || '',
        labelsSig,
        t.summary || '',
        t.briefPath || '',
        docsSig,
        roadmapSig,
        pendingReviewSig,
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
 * Compute a deterministic fingerprint across all archived tasks in a scope so
 * in-place metadata edits (title, summary, issueRef, labels, dossier, status, updatedAt)
 * invalidate client caches even when `archivedTasksCount` stays unchanged.
 *
 * @param {object[]} [archivedTasks]
 * @returns {string}
 */
export function computeArchivedTasksDigest(archivedTasks = []) {
  const list = Array.isArray(archivedTasks) ? archivedTasks : [];
  const sorted = list
    .filter((t) => t && typeof t === 'object')
    .sort((a, b) => String(a.taskKey || '').localeCompare(String(b.taskKey || '')));
  if (sorted.length === 0) return '0:empty';
  const hash = createHash('sha1');
  for (const t of sorted) {
    const docsSig = Array.isArray(t.docs)
      ? normalizeTaskDocs(t.docs)
          .map((d) => `${d.id || ''}:${d.kind || ''}:${d.target || ''}:${d.label || ''}`)
          .join('|')
      : '';
    const rm = normalizeTaskRoadmapSummary(t.roadmapSummary);
    const roadmapSig = rm
      ? `${rm.done || 0}/${rm.total || 0}:${rm.nextTodo || ''}:${rm.updatedAt || ''}`
      : '';
    const pr =
      t.dossierPendingReview && typeof t.dossierPendingReview === 'object'
        ? t.dossierPendingReview
        : t.lastDossierRefresh?.status === 'pending_review' && !t.lastDossierRefresh?.dismissedAt
          ? t.lastDossierRefresh
          : null;
    const pendingReviewSig =
      pr && pr.status === 'pending_review'
        ? `pending_review:${pr.candidateSha256 || ''}:${pr.baseSha256 || ''}:${pr.triggerSource || ''}`
        : '';
    const labelsSig = normalizeTaskLabels(t.labels).join('\x1f');
    hash.update(
      [
        String(t.taskKey || ''),
        getTaskDisplayId(t) || '',
        normalizeTaskStatus(t.status, 'archived'),
        String(t.title || ''),
        String(t.summary || ''),
        String(t.issueRef || ''),
        labelsSig,
        normalizeTaskBriefPath(t.briefPath),
        docsSig,
        roadmapSig,
        pendingReviewSig,
        String(t.updatedAt || ''),
        String(t.archivedAt || ''),
      ].join('\x00'),
    );
    hash.update('\n');
  }
  return `${sorted.length}:${hash.digest('hex').slice(0, 16)}`;
}

/**
 * Build the slim `/api/state` tasks payload (non-archived lightweight summaries + digest + archived count/digest).
 * @param {object} reg
 * @param {string} scopeKey
 * @param {object[]|null} [threadsOverride]
 * @param {{ decorateThread?: Function, hasPendingCleanupWorktree?: Function }} [opts]
 * @returns {{ tasks: object[], tasksDigest: string, archivedTasksCount: number, archivedTasksDigest: string }}
 */
export function buildStateTasksPayload(reg, scopeKey, threadsOverride = null, opts = {}) {
  if (reg && !reg.tasks && !reg.coordinators && !reg.threads && (reg.reg || reg.scopeKey)) {
    const obj = reg;
    return buildStateTasksPayload(obj.reg, obj.scopeKey, obj.threads || null, obj);
  }
  const normScope = normalizeTaskScopeKey(scopeKey);
  if (!normScope || !reg?.tasks || typeof reg.tasks !== 'object') {
    return {
      tasks: [],
      tasksDigest: '0:0:empty',
      archivedTasksCount: 0,
      archivedTasksDigest: '0:empty',
    };
  }
  let threadOverlayById = null;
  if (Array.isArray(threadsOverride) && threadsOverride.length > 0) {
    threadOverlayById = new Map();
    for (const th of threadsOverride) {
      if (th?.threadId) threadOverlayById.set(th.threadId, th);
    }
  }
  const threadsByTaskKey =
    !threadOverlayById &&
    opts.threadsByTaskKey &&
    typeof opts.threadsByTaskKey.get === 'function'
      ? opts.threadsByTaskKey
      : buildThreadsByTaskKeyIndex(reg, threadOverlayById);
  const scopeSeqCache =
    opts.scopeSeqCache && typeof opts.scopeSeqCache.get === 'function'
      ? opts.scopeSeqCache
      : new Map();
  const precomputedArchived = Number.isInteger(reg?.__archivedTasksCount) ? reg.__archivedTasksCount : null;
  const precomputedArchivedDigest =
    typeof reg?.__archivedTasksDigest === 'string' && reg.__archivedTasksDigest
      ? reg.__archivedTasksDigest
      : null;
  let archivedTasksCount = precomputedArchived !== null ? precomputedArchived : 0;
  const activeSummaries = [];
  const archivedTaskRecords = [];
  const effBaseDir = opts.resolveDiskRoadmapSummary
    ? resolveBaseDirFromTasksReg(reg, normScope, opts.baseDir || '')
    : '';
  const effStateDir = opts.resolveDiskRoadmapSummary ? String(opts.stateDir || '').trim() : '';
  for (const rawTask of Object.values(reg.tasks)) {
    if (!rawTask || typeof rawTask !== 'object' || !isSameTaskScopeKey(rawTask.workspaceKey, normScope)) {
      continue;
    }
    const status = normalizeTaskStatus(rawTask.status, 'active');
    if (status === 'archived') {
      archivedTaskRecords.push(rawTask);
      if (precomputedArchived === null) {
        archivedTasksCount += 1;
      }
      continue;
    }
    activeSummaries.push(
      buildCompactTaskSummary(rawTask, reg, {
        threadOverlayById,
        threadsByTaskKey,
        scopeSeqCache,
        decorateThread: opts.decorateThread,
        hasPendingCleanupWorktree: opts.hasPendingCleanupWorktree,
        summaryMaxLen: TASK_COMPACT_SUMMARY_MAX_LEN,
        baseDir: effBaseDir,
        stateDir: effStateDir,
        resolveDiskRoadmapSummary: Boolean(opts.resolveDiskRoadmapSummary),
        useLiveRoadmapCache: opts.useLiveRoadmapCache !== false,
      }),
    );
  }
  let archivedTasksDigest = precomputedArchivedDigest;
  if (!archivedTasksDigest) {
    if (archivedTasksCount === 0 && archivedTaskRecords.length === 0) {
      archivedTasksDigest = '0:empty';
    } else if (
      archivedTaskRecords.length > 0 &&
      archivedTaskRecords.length === archivedTasksCount
    ) {
      archivedTasksDigest = computeArchivedTasksDigest(archivedTaskRecords);
    } else if (reg?.__db) {
      archivedTasksDigest = computeArchivedTasksDigest(
        queryArchivedTasksForDigestByScope(reg.__db, normScope),
      );
    } else if (archivedTaskRecords.length > 0) {
      archivedTasksDigest = computeArchivedTasksDigest(archivedTaskRecords);
    } else {
      archivedTasksDigest = '0:empty';
    }
  }
  const sorted = sortTaskSummaries(activeSummaries);
  return {
    tasks: sorted,
    tasksDigest: computeTasksDigest(sorted, archivedTasksCount),
    archivedTasksCount,
    archivedTasksDigest,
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
    invokeAgentApiSend = null,
    dispatchThread = null,
    cancelThread = null,
    finalizeTaskDossierRefreshThread = null,
    probeTaskDossierRefreshThread = null,
    probeCoordinatorLiveState = null,
    extractSideThreadRawOutput = null,
    getEffectiveDossierAutoRefreshSettings = null,
    getEffectiveAutoDossierEngineConfig = null,
    isProcessAlive = null,
    formatQuotedCustomInstruction = null,
    resolveAppLocale = () => 'en',
    resolveFastKnownScopeSync = null,
    useSqliteDirect = false,
  } = deps;

  const TODO_ADVANCE_LEADING_SLASH_RE =
    /^(\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?:(?:[ \t]+|\n+)([\s\S]*))?$/;

  // Only block create/append/write/reopen mutations on os.tmpdir() in default host state dir;
  // read, archive, complete, unlink, detach, cancel, dismiss, discard, and delete_todo stay allowed
  // so historical Temp tasks/dossiers can always be cleaned up cleanly.
  const TMPDIR_BLOCKED_MANAGE_TASK_ACTIONS = new Set([
    'create',
    'update',
    'link_thread',
    'update_dossier',
    'attach_doc',
  ]);
  const TMPDIR_BLOCKED_CANONICAL_TASK_ACTIONS = new Set([
    'task_create',
    'task_update',
    'task_reopen',
    'task_link_thread',
  ]);
  const TMPDIR_BLOCKED_DOSSIER_ACTIONS = new Set([
    'init',
    'attach_doc',
    'refresh_by_coordinator',
    'refresh_background',
    'apply_background_refresh',
    'apply_pending_review',
    'toggle_todo',
    'add_todo',
    'edit_todo',
    'reorder_todo',
    'advance_todos',
  ]);

  function assertTaskScopeNotTmpdir(callerLabel, params = {}, scopeCtx = null) {
    assertNotTmpdirWorkspaceInDefaultHostState(
      [
        params?.workspacePath,
        params?.workspaceKey,
        scopeCtx?.workspacePath,
        scopeCtx?.scopeKey,
        scopeCtx?.scopeCoord?.workspacePath,
        scopeCtx?.scopeCoord?.repoRoot,
      ],
      callerLabel,
    );
  }

  function normalizeTodoAdvanceNoteInput(rawNoteInput) {
    if (rawNoteInput === undefined || rawNoteInput === null) return '';
    if (typeof rawNoteInput !== 'string') {
      throw buildDossierError('Invalid `note`: expected a string.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (rawNoteInput.length > TASK_TODO_ADVANCE_NOTE_MAX_LEN * 4) {
      throw buildDossierError(
        `Note must not exceed ${TASK_TODO_ADVANCE_NOTE_MAX_LEN} characters.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }
    const normNote = normalizeEol(rawNoteInput)
      .replace(/\t/g, ' ')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .replace(/\u00b7+/g, '-')
      .trim();
    if (normNote.length > TASK_TODO_ADVANCE_NOTE_MAX_LEN) {
      throw buildDossierError(
        `Note must not exceed ${TASK_TODO_ADVANCE_NOTE_MAX_LEN} characters.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }
    return normNote;
  }

  function splitLeadingSlashCommandFromNote(cleanNote = '') {
    const text = String(cleanNote || '').trim();
    if (!text || !text.startsWith('/')) {
      return { leadingCommand: '', remainingNote: text };
    }
    const match = TODO_ADVANCE_LEADING_SLASH_RE.exec(text);
    if (!match) {
      return { leadingCommand: '', remainingNote: text };
    }
    return {
      leadingCommand: match[1],
      remainingNote: String(match[2] || '').trim(),
    };
  }

  const quoteCustomNote =
    typeof formatQuotedCustomInstruction === 'function'
      ? formatQuotedCustomInstruction
      : (raw) => {
          const cleaned = String(raw ?? '')
            .replace(/\u0000/g, '')
            .replace(/\r\n/g, '\n')
            .replace(/\r/g, '\n')
            .trim();
          if (!cleaned) return '';
          return cleaned
            .split('\n')
            .map((line) => `  > ${line}`)
            .join('\n');
        };

  const todoAdvanceInFlight = new Set(); // `${getStateDir()}|${scopeKey}|${taskKey}`
  const todoAdvanceRecent = new Map(); // `${getStateDir()}|${scopeKey}|${taskKey}` -> { at, sig }

  function pruneTodoAdvanceRecent(nowMs = Date.now()) {
    for (const [key, entry] of todoAdvanceRecent.entries()) {
      if (!entry || nowMs - Number(entry.at || 0) >= TODO_ADVANCE_COOLDOWN_MS) {
        todoAdvanceRecent.delete(key);
      }
    }
    while (todoAdvanceRecent.size > TODO_ADVANCE_RECENT_MAX) {
      const oldestKey = todoAdvanceRecent.keys().next().value;
      if (oldestKey === undefined) break;
      todoAdvanceRecent.delete(oldestKey);
    }
  }

  function makeDbAuthCtx(db = openStoreDb()) {
    return {
      __isDbScopeContext: true,
      __db: db,
      coordinators: {},
      threads: {},
      tasks: {},
    };
  }

  function loadScopeTasksCtxFromDb(
    db,
    scopeKey,
    { extraThreadIds = [], preloadedCoord = undefined } = {},
  ) {
    const coord =
      preloadedCoord !== undefined ? preloadedCoord : queryCoordinatorByScope(db, scopeKey);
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
    const missingIds = [...wantedIds].filter((tid) => tid && !threadsMap[tid]);
    if (missingIds.length > 0) {
      const batched = queryThreadsByIds(db, missingIds, { includeTaskPrompt: false });
      for (const th of batched) {
        if (th?.threadId) threadsMap[th.threadId] = th;
      }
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

  function buildSingleTaskFormatCtxFromDb(
    db,
    task,
    extraThreads = [],
    { preloadedCoord = undefined } = {},
  ) {
    const threadsMap = {};
    for (const th of extraThreads) {
      if (th?.threadId) threadsMap[th.threadId] = th;
    }
    const missingIds = (Array.isArray(task?.threadIds) ? task.threadIds : []).filter(
      (tid) => tid && !threadsMap[tid],
    );
    if (missingIds.length > 0) {
      const batched = queryThreadsByIds(db, missingIds, { includeTaskPrompt: false });
      for (const th of batched) {
        if (th?.threadId) threadsMap[th.threadId] = th;
      }
    }
    const coord =
      preloadedCoord !== undefined
        ? preloadedCoord
        : task?.workspaceKey
          ? queryCoordinatorByScope(db, task.workspaceKey)
          : null;
    return {
      __isDbScopeContext: true,
      __db: db,
      coordinators: coord ? { [coord.key]: coord } : {},
      tasks: task?.taskKey ? { [task.taskKey]: task } : {},
      threads: threadsMap,
    };
  }

  async function resolveTaskScope(
    params = {},
    actionLabel = 'task operation',
    { reg = null, preferFastScope = false } = {},
  ) {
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

    const coordByConvCache = new Map();
    const threadByConvCache = new Map();
    const lookupCoordByConvCached = (cid) => {
      if (!cid || !isDbCtx) return null;
      if (!coordByConvCache.has(cid)) {
        coordByConvCache.set(cid, queryCoordinatorByConversationId(db, cid) || null);
      }
      return coordByConvCache.get(cid);
    };
    const lookupThreadByConvCached = (cid) => {
      if (!cid || !isDbCtx) return null;
      if (!threadByConvCache.has(cid)) {
        threadByConvCache.set(cid, queryThreadByConversationId(db, cid, { includeTaskPrompt: false }) || null);
      }
      return threadByConvCache.get(cid);
    };

    const isKnownCoordConv = (cid) =>
      Boolean(
        cid &&
          (isDbCtx
            ? lookupCoordByConvCached(cid)
            : Object.values(activeReg.coordinators || {}).some((c) => c?.conversationId === cid)),
      );
    const isKnownWorkerConv = (cid) =>
      Boolean(
        cid &&
          (isDbCtx
            ? lookupThreadByConvCached(cid)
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

    let resolvedScope = null;
    if (
      preferFastScope &&
      typeof resolveFastKnownScopeSync === 'function' &&
      (rawWsPath || rawWsKey || rawCoordId || rawConvId || rawProjId)
    ) {
      try {
        resolvedScope = resolveFastKnownScopeSync({
          workspacePath: rawWsPath,
          workspaceKey: normRawWsKey || rawWsKey,
          conversationId: rawConvId || rawCoordId,
          coordinatorId: rawCoordId,
          projectId: rawProjId,
          reg: activeReg,
        });
      } catch {
        resolvedScope = null;
      }
    }
    if (!resolvedScope) {
      resolvedScope =
        rawWsPath || rawCoordId || rawConvId || rawProjId
          ? await resolveProjectScope({
              workspacePath: rawWsPath,
              conversationId: rawConvId || rawCoordId,
              coordinatorId: rawCoordId,
              projectId: rawProjId,
              reg: activeReg,
            })
          : { scopeKey: '', scopeKind: '', baseDir: '', projectId: '' };
      if (
        normRawWsKey &&
        resolvedScope?.scopeKey &&
        !isSameTaskScopeKey(normRawWsKey, resolvedScope.scopeKey) &&
        !lookupCoordinatorForScope(activeReg, { scopeKey: resolvedScope.scopeKey }) &&
        typeof resolveFastKnownScopeSync === 'function'
      ) {
        try {
          const verifiedByKey = resolveFastKnownScopeSync({
            workspacePath: rawWsPath,
            workspaceKey: normRawWsKey,
            conversationId: rawConvId || rawCoordId,
            coordinatorId: rawCoordId,
            projectId: rawProjId,
            reg: activeReg,
          });
          if (verifiedByKey?.scopeKey && isSameTaskScopeKey(verifiedByKey.scopeKey, normRawWsKey)) {
            resolvedScope = verifiedByKey;
          }
        } catch {
          // Preserve strict resolvedScope mismatch so fail-closed 403 check below runs
        }
      }
    }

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
        ? lookupCoordByConvCached(cid)?.coordinator || null
        : Object.values(activeReg.coordinators || {}).find((c) => c && c.conversationId === cid);
      if (coordMatch?.key && !isSameTaskScopeKey(coordMatch.key, effectiveScopeKey)) {
        throw new Error(
          `Cross-project access denied: coordinator "${cid}" belongs to a different project scope than "${effectiveScopeKey}".`,
        );
      }
      const threadMatch = isDbCtx
        ? lookupThreadByConvCached(cid)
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
      scopeCoord: scopeCoord || null,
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

  function formatFullTaskResult(
    task,
    reg,
    {
      includeThreads = false,
      threadsByTaskKey = null,
      scopeSeqCache = null,
      baseDir = '',
      stateDir = '',
      resolveDiskRoadmapSummary = false,
    } = {},
  ) {
    const effStateDir =
      stateDir || (typeof getStateDir === 'function' ? (() => { try { return getStateDir(); } catch { return ''; } })() : '');
    const summary = buildCompactTaskSummary(task, reg, {
      threadsByTaskKey,
      scopeSeqCache,
      decorateThread: decorateThreadRecord,
      hasPendingCleanupWorktree,
      summaryMaxLen: 0,
      baseDir,
      stateDir: effStateDir,
      resolveDiskRoadmapSummary: Boolean(resolveDiskRoadmapSummary),
    });
    if (includeThreads) {
      const linked = collectTaskLinkedThreads(reg, task, null, threadsByTaskKey).map((th) =>
        toCompactThreadRecord(
          scopeSeqCache ? decorateThreadRecord(th, reg, scopeSeqCache) : decorateThreadRecord(th, reg),
        ),
      );
      summary.threads = linked;
    }
    return summary;
  }

  function mutateCreateTask({ scopeCtx, title, summary, issueRef, labels, status, resolvedThreadIds }) {
    const cleanTitle = sanitizeTaskTitle(title, { required: true });
    const cleanSummary = sanitizeTaskSummary(summary, TASK_SUMMARY_MAX_LEN);
    const cleanIssueRef = sanitizeTaskIssueRef(issueRef);
    const cleanLabels = labels !== undefined ? sanitizeTaskLabels(labels) : [];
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
          if (isTaskDossierRefreshThread(freshT)) {
            throw buildDossierError(
              `Thread "${getThreadDisplayId(freshT) || freshT.threadId}" is an internal background task dossier refresh session and cannot be linked to a task.`,
              { code: 'invalid_request', statusCode: 400 },
            );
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
              labels: cleanLabels,
              summary: cleanSummary,
              threadIds: [],
              threadLinks: {},
              createdAt: monotoneNow,
              updatedAt: monotoneNow,
              statusUpdatedAt: monotoneNow,
              completedAt: '',
              archivedAt: '',
              briefPath: '',
              docs: [],
              roadmapSummary: null,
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
        if (isTaskDossierRefreshThread(freshT)) {
          throw buildDossierError(
            `Thread "${getThreadDisplayId(freshT) || freshT.threadId}" is an internal background task dossier refresh session and cannot be linked to a task.`,
            { code: 'invalid_request', statusCode: 400 },
          );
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
        labels: cleanLabels,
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
    labels,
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
    const hasLabels = labels !== undefined;
    const hasStatus = forceReopen || (status !== undefined && status !== null && status !== '');
    if (!hasTitle && !hasSummary && !hasIssueRef && !hasLabels && !hasStatus) {
      throw new Error(
        'Provide at least one field to update (`title`, `summary`, `issueRef`, `labels`, or `status`).',
      );
    }

    const nextTitle = hasTitle ? sanitizeTaskTitle(title, { required: true }) : undefined;
    const nextSummary = hasSummary ? sanitizeTaskSummary(summary, TASK_SUMMARY_MAX_LEN) : undefined;
    const nextIssueRef = hasIssueRef ? sanitizeTaskIssueRef(issueRef) : undefined;
    const nextLabels = hasLabels ? sanitizeTaskLabels(labels) : undefined;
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
      const txResult = runInWriteTransaction(db, (txDb) => {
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
        if (hasLabels) existing.labels = nextLabels;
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
          savedTask,
          task: formatFullTaskResult(savedTask, fmtCtx),
          ...(remainingActiveThreads !== undefined
            ? {
                remainingActiveThreads,
                remainingActiveCount: remainingActiveThreads.length,
              }
            : {}),
        };
      });

      const { savedTask, ...publicResult } = txResult;
      const finalStatus = normalizeTaskStatus(savedTask?.status, 'active');
      const didComplete = savedTask && txResult.previousStatus !== 'completed' && finalStatus === 'completed';
      const didReopen =
        savedTask &&
        finalStatus === 'active' &&
        (txResult.previousStatus === 'completed' ||
          txResult.previousStatus === 'archived' ||
          (forceReopen && txResult.previousStatus !== 'active'));
      if (didComplete || didReopen) {
        try {
          const baseDirForSync = resolveEffectiveBaseDir(scopeCtx);
          const repoRootForSync = scopeCtx.scopeCoord?.repoRoot || baseDirForSync;
          const eventKind = didComplete ? 'task_completed' : 'task_reopened';
          const eventTs = savedTask.statusUpdatedAt || savedTask.updatedAt || new Date().toISOString();
          const syncRes = appendDeterministicDossierTimelineEvent({
            db,
            task: savedTask,
            eventKind,
            eventKey: `${eventKind}:${savedTask.taskKey}:${eventTs}`,
            baseDir: baseDirForSync,
            repoRoot: repoRootForSync,
            scopeKey: scopeCtx.scopeKey,
            autoScaffold: false,
            nowIso: eventTs,
          });
          if (syncRes?.appended && syncRes.task) {
            const scopeActiveThreads = queryActiveThreadsByScope(db, scopeCtx.scopeKey, {
              includeTaskPrompt: false,
            });
            const fmtCtx = buildSingleTaskFormatCtxFromDb(db, syncRes.task, scopeActiveThreads);
            publicResult.task = formatFullTaskResult(syncRes.task, fmtCtx);
          }
        } catch {
          // Non-fatal deterministic dossier timeline sync
        }
      }
      return publicResult;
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
      if (hasLabels) existing.labels = nextLabels;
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
          if (isTaskDossierRefreshThread(freshT)) {
            throw buildDossierError(
              `Thread "${getThreadDisplayId(freshT) || freshT.threadId}" is an internal background task dossier refresh session and cannot be linked to a task.`,
              { code: 'invalid_request', statusCode: 400 },
            );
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
        if (isTaskDossierRefreshThread(freshT)) {
          throw buildDossierError(
            `Thread "${getThreadDisplayId(freshT) || freshT.threadId}" is an internal background task dossier refresh session and cannot be linked to a task.`,
            { code: 'invalid_request', statusCode: 400 },
          );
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

    const threadsByTaskKey = buildThreadsByTaskKeyIndex(reg);
    const scopeSeqCache = new Map();
    const effBaseDir = resolveEffectiveBaseDir(scopeCtx);
    const effStateDir =
      typeof getStateDir === 'function' ? (() => { try { return getStateDir(); } catch { return ''; } })() : '';
    const statePayload = buildStateTasksPayload(reg, scopeCtx.scopeKey, null, {
      decorateThread: decorateThreadRecord,
      hasPendingCleanupWorktree,
      threadsByTaskKey,
      scopeSeqCache,
      baseDir: effBaseDir,
      stateDir: effStateDir,
      resolveDiskRoadmapSummary: true,
    });

    if (rawTaskId) {
      const target = resolveScopedTaskTarget(reg, scopeCtx.scopeKey, rawTaskId, {
        expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
      });
      const item = formatFullTaskResult(target, reg, {
        includeThreads,
        threadsByTaskKey,
        scopeSeqCache,
        baseDir: effBaseDir,
        stateDir: effStateDir,
        resolveDiskRoadmapSummary: true,
      });
      return {
        ok: true,
        scopeKey: scopeCtx.scopeKey,
        projectId: scopeCtx.projectId,
        task: item,
        tasks: [item],
        total: 1,
        archivedTasksCount: statePayload.archivedTasksCount,
        archivedTasksDigest: statePayload.archivedTasksDigest,
        tasksDigest: statePayload.tasksDigest,
      };
    }

    const rawLabelFilter = String(params.label || '').trim().toLowerCase();
    const rawQueryFilter = String(params.query || '').trim().toLowerCase();
    const items = [];
    for (const rawTask of Object.values(reg.tasks || {})) {
      if (!rawTask || typeof rawTask !== 'object' || !isSameTaskScopeKey(rawTask.workspaceKey, scopeCtx.scopeKey)) {
        continue;
      }
      const status = normalizeTaskStatus(rawTask.status, 'active');
      if (!includeArchived && status === 'archived') continue;
      if (rawStatus && rawStatus !== 'all' && status !== rawStatus) continue;
      const formatted = formatFullTaskResult(rawTask, reg, {
        includeThreads,
        threadsByTaskKey,
        scopeSeqCache,
        baseDir: effBaseDir,
        stateDir: effStateDir,
        resolveDiskRoadmapSummary: true,
      });
      if (rawLabelFilter) {
        const hasLabel = formatted.labels.some((l) => l.toLowerCase() === rawLabelFilter);
        if (!hasLabel) continue;
      }
      if (rawQueryFilter) {
        const hay = [
          formatted.localId,
          formatted.taskKey,
          formatted.title,
          formatted.summary,
          formatted.issueRef,
          ...formatted.labels,
        ]
          .join('\n')
          .toLowerCase();
        if (!hay.includes(rawQueryFilter)) continue;
      }
      items.push(formatted);
    }
    const sorted = sortTaskSummaries(items);

    return {
      ok: true,
      scopeKey: scopeCtx.scopeKey,
      projectId: scopeCtx.projectId,
      tasks: sorted,
      total: sorted.length,
      archivedTasksCount: statePayload.archivedTasksCount,
      archivedTasksDigest: statePayload.archivedTasksDigest,
      tasksDigest: statePayload.tasksDigest,
    };
  }

  async function listTasksForScope(params = {}) {
    const rawStatus = String(params.status || '').trim().toLowerCase();
    if (rawStatus && rawStatus !== 'all' && !TASK_STATUSES.has(rawStatus)) {
      throw new Error(
        `Invalid task status filter "${params.status}". Expected active, blocked, completed, archived, or all.`,
      );
    }
    const rawTaskId = String(params.taskId || '').trim();
    const scopeCtx = await resolveTaskScope(params, 'list tasks', { preferFastScope: true });
    if (useSqliteDirect && rawTaskId) {
      const db = scopeCtx.reg?.__db || openStoreDb();
      const target = resolveScopedTaskInDb(db, scopeCtx.scopeKey, rawTaskId, {
        expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
      });
      const includeThreads =
        params.includeThreads !== undefined &&
        params.includeThreads !== null &&
        params.includeThreads !== ''
          ? parseBooleanParam(params.includeThreads, true)
          : true;
      const singleCtx = buildSingleTaskFormatCtxFromDb(db, target, [], {
        preloadedCoord: scopeCtx.scopeCoord,
      });
      const archivedForDigest = queryArchivedTasksForDigestByScope(db, scopeCtx.scopeKey);
      const archivedTasksCount = archivedForDigest.length;
      const archivedTasksDigest = computeArchivedTasksDigest(archivedForDigest);
      const singleStateDir =
        typeof getStateDir === 'function'
          ? (() => {
              try {
                return String(getStateDir() || '');
              } catch {
                return '';
              }
            })()
          : '';
      const item = formatFullTaskResult(target, singleCtx, {
        includeThreads,
        baseDir: resolveEffectiveBaseDir(scopeCtx),
        stateDir: singleStateDir,
        resolveDiskRoadmapSummary: true,
      });
      // Exclude archived task from active digest list so slot 0 tracks only non-archived items.
      const digestItems = item.status === 'archived' ? [] : [item];
      return {
        ok: true,
        scopeKey: scopeCtx.scopeKey,
        projectId: scopeCtx.projectId,
        task: item,
        tasks: [item],
        total: 1,
        archivedTasksCount,
        archivedTasksDigest,
        tasksDigest: computeTasksDigest(digestItems, archivedTasksCount),
      };
    }
    const regForList = useSqliteDirect
      ? loadScopeTasksCtxFromDb(scopeCtx.reg?.__db || openStoreDb(), scopeCtx.scopeKey, {
          preloadedCoord: scopeCtx.scopeCoord,
        })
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
        ...(params.labels !== undefined ? { labels: params.labels } : {}),
        status: params.status,
        resolvedThreadIds: resolvedThreads.map((t) => t.threadId),
      });
    }

    if (canonicalAction === 'task_update') {
      const updRes = mutateUpdateTask({
        scopeCtx,
        taskId: params.taskId,
        title: params.title,
        summary: params.summary,
        issueRef: params.issueRef,
        ...(params.labels !== undefined ? { labels: params.labels } : {}),
        status: params.status,
      });
      if (updRes?.previousStatus !== 'completed' && updRes?.task?.status === 'completed') {
        await maybeScheduleAutoDossierRefresh({
          scopeKey: scopeCtx.scopeKey,
          taskKey: updRes.task.taskKey,
          reason: 'task_completed',
        }).catch(() => {});
      }
      return updRes;
    }

    if (canonicalAction === 'task_complete') {
      const compRes = mutateUpdateTask({
        scopeCtx,
        taskId: params.taskId,
        ...(params.summary !== undefined ? { summary: params.summary } : {}),
        status: 'completed',
      });
      if (compRes?.task?.taskKey) {
        await maybeScheduleAutoDossierRefresh({
          scopeKey: scopeCtx.scopeKey,
          taskKey: compRes.task.taskKey,
          reason: 'task_completed',
        }).catch(() => {});
      }
      return compRes;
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

  function resolveEffectiveBaseDir(scopeCtx) {
    if (!scopeCtx) return '';
    const scopeKey = String(scopeCtx.scopeKey || '').trim();
    const coordBase = scopeCtx.scopeCoord?.repoRoot || scopeCtx.scopeCoord?.workspacePath || '';
    if (scopeKey.startsWith('project:') || scopeKey.startsWith('conv:')) {
      const cleanCoord = String(coordBase || '').trim();
      if (!cleanCoord || cleanCoord.startsWith('project:') || cleanCoord.startsWith('conv:')) {
        return '';
      }
      return parseStrictWorkspaceInput(cleanCoord) || cleanCoord;
    }
    const candidate =
      coordBase ||
      (isFilesystemPathKey(scopeKey) ? scopeKey : '') ||
      scopeCtx.workspacePath;
    const clean = String(candidate || '').trim();
    if (!clean || clean.startsWith('project:') || clean.startsWith('conv:')) return '';
    return parseStrictWorkspaceInput(clean) || clean;
  }

  function assertCoordinatorMatchForMutation(db, scopeCtx, actionLabel = 'task mutation') {
    const authCtx = makeDbAuthCtx(db);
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
      if (queryThreadByConversationId(db, registeredCoordId, { includeTaskPrompt: false })) {
        throw new Error(
          `Conversation "${registeredCoordId}" is a worker thread session and cannot authorize ${actionLabel} (fail-closed).`,
        );
      }
    }
  }

  function resolveThreadDisplayRefForTimeline(db, scopeKey, rawThreadRef) {
    const raw = String(rawThreadRef || '').trim();
    if (!raw) return '';
    const localMatch = /^thr-0*(\d+)$/i.exec(raw);
    if (localMatch) {
      const n = Number(localMatch[1]);
      if (Number.isInteger(n) && n > 0) {
        const padded = `thr-${String(n).padStart(3, '0')}`;
        const hit = queryThreadByLocalIdInScope(db, scopeKey, padded, { includeTaskPrompt: false });
        if (hit) return getThreadDisplayId(hit) || padded;
        return padded;
      }
    }
    const hashMatch = /^#(\d+)$/.exec(raw);
    if (hashMatch) {
      const n = Number(hashMatch[1]);
      if (Number.isInteger(n) && n > 0) {
        return `thr-${String(n).padStart(3, '0')}`;
      }
    }
    const byId =
      queryThreadById(db, raw, { includeTaskPrompt: false }) ||
      queryThreadByConversationId(db, raw, { includeTaskPrompt: false });
    if (byId) {
      if (byId.workspaceKey && !isSameTaskScopeKey(byId.workspaceKey, scopeKey)) {
        throw new Error(
          `Cross-project access denied: thread "${raw}" belongs to a different project scope than "${scopeKey}".`,
        );
      }
      return getThreadDisplayId(byId) || byId.localId || byId.threadId;
    }
    return sanitizeSingleLineTaskText(raw, 64);
  }

  function buildBackgroundRefreshPayload(db, task, dossierBlock = null, scopeCtx = null) {
    const raw = task?.lastDossierRefresh;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const status = String(raw.status || '').trim();
    if (!status) return null;
    const dismissedAt = String(raw.dismissedAt || '').trim();
    if (dismissedAt && status !== 'running') {
      return null;
    }

    let localId = String(raw.localId || '').trim();
    let conversationId = String(raw.conversationId || '').trim();
    let activeTool = String(raw.activeTool || '').trim();
    let toolStepCount = Number(raw.toolStepCount) || 0;
    const threadId = String(raw.threadId || '').trim();

    if (status === 'running' && threadId && db) {
      const liveThread = queryThreadById(db, threadId, { includeTaskPrompt: false });
      if (liveThread) {
        if (!localId) {
          localId = String(getThreadDisplayId(liveThread) || liveThread.localId || '').trim();
        }
        if (!conversationId) {
          conversationId = String(liveThread.conversationId || '').trim();
        }
        activeTool = String(liveThread.activeTool || liveThread.activeToolObj?.name || '').trim();
        toolStepCount = Number(liveThread.toolStepCount) || 0;
      }
    }

    const currentSha256 =
      dossierBlock && typeof dossierBlock.contentSha256 === 'string'
        ? dossierBlock.contentSha256
        : String(raw.currentSha256 || '');
    const baseSha256 = String(raw.baseSha256 || '');
    const candidateSha256 = String(raw.candidateSha256 || '').trim().toLowerCase();
    let conflictSource = String(raw.conflictSource || '').trim();
    if (status === 'conflict') {
      if (!conflictSource && baseSha256 && currentSha256 && baseSha256 !== currentSha256) {
        const evalChain = evaluateDossierHashChain({
          ledger: task?.dossierWriteLedger,
          expectedBaseSha256: baseSha256,
          currentSha256,
        });
        conflictSource = evalChain.conflictSource || 'external_manual';
      } else if (!conflictSource) {
        conflictSource = 'external_manual';
      }
    } else if (status === 'pending_review') {
      if (currentSha256 !== baseSha256) {
        if (!conflictSource || currentSha256 !== String(raw.currentSha256 || '')) {
          const evalChain = evaluateDossierHashChain({
            ledger: task?.dossierWriteLedger,
            expectedBaseSha256: baseSha256,
            currentSha256,
          });
          conflictSource = resolveChainFallbackConflictSource(evalChain);
        }
      } else {
        conflictSource = '';
      }
    } else {
      conflictSource = '';
    }

    let candidateContent;
    if (
      status === 'conflict' &&
      !dismissedAt &&
      Boolean(raw.hasCandidate) &&
      DOSSIER_DRAFT_SHA256_RE.test(candidateSha256)
    ) {
      const effStateDir = typeof getStateDir === 'function' ? String(getStateDir() || '').trim() : '';
      const effScopeKey =
        normalizeTaskScopeKey(scopeCtx?.scopeKey || task?.workspaceKey || '') ||
        String(scopeCtx?.scopeKey || task?.workspaceKey || '').trim();
      let draftRes = {
        exists: false,
        draftMissing: true,
        checksumMismatch: false,
        valid: false,
        content: '',
      };
      if (effStateDir && effScopeKey) {
        draftRes = readTaskDossierPendingDraft({
          stateDir: effStateDir,
          scopeKey: effScopeKey,
          task,
          expectedCandidateSha256: candidateSha256,
        });
      }
      if (draftRes.valid) {
        candidateContent = draftRes.content;
      } else if (
        !draftRes.exists &&
        threadId &&
        db &&
        typeof extractSideThreadRawOutput === 'function'
      ) {
        // Read-only fallback for legacy conflict records created without a staged draft file
        try {
          const sideThread = queryThreadById(db, threadId, { includeTaskPrompt: false });
          const sideValidScope =
            !sideThread?.workspaceKey ||
            !effScopeKey ||
            isSameTaskScopeKey(sideThread.workspaceKey, effScopeKey);
          if (
            sideThread &&
            sideValidScope &&
            isTaskDossierRefreshThread(sideThread) &&
            (!sideThread.dossierRefreshTaskKey || sideThread.dossierRefreshTaskKey === task.taskKey)
          ) {
            const rawOut = extractSideThreadRawOutput(sideThread);
            const expectedMode = String(
              sideThread.dossierRefreshMode ||
                raw.refreshMode ||
                (sideThread.dossierRefreshProtocol === 'delta_v1' ||
                raw.refreshProtocol === 'delta_v1'
                  ? 'delta'
                  : 'full'),
            );
            const refNowIso = String(
              sideThread.dossierRefreshFinishedAt ||
                raw?.finishedAt ||
                sideThread.updatedAt ||
                '',
            ).trim();
            const extracted = extractDossierRefreshOutput(rawOut?.rawText || '', {
              expectedTaskLocalId: getTaskDisplayId(task),
              expectedMode,
              ...(refNowIso ? { nowIso: refNowIso } : {}),
            });
            if (
              extracted.ok &&
              extracted.protocol === 'full_v1' &&
              extracted.sha256 === candidateSha256 &&
              Buffer.byteLength(extracted.content, 'utf8') <= TASK_DOSSIER_MAX_BYTES
            ) {
              candidateContent = extracted.content;
            } else if (extracted.ok && extracted.protocol === 'delta_v1' && !extracted.noOp && extracted.delta) {
              const baseSeq = Number.isInteger(sideThread.dossierBaseLedgerSeq)
                ? sideThread.dossierBaseLedgerSeq
                : null;
              const chain = evaluateDossierHashChain({
                ledger: task?.dossierWriteLedger,
                expectedBaseSha256: baseSha256,
                currentSha256,
                baseLedgerSeq: baseSeq,
              });
              const detached = collectDetachedDocTargetsFromLedger(task?.dossierWriteLedger, {
                task,
              });
              const diskContent = String(dossierBlock?.content || '');
              const mergePreview = applyDossierDeltaToMarkdown({
                currentContent: diskContent,
                delta: extracted.delta,
                chainEval: chain,
                detachedDocTargets: detached,
                task,
                ...(refNowIso ? { nowIso: refNowIso } : {}),
              });
              const resolvedCand = mergePreview.candidateContent || mergePreview.content || '';
              const resolvedSha = mergePreview.candidateSha256 || mergePreview.sha256 || '';
              if (
                resolvedCand &&
                resolvedSha === candidateSha256 &&
                Buffer.byteLength(resolvedCand, 'utf8') <= TASK_DOSSIER_MAX_BYTES
              ) {
                candidateContent = resolvedCand;
              }
            }
          }
        } catch {
          // Gracefully omit candidateContent if historical transcript extraction fails
        }
      }
    }

    const lastSuccessfulRefreshAt = resolveLastSuccessfulRefreshIso(raw);

    return {
      status,
      mode: String(raw.mode || ''),
      threadId,
      localId,
      conversationId,
      engine: getThreadEngineType({ engine: raw.engine, conversationId }),
      model: String(raw.model || ''),
      summary: String(raw.summary || ''),
      triggerSource: normalizeDossierTriggerSource(raw.triggerSource),
      autoReason: String(raw.autoReason || ''),
      startedAt: String(raw.startedAt || ''),
      finishedAt: String(raw.finishedAt || ''),
      generatedAt: String(raw.generatedAt || raw.finishedAt || ''),
      updatedAt: String(raw.updatedAt || raw.finishedAt || ''),
      baseSha256,
      currentSha256,
      candidateSha256,
      appliedAt: String(raw.appliedAt || ''),
      discardedAt: String(raw.discardedAt || ''),
      errorCode: String(raw.errorCode || ''),
      error: String(raw.error || ''),
      conflictSource,
      ...(normalizeDossierConflictDetail(raw.conflictDetail) && status !== 'applied' && status !== 'ok' && status !== 'canceled'
        ? { conflictDetail: normalizeDossierConflictDetail(raw.conflictDetail) }
        : {}),
      activeTool,
      toolStepCount,
      hasCandidate: Boolean(raw.hasCandidate),
      candidateBytes: Number(raw.candidateBytes) || 0,
      candidatePreview: String(raw.candidatePreview || ''),
      ...(typeof candidateContent === 'string' && candidateContent.length > 0
        ? { candidateContent }
        : {}),
      ...(typeof raw.requireReview === 'boolean' ? { requireReview: raw.requireReview } : {}),
      ...(Number(raw.promptBytes) > 0 ? { promptBytes: Number(raw.promptBytes) } : {}),
      ...(Number(raw.rawOutputBytes) > 0 ? { rawOutputBytes: Number(raw.rawOutputBytes) } : {}),
      ...(typeof raw.hasBeginMarker === 'boolean' ? { hasBeginMarker: raw.hasBeginMarker } : {}),
      ...(typeof raw.hasEndMarker === 'boolean' ? { hasEndMarker: raw.hasEndMarker } : {}),
      ...(raw.refreshMode ? { refreshMode: String(raw.refreshMode) } : {}),
      ...(raw.refreshProtocol ? { refreshProtocol: String(raw.refreshProtocol) } : {}),
      ...(raw.rebasedOnLatest ? { rebasedOnLatest: true } : {}),
      ...(typeof raw.fallbackParsed === 'boolean' ? { fallbackParsed: raw.fallbackParsed } : {}),
      ...(lastSuccessfulRefreshAt ? { lastSuccessfulRefreshAt } : {}),
      dismissedAt,
    };
  }

  function buildPendingReviewPayload(scopeCtx, task, dossierBlock = null) {
    const raw = task?.lastDossierRefresh;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (String(raw.status || '').trim() !== 'pending_review') return null;
    if (String(raw.dismissedAt || '').trim()) return null;

    const currentSha256 =
      dossierBlock && typeof dossierBlock.contentSha256 === 'string'
        ? dossierBlock.contentSha256
        : String(raw.currentSha256 || '');
    const baseSha256 = String(raw.baseSha256 || '');
    const candidateSha256 = String(raw.candidateSha256 || '').trim().toLowerCase();
    const staleBase = currentSha256 !== baseSha256;
    let conflictSource = '';
    if (staleBase) {
      if (raw.conflictSource && currentSha256 === String(raw.currentSha256 || '')) {
        conflictSource = String(raw.conflictSource).trim();
      } else {
        const evalChain = evaluateDossierHashChain({
          ledger: task?.dossierWriteLedger,
          expectedBaseSha256: baseSha256,
          currentSha256,
        });
        conflictSource = resolveChainFallbackConflictSource(evalChain);
      }
    }

    const draftRes = readTaskDossierPendingDraft({
      stateDir: typeof getStateDir === 'function' ? getStateDir() : '',
      scopeKey: scopeCtx?.scopeKey || task.workspaceKey || '',
      task,
      expectedCandidateSha256: candidateSha256,
    });

    return {
      status: 'pending_review',
      mode: String(raw.mode || ''),
      triggerSource: normalizeDossierTriggerSource(raw.triggerSource),
      autoReason: String(raw.autoReason || ''),
      threadId: String(raw.threadId || ''),
      localId: String(raw.localId || ''),
      conversationId: String(raw.conversationId || ''),
      engine: getThreadEngineType({ engine: raw.engine, conversationId: raw.conversationId }),
      model: String(raw.model || ''),
      summary: String(raw.summary || ''),
      startedAt: String(raw.startedAt || ''),
      finishedAt: String(raw.finishedAt || ''),
      generatedAt: String(raw.generatedAt || raw.finishedAt || ''),
      updatedAt: String(raw.updatedAt || raw.finishedAt || ''),
      baseSha256,
      candidateSha256,
      currentSha256,
      staleBase,
      conflictSource,
      ...(normalizeDossierConflictDetail(raw.conflictDetail)
        ? { conflictDetail: normalizeDossierConflictDetail(raw.conflictDetail) }
        : {}),
      ...(raw.refreshMode ? { refreshMode: String(raw.refreshMode) } : {}),
      ...(raw.refreshProtocol ? { refreshProtocol: String(raw.refreshProtocol) } : {}),
      ...(raw.rebasedOnLatest ? { rebasedOnLatest: true } : {}),
      draftMissing: !draftRes.valid,
      checksumMismatch: Boolean(draftRes.checksumMismatch),
      candidateBytes: draftRes.valid ? draftRes.byteSize : Number(raw.candidateBytes) || 0,
      candidateContent: draftRes.valid ? draftRes.content : '',
    };
  }

  function syncTaskLastDossierRefreshFromArchivedThread(
    db,
    scopeCtx,
    task,
    archivedSideThread,
    briefPathOverride = '',
  ) {
    const baseDir = resolveEffectiveBaseDir(scopeCtx);
    const effCfg =
      typeof getEffectiveDossierAutoRefreshSettings === 'function'
        ? getEffectiveDossierAutoRefreshSettings(scopeCtx.scopeKey, baseDir)
        : DOSSIER_AUTO_REFRESH_DEFAULTS;
    return healTaskLastDossierRefreshFromArchivedThread({
      db,
      scopeKey: scopeCtx?.scopeKey || '',
      task,
      archivedSideThread,
      briefPathOverride,
      baseDir,
      effCfg,
      extractSideThreadRawOutput,
      getThreadDisplayId,
    });
  }

  function buildTaskDossierPayloadFromDb(
    db,
    scopeCtx,
    task,
    {
      briefPathOverride = '',
      createIfMissing = false,
      section = '',
      includeContent = true,
      timelineLimit = null,
    } = {},
  ) {
    const baseDir = resolveEffectiveBaseDir(scopeCtx);
    const repoRoot = scopeCtx.scopeCoord?.repoRoot || baseDir;
    const normSection = String(section || '').trim().toLowerCase();
    const showContent = includeContent !== false;
    let currentTask = task;
    let dossierBlock = null;
    if (createIfMissing) {
      const initRes = ensureTaskDossierFileInitialized({
        db,
        task: currentTask,
        baseDir,
        repoRoot,
        scopeKey: scopeCtx.scopeKey,
        briefPath: briefPathOverride,
      });
      currentTask = initRes.task;
      dossierBlock = initRes.dossier;
    } else {
      const loc = resolveTaskDossierLocation({
        task: currentTask,
        baseDir,
        scopeKey: scopeCtx.scopeKey,
        briefPathOverride,
      });
      const readRes = loc.exists
        ? readDossierFileCapped(loc.absPath, loc.byteSize)
        : { content: '', truncated: false, byteSize: 0 };
      const effectiveUpdatedAt = loc.exists ? loc.updatedAt : currentTask.updatedAt || '';
      const roadmapSummary = loc.exists
        ? parseDossierRoadmapSummary(readRes.content, effectiveUpdatedAt)
        : normalizeTaskRoadmapSummary(currentTask.roadmapSummary);
      const contentSha256 = loc.exists ? computeDossierContentSha256(readRes.content) : '';
      const parsedTodos = loc.exists
        ? parseTaskDossierTodos(readRes.content)
        : { todos: [], hasTodosSection: false };
      dossierBlock = {
        exists: loc.exists,
        briefPath: currentTask.briefPath || (loc.exists ? loc.defaultBriefPath : ''),
        defaultBriefPath: loc.defaultBriefPath,
        absPath: loc.absPath,
        fileUri: loc.fileUri,
        content: readRes.content,
        contentSha256,
        truncated: readRes.truncated,
        byteSize: readRes.byteSize,
        updatedAt: effectiveUpdatedAt,
        roadmapSummary,
        todos: parsedTodos.todos,
        hasTodosSection: parsedTodos.hasTodosSection,
        docs: normalizeTaskDocs(currentTask.docs),
      };
    }

    const fullDossierContent = String(dossierBlock?.content || '');
    const sectionsMeta = fullDossierContent ? listDossierSectionsMeta(fullDossierContent) : [];
    if (!showContent) {
      dossierBlock = {
        ...dossierBlock,
        content: '',
        contentOmitted: true,
        ...(normSection ? { section: normSection } : {}),
        sections: sectionsMeta,
      };
    } else if (normSection && normSection !== 'full') {
      dossierBlock = {
        ...dossierBlock,
        content: extractDossierSectionSlice(fullDossierContent, normSection),
        section: normSection,
        sections: sectionsMeta,
      };
    }

    const linkedIds = Array.isArray(currentTask.threadIds) ? currentTask.threadIds : [];
    const linkedRawThreads =
      linkedIds.length > 0
        ? queryThreadsByIds(db, linkedIds, { includeTaskPrompt: false }).filter(
            (th) => !isTaskDossierRefreshThread(th),
          )
        : [];
    const singleCtx = buildSingleTaskFormatCtxFromDb(db, currentTask, linkedRawThreads, {
      preloadedCoord: scopeCtx.scopeCoord,
    });
    const decoratedThreads = linkedRawThreads
      .map((th) => decorateThreadRecord(th, singleCtx))
      .filter(Boolean);
    const counts = computeTaskThreadCounts(decoratedThreads, { hasPendingCleanupWorktree });
    const timeline = decoratedThreads
      .map((th) => {
        const c = toCompactThreadRecord(th);
        const summary = c.completionSummary || c.lastSummary || '';
        return {
          threadId: c.threadId,
          localId: c.localId || getThreadDisplayId(c) || c.threadId,
          displayId: c.displayId || c.localId || getThreadDisplayId(c) || c.threadId,
          conversationId: c.conversationId || '',
          projectSeq: c.projectSeq || 0,
          title: c.title || '',
          engine: c.engine || 'antigravity',
          engineCapabilities: c.engineCapabilities || null,
          threadType: c.threadType || '',
          archived: Boolean(c.archived),
          runState: c.runState || '',
          bucket: c.bucket || '',
          waitingReason: c.waitingReason || '',
          summary,
          lastSummary: c.lastSummary || '',
          completionSummary: c.completionSummary || '',
          lastCompletedAt: c.lastCompletedAt || '',
          archivedAt: c.archivedAt || '',
          updatedAt: c.updatedAt || '',
          createdAt: c.createdAt || '',
          branch: c.branch || '',
          worktreePath: c.worktreePath || '',
          git: c.git || null,
        };
      })
      .sort((a, b) => {
        const ta = String(a.lastCompletedAt || a.archivedAt || a.updatedAt || a.createdAt || '');
        const tb = String(b.lastCompletedAt || b.archivedAt || b.updatedAt || b.createdAt || '');
        if (ta !== tb) return tb.localeCompare(ta);
        const sa = parsePositiveSeq(a.projectSeq);
        const sb = parsePositiveSeq(b.projectSeq);
        if (sa !== sb) return sb - sa;
        return String(b.threadId || '').localeCompare(String(a.threadId || ''));
      });

    const formattedTask = formatFullTaskResult(currentTask, singleCtx, { includeThreads: false });
    const rawAutoSync =
      currentTask?.lastDossierAutoSync &&
      typeof currentTask.lastDossierAutoSync === 'object' &&
      !Array.isArray(currentTask.lastDossierAutoSync)
        ? {
            updatedAt: String(currentTask.lastDossierAutoSync.updatedAt || ''),
            eventKind: String(currentTask.lastDossierAutoSync.eventKind || ''),
            eventKey: String(currentTask.lastDossierAutoSync.eventKey || ''),
            threadId: String(currentTask.lastDossierAutoSync.threadId || ''),
            localId: String(currentTask.lastDossierAutoSync.localId || ''),
          }
        : null;
    if (dossierBlock && typeof dossierBlock === 'object') {
      dossierBlock.lastDossierAutoSync = rawAutoSync;
    }
    const backgroundRefresh = buildBackgroundRefreshPayload(db, currentTask, dossierBlock, scopeCtx);
    if (backgroundRefresh && typeof backgroundRefresh === 'object') {
      backgroundRefresh.lastDossierAutoSync = rawAutoSync;
    }
    const pendingReviewRaw = buildPendingReviewPayload(scopeCtx, currentTask, dossierBlock);
    const pendingReview =
      !showContent && pendingReviewRaw
        ? { ...pendingReviewRaw, candidateContent: '' }
        : pendingReviewRaw;
    const finalTimeline =
      Number.isInteger(timelineLimit) && timelineLimit >= 0
        ? timeline.slice(0, timelineLimit)
        : timeline;
    return {
      scopeKey: scopeCtx.scopeKey,
      projectId: scopeCtx.projectId,
      task: formattedTask,
      dossier: dossierBlock,
      timeline: finalTimeline,
      counts,
      backgroundRefresh,
      pendingReview,
      lastDossierAutoSync: rawAutoSync,
    };
  }

  function mutateAttachTaskDoc({
    db,
    scopeCtx,
    taskId,
    docId = '',
    docKind = '',
    label = '',
    target = '',
    path = '',
    url = '',
  }) {
    const cleanTaskId = String(taskId || '').trim();
    if (!cleanTaskId) throw buildDossierError('`taskId` is required.', { code: 'invalid_request', statusCode: 400 });
    const hasExplicitUrlOnly =
      typeof url === 'string' &&
      url.trim().length > 0 &&
      !(typeof target === 'string' && target.trim()) &&
      !(typeof path === 'string' && path.trim());
    const effectiveTarget =
      typeof target === 'string' && target.trim()
        ? target
        : typeof path === 'string' && path.trim()
          ? path
          : typeof url === 'string'
            ? url
            : '';
    if (typeof effectiveTarget !== 'string' || !effectiveTarget.trim()) {
      throw buildDossierError('`target` is required for attach_doc.', { code: 'invalid_request', statusCode: 400 });
    }
    const trimmedTarget = effectiveTarget.trim();
    const rawKind = String(docKind || '').trim().toLowerCase();
    let kind = rawKind;
    if (kind && !VALID_TASK_DOC_KINDS.has(kind)) {
      throw buildDossierError(
        `Invalid docKind "${docKind}". Expected one of: file, doc, plan, spec, reference, memory, dossier, url.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }
    if (!kind) {
      if (hasExplicitUrlOnly || /^https:\/\//i.test(trimmedTarget)) {
        kind = 'url';
      } else if (SCHEME_PREFIX_RE.test(trimmedTarget)) {
        throw buildDossierError('Unsafe or unsupported URL scheme; only https:// URLs or workspace relative paths are allowed.', {
          code: 'invalid_request',
          statusCode: 400,
        });
      } else {
        kind = 'file';
      }
    }

    const baseDir = resolveEffectiveBaseDir(scopeCtx);
    let normalizedTarget = '';
    if (kind === 'url') {
      normalizedTarget = validateTaskDocUrl(trimmedTarget);
    } else {
      if (!baseDir) {
        throw buildDossierError(
          'Workspace file docs require a workspace-bound project; only https:// URLs are allowed in workspace-less projects.',
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      const checked = resolveSafeWorkspaceFilePath(baseDir, trimmedTarget, {
        maxBytes: TASK_DOSSIER_MAX_BYTES,
      });
      normalizedTarget = checked.relPath;
    }

    const fallbackLabel =
      kind === 'url'
        ? normalizedTarget.slice(0, TASK_DOC_LABEL_MAX_LEN)
        : basename(normalizedTarget).slice(0, TASK_DOC_LABEL_MAX_LEN);
    const hasExplicitLabel = typeof label === 'string' && label.trim().length > 0;
    const cleanLabel = hasExplicitLabel
      ? sanitizeSingleLineTaskText(label, TASK_DOC_LABEL_MAX_LEN) || fallbackLabel
      : fallbackLabel;

    let cleanCustomId = '';
    if (typeof docId === 'string' && docId.trim()) {
      const candidateId = docId.trim();
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(candidateId) || ['__proto__', 'constructor', 'prototype'].includes(candidateId)) {
        throw buildDossierError('Invalid docId format.', { code: 'invalid_request', statusCode: 400 });
      }
      cleanCustomId = candidateId;
    }

    const expectedProj = scopeCtx.rawProjId || scopeCtx.projectId;
    const attachResult = runInWriteTransaction(db, (txDb) => {
      assertCoordinatorMatchForMutation(txDb, scopeCtx, 'attach_doc');
      const existing = resolveScopedTaskInDb(txDb, scopeCtx.scopeKey, cleanTaskId, {
        expectedProjectId: expectedProj,
      });
      const nowIso = nextIsoAfter(existing.updatedAt, new Date().toISOString());
      const curDocs = normalizeTaskDocs(existing.docs);
      const dedupKey = normalizeDocDedupKey(kind, normalizedTarget);
      const dupIdx = curDocs.findIndex((d) => normalizeDocDedupKey(d.kind, d.target) === dedupKey);

      let nextDocs = curDocs;
      let docEntry = null;
      let deduplicated = false;
      if (dupIdx >= 0) {
        deduplicated = true;
        docEntry = {
          ...curDocs[dupIdx],
          ...(hasExplicitLabel ? { label: cleanLabel } : {}),
        };
        if (hasExplicitLabel && docEntry.label !== curDocs[dupIdx].label) {
          nextDocs = curDocs.map((d, i) => (i === dupIdx ? docEntry : d));
        }
      } else {
        if (curDocs.length >= TASK_DOCS_MAX_COUNT) {
          throw buildDossierError(
            `Maximum linked documents limit (${TASK_DOCS_MAX_COUNT}) reached for task "${getTaskDisplayId(existing)}".`,
            { code: 'invalid_request', statusCode: 400 },
          );
        }
        const newId = cleanCustomId || buildDeterministicDocId(kind, normalizedTarget);
        docEntry = {
          id: newId,
          kind,
          label: cleanLabel,
          target: normalizedTarget,
          addedAt: nowIso,
        };
        nextDocs = [...curDocs, docEntry];
      }

      const savedTask =
        updateTaskDossierFieldsInDb(txDb, existing.taskKey, {
          docs: nextDocs,
          updatedAt: deduplicated && nextDocs === curDocs ? existing.updatedAt : nowIso,
        }) || existing;
      const fmtCtx = buildSingleTaskFormatCtxFromDb(txDb, savedTask, [], {
        preloadedCoord: scopeCtx.scopeCoord,
      });
      return {
        savedTask,
        task: formatFullTaskResult(savedTask, fmtCtx),
        doc: { ...docEntry },
        deduplicated,
      };
    });

    const { savedTask, ...publicAttachResult } = attachResult;
    if (!publicAttachResult.deduplicated && savedTask?.taskKey) {
      try {
        const repoRootForSync = scopeCtx.scopeCoord?.repoRoot || baseDir;
        const eventTs = savedTask.updatedAt || new Date().toISOString();
        const syncRes = appendDeterministicDossierTimelineEvent({
          db,
          task: savedTask,
          eventKind: 'doc_attached',
          eventKey: `doc_attached:${savedTask.taskKey}:${publicAttachResult.doc.id}:${publicAttachResult.doc.addedAt || eventTs}`,
          docLabel: publicAttachResult.doc.label || publicAttachResult.doc.target,
          docEntry: {
            kind: publicAttachResult.doc.kind,
            label: publicAttachResult.doc.label,
            target: publicAttachResult.doc.target,
          },
          baseDir,
          repoRoot: repoRootForSync,
          scopeKey: scopeCtx.scopeKey,
          autoScaffold: false,
          nowIso: eventTs,
        });
        if (syncRes?.appended && syncRes.task) {
          const fmtCtx = buildSingleTaskFormatCtxFromDb(db, syncRes.task, [], {
            preloadedCoord: scopeCtx.scopeCoord,
          });
          publicAttachResult.task = formatFullTaskResult(syncRes.task, fmtCtx);
        }
      } catch {
        // Non-fatal deterministic dossier timeline sync
      }
    }
    return publicAttachResult;
  }

  function mutateDetachTaskDoc({
    db,
    scopeCtx,
    taskId,
    docId = '',
    docKind = '',
    target = '',
    path = '',
    url = '',
  }) {
    const cleanTaskId = String(taskId || '').trim();
    if (!cleanTaskId) throw buildDossierError('`taskId` is required.', { code: 'invalid_request', statusCode: 400 });
    const cleanDocId = String(docId || '').trim();
    const rawTarget = String(target || path || url || '').trim();
    if (!cleanDocId && !rawTarget) {
      throw buildDossierError('`docId` or `target` is required for detach_doc.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    const filterKind = String(docKind || '').trim().toLowerCase();
    const normTarget = rawTarget
      ? /^https:\/\//i.test(rawTarget)
        ? rawTarget
        : normalizeTaskBriefPath(rawTarget) || rawTarget
      : '';

    const expectedProj = scopeCtx.rawProjId || scopeCtx.projectId;
    const baseDir = resolveEffectiveBaseDir(scopeCtx);
    const effStateDir = typeof getStateDir === 'function' ? String(getStateDir() || '').trim() : '';
    let preLoc = null;
    try {
      const preTask = resolveScopedTaskInDb(db, scopeCtx.scopeKey, cleanTaskId, {
        expectedProjectId: expectedProj,
      });
      preLoc = resolveTaskDossierLocation({
        task: preTask,
        baseDir,
        scopeKey: scopeCtx.scopeKey,
        stateDir: effStateDir,
      });
    } catch {
      preLoc = null;
    }

    const runDetachTx = () =>
      runInWriteTransaction(db, (txDb) => {
        assertCoordinatorMatchForMutation(txDb, scopeCtx, 'detach_doc');
        const existing = resolveScopedTaskInDb(txDb, scopeCtx.scopeKey, cleanTaskId, {
          expectedProjectId: expectedProj,
        });
        const curDocs = normalizeTaskDocs(existing.docs);
        const matchIdx = curDocs.findIndex((d) => {
          if (cleanDocId && d.id === cleanDocId) return true;
          if (normTarget) {
            if (filterKind && d.kind !== filterKind) return false;
            if (d.kind === 'url') {
              return d.target.toLowerCase() === normTarget.toLowerCase();
            }
            return process.platform === 'win32'
              ? d.target.toLowerCase() === normTarget.toLowerCase()
              : d.target === normTarget;
          }
          return false;
        });
        if (matchIdx < 0) {
          throw buildDossierError(
            `Document "${cleanDocId || rawTarget}" not found on task "${getTaskDisplayId(existing)}".`,
            { code: 'doc_not_found', statusCode: 404 },
          );
        }
        const detachedDoc = { ...curDocs[matchIdx] };
        const nextDocs = curDocs.filter((_, i) => i !== matchIdx);
        const nowIso = nextIsoAfter(existing.updatedAt, new Date().toISOString());

        let currentDiskSha = '';
        try {
          const loc = resolveTaskDossierLocation({
            task: existing,
            baseDir,
            scopeKey: scopeCtx.scopeKey,
            stateDir: effStateDir,
          });
          const diskCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, {
            maxBytes: 0,
          });
          if (diskCheck.exists && diskCheck.byteSize <= TASK_DOSSIER_MAX_BYTES) {
            currentDiskSha = computeDossierContentSha256(
              normalizeEol(readFileSync(diskCheck.absPath, 'utf8')),
            );
          }
        } catch {
          currentDiskSha = '';
        }

        const ledgerEntryDoc = sanitizeDossierLedgerDocEntry(detachedDoc);
        const savedTask =
          updateTaskDossierFieldsInDb(txDb, existing.taskKey, {
            docs: nextDocs,
            updatedAt: nowIso,
            extraUpdater: currentDiskSha
              ? (extra) =>
                  appendDossierWriteLedgerInExtra(extra, {
                    beforeHash: currentDiskSha,
                    afterHash: currentDiskSha,
                    kind: 'doc_detached',
                    docTarget: detachedDoc.target,
                    ...(ledgerEntryDoc ? { docEntry: ledgerEntryDoc } : {}),
                    touchedSections: ['docs'],
                    ts: nowIso,
                  })
              : null,
          }) || existing;
        const fmtCtx = buildSingleTaskFormatCtxFromDb(txDb, savedTask, [], {
          preloadedCoord: scopeCtx.scopeCoord,
        });
        return {
          task: formatFullTaskResult(savedTask, fmtCtx),
          detachedDoc,
        };
      });

    return preLoc?.absPath ? withMemoryLock(preLoc.absPath, runDetachTx) : runDetachTx();
  }

  async function getTaskDossierForScope(params = {}) {
    const createIfMissing = parseBooleanParam(params.createIfMissing, false);
    const rawSection = String(params.section || '').trim().toLowerCase();
    if (rawSection && !TASK_DOSSIER_SECTIONS.has(rawSection)) {
      throw buildDossierError(
        `Invalid dossier section "${params.section}". Expected one of: background, solution, timeline, todos, docs, full.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }
    const parsedIncludeContent = parseOptionalBooleanStrict(params.includeContent, 'includeContent');
    const includeContent = parsedIncludeContent === undefined ? true : parsedIncludeContent;
    const rawTimelineLimit = parseNonNegativeIntSelector(params.timelineLimit, 'timelineLimit');
    const timelineLimit = rawTimelineLimit === null ? null : Math.min(200, rawTimelineLimit);

    if (createIfMissing) {
      assertTaskScopeNotTmpdir('tasks:getTaskDossierForScope(createIfMissing)', params);
    }
    const scopeCtx = await resolveTaskScope(params, 'task dossier', {
      preferFastScope: !createIfMissing,
    });
    if (createIfMissing) {
      assertTaskScopeNotTmpdir('tasks:getTaskDossierForScope(createIfMissing)', params, scopeCtx);
    }
    const db = scopeCtx.reg?.__db || openStoreDb();
    if (createIfMissing) {
      assertCoordinatorMatchForMutation(db, scopeCtx, 'get_dossier(createIfMissing)');
    }
    let target = resolveScopedTaskInDb(db, scopeCtx.scopeKey, params.taskId, {
      expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
    });
    const bgState = target?.lastDossierRefresh;
    const briefPathParam = typeof params.briefPath === 'string' ? params.briefPath : '';
    if (
      bgState &&
      bgState.status === 'running' &&
      bgState.threadId &&
      typeof probeTaskDossierRefreshThread === 'function'
    ) {
      try {
        const probeRes = await probeTaskDossierRefreshThread(bgState.threadId);
        if (probeRes?.alreadyArchived && probeRes.thread) {
          syncTaskLastDossierRefreshFromArchivedThread(
            db,
            scopeCtx,
            target,
            probeRes.thread,
            briefPathParam,
          );
        }
        target = resolveScopedTaskInDb(db, scopeCtx.scopeKey, params.taskId, {
          expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
        });
      } catch {
        // Non-fatal single-thread probe failure: still return latest cached state
      }
    }
    const payload = buildTaskDossierPayloadFromDb(db, scopeCtx, target, {
      briefPathOverride: briefPathParam,
      createIfMissing,
      section: rawSection,
      includeContent,
      timelineLimit,
    });
    return { ok: true, ...payload };
  }

  async function readTaskDossierDocForScope(params = {}) {
    const scopeCtx = await resolveTaskScope(params, 'task dossier doc', { preferFastScope: true });
    const db = scopeCtx.reg?.__db || openStoreDb();
    const target = resolveScopedTaskInDb(db, scopeCtx.scopeKey, params.taskId, {
      expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
    });
    const cleanDocId = String(params.docId || '').trim();
    const rawTarget = String(params.target || params.path || '').trim();
    if (!cleanDocId && !rawTarget) {
      throw buildDossierError('`docId` or `target` is required.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }

    const localId = getTaskDisplayId(target);
    const baseDir = resolveEffectiveBaseDir(scopeCtx);
    const docs = normalizeTaskDocs(target.docs);
    const boundBrief = normalizeTaskBriefPath(target.briefPath);

    let matched = null;
    if (cleanDocId) {
      if (cleanDocId === '__brief__' && boundBrief) {
        matched = {
          id: '__brief__',
          label: `${localId} Dossier`,
          target: boundBrief,
          kind: 'brief',
        };
      } else {
        const hit = docs.find((d) => d.id === cleanDocId);
        if (!hit) {
          throw buildDossierError(
            `Access denied: document "${cleanDocId}" is not bound to task "${localId}".`,
            { code: 'doc_not_bound', statusCode: 403 },
          );
        }
        if (hit.kind === 'url') {
          throw buildDossierError(
            'External URL documents cannot be read from workspace disk via task_dossier_doc.',
            { code: 'invalid_request', statusCode: 400 },
          );
        }
        matched = hit;
      }
    } else {
      if (CONTROL_CHAR_RE.test(rawTarget) || rawTarget.includes('\0')) {
        throw buildDossierError('Invalid target path.', { code: 'invalid_request', statusCode: 400 });
      }
      if (/^https?:/i.test(rawTarget) || SCHEME_PREFIX_RE.test(rawTarget)) {
        throw buildDossierError(
          'External URL or scheme targets cannot be read via task_dossier_doc.',
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      const normReq = normalizeTaskBriefPath(rawTarget);
      if (!normReq) {
        throw buildDossierError(
          `Access denied: invalid or unsafe target path "${rawTarget}".`,
          { code: 'doc_not_bound', statusCode: 403 },
        );
      }
      const eqTarget = (a, b) =>
        process.platform === 'win32'
          ? String(a || '').toLowerCase() === String(b || '').toLowerCase()
          : String(a || '') === String(b || '');
      const docHit = docs.find((d) => d.kind !== 'url' && eqTarget(d.target, normReq));
      if (docHit) {
        matched = docHit;
      } else if (boundBrief && eqTarget(boundBrief, normReq)) {
        matched = {
          id: '__brief__',
          label: `${localId} Dossier`,
          target: boundBrief,
          kind: 'brief',
        };
      } else {
        throw buildDossierError(
          `Access denied: target "${normReq}" is not bound to task "${localId}".`,
          { code: 'doc_not_bound', statusCode: 403 },
        );
      }
    }

    const rootForRead =
      matched.kind === 'brief' && !baseDir ? String(getStateDir() || '').trim() : baseDir;
    if (!rootForRead) {
      throw buildDossierError('Workspace root unavailable to read bound file.', {
        code: 'scope_required',
        statusCode: 403,
      });
    }
    const resolved = resolveSafeWorkspaceFilePath(rootForRead, matched.target, {
      maxBytes: TASK_DOSSIER_MAX_BYTES,
    });
    const content = resolved.exists ? normalizeEol(readFileSync(resolved.absPath, 'utf8')) : '';

    return {
      ok: true,
      taskId: localId,
      doc: {
        id: matched.id,
        label: matched.label,
        target: matched.target,
        kind: matched.kind,
        exists: resolved.exists,
        absPath: resolved.absPath,
        fileUri: resolved.fileUri,
        uri: resolved.fileUri,
        content,
        truncated: false,
        byteSize: resolved.byteSize,
        updatedAt: resolved.updatedAt,
      },
    };
  }

  function runUpdateTaskDossier(scopeCtx, params = {}) {
    const db = scopeCtx.reg?.__db || openStoreDb();
    assertCoordinatorMatchForMutation(db, scopeCtx, 'update_dossier');
    const existing = resolveScopedTaskInDb(db, scopeCtx.scopeKey, params.taskId, {
      expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
    });
    if (params.content === undefined || params.content === null) {
      throw buildDossierError('`content` is required for update_dossier.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    const baseDir = resolveEffectiveBaseDir(scopeCtx);
    const repoRoot = scopeCtx.scopeCoord?.repoRoot || baseDir;
    const threadLabel = params.threadId
      ? resolveThreadDisplayRefForTimeline(db, scopeCtx.scopeKey, params.threadId)
      : '';
    const createIfMissing =
      params.createIfMissing !== undefined && params.createIfMissing !== null && params.createIfMissing !== ''
        ? parseBooleanParam(params.createIfMissing, true)
        : true;
    const briefPathParam = typeof params.briefPath === 'string' ? params.briefPath : '';
    const normSection = String(params.section || '').trim().toLowerCase();
    const normMode = params.mode ? String(params.mode).trim().toLowerCase() : 'replace';
    const rawExpectedBaseSha = normalizeExpectedSha256(params.expectedBaseSha256);
    const hasExpectedSha = rawExpectedBaseSha !== undefined;
    const effCfg =
      typeof getEffectiveDossierAutoRefreshSettings === 'function'
        ? getEffectiveDossierAutoRefreshSettings(scopeCtx.scopeKey, baseDir)
        : DOSSIER_AUTO_REFRESH_DEFAULTS;

    if (normSection === 'full' && Boolean(effCfg?.requireReview)) {
      if (normMode !== 'append' && normMode !== 'replace') {
        throw buildDossierError(
          `Invalid mode "${params.mode}". Expected "append" or "replace".`,
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      const nowIso = new Date().toISOString();
      const effStateDir = typeof getStateDir === 'function' ? getStateDir() : '';
      const loc = resolveTaskDossierLocation({
        task: existing,
        baseDir,
        scopeKey: scopeCtx.scopeKey,
        stateDir: effStateDir,
        briefPathOverride: briefPathParam,
      });

      return withMemoryLock(loc.absPath, () => {
        const freshExisting = resolveScopedTaskInDb(db, scopeCtx.scopeKey, params.taskId, {
          expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
        });
        const activeRefreshLock =
          typeof queryActiveInFlightLockInDb === 'function'
            ? queryActiveInFlightLockInDb(db, {
                lockKind: 'task_dossier_refresh',
                lockKey: freshExisting.taskKey,
                nowMs: Date.now(),
                pidGraceMs: 2000,
                isPidAliveFn: typeof isProcessAlive === 'function' ? isProcessAlive : undefined,
              })
            : null;
        if (freshExisting.lastDossierRefresh?.status === 'running' || activeRefreshLock) {
          throw buildDossierError(
            `Background AI dossier refresh is running for task "${getTaskDisplayId(freshExisting)}"; wait for completion before submitting a coordinator full rewrite.`,
            { code: 'dossier_refresh_running', statusCode: 409 },
          );
        }

        const freshCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, {
          maxBytes: 0,
        });
        let baseMarkdown = '';
        let currentContent = '';
        let currentSha256 = '';
        if (freshCheck.exists) {
          if (freshCheck.byteSize > TASK_DOSSIER_MAX_BYTES) {
            throw buildDossierError(
              `Existing dossier "${loc.relBriefPath}" exceeds 256 KB limit (${freshCheck.byteSize} bytes).`,
              { code: 'FILE_TOO_LARGE', statusCode: 400 },
            );
          }
          currentContent = normalizeEol(readFileSync(freshCheck.absPath, 'utf8'));
          currentSha256 = computeDossierContentSha256(currentContent);
          baseMarkdown = currentContent;
        } else {
          if (!createIfMissing && normMode !== 'replace') {
            throw buildDossierError(`Task dossier does not exist at "${loc.relBriefPath}".`, {
              code: 'ENOENT',
              statusCode: 404,
            });
          }
          baseMarkdown =
            normMode === 'replace'
              ? ''
              : buildTaskDossierTemplate(freshExisting, {
                  nowIso,
                  hintText: String(params.content),
                });
        }

        if (hasExpectedSha && rawExpectedBaseSha !== currentSha256) {
          throw buildDossierConflictError(db, scopeCtx, params.taskId, briefPathParam, {
            message: 'Task dossier changed on disk since your last read.',
            currentSha256,
            expectedSha256: rawExpectedBaseSha,
          });
        }

        const candidateMarkdown = applySectionEditToMarkdown(baseMarkdown, {
          section: 'full',
          mode: normMode,
          content: String(params.content),
          task: freshExisting,
          threadId: threadLabel,
          nowIso,
        });
        if (!candidateMarkdown.trim()) {
          throw buildDossierError('Cannot stage empty dossier content for manual review.', {
            code: 'invalid_dossier_output',
            statusCode: 400,
          });
        }
        const nextBytes = Buffer.byteLength(candidateMarkdown, 'utf8');
        if (nextBytes > TASK_DOSSIER_MAX_BYTES) {
          throw buildDossierError(
            `Dossier content exceeds 256 KB limit (${nextBytes} > ${TASK_DOSSIER_MAX_BYTES} bytes).`,
            { code: 'FILE_TOO_LARGE', statusCode: 400 },
          );
        }
        const candidateSha256 = computeDossierContentSha256(candidateMarkdown);
        const isNoChange = Boolean(currentSha256 && candidateSha256 === currentSha256);

        if (isNoChange) {
          const latestTask = resolveScopedTaskInDb(db, scopeCtx.scopeKey, params.taskId, {
            expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
          });
          if (latestTask.lastDossierRefresh?.status === 'running') {
            throw buildDossierError(
              `Background AI dossier refresh is running for task "${getTaskDisplayId(latestTask)}"; wait for completion before submitting a coordinator full rewrite.`,
              { code: 'dossier_refresh_running', statusCode: 409 },
            );
          }
          const payload = buildTaskDossierPayloadFromDb(db, scopeCtx, latestTask, {
            briefPathOverride: briefPathParam,
          });
          const fmtCtx = buildSingleTaskFormatCtxFromDb(db, latestTask, [], {
            preloadedCoord: scopeCtx.scopeCoord,
          });
          return {
            section: 'full',
            mode: normMode,
            status: 'ok',
            noChange: true,
            stagedForReview: false,
            requireReview: true,
            task: formatFullTaskResult(latestTask, fmtCtx),
            dossier: payload.dossier,
            pendingReview: payload.pendingReview,
            backgroundRefresh: payload.backgroundRefresh,
          };
        }

        const preDraftInfo = effStateDir
          ? resolveTaskDossierDraftPath({
              stateDir: effStateDir,
              scopeKey: scopeCtx.scopeKey,
              task: freshExisting,
              candidateSha256,
            })
          : null;
        const hadPreExistingDraft = Boolean(preDraftInfo?.absPath && existsSync(preDraftInfo.absPath));
        const writtenDraft = writeTaskDossierPendingDraft({
          stateDir: effStateDir,
          scopeKey: scopeCtx.scopeKey,
          task: freshExisting,
          content: candidateMarkdown,
          candidateSha256,
        });
        const reviewSummary = buildDossierReviewSummary('', candidateMarkdown, '');
        const candidatePreview = buildDossierCandidatePreview(candidateMarkdown);
        try {
          updateTaskLastDossierRefreshInDb(db, freshExisting.taskKey, (current) => {
            if (current?.status === 'running') {
              throw buildDossierError(
                `Background AI dossier refresh is running for task "${getTaskDisplayId(freshExisting)}"; wait for completion before submitting a coordinator full rewrite.`,
                { code: 'dossier_refresh_running', statusCode: 409 },
              );
            }
            const preservedSuccessAt = resolveLastSuccessfulRefreshIso(current);
            return {
              status: 'pending_review',
              mode: 'manual',
              threadId: '',
              localId: threadLabel,
              conversationId: String(scopeCtx.scopeCoord?.conversationId || ''),
              engine: 'antigravity',
              model: '',
              summary: reviewSummary,
              triggerSource: 'coordinator',
              autoReason: '',
              startedAt: nowIso,
              finishedAt: nowIso,
              generatedAt: nowIso,
              updatedAt: nowIso,
              baseSha256: currentSha256,
              currentSha256,
              appliedAt: '',
              discardedAt: '',
              errorCode: '',
              error: '',
              activeTool: '',
              toolStepCount: 0,
              hasCandidate: true,
              candidateBytes: nextBytes,
              candidatePreview,
              candidateSha256,
              requireReview: true,
              ...(preservedSuccessAt ? { lastSuccessfulRefreshAt: preservedSuccessAt } : {}),
              dismissedAt: '',
            };
          });
        } catch (dbErr) {
          if (!hadPreExistingDraft && writtenDraft?.absPath) {
            try {
              unlinkSync(writtenDraft.absPath);
            } catch {
              // Best-effort draft rollback cleanup on aborted DB update
            }
          }
          throw dbErr;
        }
        cleanupTaskDossierDraftFiles({
          stateDir: effStateDir,
          scopeKey: scopeCtx.scopeKey,
          task: freshExisting,
          keepCandidateSha256: candidateSha256,
        });

        const stagedTask = resolveScopedTaskInDb(db, scopeCtx.scopeKey, params.taskId, {
          expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
        });
        const payload = buildTaskDossierPayloadFromDb(db, scopeCtx, stagedTask, {
          briefPathOverride: briefPathParam,
        });
        const fmtCtx = buildSingleTaskFormatCtxFromDb(db, stagedTask, [], {
          preloadedCoord: scopeCtx.scopeCoord,
        });
        return {
          section: 'full',
          mode: normMode,
          status: 'pending_review',
          stagedForReview: true,
          requireReview: true,
          message: `Staged full dossier update for task "${getTaskDisplayId(stagedTask)}" for manual diff review in View D (target file was not overwritten).`,
          task: formatFullTaskResult(stagedTask, fmtCtx),
          dossier: payload.dossier,
          pendingReview: payload.pendingReview,
          backgroundRefresh: payload.backgroundRefresh,
        };
      });
    }

    const updated = updateTaskDossierSection({
      db,
      task: existing,
      baseDir,
      repoRoot,
      scopeKey: scopeCtx.scopeKey,
      briefPath: briefPathParam,
      section: params.section,
      mode: params.mode || '',
      content: String(params.content),
      threadId: threadLabel,
      createIfMissing,
      expectedBaseSha256: rawExpectedBaseSha,
      strictBaseSha256: hasExpectedSha,
      callerSource: String(params.callerSource || ''),
    });
    if (updated.conflict) {
      throw buildDossierConflictError(db, scopeCtx, params.taskId, briefPathParam, {
        message: 'Task dossier changed on disk since your last read.',
        currentSha256: updated.currentSha256,
        expectedSha256: updated.expectedBaseSha256,
        conflictSource: updated.conflictSource,
      });
    }
    const fmtCtx = buildSingleTaskFormatCtxFromDb(db, updated.task, [], {
      preloadedCoord: scopeCtx.scopeCoord,
    });
    return {
      section: updated.section,
      mode: updated.mode,
      task: formatFullTaskResult(updated.task, fmtCtx),
      dossier: updated.dossier,
    };
  }

  async function manageTasks(args = {}) {
    const action = String(args.action || '').trim().toLowerCase();
    if (!TASK_MANAGE_ACTIONS.includes(action)) {
      throw new Error(
        `Invalid action "${args.action || ''}". Expected one of: ${TASK_MANAGE_ACTIONS.join(', ')}.`,
      );
    }

    if (action === 'list') {
      return listTasksForScope(args);
    }

    if (action === 'get_dossier') {
      const res = await getTaskDossierForScope(args);
      return { ...res, action };
    }

    const blockTmpdirWrite = TMPDIR_BLOCKED_MANAGE_TASK_ACTIONS.has(action);
    if (blockTmpdirWrite) {
      assertTaskScopeNotTmpdir(`tasks:manageTasks(${action})`, args);
    }
    const scopeCtx = await resolveTaskScope(args, `manage_tasks(${action})`);
    if (blockTmpdirWrite) {
      assertTaskScopeNotTmpdir(`tasks:manageTasks(${action})`, args, scopeCtx);
    }
    if (action === 'update_dossier') {
      const res = runUpdateTaskDossier(scopeCtx, args);
      return { ok: true, action, scopeKey: scopeCtx.scopeKey, ...res };
    }
    if (action === 'attach_doc') {
      const db = scopeCtx.reg?.__db || openStoreDb();
      const res = mutateAttachTaskDoc({ db, scopeCtx, ...args });
      return { ok: true, action, scopeKey: scopeCtx.scopeKey, ...res };
    }
    if (action === 'detach_doc') {
      const db = scopeCtx.reg?.__db || openStoreDb();
      const res = mutateDetachTaskDoc({ db, scopeCtx, ...args });
      return { ok: true, action, scopeKey: scopeCtx.scopeKey, ...res };
    }

    const canonicalAction = TASK_ACTION_ALIAS_MAP[action];
    const safeParams = action === 'archive' ? { ...args, archiveThreads: false } : args;
    const res = await runCanonicalTaskAction(canonicalAction, {
      scopeCtx,
      params: safeParams,
      reg: scopeCtx.reg,
    });
    return { ok: true, action, scopeKey: scopeCtx.scopeKey, ...res };
  }

  async function authorizeCoordinatorActionScope(params = {}, actionLabel = 'task action') {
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

    const coordByConvCache = new Map();
    const threadByConvCache = new Map();
    const lookupCoordByConvCached = (cid) => {
      if (!cid || !isDbCtx) return null;
      if (!coordByConvCache.has(cid)) {
        coordByConvCache.set(cid, queryCoordinatorByConversationId(db, cid) || null);
      }
      return coordByConvCache.get(cid);
    };
    const lookupThreadByConvCached = (cid) => {
      if (!cid || !isDbCtx) return null;
      if (!threadByConvCache.has(cid)) {
        threadByConvCache.set(cid, queryThreadByConversationId(db, cid, { includeTaskPrompt: false }) || null);
      }
      return threadByConvCache.get(cid);
    };

    const isKnownCoordConv = (cid) =>
      Boolean(
        cid &&
          (isDbCtx
            ? lookupCoordByConvCached(cid)
            : Object.values(activeReg.coordinators || {}).some((c) => c?.conversationId === cid)),
      );
    const isKnownWorkerConv = (cid) =>
      Boolean(
        cid &&
          (isDbCtx
            ? lookupThreadByConvCached(cid)
            : Object.values(activeReg.threads || {}).some((t) => t?.conversationId === cid)),
      );

    if (rawCoordId && isKnownWorkerConv(rawCoordId) && !isKnownCoordConv(rawCoordId)) {
      throw new Error(
        `Conversation "${rawCoordId}" is a worker thread session and cannot be assigned as Coordinator for ${actionLabel} (fail-closed).`,
      );
    }
    if (rawConvId && isKnownWorkerConv(rawConvId) && !isKnownCoordConv(rawConvId)) {
      throw new Error(
        `Worker thread conversation "${rawConvId}" cannot authorize ${actionLabel} (fail-closed).`,
      );
    }
    const hasPathOrKeyOrProj = Boolean(rawWsPath || normRawWsKey || rawProjId);
    if (!hasPathOrKeyOrProj && (rawCoordId || rawConvId)) {
      const ids = [...new Set([rawConvId, rawCoordId].filter(Boolean))];
      if (!ids.some((cid) => isKnownCoordConv(cid))) {
        throw new Error(`Unable to resolve project scope for ${actionLabel} (fail-closed).`);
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
      actionLabel,
    });

    const effectiveScopeKey = normalizeTaskScopeKey(auth.scopeKey);
    if (!effectiveScopeKey) {
      throw new Error(`Unable to resolve project scope for ${actionLabel} (fail-closed).`);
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
      scopeCoord: auth.coordRecord || null,
      workspacePath:
        rawWsPath || auth.scope?.baseDir || auth.coordRecord?.repoRoot || auth.coordRecord?.workspacePath || '',
      rawWsKey: normRawWsKey || rawWsKey,
      rawCoordId: rawCoordId || auth.registeredCoordId,
      rawConvId,
      rawProjId,
    };

    return { auth, db, isDbCtx, scopeCtx };
  }

  async function executeTaskAction(params = {}) {
    const requestedAction = String(params?.action || '').trim().toLowerCase();
    const canonicalAction = TASK_ACTION_ALIAS_MAP[requestedAction] || '';
    if (!canonicalAction) {
      throw new Error(
        `Unsupported or missing task action: ${requestedAction || '(empty)'}. Expected one of: ${[...TASK_ACTION_SET].join(', ')}.`,
      );
    }

    const blockTmpdirWrite = TMPDIR_BLOCKED_CANONICAL_TASK_ACTIONS.has(canonicalAction);
    if (blockTmpdirWrite) {
      assertTaskScopeNotTmpdir(`tasks:executeTaskAction(${requestedAction})`, params);
    }
    const { auth, db, isDbCtx, scopeCtx } = await authorizeCoordinatorActionScope(params, requestedAction);
    if (blockTmpdirWrite) {
      assertTaskScopeNotTmpdir(`tasks:executeTaskAction(${requestedAction})`, params, scopeCtx);
    }

    const effectiveRegForAction =
      isDbCtx && canonicalAction === 'task_list'
        ? loadScopeTasksCtxFromDb(db, scopeCtx.scopeKey)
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

  function buildDossierConflictError(
    db,
    scopeCtx,
    taskRef,
    briefPathOverride,
    { message, currentSha256 = '', expectedSha256 = undefined, conflictSource = '' },
  ) {
    const conflictTask = resolveScopedTaskInDb(db, scopeCtx.scopeKey, taskRef, {
      expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
    });
    const conflictPayload = buildTaskDossierPayloadFromDb(db, scopeCtx, conflictTask, {
      briefPathOverride,
    });
    const effCurSha = String(currentSha256 || conflictPayload.dossier?.contentSha256 || '');
    let effConflictSource = String(conflictSource || '').trim();
    if (!effConflictSource && expectedSha256 !== undefined && expectedSha256 !== null && effCurSha !== String(expectedSha256)) {
      const chainEval = evaluateDossierHashChain({
        ledger: conflictTask?.dossierWriteLedger,
        expectedBaseSha256: expectedSha256,
        currentSha256: effCurSha,
      });
      effConflictSource = resolveChainFallbackConflictSource(chainEval);
    }
    const err = buildDossierError(message, { code: 'dossier_conflict', statusCode: 409 });
    err.dossier = conflictPayload.dossier;
    err.task = conflictPayload.task;
    err.backgroundRefresh = conflictPayload.backgroundRefresh;
    err.pendingReview = conflictPayload.pendingReview;
    err.currentSha256 = effCurSha;
    err.expectedCurrentSha256 = String(expectedSha256 ?? '');
    if (effConflictSource) err.conflictSource = effConflictSource;
    return err;
  }

  function mutateTaskDossierTodo(params = {}, preAuth = null) {
    if (!preAuth) {
      throw new Error('Authorized scope context is required for mutateTaskDossierTodo.');
    }
    const { auth, db, scopeCtx } = preAuth;
    const activeDb = db || openStoreDb();
    const normAction = String(params?.action || '').trim().toLowerCase();
    if (!TASK_TODO_ACTIONS.has(normAction)) {
      throw buildDossierError(
        `Invalid todo action "${params?.action || ''}". Expected toggle_todo, add_todo, edit_todo, delete_todo, or reorder_todo.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }

    assertCoordinatorMatchForMutation(activeDb, scopeCtx, `task_dossier_action(${normAction})`);
    const expectedProjId = scopeCtx.rawProjId || scopeCtx.projectId;
    const existing = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
      expectedProjectId: expectedProjId,
    });

    // Pre-validate request parameters before touching disk/locks
    if (normAction === 'add_todo') {
      validateTodoTextInput(params.text);
      const rawPos =
        params.position === undefined || params.position === null || params.position === ''
          ? 'bottom'
          : String(params.position).trim().toLowerCase();
      if (rawPos !== 'top' && rawPos !== 'bottom') {
        throw buildDossierError(
          `Invalid todo position "${params.position}". Expected "top" or "bottom".`,
          { code: 'invalid_request', statusCode: 400 },
        );
      }
    } else if (normAction === 'reorder_todo') {
      const rawFromTodo = params.fromTodoIndex !== undefined ? params.fromTodoIndex : params.todoIndex;
      const rawFromLine = params.fromLineIndex !== undefined ? params.fromLineIndex : params.lineIndex;
      const rawFromHash = params.fromLineHash !== undefined ? params.fromLineHash : params.lineHash;
      const rawToTodo = params.toTodoIndex !== undefined ? params.toTodoIndex : params.targetIndex;

      const pFromTodoIdx = parseNonNegativeIntSelector(rawFromTodo, 'fromTodoIndex');
      const pFromLineIdx = parseNonNegativeIntSelector(rawFromLine, 'fromLineIndex');
      const fromHashSel = parseTodoLineHashSelector(rawFromHash, 'fromLineHash');

      const pToTodoIdx = parseNonNegativeIntSelector(rawToTodo, 'toTodoIndex');
      const pToLineIdx = parseNonNegativeIntSelector(params.toLineIndex, 'toLineIndex');
      const toHashSel = parseTodoLineHashSelector(params.toLineHash, 'toLineHash');

      if (pFromTodoIdx === null && pFromLineIdx === null && !fromHashSel.hash) {
        throw buildDossierError(
          '`fromTodoIndex`, `fromLineIndex`, or `fromLineHash` is required for reorder_todo.',
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      if (pToTodoIdx === null && pToLineIdx === null && !toHashSel.hash) {
        throw buildDossierError(
          '`toTodoIndex`, `targetIndex`, `toLineIndex`, or `toLineHash` is required for reorder_todo.',
          { code: 'invalid_request', statusCode: 400 },
        );
      }
    } else {
      const pTodoIdx = parseNonNegativeIntSelector(params.todoIndex, 'todoIndex');
      const pLineIdx = parseNonNegativeIntSelector(params.lineIndex, 'lineIndex');
      const hashSel = parseTodoLineHashSelector(params.lineHash, 'lineHash');
      if (pTodoIdx === null && pLineIdx === null && !hashSel.hash) {
        throw buildDossierError(
          `\`todoIndex\`, \`lineIndex\`, or \`lineHash\` is required for ${normAction}.`,
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      if (normAction === 'toggle_todo') {
        parseOptionalBooleanStrict(params.checked, 'checked');
      } else if (normAction === 'edit_todo') {
        validateTodoTextInput(params.text);
      }
    }
    const includeAllSections =
      parseOptionalBooleanStrict(params.includeAllSections, 'includeAllSections') === true;

    const rawExpectedSha =
      params.expectedBaseSha256 !== undefined && params.expectedBaseSha256 !== null
        ? params.expectedBaseSha256
        : params.expectedCurrentSha256;
    const hasExpectedSha = rawExpectedSha !== undefined && rawExpectedSha !== null;
    const expectedSha = hasExpectedSha ? String(rawExpectedSha) : undefined;

    const briefPathOverride = typeof params.briefPath === 'string' ? params.briefPath : '';
    const baseDir = resolveEffectiveBaseDir(scopeCtx);
    const repoRoot = scopeCtx.scopeCoord?.repoRoot || baseDir;
    const loc = resolveTaskDossierLocation({
      task: existing,
      baseDir,
      scopeKey: scopeCtx.scopeKey,
      briefPathOverride,
    });
    const lockResult = withMemoryLock(loc.absPath, () => {
      const latestExisting =
        queryTasksByKeys(activeDb, [existing.taskKey])[existing.taskKey] || existing;
      const lockedNowIso = nextIsoAfter(latestExisting.updatedAt, new Date().toISOString());
      const freshCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, { maxBytes: 0 });
      let baseMarkdown = '';
      let currentSha256 = '';

      if (freshCheck.exists) {
        if (freshCheck.byteSize > TASK_DOSSIER_MAX_BYTES) {
          throw buildDossierError(
            `Existing dossier "${loc.relBriefPath}" exceeds 256 KB limit (${freshCheck.byteSize} bytes).`,
            { code: 'FILE_TOO_LARGE', statusCode: 400 },
          );
        }
        baseMarkdown = normalizeEol(readFileSync(freshCheck.absPath, 'utf8'));
        currentSha256 = computeDossierContentSha256(baseMarkdown);
      } else {
        if (normAction !== 'add_todo') {
          throw buildDossierError(`Task dossier does not exist at "${loc.relBriefPath}".`, {
            code: 'ENOENT',
            statusCode: 404,
          });
        }
        if (hasExpectedSha && String(expectedSha || '') !== '') {
          return {
            conflict: true,
            reason: 'Task dossier does not exist on disk.',
            currentSha256: '',
          };
        }
        baseMarkdown = buildTaskDossierTemplate(latestExisting, { nowIso: lockedNowIso });
        currentSha256 = '';
      }

      if (hasExpectedSha && String(expectedSha || '') !== currentSha256) {
        return {
          conflict: true,
          reason: 'Task dossier changed on disk since your last read.',
          currentSha256,
        };
      }

      let applied;
      try {
        applied = applyTodoMutationToMarkdown(baseMarkdown, {
          action: normAction,
          todoIndex: params.todoIndex,
          lineIndex: params.lineIndex,
          lineHash: params.lineHash,
          fromTodoIndex: params.fromTodoIndex,
          fromLineIndex: params.fromLineIndex,
          fromLineHash: params.fromLineHash,
          toTodoIndex: params.toTodoIndex,
          targetIndex: params.targetIndex,
          toLineIndex: params.toLineIndex,
          toLineHash: params.toLineHash,
          text: params.text,
          checked: params.checked,
          position: params.position,
          cascade: params.cascade,
          includeAllSections,
          task: latestExisting,
        });
      } catch (err) {
        if (err?.code === 'dossier_conflict') {
          return {
            conflict: true,
            reason: err.message,
            currentSha256,
          };
        }
        throw err;
      }

      const nextBytes = Buffer.byteLength(applied.markdown, 'utf8');
      if (nextBytes > TASK_DOSSIER_MAX_BYTES) {
        throw buildDossierError(
          `Dossier content exceeds 256 KB limit (${nextBytes} > ${TASK_DOSSIER_MAX_BYTES} bytes).`,
          { code: 'FILE_TOO_LARGE', statusCode: 400 },
        );
      }

      const nextSha256 = applied.noop ? currentSha256 : computeDossierContentSha256(applied.markdown);
      if (!applied.noop) {
        writeMemoryFileAtomic(freshCheck.absPath, applied.markdown);
        invalidateTodoDocParseCache(freshCheck.absPath);
      }
      if (loc.hasWorkspace && loc.isDefaultTasksDir) {
        ensureGitExcludeSync(repoRoot || baseDir, ['.agents/tasks/']);
      }

      const roadmapSummary = parseDossierRoadmapSummary(applied.markdown, lockedNowIso);
      if (latestExisting?.taskKey) {
        setLiveTaskRoadmapCache(
          latestExisting.workspaceKey || scopeCtx.scopeKey,
          latestExisting.taskKey,
          roadmapSummary,
        );
      }
      const prevRoadmapJson = JSON.stringify(latestExisting.roadmapSummary || null);
      const nextRoadmapJson = JSON.stringify(roadmapSummary || null);
      const bytesChanged = !applied.noop && (!freshCheck.exists || currentSha256 !== nextSha256);
      const shouldSyncDb =
        !applied.noop ||
        latestExisting.briefPath !== loc.relBriefPath ||
        prevRoadmapJson !== nextRoadmapJson;
      const effectiveUpdatedAt = shouldSyncDb ? lockedNowIso : latestExisting.updatedAt || lockedNowIso;
      const updatedTask = shouldSyncDb
        ? updateTaskDossierFieldsInDb(activeDb, latestExisting.taskKey, {
            briefPath: loc.relBriefPath,
            roadmapSummary,
            updatedAt: effectiveUpdatedAt,
            extraUpdater: bytesChanged
              ? (extra) => {
                  const touchedId = applied?.todo?.todoId || applied?.todo?.selector || '';
                  const touchedList =
                    Array.isArray(applied?.touchedTodoIds) && applied.touchedTodoIds.length > 0
                      ? applied.touchedTodoIds
                      : touchedId
                        ? [touchedId]
                        : [];
                  appendDossierWriteLedgerInExtra(extra, {
                    beforeHash: currentSha256,
                    afterHash: nextSha256,
                    kind: 'todo_edit',
                    touchedSections: ['todos'],
                    ...(touchedList.length > 0 ? { touchedTodoIds: touchedList } : {}),
                    ts: effectiveUpdatedAt,
                  });
                  extra.lastManualOrCoordWriteAt = effectiveUpdatedAt;
                  return extra;
                }
              : null,
          }) || {
            ...latestExisting,
            briefPath: loc.relBriefPath,
            roadmapSummary,
            updatedAt: effectiveUpdatedAt,
          }
        : latestExisting;

      return {
        conflict: false,
        noop: Boolean(applied.noop),
        fromIndex: applied.fromIndex,
        toIndex: applied.toIndex,
        markdown: applied.markdown,
        contentSha256: nextSha256,
        byteSize: nextBytes,
        roadmapSummary,
        effectiveUpdatedAt,
        updatedTask,
        parsed: applied.parsed,
        todo: applied.todo,
        absPath: freshCheck.absPath,
        fileUri: freshCheck.fileUri,
        relBriefPath: loc.relBriefPath,
        defaultBriefPath: loc.defaultBriefPath,
      };
    });

    if (lockResult.conflict) {
      throw buildDossierConflictError(activeDb, scopeCtx, params.taskId, briefPathOverride, {
        message: lockResult.reason,
        currentSha256: lockResult.currentSha256,
        expectedSha256: expectedSha,
      });
    }

    const effectiveUpdatedAt = lockResult.effectiveUpdatedAt;
    const updatedTask = lockResult.updatedTask;
    const fmtCtx = buildSingleTaskFormatCtxFromDb(activeDb, updatedTask, [], {
      preloadedCoord: scopeCtx.scopeCoord,
    });
    const formattedTask = formatFullTaskResult(updatedTask, fmtCtx);
    const updatedDossierBlock = {
      exists: true,
      briefPath: lockResult.relBriefPath,
      defaultBriefPath: lockResult.defaultBriefPath,
      absPath: lockResult.absPath,
      fileUri: lockResult.fileUri,
      content: lockResult.markdown,
      contentSha256: lockResult.contentSha256,
      truncated: false,
      byteSize: lockResult.byteSize,
      updatedAt: formattedTask.updatedAt || effectiveUpdatedAt,
      roadmapSummary: lockResult.roadmapSummary,
      todos: lockResult.parsed.todos,
      hasTodosSection: lockResult.parsed.hasTodosSection,
      docs: formattedTask.docs || normalizeTaskDocs(updatedTask.docs),
    };
    const pendingReview = buildPendingReviewPayload(scopeCtx, updatedTask, updatedDossierBlock);

    return {
      ok: true,
      action: normAction,
      scopeKey: scopeCtx.scopeKey,
      coordinatorId: auth.registeredCoordId,
      ...(lockResult.noop ? { noop: true } : {}),
      ...(Number.isInteger(lockResult.fromIndex) ? { fromIndex: lockResult.fromIndex } : {}),
      ...(Number.isInteger(lockResult.toIndex) ? { toIndex: lockResult.toIndex } : {}),
      task: formattedTask,
      dossier: updatedDossierBlock,
      pendingReview,
      todo: lockResult.todo,
    };
  }

  async function advanceTaskDossierTodosToCoordinator(params = {}, preAuth = null) {
    const { auth, db, scopeCtx } =
      preAuth ||
      (await authorizeCoordinatorActionScope(params, 'task_dossier_action(advance_todos)'));
    const activeDb = db || openStoreDb();
    const registeredCoordId = String(auth.registeredCoordId || '').trim();
    if (!registeredCoordId) {
      throw buildDossierError(
        'No active Coordinator conversation found for this project scope. Bind a Coordinator first.',
        { code: 'coordinator_required', statusCode: 403 },
      );
    }
    if (typeof invokeAgentApiSend !== 'function') {
      throw new Error('invokeAgentApiSend is not configured.');
    }

    // Validate optional user note / message (<= 1200 chars)
    const rawNoteInput = params.note !== undefined ? params.note : params.message;
    const cleanNote = normalizeTodoAdvanceNoteInput(rawNoteInput);

    // Validate & normalize todoIndices / todoItems / todoLineHashes (ignore any client-supplied todo text)
    const hashMapFromObj = new Map();
    let hashArray = null;
    if (params.todoLineHashes !== undefined && params.todoLineHashes !== null) {
      if (Array.isArray(params.todoLineHashes)) {
        if (!Array.isArray(params.todoIndices) || params.todoLineHashes.length !== params.todoIndices.length) {
          throw buildDossierError(
            '`todoLineHashes` array must align 1-to-1 with `todoIndices`.',
            { code: 'invalid_request', statusCode: 400 },
          );
        }
        hashArray = params.todoLineHashes.map((h) => {
          if (h === undefined || h === null || h === '') return '';
          if (typeof h !== 'string' || CONTROL_CHAR_RE.test(h)) {
            throw buildDossierError('Invalid `todoLineHashes` entry: expected string.', {
              code: 'invalid_request',
              statusCode: 400,
            });
          }
          return h.trim().toLowerCase();
        });
      } else if (typeof params.todoLineHashes === 'object') {
        for (const [k, v] of Object.entries(params.todoLineHashes)) {
          if (!/^\d+$/.test(k)) {
            throw buildDossierError(
              `Invalid key "${k}" in \`todoLineHashes\`: expected non-negative integer index.`,
              { code: 'invalid_request', statusCode: 400 },
            );
          }
          const idxNum = Number(k);
          if (!Number.isSafeInteger(idxNum) || idxNum < 0) {
            throw buildDossierError('Invalid index key in `todoLineHashes`.', {
              code: 'invalid_request',
              statusCode: 400,
            });
          }
          if (v === undefined || v === null || v === '') continue;
          if (typeof v !== 'string' || CONTROL_CHAR_RE.test(v)) {
            throw buildDossierError('Invalid `todoLineHashes` value: expected string.', {
              code: 'invalid_request',
              statusCode: 400,
            });
          }
          const cleanH = v.trim().toLowerCase();
          if (cleanH) hashMapFromObj.set(idxNum, cleanH);
        }
      } else {
        throw buildDossierError('Invalid `todoLineHashes`: expected an object or array.', {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
    }

    const selectedMap = new Map(); // todoIndex -> expected lineHash ('' if not supplied)
    const addSelection = (idx, expectedHash = '') => {
      if (selectedMap.has(idx)) {
        const prev = selectedMap.get(idx);
        if (prev && expectedHash && prev !== expectedHash) {
          throw buildDossierError(
            `Conflicting lineHash entries supplied for todoIndex ${idx}.`,
            { code: 'invalid_request', statusCode: 400 },
          );
        }
        if (!prev && expectedHash) selectedMap.set(idx, expectedHash);
        return;
      }
      if (selectedMap.size >= TASK_TODO_ADVANCE_MAX_ITEMS) {
        throw buildDossierError(
          `Cannot advance more than ${TASK_TODO_ADVANCE_MAX_ITEMS} todo items at once.`,
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      selectedMap.set(idx, expectedHash);
    };

    if (params.todoIndices !== undefined && params.todoIndices !== null) {
      if (!Array.isArray(params.todoIndices)) {
        throw buildDossierError('Invalid `todoIndices`: expected an array of integers.', {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      if (params.todoIndices.length > TASK_TODO_ADVANCE_MAX_ITEMS) {
        throw buildDossierError(
          `Cannot advance more than ${TASK_TODO_ADVANCE_MAX_ITEMS} todo items at once.`,
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      for (let i = 0; i < params.todoIndices.length; i += 1) {
        const rawIdx = params.todoIndices[i];
        if (typeof rawIdx !== 'number' || !Number.isInteger(rawIdx) || rawIdx < 0) {
          throw buildDossierError(
            'Invalid `todoIndices` entry: expected non-negative integers.',
            { code: 'invalid_request', statusCode: 400 },
          );
        }
        const h = hashArray ? hashArray[i] : hashMapFromObj.get(rawIdx) || '';
        addSelection(rawIdx, h);
      }
    }

    if (params.todoItems !== undefined && params.todoItems !== null) {
      if (!Array.isArray(params.todoItems)) {
        throw buildDossierError('Invalid `todoItems`: expected an array of objects.', {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      if (params.todoItems.length > TASK_TODO_ADVANCE_MAX_ITEMS) {
        throw buildDossierError(
          `Cannot advance more than ${TASK_TODO_ADVANCE_MAX_ITEMS} todo items at once.`,
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      for (const item of params.todoItems) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw buildDossierError('Invalid `todoItems` entry: expected an object.', {
            code: 'invalid_request',
            statusCode: 400,
          });
        }
        if (typeof item.todoIndex !== 'number' || !Number.isInteger(item.todoIndex) || item.todoIndex < 0) {
          throw buildDossierError(
            'Invalid `todoItems[].todoIndex`: expected a non-negative integer.',
            { code: 'invalid_request', statusCode: 400 },
          );
        }
        let itemHash = '';
        if (item.lineHash !== undefined && item.lineHash !== null && item.lineHash !== '') {
          if (typeof item.lineHash !== 'string' || CONTROL_CHAR_RE.test(item.lineHash)) {
            throw buildDossierError('Invalid `todoItems[].lineHash`: expected a string.', {
              code: 'invalid_request',
              statusCode: 400,
            });
          }
          itemHash = item.lineHash.trim().toLowerCase();
        }
        const objHash = hashMapFromObj.get(item.todoIndex) || '';
        if (itemHash && objHash && itemHash !== objHash) {
          throw buildDossierError(
            `Conflicting lineHash entries supplied for todoIndex ${item.todoIndex}.`,
            { code: 'invalid_request', statusCode: 400 },
          );
        }
        addSelection(item.todoIndex, itemHash || objHash);
      }
    }

    if (selectedMap.size === 0) {
      throw buildDossierError(
        'At least one todo item (`todoIndices` or `todoItems`) is required for advance_todos.',
        { code: 'invalid_request', statusCode: 400 },
      );
    }

    const sortedSelections = [...selectedMap.entries()].sort((a, b) => a[0] - b[0]);

    const rawExpectedSha =
      params.expectedBaseSha256 !== undefined && params.expectedBaseSha256 !== null
        ? params.expectedBaseSha256
        : params.expectedCurrentSha256;
    const hasExpectedSha = rawExpectedSha !== undefined && rawExpectedSha !== null;
    const expectedSha = hasExpectedSha ? String(rawExpectedSha) : undefined;

    const expectedProjId = scopeCtx.rawProjId || scopeCtx.projectId;
    const targetTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
      expectedProjectId: expectedProjId,
    });
    const briefPathOverride = typeof params.briefPath === 'string' ? params.briefPath : '';
    const loc = resolveTaskDossierLocation({
      task: targetTask,
      baseDir: resolveEffectiveBaseDir(scopeCtx),
      scopeKey: scopeCtx.scopeKey,
      briefPathOverride,
    });

    const verifyRes = withMemoryLock(loc.absPath, () => {
      const freshCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, { maxBytes: 0 });
      if (!freshCheck.exists) {
        throw buildDossierError(`Task dossier does not exist at "${loc.relBriefPath}".`, {
          code: 'ENOENT',
          statusCode: 404,
        });
      }
      if (freshCheck.byteSize > TASK_DOSSIER_MAX_BYTES) {
        throw buildDossierError(
          `Existing dossier "${loc.relBriefPath}" exceeds 256 KB limit (${freshCheck.byteSize} bytes).`,
          { code: 'FILE_TOO_LARGE', statusCode: 400 },
        );
      }
      const currentContent = normalizeEol(readFileSync(freshCheck.absPath, 'utf8'));
      const currentSha256 = computeDossierContentSha256(currentContent);

      if (hasExpectedSha && String(expectedSha || '') !== currentSha256) {
        return {
          conflict: true,
          reason: 'Task dossier changed on disk since your last read.',
          currentSha256,
        };
      }

      const parsedTodos = parseTaskDossierTodos(currentContent);
      const byIndex = new Map(parsedTodos.todos.map((td) => [td.todoIndex, td]));
      const matchedTodos = [];
      for (const [idx, expectedHash] of sortedSelections) {
        const diskTodo = byIndex.get(idx) || null;
        if (!diskTodo) {
          return {
            conflict: true,
            reason: `Todo item #${idx} no longer exists in the dossier on disk.`,
            currentSha256,
          };
        }
        if (expectedHash && diskTodo.lineHash !== expectedHash) {
          return {
            conflict: true,
            reason: `Todo item #${idx} changed on disk since your last read.`,
            currentSha256,
          };
        }
        matchedTodos.push(diskTodo);
      }

      const alreadyDone = matchedTodos.filter((td) => td.checked);
      if (alreadyDone.length > 0) {
        throw buildDossierError(
          `Selected todo item(s) already completed: ${alreadyDone.map((td) => `#${td.todoIndex}`).join(', ')}.`,
          { code: 'todo_already_completed', statusCode: 400 },
        );
      }

      return {
        conflict: false,
        currentSha256,
        matchedTodos,
      };
    });

    if (verifyRes.conflict) {
      throw buildDossierConflictError(activeDb, scopeCtx, params.taskId, briefPathOverride, {
        message: verifyRes.reason,
        currentSha256: verifyRes.currentSha256,
        expectedSha256: expectedSha,
      });
    }

    const lockKey = `${getStateDir()}|${scopeCtx.scopeKey}|${targetTask.taskKey}`;
    if (todoAdvanceInFlight.has(lockKey)) {
      const err = buildDossierError(
        'A todo advance request is already in progress for this task.',
        { code: 'in_progress', statusCode: 409 },
      );
      err.deduplicated = true;
      throw err;
    }

    todoAdvanceInFlight.add(lockKey);
    try {
      // Live Coordinator TOCTOU re-check right before delivery
      const latestDb = useSqliteDirect ? openStoreDb() : null;
      const latestCtx = useSqliteDirect ? makeDbAuthCtx(latestDb) : loadRegistry({ bypassCache: true });
      let coordValid = true;
      let latestCoordRecord = null;
      try {
        assertNotRetiredCoordinator(latestCtx, { coordinatorId: registeredCoordId });
        latestCoordRecord = lookupCoordinatorForScope(latestCtx, {
          scopeKey: scopeCtx.scopeKey,
          workspacePath: scopeCtx.workspacePath || '',
          projectId: scopeCtx.rawProjId || scopeCtx.projectId || '',
        });
        const latestCoordId = String(latestCoordRecord?.conversationId || '').trim();
        if (
          !latestCoordRecord ||
          !latestCoordId ||
          (latestCoordRecord.key && !isSameTaskScopeKey(latestCoordRecord.key, scopeCtx.scopeKey)) ||
          latestCoordId !== registeredCoordId ||
          (latestDb &&
            Boolean(queryThreadByConversationId(latestDb, latestCoordId, { includeTaskPrompt: false })))
        ) {
          coordValid = false;
        }
      } catch {
        coordValid = false;
      }
      if (!coordValid) {
        throw buildDossierError(
          'Project Coordinator changed or retired during verification. Please refresh and retry.',
          { code: 'coordinator_changed', statusCode: 409 },
        );
      }

      // Bounded 3.5s per-task signature cooldown check
      const nowMs = Date.now();
      pruneTodoAdvanceRecent(nowMs);
      const sig = [
        registeredCoordId,
        verifyRes.currentSha256,
        verifyRes.matchedTodos.map((td) => `${td.todoIndex}:${td.lineHash}`).join(','),
        cleanNote,
      ].join('|');
      const prevSent = todoAdvanceRecent.get(lockKey);
      if (prevSent && prevSent.sig === sig && nowMs - prevSent.at < TODO_ADVANCE_COOLDOWN_MS) {
        const err = buildDossierError(
          'An identical todo advance request was just sent to Coordinator.',
          { code: 'recently_requested', statusCode: 409 },
        );
        err.deduplicated = true;
        throw err;
      }

      const rawAppLoc = typeof resolveAppLocale === 'function' ? resolveAppLocale() : 'en';
      const effLoc = rawAppLoc === 'zh-CN' || rawAppLoc === 'zh-TW' ? rawAppLoc : 'en';
      const localId = getTaskDisplayId(targetTask);
      const cleanTaskTitle = sanitizeSingleLineTaskText(targetTask.title || localId, 120) || localId;
      const briefDisplayPath = targetTask.briefPath || loc.relBriefPath;
      const { leadingCommand, remainingNote } = splitLeadingSlashCommandFromNote(cleanNote);
      const quotedNote = remainingNote ? quoteCustomNote(remainingNote) : '';
      const { sendTitle, message } = buildTodoAdvanceCoordinatorPrompt({
        localId,
        title: cleanTaskTitle,
        status: normalizeTaskStatus(targetTask.status, 'active'),
        issueRef: String(targetTask.issueRef || '').trim(),
        briefPath: briefDisplayPath,
        todos: verifyRes.matchedTodos,
        leadingCommand,
        quotedNote,
        locale: effLoc,
      });

      const targetProjectId =
        latestCoordRecord?.projectId && latestCoordRecord.projectId !== 'outside-of-project'
          ? latestCoordRecord.projectId
          : scopeCtx.projectId && scopeCtx.projectId !== 'outside-of-project'
            ? scopeCtx.projectId
            : '';

      try {
        await invokeAgentApiSend({
          conversationId: registeredCoordId,
          message,
          title: sendTitle,
          projectId: targetProjectId,
          timeoutMs: 12000,
        });
      } catch (err) {
        if (targetProjectId && !err?.isTimeout && err?.code !== 'ENOENT') {
          try {
            await invokeAgentApiSend({
              conversationId: registeredCoordId,
              message,
              title: sendTitle,
              projectId: '',
              timeoutMs: 10000,
            });
          } catch (retryErr) {
            throw buildDossierError(
              retryErr?.message || 'Failed to deliver todo advance request to Coordinator.',
              { code: retryErr?.code ? String(retryErr.code) : 'send_failed', statusCode: 500 },
            );
          }
        } else {
          throw buildDossierError(
            err?.message || 'Failed to deliver todo advance request to Coordinator.',
            { code: err?.code ? String(err.code) : 'send_failed', statusCode: 500 },
          );
        }
      }

      // Record cooldown ONLY after successful delivery
      todoAdvanceRecent.set(lockKey, { at: Date.now(), sig });
      pruneTodoAdvanceRecent();

      return {
        ok: true,
        action: 'advance_todos',
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: registeredCoordId,
        taskId: localId,
        sentCount: verifyRes.matchedTodos.length,
        todoIndices: verifyRes.matchedTodos.map((td) => td.todoIndex),
        briefPath: briefDisplayPath,
        sentAt: new Date().toISOString(),
      };
    } finally {
      todoAdvanceInFlight.delete(lockKey);
    }
  }

  function isTrivialReadonlyProbeThread(th) {
    if (!th || typeof th !== 'object') return false;
    const tType = String(th.threadType || '').trim().toLowerCase();
    const steps = Number(th.toolStepCount || 0);
    const summaryLen = String(th.completionSummary || th.lastSummary || '').trim().length;
    return tType === 'readonly' && steps <= 1 && summaryLen < 40;
  }

  function getLinkedThreadFinishedMs(th) {
    if (!th || typeof th !== 'object') return 0;
    return Math.max(
      parseIsoTimestampMs(th.lastCompletedAt),
      parseIsoTimestampMs(th.archivedAt),
      th.archived ? parseIsoTimestampMs(th.updatedAt) : 0,
    );
  }

  async function healOrCheckRunningRefreshOnTask(
    db,
    scopeCtx,
    targetTask,
    briefPathOverride = '',
    { lockCheckNowMs = Date.now() } = {},
  ) {
    let cur = targetTask;
    const bg = cur?.lastDossierRefresh;
    if (bg?.status === 'running' && bg?.threadId) {
      const sideT = queryThreadById(db, bg.threadId, { includeTaskPrompt: false });
      if (sideT?.archived) {
        if (
          (!sideT.dossierRefreshStatus || sideT.dossierRefreshStatus === 'running') &&
          typeof probeTaskDossierRefreshThread === 'function'
        ) {
          await probeTaskDossierRefreshThread(bg.threadId).catch(() => null);
        } else {
          syncTaskLastDossierRefreshFromArchivedThread(db, scopeCtx, cur, sideT, briefPathOverride);
        }
      } else if (!sideT || typeof probeTaskDossierRefreshThread === 'function') {
        const probeRes =
          typeof probeTaskDossierRefreshThread === 'function'
            ? await probeTaskDossierRefreshThread(bg.threadId).catch(() => null)
            : { exists: false };
        if (probeRes?.alreadyArchived && probeRes.thread) {
          syncTaskLastDossierRefreshFromArchivedThread(
            db,
            scopeCtx,
            cur,
            probeRes.thread,
            briefPathOverride,
          );
        } else if (!sideT || (probeRes && probeRes.exists === false)) {
          const activeLock = queryActiveInFlightLockInDb(db, {
            lockKind: 'task_dossier_refresh',
            lockKey: cur.taskKey,
            nowMs: lockCheckNowMs,
            pidGraceMs: 2000,
            isPidAliveFn: typeof isProcessAlive === 'function' ? isProcessAlive : undefined,
          });
          if (!activeLock || probeRes?.exists === false) {
            const recoverLock = claimInFlightLockInDb(db, {
              lockKind: 'task_dossier_refresh',
              lockKey: cur.taskKey,
              ownerPid: process.pid,
              claimToken: randomUUID(),
              state: 'active',
              nowMs: lockCheckNowMs,
              ttlMs: 5000,
              isPidAliveFn: typeof isProcessAlive === 'function' ? isProcessAlive : undefined,
            });
            if (recoverLock.claimed) {
              updateTaskLastDossierRefreshInDb(db, cur.taskKey, (prev) => {
                if (!prev || prev.threadId !== bg.threadId || prev.status !== 'running') {
                  return undefined;
                }
                return {
                  ...prev,
                  status: 'failed',
                  finishedAt: new Date().toISOString(),
                  errorCode: 'thread_not_found',
                  error: 'Background dossier refresh thread no longer exists.',
                };
              });
              releaseInFlightLockInDb(db, {
                lockKind: 'task_dossier_refresh',
                lockKey: cur.taskKey,
                claimToken: recoverLock.claimToken,
                preserveTombstone: false,
              });
            }
          }
        }
      }
      cur = queryTasksByKeys(db, [cur.taskKey])[cur.taskKey] || cur;
    }
    return cur;
  }

  async function startBackgroundDossierRefreshLocked({
    db = null,
    scopeCtx,
    task,
    params = {},
    registeredCoordId = '',
    triggerSource = 'manual',
    autoReason = '',
    briefPathOverride = '',
    projectLockToken = '',
    projectLockTtlMs = DOSSIER_AUTO_PROJECT_LOCK_TTL_MS,
  }) {
    const activeDb = db || openStoreDb();
    const effTriggerSource = triggerSource === 'auto' ? 'auto' : 'manual';
    const cleanAutoReason = String(autoReason || '').trim();
    const cleanProjectLockToken = String(projectLockToken || '').trim();
    const effProjectLockTtlMs = Math.max(
      1000,
      Number(projectLockTtlMs) || DOSSIER_AUTO_PROJECT_LOCK_TTL_MS,
    );
    let rawEngine = '';
    if (params.engine !== undefined && params.engine !== null && String(params.engine).trim()) {
      try {
        rawEngine = normalizeEngineType(params.engine);
      } catch {
        throw buildDossierError(
          `Invalid engine "${params.engine}". Expected "antigravity", "codex", or "claude".`,
          { code: 'invalid_request', statusCode: 400 },
        );
      }
    }
    const requestedRefreshMode = normalizeOptionalDossierRefreshMode(params.refreshMode);
    if (typeof dispatchThread !== 'function') {
      throw new Error('dispatchThread is not configured.');
    }

    const expectedProjId = scopeCtx.rawProjId || scopeCtx.projectId;
    let curTask = task?.taskKey
      ? resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, task.taskKey, {
          expectedProjectId: expectedProjId,
        })
      : resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
          expectedProjectId: expectedProjId,
        });
    curTask = await healOrCheckRunningRefreshOnTask(activeDb, scopeCtx, curTask, briefPathOverride);

    if (curTask.lastDossierRefresh?.status === 'running') {
      const existingPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, curTask, {
        briefPathOverride,
      });
      return {
        ok: true,
        action: 'refresh_background',
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: registeredCoordId,
        deduplicated: true,
        backgroundRefresh: existingPayload.backgroundRefresh,
        refresh: existingPayload.backgroundRefresh,
        task: existingPayload.task,
        dossier: existingPayload.dossier,
      };
    }

    const lockClaimToken = randomUUID();
    const atomicClaim = runInWriteTransaction(activeDb, (txDb) => {
      const txNowMs = Date.now();
      const txStartedAt = new Date(txNowMs).toISOString();
      const txCurTask = queryTasksByKeys(txDb, [curTask.taskKey])[curTask.taskKey] || null;
      if (!txCurTask || !isSameTaskScopeKey(txCurTask.workspaceKey, scopeCtx.scopeKey)) {
        return { ok: false, abortReason: 'task_not_found' };
      }
      if (txCurTask.lastDossierRefresh?.status === 'running') {
        return { ok: false, deduplicatedCurTask: txCurTask };
      }

      if (effTriggerSource === 'auto' && cleanProjectLockToken) {
        const renewBeforeClaim = claimInFlightLockInDb(txDb, {
          lockKind: 'task_dossier_auto_project',
          lockKey: scopeCtx.scopeKey,
          ownerPid: process.pid,
          claimToken: cleanProjectLockToken,
          state: 'active',
          meta: { scopeKey: scopeCtx.scopeKey, taskKey: txCurTask.taskKey, reason: cleanAutoReason },
          nowMs: txNowMs,
          ttlMs: effProjectLockTtlMs,
          allowSameClaimToken: 'existing_only',
          isPidAliveFn: typeof isProcessAlive === 'function' ? isProcessAlive : undefined,
        });
        if (!renewBeforeClaim.claimed) {
          return { ok: false, abortReason: 'project_lock_lost' };
        }
        const syncScopeTasks = queryTasksByScope(txDb, scopeCtx.scopeKey, {
          includeArchived: true,
        });
        for (const otherTask of syncScopeTasks) {
          if (!otherTask || !otherTask.taskKey || otherTask.taskKey === txCurTask.taskKey) continue;
          const otherLock = queryActiveInFlightLockInDb(txDb, {
            lockKind: 'task_dossier_refresh',
            lockKey: otherTask.taskKey,
            nowMs: txNowMs,
            pidGraceMs: 2000,
            isPidAliveFn: typeof isProcessAlive === 'function' ? isProcessAlive : undefined,
          });
          if (otherTask.lastDossierRefresh?.status === 'running' || otherLock) {
            return {
              ok: false,
              abortReason: 'project_concurrency_busy',
              blockingTaskKey: otherTask.taskKey,
            };
          }
        }
      }

      const lockRes = claimInFlightLockInDb(txDb, {
        lockKind: 'task_dossier_refresh',
        lockKey: txCurTask.taskKey,
        ownerPid: process.pid,
        claimToken: lockClaimToken,
        state: 'active',
        meta: {
          taskKey: txCurTask.taskKey,
          taskLocalId: getTaskDisplayId(txCurTask),
          localId: '',
          startedAt: txStartedAt,
          triggerSource: effTriggerSource,
          autoReason: cleanAutoReason,
        },
        nowMs: txNowMs,
        ttlMs: 120_000,
        isPidAliveFn: typeof isProcessAlive === 'function' ? isProcessAlive : undefined,
      });
      return { ok: true, lockRes, curTask: txCurTask, startedAt: txStartedAt };
    });

    if (atomicClaim.abortReason === 'task_not_found') {
      resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, curTask.taskKey, {
        expectedProjectId: expectedProjId,
      });
    }
    if (atomicClaim.deduplicatedCurTask) {
      const dedupPayload = buildTaskDossierPayloadFromDb(
        activeDb,
        scopeCtx,
        atomicClaim.deduplicatedCurTask,
        { briefPathOverride },
      );
      return {
        ok: true,
        action: 'refresh_background',
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: registeredCoordId,
        deduplicated: true,
        backgroundRefresh: dedupPayload.backgroundRefresh,
        refresh: dedupPayload.backgroundRefresh,
        task: dedupPayload.task,
        dossier: dedupPayload.dossier,
      };
    }
    if (atomicClaim.abortReason) {
      return {
        ok: true,
        action: 'refresh_background',
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: registeredCoordId,
        deduplicated: true,
        reason: atomicClaim.abortReason,
        ...(atomicClaim.blockingTaskKey ? { blockingTaskKey: atomicClaim.blockingTaskKey } : {}),
      };
    }

    curTask = atomicClaim.curTask;
    const startedAt = atomicClaim.startedAt;
    const lockRes = atomicClaim.lockRes;
    if (!lockRes.claimed) {
      const racedTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, curTask.taskKey, {
        expectedProjectId: expectedProjId,
      });
      const racedPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, racedTask, {
        briefPathOverride,
      });
      let holderMeta = {};
      if (lockRes.existing?.meta_json) {
        try {
          holderMeta = JSON.parse(lockRes.existing.meta_json) || {};
        } catch {
          holderMeta = {};
        }
      }
      const dedupBg =
        racedPayload.backgroundRefresh && racedPayload.backgroundRefresh.status === 'running'
          ? racedPayload.backgroundRefresh
          : {
              status: 'running',
              threadId: String(holderMeta.threadId || ''),
              localId: String(holderMeta.localId || ''),
              conversationId: String(holderMeta.conversationId || ''),
              engine: getThreadEngineType({
                engine: holderMeta.engine,
                conversationId: holderMeta.conversationId,
              }),
              triggerSource: holderMeta.triggerSource === 'auto' ? 'auto' : 'manual',
              autoReason: String(holderMeta.autoReason || ''),
              startedAt: String(holderMeta.startedAt || startedAt),
              finishedAt: '',
              baseSha256: String(holderMeta.baseSha256 || racedPayload.dossier.contentSha256 || ''),
              currentSha256: String(racedPayload.dossier.contentSha256 || ''),
              appliedAt: '',
              errorCode: '',
              error: '',
              activeTool: '',
              toolStepCount: 0,
              hasCandidate: false,
              candidateBytes: 0,
              candidatePreview: '',
              dismissedAt: '',
            };
      return {
        ok: true,
        action: 'refresh_background',
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: registeredCoordId,
        deduplicated: true,
        backgroundRefresh: dedupBg,
        refresh: dedupBg,
        task: racedPayload.task,
        dossier: racedPayload.dossier,
      };
    }

    let handedOffToThread = false;
    try {
      const baseDir = resolveEffectiveBaseDir(scopeCtx);
      const repoRoot = scopeCtx.scopeCoord?.repoRoot || baseDir;
      const loc = resolveTaskDossierLocation({
        task: curTask,
        baseDir,
        scopeKey: scopeCtx.scopeKey,
        briefPathOverride,
      });
      const baseSnapshot = withMemoryLock(loc.absPath, () => {
        const latestInLock =
          queryTasksByKeys(activeDb, [curTask.taskKey])[curTask.taskKey] || curTask;
        const ledger = normalizeDossierWriteLedger(latestInLock.dossierWriteLedger);
        const baseLedgerSeq = ledger.reduce((acc, item) => Math.max(acc, Number(item.seq) || 0), 0);
        const freshCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, {
          maxBytes: 0,
        });
        if (!freshCheck.exists) {
          return {
            exists: false,
            content: '',
            sha256: '',
            baseLedgerSeq,
            task: latestInLock,
          };
        }
        if (freshCheck.byteSize > TASK_DOSSIER_MAX_BYTES) {
          throw buildDossierError(
            `Existing dossier "${loc.relBriefPath}" exceeds 256 KB limit (${freshCheck.byteSize} bytes).`,
            { code: 'FILE_TOO_LARGE', statusCode: 400 },
          );
        }
        const content = normalizeEol(readFileSync(freshCheck.absPath, 'utf8'));
        return {
          exists: true,
          content,
          sha256: computeDossierContentSha256(content),
          baseLedgerSeq,
          task: latestInLock,
        };
      });
      curTask = baseSnapshot.task || curTask;
      const dossierContent = baseSnapshot.content;
      const baseSha256 = baseSnapshot.sha256;
      const baseExists = baseSnapshot.exists;
      const baseLedgerSeq = baseSnapshot.baseLedgerSeq;
      const effectiveRefreshMode =
        requestedRefreshMode ||
        (baseExists && !isTaskDossierEmptyOrTemplate(dossierContent) ? 'delta' : 'full');
      const effectiveRefreshProtocol =
        effectiveRefreshMode === 'delta' ? 'delta_v1' : 'full_v1';

      const linkedIds = Array.isArray(curTask.threadIds) ? curTask.threadIds : [];
      const linkedRaw =
        linkedIds.length > 0
          ? queryThreadsByIds(activeDb, linkedIds, { includeTaskPrompt: false }).filter(
              (th) => !isTaskDossierRefreshThread(th),
            )
          : [];
      const singleCtx = buildSingleTaskFormatCtxFromDb(activeDb, curTask, linkedRaw, {
        preloadedCoord: scopeCtx.scopeCoord,
      });
      const decoratedLinked = linkedRaw
        .map((th) => decorateThreadRecord(th, singleCtx))
        .filter(Boolean);

      const appLoc = typeof resolveAppLocale === 'function' ? resolveAppLocale() : 'en';
      const isZh = appLoc === 'zh-CN' || appLoc === 'zh-TW';
      const taskLocalId = getTaskDisplayId(curTask);
      const effectiveNote =
        params.message ||
        params.reason ||
        (effTriggerSource === 'auto' && cleanAutoReason
          ? isZh
            ? `[自动后台刷新] 触发原因: ${cleanAutoReason}`
            : `[Auto background refresh] Triggered by ${cleanAutoReason}`
          : '');
      const prevLastSuccessAt = resolveLastSuccessfulRefreshIso(curTask.lastDossierRefresh);
      const refreshPrompt = buildDossierRefreshPrompt({
        task: curTask,
        dossierContent,
        briefPath: curTask.briefPath || loc.relBriefPath,
        linkedThreads: decoratedLinked,
        docs: curTask.docs,
        userNote: effectiveNote,
        locale: appLoc,
        baseDir,
        repoRoot,
        lastSuccessfulRefreshAt: prevLastSuccessAt,
        refreshMode: effectiveRefreshMode,
      });
      const promptBytes = Buffer.byteLength(refreshPrompt, 'utf8');
      const sideTitle = isZh
        ? `[${taskLocalId}] 后台汇总任务档案`
        : `[${taskLocalId}] Background Dossier Refresh`;
      const targetProjectId =
        scopeCtx.projectId && scopeCtx.projectId !== 'outside-of-project' ? scopeCtx.projectId : '';

      const dispatched = await dispatchThread({
        workspacePath: scopeCtx.workspacePath || baseDir || '',
        workspaceKey: scopeCtx.scopeKey,
        coordinatorId: registeredCoordId,
        projectId: targetProjectId,
        title: sideTitle,
        taskPrompt: refreshPrompt,
        threadType: 'readonly',
        createWorktree: false,
        ephemeral: true,
        ...(rawEngine ? { engine: rawEngine } : {}),
        ...(typeof params.model === 'string' && params.model.trim()
          ? { model: params.model.trim() }
          : {}),
        ...(typeof params.reasoningEffort === 'string' && params.reasoningEffort.trim()
          ? { reasoningEffort: params.reasoningEffort.trim() }
          : {}),
        ...(typeof params.effort === 'string' && params.effort.trim()
          ? { effort: params.effort.trim() }
          : {}),
        taskId: curTask.taskKey,
        purpose: THREAD_PURPOSE_TASK_DOSSIER_REFRESH,
        skipTaskLink: true,
        rawPromptMode: true,
        extraMeta: {
          dossierRefreshTaskKey: curTask.taskKey,
          dossierRefreshTaskLocalId: taskLocalId,
          dossierRefreshBriefPath: loc.relBriefPath,
          dossierBaseSha256: baseSha256,
          dossierBaseLedgerSeq: baseLedgerSeq,
          dossierBaseExists: baseExists,
          dossierRefreshStatus: 'running',
          dossierRefreshStartedAt: startedAt,
          dossierRefreshLockToken: lockClaimToken,
          dossierRefreshTriggerSource: effTriggerSource,
          dossierRefreshAutoReason: cleanAutoReason,
          dossierPromptBytes: promptBytes,
          dossierRefreshMode: effectiveRefreshMode,
          dossierRefreshProtocol: effectiveRefreshProtocol,
        },
      });
      handedOffToThread = Boolean(dispatched?.threadId);

      const actualEngine = getThreadEngineType(dispatched);
      const actualLocalId = String(
        getThreadDisplayId(dispatched) || dispatched.localId || dispatched.displayId || '',
      ).trim();
      const effectiveCfg =
        typeof getEffectiveDossierAutoRefreshSettings === 'function'
          ? getEffectiveDossierAutoRefreshSettings(scopeCtx.scopeKey, baseDir)
          : DOSSIER_AUTO_REFRESH_DEFAULTS;
      const runMode =
        effTriggerSource === 'auto'
          ? String(effectiveCfg?.mode || DOSSIER_AUTO_REFRESH_DEFAULTS.mode)
          : 'manual';
      const runModel = String(
        dispatched.modelDisplayName ||
          dispatched.codex?.model ||
          dispatched.claude?.model ||
          dispatched.resolvedModel ||
          dispatched.model ||
          params.model ||
          '',
      )
        .replace(/\u00b7+/g, '-')
        .trim();
      const runningRecord = {
        status: 'running',
        mode: runMode,
        threadId: dispatched.threadId,
        localId: actualLocalId,
        conversationId: String(dispatched.conversationId || ''),
        engine: actualEngine,
        model: runModel,
        summary: '',
        triggerSource: effTriggerSource,
        autoReason: cleanAutoReason,
        startedAt,
        finishedAt: '',
        baseSha256,
        currentSha256: baseSha256,
        appliedAt: '',
        errorCode: '',
        error: '',
        activeTool: String(dispatched.activeTool || ''),
        toolStepCount: Number(dispatched.toolStepCount) || 0,
        hasCandidate: false,
        candidateBytes: 0,
        candidatePreview: '',
        promptBytes,
        refreshMode: effectiveRefreshMode,
        refreshProtocol: effectiveRefreshProtocol,
        ...(prevLastSuccessAt ? { lastSuccessfulRefreshAt: prevLastSuccessAt } : {}),
        requireReview: Boolean(effectiveCfg?.requireReview),
        dismissedAt: '',
      };

      let replacedDraftStatus = false;
      updateTaskLastDossierRefreshInDb(activeDb, curTask.taskKey, (current) => {
        if (
          current &&
          current.threadId === dispatched.threadId &&
          current.status &&
          current.status !== 'running'
        ) {
          return undefined;
        }
        if (current && (current.status === 'pending_review' || current.status === 'conflict')) {
          replacedDraftStatus = true;
        }
        return runningRecord;
      });
      if (replacedDraftStatus) {
        cleanupTaskDossierDraftFiles({
          stateDir: typeof getStateDir === 'function' ? getStateDir() : '',
          scopeKey: scopeCtx.scopeKey,
          task: curTask,
        });
      }
      if (effTriggerSource === 'auto') {
        updateTaskDossierFieldsInDb(activeDb, curTask.taskKey, {
          extraUpdater: (extra) => {
            extra.lastDossierAutoTriggerAt = startedAt;
            return extra;
          },
        });
      }

      const afterT = queryThreadById(activeDb, dispatched.threadId, { includeTaskPrompt: false });
      const afterCliState =
        afterT && getThreadEngineType(afterT) === 'claude' ? afterT.claude : afterT?.codex;
      if (
        afterT &&
        !afterT.archived &&
        (afterT.runState === 'RUN_STATE_IDLE' || afterCliState?.abnormalExit) &&
        typeof finalizeTaskDossierRefreshThread === 'function'
      ) {
        await finalizeTaskDossierRefreshThread({
          threadId: afterT.threadId,
          exitCode: afterCliState?.exitCode ?? null,
          exitSignal: afterCliState?.exitSignal || '',
          canceled: Boolean(afterT.canceledAt || afterT.dossierCancelRequestedAt),
        }).catch(() => {});
      } else if (afterT && !afterT.archived && afterT.dossierRefreshStatus === 'running') {
        claimInFlightLockInDb(activeDb, {
          lockKind: 'task_dossier_refresh',
          lockKey: curTask.taskKey,
          ownerPid: process.pid,
          claimToken: lockClaimToken,
          allowSameClaimToken: 'existing_only',
          state: 'active',
          meta: {
            taskKey: curTask.taskKey,
            taskLocalId: getTaskDisplayId(curTask),
            localId: actualLocalId,
            threadId: dispatched.threadId,
            conversationId: String(dispatched.conversationId || ''),
            engine: actualEngine,
            triggerSource: effTriggerSource,
            autoReason: cleanAutoReason,
            startedAt,
            baseSha256,
          },
          nowMs: Date.now(),
          ttlMs: 120_000,
          isPidAliveFn: typeof isProcessAlive === 'function' ? isProcessAlive : undefined,
        });
      }

      const refreshedTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, curTask.taskKey, {
        expectedProjectId: expectedProjId,
      });
      const refreshedPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, refreshedTask, {
        briefPathOverride,
      });
      return {
        ok: true,
        action: 'refresh_background',
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: registeredCoordId,
        deduplicated: false,
        backgroundRefresh: refreshedPayload.backgroundRefresh,
        refresh: refreshedPayload.backgroundRefresh,
        task: refreshedPayload.task,
        dossier: refreshedPayload.dossier,
      };
    } catch (err) {
      if (!handedOffToThread) {
        try {
          releaseInFlightLockInDb(activeDb, {
            lockKind: 'task_dossier_refresh',
            lockKey: curTask.taskKey,
            claimToken: lockClaimToken,
            preserveTombstone: false,
          });
        } catch {
          // Best-effort lock cleanup
        }
      }
      throw err;
    }
  }

  /**
   * Layer 2 throttled background AI auto-refresh scheduler with anti-recursion, mode/scope,
   * initialized-dossier, substantive-delta, per-task cooldown, and project concurrency=1 guards.
   */
  async function maybeScheduleAutoDossierRefresh({
    scopeKey = '',
    taskKey = '',
    reason = '',
    thread = null,
    worktreeRemoved = false,
    nowMs = Date.now(),
    projectLockTtlMs = DOSSIER_AUTO_PROJECT_LOCK_TTL_MS,
  } = {}) {
    try {
      // Guard 1: Anti-recursion
      if (thread && isTaskDossierRefreshThread(thread)) {
        return { ok: true, scheduled: false, reason: 'internal_refresh_thread' };
      }
      const normReason = String(reason || '').trim().toLowerCase();
      if (!normReason || normReason === 'task_dossier_refresh') {
        return { ok: true, scheduled: false, reason: 'internal_refresh_thread' };
      }

      // Guard 2: Mode, Scope, Active Coordinator & Initialized Dossier Check
      const cleanScope = normalizeTaskScopeKey(scopeKey);
      const cleanTaskKey = String(taskKey || '').trim();
      if (!cleanScope || !cleanTaskKey) {
        return { ok: true, scheduled: false, reason: 'missing_scope_or_task' };
      }
      if (typeof dispatchThread !== 'function') {
        return { ok: true, scheduled: false, reason: 'dispatch_unavailable' };
      }

      const effectiveCfg =
        typeof getEffectiveDossierAutoRefreshSettings === 'function'
          ? getEffectiveDossierAutoRefreshSettings(cleanScope)
          : DOSSIER_AUTO_REFRESH_DEFAULTS;
      const mode = DOSSIER_AUTO_REFRESH_MODES.has(effectiveCfg?.mode)
        ? effectiveCfg.mode
        : DOSSIER_AUTO_REFRESH_DEFAULTS.mode;
      const cooldownMs =
        clampDossierCooldownMs(effectiveCfg?.cooldownMs) ?? DOSSIER_AUTO_REFRESH_DEFAULTS.cooldownMs;

      if (mode === 'off') {
        return { ok: true, scheduled: false, reason: 'mode_off' };
      }
      if (mode === 'complete_only') {
        const allowedCompleteOnly =
          normReason === 'task_completed' ||
          (normReason === 'thread_archived' && Boolean(worktreeRemoved));
        if (!allowedCompleteOnly) {
          return { ok: true, scheduled: false, reason: 'mode_complete_only_skip' };
        }
      } else if (
        normReason !== 'thread_completed' &&
        normReason !== 'thread_archived' &&
        normReason !== 'task_completed'
      ) {
        return { ok: true, scheduled: false, reason: 'unsupported_reason' };
      }

      const db = openStoreDb();
      const coord = queryCoordinatorByScope(db, cleanScope);
      const registeredCoordId = String(coord?.conversationId || '').trim();
      if (!coord || !registeredCoordId || (coord.key && !isSameTaskScopeKey(coord.key, cleanScope))) {
        return { ok: true, scheduled: false, reason: 'no_coordinator' };
      }

      // Guard A: Yield cleanly when project Coordinator is currently executing a live turn
      if (typeof probeCoordinatorLiveState === 'function') {
        try {
          const coordLive = await probeCoordinatorLiveState(registeredCoordId, { timeoutMs: 450 });
          if (coordLive?.isRunning === true) {
            return { ok: true, scheduled: false, reason: 'coordinator_running' };
          }
        } catch {
          // Fail-open when live probe is unavailable or throws
        }
      }

      if (typeof getEffectiveAutoDossierEngineConfig === 'function') {
        const engCfg = getEffectiveAutoDossierEngineConfig(
          cleanScope,
          coord?.repoRoot || coord?.workspacePath || '',
        );
        if (engCfg?.readonlyEngine === 'claude' && engCfg?.claudeTransport === 'ssh') {
          return { ok: true, scheduled: false, reason: 'claude_ssh_auto_refresh_forbidden' };
        }
      } else if (thread?.engine === 'claude' && thread?.claude?.transport === 'ssh') {
        return { ok: true, scheduled: false, reason: 'claude_ssh_auto_refresh_forbidden' };
      }

      const targetTask = queryTasksByKeys(db, [cleanTaskKey])[cleanTaskKey] || null;
      if (!targetTask || !isSameTaskScopeKey(targetTask.workspaceKey, cleanScope)) {
        return { ok: true, scheduled: false, reason: 'task_not_found' };
      }
      if (
        targetTask.lastDossierRefresh?.status === 'pending_review' &&
        !String(targetTask.lastDossierRefresh?.dismissedAt || '').trim()
      ) {
        return { ok: true, scheduled: false, reason: 'pending_review_exists' };
      }

      const autoScopeCtx = {
        reg: makeDbAuthCtx(db),
        scopeKey: cleanScope,
        projectId:
          targetTask.projectId && targetTask.projectId !== 'outside-of-project'
            ? targetTask.projectId
            : coord?.projectId && coord.projectId !== 'outside-of-project'
              ? coord.projectId
              : '',
        coordinatorId: registeredCoordId,
        scopeCoord: coord,
        workspacePath: coord?.repoRoot || coord?.workspacePath || '',
        rawWsKey: cleanScope,
        rawCoordId: registeredCoordId,
        rawConvId: '',
        rawProjId: '',
      };

      const baseDir = resolveEffectiveBaseDir(autoScopeCtx);
      if (baseDir && !existsSync(baseDir)) {
        return { ok: true, scheduled: false, reason: 'dossier_missing' };
      }
      const loc = resolveTaskDossierLocation({
        task: targetTask,
        baseDir,
        scopeKey: cleanScope,
      });
      if (!loc.exists) {
        return { ok: true, scheduled: false, reason: 'dossier_missing' };
      }

      const computeLastManualWriteMs = (candTask) => {
        let latestMs = parseIsoTimestampMs(candTask?.lastManualOrCoordWriteAt);
        for (const entry of candTask?.dossierWriteLedger || []) {
          if (
            entry &&
            (entry.kind === 'coordinator_update' ||
              entry.kind === 'todo_edit' ||
              entry.kind === 'todo_crud' ||
              entry.kind === 'review_apply')
          ) {
            latestMs = Math.max(latestMs, parseIsoTimestampMs(entry.ts));
          }
        }
        return latestMs;
      };

      const checkSubstantiveAndCooldown = (candidateTask) => {
        // Guard B: 120s quiet window after manual/coordinator dossier or todo writes (tolerate monotonic nextIsoAfter slack up to 5s)
        const lastManualWriteMs = computeLastManualWriteMs(candidateTask);
        const manualWriteDeltaMs = lastManualWriteMs > 0 ? nowMs - lastManualWriteMs : NaN;
        if (
          lastManualWriteMs > 0 &&
          manualWriteDeltaMs >= -5_000 &&
          manualWriteDeltaMs < DOSSIER_RECENT_MANUAL_WRITE_SILENCE_MS
        ) {
          return {
            pass: false,
            reason: 'recent_manual_write',
            retryAfterMs: Math.min(
              DOSSIER_RECENT_MANUAL_WRITE_SILENCE_MS,
              Math.max(0, DOSSIER_RECENT_MANUAL_WRITE_SILENCE_MS - manualWriteDeltaMs),
            ),
          };
        }

        // Guard C / 3: Substantive Delta Check anchored on max(lastSuccessfulRefreshAt, lastCoordinatorSyncedAt)
        const linkedIds = Array.isArray(candidateTask.threadIds) ? candidateTask.threadIds : [];
        const dbLinked =
          linkedIds.length > 0
            ? queryThreadsByIds(db, linkedIds, { includeTaskPrompt: false }).filter(
                (th) => th && !isTaskDossierRefreshThread(th),
              )
            : [];
        const mergedById = new Map(dbLinked.map((th) => [th.threadId, th]));
        if (thread?.threadId && mergedById.has(thread.threadId) && !isTaskDossierRefreshThread(thread)) {
          const prev = mergedById.get(thread.threadId);
          mergedById.set(thread.threadId, {
            ...prev,
            ...thread,
            toolStepCount: Math.max(Number(prev?.toolStepCount) || 0, Number(thread?.toolStepCount) || 0),
          });
        }
        const linkedThreads = [...mergedById.values()];
        const lastAttemptFinishedMs = parseIsoTimestampMs(
          candidateTask.lastDossierRefresh?.finishedAt,
        );
        const lastSuccessMs = parseIsoTimestampMs(
          resolveLastSuccessfulRefreshIso(candidateTask.lastDossierRefresh),
        );
        const lastCoordSyncedMs = parseIsoTimestampMs(candidateTask.lastCoordinatorSyncedAt);
        const incrementalWatermarkMs = Math.max(lastSuccessMs, lastCoordSyncedMs);

        const finishedLinkedSince = linkedThreads.filter((th) => {
          const isFinished = Boolean(th.lastCompletedAt || th.archived || th.archivedAt);
          if (!isFinished) return false;
          if (incrementalWatermarkMs === 0) return true;
          return getLinkedThreadFinishedMs(th) > incrementalWatermarkMs;
        });
        const substantiveSince = finishedLinkedSince.filter(
          (th) => !isTrivialReadonlyProbeThread(th),
        );

        if (normReason === 'thread_completed' || normReason === 'thread_archived') {
          if (thread && isTrivialReadonlyProbeThread(thread) && substantiveSince.length === 0) {
            return { pass: false, reason: 'trivial_readonly_probe' };
          }
          if (substantiveSince.length === 0) {
            return { pass: false, reason: 'no_substantive_delta' };
          }
        } else if (normReason === 'task_completed') {
          const completedMs = parseIsoTimestampMs(
            candidateTask.completedAt || candidateTask.statusUpdatedAt,
          );
          const hasPostCompletionRefresh =
            incrementalWatermarkMs > 0 && completedMs > 0 && incrementalWatermarkMs >= completedMs;
          if (finishedLinkedSince.length === 0 && hasPostCompletionRefresh) {
            return { pass: false, reason: 'no_substantive_delta' };
          }
        }

        // Guard 4: Per-Task Cooldown Window
        const startedMs = parseIsoTimestampMs(candidateTask.lastDossierRefresh?.startedAt);
        const autoTriggerMs = parseIsoTimestampMs(candidateTask.lastDossierAutoTriggerAt);
        const lastTouchMs = Math.max(startedMs, lastAttemptFinishedMs, autoTriggerMs);
        if (lastTouchMs > 0 && nowMs - lastTouchMs < cooldownMs) {
          return {
            pass: false,
            reason: 'cooldown',
            retryAfterMs: Math.max(0, cooldownMs - (nowMs - lastTouchMs)),
          };
        }

        return { pass: true };
      };

      const preCheck = checkSubstantiveAndCooldown(targetTask);
      if (!preCheck.pass) {
        return {
          ok: true,
          scheduled: false,
          reason: preCheck.reason,
          ...(preCheck.retryAfterMs !== undefined ? { retryAfterMs: preCheck.retryAfterMs } : {}),
        };
      }

      // Guard 5: Project-Wide Concurrency Cap = 1
      const effProjectLockTtlMs = Math.max(
        1000,
        Number(projectLockTtlMs) || DOSSIER_AUTO_PROJECT_LOCK_TTL_MS,
      );
      const lockCheckNowMs = Date.now();
      const projectLockToken = randomUUID();
      const projectLock = claimInFlightLockInDb(db, {
        lockKind: 'task_dossier_auto_project',
        lockKey: cleanScope,
        ownerPid: process.pid,
        claimToken: projectLockToken,
        state: 'active',
        meta: { scopeKey: cleanScope, taskKey: cleanTaskKey, reason: normReason },
        nowMs: lockCheckNowMs,
        ttlMs: effProjectLockTtlMs,
        isPidAliveFn: typeof isProcessAlive === 'function' ? isProcessAlive : undefined,
      });
      if (!projectLock.claimed) {
        return { ok: true, scheduled: false, reason: 'project_concurrency_busy' };
      }
      const verifyAndRenewProjectLock = () => {
        const renewRes = claimInFlightLockInDb(db, {
          lockKind: 'task_dossier_auto_project',
          lockKey: cleanScope,
          ownerPid: process.pid,
          claimToken: projectLockToken,
          state: 'active',
          meta: { scopeKey: cleanScope, taskKey: cleanTaskKey, reason: normReason },
          nowMs: Date.now(),
          ttlMs: effProjectLockTtlMs,
          allowSameClaimToken: 'existing_only',
          isPidAliveFn: typeof isProcessAlive === 'function' ? isProcessAlive : undefined,
        });
        return Boolean(renewRes?.claimed);
      };

      try {
        const scopeTasks = queryTasksByScope(db, cleanScope, { includeArchived: true });
        for (const scopeTask of scopeTasks) {
          if (!scopeTask || !scopeTask.taskKey) continue;
          if (!verifyAndRenewProjectLock()) {
            return { ok: true, scheduled: false, reason: 'project_lock_lost' };
          }
          const healedTask = await healOrCheckRunningRefreshOnTask(
            db,
            autoScopeCtx,
            scopeTask,
            '',
            { lockCheckNowMs: Date.now() },
          );
          if (!verifyAndRenewProjectLock()) {
            return { ok: true, scheduled: false, reason: 'project_lock_lost' };
          }
          const activeOtherLock = queryActiveInFlightLockInDb(db, {
            lockKind: 'task_dossier_refresh',
            lockKey: scopeTask.taskKey,
            nowMs: Date.now(),
            pidGraceMs: 2000,
            isPidAliveFn: typeof isProcessAlive === 'function' ? isProcessAlive : undefined,
          });
          const isRunning = healedTask.lastDossierRefresh?.status === 'running';
          if (scopeTask.taskKey !== cleanTaskKey) {
            if (isRunning || activeOtherLock) {
              return {
                ok: true,
                scheduled: false,
                reason: 'project_concurrency_busy',
                blockingTaskKey: scopeTask.taskKey,
              };
            }
          } else if (isRunning || activeOtherLock) {
            return {
              ok: true,
              scheduled: false,
              reason: 'already_running',
            };
          }
        }

        if (!verifyAndRenewProjectLock()) {
          return { ok: true, scheduled: false, reason: 'project_lock_lost' };
        }
        const freshTarget = queryTasksByKeys(db, [cleanTaskKey])[cleanTaskKey] || targetTask;
        if (
          freshTarget.lastDossierRefresh?.status === 'pending_review' &&
          !String(freshTarget.lastDossierRefresh?.dismissedAt || '').trim()
        ) {
          return { ok: true, scheduled: false, reason: 'pending_review_exists' };
        }
        const postCheck = checkSubstantiveAndCooldown(freshTarget);
        if (!postCheck.pass) {
          return {
            ok: true,
            scheduled: false,
            reason: postCheck.reason,
            ...(postCheck.retryAfterMs !== undefined
              ? { retryAfterMs: postCheck.retryAfterMs }
              : {}),
          };
        }

        try {
          const started = await startBackgroundDossierRefreshLocked({
            db,
            scopeCtx: autoScopeCtx,
            task: freshTarget,
            params: {},
            registeredCoordId,
            triggerSource: 'auto',
            autoReason: normReason,
            projectLockToken,
            projectLockTtlMs: effProjectLockTtlMs,
          });
          if (started.reason === 'project_lock_lost' || started.reason === 'project_concurrency_busy') {
            return {
              ok: true,
              scheduled: false,
              reason: started.reason,
              ...(started.blockingTaskKey ? { blockingTaskKey: started.blockingTaskKey } : {}),
            };
          }
          if (started.deduplicated) {
            return {
              ok: true,
              scheduled: false,
              reason: 'already_running',
              backgroundRefresh: started.backgroundRefresh,
            };
          }
          return {
            ok: true,
            scheduled: true,
            reason: normReason,
            backgroundRefresh: started.backgroundRefresh,
            task: started.task,
          };
        } catch (dispatchErr) {
          return {
            ok: true,
            scheduled: false,
            reason: 'dispatch_failed',
            error: dispatchErr?.message || String(dispatchErr),
          };
        }
      } finally {
        try {
          releaseInFlightLockInDb(db, {
            lockKind: 'task_dossier_auto_project',
            lockKey: cleanScope,
            claimToken: projectLockToken,
            preserveTombstone: false,
          });
        } catch {
          // Best-effort project concurrency lock cleanup
        }
      }
    } catch (err) {
      return {
        ok: true,
        scheduled: false,
        reason: 'auto_refresh_error',
        error: err?.message || String(err),
      };
    }
  }

  async function executeTaskDossierAction(params = {}) {
    const requestedAction = String(params?.action || '').trim().toLowerCase();
    const allowedActions = [
      'init',
      'attach_doc',
      'detach_doc',
      'refresh_by_coordinator',
      'refresh_background',
      'cancel_background_refresh',
      'apply_background_refresh',
      'dismiss_background_refresh',
      'apply_pending_review',
      'discard_pending_review',
      'toggle_todo',
      'add_todo',
      'edit_todo',
      'delete_todo',
      'reorder_todo',
      'advance_todos',
    ];
    if (!allowedActions.includes(requestedAction)) {
      throw buildDossierError(
        `Unsupported or missing dossier action: ${requestedAction || '(empty)'}. Expected one of: ${allowedActions.join(', ')}.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }
    normalizeOptionalDossierRefreshMode(params?.refreshMode);

    const blockTmpdirWrite = TMPDIR_BLOCKED_DOSSIER_ACTIONS.has(requestedAction);
    if (blockTmpdirWrite) {
      assertTaskScopeNotTmpdir(`tasks:executeTaskDossierAction(${requestedAction})`, params);
    }
    const authorized = await authorizeCoordinatorActionScope(
      params,
      `task_dossier_action(${requestedAction})`,
    );
    const { auth, db, scopeCtx } = authorized;
    if (blockTmpdirWrite) {
      assertTaskScopeNotTmpdir(`tasks:executeTaskDossierAction(${requestedAction})`, params, scopeCtx);
    }
    const activeDb = db || openStoreDb();
    const briefPathOverride = typeof params.briefPath === 'string' ? params.briefPath : '';
    const expectedProjId = scopeCtx.rawProjId || scopeCtx.projectId;

    if (TASK_TODO_ACTIONS.has(requestedAction)) {
      return mutateTaskDossierTodo({ ...params, action: requestedAction }, authorized);
    }

    if (requestedAction === 'advance_todos') {
      return advanceTaskDossierTodosToCoordinator(params, authorized);
    }

    if (requestedAction === 'init') {
      const existing = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      const baseDir = resolveEffectiveBaseDir(scopeCtx);
      const repoRoot = scopeCtx.scopeCoord?.repoRoot || baseDir;
      const initRes = ensureTaskDossierFileInitialized({
        db: activeDb,
        task: existing,
        baseDir,
        repoRoot,
        scopeKey: scopeCtx.scopeKey,
        briefPath: briefPathOverride,
      });
      const singleCtx = buildSingleTaskFormatCtxFromDb(activeDb, initRes.task, [], {
        preloadedCoord: scopeCtx.scopeCoord,
      });
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: auth.registeredCoordId,
        created: initRes.created,
        alreadyExisted: initRes.alreadyExisted,
        task: formatFullTaskResult(initRes.task, singleCtx),
        dossier: initRes.dossier,
      };
    }

    if (requestedAction === 'attach_doc') {
      const res = mutateAttachTaskDoc({ db: activeDb, scopeCtx, ...params });
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: auth.registeredCoordId,
        ...res,
      };
    }

    if (requestedAction === 'detach_doc') {
      const res = mutateDetachTaskDoc({ db: activeDb, scopeCtx, ...params });
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: auth.registeredCoordId,
        ...res,
      };
    }

    if (requestedAction === 'refresh_background') {
      const targetTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      return startBackgroundDossierRefreshLocked({
        db: activeDb,
        scopeCtx,
        task: targetTask,
        params,
        registeredCoordId: auth.registeredCoordId,
        triggerSource: 'manual',
        autoReason: '',
        briefPathOverride,
      });
    }

    if (requestedAction === 'cancel_background_refresh') {
      const targetTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      const explicitTid = String(params.threadId || '').trim();
      const taskBg = targetTask?.lastDossierRefresh;
      const targetThreadId =
        explicitTid ||
        (taskBg && taskBg.status === 'running' && taskBg.threadId ? String(taskBg.threadId).trim() : '');

      if (!targetThreadId) {
        if (taskBg && taskBg.status === 'running') {
          throw buildDossierError(
            'Background dossier refresh is still dispatching and cannot be canceled yet. Retry in a moment.',
            { code: 'refresh_dispatching', statusCode: 409 },
          );
        }
        const activeLock = queryActiveInFlightLockInDb(activeDb, {
          lockKind: 'task_dossier_refresh',
          lockKey: targetTask.taskKey,
          nowMs: Date.now(),
          pidGraceMs: 2000,
          isPidAliveFn: typeof isProcessAlive === 'function' ? isProcessAlive : undefined,
        });
        if (activeLock) {
          throw buildDossierError(
            'Background dossier refresh is still dispatching and cannot be canceled yet. Retry in a moment.',
            { code: 'refresh_dispatching', statusCode: 409 },
          );
        }
        if (taskBg && taskBg.status && taskBg.status !== 'running') {
          throw buildDossierError(
            `Background dossier refresh is not running (status: ${taskBg.status}).`,
            { code: 'refresh_not_running', statusCode: 409 },
          );
        }
        throw buildDossierError('No running background dossier refresh found for this task.', {
          code: 'refresh_not_found',
          statusCode: 404,
        });
      }

      let sideThread = queryThreadById(activeDb, targetThreadId, { includeTaskPrompt: false });
      if (!sideThread) {
        throw buildDossierError(
          `Background dossier refresh thread "${targetThreadId}" not found.`,
          { code: 'refresh_not_found', statusCode: 404 },
        );
      }
      if (sideThread.workspaceKey && !isSameTaskScopeKey(sideThread.workspaceKey, scopeCtx.scopeKey)) {
        throw buildDossierError(
          `Cross-project access denied: thread "${targetThreadId}" belongs to a different project scope.`,
          { code: 'forbidden_cross_project', statusCode: 403 },
        );
      }
      if (
        !isTaskDossierRefreshThread(sideThread) ||
        (sideThread.dossierRefreshTaskKey && sideThread.dossierRefreshTaskKey !== targetTask.taskKey)
      ) {
        throw buildDossierError(
          `Thread "${targetThreadId}" is not a background dossier refresh thread for task "${getTaskDisplayId(targetTask)}".`,
          { code: 'invalid_request', statusCode: 400 },
        );
      }

      if (sideThread.archived) {
        if (
          sideThread.dossierRefreshStatus === 'running' &&
          typeof finalizeTaskDossierRefreshThread === 'function'
        ) {
          await finalizeTaskDossierRefreshThread({
            threadId: sideThread.threadId,
            canceled: true,
          });
        } else if (sideThread.dossierRefreshStatus !== 'canceled') {
          throw buildDossierError(
            `Background dossier refresh already finished with status "${sideThread.dossierRefreshStatus}".`,
            { code: 'refresh_not_running', statusCode: 409 },
          );
        }
      } else {
        if (typeof cancelThread !== 'function') {
          throw new Error('cancelThread is not configured.');
        }
        if (typeof finalizeTaskDossierRefreshThread !== 'function') {
          throw new Error('finalizeTaskDossierRefreshThread is not configured.');
        }
        const cancelReqIso = new Date().toISOString();
        updateThreadFieldsOptimistic(
          activeDb,
          sideThread.threadId,
          { dossierCancelRequestedAt: cancelReqIso },
          { nowIso: cancelReqIso },
        );
        let cancelErr = null;
        try {
          const cancelOut = await cancelThread({
            threadId: sideThread.threadId,
            workspacePath: scopeCtx.workspacePath || '',
            workspaceKey: scopeCtx.scopeKey,
            coordinatorId: auth.registeredCoordId,
            projectId: scopeCtx.projectId || '',
            killBackgroundTasks: true,
            notifyParent: false,
          });
          if (cancelOut && cancelOut.ok === false) {
            cancelErr = new Error(cancelOut.error || 'Failed to cancel background dossier refresh.');
          }
        } catch (err) {
          cancelErr = err;
        }
        sideThread =
          queryThreadById(activeDb, sideThread.threadId, { includeTaskPrompt: false }) || sideThread;
        const cancelErrMsg = String(cancelErr?.message || cancelErr || '');
        const isMissingConversationCancelErr =
          Boolean(cancelErr) &&
          /\bHTTP\s+404\b|(?:conversation|cascade|thread)(?:_id)?\s+not\s+found|\bnot_found\b/i.test(
            cancelErrMsg,
          ) &&
          !/404\s+page\s+not\s+found|unimplemented|\bHTTP\s+(?:401|403|5\d\d)\b|ECONNREFUSED|ECONNRESET|ETIMEDOUT/i.test(
            cancelErrMsg,
          );
        if (cancelErr && !sideThread.archived && !isMissingConversationCancelErr) {
          throw cancelErr;
        }
        if (!sideThread.archived || sideThread.dossierRefreshStatus === 'running') {
          await finalizeTaskDossierRefreshThread({
            threadId: sideThread.threadId,
            canceled: true,
          });
        } else if (sideThread.dossierRefreshStatus !== 'canceled') {
          throw buildDossierError(
            `Background dossier refresh already finished with status "${sideThread.dossierRefreshStatus}".`,
            { code: 'refresh_not_running', statusCode: 409 },
          );
        }
      }

      const finalTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      const finalPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, finalTask, {
        briefPathOverride: briefPathOverride || sideThread.dossierRefreshBriefPath || '',
      });
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: auth.registeredCoordId,
        backgroundRefresh: finalPayload.backgroundRefresh,
        task: finalPayload.task,
        dossier: finalPayload.dossier,
      };
    }

    if (requestedAction === 'apply_background_refresh') {
      if (
        params.forceOverwrite !== undefined &&
        !parseBooleanParam(params.forceOverwrite, false)
      ) {
        throw buildDossierError(
          'forceOverwrite must be true when invoking apply_background_refresh.',
          { code: 'invalid_request', statusCode: 400 },
        );
      }

      const targetTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      const explicitTid = String(params.threadId || '').trim();
      const taskBg = targetTask?.lastDossierRefresh;
      const sideThreadId = explicitTid || String(taskBg?.threadId || '').trim();
      if (!sideThreadId) {
        throw buildDossierError('No background dossier refresh candidate found for this task.', {
          code: 'refresh_not_found',
          statusCode: 404,
        });
      }

      const sideThread = queryThreadById(activeDb, sideThreadId, { includeTaskPrompt: false });
      if (!sideThread) {
        throw buildDossierError(
          `Background dossier refresh thread "${sideThreadId}" not found.`,
          { code: 'refresh_not_found', statusCode: 404 },
        );
      }
      if (sideThread.workspaceKey && !isSameTaskScopeKey(sideThread.workspaceKey, scopeCtx.scopeKey)) {
        throw buildDossierError(
          `Cross-project access denied: thread "${sideThreadId}" belongs to a different project scope.`,
          { code: 'forbidden_cross_project', statusCode: 403 },
        );
      }
      if (
        !isTaskDossierRefreshThread(sideThread) ||
        (sideThread.dossierRefreshTaskKey && sideThread.dossierRefreshTaskKey !== targetTask.taskKey)
      ) {
        throw buildDossierError(
          `Thread "${sideThreadId}" is not a background dossier refresh thread for task "${getTaskDisplayId(targetTask)}".`,
          { code: 'invalid_request', statusCode: 400 },
        );
      }

      const effectiveSideStatus = String(sideThread.dossierRefreshStatus || taskBg?.status || '').trim();
      if (!sideThread.archived || effectiveSideStatus === 'running' || taskBg?.status === 'running') {
        throw buildDossierError(
          'Cannot apply candidate while background dossier refresh is still running.',
          { code: 'refresh_running', statusCode: 409 },
        );
      }
      const targetCandSha = String(sideThread.dossierCandidateSha256 || '').trim().toLowerCase();
      if (!targetCandSha) {
        throw buildDossierError(
          'Background dossier refresh has no valid candidate output to apply.',
          { code: 'no_candidate', statusCode: 409 },
        );
      }
      if (effectiveSideStatus !== 'conflict') {
        throw buildDossierError(
          `Cannot apply background dossier refresh in status "${effectiveSideStatus}". Expected "conflict".`,
          {
            code: effectiveSideStatus === 'applied' ? 'already_applied' : 'invalid_state',
            statusCode: 409,
          },
        );
      }

      const baseDir = resolveEffectiveBaseDir(scopeCtx);
      const repoRoot = scopeCtx.scopeCoord?.repoRoot || baseDir;
      const effectiveBriefPath = String(
        briefPathOverride || sideThread.dossierRefreshBriefPath || targetTask.briefPath || '',
      ).trim();
      const hasExpectedCurrent =
        params.expectedCurrentSha256 !== undefined && params.expectedCurrentSha256 !== null;
      const expectedCurrentSha = hasExpectedCurrent ? String(params.expectedCurrentSha256) : undefined;
      const expectedCandSha =
        params.expectedCandidateSha256 !== undefined &&
        params.expectedCandidateSha256 !== null &&
        String(params.expectedCandidateSha256).trim() !== ''
          ? String(params.expectedCandidateSha256).trim().toLowerCase()
          : '';

      const throwBgConflict = (
        message,
        {
          conflictReason = 'dossier_conflict',
          currentSha256 = undefined,
          candidateSha256 = undefined,
          conflictSource = undefined,
        } = {},
      ) => {
        const conflictTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
          expectedProjectId: expectedProjId,
        });
        const conflictPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, conflictTask, {
          briefPathOverride: effectiveBriefPath,
        });
        const conflictErr = buildDossierError(message, {
          code: 'dossier_conflict',
          statusCode: 409,
        });
        conflictErr.conflictReason = conflictReason;
        conflictErr.backgroundRefresh = conflictPayload.backgroundRefresh;
        conflictErr.dossier = conflictPayload.dossier;
        conflictErr.task = conflictPayload.task;
        conflictErr.currentSha256 = String(
          currentSha256 ?? conflictPayload.dossier?.contentSha256 ?? '',
        );
        conflictErr.expectedCurrentSha256 = String(expectedCurrentSha ?? '');
        conflictErr.candidateSha256 = String(
          candidateSha256 ?? conflictPayload.backgroundRefresh?.candidateSha256 ?? '',
        );
        if (expectedCandSha) {
          conflictErr.expectedCandidateSha256 = expectedCandSha;
        }
        const effConflictSource = String(
          conflictSource ?? conflictPayload.backgroundRefresh?.conflictSource ?? '',
        ).trim();
        if (effConflictSource) conflictErr.conflictSource = effConflictSource;
        throw conflictErr;
      };

      const activeTaskCandSha = String(taskBg?.candidateSha256 || '').trim().toLowerCase();
      if (expectedCandSha) {
        const movedToNewerConflict = Boolean(
          taskBg?.status === 'conflict' && taskBg?.threadId && taskBg.threadId !== sideThread.threadId,
        );
        const taskCandMismatch = Boolean(
          taskBg?.status === 'conflict' && activeTaskCandSha && activeTaskCandSha !== expectedCandSha,
        );
        if (movedToNewerConflict || taskCandMismatch || expectedCandSha !== targetCandSha) {
          throwBgConflict(
            'Background dossier candidate changed since your last read. Refreshing latest diff.',
            {
              conflictReason: 'candidate_mismatch',
              candidateSha256: activeTaskCandSha || targetCandSha,
            },
          );
        }
      }

      const effStateDir = typeof getStateDir === 'function' ? String(getStateDir() || '').trim() : '';
      const draftRes =
        effStateDir && DOSSIER_DRAFT_SHA256_RE.test(targetCandSha)
          ? readTaskDossierPendingDraft({
              stateDir: effStateDir,
              scopeKey: scopeCtx.scopeKey,
              task: targetTask,
              expectedCandidateSha256: targetCandSha,
            })
          : {
              exists: false,
              draftMissing: true,
              checksumMismatch: false,
              valid: false,
              content: '',
              actualSha256: '',
            };

      let resolvedCandContent = '';
      let resolvedCandSha = '';
      if (draftRes.valid) {
        resolvedCandContent = draftRes.content;
        resolvedCandSha = draftRes.actualSha256;
      } else if (!draftRes.exists) {
        if (typeof extractSideThreadRawOutput !== 'function') {
          throw new Error('extractSideThreadRawOutput is not configured.');
        }
        const rawOut = extractSideThreadRawOutput(sideThread);
        const expectedMode = String(
          sideThread.dossierRefreshMode ||
            taskBg?.refreshMode ||
            (sideThread.dossierRefreshProtocol === 'delta_v1' ||
            taskBg?.refreshProtocol === 'delta_v1'
              ? 'delta'
              : 'full'),
        );
        const refNowIso = String(
          sideThread.dossierRefreshFinishedAt ||
            taskBg?.finishedAt ||
            sideThread.updatedAt ||
            '',
        ).trim();
        const extracted = extractDossierRefreshOutput(rawOut?.rawText || '', {
          expectedTaskLocalId: getTaskDisplayId(targetTask),
          expectedMode,
          ...(refNowIso ? { nowIso: refNowIso } : {}),
        });
        if (extracted.ok && extracted.protocol === 'full_v1') {
          if (extracted.sha256 !== targetCandSha) {
            throw buildDossierError(
              'Stored candidate dossier checksum does not match extracted assistant output.',
              { code: 'candidate_mismatch', statusCode: 409 },
            );
          }
          resolvedCandContent = extracted.content;
          resolvedCandSha = extracted.sha256;
        } else if (extracted.ok && extracted.protocol === 'delta_v1' && !extracted.noOp && extracted.delta) {
          const loc = resolveTaskDossierLocation({
            task: targetTask,
            baseDir,
            scopeKey: scopeCtx.scopeKey,
            briefPathOverride: effectiveBriefPath,
          });
          const diskCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, {
            maxBytes: 0,
          });
          const diskContent =
            diskCheck.exists && diskCheck.byteSize <= TASK_DOSSIER_MAX_BYTES
              ? normalizeEol(readFileSync(diskCheck.absPath, 'utf8'))
              : '';
          const diskSha = diskContent ? computeDossierContentSha256(diskContent) : '';
          const baseSeq = Number.isInteger(sideThread.dossierBaseLedgerSeq)
            ? sideThread.dossierBaseLedgerSeq
            : null;
          const chain = evaluateDossierHashChain({
            ledger: targetTask?.dossierWriteLedger,
            expectedBaseSha256: taskBg?.baseSha256 ?? sideThread.dossierBaseSha256 ?? '',
            currentSha256: diskSha,
            baseLedgerSeq: baseSeq,
          });
          const detached = collectDetachedDocTargetsFromLedger(targetTask?.dossierWriteLedger, {
            task: targetTask,
          });
          const mergeRes = applyDossierDeltaToMarkdown({
            currentContent: diskContent,
            delta: extracted.delta,
            chainEval: chain,
            detachedDocTargets: detached,
            task: targetTask,
            ...(refNowIso ? { nowIso: refNowIso } : {}),
          });
          const candMd = mergeRes.candidateContent || mergeRes.content || '';
          const candSha = mergeRes.candidateSha256 || mergeRes.sha256 || '';
          if (!candMd || candSha !== targetCandSha) {
            throw buildDossierError(
              'Stored candidate dossier checksum does not match extracted assistant output.',
              { code: 'candidate_mismatch', statusCode: 409 },
            );
          }
          resolvedCandContent = candMd;
          resolvedCandSha = candSha;
        } else {
          throw buildDossierError(
            'Stored candidate dossier checksum does not match extracted assistant output.',
            { code: 'candidate_mismatch', statusCode: 409 },
          );
        }
      } else {
        throw buildDossierError(
          'Staged conflict draft file failed integrity checksum verification.',
          { code: 'candidate_mismatch', statusCode: 409 },
        );
      }

      if (expectedCandSha && expectedCandSha !== resolvedCandSha) {
        throwBgConflict(
          'Background dossier candidate checksum does not match expected version.',
          {
            conflictReason: 'candidate_mismatch',
            candidateSha256: resolvedCandSha,
          },
        );
      }

      const nowIso = new Date().toISOString();

      const writeRes = updateTaskDossierSection({
        db: activeDb,
        task: targetTask,
        baseDir,
        repoRoot,
        scopeKey: scopeCtx.scopeKey,
        briefPath: effectiveBriefPath,
        section: 'full',
        mode: 'replace',
        content: resolvedCandContent,
        threadId: sideThread.threadId,
        createIfMissing: true,
        writeSource: 'bg_refresh_apply',
        expectedBaseSha256: expectedCurrentSha,
        nowIso,
      });

      if (writeRes.conflict) {
        const conflictTaskSnapshot = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
          expectedProjectId: expectedProjId,
        });
        const sideBaseLedgerSeq = Number.isInteger(sideThread?.dossierBaseLedgerSeq)
          ? sideThread.dossierBaseLedgerSeq
          : null;
        let nextConflictSource = resolveConflictSourceFromBase({
          ledger: conflictTaskSnapshot?.dossierWriteLedger,
          baseSha256: taskBg?.baseSha256 ?? sideThread?.dossierBaseSha256,
          currentSha256: writeRes.currentSha256,
          baseLedgerSeq: sideBaseLedgerSeq,
          fallbackSource: writeRes.conflictSource || taskBg?.conflictSource || 'external_manual',
        });
        updateTaskLastDossierRefreshInDb(activeDb, targetTask.taskKey, (current) => {
          if (!current || (current.threadId && current.threadId !== sideThread.threadId)) {
            return undefined;
          }
          nextConflictSource = resolveConflictSourceFromBase({
            ledger: conflictTaskSnapshot?.dossierWriteLedger,
            baseSha256: current.baseSha256,
            currentSha256: writeRes.currentSha256,
            baseLedgerSeq: sideBaseLedgerSeq,
            fallbackSource: writeRes.conflictSource || current.conflictSource || 'external_manual',
          });
          return {
            ...current,
            currentSha256: String(writeRes.currentSha256 || ''),
            conflictSource: nextConflictSource,
          };
        });
        throwBgConflict(
          'Task dossier changed on disk again since the conflict was detected.',
          {
            conflictReason: 'disk_mismatch',
            currentSha256: String(writeRes.currentSha256 || ''),
            candidateSha256: resolvedCandSha,
            conflictSource: nextConflictSource,
          },
        );
      }

      const appliedAt = nowIso;
      const appliedSha = String(writeRes.dossier?.contentSha256 || resolvedCandSha || '');
      const candidateBytes = Buffer.byteLength(resolvedCandContent, 'utf8');
      updateThreadFieldsOptimistic(
        activeDb,
        sideThread.threadId,
        {
          dossierRefreshStatus: 'applied',
          dossierAppliedAt: appliedAt,
          dossierErrorCode: '',
          dossierError: '',
          dossierConflictSource: '',
          dossierConflictDetail: null,
        },
        { nowIso: appliedAt },
      );

      const prevLastSuccessAt = resolveLastSuccessfulRefreshIso(targetTask?.lastDossierRefresh);
      updateTaskLastDossierRefreshInDb(activeDb, targetTask.taskKey, (current) => {
        if (
          current &&
          current.threadId &&
          current.threadId !== sideThread.threadId &&
          current.status === 'running'
        ) {
          return undefined;
        }
        return {
          status: 'applied',
          threadId: sideThread.threadId,
          localId: getThreadDisplayId(sideThread) || sideThread.localId || sideThread.threadId,
          conversationId: sideThread.conversationId || '',
          engine: getThreadEngineType(sideThread),
          triggerSource:
            (sideThread.dossierRefreshTriggerSource || current?.triggerSource) === 'auto'
              ? 'auto'
              : 'manual',
          autoReason: String(sideThread.dossierRefreshAutoReason || current?.autoReason || ''),
          startedAt: String(sideThread.dossierRefreshStartedAt || current?.startedAt || appliedAt),
          finishedAt: String(sideThread.dossierRefreshFinishedAt || current?.finishedAt || appliedAt),
          baseSha256: String(sideThread.dossierBaseSha256 || current?.baseSha256 || ''),
          currentSha256: appliedSha,
          appliedAt,
          lastSuccessfulRefreshAt: appliedAt || prevLastSuccessAt,
          errorCode: '',
          error: '',
          conflictSource: '',
          conflictDetail: null,
          activeTool: '',
          toolStepCount: Number(sideThread.toolStepCount ?? current?.toolStepCount) || 0,
          hasCandidate: true,
          candidateBytes,
          candidatePreview:
            String(current?.candidatePreview || '') ||
            buildDossierCandidatePreview(resolvedCandContent),
          candidateSha256: resolvedCandSha,
          ...(Number(current?.promptBytes ?? sideThread.dossierPromptBytes) > 0
            ? { promptBytes: Number(current?.promptBytes ?? sideThread.dossierPromptBytes) }
            : {}),
          ...(Number(current?.rawOutputBytes) > 0 ? { rawOutputBytes: Number(current.rawOutputBytes) } : {}),
          ...(typeof current?.hasBeginMarker === 'boolean' ? { hasBeginMarker: current.hasBeginMarker } : {}),
          ...(typeof current?.hasEndMarker === 'boolean' ? { hasEndMarker: current.hasEndMarker } : {}),
          ...(current?.refreshMode || sideThread.dossierRefreshMode
            ? { refreshMode: String(current?.refreshMode || sideThread.dossierRefreshMode) }
            : {}),
          refreshProtocol: String(current?.refreshProtocol || sideThread.dossierRefreshProtocol || 'full_v1'),
          ...(typeof current?.fallbackParsed === 'boolean' ? { fallbackParsed: current.fallbackParsed } : {}),
          dismissedAt: '',
        };
      });

      cleanupTaskDossierDraftFiles({
        stateDir: effStateDir,
        scopeKey: scopeCtx.scopeKey,
        task: targetTask,
      });

      const finalTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      const finalPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, finalTask, {
        briefPathOverride: effectiveBriefPath,
      });
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: auth.registeredCoordId,
        backgroundRefresh: finalPayload.backgroundRefresh,
        task: finalPayload.task,
        dossier: finalPayload.dossier,
      };
    }

    if (requestedAction === 'dismiss_background_refresh') {
      const targetTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      const curBg = targetTask?.lastDossierRefresh;
      const filterTid = String(params.threadId || '').trim();

      if (curBg && curBg.status === 'running') {
        throw buildDossierError(
          'Cannot dismiss a running background dossier refresh. Cancel it first.',
          { code: 'refresh_running', statusCode: 409 },
        );
      }

      if (curBg && curBg.status) {
        if (filterTid && curBg.threadId && curBg.threadId !== filterTid) {
          throw buildDossierError(
            `Background dossier refresh "${filterTid}" does not match current task record.`,
            { code: 'refresh_not_found', statusCode: 404 },
          );
        }
        const dismissedIso = new Date().toISOString();
        updateTaskLastDossierRefreshInDb(activeDb, targetTask.taskKey, (current) => {
          if (!current || !current.status || current.status === 'running') return undefined;
          if (filterTid && current.threadId && current.threadId !== filterTid) return undefined;
          return {
            ...current,
            dismissedAt: current.dismissedAt || dismissedIso,
          };
        });
        cleanupTaskDossierDraftFiles({
          stateDir: typeof getStateDir === 'function' ? getStateDir() : '',
          scopeKey: scopeCtx.scopeKey,
          task: targetTask,
        });
      }

      const finalTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      const finalPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, finalTask, {
        briefPathOverride,
      });
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: auth.registeredCoordId,
        backgroundRefresh: finalPayload.backgroundRefresh,
        task: finalPayload.task,
        dossier: finalPayload.dossier,
      };
    }

    if (requestedAction === 'apply_pending_review') {
      assertCoordinatorMatchForMutation(activeDb, scopeCtx, 'task_dossier_action(apply_pending_review)');
      const targetTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      const hasExpectedCurrent =
        params.expectedCurrentSha256 !== undefined && params.expectedCurrentSha256 !== null;
      const expectedCandSha = String(params.expectedCandidateSha256 || '').trim().toLowerCase();
      if (!hasExpectedCurrent || !expectedCandSha) {
        throw buildDossierError(
          '`expectedCurrentSha256` and `expectedCandidateSha256` are required for apply_pending_review.',
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      if (!DOSSIER_DRAFT_SHA256_RE.test(expectedCandSha)) {
        throw buildDossierError(
          'Invalid `expectedCandidateSha256`: expected 64-char hex SHA-256.',
          { code: 'invalid_request', statusCode: 400 },
        );
      }

      const expectedCurrentSha = String(params.expectedCurrentSha256);
      const curBg = targetTask?.lastDossierRefresh;
      if (curBg?.status === 'running') {
        throw buildDossierError(
          'Cannot apply pending review while a background dossier refresh is still running.',
          { code: 'refresh_running', statusCode: 409 },
        );
      }

      const throwReviewConflict = (message, reason = 'dossier_conflict', extra = {}) => {
        const latestTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
          expectedProjectId: expectedProjId,
        });
        const latestPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, latestTask, {
          briefPathOverride,
        });
        const conflictErr = buildDossierError(message, {
          code: 'dossier_conflict',
          statusCode: 409,
        });
        conflictErr.conflictReason = reason;
        conflictErr.backgroundRefresh = latestPayload.backgroundRefresh;
        conflictErr.pendingReview = latestPayload.pendingReview;
        conflictErr.dossier = latestPayload.dossier;
        conflictErr.task = latestPayload.task;
        conflictErr.currentSha256 = String(
          extra.currentSha256 ?? latestPayload.dossier?.contentSha256 ?? '',
        );
        conflictErr.expectedCurrentSha256 = expectedCurrentSha;
        conflictErr.candidateSha256 = String(
          extra.candidateSha256 ?? latestPayload.pendingReview?.candidateSha256 ?? '',
        );
        conflictErr.expectedCandidateSha256 = expectedCandSha;
        const effConflictSource = String(
          extra.conflictSource ?? latestPayload.pendingReview?.conflictSource ?? '',
        ).trim();
        if (effConflictSource) conflictErr.conflictSource = effConflictSource;
        throw conflictErr;
      };

      if (!curBg || curBg.status !== 'pending_review' || String(curBg.dismissedAt || '').trim()) {
        throwReviewConflict(
          'No active pending dossier review found; refresh view to inspect latest dossier state.',
          'no_pending_review',
        );
      }

      const storedCandSha = String(curBg.candidateSha256 || '').trim().toLowerCase();
      if (!storedCandSha || storedCandSha !== expectedCandSha) {
        throwReviewConflict(
          'Pending dossier candidate changed since your last read. Refreshing latest diff.',
          'candidate_mismatch',
          { candidateSha256: storedCandSha },
        );
      }

      const draftRes = readTaskDossierPendingDraft({
        stateDir: typeof getStateDir === 'function' ? getStateDir() : '',
        scopeKey: scopeCtx.scopeKey,
        task: targetTask,
        expectedCandidateSha256: storedCandSha,
      });
      if (!draftRes.valid) {
        const latestPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, targetTask, {
          briefPathOverride,
        });
        const draftErr = draftRes.checksumMismatch
          ? buildDossierError(
              'Pending dossier draft file failed integrity checksum verification.',
              { code: 'draft_checksum_mismatch', statusCode: 409 },
            )
          : buildDossierError(
              'Pending dossier draft file is missing on disk. Discard the stale review and refresh again.',
              { code: 'draft_missing', statusCode: 404 },
            );
        draftErr.backgroundRefresh = latestPayload.backgroundRefresh;
        draftErr.pendingReview = latestPayload.pendingReview;
        draftErr.dossier = latestPayload.dossier;
        draftErr.task = latestPayload.task;
        throw draftErr;
      }

      const baseDir = resolveEffectiveBaseDir(scopeCtx);
      const repoRoot = scopeCtx.scopeCoord?.repoRoot || baseDir;
      const sideTid = String(curBg.threadId || '').trim();
      const sideThread = sideTid
        ? queryThreadById(activeDb, sideTid, { includeTaskPrompt: false })
        : null;
      const effectiveBriefPath = String(
        briefPathOverride || sideThread?.dossierRefreshBriefPath || targetTask.briefPath || '',
      ).trim();
      const sideBaseLedgerSeq = Number.isInteger(sideThread?.dossierBaseLedgerSeq)
        ? sideThread.dossierBaseLedgerSeq
        : null;
      const nowIso = new Date().toISOString();

      const writeRes = applyPendingReviewDossierWithReplay({
        db: activeDb,
        task: targetTask,
        baseDir,
        repoRoot,
        scopeKey: scopeCtx.scopeKey,
        briefPath: effectiveBriefPath,
        draftContent: draftRes.content,
        expectedCurrentSha,
        expectedCandidateSha: expectedCandSha,
        baseLedgerSeq: sideBaseLedgerSeq,
        nowIso,
      });

      if (writeRes.refreshRunning) {
        throw buildDossierError(
          'Cannot apply pending review while a background dossier refresh is still running.',
          { code: 'refresh_running', statusCode: 409 },
        );
      }

      if (writeRes.conflict) {
        if (writeRes.reason === 'no_pending_review') {
          throwReviewConflict(
            'No active pending dossier review found; refresh view to inspect latest dossier state.',
            'no_pending_review',
          );
        }
        if (writeRes.reason === 'candidate_mismatch') {
          throwReviewConflict(
            'Pending dossier candidate changed since your last read. Refreshing latest diff.',
            'candidate_mismatch',
            { candidateSha256: writeRes.candidateSha256 },
          );
        }
        const conflictTaskSnapshot = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
          expectedProjectId: expectedProjId,
        });
        let nextConflictSource = resolveConflictSourceFromBase({
          ledger: conflictTaskSnapshot?.dossierWriteLedger,
          baseSha256: curBg.baseSha256,
          currentSha256: writeRes.currentSha256,
          baseLedgerSeq: sideBaseLedgerSeq,
          fallbackSource: writeRes.conflictSource || curBg.conflictSource || 'external_manual',
        });
        updateTaskLastDossierRefreshInDb(activeDb, targetTask.taskKey, (current) => {
          if (!current || current.status !== 'pending_review') return undefined;
          nextConflictSource = resolveConflictSourceFromBase({
            ledger: conflictTaskSnapshot?.dossierWriteLedger,
            baseSha256: current.baseSha256,
            currentSha256: writeRes.currentSha256,
            baseLedgerSeq: sideBaseLedgerSeq,
            fallbackSource: writeRes.conflictSource || current.conflictSource || 'external_manual',
          });
          return {
            ...current,
            currentSha256: String(writeRes.currentSha256 || ''),
            conflictSource: nextConflictSource,
            updatedAt: nowIso,
          };
        });
        throwReviewConflict(
          'Current dossier changed on disk since this review was loaded. Refreshing latest diff.',
          'disk_mismatch',
          {
            currentSha256: String(writeRes.currentSha256 || ''),
            conflictSource: nextConflictSource,
          },
        );
      }

      cleanupTaskDossierDraftFiles({
        stateDir: typeof getStateDir === 'function' ? getStateDir() : '',
        scopeKey: scopeCtx.scopeKey,
        task: targetTask,
      });

      const appliedAt = nowIso;
      const appliedSha = String(writeRes.contentSha256 || storedCandSha);
      if (sideThread && isTaskDossierRefreshThread(sideThread)) {
        try {
          updateThreadFieldsOptimistic(
            activeDb,
            sideThread.threadId,
            {
              dossierRefreshStatus: 'ok',
              dossierAppliedAt: appliedAt,
              dossierErrorCode: '',
              dossierError: '',
              dossierConflictSource: '',
              dossierConflictDetail: null,
            },
            { nowIso: appliedAt },
          );
        } catch {
          // Best-effort side thread metadata update
        }
      }

      updateTaskLastDossierRefreshInDb(activeDb, targetTask.taskKey, (current) => {
        if (current && current.status === 'running') return undefined;
        return {
          ...(current && typeof current === 'object' ? current : {}),
          status: 'ok',
          currentSha256: appliedSha,
          appliedAt,
          lastSuccessfulRefreshAt: appliedAt,
          updatedAt: appliedAt,
          errorCode: '',
          error: '',
          conflictSource: '',
          conflictDetail: null,
          activeTool: '',
          hasCandidate: false,
          candidateBytes: 0,
          candidatePreview: '',
          candidateSha256: storedCandSha,
          dismissedAt: '',
        };
      });

      const finalTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      const finalPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, finalTask, {
        briefPathOverride: effectiveBriefPath,
      });
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: auth.registeredCoordId,
        backgroundRefresh: finalPayload.backgroundRefresh,
        pendingReview: finalPayload.pendingReview,
        task: finalPayload.task,
        dossier: finalPayload.dossier,
      };
    }

    if (requestedAction === 'discard_pending_review') {
      assertCoordinatorMatchForMutation(activeDb, scopeCtx, 'task_dossier_action(discard_pending_review)');
      const targetTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      const curBg = targetTask?.lastDossierRefresh;
      if (curBg?.status === 'running') {
        throw buildDossierError(
          'Cannot discard pending review while a background dossier refresh is still running.',
          { code: 'refresh_running', statusCode: 409 },
        );
      }

      const rawExpectedCand =
        params.expectedCandidateSha256 !== undefined && params.expectedCandidateSha256 !== null
          ? String(params.expectedCandidateSha256).trim().toLowerCase()
          : '';
      const hasActivePending = Boolean(
        curBg?.status === 'pending_review' && !String(curBg?.dismissedAt || '').trim(),
      );
      const storedCandSha = hasActivePending
        ? String(curBg.candidateSha256 || '').trim().toLowerCase()
        : '';

      if (hasActivePending && storedCandSha && !rawExpectedCand) {
        throw buildDossierError(
          '`expectedCandidateSha256` is required for discard_pending_review when a pending review draft exists.',
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      if (rawExpectedCand && !DOSSIER_DRAFT_SHA256_RE.test(rawExpectedCand)) {
        throw buildDossierError(
          'Invalid `expectedCandidateSha256`: expected 64-char hex SHA-256.',
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      if (rawExpectedCand || (hasActivePending && storedCandSha)) {
        if (!storedCandSha || storedCandSha !== rawExpectedCand) {
          const latestPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, targetTask, {
            briefPathOverride,
          });
          const conflictErr = buildDossierError(
            'Pending dossier candidate changed before discard; refusing to delete newer draft.',
            { code: 'dossier_conflict', statusCode: 409 },
          );
          conflictErr.conflictReason = storedCandSha ? 'candidate_mismatch' : 'no_pending_review';
          conflictErr.backgroundRefresh = latestPayload.backgroundRefresh;
          conflictErr.pendingReview = latestPayload.pendingReview;
          conflictErr.dossier = latestPayload.dossier;
          conflictErr.task = latestPayload.task;
          conflictErr.candidateSha256 = storedCandSha;
          conflictErr.expectedCandidateSha256 = rawExpectedCand;
          throw conflictErr;
        }
      }

      const discardedAt = new Date().toISOString();
      cleanupTaskDossierDraftFiles({
        stateDir: typeof getStateDir === 'function' ? getStateDir() : '',
        scopeKey: scopeCtx.scopeKey,
        task: targetTask,
      });

      const sideTid = String(curBg?.threadId || '').trim();
      const sideThread = sideTid
        ? queryThreadById(activeDb, sideTid, { includeTaskPrompt: false })
        : null;
      if (
        sideThread &&
        isTaskDossierRefreshThread(sideThread) &&
        sideThread.dossierRefreshStatus === 'pending_review'
      ) {
        try {
          updateThreadFieldsOptimistic(
            activeDb,
            sideThread.threadId,
            {
              dossierRefreshStatus: 'discarded',
              dossierConflictSource: '',
              dossierConflictDetail: null,
            },
            { nowIso: discardedAt },
          );
        } catch {
          // Best-effort side thread metadata update
        }
      }

      if (curBg?.status === 'pending_review') {
        updateTaskLastDossierRefreshInDb(activeDb, targetTask.taskKey, (current) => {
          if (!current || current.status !== 'pending_review') return undefined;
          return {
            ...current,
            status: 'discarded',
            discardedAt,
            updatedAt: discardedAt,
            conflictSource: '',
            conflictDetail: null,
            hasCandidate: false,
            candidateBytes: 0,
            candidatePreview: '',
            dismissedAt: discardedAt,
          };
        });
      }

      const finalTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
        expectedProjectId: expectedProjId,
      });
      const finalPayload = buildTaskDossierPayloadFromDb(activeDb, scopeCtx, finalTask, {
        briefPathOverride,
      });
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: auth.registeredCoordId,
        backgroundRefresh: finalPayload.backgroundRefresh,
        pendingReview: finalPayload.pendingReview,
        task: finalPayload.task,
        dossier: finalPayload.dossier,
      };
    }

    // refresh_by_coordinator: read task + linked threads OUTSIDE write lock before RPC
    const registeredCoordId = String(auth.registeredCoordId || '').trim();
    if (!registeredCoordId) {
      throw new Error(
        'No active Coordinator conversation found for this project scope. Bind a Coordinator first.',
      );
    }
    const targetTask = resolveScopedTaskInDb(activeDb, scopeCtx.scopeKey, params.taskId, {
      expectedProjectId: scopeCtx.rawProjId || scopeCtx.projectId,
    });
    const linkedIds = Array.isArray(targetTask.threadIds) ? targetTask.threadIds : [];
    const linkedThreads =
      linkedIds.length > 0
        ? queryThreadsByIds(activeDb, linkedIds, { includeTaskPrompt: false })
        : [];
    const singleCtx = buildSingleTaskFormatCtxFromDb(activeDb, targetTask, linkedThreads, {
      preloadedCoord: scopeCtx.scopeCoord,
    });
    const decoratedThreads = linkedThreads
      .map((th) => decorateThreadRecord(th, singleCtx))
      .filter(Boolean);

    const loc = resolveTaskDossierLocation({
      task: targetTask,
      baseDir: resolveEffectiveBaseDir(scopeCtx),
      scopeKey: scopeCtx.scopeKey,
    });
    const appLoc = typeof resolveAppLocale === 'function' ? resolveAppLocale() : 'en';
    const isZh = appLoc === 'zh-CN' || appLoc === 'zh-TW';
    const localId = getTaskDisplayId(targetTask);
    const threadLines = decoratedThreads.map((th) => {
      const tid = getThreadDisplayId(th) || th.localId || th.threadId;
      const st = th.archived ? 'archived' : th.bucket || th.runState || 'idle';
      const summary = sanitizeSingleLineTaskText(th.lastSummary || th.completionSummary || '', 120);
      return `- \`${tid}\` [${st}] ${sanitizeSingleLineTaskText(th.title || '', 80)}${summary ? ` — ${summary}` : ''}`;
    });
    const userNote = sanitizeSingleLineTaskText(params.message || params.reason || '', 240);
    const messageLines = isZh
      ? [
          `[TASK_DOSSIER_REFRESH_REQUEST] 请整理并更新任务 **\`${localId}\`**（${targetTask.title}）的任务档案。`,
          `- **任务状态**: \`${targetTask.status}\`${targetTask.issueRef ? ` | **Issue**: \`${targetTask.issueRef}\`` : ''}`,
          `- **档案路径**: \`${targetTask.briefPath || loc.defaultBriefPath}\``,
          userNote ? `- **补充说明**: ${userNote}` : '',
          `- **关联线程 (${decoratedThreads.length})**:`,
          ...(threadLines.length > 0 ? threadLines : ['- （暂无关联线程）']),
          '',
          `请审阅上述线程进展与产出，调用 \`manage_tasks(action="update_dossier", taskId="${localId}", ...)\`（及按需 \`attach_doc\`）更新最新背景、方案、时间线与待办路线图。`,
        ].filter(Boolean)
      : [
          `[TASK_DOSSIER_REFRESH_REQUEST] Please consolidate and refresh the task dossier for **\`${localId}\`** (${targetTask.title}).`,
          `- **Status**: \`${targetTask.status}\`${targetTask.issueRef ? ` | **Issue**: \`${targetTask.issueRef}\`` : ''}`,
          `- **Dossier Path**: \`${targetTask.briefPath || loc.defaultBriefPath}\``,
          userNote ? `- **Note**: ${userNote}` : '',
          `- **Linked Threads (${decoratedThreads.length})**:`,
          ...(threadLines.length > 0 ? threadLines : ['- (none)']),
          '',
          `Please review the linked thread progress and call \`manage_tasks(action="update_dossier", taskId="${localId}", ...)\` (and \`attach_doc\` if needed) to update background, solution, timeline, and roadmap todos.`,
        ].filter(Boolean);

    if (typeof invokeAgentApiSend !== 'function') {
      throw new Error('invokeAgentApiSend is not configured.');
    }
    const targetProjectId =
      scopeCtx.projectId && scopeCtx.projectId !== 'outside-of-project' ? scopeCtx.projectId : '';
    const sendTitle = isZh ? `整理任务档案 ${localId}` : `Refresh Task Dossier ${localId}`;
    try {
      await invokeAgentApiSend({
        conversationId: registeredCoordId,
        message: messageLines.join('\n'),
        title: sendTitle,
        projectId: targetProjectId,
        timeoutMs: 12000,
      });
    } catch (err) {
      if (targetProjectId && !err?.isTimeout && err?.code !== 'ENOENT') {
        await invokeAgentApiSend({
          conversationId: registeredCoordId,
          message: messageLines.join('\n'),
          title: sendTitle,
          projectId: '',
          timeoutMs: 10000,
        });
      } else {
        throw err;
      }
    }

    return {
      ok: true,
      action: requestedAction,
      scopeKey: scopeCtx.scopeKey,
      coordinatorId: auth.registeredCoordId,
      taskId: localId,
      briefPath: targetTask.briefPath || loc.defaultBriefPath,
      threadCount: decoratedThreads.length,
      sentAt: new Date().toISOString(),
    };
  }

  // ---------- Aggregated Todo Workbench (GET /api/task_todos & POST /api/task_todos_action) ----------
  const TASK_TODOS_ACTIONS = new Set([
    'toggle_doc_todo',
    'add_doc_todo',
    'mount_checklist_doc',
    'unmount_checklist_doc',
    'advance_multi_todos',
  ]);

  function resolveTodoDocsStoreLocation(scopeKey, stateDir = '') {
    const effStateDir = String(stateDir || (typeof getStateDir === 'function' ? getStateDir() : '') || '').trim();
    if (!effStateDir) {
      throw buildDossierError('State directory unavailable for checklist docs store.', {
        code: 'scope_required',
        statusCode: 403,
      });
    }
    const normScope = normalizeTaskScopeKey(scopeKey) || String(scopeKey || '').trim();
    if (!normScope) {
      throw buildDossierError('Project scope is required for checklist docs store.', {
        code: 'scope_required',
        statusCode: 403,
      });
    }
    const stateAbs = resolve(effStateDir);
    const stateLst = safeLstat(stateAbs);
    const stateReal = stateLst && !stateLst.isSymbolicLink() && stateLst.isDirectory() ? safeRealpath(stateAbs) : stateAbs;
    const dirAbs = resolve(stateAbs, 'project-todo-docs');
    assertPathStrictlyInsideBase(stateAbs, dirAbs, 'todo docs directory');
    const dirLst = safeLstat(dirAbs);
    if (dirLst) {
      assertNonSymlinkDirWithin(stateReal, dirAbs, 'todo docs directory');
    }
    const scopeHash16 = hashScopeKey16(normScope);
    const fileAbs = resolve(dirAbs, `${scopeHash16}.json`);
    assertPathStrictlyInsideBase(dirAbs, fileAbs, 'todo docs registry file');
    const fileLst = safeLstat(fileAbs);
    if (fileLst && fileLst.isSymbolicLink()) {
      throw buildDossierError('Refusing symlinked todo docs registry file.', {
        code: 'SYMLINK_ESCAPE',
        statusCode: 403,
      });
    }
    return { stateAbs, dirAbs, fileAbs, scopeHash16 };
  }

  function sanitizeMountedDocEntry(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rawPath = typeof raw.filePath === 'string' ? raw.filePath.trim() : '';
    if (!rawPath || CONTROL_CHAR_RE.test(rawPath) || rawPath.includes('\0')) return null;
    const norm = process.platform === 'win32' ? rawPath.toLowerCase() : rawPath;
    const docId =
      typeof raw.docId === 'string' && /^tdoc-[0-9a-f]{10}$/i.test(raw.docId.trim())
        ? raw.docId.trim().toLowerCase()
        : `tdoc-${createHash('sha1').update(norm).digest('hex').slice(0, 10)}`;
    const label = sanitizeSingleLineTaskText(raw.label || basename(rawPath), TASK_DOC_LABEL_MAX_LEN) || basename(rawPath);
    const mountedAt = typeof raw.mountedAt === 'string' ? raw.mountedAt.trim().slice(0, 64) : '';
    return { docId, filePath: rawPath, label, ...(mountedAt ? { mountedAt } : {}) };
  }

  function readMountedTodoDocsList(scopeKey, stateDir = '') {
    let loc;
    try {
      loc = resolveTodoDocsStoreLocation(scopeKey, stateDir);
    } catch {
      return [];
    }
    if (!existsSync(loc.fileAbs)) return [];
    try {
      const parsed = JSON.parse(readFileSync(loc.fileAbs, 'utf8'));
      const rawDocs = Array.isArray(parsed?.docs) ? parsed.docs : [];
      const out = [];
      const seen = new Set();
      for (const item of rawDocs) {
        if (!item || typeof item !== 'object') continue;
        if (
          Object.prototype.hasOwnProperty.call(item, '__proto__') ||
          Object.prototype.hasOwnProperty.call(item, 'constructor') ||
          Object.prototype.hasOwnProperty.call(item, 'prototype')
        ) {
          continue;
        }
        const norm = sanitizeMountedDocEntry(item);
        if (!norm || seen.has(norm.docId)) continue;
        seen.add(norm.docId);
        out.push(norm);
        if (out.length >= TASK_TODO_MOUNTED_DOCS_MAX) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  function mutateMountedTodoDocsList(scopeKey, stateDir, updaterFn) {
    const loc = resolveTodoDocsStoreLocation(scopeKey, stateDir);
    mkdirSync(loc.dirAbs, { recursive: true });
    assertNonSymlinkDirWithin(safeRealpath(loc.stateAbs) || loc.stateAbs, loc.dirAbs, 'todo docs directory');
    return withMemoryLock(loc.fileAbs, () => {
      const current = readMountedTodoDocsList(scopeKey, stateDir);
      const nextRaw = updaterFn(current);
      const nextDocs = Array.isArray(nextRaw?.docs) ? nextRaw.docs.map(sanitizeMountedDocEntry).filter(Boolean) : current;
      const payload = {
        version: 1,
        scopeKey: normalizeTaskScopeKey(scopeKey) || String(scopeKey || ''),
        updatedAt: new Date().toISOString(),
        docs: nextDocs,
      };
      writeMemoryFileAtomic(loc.fileAbs, `${JSON.stringify(payload, null, 2)}\n`);
      return {
        docs: nextDocs,
        result: nextRaw?.result ?? null,
      };
    });
  }

  function computeSourceTodoLanes(todos, { runningThreadKeySet = new Set(), sourceKind = 'task' } = {}) {
    if (!Array.isArray(todos) || todos.length === 0) return [];
    const byTodoIdx = new Map();
    const initialLanes = todos.map((td) => {
      let lane = '';
      if (td.checked) {
        lane = 'done';
      } else if (
        Array.isArray(td.linkedThreadIds) &&
        td.linkedThreadIds.some((tid) => runningThreadKeySet.has(String(tid || '').toLowerCase()))
      ) {
        lane = 'running';
      }
      return lane;
    });

    const seenNextGroups = new Set();
    for (let i = 0; i < todos.length; i += 1) {
      const td = todos[i];
      if (Number(td.depth) > 0) continue;
      if (initialLanes[i]) continue;
      const pTag = String(td.priorityTag || '');
      const textStr = String(td.text || '');
      if (
        pTag === 'P1' ||
        pTag === '选拍' ||
        /(?:暂缓|选找|按需保底|可选|后续排期|later|optional|backlog)/i.test(textStr)
      ) {
        initialLanes[i] = 'backlog';
        continue;
      }
      if (pTag === 'P0' || pTag === '最优先') {
        initialLanes[i] = 'next';
        continue;
      }
      const groupKey =
        sourceKind === 'checklist_doc'
          ? String(td.sectionGroup || (td.sectionOrder > 0 ? `sec:${td.sectionOrder}` : 'default'))
          : 'task';
      if (!seenNextGroups.has(groupKey)) {
        seenNextGroups.add(groupKey);
        initialLanes[i] = 'next';
      } else {
        initialLanes[i] = 'backlog';
      }
    }

    // Build todoIndex -> lane map for parent lookup
    for (let i = 0; i < todos.length; i += 1) {
      byTodoIdx.set(todos[i].todoIndex, initialLanes[i]);
    }

    return todos.map((td, i) => {
      let lane = initialLanes[i];
      if (!lane && Number(td.depth) > 0) {
        const parentLane =
          td.parentTodoIndex !== null && td.parentTodoIndex !== undefined
            ? byTodoIdx.get(td.parentTodoIndex)
            : '';
        lane = parentLane && parentLane !== 'done' ? parentLane : 'next';
        byTodoIdx.set(td.todoIndex, lane);
      }
      if (!lane) lane = td.checked ? 'done' : 'next';
      return { ...td, lane };
    });
  }

  function buildScopeThreadIndexesForTodos(db, scopeKey, scopeTasks, scopeCoord) {
    const activeThreadsRaw = queryActiveThreadsByScope(db, scopeKey, { includeTaskPrompt: false }).filter(
      (th) => th && !isTaskDossierRefreshThread(th),
    );
    const tasksMap = {};
    for (const tk of scopeTasks) {
      if (tk?.taskKey) tasksMap[tk.taskKey] = tk;
    }
    const threadsMap = {};
    for (const th of activeThreadsRaw) {
      if (th?.threadId) threadsMap[th.threadId] = th;
    }
    const fmtCtx = {
      __isDbScopeContext: true,
      __db: db,
      coordinators: scopeCoord ? { [scopeCoord.key]: scopeCoord } : {},
      tasks: tasksMap,
      threads: threadsMap,
    };
    const scopeSeqCache = new Map();
    const nowMs = Date.now();
    const decoratedThreads = activeThreadsRaw
      .map((th) => decorateThreadRecord(th, fmtCtx, scopeSeqCache))
      .filter(Boolean);

    const runningThreadKeySet = new Set();
    const threadByLocalLower = new Map();
    const activeThreadsByTaskKey = new Map();

    for (const th of decoratedThreads) {
      const localId = String(th.localId || getThreadDisplayId(th) || th.threadId || '').trim();
      const localLower = localId.toLowerCase();
      const isRunning =
        th.runState === 'RUN_STATE_RUNNING' ||
        Boolean(th.hasPendingBgTask) ||
        th.bucket === 'working';
      let durationMs = Number(th.duration?.totalMs);
      if (!Number.isFinite(durationMs) || durationMs < 0) {
        const completedMs = Number(th.duration?.completedMs) || 0;
        const activeStartMs = Date.parse(th.duration?.activeRunStartedAt || '');
        if (isRunning && Number.isFinite(activeStartMs)) {
          durationMs = Math.max(0, completedMs + (nowMs - activeStartMs));
        } else {
          const createdMs = Date.parse(th.createdAt || '');
          const updatedMs = Date.parse(th.updatedAt || '');
          durationMs =
            Number.isFinite(createdMs) && Number.isFinite(updatedMs)
              ? Math.max(0, updatedMs - createdMs)
              : 0;
        }
      }
      const compactTh = {
        threadId: th.threadId,
        localId,
        title: String(th.title || localId).trim(),
        bucket: String(th.bucket || (isRunning ? 'working' : 'idle')),
        runState: String(th.runState || ''),
        isRunning,
        createdAt: String(th.createdAt || ''),
        updatedAt: String(th.updatedAt || ''),
        durationMs,
      };
      if (localLower) threadByLocalLower.set(localLower, compactTh);
      if (isRunning) {
        if (localLower) runningThreadKeySet.add(localLower);
        if (th.threadId) runningThreadKeySet.add(String(th.threadId).toLowerCase());
      }
      const tkKey = String(th.taskId || '').trim();
      if (tkKey) {
        if (!activeThreadsByTaskKey.has(tkKey)) activeThreadsByTaskKey.set(tkKey, []);
        activeThreadsByTaskKey.get(tkKey).push(compactTh);
      }
    }

    // Pending explicit decisions grouped by taskKey
    const pendingDecisions = queryPendingDecisionsByScope(db, scopeKey);
    const pendingDecIdsByTaskKey = new Map();
    const taskByLocalLower = new Map();
    for (const tk of scopeTasks) {
      const lid = getTaskDisplayId(tk);
      if (lid) taskByLocalLower.set(lid.toLowerCase(), tk.taskKey);
    }
    const pushTaskDec = (taskKey, decId) => {
      if (!taskKey || !decId) return;
      if (!pendingDecIdsByTaskKey.has(taskKey)) pendingDecIdsByTaskKey.set(taskKey, []);
      const arr = pendingDecIdsByTaskKey.get(taskKey);
      if (!arr.includes(decId)) arr.push(decId);
    };
    for (const dec of pendingDecisions) {
      if (!dec || dec.source === 'auto' || !/^dec-\d+$/i.test(String(dec.id || '').trim())) {
        continue;
      }
      const decId = String(dec.id).trim();
      if (dec.taskId && tasksMap[dec.taskId]) {
        pushTaskDec(dec.taskId, decId);
      } else if (dec.taskId && taskByLocalLower.has(String(dec.taskId).trim().toLowerCase())) {
        pushTaskDec(taskByLocalLower.get(String(dec.taskId).trim().toLowerCase()), decId);
      }
      if (dec.threadId && threadsMap[dec.threadId]?.taskId) {
        pushTaskDec(threadsMap[dec.threadId].taskId, decId);
      }
      const textHint = `${dec.title || ''} ${dec.summary || ''}`;
      const tskMatches = textHint.match(/\btsk-\d+\b/gi) || [];
      for (const m of tskMatches) {
        const mappedKey = taskByLocalLower.get(m.toLowerCase());
        if (mappedKey) pushTaskDec(mappedKey, decId);
      }
    }

    return {
      runningThreadKeySet,
      threadByLocalLower,
      activeThreadsByTaskKey,
      pendingDecIdsByTaskKey,
    };
  }

  function buildTaskTodoSourceFromDisk({
    task,
    baseDir,
    scopeKey,
    stateDir,
    indexes,
  }) {
    const localId = getTaskDisplayId(task);
    const loc = resolveTaskDossierLocation({
      task,
      baseDir,
      scopeKey,
      stateDir,
    });
    const parsed = loc.exists
      ? readAndParseTodoDocCached(loc.absPath, {
          maxBytes: TASK_DOSSIER_MAX_BYTES,
          fallbackTitle: task.title || localId,
        })
      : { exists: false, contentSha256: '', scanned: null, realPath: '' };
    const rawTodos = parsed.exists && parsed.scanned ? parsed.scanned.todos : [];
    const todosWithLane = computeSourceTodoLanes(rawTodos, {
      runningThreadKeySet: indexes.runningThreadKeySet,
      sourceKind: 'task',
    });
    const doneCount = todosWithLane.filter((td) => td.checked).length;
    const openCount = todosWithLane.length - doneCount;
    const rawSections = parsed.exists && parsed.scanned ? parsed.scanned.sections || [] : [];
    const activeThreads = indexes.activeThreadsByTaskKey.get(task.taskKey) || [];
    const pendingDecisionIds = indexes.pendingDecIdsByTaskKey.get(task.taskKey) || [];

    return {
      source: {
        sourceId: task.taskKey,
        kind: 'task',
        taskKey: task.taskKey,
        localId,
        title: String(task.title || localId).trim(),
        status: normalizeTaskStatus(task.status, 'active'),
        labels: normalizeTaskLabels(task.labels),
        issueRef: String(task.issueRef || '').trim(),
        briefPath: task.briefPath || (loc.exists ? loc.defaultBriefPath : ''),
        filePath: loc.absPath,
        exists: Boolean(parsed.exists && !parsed.tooLarge),
        ...(parsed.tooLarge ? { error: 'Dossier exceeds 256 KB limit.' } : {}),
        contentSha256: parsed.contentSha256 || '',
        doneCount,
        totalCount: todosWithLane.length,
        openCount,
        pendingDecisionIds,
        activeThreads,
        sections: rawSections,
        todos: todosWithLane,
        updatedAt: parsed.updatedAt || String(task.updatedAt || ''),
      },
      realPath: parsed.realPath || (loc.exists ? safeRealpath(loc.absPath) || loc.absPath : ''),
    };
  }

  function buildChecklistDocSourceFromSafePath({
    docId,
    resolved,
    mountKind,
    label = '',
    linkedTaskKeys = [],
    linkedTaskLocalIds = [],
    indexes,
  }) {
    const parsed = readAndParseTodoDocCached(resolved.absPath, {
      maxBytes: CHECKLIST_DOC_MAX_BYTES,
      fallbackTitle: label || resolved.fileName,
    });
    const rawTodos = parsed.exists && parsed.scanned ? parsed.scanned.todos : [];
    const todosWithLane = computeSourceTodoLanes(rawTodos, {
      runningThreadKeySet: indexes.runningThreadKeySet,
      sourceKind: 'checklist_doc',
    });
    const doneCount = todosWithLane.filter((td) => td.checked).length;
    const openCount = todosWithLane.length - doneCount;

    const activeThreads = [];
    const seenTid = new Set();
    for (const td of todosWithLane) {
      for (const tid of td.linkedThreadIds || []) {
        const th = indexes.threadByLocalLower.get(String(tid).toLowerCase());
        if (th && !seenTid.has(th.threadId)) {
          seenTid.add(th.threadId);
          activeThreads.push(th);
        }
      }
    }
    for (const tkKey of linkedTaskKeys) {
      for (const th of indexes.activeThreadsByTaskKey.get(tkKey) || []) {
        if (th && !seenTid.has(th.threadId)) {
          seenTid.add(th.threadId);
          activeThreads.push(th);
        }
      }
    }

    const pendingDecisionIds = [];
    for (const tkKey of linkedTaskKeys) {
      for (const did of indexes.pendingDecIdsByTaskKey.get(tkKey) || []) {
        if (!pendingDecisionIds.includes(did)) pendingDecisionIds.push(did);
      }
    }

    return {
      sourceId: docId,
      docId,
      kind: 'checklist_doc',
      mountKind,
      taskKey: linkedTaskKeys[0] || '',
      linkedTaskKeys,
      linkedTaskLocalIds,
      localId: linkedTaskLocalIds[0] || resolved.fileName,
      title: String(parsed.title || label || resolved.fileName).trim(),
      status: mountKind === 'mounted' ? 'mounted' : 'linked',
      labels: [],
      filePath: resolved.absPath,
      relPath: resolved.relPath,
      rootKind: resolved.rootKind,
      exists: Boolean(parsed.exists && !parsed.tooLarge),
      ...(parsed.tooLarge ? { error: 'Checklist file exceeds 512 KB limit.' } : {}),
      contentSha256: parsed.contentSha256 || '',
      doneCount,
      totalCount: todosWithLane.length,
      openCount,
      pendingDecisionIds,
      activeThreads,
      sections: parsed.exists && parsed.scanned ? parsed.scanned.sections || [] : [],
      todos: todosWithLane,
      updatedAt: parsed.updatedAt || resolved.updatedAt || '',
    };
  }

  async function getTaskTodosForScope(params = {}) {
    const scopeCtx = await resolveTaskScope(params, 'list task todos', { preferFastScope: true });
    const db = scopeCtx.reg?.__db || openStoreDb();
    const baseDir = resolveEffectiveBaseDir(scopeCtx);
    const stateDir = typeof getStateDir === 'function' ? getStateDir() : '';
    const appDataDir = typeof getAppDataDir === 'function' ? getAppDataDir() : '';

    const scopeTasks = queryTasksByScope(db, scopeCtx.scopeKey, { includeArchived: false });
    const sortedTasks = sortTaskSummaries(
      scopeTasks.map((tk) => ({ ...tk, localId: getTaskDisplayId(tk) })),
    );
    const indexes = buildScopeThreadIndexesForTodos(
      db,
      scopeCtx.scopeKey,
      scopeTasks,
      scopeCtx.scopeCoord,
    );

    const sources = [];
    const seenRealPaths = new Set();

    for (const tk of sortedTasks) {
      const { source, realPath } = buildTaskTodoSourceFromDisk({
        task: tk,
        baseDir,
        scopeKey: scopeCtx.scopeKey,
        stateDir,
        indexes,
      });
      if (realPath) seenRealPaths.add(normalizePathCompare(realPath));
      if (source.todos.length > 0 || source.exists) {
        sources.push(source);
      }
    }

    // Load manually mounted checklist docs
    const mountedList = readMountedTodoDocsList(scopeCtx.scopeKey, stateDir);
    const docSourcesByReal = new Map();

    for (const entry of mountedList) {
      try {
        const resolved = resolveSafeChecklistDocPath(entry.filePath, { baseDir, appDataDir });
        const normReal = normalizePathCompare(resolved.absPath);
        if (seenRealPaths.has(normReal)) continue;
        seenRealPaths.add(normReal);
        const docSrc = buildChecklistDocSourceFromSafePath({
          docId: entry.docId,
          resolved,
          mountKind: 'mounted',
          label: entry.label,
          indexes,
        });
        docSourcesByReal.set(normReal, docSrc);
        sources.push(docSrc);
      } catch (err) {
        sources.push({
          sourceId: entry.docId,
          docId: entry.docId,
          kind: 'checklist_doc',
          mountKind: 'mounted',
          taskKey: '',
          linkedTaskKeys: [],
          linkedTaskLocalIds: [],
          localId: basename(entry.filePath),
          title: entry.label || basename(entry.filePath),
          status: 'missing',
          labels: [],
          filePath: entry.filePath,
          relPath: '',
          rootKind: '',
          exists: false,
          error: err?.message || 'Checklist document unavailable.',
          contentSha256: '',
          doneCount: 0,
          totalCount: 0,
          openCount: 0,
          pendingDecisionIds: [],
          activeThreads: [],
          sections: [],
          todos: [],
          updatedAt: entry.mountedAt || '',
        });
      }
    }

    // Auto-discover linkedDocs (*.md with checkboxes) on active/blocked tasks
    for (const tk of sortedTasks) {
      const st = normalizeTaskStatus(tk.status, 'active');
      if (st !== 'active' && st !== 'blocked') continue;
      const docs = normalizeTaskDocs(tk.docs);
      const localId = getTaskDisplayId(tk);
      for (const d of docs) {
        if (!d || d.kind === 'url' || !String(d.target || '').toLowerCase().endsWith('.md')) {
          continue;
        }
        try {
          const resolved = resolveSafeChecklistDocPath(d.target, { baseDir, appDataDir });
          const normReal = normalizePathCompare(resolved.absPath);
          if (docSourcesByReal.has(normReal)) {
            const existingDoc = docSourcesByReal.get(normReal);
            if (!existingDoc.linkedTaskKeys.includes(tk.taskKey)) {
              existingDoc.linkedTaskKeys.push(tk.taskKey);
            }
            if (localId && !existingDoc.linkedTaskLocalIds.includes(localId)) {
              existingDoc.linkedTaskLocalIds.push(localId);
            }
            if (!existingDoc.taskKey) existingDoc.taskKey = tk.taskKey;
            continue;
          }
          if (seenRealPaths.has(normReal)) continue;
          const docId = `tdoc-${createHash('sha1').update(normReal).digest('hex').slice(0, 10)}`;
          const docSrc = buildChecklistDocSourceFromSafePath({
            docId,
            resolved,
            mountKind: 'linked_doc',
            label: d.label,
            linkedTaskKeys: [tk.taskKey],
            linkedTaskLocalIds: localId ? [localId] : [],
            indexes,
          });
          if (docSrc.todos.length === 0) continue;
          seenRealPaths.add(normReal);
          docSourcesByReal.set(normReal, docSrc);
          sources.push(docSrc);
        } catch {
          // Ignore non-existent, url, or out-of-whitelist linked docs
        }
      }
    }

    const counts = { total: 0, done: 0, open: 0, next: 0, running: 0, backlog: 0 };
    let taskSourceCount = 0;
    let docSourceCount = 0;
    let mountedDocCount = 0;
    let linkedDocCount = 0;
    for (const src of sources) {
      if (src.kind === 'task') taskSourceCount += 1;
      else {
        docSourceCount += 1;
        if (src.mountKind === 'mounted') mountedDocCount += 1;
        else linkedDocCount += 1;
      }
      for (const td of src.todos || []) {
        counts.total += 1;
        if (td.checked) {
          counts.done += 1;
        } else {
          counts.open += 1;
          if (td.lane === 'running') counts.running += 1;
          else if (td.lane === 'backlog') counts.backlog += 1;
          else counts.next += 1;
        }
      }
    }

    return {
      ok: true,
      scopeKey: scopeCtx.scopeKey,
      projectId: scopeCtx.projectId,
      sources,
      counts,
      summary: {
        sourceCount: sources.length,
        taskSourceCount,
        docSourceCount,
        mountedDocCount,
        linkedDocCount,
        ...counts,
      },
    };
  }

  function computeScopeTodoSummaryFast({ scopeKey = '', baseDir = '', tasks = [], tasksDigest = '' } = {}) {
    const normScope = normalizeTaskScopeKey(scopeKey) || String(scopeKey || '').trim();
    if (!normScope) {
      return { todoOpenCount: 0, todoDocOpenCount: 0 };
    }
    const cleanBase = resolveBaseDirFromTasksReg(null, normScope, baseDir);
    const memoKey = `${normScope}\x00${cleanBase}\x00${String(tasksDigest || '')}`;
    const nowMs = Date.now();
    const memoHit = scopeTodoSummaryMemo.get(memoKey);
    if (memoHit && nowMs - memoHit.at < SCOPE_TODO_SUMMARY_MEMO_TTL_MS) {
      return {
        todoOpenCount: memoHit.todoOpenCount,
        todoDocOpenCount: memoHit.todoDocOpenCount,
      };
    }
    let stateDir = '';
    let appDataDir = '';
    try {
      stateDir = typeof getStateDir === 'function' ? String(getStateDir() || '') : '';
    } catch {
      stateDir = '';
    }
    try {
      appDataDir = typeof getAppDataDir === 'function' ? String(getAppDataDir() || '') : '';
    } catch {
      appDataDir = '';
    }
    const list = Array.isArray(tasks) ? tasks : [];
    const seenRealPaths = new Set();
    let taskOpenCount = 0;
    let docOpenCount = 0;

    for (const tk of list) {
      if (!tk || typeof tk !== 'object' || tk.archived) continue;
      const st = normalizeTaskStatus(tk.status, 'active');
      if (st !== 'active' && st !== 'blocked') {
        continue;
      }
      let countedFromDisk = false;
      try {
        const loc = resolveTaskDossierLocation({
          task: tk,
          baseDir: cleanBase,
          scopeKey: normScope,
          stateDir,
        });
        if (loc && loc.exists) {
          const parsed = readAndParseTodoDocCached(loc.absPath, {
            maxBytes: TASK_DOSSIER_MAX_BYTES,
            fallbackTitle: tk.title || '',
          });
          if (parsed?.realPath) {
            seenRealPaths.add(normalizePathCompare(parsed.realPath));
          } else {
            seenRealPaths.add(normalizePathCompare(safeRealpath(loc.absPath) || loc.absPath));
          }
          if (parsed && parsed.exists && !parsed.tooLarge) {
            taskOpenCount += Math.max(0, Number(parsed.allOpenCount) || 0);
            countedFromDisk = true;
          }
        }
      } catch {
        // Ignore single-task filesystem probe error
      }
      if (!countedFromDisk && tk.roadmapSummary && typeof tk.roadmapSummary === 'object') {
        const tot = Math.max(0, Number(tk.roadmapSummary.total) || 0);
        const done = Math.max(0, Math.min(tot, Number(tk.roadmapSummary.done) || 0));
        taskOpenCount += Math.max(0, tot - done);
      }
    }

    if (stateDir) {
      const mountedList = readMountedTodoDocsList(normScope, stateDir);
      for (const entry of mountedList) {
        try {
          const resolved = resolveSafeChecklistDocPath(entry.filePath, {
            baseDir: cleanBase,
            appDataDir,
          });
          const normReal = normalizePathCompare(resolved.absPath);
          if (seenRealPaths.has(normReal)) continue;
          seenRealPaths.add(normReal);
          const parsed = readAndParseTodoDocCached(resolved.absPath, {
            maxBytes: CHECKLIST_DOC_MAX_BYTES,
            fallbackTitle: entry.label || resolved.fileName,
          });
          if (parsed && parsed.exists && !parsed.tooLarge) {
            docOpenCount += Math.max(0, Number(parsed.allOpenCount) || 0);
          }
        } catch {
          // Ignore unavailable or out-of-whitelist mounted entry during fast badge scan
        }
      }
    }

    for (const tk of list) {
      if (!tk || typeof tk !== 'object') continue;
      const st = normalizeTaskStatus(tk.status, 'active');
      if (st !== 'active' && st !== 'blocked') continue;
      const docs = normalizeTaskDocs(tk.docs);
      for (const d of docs) {
        if (!d || d.kind === 'url' || !String(d.target || '').toLowerCase().endsWith('.md')) {
          continue;
        }
        try {
          const resolved = resolveSafeChecklistDocPath(d.target, {
            baseDir: cleanBase,
            appDataDir,
          });
          const normReal = normalizePathCompare(resolved.absPath);
          if (seenRealPaths.has(normReal)) continue;
          seenRealPaths.add(normReal);
          const parsed = readAndParseTodoDocCached(resolved.absPath, {
            maxBytes: CHECKLIST_DOC_MAX_BYTES,
            fallbackTitle: d.label || resolved.fileName,
          });
          if (parsed && parsed.exists && !parsed.tooLarge && (Number(parsed.allTotalCount) || 0) > 0) {
            docOpenCount += Math.max(0, Number(parsed.allOpenCount) || 0);
          }
        } catch {
          // Ignore unavailable or non-whitelisted linked doc
        }
      }
    }

    const summaryResult = {
      todoOpenCount: taskOpenCount + docOpenCount,
      todoDocOpenCount: docOpenCount,
    };
    if (scopeTodoSummaryMemo.has(memoKey)) {
      scopeTodoSummaryMemo.delete(memoKey);
    } else {
      while (scopeTodoSummaryMemo.size >= SCOPE_TODO_SUMMARY_MEMO_MAX) {
        const oldest = scopeTodoSummaryMemo.keys().next().value;
        if (oldest === undefined) break;
        scopeTodoSummaryMemo.delete(oldest);
      }
    }
    scopeTodoSummaryMemo.set(memoKey, {
      ...summaryResult,
      at: Date.now(),
    });
    return summaryResult;
  }

  function collectAuthorizedChecklistDocs({
    db,
    scopeCtx,
    baseDir,
    stateDir,
    appDataDir,
    scopeTasksOverride = null,
  }) {
    const byNormReal = new Map();
    const byDocId = new Map();
    const byStoredId = new Map();

    const mountedDocs = readMountedTodoDocsList(scopeCtx.scopeKey, stateDir);
    for (const m of mountedDocs) {
      try {
        const resolved = resolveSafeChecklistDocPath(m.filePath, { baseDir, appDataDir });
        const normReal = normalizePathCompare(resolved.absPath);
        const computedDocId = `tdoc-${createHash('sha1').update(normReal).digest('hex').slice(0, 10)}`;
        const rec = {
          resolved,
          docId: computedDocId,
          mountKind: 'mounted',
          label: m.label || '',
        };
        byNormReal.set(normReal, rec);
        byDocId.set(computedDocId, rec);
        if (m.docId && m.docId !== computedDocId) {
          byStoredId.set(m.docId, rec);
        }
      } catch {
        // Skip invalid or missing mounted docs
      }
    }

    const scopeTasks = Array.isArray(scopeTasksOverride)
      ? scopeTasksOverride
      : queryTasksByScope(db, scopeCtx.scopeKey, { includeArchived: false });
    for (const tk of scopeTasks) {
      const st = normalizeTaskStatus(tk.status, 'active');
      if (st !== 'active' && st !== 'blocked') continue;
      for (const d of normalizeTaskDocs(tk.docs)) {
        if (!d || d.kind === 'url' || !String(d.target || '').toLowerCase().endsWith('.md')) continue;
        try {
          const resolved = resolveSafeChecklistDocPath(d.target, { baseDir, appDataDir });
          const normReal = normalizePathCompare(resolved.absPath);
          const computedDocId = `tdoc-${createHash('sha1').update(normReal).digest('hex').slice(0, 10)}`;
          if (!byNormReal.has(normReal)) {
            const rec = {
              resolved,
              docId: computedDocId,
              mountKind: 'linked_doc',
              label: d.label || '',
            };
            byNormReal.set(normReal, rec);
            byDocId.set(computedDocId, rec);
          }
          if (d.id) {
            byStoredId.set(d.id, byNormReal.get(normReal));
          }
        } catch {
          // Skip invalid or out-of-bounds linked docs
        }
      }
    }
    return { byNormReal, byDocId, byStoredId };
  }

  function resolveAuthorizedChecklistDocTarget({ db, scopeCtx, params }) {
    const baseDir = resolveEffectiveBaseDir(scopeCtx);
    const stateDir = typeof getStateDir === 'function' ? getStateDir() : '';
    const appDataDir = typeof getAppDataDir === 'function' ? getAppDataDir() : '';
    const rawDocId = String(params.docId || params.sourceId || '').trim();
    const rawPath = String(params.filePath || params.path || params.target || '').trim();
    if (!rawDocId && !rawPath) {
      throw buildDossierError('`docId` or `filePath` is required.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }

    const authIndex = collectAuthorizedChecklistDocs({
      db,
      scopeCtx,
      baseDir,
      stateDir,
      appDataDir,
    });

    let matchedRec = null;
    if (rawPath) {
      const resolvedCheck = resolveSafeChecklistDocPath(rawPath, { baseDir, appDataDir });
      const normReal = normalizePathCompare(resolvedCheck.absPath);
      matchedRec = authIndex.byNormReal.get(normReal) || null;
      if (!matchedRec) {
        throw buildDossierError(
          'Checklist document is not mounted or linked in an active task for this project.',
          { code: 'FORBIDDEN', statusCode: 403 },
        );
      }
    } else {
      matchedRec = authIndex.byDocId.get(rawDocId) || authIndex.byStoredId.get(rawDocId) || null;
      if (!matchedRec) {
        throw buildDossierError(`Checklist document "${rawDocId}" not found in current scope.`, {
          code: 'ENOENT',
          statusCode: 404,
        });
      }
    }

    // Re-compute docId strictly from server-resolved realpath (never trust client docId)
    const serverDocId = `tdoc-${createHash('sha1').update(normalizePathCompare(matchedRec.resolved.absPath)).digest('hex').slice(0, 10)}`;
    return { resolved: matchedRec.resolved, docId: serverDocId, label: matchedRec.label };
  }

  function buildMultiTodoAdvancePrompt({
    entries = [],
    leadingCommand = '',
    quotedNote = '',
    locale = 'en',
  } = {}) {
    const loc = locale === 'zh-CN' || locale === 'zh-TW' ? locale : 'en';
    const cmdPrefix = leadingCommand ? `${leadingCommand}\n\n` : '';
    const totalCount = entries.reduce((sum, e) => sum + (e.todos?.length || 0), 0);
    const taskLocals = entries
      .filter((e) => e.source.kind === 'task' && e.source.localId)
      .map((e) => e.source.localId);

    const groupBlocks = [];
    for (const entry of entries) {
      const src = entry.source;
      const headLine =
        src.kind === 'task'
          ? loc === 'zh-CN'
            ? `- **任务 \`${src.localId}\`**（${src.title} | 状态: \`${src.status}\` | 档案: \`${src.briefPath || src.filePath}\`）:`
            : loc === 'zh-TW'
              ? `- **任務 \`${src.localId}\`**（${src.title} | 狀態: \`${src.status}\` | 檔案: \`${src.briefPath || src.filePath}\`）:`
              : `- **Task \`${src.localId}\`** (${src.title} | Status: \`${src.status}\` | Dossier: \`${src.briefPath || src.filePath}\`):`
          : loc === 'zh-CN'
            ? `- **外部清单**（${src.title} | 路径: \`${src.filePath}\`）:`
            : loc === 'zh-TW'
              ? `- **外部清單**（${src.title} | 路徑: \`${src.filePath}\`）:`
              : `- **Checklist Doc** (${src.title} | Path: \`${src.filePath}\`):`;
      const itemLines = entry.todos.map((td) => {
        const cleanText = sanitizeTodoTextForPrompt(td.text);
        const secTag = td.sectionHeading || td.sectionGroup;
        const secHint = secTag ? ` [${sanitizeTodoTextForPrompt(secTag)}]` : '';
        return `  - [#${td.todoIndex}] [ ] ${cleanText}${secHint}`;
      });
      groupBlocks.push(headLine, ...itemLines);
    }

    const summaryTag = taskLocals.length > 0 ? taskLocals.slice(0, 3).join(', ') : `${entries.length}`;
    if (loc === 'zh-CN') {
      return {
        sendTitle: sanitizeSingleLineTaskText(
          `[看板批量推进待办] ${summaryTag} (共 ${totalCount} 项)`,
          160,
        ),
        message:
          cmdPrefix +
          [
            `[BOARD_TODO_ADVANCE] 用户已在 APT「待办」工作台跨 ${entries.length} 个来源选中以下 ${totalCount} 项待办，请求协调推进执行：`,
            ...groupBlocks,
            quotedNote ? `- **用户补充要求**:\n${quotedNote}` : '',
            '- **执行建议**:',
            `  1. 请结合对应任务档案或外部清单上下文，判断哪些条目可由总控直接处理（文档/协调/记忆），哪些应通过 \`dispatch_thread\` 派发隔离 Worker 线程并行推进。`,
            `  2. 推进或完成后，请优先调用 \`manage_task_todos\` 更新对应待办条目的勾选状态或备注（如需修订方案全文，可再调用 \`manage_tasks(action="update_dossier", ...)\`）。`,
          ]
            .filter(Boolean)
            .join('\n'),
      };
    }

    if (loc === 'zh-TW') {
      return {
        sendTitle: sanitizeSingleLineTaskText(
          `[看板批次推進待辦] ${summaryTag} (共 ${totalCount} 項)`,
          160,
        ),
        message:
          cmdPrefix +
          [
            `[BOARD_TODO_ADVANCE] 使用者已在 APT「待辦」工作台跨 ${entries.length} 個來源選中以下 ${totalCount} 項待辦，請求協調推進執行：`,
            ...groupBlocks,
            quotedNote ? `- **使用者補充要求**:\n${quotedNote}` : '',
            '- **執行建議**:',
            `  1. 請結合對應任務檔案或外部清單上下文，判斷哪些條目可由總控直接處理（文件/協調/記憶），哪些應透過 \`dispatch_thread\` 派發隔離 Worker 執行緒平行推進。`,
            `  2. 推進或完成後，請優先呼叫 \`manage_task_todos\` 更新對應待辦條目的勾選狀態或備註（如需修訂方案全文，可再呼叫 \`manage_tasks(action="update_dossier", ...)\`）。`,
          ]
            .filter(Boolean)
            .join('\n'),
      };
    }

    return {
      sendTitle: sanitizeSingleLineTaskText(
        `[Board Batch Todo Advance] ${summaryTag} (${totalCount} item${totalCount === 1 ? '' : 's'})`,
        160,
      ),
      message:
        cmdPrefix +
        [
          `[BOARD_TODO_ADVANCE] The user selected ${totalCount} todo item(s) across ${entries.length} source(s) in the APT Todo Workbench and requested advancing them:`,
          ...groupBlocks,
          quotedNote ? `- **User Note**:\n${quotedNote}` : '',
          '- **Next Steps**:',
          `  1. Review the task dossier or checklist context above, handle coordination/doc steps directly or dispatch isolated Worker thread(s) via \`dispatch_thread\`.`,
          `  2. Once progressed or completed, prefer \`manage_task_todos\` to update todo status/notes (and use \`manage_tasks(action="update_dossier", ...)\` if solution/background also needs updates).`,
        ]
          .filter(Boolean)
          .join('\n'),
    };
  }

  async function executeTaskTodosAction(params = {}) {
    const requestedAction = String(params?.action || '').trim().toLowerCase();
    if (!TASK_TODOS_ACTIONS.has(requestedAction)) {
      throw buildDossierError(
        `Unsupported or missing task todos action: ${requestedAction || '(empty)'}. Expected one of: ${[...TASK_TODOS_ACTIONS].join(', ')}.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }

    const blockTmpdirWrite = requestedAction === 'mount_checklist_doc';
    if (blockTmpdirWrite) {
      assertTaskScopeNotTmpdir(`tasks:executeTaskTodosAction(${requestedAction})`, params);
    }
    const authorized = await authorizeCoordinatorActionScope(
      params,
      `task_todos_action(${requestedAction})`,
    );
    const { auth, db, scopeCtx } = authorized;
    if (blockTmpdirWrite) {
      assertTaskScopeNotTmpdir(`tasks:executeTaskTodosAction(${requestedAction})`, params, scopeCtx);
    }
    const activeDb = db || openStoreDb();
    assertCoordinatorMatchForMutation(activeDb, scopeCtx, `task_todos_action(${requestedAction})`);
    const baseDir = resolveEffectiveBaseDir(scopeCtx);
    const stateDir = typeof getStateDir === 'function' ? getStateDir() : '';
    const appDataDir = typeof getAppDataDir === 'function' ? getAppDataDir() : '';

    if (requestedAction === 'mount_checklist_doc') {
      const rawPath = String(params.filePath ?? params.path ?? params.target ?? '').trim();
      const resolved = resolveSafeChecklistDocPath(rawPath, { baseDir, appDataDir });
      const normReal = normalizePathCompare(resolved.absPath);
      const docId = `tdoc-${createHash('sha1').update(normReal).digest('hex').slice(0, 10)}`;
      const parsedPreview = readAndParseTodoDocCached(resolved.absPath, {
        maxBytes: CHECKLIST_DOC_MAX_BYTES,
        fallbackTitle: resolved.fileName,
      });
      const customLabel = sanitizeSingleLineTaskText(
        params.label || parsedPreview.title || resolved.fileName,
        TASK_DOC_LABEL_MAX_LEN,
      );
      const nowIso = new Date().toISOString();
      const { result: mountRes } = mutateMountedTodoDocsList(scopeCtx.scopeKey, stateDir, (docs) => {
        const existing = docs.find((d) => d.docId === docId || normalizePathCompare(d.filePath) === normReal);
        if (existing) {
          return { docs, result: { doc: existing, alreadyMounted: true } };
        }
        if (docs.length >= TASK_TODO_MOUNTED_DOCS_MAX) {
          throw buildDossierError(
            `Cannot mount more than ${TASK_TODO_MOUNTED_DOCS_MAX} checklist documents per project.`,
            { code: 'too_many_docs', statusCode: 400 },
          );
        }
        const entry = {
          docId,
          filePath: resolved.absPath,
          label: customLabel || resolved.fileName,
          mountedAt: nowIso,
        };
        return { docs: [...docs, entry], result: { doc: entry, alreadyMounted: false } };
      });
      const scopeTasks = queryTasksByScope(activeDb, scopeCtx.scopeKey, { includeArchived: false });
      const indexes = buildScopeThreadIndexesForTodos(
        activeDb,
        scopeCtx.scopeKey,
        scopeTasks,
        scopeCtx.scopeCoord,
      );
      const source = buildChecklistDocSourceFromSafePath({
        docId: mountRes.doc.docId,
        resolved,
        mountKind: 'mounted',
        label: mountRes.doc.label,
        indexes,
      });
      invalidateScopeTodoSummaryMemo(scopeCtx.scopeKey);
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: auth.registeredCoordId,
        alreadyMounted: mountRes.alreadyMounted,
        doc: mountRes.doc,
        source,
      };
    }

    if (requestedAction === 'unmount_checklist_doc') {
      const rawDocId = String(params.docId || params.sourceId || '').trim();
      const rawPath = String(params.filePath || params.path || params.target || '').trim();
      if (!rawDocId && !rawPath) {
        throw buildDossierError('`docId` or `filePath` is required for unmount_checklist_doc.', {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      const normRawPath = rawPath ? normalizePathCompare(rawPath) : '';
      const { result: unmountRes } = mutateMountedTodoDocsList(scopeCtx.scopeKey, stateDir, (docs) => {
        const idx = docs.findIndex(
          (d) =>
            (rawDocId && d.docId === rawDocId) ||
            (normRawPath && normalizePathCompare(d.filePath) === normRawPath),
        );
        if (idx < 0) return { docs, result: { removed: false, docId: rawDocId } };
        const removed = docs[idx];
        const nextDocs = [...docs.slice(0, idx), ...docs.slice(idx + 1)];
        return { docs: nextDocs, result: { removed: true, docId: removed.docId, filePath: removed.filePath } };
      });
      invalidateScopeTodoSummaryMemo(scopeCtx.scopeKey);
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: auth.registeredCoordId,
        removed: Boolean(unmountRes?.removed),
        docId: unmountRes?.docId || rawDocId,
      };
    }

    if (requestedAction === 'toggle_doc_todo' || requestedAction === 'add_doc_todo') {
      const rawExpected = params.expectedBaseSha256 ?? params.expectedCurrentSha256;
      const expectedSha =
        rawExpected !== undefined && rawExpected !== null ? String(rawExpected).trim().toLowerCase() : '';
      if (!expectedSha || !DOSSIER_LEDGER_SHA256_RE.test(expectedSha)) {
        throw buildDossierError(
          `Valid 64-char \`expectedBaseSha256\` is required for ${requestedAction}.`,
          { code: 'invalid_request', statusCode: 400 },
        );
      }

      if (requestedAction === 'add_doc_todo') {
        validateTodoTextInput(params.text);
      } else {
        const rawSel =
          params.selector !== undefined && params.selector !== null && params.selector !== ''
            ? params.selector
            : params.lineHash;
        const hashSel = parseTodoLineHashSelector(rawSel, params.selector !== undefined ? 'selector' : 'lineHash');
        const pTodoIdx = parseNonNegativeIntSelector(params.todoIndex, 'todoIndex');
        const pLineIdx = parseNonNegativeIntSelector(params.lineIndex, 'lineIndex');
        if (!hashSel.hash && pTodoIdx === null && pLineIdx === null) {
          throw buildDossierError(
            '`selector`, `lineHash`, `todoIndex`, or `lineIndex` is required for toggle_doc_todo.',
            { code: 'invalid_request', statusCode: 400 },
          );
        }
        parseOptionalBooleanStrict(params.checked, 'checked');
      }

      const targetDoc = resolveAuthorizedChecklistDocTarget({ db: activeDb, scopeCtx, params });
      const lockRes = withMemoryLock(targetDoc.resolved.absPath, () => {
        const freshCheck = resolveSafeChecklistDocPath(targetDoc.resolved.absPath, {
          baseDir,
          appDataDir,
        });
        const currentRaw = readFileSync(freshCheck.absPath, 'utf8');
        const currentSha256 = computeDossierContentSha256(currentRaw);
        if (currentSha256 !== expectedSha) {
          return {
            conflict: true,
            reason: 'Checklist document changed on disk since your last read.',
            currentSha256,
            resolved: freshCheck,
          };
        }

        let applied;
        try {
          applied = applyChecklistDocTodoMutation(currentRaw, {
            action: requestedAction,
            selector: params.selector,
            lineHash: params.lineHash,
            todoIndex: params.todoIndex,
            lineIndex: params.lineIndex,
            checked: params.checked,
            text: params.text,
            sectionGroup: params.sectionGroup,
            sectionHeading: params.sectionHeading,
            sectionOrder: params.sectionOrder,
            position: params.position,
          });
        } catch (err) {
          if (err?.code === 'dossier_conflict') {
            return {
              conflict: true,
              reason: err.message,
              currentSha256,
              resolved: freshCheck,
            };
          }
          throw err;
        }

        const nextBytes = Buffer.byteLength(applied.content, 'utf8');
        if (nextBytes > CHECKLIST_DOC_MAX_BYTES) {
          throw buildDossierError(
            `Checklist content exceeds 512 KB limit (${nextBytes} > ${CHECKLIST_DOC_MAX_BYTES} bytes).`,
            { code: 'FILE_TOO_LARGE', statusCode: 400 },
          );
        }
        writeMemoryFileAtomic(freshCheck.absPath, applied.content);
        invalidateTodoDocParseCache(freshCheck.absPath);
        return {
          conflict: false,
          contentSha256: applied.contentSha256,
          todo: applied.todo,
          resolved: freshCheck,
        };
      });

      const scopeTasks = queryTasksByScope(activeDb, scopeCtx.scopeKey, { includeArchived: false });
      const indexes = buildScopeThreadIndexesForTodos(
        activeDb,
        scopeCtx.scopeKey,
        scopeTasks,
        scopeCtx.scopeCoord,
      );
      const mountedDocs = readMountedTodoDocsList(scopeCtx.scopeKey, stateDir);
      const isMounted = mountedDocs.some((d) => d.docId === targetDoc.docId);
      const freshSource = buildChecklistDocSourceFromSafePath({
        docId: targetDoc.docId,
        resolved: lockRes.resolved,
        mountKind: isMounted ? 'mounted' : 'linked_doc',
        label: targetDoc.label,
        indexes,
      });

      if (lockRes.conflict) {
        const err = buildDossierError(lockRes.reason, { code: 'dossier_conflict', statusCode: 409 });
        err.currentSha256 = lockRes.currentSha256;
        err.expectedCurrentSha256 = expectedSha;
        err.source = freshSource;
        throw err;
      }

      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: auth.registeredCoordId,
        docId: targetDoc.docId,
        filePath: lockRes.resolved.absPath,
        contentSha256: lockRes.contentSha256,
        todo: lockRes.todo,
        source: freshSource,
      };
    }

    // advance_multi_todos
    const registeredCoordId = String(auth.registeredCoordId || '').trim();
    if (!registeredCoordId) {
      throw buildDossierError(
        'No active Coordinator conversation found for this project scope. Bind a Coordinator first.',
        { code: 'coordinator_required', statusCode: 403 },
      );
    }
    if (typeof invokeAgentApiSend !== 'function') {
      throw new Error('invokeAgentApiSend is not configured.');
    }

    const rawNoteInput = params.note !== undefined ? params.note : params.message;
    const cleanNote = normalizeTodoAdvanceNoteInput(rawNoteInput);

    if (!Array.isArray(params.items) || params.items.length === 0) {
      throw buildDossierError('Non-empty `items` array is required for advance_multi_todos.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (params.items.length > TASK_TODO_ADVANCE_MAX_ITEMS) {
      throw buildDossierError(
        `Cannot advance more than ${TASK_TODO_ADVANCE_MAX_ITEMS} todo items at once.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }

    const scopeTasks = queryTasksByScope(activeDb, scopeCtx.scopeKey, { includeArchived: false });
    const tasksByKey = new Map(scopeTasks.map((tk) => [tk.taskKey, tk]));
    const tasksByLocalLower = new Map(
      scopeTasks.map((tk) => [getTaskDisplayId(tk).toLowerCase(), tk]),
    );
    const authDocsIndex = collectAuthorizedChecklistDocs({
      db: activeDb,
      scopeCtx,
      baseDir,
      stateDir,
      appDataDir,
      scopeTasksOverride: scopeTasks,
    });

    // Group requested items by sourceId
    const groupedRequests = new Map();
    for (const rawItem of params.items) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        throw buildDossierError('Invalid entry in `items`: expected an object.', {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      const sourceId = String(rawItem.sourceId || rawItem.taskId || rawItem.docId || '').trim();
      if (!sourceId) {
        throw buildDossierError('Each item in `items` requires `sourceId`.', {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      const rawSel =
        rawItem.selector !== undefined && rawItem.selector !== null && rawItem.selector !== ''
          ? rawItem.selector
          : rawItem.lineHash;
      const hashSel = parseTodoLineHashSelector(rawSel, 'selector');
      const pTodoIdx = parseNonNegativeIntSelector(rawItem.todoIndex, 'todoIndex');
      const pLineIdx = parseNonNegativeIntSelector(rawItem.lineIndex, 'lineIndex');
      if (!hashSel.hash && pTodoIdx === null && pLineIdx === null) {
        throw buildDossierError(
          'Each item in `items` requires `selector`, `lineHash`, `todoIndex`, or `lineIndex`.',
          { code: 'invalid_request', statusCode: 400 },
        );
      }
      const rawExpectedBase = rawItem.expectedBaseSha256 ?? rawItem.expectedCurrentSha256;
      const expectedBaseSha256 =
        rawExpectedBase !== undefined && rawExpectedBase !== null && rawExpectedBase !== ''
          ? String(rawExpectedBase).trim().toLowerCase()
          : '';
      if (expectedBaseSha256 && !DOSSIER_LEDGER_SHA256_RE.test(expectedBaseSha256)) {
        throw buildDossierError('Invalid `expectedBaseSha256` in item: expected 64-char hex.', {
          code: 'invalid_request',
          statusCode: 400,
        });
      }

      if (!groupedRequests.has(sourceId)) {
        groupedRequests.set(sourceId, []);
      }
      groupedRequests.get(sourceId).push({
        sourceId,
        hashSel,
        todoIndex: pTodoIdx,
        lineIndex: pLineIdx,
        expectedBaseSha256,
      });
    }

    const verifiedEntries = [];
    const sigParts = [];

    for (const [sourceId, itemReqs] of groupedRequests.entries()) {
      const matchedTask =
        tasksByKey.get(sourceId) || tasksByLocalLower.get(sourceId.toLowerCase()) || null;
      let targetAbsPath = '';
      let sourceMeta = null;

      if (matchedTask) {
        const loc = resolveTaskDossierLocation({
          task: matchedTask,
          baseDir,
          scopeKey: scopeCtx.scopeKey,
          stateDir,
        });
        const check = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, { maxBytes: 0 });
        if (!check.exists) {
          throw buildDossierError(`Task dossier does not exist at "${loc.relBriefPath}".`, {
            code: 'ENOENT',
            statusCode: 404,
          });
        }
        if (check.byteSize > TASK_DOSSIER_MAX_BYTES) {
          throw buildDossierError(
            `Existing dossier "${loc.relBriefPath}" exceeds 256 KB limit.`,
            { code: 'FILE_TOO_LARGE', statusCode: 400 },
          );
        }
        targetAbsPath = check.absPath;
        sourceMeta = {
          sourceId: matchedTask.taskKey,
          kind: 'task',
          localId: getTaskDisplayId(matchedTask),
          title: sanitizeSingleLineTaskText(matchedTask.title || getTaskDisplayId(matchedTask), 120),
          status: normalizeTaskStatus(matchedTask.status, 'active'),
          briefPath: matchedTask.briefPath || loc.relBriefPath,
          filePath: targetAbsPath,
        };
      } else {
        const docRecord = authDocsIndex.byDocId.get(sourceId) || authDocsIndex.byStoredId.get(sourceId) || null;
        if (!docRecord) {
          // Verify whether sourceId belongs to a foreign task for clean 403
          const foreignTask = queryTasksByKeys(activeDb, [sourceId])[sourceId] || null;
          if (foreignTask && !isSameTaskScopeKey(foreignTask.workspaceKey, scopeCtx.scopeKey)) {
            throw buildDossierError(
              `Cross-project access denied: task "${sourceId}" belongs to a different scope.`,
              { code: 'forbidden_cross_project', statusCode: 403 },
            );
          }
          throw buildDossierError(`Todo source "${sourceId}" not found in current project scope.`, {
            code: 'ENOENT',
            statusCode: 404,
          });
        }
        const resolved = docRecord.resolved;
        targetAbsPath = resolved.absPath;
        sourceMeta = {
          sourceId: docRecord.docId,
          kind: 'checklist_doc',
          docId: docRecord.docId,
          title: sanitizeSingleLineTaskText(docRecord.label || resolved.fileName, 120),
          filePath: targetAbsPath,
        };
      }

      const verifyRes = withMemoryLock(targetAbsPath, () => {
        const raw = readFileSync(targetAbsPath, 'utf8');
        const currentSha256 = computeDossierContentSha256(raw);
        for (const req of itemReqs) {
          if (req.expectedBaseSha256 && req.expectedBaseSha256 !== currentSha256) {
            return {
              conflict: true,
              reason: `Source "${sourceMeta.localId || sourceMeta.title}" changed on disk since your last read.`,
              currentSha256,
              expectedSha256: req.expectedBaseSha256,
            };
          }
        }
        const scanned = scanTaskDossierTodos(raw, { includeAllSections: true });
        if (sourceMeta.kind === 'checklist_doc') {
          const docTitle = extractMarkdownDocumentTitle(raw, sourceMeta.title);
          if (docTitle) sourceMeta.title = sanitizeSingleLineTaskText(docTitle, 120);
        }
        const matchedTodos = [];
        const seenSelectors = new Set();
        for (const req of itemReqs) {
          const td = resolveTodoSelector(scanned.todos, {
            todoIndex: req.todoIndex,
            lineIndex: req.lineIndex,
            hash: req.hashSel.hash,
            occ: req.hashSel.occ,
          });
          if (!td) {
            return {
              conflict: true,
              reason: `Selected todo item no longer matches "${sourceMeta.localId || sourceMeta.title}" on disk.`,
              currentSha256,
              expectedSha256: req.expectedBaseSha256 || '',
            };
          }
          if (td.checked) {
            throw buildDossierError(
              `Selected todo item #${td.todoIndex} is already completed.`,
              { code: 'todo_already_completed', statusCode: 400 },
            );
          }
          if (!seenSelectors.has(td.selector)) {
            seenSelectors.add(td.selector);
            matchedTodos.push(td);
          }
        }
        return { conflict: false, currentSha256, matchedTodos };
      });

      if (verifyRes.conflict) {
        const err = buildDossierError(verifyRes.reason, { code: 'dossier_conflict', statusCode: 409 });
        err.currentSha256 = verifyRes.currentSha256;
        err.expectedCurrentSha256 = verifyRes.expectedSha256 || '';
        err.sourceId = sourceMeta.sourceId;
        throw err;
      }

      verifiedEntries.push({ source: sourceMeta, todos: verifyRes.matchedTodos });
      sigParts.push(
        `${sourceMeta.sourceId}:${verifyRes.currentSha256}:${verifyRes.matchedTodos.map((td) => td.selector).join(',')}`,
      );
    }

    const multiLockKey = `${stateDir}|${scopeCtx.scopeKey}|multi_todo_advance`;
    if (todoAdvanceInFlight.has(multiLockKey)) {
      const err = buildDossierError(
        'A batch todo advance request is already in progress for this scope.',
        { code: 'in_progress', statusCode: 409 },
      );
      err.deduplicated = true;
      throw err;
    }

    todoAdvanceInFlight.add(multiLockKey);
    try {
      const latestDb = useSqliteDirect ? openStoreDb() : null;
      const latestCtx = useSqliteDirect ? makeDbAuthCtx(latestDb) : loadRegistry({ bypassCache: true });
      let coordValid = true;
      let latestCoordRecord = null;
      try {
        assertNotRetiredCoordinator(latestCtx, { coordinatorId: registeredCoordId });
        latestCoordRecord = lookupCoordinatorForScope(latestCtx, {
          scopeKey: scopeCtx.scopeKey,
          workspacePath: scopeCtx.workspacePath || '',
          projectId: scopeCtx.rawProjId || scopeCtx.projectId || '',
        });
        const latestCoordId = String(latestCoordRecord?.conversationId || '').trim();
        if (
          !latestCoordRecord ||
          !latestCoordId ||
          (latestCoordRecord.key && !isSameTaskScopeKey(latestCoordRecord.key, scopeCtx.scopeKey)) ||
          latestCoordId !== registeredCoordId ||
          (latestDb &&
            Boolean(queryThreadByConversationId(latestDb, latestCoordId, { includeTaskPrompt: false })))
        ) {
          coordValid = false;
        }
      } catch {
        coordValid = false;
      }
      if (!coordValid) {
        throw buildDossierError(
          'Project Coordinator changed or retired during verification. Please refresh and retry.',
          { code: 'coordinator_changed', statusCode: 409 },
        );
      }

      const nowMs = Date.now();
      pruneTodoAdvanceRecent(nowMs);
      const sig = `${registeredCoordId}|${sigParts.sort().join(';')}|${cleanNote}`;
      const prevSent = todoAdvanceRecent.get(multiLockKey);
      if (prevSent && prevSent.sig === sig && nowMs - prevSent.at < TODO_ADVANCE_COOLDOWN_MS) {
        const err = buildDossierError(
          'An identical batch todo advance request was just sent to Coordinator.',
          { code: 'recently_requested', statusCode: 409 },
        );
        err.deduplicated = true;
        throw err;
      }

      const rawAppLoc = typeof resolveAppLocale === 'function' ? resolveAppLocale() : 'en';
      const effLoc = rawAppLoc === 'zh-CN' || rawAppLoc === 'zh-TW' ? rawAppLoc : 'en';
      const { leadingCommand, remainingNote } = splitLeadingSlashCommandFromNote(cleanNote);
      const quotedNote = remainingNote ? quoteCustomNote(remainingNote) : '';
      const { sendTitle, message } = buildMultiTodoAdvancePrompt({
        entries: verifiedEntries,
        leadingCommand,
        quotedNote,
        locale: effLoc,
      });

      const targetProjectId =
        latestCoordRecord?.projectId && latestCoordRecord.projectId !== 'outside-of-project'
          ? latestCoordRecord.projectId
          : scopeCtx.projectId && scopeCtx.projectId !== 'outside-of-project'
            ? scopeCtx.projectId
            : '';

      try {
        await invokeAgentApiSend({
          conversationId: registeredCoordId,
          message,
          title: sendTitle,
          projectId: targetProjectId,
          timeoutMs: 12000,
        });
      } catch (err) {
        if (targetProjectId && !err?.isTimeout && err?.code !== 'ENOENT') {
          try {
            await invokeAgentApiSend({
              conversationId: registeredCoordId,
              message,
              title: sendTitle,
              projectId: '',
              timeoutMs: 10000,
            });
          } catch (retryErr) {
            throw buildDossierError(
              retryErr?.message || 'Failed to deliver batch todo advance request to Coordinator.',
              { code: retryErr?.code ? String(retryErr.code) : 'send_failed', statusCode: 500 },
            );
          }
        } else {
          throw buildDossierError(
            err?.message || 'Failed to deliver batch todo advance request to Coordinator.',
            { code: err?.code ? String(err.code) : 'send_failed', statusCode: 500 },
          );
        }
      }

      todoAdvanceRecent.set(multiLockKey, { at: Date.now(), sig });
      pruneTodoAdvanceRecent();

      const sentCount = verifiedEntries.reduce((sum, e) => sum + e.todos.length, 0);
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        coordinatorId: registeredCoordId,
        sentCount,
        sourceCount: verifiedEntries.length,
        sources: verifiedEntries.map((e) => ({
          sourceId: e.source.sourceId,
          kind: e.source.kind,
          count: e.todos.length,
        })),
        sentAt: new Date().toISOString(),
      };
    } finally {
      todoAdvanceInFlight.delete(multiLockKey);
    }
  }

  /**
   * Unified structured Markdown todo CRUD across task dossiers and authorized external checklists.
   */
  async function manageTaskTodos(args = {}) {
    const requestedAction = String(args?.action || '').trim().toLowerCase();
    if (!TODO_CRUD_ACTIONS.has(requestedAction)) {
      throw buildDossierError(
        `Invalid \`manage_task_todos\` action "${args?.action || ''}". Expected one of: list, insert, update, delete, batch.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }

    const rawTaskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    const rawDocId = typeof args.docId === 'string' ? args.docId.trim() : '';
    if (rawTaskId && rawDocId) {
      throw buildDossierError('Specify either `taskId` or `docId`, not both.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (requestedAction !== 'list' && !rawTaskId && !rawDocId) {
      throw buildDossierError(
        `Either \`taskId\` or \`docId\` is required for \`manage_task_todos(action="${requestedAction}")\`.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }

    const explicitIncludeAll = parseOptionalBooleanStrict(
      args.includeAllSections,
      'includeAllSections',
    );
    const briefPathOverride = typeof args.briefPath === 'string' ? args.briefPath : '';

    const buildCountsFromScanned = (scanned) => {
      const todos = Array.isArray(scanned?.todos) ? scanned.todos : [];
      let done = 0;
      for (const td of todos) {
        if (td?.checked) done += 1;
      }
      return { total: todos.length, done, open: todos.length - done };
    };

    if (requestedAction === 'list') {
      // Pre-validate list query params upfront even if source list ends up empty
      queryTodosFromScanned({ todos: [] }, {
        status: args.status,
        section: args.section,
        query: args.query,
        includeNotes: args.includeNotes,
        limit: args.limit,
        offset: args.offset,
      });
      const rawOffset = parseNonNegativeIntSelector(args.offset, 'offset') ?? 0;
      let effLimit = TASK_TODO_LIST_DEFAULT_LIMIT;
      if (args.limit !== undefined && args.limit !== null && args.limit !== '') {
        const rawLim = parseNonNegativeIntSelector(args.limit, 'limit');
        effLimit = Math.min(TASK_TODO_LIST_MAX_LIMIT, rawLim);
      }

      const scopeCtx = await resolveTaskScope(args, 'manage_task_todos(list)', {
        preferFastScope: true,
      });
      const db = scopeCtx.reg?.__db || openStoreDb();
      const baseDir = resolveEffectiveBaseDir(scopeCtx);
      const stateDir = typeof getStateDir === 'function' ? getStateDir() : '';
      const appDataDir = typeof getAppDataDir === 'function' ? getAppDataDir() : '';
      const expectedProjId = scopeCtx.rawProjId || scopeCtx.projectId;

      const makeCompactTodoList = (scanned, sourceId, includeNotesFlag) =>
        queryTodosFromScanned(scanned, {
          status: args.status,
          section: args.section,
          query: args.query,
          includeNotes: includeNotesFlag,
          sourceId,
          unbounded: true,
        }).todos;

      const loadTaskDossierForList = (loc, fallbackTitle, includeAll) => {
        if (!loc.exists) {
          return {
            exists: false,
            contentSha256: '',
            realPath: '',
            scanned: scanMarkdownTodos('', { includeAllSections: includeAll }),
          };
        }
        const parsed = readAndParseTodoDocCached(loc.absPath, {
          maxBytes: TASK_DOSSIER_MAX_BYTES,
          fallbackTitle,
          includeAllSections: includeAll,
        });
        if (!parsed.tooLarge) {
          return {
            exists: parsed.exists,
            contentSha256: parsed.contentSha256 || '',
            realPath: parsed.realPath || '',
            scanned: parsed.scanned || scanMarkdownTodos('', { includeAllSections: includeAll }),
          };
        }
        const capped = readDossierFileCapped(loc.absPath, loc.byteSize);
        return {
          exists: true,
          contentSha256: computeDossierContentSha256(capped.content),
          realPath: parsed.realPath || safeRealpath(loc.absPath) || loc.absPath,
          scanned: scanMarkdownTodos(capped.content, { includeAllSections: includeAll }),
        };
      };

      const collectedSources = [];
      const collectedTodos = [];

      if (rawTaskId) {
        const task = resolveScopedTaskInDb(db, scopeCtx.scopeKey, rawTaskId, {
          expectedProjectId: expectedProjId,
        });
        const localId = getTaskDisplayId(task);
        const loc = resolveTaskDossierLocation({
          task,
          baseDir,
          scopeKey: scopeCtx.scopeKey,
          stateDir,
          briefPathOverride,
        });
        const includeAll = explicitIncludeAll !== undefined ? explicitIncludeAll : false;
        const loaded = loadTaskDossierForList(loc, task.title || localId, includeAll);
        collectedSources.push({
          sourceId: task.taskKey,
          kind: 'task',
          localId,
          title: sanitizeSingleLineTaskText(task.title || localId, TASK_TITLE_MAX_LEN),
          status: normalizeTaskStatus(task.status, 'active'),
          briefPath: task.briefPath || (loc.exists ? loc.defaultBriefPath : ''),
          exists: loaded.exists,
          contentSha256: loaded.contentSha256,
          counts: buildCountsFromScanned(loaded.scanned),
          sections: loaded.scanned.sections || [],
        });
        collectedTodos.push(...makeCompactTodoList(loaded.scanned, task.taskKey, args.includeNotes));
      } else if (rawDocId) {
        const docTarget = resolveAuthorizedChecklistDocTarget({
          db,
          scopeCtx,
          params: { docId: rawDocId },
        });
        const resolved = docTarget.resolved;
        const includeAll = explicitIncludeAll !== undefined ? explicitIncludeAll : true;
        const parsed = resolved.exists
          ? readAndParseTodoDocCached(resolved.absPath, {
              maxBytes: CHECKLIST_DOC_MAX_BYTES,
              fallbackTitle: docTarget.label || resolved.fileName,
              includeAllSections: includeAll,
            })
          : { exists: false, tooLarge: false, contentSha256: '', title: docTarget.label || resolved.fileName, scanned: null };
        if (parsed.tooLarge) {
          throw buildDossierError(
            `Checklist document exceeds 512 KB limit (${parsed.byteSize} > ${CHECKLIST_DOC_MAX_BYTES} bytes).`,
            { code: 'FILE_TOO_LARGE', statusCode: 400 },
          );
        }
        const scanned =
          parsed.exists && parsed.scanned
            ? parsed.scanned
            : scanMarkdownTodos('', { includeAllSections: includeAll });
        const docTitle = parsed.title || docTarget.label || resolved.fileName;
        collectedSources.push({
          sourceId: docTarget.docId,
          docId: docTarget.docId,
          kind: 'checklist_doc',
          localId: docTitle || resolved.fileName,
          title: docTitle || resolved.fileName,
          filePath: resolved.absPath,
          relPath: resolved.relPath,
          exists: parsed.exists,
          contentSha256: parsed.contentSha256 || '',
          counts: buildCountsFromScanned(scanned),
          sections: scanned.sections || [],
        });
        collectedTodos.push(...makeCompactTodoList(scanned, docTarget.docId, args.includeNotes));
      } else {
        const scopeTasks = queryTasksByScope(db, scopeCtx.scopeKey, { includeArchived: false });
        const activeTasks = sortTaskSummaries(
          scopeTasks
            .filter((tk) => {
              const st = normalizeTaskStatus(tk.status, 'active');
              return st === 'active' || st === 'blocked';
            })
            .map((tk) => ({ ...tk, localId: getTaskDisplayId(tk) })),
        );
        const seenReal = new Set();
        const taskIncludeAll = explicitIncludeAll !== undefined ? explicitIncludeAll : false;
        const docIncludeAll = explicitIncludeAll !== undefined ? explicitIncludeAll : true;

        for (const tk of activeTasks) {
          const localId = getTaskDisplayId(tk);
          const loc = resolveTaskDossierLocation({
            task: tk,
            baseDir,
            scopeKey: scopeCtx.scopeKey,
            stateDir,
          });
          const loaded = loadTaskDossierForList(loc, tk.title || localId, taskIncludeAll);
          if (loaded.exists && loaded.realPath) {
            seenReal.add(normalizePathCompare(loaded.realPath));
          }
          collectedSources.push({
            sourceId: tk.taskKey,
            kind: 'task',
            localId,
            title: sanitizeSingleLineTaskText(tk.title || localId, TASK_TITLE_MAX_LEN),
            status: normalizeTaskStatus(tk.status, 'active'),
            briefPath: tk.briefPath || (loc.exists ? loc.defaultBriefPath : ''),
            exists: loaded.exists,
            contentSha256: loaded.contentSha256,
            counts: buildCountsFromScanned(loaded.scanned),
            sections: loaded.scanned.sections || [],
          });
          collectedTodos.push(...makeCompactTodoList(loaded.scanned, tk.taskKey, args.includeNotes));
        }

        const authIndex = collectAuthorizedChecklistDocs({
          db,
          scopeCtx,
          baseDir,
          stateDir,
          appDataDir,
          scopeTasksOverride: scopeTasks,
        });
        for (const [normReal, rec] of authIndex.byNormReal.entries()) {
          if (seenReal.has(normReal)) continue;
          seenReal.add(normReal);
          try {
            const resolved = rec.resolved;
            const parsed = resolved.exists
              ? readAndParseTodoDocCached(resolved.absPath, {
                  maxBytes: CHECKLIST_DOC_MAX_BYTES,
                  fallbackTitle: rec.label || resolved.fileName,
                  includeAllSections: docIncludeAll,
                })
              : { exists: false, tooLarge: false, contentSha256: '', title: rec.label || resolved.fileName, scanned: null };
            if (parsed.tooLarge) continue;
            const scanned =
              parsed.exists && parsed.scanned
                ? parsed.scanned
                : scanMarkdownTodos('', { includeAllSections: docIncludeAll });
            if (rec.mountKind !== 'mounted' && scanned.todos.length === 0) continue;
            const docTitle = parsed.title || rec.label || resolved.fileName;
            collectedSources.push({
              sourceId: rec.docId,
              docId: rec.docId,
              kind: 'checklist_doc',
              localId: docTitle || resolved.fileName,
              title: docTitle || resolved.fileName,
              filePath: resolved.absPath,
              relPath: resolved.relPath,
              exists: parsed.exists,
              contentSha256: parsed.contentSha256 || '',
              counts: buildCountsFromScanned(scanned),
              sections: scanned.sections || [],
            });
            collectedTodos.push(...makeCompactTodoList(scanned, rec.docId, args.includeNotes));
          } catch {
            // Skip unavailable checklist doc
          }
        }
      }

      const pagedTodos = collectedTodos.slice(rawOffset, rawOffset + effLimit);
      return {
        ok: true,
        action: 'list',
        scopeKey: scopeCtx.scopeKey,
        projectId: scopeCtx.projectId,
        totalMatched: collectedTodos.length,
        hasMore: rawOffset + pagedTodos.length < collectedTodos.length,
        sources: collectedSources,
        todos: pagedTodos,
      };
    }

    // Mutating actions: insert | update | delete | batch
    const blockTmpdirWrite = requestedAction !== 'delete';
    if (blockTmpdirWrite) {
      assertTaskScopeNotTmpdir(`tasks:manageTaskTodos(${requestedAction})`, args);
    }
    const scopeCtx = await resolveTaskScope(args, `manage_task_todos(${requestedAction})`);
    if (blockTmpdirWrite) {
      assertTaskScopeNotTmpdir(`tasks:manageTaskTodos(${requestedAction})`, args, scopeCtx);
    }
    const db = scopeCtx.reg?.__db || openStoreDb();
    assertCoordinatorMatchForMutation(db, scopeCtx, `manage_task_todos(${requestedAction})`);
    const baseDir = resolveEffectiveBaseDir(scopeCtx);
    const repoRoot = scopeCtx.scopeCoord?.repoRoot || baseDir;
    const stateDir = typeof getStateDir === 'function' ? getStateDir() : '';
    const appDataDir = typeof getAppDataDir === 'function' ? getAppDataDir() : '';
    const expectedProjId = scopeCtx.rawProjId || scopeCtx.projectId;
    const normCaller = String(args.callerSource || '').trim().toLowerCase();
    const isCoordDirectCall = normCaller !== 'remote_ui' && normCaller !== 'sidecar';

    const rawExpected = normalizeExpectedSha256(args.expectedBaseSha256);

    if (rawTaskId) {
      const existing = resolveScopedTaskInDb(db, scopeCtx.scopeKey, rawTaskId, {
        expectedProjectId: expectedProjId,
      });
      const includeAll = explicitIncludeAll !== undefined ? explicitIncludeAll : false;
      const loc = resolveTaskDossierLocation({
        task: existing,
        baseDir,
        scopeKey: scopeCtx.scopeKey,
        stateDir,
        briefPathOverride,
      });

      const lockRes = withMemoryLock(loc.absPath, () => {
        const latestExisting =
          queryTasksByKeys(db, [existing.taskKey])[existing.taskKey] || existing;
        const lockedNowIso = nextIsoAfter(latestExisting.updatedAt, new Date().toISOString());
        const freshCheck = resolveSafeWorkspaceFilePath(loc.baseRoot, loc.relBriefPath, { maxBytes: 0 });
        let baseMarkdown = '';
        let currentSha256 = '';
        if (freshCheck.exists) {
          if (freshCheck.byteSize > TASK_DOSSIER_MAX_BYTES) {
            throw buildDossierError(
              `Existing dossier "${loc.relBriefPath}" exceeds 256 KB limit (${freshCheck.byteSize} bytes).`,
              { code: 'FILE_TOO_LARGE', statusCode: 400 },
            );
          }
          baseMarkdown = normalizeEol(readFileSync(freshCheck.absPath, 'utf8'));
          currentSha256 = computeDossierContentSha256(baseMarkdown);
        } else {
          if (requestedAction !== 'insert') {
            throw buildDossierError(`Task dossier does not exist at "${loc.relBriefPath}".`, {
              code: 'ENOENT',
              statusCode: 404,
            });
          }
          if (rawExpected !== undefined && rawExpected !== '') {
            return {
              conflict: true,
              reason: 'Task dossier does not exist on disk.',
              currentSha256: '',
              latestTodos: [],
            };
          }
          baseMarkdown = buildTaskDossierTemplate(latestExisting, { nowIso: lockedNowIso });
          currentSha256 = '';
        }

        const makeConflictTodos = (md) =>
          queryTodosFromScanned(scanMarkdownTodos(md, { includeAllSections: includeAll }), {
            limit: TASK_TODO_LIST_MAX_LIMIT,
          }).todos;

        if (rawExpected !== undefined && rawExpected !== currentSha256) {
          return {
            conflict: true,
            reason: 'Task dossier changed on disk since your last read.',
            currentSha256,
            latestTodos: makeConflictTodos(baseMarkdown),
          };
        }

        let applied;
        try {
          applied = applyTodoOpsToMarkdown(baseMarkdown, {
            ...args,
            action: requestedAction,
            includeAllSections: includeAll,
            isDossier: true,
            task: latestExisting,
          });
        } catch (err) {
          if (err?.code === 'dossier_conflict') {
            return {
              conflict: true,
              reason: err.message,
              currentSha256,
              latestTodos: makeConflictTodos(baseMarkdown),
              failedOpIndex: Number.isInteger(err.failedOpIndex) ? err.failedOpIndex : undefined,
            };
          }
          throw err;
        }

        const nextBytes = Buffer.byteLength(applied.content, 'utf8');
        if (nextBytes > TASK_DOSSIER_MAX_BYTES) {
          throw buildDossierError(
            `Dossier content exceeds 256 KB limit (${nextBytes} > ${TASK_DOSSIER_MAX_BYTES} bytes).`,
            { code: 'FILE_TOO_LARGE', statusCode: 400 },
          );
        }

        const nextSha256 = applied.contentSha256;
        const bytesChanged = !freshCheck.exists || currentSha256 !== nextSha256;
        if (bytesChanged) {
          writeMemoryFileAtomic(freshCheck.absPath, applied.content);
          invalidateTodoDocParseCache(freshCheck.absPath);
        }
        if (loc.hasWorkspace && loc.isDefaultTasksDir) {
          ensureGitExcludeSync(repoRoot || baseDir, ['.agents/tasks/']);
        }

        const roadmapSummary = parseDossierRoadmapSummary(applied.content, lockedNowIso);
        if (latestExisting?.taskKey) {
          setLiveTaskRoadmapCache(
            latestExisting.workspaceKey || scopeCtx.scopeKey,
            latestExisting.taskKey,
            roadmapSummary,
          );
        }
        const prevRoadmapJson = JSON.stringify(latestExisting.roadmapSummary || null);
        const nextRoadmapJson = JSON.stringify(roadmapSummary || null);
        const shouldSyncDb =
          bytesChanged ||
          latestExisting.briefPath !== loc.relBriefPath ||
          prevRoadmapJson !== nextRoadmapJson;
        const effectiveUpdatedAt = shouldSyncDb
          ? lockedNowIso
          : latestExisting.updatedAt || lockedNowIso;
        const updatedTask = shouldSyncDb
          ? updateTaskDossierFieldsInDb(db, latestExisting.taskKey, {
              briefPath: loc.relBriefPath,
              roadmapSummary,
              updatedAt: effectiveUpdatedAt,
              extraUpdater: bytesChanged
                ? (extra) => {
                    appendDossierWriteLedgerInExtra(extra, {
                      beforeHash: currentSha256,
                      afterHash: nextSha256,
                      kind: 'todo_crud',
                      touchedSections: ['todos'],
                      touchedTodoIds: applied.touchedTodoIds || [],
                      ts: effectiveUpdatedAt,
                    });
                    extra.lastManualOrCoordWriteAt = effectiveUpdatedAt;
                    if (isCoordDirectCall) {
                      extra.lastCoordinatorSyncedAt = effectiveUpdatedAt;
                    }
                    return extra;
                  }
                : null,
            }) || {
              ...latestExisting,
              briefPath: loc.relBriefPath,
              roadmapSummary,
              updatedAt: effectiveUpdatedAt,
            }
          : latestExisting;

        return {
          conflict: false,
          applied,
          contentSha256: nextSha256,
          roadmapSummary,
          updatedTask,
          loc,
        };
      });

      if (lockRes.conflict) {
        const conflictErr = buildDossierConflictError(
          db,
          scopeCtx,
          rawTaskId,
          briefPathOverride,
          {
            message: lockRes.reason,
            currentSha256: lockRes.currentSha256,
            expectedSha256: rawExpected,
          },
        );
        conflictErr.latestTodos = lockRes.latestTodos;
        if (Number.isInteger(lockRes.failedOpIndex)) {
          conflictErr.failedOpIndex = lockRes.failedOpIndex;
        }
        throw conflictErr;
      }

      const localId = getTaskDisplayId(lockRes.updatedTask);
      const compactTodos = queryTodosFromScanned(lockRes.applied.parsed, {
        limit: TASK_TODO_LIST_MAX_LIMIT,
      }).todos;
      return {
        ok: true,
        action: requestedAction,
        scopeKey: scopeCtx.scopeKey,
        source: {
          sourceId: lockRes.updatedTask.taskKey,
          kind: 'task',
          localId,
          briefPath: lockRes.loc.relBriefPath,
          contentSha256: lockRes.contentSha256,
          counts: buildCountsFromScanned(lockRes.applied.parsed),
          sections: lockRes.applied.parsed?.sections || [],
        },
        contentSha256: lockRes.contentSha256,
        todo: lockRes.applied.todo || null,
        ...(lockRes.applied.inserted ? { inserted: lockRes.applied.inserted } : {}),
        ...(lockRes.applied.deleted ? { deleted: lockRes.applied.deleted } : {}),
        ...(lockRes.applied.opResults ? { opResults: lockRes.applied.opResults } : {}),
        touchedTodoIds: lockRes.applied.touchedTodoIds || [],
        todos: compactTodos,
      };
    }

    // External mounted/linked checklist document (`docId`)
    const docTarget = resolveAuthorizedChecklistDocTarget({
      db,
      scopeCtx,
      params: { docId: rawDocId },
    });
    const includeAll = explicitIncludeAll !== undefined ? explicitIncludeAll : true;
    const lockRes = withMemoryLock(docTarget.resolved.absPath, () => {
      const freshCheck = resolveSafeChecklistDocPath(docTarget.resolved.absPath, {
        baseDir,
        appDataDir,
      });
      const currentRaw = readFileSync(freshCheck.absPath, 'utf8');
      const currentSha256 = computeDossierContentSha256(currentRaw);
      const makeConflictTodos = (raw) =>
        queryTodosFromScanned(scanMarkdownTodos(raw, { includeAllSections: includeAll }), {
          limit: TASK_TODO_LIST_MAX_LIMIT,
        }).todos;

      if (rawExpected !== undefined && rawExpected !== currentSha256) {
        return {
          conflict: true,
          reason: 'Checklist document changed on disk since your last read.',
          currentSha256,
          latestTodos: makeConflictTodos(currentRaw),
        };
      }

      let applied;
      try {
        applied = applyTodoOpsToMarkdown(currentRaw, {
          ...args,
          action: requestedAction,
          includeAllSections: includeAll,
          isDossier: false,
        });
      } catch (err) {
        if (err?.code === 'dossier_conflict') {
          return {
            conflict: true,
            reason: err.message,
            currentSha256,
            latestTodos: makeConflictTodos(currentRaw),
            failedOpIndex: Number.isInteger(err.failedOpIndex) ? err.failedOpIndex : undefined,
          };
        }
        throw err;
      }

      const nextBytes = Buffer.byteLength(applied.content, 'utf8');
      if (nextBytes > CHECKLIST_DOC_MAX_BYTES) {
        throw buildDossierError(
          `Checklist content exceeds 512 KB limit (${nextBytes} > ${CHECKLIST_DOC_MAX_BYTES} bytes).`,
          { code: 'FILE_TOO_LARGE', statusCode: 400 },
        );
      }
      if (currentSha256 !== applied.contentSha256) {
        writeMemoryFileAtomic(freshCheck.absPath, applied.content);
        invalidateTodoDocParseCache(freshCheck.absPath);
      }
      return {
        conflict: false,
        applied,
        contentSha256: applied.contentSha256,
        resolved: freshCheck,
      };
    });

    if (lockRes.conflict) {
      const err = buildDossierError(lockRes.reason, { code: 'dossier_conflict', statusCode: 409 });
      err.currentSha256 = lockRes.currentSha256;
      err.expectedCurrentSha256 = rawExpected || '';
      err.latestTodos = lockRes.latestTodos;
      if (Number.isInteger(lockRes.failedOpIndex)) {
        err.failedOpIndex = lockRes.failedOpIndex;
      }
      throw err;
    }

    const compactTodos = queryTodosFromScanned(lockRes.applied.parsed, {
      limit: TASK_TODO_LIST_MAX_LIMIT,
    }).todos;
    const docTitle = extractMarkdownDocumentTitle(
      lockRes.applied.content,
      docTarget.label || lockRes.resolved.fileName,
    );
    return {
      ok: true,
      action: requestedAction,
      scopeKey: scopeCtx.scopeKey,
      docId: docTarget.docId,
      filePath: lockRes.resolved.absPath,
      source: {
        sourceId: docTarget.docId,
        docId: docTarget.docId,
        kind: 'checklist_doc',
        localId: docTitle || lockRes.resolved.fileName,
        filePath: lockRes.resolved.absPath,
        relPath: lockRes.resolved.relPath,
        contentSha256: lockRes.contentSha256,
        counts: buildCountsFromScanned(lockRes.applied.parsed),
        sections: lockRes.applied.parsed?.sections || [],
      },
      contentSha256: lockRes.contentSha256,
      todo: lockRes.applied.todo || null,
      ...(lockRes.applied.inserted ? { inserted: lockRes.applied.inserted } : {}),
      ...(lockRes.applied.deleted ? { deleted: lockRes.applied.deleted } : {}),
      ...(lockRes.applied.opResults ? { opResults: lockRes.applied.opResults } : {}),
      touchedTodoIds: lockRes.applied.touchedTodoIds || [],
      todos: compactTodos,
    };
  }

  return {
    manageTasks,
    manageTaskTodos,
    listTasksForScope,
    executeTaskAction,
    getTaskDossierForScope,
    readTaskDossierDocForScope,
    executeTaskDossierAction,
    getTaskTodosForScope,
    executeTaskTodosAction,
    computeScopeTodoSummaryFast,
    mutateTaskDossierTodo,
    advanceTaskDossierTodosToCoordinator,
    appendDeterministicDossierTimelineEvent,
    maybeScheduleAutoDossierRefresh,
  };
}

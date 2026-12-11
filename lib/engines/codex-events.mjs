import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';
import { getAppDataDir, getStateDir } from '../ls-client.mjs';
import { remapLegacyStatePath } from '../migration.mjs';
import { sanitizeModelDisplayText } from '../model-format.mjs';
import { stripSkillTriggerBlocks } from '../slash-commands.mjs';
import { CODEX_SESSION_ID_RE, redactPotentialSecrets } from './codex-client.mjs';
import {
  buildCardSummary,
  buildCoordinatorReport,
  buildPendingUserMessagesStampPart,
  computeDurationFromParsedTurns,
  deriveTextAndQuotesFromSegments,
  extractWorkspaceFileAttachmentsFromText,
  mergePendingUserMessages,
  normalizeMessageQuotes,
  normalizeMessageSegments,
  normalizeThreadAttachmentMetadata,
  parseStepTimestampMs,
  splitWorkerAssignment,
} from '../transcript.mjs';

export const CODEX_EVENTS_CACHE_MAX_ENTRIES = 128;
export const CODEX_EVENTS_CACHE_MAX_BYTES = 16 * 1024 * 1024; // 16 MB

let cacheMaxEntries = CODEX_EVENTS_CACHE_MAX_ENTRIES;
let cacheMaxBytes = CODEX_EVENTS_CACHE_MAX_BYTES;

const rawEventsCache = new Map(); // cacheKey -> { stamp, offset, events, bytes }
let rawEventsCacheTotalBytes = 0;

function sanitizeDisplay(raw) {
  return sanitizeModelDisplayText(raw);
}

export function sanitizePreserveNewlines(raw) {
  const s = String(raw ?? '');
  if (!s) return '';
  if (!s.includes('\u00b7')) return s;
  return s.replace(/\u00b7+/g, '-');
}

function normalizeSafeThreadId(rawId) {
  const s = String(rawId || '')
    .trim()
    .replace(/^codex:/i, '');
  if (!s || !/^[a-zA-Z0-9_-]{2,128}$/.test(s)) return '';
  return s;
}

function resolveSelfHealedCodexPath(rawPath) {
  const str = String(rawPath || '').trim();
  if (!str) return '';
  getStateDir();
  return remapLegacyStatePath(str, getAppDataDir(), { requireExists: true }) || str;
}

export function getCodexRunDir(threadOrId) {
  if (threadOrId && typeof threadOrId === 'object') {
    if (threadOrId.codex?.runDir) return resolveSelfHealedCodexPath(threadOrId.codex.runDir);
    const tid = normalizeSafeThreadId(threadOrId.threadId || threadOrId.conversationId);
    return tid ? join(getStateDir(), 'codex-runs', tid) : '';
  }
  const tid = normalizeSafeThreadId(threadOrId);
  return tid ? join(getStateDir(), 'codex-runs', tid) : '';
}

export function getCodexEventsPath(threadOrId) {
  if (threadOrId && typeof threadOrId === 'object' && threadOrId.codex?.eventsFile) {
    return resolveSelfHealedCodexPath(threadOrId.codex.eventsFile);
  }
  const runDir = getCodexRunDir(threadOrId);
  return runDir ? join(runDir, 'events.jsonl') : '';
}

export function getCodexTurnFiles(threadOrId, turnSeq = 1) {
  const runDir = getCodexRunDir(threadOrId);
  if (!runDir) return { runDir: '', eventsFile: '', stderrFile: '', lastMsgFile: '' };
  const seq = Math.max(1, Number(turnSeq) || 1);
  const tag = `turn-${String(seq).padStart(3, '0')}`;
  return {
    runDir,
    eventsFile: join(runDir, 'events.jsonl'),
    stderrFile: join(runDir, `${tag}.stderr.log`),
    lastMsgFile: join(runDir, `${tag}.last-message.md`),
  };
}

export function appendCodexHostEvent(eventsPath, eventObj) {
  if (!eventsPath || !eventObj || typeof eventObj !== 'object') return false;
  mkdirSync(dirname(eventsPath), { recursive: true });
  const line = `${JSON.stringify(eventObj)}\n`;
  appendFileSync(eventsPath, line, 'utf8');
  return true;
}

export function statCodexEvents(threadOrId, overridePath = '') {
  const p = overridePath || getCodexEventsPath(threadOrId);
  if (!p) return { exists: false, size: 0, mtimeMs: 0, path: '' };
  try {
    const st = statSync(p);
    return {
      exists: st.isFile(),
      size: Number(st.size) || 0,
      mtimeMs: Number(st.mtimeMs) || 0,
      path: p,
    };
  } catch {
    return { exists: false, size: 0, mtimeMs: 0, path: p };
  }
}

export function resetCodexEventsCache() {
  rawEventsCache.clear();
  rawEventsCacheTotalBytes = 0;
}

export function setCodexEventsCacheLimitsForTest({
  maxEntries = CODEX_EVENTS_CACHE_MAX_ENTRIES,
  maxBytes = CODEX_EVENTS_CACHE_MAX_BYTES,
} = {}) {
  cacheMaxEntries = Math.max(1, Number(maxEntries) || CODEX_EVENTS_CACHE_MAX_ENTRIES);
  cacheMaxBytes = Math.max(256, Number(maxBytes) || CODEX_EVENTS_CACHE_MAX_BYTES);
  evictEventsCacheIfNeeded();
}

export function getCodexEventsCacheStats() {
  return {
    entries: rawEventsCache.size,
    totalBytes: rawEventsCacheTotalBytes,
    maxEntries: cacheMaxEntries,
    maxBytes: cacheMaxBytes,
  };
}

function estimateEventsMemoryBytes(events, fileSize) {
  let bytes = 128 + Math.min(Number(fileSize) || 0, 2 * 1024 * 1024);
  if (Array.isArray(events)) {
    bytes += events.length * 64;
  }
  return bytes;
}

function evictEventsCacheIfNeeded() {
  while (
    rawEventsCache.size > cacheMaxEntries ||
    (rawEventsCacheTotalBytes > cacheMaxBytes && rawEventsCache.size > 0)
  ) {
    const oldestKey = rawEventsCache.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = rawEventsCache.get(oldestKey);
    rawEventsCache.delete(oldestKey);
    rawEventsCacheTotalBytes = Math.max(0, rawEventsCacheTotalBytes - (evicted?.bytes || 0));
  }
}

function lruCacheGet(key) {
  if (!rawEventsCache.has(key)) return null;
  const val = rawEventsCache.get(key);
  rawEventsCache.delete(key);
  rawEventsCache.set(key, val);
  return val;
}

function lruCacheSet(key, entry) {
  const prev = rawEventsCache.get(key);
  if (prev) {
    rawEventsCacheTotalBytes = Math.max(0, rawEventsCacheTotalBytes - (prev.bytes || 0));
    rawEventsCache.delete(key);
  }
  if (entry.bytes > cacheMaxBytes) {
    // Do not retain single oversized entry that exceeds the entire cache byte budget
    evictEventsCacheIfNeeded();
    return;
  }
  rawEventsCache.set(key, entry);
  rawEventsCacheTotalBytes += entry.bytes;
  evictEventsCacheIfNeeded();
}

export function parseJsonlChunkIncremental(buf) {
  const events = [];
  if (!buf || buf.length === 0) return { events, consumedBytes: 0 };

  let start = 0;
  while (start < buf.length) {
    const nlIdx = buf.indexOf(0x0a, start);
    const hasNewline = nlIdx !== -1;
    const lineEnd = hasNewline ? nlIdx : buf.length;
    const rawLine = buf.toString('utf8', start, lineEnd).replace(/\r$/, '').trim();

    if (!rawLine) {
      if (hasNewline) {
        start = nlIdx + 1;
        continue;
      }
      // Trailing whitespace without newline: wait for next write
      break;
    }

    try {
      const parsed = JSON.parse(rawLine);
      if (parsed && typeof parsed === 'object') {
        events.push(parsed);
      }
      start = hasNewline ? nlIdx + 1 : buf.length;
    } catch {
      if (hasNewline) {
        // Complete line that is genuinely malformed JSON -> skip safely and advance past newline
        start = nlIdx + 1;
      } else {
        // Incomplete trailing line still being flushed -> pause offset before this partial line
        break;
      }
    }
  }

  return { events, consumedBytes: start };
}

/**
 * Incrementally reads and parses `<stateDir>/codex-runs/<threadId>/events.jsonl`
 * using `mtimeMs:size` + byte offset tracking and bounded dual-cap LRU cache.
 */
export function loadCodexEvents(threadOrId, { overrideEventsPath = '' } = {}) {
  const st = statCodexEvents(threadOrId, overrideEventsPath);
  if (!st.exists || !st.path) {
    return { stamp: '', events: [], path: st.path || '' };
  }

  const stamp = `${st.mtimeMs}:${st.size}`;
  const cacheKey = st.path;
  const cached = lruCacheGet(cacheKey);
  if (cached && cached.stamp === stamp) {
    return { stamp, events: cached.events, path: st.path };
  }

  let baseEvents = [];
  let startOffset = 0;
  if (cached && st.size >= cached.offset && cached.offset > 0) {
    baseEvents = cached.events;
    startOffset = cached.offset;
  }

  const bytesToRead = Math.max(0, st.size - startOffset);
  let deltaEvents = [];
  let consumed = 0;

  if (bytesToRead > 0) {
    try {
      const fd = openSync(st.path, 'r');
      try {
        const buf = Buffer.alloc(bytesToRead);
        const actuallyRead = readSync(fd, buf, 0, bytesToRead, startOffset);
        const slice = actuallyRead < bytesToRead ? buf.subarray(0, actuallyRead) : buf;
        const parsedChunk = parseJsonlChunkIncremental(slice);
        deltaEvents = parsedChunk.events;
        consumed = parsedChunk.consumedBytes;
      } finally {
        closeSync(fd);
      }
    } catch {
      return { stamp: '', events: baseEvents, path: st.path };
    }
  }

  const mergedEvents = startOffset > 0 ? [...baseEvents, ...deltaEvents] : deltaEvents;
  const nextOffset = startOffset + consumed;
  const estBytes = estimateEventsMemoryBytes(mergedEvents, st.size);
  lruCacheSet(cacheKey, {
    stamp,
    offset: nextOffset,
    events: mergedEvents,
    bytes: estBytes,
  });

  return { stamp, events: mergedEvents, path: st.path };
}

function toNonNegInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

function extractAgentMessageText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string') return item.text;
  if (typeof item.message === 'string') return item.message;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          return part.text || part.content || '';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof item.content === 'string') return item.content;
  return '';
}

function extractReasoningText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string' && item.text.trim()) return item.text.trim();
  if (Array.isArray(item.summary)) {
    return item.summary
      .map((s) => (typeof s === 'string' ? s : s?.text || ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (typeof item.summary === 'string') return item.summary.trim();
  return '';
}

function buildFileUri(rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  const norm = clean.replace(/\\/g, '/');
  if (norm.startsWith('file://')) return norm;
  if (/^[a-zA-Z]:\//.test(norm) || norm.startsWith('/')) {
    return `file:///${norm.replace(/^\/+/, '')}`;
  }
  return '';
}

function isWindowsStylePath(p) {
  const s = String(p || '').trim();
  return /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\/.test(s);
}

function pickPathApi(baseDir, rawPath = '') {
  if (isWindowsStylePath(baseDir) || isWindowsStylePath(rawPath)) return win32;
  if (String(baseDir || '').startsWith('/')) return posix;
  return { resolve, relative, isAbsolute };
}

function normalizePathForCompare(p, useWin32) {
  const resolved = String(p || '');
  return useWin32 ? resolved.toLowerCase() : resolved;
}

function isSubpathWithin(parentDir, targetPath, pathApi) {
  const useWin32 = pathApi === win32 || isWindowsStylePath(parentDir);
  const normParent = pathApi.resolve(parentDir);
  const normTarget = pathApi.resolve(targetPath);
  const cmpParent = normalizePathForCompare(normParent, useWin32);
  const cmpTarget = normalizePathForCompare(normTarget, useWin32);
  const rel = pathApi.relative(cmpParent, cmpTarget);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    pathApi.isAbsolute(rel)
  ) {
    return false;
  }
  // If both exist on the local filesystem, verify realpaths to block symlink escape outside parentDir
  try {
    if (existsSync(normParent) && existsSync(normTarget)) {
      const realParent = realpathSync(normParent);
      const realTarget = realpathSync(normTarget);
      const cmpRealParent = normalizePathForCompare(realParent, process.platform === 'win32');
      const cmpRealTarget = normalizePathForCompare(realTarget, process.platform === 'win32');
      const realRel = relative(cmpRealParent, cmpRealTarget);
      if (
        !realRel ||
        realRel === '.' ||
        realRel === '..' ||
        realRel.startsWith('../') ||
        realRel.startsWith('..\\') ||
        isAbsolute(realRel)
      ) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

export function resolveSafeFileChangePath(rawPath, baseWorkDir = '') {
  const raw = String(rawPath || '').trim();
  const base = String(baseWorkDir || '').trim();
  if (!raw || raw.includes('\0')) {
    return { path: raw, shortName: 'file', fileUri: '' };
  }
  const shortName = sanitizeDisplay(basename(raw.replace(/\\/g, '/')) || raw);
  const normRaw = raw.replace(/\\/g, '/');

  if (!base) {
    // Fail-closed: never synthesize clickable file:/// links without a trusted thread workDir context
    return { path: raw, shortName, fileUri: '' };
  }

  const baseIsWin = isWindowsStylePath(base);
  const rawIsWin = isWindowsStylePath(raw);
  const rawIsPosixAbs = normRaw.startsWith('/') && !rawIsWin;
  // Cross-style absolute path (e.g. C:\ on POSIX base or /abs on Win base) cannot reside inside workDir
  if ((baseIsWin && rawIsPosixAbs) || (!baseIsWin && rawIsWin)) {
    return { path: raw, shortName, fileUri: '' };
  }

  const pathApi = pickPathApi(base, raw);
  const inputForApi = pathApi === win32 ? raw.replace(/\//g, '\\') : normRaw;
  const candidate = pathApi.isAbsolute(inputForApi)
    ? pathApi.resolve(inputForApi)
    : pathApi.resolve(pathApi === win32 ? base.replace(/\//g, '\\') : base.replace(/\\/g, '/'), inputForApi);

  if (!isSubpathWithin(base, candidate, pathApi)) {
    return { path: raw, shortName, fileUri: '' };
  }
  return {
    path: raw,
    shortName,
    fileUri: buildFileUri(candidate),
  };
}

export function truncateHeadAndTail(text, maxChars = 1600) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  const headLen = Math.max(120, Math.floor(maxChars * 0.35));
  const tailLen = Math.max(180, maxChars - headLen - 48);
  const omitted = s.length - headLen - tailLen;
  if (omitted <= 0) return s.slice(0, maxChars);
  return `${s.slice(0, headLen).trimEnd()}\n... [omitted ${omitted} chars] ...\n${s.slice(s.length - tailLen).trimStart()}`;
}

export function sanitizeAndRedactMultiline(raw) {
  const noMiddleDot = sanitizePreserveNewlines(raw);
  if (!noMiddleDot) return '';
  return sanitizePreserveNewlines(redactPotentialSecrets(noMiddleDot));
}

function extractFileChangeDiffPreview(item) {
  if (!item || typeof item !== 'object') return '';
  const direct = String(item.diff || item.patch || item.unified_diff || '').trim();
  const chunks = [];
  if (direct) {
    chunks.push(direct);
  } else if (Array.isArray(item.changes)) {
    for (const c of item.changes) {
      const part = String(c?.diff || c?.patch || c?.unified_diff || '').trim();
      if (!part) continue;
      if (item.changes.length > 1 && c?.path && !part.startsWith('--- ')) {
        chunks.push(`--- ${c.path}\n${part}`);
      } else {
        chunks.push(part);
      }
    }
  }
  if (chunks.length === 0) return '';
  const combined = sanitizeAndRedactMultiline(chunks.join('\n')).trim();
  if (!combined) return '';
  const MAX_DIFF_CHARS = 2800;
  if (combined.length <= MAX_DIFF_CHARS) return combined;
  return `${combined.slice(0, MAX_DIFF_CHARS).trimEnd()}\n... [diff truncated, ${combined.length - MAX_DIFF_CHARS} more chars]`;
}

export function normalizeTodoStatus(rawItem) {
  if (!rawItem || typeof rawItem !== 'object') return 'pending';
  if (rawItem.completed === true) return 'done';
  const st = String(rawItem.status || '').trim().toLowerCase();
  if (st === 'completed' || st === 'done') return 'done';
  if (st === 'in_progress' || st === 'running' || st === 'active') return 'in_progress';
  if (st === 'failed' || st === 'error') return 'failed';
  if (st === 'skipped') return 'skipped';
  return 'pending';
}

function isItemDone(status) {
  const s = String(status || '').trim().toLowerCase();
  return s === 'completed' || s === 'done' || s === 'failed' || s === 'error' || s === 'cancelled';
}

function summarizeCodexItemTool(item, eventType, { baseWorkDir = '' } = {}) {
  const type = String(item?.type || '').trim();
  const status = String(item?.status || (eventType === 'item.completed' ? 'completed' : 'in_progress')).trim().toLowerCase();
  const done = eventType === 'item.completed' || isItemDone(status);
  const running = !done;

  if (type === 'command_execution') {
    const sanitizedCmd = sanitizeAndRedactMultiline(item.command || item.cmd || 'command').trim();
    const cmd = truncateHeadAndTail(sanitizedCmd || 'command', 2400);
    const target = sanitizeDisplay(sanitizedCmd.replace(/\r?\n+/g, ' ').slice(0, 88) || 'command');
    const rawMain = item.aggregated_output || item.output || item.stdout || '';
    const rawStderr = !item.aggregated_output && item.stderr ? String(item.stderr) : '';
    const combinedRaw = [rawMain, rawStderr].filter(Boolean).join('\n');
    const output = truncateHeadAndTail(
      sanitizeAndRedactMultiline(combinedRaw).trim(),
      1600,
    );
    const exitCode =
      item.exit_code !== undefined && item.exit_code !== null && Number.isFinite(Number(item.exit_code))
        ? Number(item.exit_code)
        : null;
    const prefixOut =
      exitCode !== null && exitCode !== 0 && !output.startsWith(`[exit ${exitCode}]`)
        ? `[exit ${exitCode}]${output ? `\n${output}` : ''}`
        : output;
    return {
      kind: 'tool',
      category: 'cmd',
      name: 'command_execution',
      rawTarget: target,
      target,
      shortFile: '',
      lineRange: '',
      fileUri: '',
      label: target,
      detail: cmd,
      outputPreview: prefixOut,
      exitCode,
      running,
      done,
    };
  }

  if (type === 'file_change') {
    const rawChanges = Array.isArray(item.changes) ? item.changes : [];
    const MAX_FILES_SHOWN = 50;
    const rawEntries =
      rawChanges.length > 0
        ? rawChanges.slice(0, MAX_FILES_SHOWN).map((c) => ({
            path: String(c?.path || c?.file_path || c?.target || '').trim(),
            kind: sanitizeDisplay(c?.kind || 'update'),
          }))
        : [
            {
              path: String(item.path || item.file_path || item.target || 'file').trim(),
              kind: sanitizeDisplay(item.change_kind || 'update'),
            },
          ].filter((entry) => entry.path);

    const files = rawEntries.map((entry) => {
      const resolved = resolveSafeFileChangePath(entry.path, baseWorkDir);
      return {
        path: sanitizeDisplay(resolved.path),
        shortName: resolved.shortName,
        kind: entry.kind,
        fileUri: resolved.fileUri,
      };
    });
    const moreFilesCount = rawChanges.length > MAX_FILES_SHOWN ? rawChanges.length - MAX_FILES_SHOWN : 0;

    const primaryEntry = files[0] || { path: 'file', shortName: 'file', fileUri: '' };
    const firstSafeFile = files.find((f) => f.fileUri) || primaryEntry;
    const totalCount = rawChanges.length > 0 ? rawChanges.length : files.length;
    const extraCount = totalCount > 1 ? ` (+${totalCount - 1})` : '';
    const target = sanitizeDisplay(`${primaryEntry.shortName || 'file'}${extraCount}`);
    const detailLines =
      rawChanges.length > 0
        ? rawChanges
            .slice(0, MAX_FILES_SHOWN)
            .map((c) => `${c.kind || 'update'}: ${c.path || ''}`)
            .join('\n')
        : primaryEntry.path;
    const diffPreview = extractFileChangeDiffPreview(item);

    return {
      kind: 'tool',
      category: 'edit',
      name: 'file_change',
      rawTarget: target,
      target,
      shortFile: sanitizeDisplay(primaryEntry.shortName || 'file'),
      lineRange: '',
      fileUri: firstSafeFile.fileUri || '',
      files,
      moreFilesCount,
      diffPreview,
      label: target,
      detail: sanitizePreserveNewlines(detailLines),
      outputPreview: diffPreview || sanitizePreserveNewlines(detailLines).slice(0, 900),
      running,
      done,
    };
  }

  if (type === 'mcp_tool_call') {
    const server = String(item.server || 'mcp').trim();
    const tool = String(item.tool || 'call').trim();
    const target = sanitizeDisplay(`${server}/${tool}`.slice(0, 80));
    const argsStr = item.arguments ? JSON.stringify(item.arguments).slice(0, 220) : '';
    const outStr = item.error?.message || item.error || (item.result ? JSON.stringify(item.result) : '');
    return {
      kind: 'tool',
      category: 'mcp',
      name: `${server}.${tool}`,
      rawTarget: target,
      target,
      shortFile: '',
      lineRange: '',
      fileUri: '',
      label: target,
      detail: sanitizePreserveNewlines(argsStr),
      outputPreview: sanitizePreserveNewlines(String(outStr || '')).slice(0, 900),
      running,
      done,
    };
  }

  if (type === 'web_search') {
    const query = sanitizeDisplay(String(item.query || 'web search').slice(0, 80));
    return {
      kind: 'tool',
      category: 'search',
      name: 'web_search',
      rawTarget: query,
      target: query,
      shortFile: '',
      lineRange: '',
      fileUri: '',
      label: query,
      detail: query,
      outputPreview: '',
      running,
      done,
    };
  }

  const fallbackName = sanitizeDisplay(type || 'tool');
  return {
    kind: 'tool',
    category: 'other',
    name: fallbackName,
    rawTarget: fallbackName,
    target: fallbackName,
    shortFile: '',
    lineRange: '',
    fileUri: '',
    label: fallbackName,
    detail: '',
    outputPreview: '',
    running,
    done,
  };
}

function resolveTraceHeaderFromCalls(calls = [], thinking = '') {
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i];
    if (c?.running) {
      if (c.category === 'cmd') {
        const raw = String(c.rawTarget || c.target || 'command').trim();
        return raw ? `Running ${raw}` : 'Running command';
      }
      return c.target || c.label || '';
    }
  }
  return thinking ? 'Thinking' : calls[calls.length - 1]?.target || '';
}

function readTurnLastMessageFallback(threadOrId, turnSeq, { overrideEventsPath = '' } = {}) {
  let lastMsgFile = '';
  if (overrideEventsPath) {
    const seq = Math.max(1, Number(turnSeq) || 1);
    lastMsgFile = join(
      dirname(String(overrideEventsPath)),
      `turn-${String(seq).padStart(3, '0')}.last-message.md`,
    );
  } else {
    lastMsgFile = getCodexTurnFiles(threadOrId, turnSeq).lastMsgFile;
  }
  if (!lastMsgFile || !existsSync(lastMsgFile)) return '';
  try {
    return sanitizePreserveNewlines(readFileSync(lastMsgFile, 'utf8')).trim();
  } catch {
    return '';
  }
}

/**
 * Safely reads up to `maxBytes` from the tail of a run's `turn-NNN.stderr.log` file,
 * rejecting symlinks / non-regular files and paths escaping `runDir`, then strips U+00B7 and
 * redacts potential tokens/secrets.
 */
export function readSafeTurnStderrTail(runDir, stderrFile, maxBytes = 2048) {
  if (!runDir || !stderrFile) return '';

  let fd = null;
  try {
    const dirStat = lstatSync(runDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return '';
    const fileStat = lstatSync(stderrFile);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return '';

    const realRunDir = realpathSync(runDir);
    const realFile = realpathSync(stderrFile);
    const cmpRunDir = normalizePathForCompare(realRunDir, process.platform === 'win32');
    const cmpFile = normalizePathForCompare(realFile, process.platform === 'win32');
    const rel = relative(cmpRunDir, cmpFile);
    if (
      !rel ||
      rel === '.' ||
      rel === '..' ||
      rel.startsWith('../') ||
      rel.startsWith('..\\') ||
      isAbsolute(rel)
    ) {
      return '';
    }

    const size = Number(fileStat.size) || 0;
    if (size <= 0) return '';
    const limit = Math.max(64, Math.min(32768, Number(maxBytes) || 2048));
    const startOffset = Math.max(0, size - limit);
    const readLen = Math.min(limit, size - startOffset);
    if (readLen <= 0) return '';

    fd = openSync(realFile, 'r');
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = readSync(fd, buf, 0, readLen, startOffset);
    if (bytesRead <= 0) return '';
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (startOffset > 0) {
      // Avoid displaying a broken multi-byte character or clipped first line when tail-slicing
      const nlIdx = text.indexOf('\n');
      if (nlIdx >= 0 && nlIdx < Math.min(180, text.length - 1)) {
        text = text.slice(nlIdx + 1);
      } else {
        text = text.replace(/^\uFFFD+/, '');
      }
    }
    return sanitizeAndRedactMultiline(text).trim();
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure
      }
    }
  }
}

/**
 * Safely reads up to `maxBytes` from the tail of a Codex turn's `turn-NNN.stderr.log` file,
 * rejecting symlinks / non-regular files and paths escaping `runDir`, then strips U+00B7 and
 * redacts potential tokens/secrets.
 */
export function readCodexTurnStderrTail(
  threadOrId,
  turnSeq = 1,
  { overrideEventsPath = '', maxBytes = 2048 } = {},
) {
  const seq = Math.max(1, Number(turnSeq) || 1);
  let runDir = '';
  let stderrFile = '';
  if (overrideEventsPath) {
    runDir = dirname(String(overrideEventsPath));
    const tag = `turn-${String(seq).padStart(3, '0')}`;
    stderrFile = join(runDir, `${tag}.stderr.log`);
  } else {
    const files = getCodexTurnFiles(threadOrId, seq);
    runDir = files.runDir;
    stderrFile = files.stderrFile;
  }
  return readSafeTurnStderrTail(runDir, stderrFile, maxBytes);
}

export function computeDurationSecBetween(startIso, endIso) {
  const sMs = Date.parse(String(startIso || ''));
  const eMs = Date.parse(String(endIso || ''));
  if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || eMs <= sMs) return 1;
  return Math.min(86400, Math.max(1, Math.round((eMs - sMs) / 1000)));
}

/**
 * Reduces a parsed Codex JSONL event array into unified timeline items, live activity,
 * token usage, completion report, and session metadata.
 */
export function reduceCodexEvents(
  events,
  {
    thread = null,
    runState = '',
    compactLimit = 0,
    pendingUserMessages = [],
    fallbackLastMessageReader = null,
    fallbackStderrReader = null,
    fallbackEndedAt = '',
  } = {},
) {
  const list = Array.isArray(events) ? events : [];
  const items = [];
  const baseWorkDir = String(
    thread?.worktreePath || thread?.repoRoot || thread?.workspacePath || '',
  ).trim();
  const rawInitialSid = String(thread?.codex?.sessionId || '').trim();
  let codexSessionId = CODEX_SESSION_ID_RE.test(rawInitialSid) ? rawInitialSid : '';
  let turnSeq = 0;
  let turnRunning = false;
  let turnCompletedCount = 0;
  let lastCompletedAt = '';
  let lastError = '';
  let activeActivity = '';

  let latestUserStepIndex = -1;
  let latestUserStepAt = '';
  let maxStepIndex = -1;

  // Per-turn state (reset at each pt.turn_input / turn.started)
  let openTrace = null;
  let turnStepsCard = null;
  let turnStartItemIdx = 0;
  let lastAssistantItem = null;
  let turnStepsList = null;
  let turnStepsProgress = null;
  let turnToolStepCount = 0;
  let turnActiveTool = '';
  let turnActiveToolObj = null;
  let turnNeedsUserAction = false;
  let turnLastSummary = '';
  let turnLastFullReport = '';
  let turnLastRawText = '';
  let turnHasSubstantiveAssistantText = false;
  let turnHasError = false;
  let turnHasFatalFailure = false;
  let turnPendingTopLevelError = '';
  let turnFailedMessage = '';
  let turnNonFatalItemErrors = [];
  let turnLastItemWarning = '';
  let turnCompletedInTurn = false;
  let turnCompletedAtInTurn = '';
  let turnExitCode = null;
  let turnExitSignal = '';
  let turnClosed = false;
  let turnOpenFromInput = false;
  let lastEventIso = '';
  let turnStartedIso = '';
  let lastTraceActivityIso = '';
  let currentTurnTraces = [];
  let activeThoughtEntry = null;
  const thoughtTiming = new WeakMap();

  // Map item.id -> item state within current turn for clean incremental started/updated/completed merges
  let itemTrackers = new Map();

  // Cumulative token usage across turns
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let contextTokens = 0;
  let hasAnyUsage = false;

  const applyTraceDuration = (trace) => {
    if (!trace) return;
    trace.durationSec = computeDurationSecBetween(trace.startedAt, trace.endedAt);
    const thoughts = Array.isArray(trace.entries)
      ? trace.entries.filter((en) => en && en.kind === 'thought')
      : [];
    for (const th of thoughts) {
      const meta = thoughtTiming.get(th);
      if (meta && meta.startedAt && meta.endedAt) {
        const d = computeDurationSecBetween(meta.startedAt, meta.endedAt);
        if (d > th.durationSec) th.durationSec = d;
      }
    }
    if (thoughts.length === 1 && thoughts[0].durationSec <= 1 && trace.durationSec > 1) {
      thoughts[0].durationSec = trace.durationSec;
    }
  };

  const closeActiveThought = (endIso) => {
    if (!activeThoughtEntry) return;
    if (endIso) {
      const meta = thoughtTiming.get(activeThoughtEntry);
      if (meta && (!meta.endedAt || meta.endedAt === meta.startedAt)) {
        meta.endedAt = endIso;
      }
    }
    activeThoughtEntry = null;
  };

  const backfillCurrentTurnTraceEnd = (endIso) => {
    if (!endIso) return;
    closeActiveThought(endIso);
    const endMs = Date.parse(endIso);
    if (!Number.isFinite(endMs)) return;
    if (openTrace && openTrace.startedAt) {
      const startMs = Date.parse(openTrace.startedAt);
      const openEndMs = Date.parse(openTrace.endedAt || '');
      if (Number.isFinite(startMs) && endMs > startMs && (!Number.isFinite(openEndMs) || openEndMs <= startMs)) {
        openTrace.endedAt = endIso;
      }
    }
    for (const tr of currentTurnTraces) {
      if (!tr || !tr.startedAt) continue;
      const startMs = Date.parse(tr.startedAt);
      const prevEndMs = Date.parse(tr.endedAt || '');
      if (Number.isFinite(startMs) && endMs > startMs && (!Number.isFinite(prevEndMs) || prevEndMs <= startMs)) {
        tr.endedAt = endIso;
        applyTraceDuration(tr);
      }
    }
  };

  const flushTrace = () => {
    if (!openTrace) return;
    const trace = openTrace;
    openTrace = null;
    closeActiveThought(trace.endedAt || lastEventIso);
    if (trace.entries.length > 0 || trace.calls.length > 0 || trace.thinking) {
      applyTraceDuration(trace);
      trace.activeHeader = resolveTraceHeaderFromCalls(trace.calls, trace.thinking);
      items.push(trace);
    }
  };

  const finalizeCurrentTurn = () => {
    flushTrace();
    if (turnStepsCard && Array.isArray(turnStepsCard.steps) && turnStepsCard.steps.length > 0) {
      const lastIdx = items.length - 1;
      if (
        lastIdx >= turnStartItemIdx &&
        ((items[lastIdx].kind === 'assistant' && !items[lastIdx].isMilestone) ||
          items[lastIdx].kind === 'trace')
      ) {
        items.splice(lastIdx, 0, turnStepsCard);
      } else {
        items.push(turnStepsCard);
      }
    }
    turnStepsCard = null;
  };

  const resetPerTurnTracking = (anchorIso = '') => {
    turnStepsCard = null;
    lastAssistantItem = null;
    turnStepsList = null;
    turnStepsProgress = null;
    turnToolStepCount = 0;
    turnActiveTool = '';
    turnActiveToolObj = null;
    turnNeedsUserAction = false;
    turnLastSummary = '';
    turnLastFullReport = '';
    turnLastRawText = '';
    turnHasSubstantiveAssistantText = false;
    turnHasError = false;
    turnHasFatalFailure = false;
    turnPendingTopLevelError = '';
    turnFailedMessage = '';
    turnNonFatalItemErrors = [];
    turnLastItemWarning = '';
    turnCompletedInTurn = false;
    turnCompletedAtInTurn = '';
    turnExitCode = null;
    turnExitSignal = '';
    turnClosed = false;
    lastError = '';
    turnStartedIso = anchorIso || '';
    lastTraceActivityIso = anchorIso || '';
    currentTurnTraces = [];
    activeThoughtEntry = null;
    itemTrackers = new Map();
    if (anchorIso) lastEventIso = anchorIso;
  };

  const ensureOpenTrace = (stepIdx, createdAt) => {
    if (!openTrace) {
      const startedAt = createdAt || lastTraceActivityIso || turnStartedIso || lastEventIso || '';
      openTrace = {
        id: `codex-trace-${turnSeq || 1}-${stepIdx}`,
        kind: 'trace',
        startedAt,
        endedAt: startedAt,
        durationSec: 1,
        activeHeader: '',
        lastFocus: '',
        entries: [],
        calls: [],
        thinking: '',
        createdAt: startedAt,
      };
      currentTurnTraces.push(openTrace);
    }
    return openTrace;
  };

  const applyAssistantText = (rawText, { stepIdx, createdAt, isCompleted }) => {
    const text = sanitizePreserveNewlines(rawText).trim();
    if (!text) return;
    turnHasSubstantiveAssistantText = true;
    if (createdAt) closeActiveThought(createdAt);
    if (lastAssistantItem && !isCompleted) {
      lastAssistantItem.text = text;
      return;
    }
    if (!lastAssistantItem) {
      flushTrace();
      const item = {
        id: `codex-msg-${turnSeq || 1}-${stepIdx}`,
        kind: 'assistant',
        text,
        isMilestone: false,
        isProgress: false,
        isFinalReply: Boolean(isCompleted),
        showFooter: Boolean(isCompleted),
        model: thread?.modelDisplayName || thread?.codex?.model || '',
        createdAt: createdAt || lastEventIso || '',
      };
      items.push(item);
      lastAssistantItem = item;
    } else {
      lastAssistantItem.text = text;
      lastAssistantItem.isFinalReply = Boolean(isCompleted);
      lastAssistantItem.showFooter = Boolean(isCompleted);
      if (createdAt) lastAssistantItem.createdAt = createdAt;
    }

    if (isCompleted) {
      turnLastSummary = sanitizeDisplay(buildCardSummary(text));
      turnLastFullReport = sanitizePreserveNewlines(buildCoordinatorReport(text));
      turnLastRawText = text;
      const tailSlice = text.slice(-260);
      if (
        /[?？]\s*$/.test(tailSlice) ||
        /待确认|请确认|需要你确认|是否需要|waiting on you|please confirm|approve|would you like/i.test(
          tailSlice,
        )
      ) {
        turnNeedsUserAction = true;
      }
      activeActivity = '';
    }
  };

  for (let i = 0; i < list.length; i++) {
    const ev = list[i];
    if (!ev || typeof ev !== 'object') continue;
    maxStepIndex = i;
    const evType = String(ev.type || '').trim();
    const createdAt = String(ev.ptTimestamp || ev.createdAt || ev.created_at || ev.timestamp || '').trim();
    if (createdAt) lastEventIso = createdAt;

    if (evType === 'pt.turn_input') {
      finalizeCurrentTurn();
      turnSeq = Number(ev.turn) > 0 ? Number(ev.turn) : turnSeq + 1;
      resetPerTurnTracking(createdAt);
      turnOpenFromInput = true;
      turnRunning = true;
      latestUserStepIndex = i;
      if (createdAt) latestUserStepAt = createdAt;

      const rawTextInput = stripSkillTriggerBlocks(sanitizePreserveNewlines(ev.text || ''));
      const { text: strippedWsText, workspaceFiles: inlineWorkspaceFiles } =
        extractWorkspaceFileAttachmentsFromText(rawTextInput);
      const rawText = ev.isBrief === false ? strippedWsText : rawTextInput;

      const rawSegs = [];
      for (const seg of normalizeMessageSegments(ev.segments)) {
        if (seg.type === 'quote') {
          rawSegs.push(seg);
          continue;
        }
        const segTextInput = stripSkillTriggerBlocks(sanitizePreserveNewlines(seg.text || ''));
        const { text: segWsText, workspaceFiles: segWsFiles } =
          extractWorkspaceFileAttachmentsFromText(segTextInput);
        for (const wf of segWsFiles) {
          if (wf?.path && !inlineWorkspaceFiles.some((x) => x.path === wf.path)) {
            inlineWorkspaceFiles.push(wf);
          }
        }
        const cleanedSeg = ev.isBrief === false ? segWsText : segTextInput;
        if (cleanedSeg.trim()) {
          rawSegs.push({ type: 'text', text: cleanedSeg.trim() });
        }
      }
      const normSegs = normalizeMessageSegments(rawSegs);
      const evQuotes = normalizeMessageQuotes(ev.quotes);
      const segDerived = deriveTextAndQuotesFromSegments(normSegs);
      const quotes = evQuotes.length > 0 ? evQuotes : segDerived.quotes;
      const hasSegQuotes = quotes.length > 0 || normSegs.some((s) => s.type === 'quote');
      const finalText = rawText || (hasSegQuotes ? segDerived.text : '');
      const outSegments = hasSegQuotes
        ? normSegs.some((s) => s.type === 'quote')
          ? normSegs
          : [
              ...quotes.map((q) => ({ type: 'quote', label: q.label, text: q.text })),
              ...(finalText ? [{ type: 'text', text: finalText }] : []),
            ]
        : [];
      const attachments = normalizeThreadAttachmentMetadata(
        Array.isArray(ev.attachments) && ev.attachments.length > 0
          ? ev.attachments
          : inlineWorkspaceFiles,
      );
      const assignment =
        items.length === 0 && ev.isBrief !== false && finalText
          ? splitWorkerAssignment(finalText)
          : null;
      if (assignment) {
        items.push({
          id: `codex-brief-${turnSeq}-${i}`,
          kind: 'task_brief',
          taskText: assignment.taskText,
          contextText: assignment.contextText,
          createdAt,
        });
      } else if (finalText || quotes.length > 0 || outSegments.length > 0 || attachments.length > 0) {
        items.push({
          id: `codex-user-${turnSeq}-${i}`,
          kind: 'user',
          text: finalText,
          ...(quotes.length > 0 ? { quotes } : {}),
          ...(outSegments.length > 0 ? { segments: outSegments } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          createdAt,
        });
      }
      turnStartItemIdx = items.length;
      activeActivity = 'Thinking';
      continue;
    }

    if (evType === 'thread.started') {
      const sid = String(ev.thread_id || ev.threadId || '').trim();
      if (sid && CODEX_SESSION_ID_RE.test(sid)) codexSessionId = sid;
      if (createdAt && !turnStartedIso) turnStartedIso = createdAt;
      continue;
    }

    if (evType === 'turn.started') {
      if (turnOpenFromInput) {
        turnOpenFromInput = false;
      } else if (turnSeq === 0 || turnClosed) {
        finalizeCurrentTurn();
        turnSeq = turnSeq === 0 ? 1 : turnSeq + 1;
        resetPerTurnTracking(createdAt);
        turnStartItemIdx = items.length;
      }
      turnRunning = true;
      turnClosed = false;
      if (createdAt) {
        if (!turnStartedIso) turnStartedIso = createdAt;
        lastTraceActivityIso = createdAt;
      }
      if (lastAssistantItem) {
        lastAssistantItem.isFinalReply = false;
        lastAssistantItem.showFooter = false;
      }
      activeActivity = 'Thinking';
      continue;
    }

    if (evType === 'item.started' || evType === 'item.updated' || evType === 'item.completed') {
      const item = ev.item && typeof ev.item === 'object' ? ev.item : null;
      if (!item) continue;
      const itemType = String(item.type || '').trim();
      const itemId = String(item.id || `${itemType}-${i}`).trim();
      const isCompleted = evType === 'item.completed' || isItemDone(item.status);

      if (itemType === 'agent_message') {
        const msgText = extractAgentMessageText(item);
        const tracked = itemTrackers.get(itemId);
        if (tracked && tracked.kind === 'assistant_ref') {
          lastAssistantItem = tracked.ref;
        } else if (lastAssistantItem && tracked?.kind !== 'assistant_ref') {
          lastAssistantItem.isFinalReply = false;
          lastAssistantItem.showFooter = false;
          lastAssistantItem = null;
        }
        applyAssistantText(msgText, { stepIdx: i, createdAt, isCompleted });
        if (lastAssistantItem) {
          itemTrackers.set(itemId, { kind: 'assistant_ref', ref: lastAssistantItem });
        }
        continue;
      }

      if (itemType === 'todo_list') {
        const rawTodos = Array.isArray(item.items) ? item.items : Array.isArray(item.todos) ? item.todos : [];
        const stepsList = rawTodos
          .slice(0, 12)
          .map((td) => ({
            title: sanitizeDisplay(td?.text || td?.title || ''),
            status: normalizeTodoStatus(td),
          }))
          .filter((s) => s.title);
        if (stepsList.length > 0) {
          const done = rawTodos.filter((td) => {
            const st = normalizeTodoStatus(td);
            return st === 'done' || st === 'skipped';
          }).length;
          const activeStep = rawTodos.find((td) => normalizeTodoStatus(td) === 'in_progress') ||
            rawTodos.find((td) => normalizeTodoStatus(td) === 'pending');
          turnStepsList = stepsList;
          turnStepsProgress = {
            done,
            total: rawTodos.length,
            currentTitle: activeStep ? sanitizeDisplay(activeStep.text || activeStep.title || '') : '',
          };
          if (!turnStepsCard) {
            turnStepsCard = {
              id: `codex-steps-${turnSeq || 1}-${i}`,
              kind: 'steps_card',
              steps: stepsList,
              createdAt: createdAt || lastEventIso || '',
            };
          } else {
            turnStepsCard.steps = stepsList;
          }
        }
        continue;
      }

      if (itemType === 'reasoning') {
        const thoughtText = sanitizePreserveNewlines(extractReasoningText(item));
        if (!thoughtText) continue;
        const thoughtStartAnchor =
          evType === 'item.completed'
            ? (lastTraceActivityIso || turnStartedIso || createdAt || lastEventIso || '')
            : (createdAt || lastTraceActivityIso || turnStartedIso || lastEventIso || '');
        const trace = ensureOpenTrace(i, thoughtStartAnchor);
        if (createdAt) trace.endedAt = createdAt;
        const tracked = itemTrackers.get(itemId);
        if (tracked && tracked.kind === 'thought_ref') {
          tracked.ref.text = thoughtText.slice(0, 1200);
          const meta = thoughtTiming.get(tracked.ref);
          if (meta && createdAt) {
            if (!meta.startedAt) meta.startedAt = lastTraceActivityIso || turnStartedIso || createdAt;
            meta.endedAt = createdAt;
          }
          if (evType === 'item.completed') {
            if (activeThoughtEntry === tracked.ref) activeThoughtEntry = null;
          }
        } else {
          if (createdAt) closeActiveThought(createdAt);
          const entry = {
            kind: 'thought',
            durationSec: 1,
            text: thoughtText.slice(0, 1200),
          };
          thoughtTiming.set(entry, {
            startedAt: thoughtStartAnchor,
            endedAt: evType === 'item.completed' ? (createdAt || '') : '',
          });
          activeThoughtEntry = evType === 'item.completed' ? null : entry;
          trace.entries.push(entry);
          itemTrackers.set(itemId, { kind: 'thought_ref', ref: entry });
        }
        if (createdAt) lastTraceActivityIso = createdAt;
        if (!trace.thinking) {
          trace.thinking = sanitizeDisplay(thoughtText.slice(0, 400));
        }
        trace.activeHeader = resolveTraceHeaderFromCalls(trace.calls, trace.thinking);
        if (!turnActiveTool) activeActivity = 'Thinking';
        continue;
      }

      if (itemType === 'error') {
        const msg = redactPotentialSecrets(item.message || item.error?.message || 'Codex item error');
        if (msg) {
          turnLastItemWarning = msg;
          const tracked = itemTrackers.get(itemId);
          if (tracked && tracked.kind === 'error_ref') {
            tracked.ref.text = msg;
            if (createdAt) tracked.ref.createdAt = createdAt;
            if (Number.isInteger(tracked.warnIdx) && tracked.warnIdx >= 0) {
              turnNonFatalItemErrors[tracked.warnIdx] = msg;
            }
          } else {
            turnNonFatalItemErrors.push(msg);
            flushTrace();
            const errItem = {
              id: `codex-err-${turnSeq || 1}-${i}`,
              kind: 'error',
              nonFatal: true,
              text: msg,
              createdAt: createdAt || lastEventIso || '',
            };
            items.push(errItem);
            itemTrackers.set(itemId, {
              kind: 'error_ref',
              ref: errItem,
              warnIdx: turnNonFatalItemErrors.length - 1,
            });
          }
        }
        continue;
      }

      // Tool-like items: command_execution, file_change, mcp_tool_call, web_search, etc.
      if (createdAt) closeActiveThought(createdAt);
      const toolInfo = summarizeCodexItemTool(item, evType, { baseWorkDir });
      const trace = ensureOpenTrace(i, createdAt);
      if (createdAt) {
        trace.endedAt = createdAt;
        lastTraceActivityIso = createdAt;
      }

      const tracked = itemTrackers.get(itemId);
      if (tracked && tracked.kind === 'tool_ref') {
        Object.assign(tracked.ref, toolInfo);
      } else {
        trace.entries.push(toolInfo);
        trace.calls.push(toolInfo);
        itemTrackers.set(itemId, { kind: 'tool_ref', ref: toolInfo });
        turnToolStepCount++;
      }
      trace.activeHeader = resolveTraceHeaderFromCalls(trace.calls, trace.thinking);
      if (toolInfo.running) {
        turnActiveTool = toolInfo.target || toolInfo.label;
        turnActiveToolObj = { category: toolInfo.category, target: turnActiveTool };
        activeActivity = turnActiveTool;
      } else {
        if (turnActiveTool === toolInfo.target) {
          turnActiveTool = '';
          turnActiveToolObj = null;
        }
        activeActivity = trace.activeHeader || toolInfo.label;
      }
      continue;
    }

    if (evType === 'turn.completed') {
      turnRunning = false;
      turnClosed = true;
      turnOpenFromInput = false;
      turnCompletedCount++;
      if (createdAt) {
        lastCompletedAt = createdAt;
        turnCompletedAtInTurn = createdAt;
        backfillCurrentTurnTraceEnd(createdAt);
      }
      if (!turnHasFatalFailure) {
        turnCompletedInTurn = true;
        if (turnPendingTopLevelError) {
          turnPendingTopLevelError = '';
          turnHasError = false;
          turnFailedMessage = '';
          lastError = '';
        }
      }

      // Fallback to -o last-message file if stdout omitted agent_message
      if (!lastAssistantItem && typeof fallbackLastMessageReader === 'function') {
        const fb = fallbackLastMessageReader(turnSeq || turnCompletedCount);
        if (fb) {
          applyAssistantText(fb, { stepIdx: i, createdAt, isCompleted: true });
        }
      } else if (lastAssistantItem && !lastAssistantItem.isFinalReply) {
        applyAssistantText(lastAssistantItem.text, {
          stepIdx: i,
          createdAt: lastAssistantItem.createdAt || createdAt,
          isCompleted: true,
        });
      }

      const u = ev.usage && typeof ev.usage === 'object' ? ev.usage : null;
      if (u) {
        const rawInp = toNonNegInt(u.input_tokens);
        const cache = toNonNegInt(u.cached_input_tokens ?? u.cache_read_tokens);
        // OpenAI / Codex CLI usage.input_tokens already includes cached_input_tokens
        const uncachedInp = Math.max(0, rawInp - cache);
        const out = toNonNegInt(u.output_tokens);
        inputTokens += uncachedInp;
        cacheReadTokens += cache;
        outputTokens += out;
        const turnCtx = Math.max(rawInp, cache);
        if (turnCtx > 0) contextTokens = turnCtx;
        if (Math.max(rawInp, cache) + out > 0) hasAnyUsage = true;
      }
      turnActiveTool = '';
      turnActiveToolObj = null;
      activeActivity = '';
      continue;
    }

    if (evType === 'turn.failed' || evType === 'error') {
      turnRunning = false;
      turnClosed = true;
      turnOpenFromInput = false;
      turnCompletedInTurn = false;
      if (createdAt) backfillCurrentTurnTraceEnd(createdAt);
      const errMsg = redactPotentialSecrets(ev.error?.message || ev.message || 'Codex turn failed');
      if (evType === 'turn.failed') {
        turnHasFatalFailure = true;
      } else {
        turnPendingTopLevelError = errMsg;
      }
      lastError = errMsg;
      turnFailedMessage = errMsg;
      turnHasError = true;
      turnActiveTool = '';
      turnActiveToolObj = null;
      activeActivity = '';
      flushTrace();
      items.push({
        id: `codex-fail-${turnSeq || 1}-${i}`,
        kind: 'error',
        text: errMsg,
        createdAt: createdAt || lastEventIso || '',
      });
      continue;
    }

    if (evType === 'pt.turn_exit') {
      turnRunning = false;
      turnClosed = true;
      turnOpenFromInput = false;
      const hasExitCode =
        ev.exitCode !== null &&
        ev.exitCode !== undefined &&
        ev.exitCode !== '' &&
        Number.isFinite(Number(ev.exitCode));
      const code = hasExitCode ? Number(ev.exitCode) : null;
      const sig = String(ev.signal || '').trim();
      const endedAt = String(ev.endedAt || createdAt || '').trim();
      turnExitCode = code;
      turnExitSignal = sig;
      if (endedAt) {
        backfillCurrentTurnTraceEnd(endedAt);
      }
      if (endedAt && code === 0 && !sig && !turnHasFatalFailure && !turnPendingTopLevelError) {
        if (!turnCompletedAtInTurn) {
          lastCompletedAt = endedAt;
          turnCompletedAtInTurn = endedAt;
        }
      }
      if (code === 0 && !sig && !lastAssistantItem && typeof fallbackLastMessageReader === 'function') {
        const fb = fallbackLastMessageReader(Number(ev.turn) || turnSeq || 1);
        if (fb) {
          applyAssistantText(fb, { stepIdx: i, createdAt: endedAt, isCompleted: true });
        }
      }
      const abnormalMissingCompletion =
        (ev.abnormal === true || code === null) && !sig && !turnCompletedInTurn;
      if ((code !== null && code !== 0) || sig || abnormalMissingCompletion) {
        turnCompletedInTurn = false;
        turnHasFatalFailure = true;
        const stderrTail =
          typeof fallbackStderrReader === 'function'
            ? String(fallbackStderrReader(Number(ev.turn) || turnSeq || 1) || '').trim()
            : '';
        if (!turnHasError) {
          const baseMsg = sig
            ? `Codex CLI exited with signal ${sig}`
            : code !== null
              ? `Codex CLI exited with code ${code}`
              : 'Codex CLI process exited unexpectedly without completing the turn.';
          const compactTail = stderrTail.length > 520 ? `...${stderrTail.slice(-520)}` : stderrTail;
          const fullTail = stderrTail.length > 1800 ? `...\n${stderrTail.slice(-1800)}` : stderrTail;
          const errSummary = compactTail ? `${baseMsg}: ${compactTail}`.slice(0, 600) : baseMsg;
          const errDisplay = fullTail ? `${baseMsg}\n${fullTail}`.slice(0, 2000) : baseMsg;
          lastError = errSummary;
          turnFailedMessage = errSummary;
          turnHasError = true;
          if (!turnLastSummary) {
            turnLastSummary = sanitizeDisplay(`[Codex 异常退出] ${errSummary}`).slice(0, 320);
          }
          flushTrace();
          items.push({
            id: `codex-exit-${turnSeq || 1}-${i}`,
            kind: 'error',
            text: errDisplay,
            createdAt: endedAt || lastEventIso || '',
          });
        } else if (stderrTail) {
          const tailAnchor = stderrTail.slice(-48);
          if (!lastError.includes(tailAnchor)) {
            const fullTail = stderrTail.length > 1600 ? `...\n${stderrTail.slice(-1600)}` : stderrTail;
            const compactTail = stderrTail.length > 420 ? `...${stderrTail.slice(-420)}` : stderrTail;
            const combined = `${lastError}\n${fullTail}`.slice(0, 2000);
            lastError = `${lastError}: ${compactTail}`.slice(0, 600);
            turnFailedMessage = lastError;
            for (let k = items.length - 1; k >= turnStartItemIdx; k--) {
              if (items[k]?.kind === 'error' && !items[k]?.nonFatal) {
                items[k].text = combined;
                break;
              }
            }
          }
        }
      }
      turnActiveTool = '';
      turnActiveToolObj = null;
      activeActivity = '';
    }
  }

  const effectiveRunning = runState ? runState === 'RUN_STATE_RUNNING' : turnRunning;
  if (!effectiveRunning && fallbackEndedAt && currentTurnTraces.length > 0) {
    backfillCurrentTurnTraceEnd(fallbackEndedAt);
  }
  finalizeCurrentTurn();

  // If process is no longer running, mark any dangling running tools as stopped
  if (!effectiveRunning) {
    for (const it of items) {
      if (it.kind === 'trace' && Array.isArray(it.calls)) {
        for (const c of it.calls) {
          if (c.running) {
            c.running = false;
            c.done = true;
          }
        }
      }
    }
    turnActiveTool = '';
    turnActiveToolObj = null;
  }

  // Merge optimistic pendingUserMessages not yet written into events.jsonl
  const mergedItems = mergePendingUserMessages(items, pendingUserMessages, {
    sanitizeTextFn: sanitizePreserveNewlines,
  });

  let usage = null;
  if (hasAnyUsage) {
    const totalTokens = inputTokens + cacheReadTokens + outputTokens;
    const lim = Number(compactLimit) > 0 ? Number(compactLimit) : 0;
    const compactPercent =
      lim > 0 ? Math.min(100, Math.max(0, Math.round((contextTokens / lim) * 100))) : null;
    usage = {
      totalTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      contextTokens,
      compactLimit: lim,
      compactPercent,
      compactCount: 0,
      source: 'codex',
    };
  }

  const lastStepIndex = maxStepIndex;
  return {
    items: mergedItems,
    stepCount: list.length,
    activeActivity: effectiveRunning ? activeActivity : '',
    codexSessionId,
    turnSeq,
    turnRunning,
    turnCompletedCount,
    turnCompletedInCurrentTurn: turnCompletedInTurn,
    turnCompletedAtInCurrentTurn: turnCompletedAtInTurn,
    turnExitCode,
    turnExitSignal,
    lastCompletedAt,
    lastError: turnFailedMessage || lastError,
    hasTurnError: turnHasError,
    hasSubstantiveAssistantText: turnHasSubstantiveAssistantText,
    nonFatalItemErrors: turnNonFatalItemErrors,
    lastItemWarning: turnLastItemWarning,
    activeTool: effectiveRunning ? turnActiveTool : '',
    activeToolObj: effectiveRunning ? turnActiveToolObj : null,
    stepsProgress: turnStepsProgress,
    stepsList: turnStepsList,
    toolStepCount: turnToolStepCount,
    needsUserAction: turnNeedsUserAction,
    lastSummary: turnLastSummary,
    fullReport: turnLastFullReport,
    rawText: turnLastRawText,
    lastStepIndex,
    latestUserStepIndex,
    latestUserStepAt,
    maxStepIndex,
    usage,
  };
}

export function parseCodexThreadTimeline(
  threadOrId,
  pendingUserMessages = [],
  { overrideEventsPath = '', runState = '', compactLimit = 0 } = {},
) {
  const { stamp, events } = loadCodexEvents(threadOrId, { overrideEventsPath });
  const fallbackEndedAt =
    typeof threadOrId === 'object' && threadOrId
      ? String(threadOrId.codex?.exitedAt || threadOrId.lastCompletedAt || '').trim()
      : '';
  const reduced = reduceCodexEvents(events, {
    thread: typeof threadOrId === 'object' ? threadOrId : null,
    runState,
    compactLimit,
    pendingUserMessages,
    fallbackLastMessageReader: (seq) =>
      readTurnLastMessageFallback(threadOrId, seq, { overrideEventsPath }),
    fallbackStderrReader: (seq) => readCodexTurnStderrTail(threadOrId, seq, { overrideEventsPath }),
    fallbackEndedAt,
  });
  const pendingStampPart = buildPendingUserMessagesStampPart(pendingUserMessages);
  const effectiveStamp = `${stamp || 'empty'}|p:${pendingStampPart}`;
  return {
    stamp: effectiveStamp,
    stepCount: reduced.stepCount,
    activeActivity: reduced.activeActivity,
    items: reduced.items,
    reduced,
  };
}

export function peekCodexLiveActivity(
  threadOrId,
  { overrideEventsPath = '', runState = '', compactLimit = 0 } = {},
) {
  const { events } = loadCodexEvents(threadOrId, { overrideEventsPath });
  if (!events.length) {
    return {
      activeTool: '',
      activeToolObj: null,
      stepsProgress: null,
      stepsList: null,
      toolStepCount: 0,
      hasPendingBgTask: false,
      pendingBgTaskSummary: '',
      needsUserAction: false,
      lastSummary: '',
      lastStepIndex: -1,
      latestUserStepIndex: -1,
      latestUserStepAt: '',
      maxStepIndex: -1,
      codexSessionId: '',
      turnRunning: false,
      turnCompletedCount: 0,
      turnCompletedInCurrentTurn: false,
      turnCompletedAtInCurrentTurn: '',
      turnExitCode: null,
      turnExitSignal: '',
      lastCompletedAt: '',
      lastError: '',
      hasTurnError: false,
      hasSubstantiveAssistantText: false,
      nonFatalItemErrors: [],
      lastItemWarning: '',
      usage: null,
    };
  }
  const fallbackEndedAt =
    typeof threadOrId === 'object' && threadOrId
      ? String(threadOrId.codex?.exitedAt || threadOrId.lastCompletedAt || '').trim()
      : '';
  const reduced = reduceCodexEvents(events, {
    thread: typeof threadOrId === 'object' ? threadOrId : null,
    runState,
    compactLimit,
    fallbackLastMessageReader: (seq) =>
      readTurnLastMessageFallback(threadOrId, seq, { overrideEventsPath }),
    fallbackStderrReader: (seq) => readCodexTurnStderrTail(threadOrId, seq, { overrideEventsPath }),
    fallbackEndedAt,
  });
  return {
    activeTool: reduced.activeTool,
    activeToolObj: reduced.activeToolObj,
    stepsProgress: reduced.stepsProgress,
    stepsList: reduced.stepsList,
    toolStepCount: reduced.toolStepCount,
    hasPendingBgTask: false,
    pendingBgTaskSummary: '',
    needsUserAction: reduced.needsUserAction,
    lastSummary: reduced.lastSummary,
    lastStepIndex: reduced.lastStepIndex,
    latestUserStepIndex: reduced.latestUserStepIndex,
    latestUserStepAt: reduced.latestUserStepAt,
    maxStepIndex: reduced.maxStepIndex,
    codexSessionId: reduced.codexSessionId,
    turnRunning: reduced.turnRunning,
    turnCompletedCount: reduced.turnCompletedCount,
    turnCompletedInCurrentTurn: reduced.turnCompletedInCurrentTurn,
    turnCompletedAtInCurrentTurn: reduced.turnCompletedAtInCurrentTurn,
    turnExitCode: reduced.turnExitCode,
    turnExitSignal: reduced.turnExitSignal,
    lastCompletedAt: reduced.lastCompletedAt,
    lastError: reduced.lastError,
    hasTurnError: reduced.hasTurnError,
    hasSubstantiveAssistantText: reduced.hasSubstantiveAssistantText,
    nonFatalItemErrors: reduced.nonFatalItemErrors,
    lastItemWarning: reduced.lastItemWarning,
    usage: reduced.usage,
  };
}

export function extractCodexThreadCompletion(
  threadOrId,
  { overrideEventsPath = '', compactLimit = 0 } = {},
) {
  const { events } = loadCodexEvents(threadOrId, { overrideEventsPath });
  if (!events.length) {
    return {
      stepIndex: -1,
      cardSummary: '',
      fullReport: '',
      rawText: '',
      waitingOnBackgroundTask: false,
      pendingTaskIds: [],
      latestUserStepIndex: -1,
      latestUserStepAt: '',
      maxStepIndex: -1,
      codexSessionId: '',
      turnCompletedCount: 0,
      turnCompletedInCurrentTurn: false,
      turnCompletedAtInCurrentTurn: '',
      turnExitCode: null,
      turnExitSignal: '',
      lastCompletedAt: '',
      lastError: '',
      hasTurnError: false,
      hasSubstantiveAssistantText: false,
      nonFatalItemErrors: [],
      lastItemWarning: '',
    };
  }
  const fallbackEndedAt =
    typeof threadOrId === 'object' && threadOrId
      ? String(threadOrId.codex?.exitedAt || threadOrId.lastCompletedAt || '').trim()
      : '';
  const reduced = reduceCodexEvents(events, {
    thread: typeof threadOrId === 'object' ? threadOrId : null,
    runState: 'RUN_STATE_IDLE',
    compactLimit,
    fallbackLastMessageReader: (seq) =>
      readTurnLastMessageFallback(threadOrId, seq, { overrideEventsPath }),
    fallbackStderrReader: (seq) => readCodexTurnStderrTail(threadOrId, seq, { overrideEventsPath }),
    fallbackEndedAt,
  });
  return {
    stepIndex: reduced.fullReport ? reduced.lastStepIndex : -1,
    cardSummary: reduced.lastSummary,
    fullReport: reduced.fullReport,
    rawText: reduced.rawText || '',
    waitingOnBackgroundTask: false,
    pendingTaskIds: [],
    latestUserStepIndex: reduced.latestUserStepIndex,
    latestUserStepAt: reduced.latestUserStepAt,
    maxStepIndex: reduced.maxStepIndex,
    codexSessionId: reduced.codexSessionId,
    turnCompletedCount: reduced.turnCompletedCount,
    turnCompletedInCurrentTurn: reduced.turnCompletedInCurrentTurn,
    turnCompletedAtInCurrentTurn: reduced.turnCompletedAtInCurrentTurn,
    turnExitCode: reduced.turnExitCode,
    turnExitSignal: reduced.turnExitSignal,
    lastCompletedAt: reduced.lastCompletedAt,
    lastError: reduced.lastError,
    hasTurnError: reduced.hasTurnError,
    hasSubstantiveAssistantText: reduced.hasSubstantiveAssistantText,
    nonFatalItemErrors: reduced.nonFatalItemErrors,
    lastItemWarning: reduced.lastItemWarning,
  };
}

export function extractCodexUsage(
  threadOrId,
  { overrideEventsPath = '', compactLimit = 0 } = {},
) {
  const { events } = loadCodexEvents(threadOrId, { overrideEventsPath });
  if (!events.length) return null;
  const reduced = reduceCodexEvents(events, {
    thread: typeof threadOrId === 'object' ? threadOrId : null,
    compactLimit,
  });
  return reduced.usage;
}

/**
 * Parses per-turn active execution boundaries from Codex `events.jsonl` steps so active
 * runtime duration telemetry (#25) tracks multi-turn Codex executions accurately.
 */
export function parseCodexDurationTurns(events) {
  const turns = [];
  let currentTurn = null;
  let turnClosed = false;
  let hasAnyTimestamp = false;
  let lastStepMs = null;

  if (!Array.isArray(events) || events.length === 0) {
    return { turns, hasAnyTimestamp, lastStepMs };
  }

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object') continue;
    const evType = String(ev.type || '').trim();
    const rawTs =
      evType === 'pt.turn_exit'
        ? (ev.endedAt ?? ev.ptTimestamp ?? ev.createdAt ?? ev.created_at ?? ev.timestamp)
        : (ev.ptTimestamp ?? ev.createdAt ?? ev.created_at ?? ev.timestamp);
    const evMs = parseStepTimestampMs(rawTs);
    if (evMs !== null) {
      hasAnyTimestamp = true;
      lastStepMs = lastStepMs === null ? evMs : Math.max(lastStepMs, evMs);
    }

    if (evType === 'pt.turn_input') {
      currentTurn = {
        startMs: evMs,
        lastNonUserMs: null,
        hasNonUserStep: false,
      };
      turnClosed = false;
      turns.push(currentTurn);
      continue;
    }

    if (evType === 'turn.started') {
      if (!currentTurn || turnClosed) {
        currentTurn = {
          startMs: evMs,
          lastNonUserMs: null,
          hasNonUserStep: false,
        };
        turnClosed = false;
        turns.push(currentTurn);
      } else {
        currentTurn.hasNonUserStep = true;
        if (currentTurn.startMs === null && evMs !== null) {
          currentTurn.startMs = evMs;
        }
        if (evMs !== null) {
          currentTurn.lastNonUserMs =
            currentTurn.lastNonUserMs === null ? evMs : Math.max(currentTurn.lastNonUserMs, evMs);
        }
      }
      continue;
    }

    if (evType === 'thread.started') {
      if (currentTurn && evMs !== null) {
        if (currentTurn.startMs === null) currentTurn.startMs = evMs;
        currentTurn.lastNonUserMs =
          currentTurn.lastNonUserMs === null ? evMs : Math.max(currentTurn.lastNonUserMs, evMs);
      }
      continue;
    }

    if (!currentTurn) {
      currentTurn = {
        startMs: evMs,
        lastNonUserMs: evMs,
        hasNonUserStep: true,
      };
      turnClosed = false;
      turns.push(currentTurn);
    } else {
      currentTurn.hasNonUserStep = true;
      if (currentTurn.startMs === null && evMs !== null) {
        currentTurn.startMs = evMs;
      }
      if (evMs !== null) {
        currentTurn.lastNonUserMs =
          currentTurn.lastNonUserMs === null ? evMs : Math.max(currentTurn.lastNonUserMs, evMs);
      }
    }

    if (evType === 'turn.completed' || evType === 'turn.failed' || evType === 'pt.turn_exit') {
      turnClosed = true;
    }
  }

  return { turns, hasAnyTimestamp, lastStepMs };
}

/**
 * Extracts active execution duration (excluding inter-turn idle waits) from a Codex thread's
 * JSONL events stream with consistent fallback semantics matching Antigravity transcripts.
 */
export function extractCodexDuration(
  threadOrId,
  {
    overrideEventsPath = '',
    fallbackCreatedAt = '',
    fallbackCompletedAt = '',
    isRunning = false,
    nowMs = Date.now(),
    pendingTurnStartedAt = '',
  } = {},
) {
  const { stamp, events } = loadCodexEvents(threadOrId, { overrideEventsPath });
  if (!stamp && (!Array.isArray(events) || events.length === 0)) {
    return computeDurationFromParsedTurns(
      { turns: [], hasAnyTimestamp: false, lastStepMs: null },
      {
        fallbackCreatedAt,
        fallbackCompletedAt,
        isRunning,
        nowMs,
        pendingTurnStartedAt,
        hasFile: false,
        transcriptSource: 'codex-events',
      },
    );
  }

  const parsed = parseCodexDurationTurns(events);
  if (!isRunning && parsed.turns.length > 0) {
    const lastTurn = parsed.turns[parsed.turns.length - 1];
    const fallbackEndMs = parseStepTimestampMs(fallbackCompletedAt);
    if (
      lastTurn.startMs !== null &&
      lastTurn.lastNonUserMs === null &&
      fallbackEndMs !== null &&
      fallbackEndMs >= lastTurn.startMs
    ) {
      lastTurn.lastNonUserMs = fallbackEndMs;
      parsed.hasAnyTimestamp = true;
    }
  }

  return computeDurationFromParsedTurns(parsed, {
    fallbackCreatedAt,
    fallbackCompletedAt,
    isRunning,
    nowMs,
    pendingTurnStartedAt,
    hasFile: Boolean(stamp),
    transcriptSource: 'codex-events',
  });
}

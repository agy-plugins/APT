import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getAppDataDir, getStateDir } from '../ls-client.mjs';
import { remapLegacyStatePath } from '../migration.mjs';
import { sanitizeModelDisplayText } from '../model-format.mjs';
import { stripSkillTriggerBlocks } from '../slash-commands.mjs';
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
import {
  CLAUDE_MODEL_SLUG_RE,
  CLAUDE_SESSION_ID_RE,
  formatClaudeModelDisplay,
  resolveClaudeCompactLimit,
} from './claude-client.mjs';
import { CLAUDE_SSH_RUN_TOKEN_RE, mapRemotePosixPathToLocal } from './claude-ssh.mjs';
import { redactPotentialSecrets } from './codex-client.mjs';
import {
  computeDurationSecBetween,
  normalizeTodoStatus,
  parseJsonlChunkIncremental,
  readSafeTurnStderrTail,
  resolveSafeFileChangePath,
  sanitizeAndRedactMultiline,
  sanitizePreserveNewlines,
  truncateHeadAndTail,
} from './codex-events.mjs';

export const CLAUDE_EVENTS_CACHE_MAX_ENTRIES = 128;
export const CLAUDE_EVENTS_CACHE_MAX_BYTES = 16 * 1024 * 1024; // 16 MB

let cacheMaxEntries = CLAUDE_EVENTS_CACHE_MAX_ENTRIES;
let cacheMaxBytes = CLAUDE_EVENTS_CACHE_MAX_BYTES;

const rawEventsCache = new Map(); // cacheKey -> { stamp, offset, events, bytes }
let rawEventsCacheTotalBytes = 0;

function sanitizeDisplay(raw) {
  return sanitizeModelDisplayText(raw);
}

function normalizeSafeThreadId(rawId) {
  const s = String(rawId || '')
    .trim()
    .replace(/^claude:/i, '');
  if (!s || !/^[a-zA-Z0-9_-]{2,128}$/.test(s)) return '';
  return s;
}

function resolveSelfHealedClaudePath(rawPath) {
  const str = String(rawPath || '').trim();
  if (!str) return '';
  getStateDir();
  return remapLegacyStatePath(str, getAppDataDir(), { requireExists: true }) || str;
}

export function getClaudeRunDir(threadOrId) {
  if (threadOrId && typeof threadOrId === 'object') {
    if (threadOrId.claude?.runDir) return resolveSelfHealedClaudePath(threadOrId.claude.runDir);
    const tid = normalizeSafeThreadId(threadOrId.threadId || threadOrId.conversationId);
    return tid ? join(getStateDir(), 'claude-runs', tid) : '';
  }
  const tid = normalizeSafeThreadId(threadOrId);
  return tid ? join(getStateDir(), 'claude-runs', tid) : '';
}

export function getClaudeEventsPath(threadOrId) {
  if (threadOrId && typeof threadOrId === 'object' && threadOrId.claude?.eventsFile) {
    return resolveSelfHealedClaudePath(threadOrId.claude.eventsFile);
  }
  const runDir = getClaudeRunDir(threadOrId);
  return runDir ? join(runDir, 'events.jsonl') : '';
}

export function getClaudeTurnFiles(threadOrId, turnSeq = 1) {
  const runDir = getClaudeRunDir(threadOrId);
  if (!runDir) return { runDir: '', eventsFile: '', stderrFile: '' };
  const seq = Math.max(1, Number(turnSeq) || 1);
  const tag = `turn-${String(seq).padStart(3, '0')}`;
  return {
    runDir,
    eventsFile: join(runDir, 'events.jsonl'),
    stderrFile: join(runDir, `${tag}.stderr.log`),
  };
}

export function appendClaudeHostEvent(eventsPath, eventObj) {
  if (!eventsPath || !eventObj || typeof eventObj !== 'object') return false;
  mkdirSync(dirname(eventsPath), { recursive: true });
  const line = `${JSON.stringify(eventObj)}\n`;
  appendFileSync(eventsPath, line, 'utf8');
  return true;
}

export function statClaudeEvents(threadOrId, overridePath = '') {
  const p = overridePath || getClaudeEventsPath(threadOrId);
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

export function resetClaudeEventsCache() {
  rawEventsCache.clear();
  rawEventsCacheTotalBytes = 0;
}

export function setClaudeEventsCacheLimitsForTest({
  maxEntries = CLAUDE_EVENTS_CACHE_MAX_ENTRIES,
  maxBytes = CLAUDE_EVENTS_CACHE_MAX_BYTES,
} = {}) {
  cacheMaxEntries = Math.max(1, Number(maxEntries) || CLAUDE_EVENTS_CACHE_MAX_ENTRIES);
  cacheMaxBytes = Math.max(256, Number(maxBytes) || CLAUDE_EVENTS_CACHE_MAX_BYTES);
  evictEventsCacheIfNeeded();
}

export function getClaudeEventsCacheStats() {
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
    evictEventsCacheIfNeeded();
    return;
  }
  rawEventsCache.set(key, entry);
  rawEventsCacheTotalBytes += entry.bytes;
  evictEventsCacheIfNeeded();
}

/**
 * Incrementally reads and parses `<stateDir>/claude-runs/<threadId>/events.jsonl`
 * using `mtimeMs:size` + byte offset tracking and bounded dual-cap LRU cache.
 */
export function loadClaudeEvents(threadOrId, { overrideEventsPath = '' } = {}) {
  const st = statClaudeEvents(threadOrId, overrideEventsPath);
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

export function readClaudeTurnStderrTail(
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
    const files = getClaudeTurnFiles(threadOrId, seq);
    runDir = files.runDir;
    stderrFile = files.stderrFile;
  }
  return readSafeTurnStderrTail(runDir, stderrFile, maxBytes);
}

function toNonNegInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

export { resolveClaudeCompactLimit };

export function formatEditDiffPreview(toolName, input) {
  if (!input || typeof input !== 'object') return '';
  if (toolName === 'Edit') {
    const oldStr = String(input.old_string ?? '');
    const newStr = String(input.new_string ?? '');
    if (!oldStr && !newStr) return '';
    const chunks = [];
    if (oldStr) {
      for (const l of oldStr.split(/\r?\n/)) chunks.push(`- ${l}`);
    }
    if (newStr) {
      for (const l of newStr.split(/\r?\n/)) chunks.push(`+ ${l}`);
    }
    const combined = sanitizeAndRedactMultiline(chunks.join('\n')).trim();
    if (!combined) return '';
    return combined.length <= 2800
      ? combined
      : `${combined.slice(0, 2800).trimEnd()}\n... [diff truncated, ${combined.length - 2800} more chars]`;
  }
  if (toolName === 'MultiEdit' && Array.isArray(input.edits)) {
    const chunks = [];
    for (const e of input.edits.slice(0, 12)) {
      if (e?.old_string) {
        for (const l of String(e.old_string).split(/\r?\n/)) chunks.push(`- ${l}`);
      }
      if (e?.new_string) {
        for (const l of String(e.new_string).split(/\r?\n/)) chunks.push(`+ ${l}`);
      }
    }
    const combined = sanitizeAndRedactMultiline(chunks.join('\n')).trim();
    if (!combined) return '';
    return combined.length <= 2800
      ? combined
      : `${combined.slice(0, 2800).trimEnd()}\n... [diff truncated, ${combined.length - 2800} more chars]`;
  }
  if (toolName === 'Write' && typeof input.content === 'string') {
    const combined = sanitizeAndRedactMultiline(input.content).trim();
    if (!combined) return '';
    return combined.length <= 1400
      ? combined
      : `${combined.slice(0, 1400).trimEnd()}\n... [content truncated, ${combined.length - 1400} more chars]`;
  }
  return '';
}

export function resolveClaudeToolFilePath(
  rawPath,
  { baseWorkDir = '', transport = 'local', sshMode = '', sshRemoteWorkDir = '' } = {},
) {
  const cleanRaw = String(rawPath || '').trim();
  const shortName = sanitizeDisplay(basename(cleanRaw.replace(/\\/g, '/')) || cleanRaw || 'file');
  if (transport === 'ssh') {
    if (sshMode === 'remote_workspace' || sshMode === 'remote_mirror') {
      if (cleanRaw.startsWith('/')) {
        const mappedLocal = mapRemotePosixPathToLocal(cleanRaw, sshRemoteWorkDir, baseWorkDir);
        if (!mappedLocal) {
          return { path: cleanRaw, shortName, fileUri: '' };
        }
        return resolveSafeFileChangePath(mappedLocal, baseWorkDir);
      }
      if (/^[a-zA-Z]:[\\/]|^\\\\/.test(cleanRaw)) {
        return { path: cleanRaw, shortName, fileUri: '' };
      }
      return resolveSafeFileChangePath(cleanRaw, baseWorkDir);
    }
    return { path: cleanRaw, shortName, fileUri: '' };
  }
  return resolveSafeFileChangePath(cleanRaw, baseWorkDir);
}

export function summarizeClaudeToolUse(
  toolName,
  input = {},
  { baseWorkDir = '', transport = 'local', sshMode = '', sshRemoteWorkDir = '' } = {},
) {
  const name = String(toolName || 'tool').trim();
  const inp = input && typeof input === 'object' ? input : {};

  if (name === 'Bash') {
    const sanitizedCmd = sanitizeAndRedactMultiline(inp.command || inp.cmd || 'command').trim();
    const cmd = truncateHeadAndTail(sanitizedCmd || 'command', 2400);
    const target = sanitizeDisplay(sanitizedCmd.replace(/\r?\n+/g, ' ').slice(0, 88) || 'command');
    return {
      kind: 'tool',
      category: 'cmd',
      name: 'Bash',
      rawTarget: target,
      target,
      shortFile: '',
      lineRange: '',
      fileUri: '',
      label: target,
      detail: cmd,
      outputPreview: '',
      exitCode: null,
      running: true,
      done: false,
    };
  }

  if (name === 'Edit' || name === 'MultiEdit' || name === 'Write' || name === 'NotebookEdit') {
    const rawPath = String(inp.file_path || inp.notebook_path || inp.path || 'file').trim();
    const resolved = resolveClaudeToolFilePath(rawPath, {
      baseWorkDir,
      transport,
      sshMode,
      sshRemoteWorkDir,
    });
    const kind = name === 'Write' ? 'add' : 'update';
    const diffPreview = formatEditDiffPreview(name, inp);
    const fileEntry = {
      path: sanitizeDisplay(resolved.path),
      shortName: resolved.shortName,
      kind,
      fileUri: resolved.fileUri,
    };
    return {
      kind: 'tool',
      category: 'edit',
      name,
      rawTarget: resolved.shortName,
      target: resolved.shortName,
      shortFile: resolved.shortName,
      lineRange: '',
      fileUri: resolved.fileUri || '',
      files: [fileEntry],
      moreFilesCount: 0,
      diffPreview,
      label: resolved.shortName,
      detail: sanitizePreserveNewlines(`${kind}: ${rawPath}`),
      outputPreview: diffPreview || sanitizePreserveNewlines(rawPath).slice(0, 900),
      running: true,
      done: false,
    };
  }

  if (name === 'Read') {
    const rawPath = String(inp.file_path || inp.path || 'file').trim();
    const resolved = resolveClaudeToolFilePath(rawPath, {
      baseWorkDir,
      transport,
      sshMode,
      sshRemoteWorkDir,
    });
    const offset = Number(inp.offset);
    const limit = Number(inp.limit);
    const lineRange =
      Number.isFinite(offset) && offset > 0
        ? Number.isFinite(limit) && limit > 0
          ? `L${Math.round(offset)}-${Math.round(offset + limit - 1)}`
          : `L${Math.round(offset)}`
        : '';
    const target = sanitizeDisplay(
      lineRange ? `${resolved.shortName} ${lineRange}` : resolved.shortName,
    );
    return {
      kind: 'tool',
      category: 'read',
      name: 'Read',
      rawTarget: target,
      target,
      shortFile: resolved.shortName,
      lineRange,
      fileUri: resolved.fileUri || '',
      label: target,
      detail: sanitizePreserveNewlines(resolved.fileUri ? resolved.path : rawPath),
      outputPreview: '',
      running: true,
      done: false,
    };
  }

  if (name === 'Grep' || name === 'Glob') {
    const rawSearchPath = String(inp.path || '').trim();
    const resolvedSearch = rawSearchPath
      ? resolveClaudeToolFilePath(rawSearchPath, {
          baseWorkDir,
          transport,
          sshMode,
          sshRemoteWorkDir,
        })
      : null;
    const displaySearchPath = resolvedSearch ? resolvedSearch.path : rawSearchPath;
    const pat = String(inp.pattern || displaySearchPath || name).trim();
    const target = sanitizeDisplay(pat.slice(0, 88) || name);
    const detail = sanitizeAndRedactMultiline(
      [inp.pattern ? `pattern: ${inp.pattern}` : '', displaySearchPath ? `path: ${displaySearchPath}` : '']
        .filter(Boolean)
        .join('\n'),
    );
    return {
      kind: 'tool',
      category: 'search',
      name,
      rawTarget: target,
      target,
      shortFile: resolvedSearch?.fileUri ? resolvedSearch.shortName : '',
      lineRange: '',
      fileUri: resolvedSearch?.fileUri || '',
      label: target,
      detail,
      outputPreview: '',
      running: true,
      done: false,
    };
  }

  if (name === 'WebSearch' || name === 'WebFetch') {
    const q = sanitizeDisplay(String(inp.query || inp.url || name).slice(0, 88));
    return {
      kind: 'tool',
      category: 'search',
      name,
      rawTarget: q,
      target: q,
      shortFile: '',
      lineRange: '',
      fileUri: '',
      label: q,
      detail: q,
      outputPreview: '',
      running: true,
      done: false,
    };
  }

  if (name.startsWith('mcp__')) {
    const parts = name.slice(5).split('__').filter(Boolean);
    const pretty = parts.length >= 2 ? `${parts[0]}/${parts.slice(1).join('.')}` : name.slice(5);
    const target = sanitizeDisplay(pretty.slice(0, 80));
    let argsStr = '';
    try {
      argsStr = sanitizeAndRedactMultiline(JSON.stringify(inp)).slice(0, 240);
    } catch {
      argsStr = '';
    }
    return {
      kind: 'tool',
      category: 'mcp',
      name: pretty,
      rawTarget: target,
      target,
      shortFile: '',
      lineRange: '',
      fileUri: '',
      label: target,
      detail: argsStr,
      outputPreview: '',
      running: true,
      done: false,
    };
  }

  const fallbackTarget = sanitizeDisplay(
    String(inp.description || inp.subagent_type || inp.command || name).slice(0, 80),
  );
  return {
    kind: 'tool',
    category: 'other',
    name: sanitizeDisplay(name),
    rawTarget: fallbackTarget,
    target: fallbackTarget,
    shortFile: '',
    lineRange: '',
    fileUri: '',
    label: fallbackTarget,
    detail: sanitizeAndRedactMultiline(String(inp.prompt || inp.description || '')).slice(0, 320),
    outputPreview: '',
    running: true,
    done: false,
  };
}

export function extractToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (typeof part.content === 'string') return part.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    try {
      return JSON.stringify(content);
    } catch {
      return '';
    }
  }
  return '';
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

function stripClaudeModel1mAndNormalize(raw) {
  return String(raw || '')
    .trim()
    .replace(/^claude:/i, '')
    .replace(/\[1m\]/gi, '')
    .trim()
    .toLowerCase();
}

function extractClaudeFamilyFromSlug(raw) {
  const clean = stripClaudeModel1mAndNormalize(raw);
  if (!clean) return '';
  if (clean === 'opus' || clean === 'opusplan' || /\bopus\b|claude-opus/i.test(clean)) {
    return 'opus';
  }
  if (clean === 'sonnet' || /\bsonnet\b|claude-sonnet/i.test(clean)) {
    return 'sonnet';
  }
  if (clean === 'haiku' || /\bhaiku\b|claude-haiku/i.test(clean)) {
    return 'haiku';
  }
  return '';
}

export function extractContextWindowFromModelUsage(modelUsage, preferredModel = '') {
  if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) return 0;

  const preferredList = (Array.isArray(preferredModel) ? preferredModel : [preferredModel])
    .map((m) => String(m || '').trim())
    .filter(Boolean);

  const entries = [];
  for (const [key, entry] of Object.entries(modelUsage)) {
    if (!entry || typeof entry !== 'object') continue;
    const cw = toNonNegInt(entry.contextWindow ?? entry.context_window);
    if (cw <= 0) continue;
    const canonical = String(entry.canonicalModel ?? entry.canonical_model ?? '').trim();
    entries.push({
      key,
      keyLower: String(key || '').trim().toLowerCase(),
      keyStripped: stripClaudeModel1mAndNormalize(key),
      keyFamily: extractClaudeFamilyFromSlug(key),
      canonical,
      canonicalLower: canonical.toLowerCase(),
      canonicalStripped: stripClaudeModel1mAndNormalize(canonical),
      canonicalFamily: extractClaudeFamilyFromSlug(canonical),
      cw,
    });
  }
  if (entries.length === 0) return 0;

  // 1. Exact own-key match
  for (const pref of preferredList) {
    if (Object.prototype.hasOwnProperty.call(modelUsage, pref)) {
      const entry = modelUsage[pref];
      if (entry && typeof entry === 'object') {
        const cw = toNonNegInt(entry.contextWindow ?? entry.context_window);
        if (cw > 0) return cw;
      }
    }
  }

  // 2. Relaxed key / canonicalModel / alias-family match
  for (const pref of preferredList) {
    const prefLower = pref.toLowerCase();
    const prefStripped = stripClaudeModel1mAndNormalize(pref);
    const prefFamily = extractClaudeFamilyFromSlug(pref);
    const prefHas1m = /\[1m\]/i.test(pref);

    const exactInsensitive = entries.filter(
      (e) => e.keyLower === prefLower || (e.canonicalLower && e.canonicalLower === prefLower),
    );
    if (exactInsensitive.length > 0) {
      return Math.max(...exactInsensitive.map((e) => e.cw));
    }

    if (prefStripped) {
      const strippedMatches = entries.filter(
        (e) =>
          e.keyStripped === prefStripped ||
          (e.canonicalStripped && e.canonicalStripped === prefStripped),
      );
      if (strippedMatches.length > 0) {
        if (prefHas1m) {
          const with1m = strippedMatches.filter(
            (e) => /\[1m\]/i.test(e.key) || /\[1m\]/i.test(e.canonical),
          );
          if (with1m.length > 0) return Math.max(...with1m.map((e) => e.cw));
        }
        return Math.max(...strippedMatches.map((e) => e.cw));
      }
    }

    if (prefFamily) {
      const familyMatches = entries.filter(
        (e) => e.keyFamily === prefFamily || e.canonicalFamily === prefFamily,
      );
      if (familyMatches.length > 0) {
        if (prefHas1m) {
          const with1m = familyMatches.filter(
            (e) => /\[1m\]/i.test(e.key) || /\[1m\]/i.test(e.canonical),
          );
          if (with1m.length > 0) return Math.max(...with1m.map((e) => e.cw));
        }
        return Math.max(...familyMatches.map((e) => e.cw));
      }
    }
  }

  // 3. Multi-model fallback: avoid Haiku subagent 200k shadowing primary Opus/Sonnet 1M
  const nonHaiku = entries.filter(
    (e) => e.keyFamily !== 'haiku' && e.canonicalFamily !== 'haiku',
  );
  if (nonHaiku.length > 0) {
    return Math.max(...nonHaiku.map((e) => e.cw));
  }
  return Math.max(...entries.map((e) => e.cw));
}

/**
 * Reduces a parsed Claude Code `stream-json` JSONL event array into unified timeline items,
 * live activity, Anthropic token usage & USD cost, completion report, and session metadata.
 */
export function reduceClaudeEvents(
  events,
  {
    thread = null,
    runState = '',
    compactLimit = 0,
    pendingUserMessages = [],
    fallbackStderrReader = null,
    fallbackEndedAt = '',
  } = {},
) {
  const list = Array.isArray(events) ? events : [];
  const items = [];
  const baseWorkDir = String(
    thread?.worktreePath ||
      thread?.claude?.ssh?.mirrorLocalDir ||
      thread?.repoRoot ||
      thread?.workspacePath ||
      '',
  ).trim();
  const transport =
    String(thread?.claude?.transport || 'local').trim().toLowerCase() === 'ssh' ? 'ssh' : 'local';
  const sshMode = String(thread?.claude?.ssh?.mode || '').trim().toLowerCase();
  const sshRemoteWorkDir = String(thread?.claude?.ssh?.remoteWorkDir || '').trim();
  const rawInitialSid = String(thread?.claude?.sessionId || '').trim();
  let claudeSessionId = CLAUDE_SESSION_ID_RE.test(rawInitialSid) ? rawInitialSid : '';
  let resolvedModel = String(thread?.claude?.model || thread?.resolvedModel || '').trim();
  let modelDisplayName = sanitizeDisplay(
    thread?.modelDisplayName ||
      (resolvedModel ? formatClaudeModelDisplay(resolvedModel, thread?.claude?.effort || '') : ''),
  );
  let turnSeq = 0;
  let turnRunning = false;
  let turnCompletedCount = 0;
  let lastCompletedAt = '';
  let lastError = '';
  let activeActivity = '';

  let latestUserStepIndex = -1;
  let latestUserStepAt = '';
  let maxStepIndex = -1;

  // Per-turn state
  let openTrace = null;
  let turnStepsCard = null;
  let turnStartItemIdx = 0;
  let lastAssistantItem = null;
  let lastAssistantMsgId = '';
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
  let turnRateLimitRejected = false;
  let turnAssistantErrorType = '';
  let turnHasError = false;
  let turnHasFatalFailure = false;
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

  let toolUseTrackers = new Map();
  let todoToolUseIds = new Set();
  let turnAssistantUsageByMsgId = new Map();
  let turnResultUsageRecorded = false;
  let turnLastAssistantCtxTokens = 0;
  let turnLastAssistantInp = 0;
  let turnLastAssistantCacheRead = 0;
  let turnLastAssistantOut = 0;
  let turnSshRemotePid = 0;
  let turnSshRunToken = '';

  // Cumulative token usage across turns
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let compactCount = 0;
  let contextTokens = 0;
  let lastInputTokens = 0;
  let lastCacheReadTokens = 0;
  let lastOutputTokens = 0;
  let totalCostUsd = 0;
  let hasCostUsd = false;
  let hasAnyUsage = false;
  let detectedModelContextWindow = 0;
  let lastMeasuredContextWindow = 0;
  let lastMeasuredConfiguredModel = '';
  let lastMeasuredResolvedModel = '';
  let currentTurnResolvedModel = '';
  let currentTurnInputModel = null;
  let turnConfiguredModel = String(thread?.claude?.model || '').trim();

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

  const commitTurnAssistantFallbackUsage = () => {
    if (turnResultUsageRecorded || turnAssistantUsageByMsgId.size === 0) return;
    for (const u of turnAssistantUsageByMsgId.values()) {
      const cacheCreate = toNonNegInt(u.cache_creation_input_tokens);
      const uncached = toNonNegInt(u.input_tokens) + cacheCreate;
      const cacheRead = toNonNegInt(u.cache_read_input_tokens);
      const out = toNonNegInt(u.output_tokens);
      inputTokens += uncached;
      cacheWriteTokens += cacheCreate;
      cacheReadTokens += cacheRead;
      outputTokens += out;
      if (uncached + cacheRead + out > 0) hasAnyUsage = true;
    }
    if (turnLastAssistantCtxTokens > 0) {
      contextTokens = turnLastAssistantCtxTokens;
      lastInputTokens = turnLastAssistantInp;
      lastCacheReadTokens = turnLastAssistantCacheRead;
      lastOutputTokens = turnLastAssistantOut;
    }
    turnResultUsageRecorded = true;
  };

  const finalizeCurrentTurn = () => {
    commitTurnAssistantFallbackUsage();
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
    lastAssistantMsgId = '';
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
    turnRateLimitRejected = false;
    turnAssistantErrorType = '';
    turnHasError = false;
    turnHasFatalFailure = false;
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
    toolUseTrackers = new Map();
    todoToolUseIds = new Set();
    turnAssistantUsageByMsgId = new Map();
    turnResultUsageRecorded = false;
    turnLastAssistantCtxTokens = 0;
    turnLastAssistantInp = 0;
    turnLastAssistantCacheRead = 0;
    turnLastAssistantOut = 0;
    turnSshRemotePid = 0;
    turnSshRunToken = '';
    detectedModelContextWindow = 0;
    currentTurnResolvedModel = '';
    currentTurnInputModel = null;
    turnConfiguredModel = String(thread?.claude?.model || '').trim();
    if (anchorIso) lastEventIso = anchorIso;
  };

  const ensureOpenTrace = (stepIdx, createdAt) => {
    if (!openTrace) {
      const startedAt = createdAt || lastTraceActivityIso || turnStartedIso || lastEventIso || '';
      openTrace = {
        id: `claude-trace-${turnSeq || 1}-${stepIdx}`,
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

  const applyAssistantText = (rawText, { stepIdx, createdAt, isCompleted, msgId = '', appendSameMsg = false }) => {
    const text = sanitizePreserveNewlines(rawText).trim();
    if (!text) return;
    turnHasSubstantiveAssistantText = true;
    if (createdAt) closeActiveThought(createdAt);

    if (lastAssistantItem && msgId && lastAssistantMsgId && msgId !== lastAssistantMsgId && !isCompleted) {
      lastAssistantItem.isFinalReply = false;
      lastAssistantItem.showFooter = false;
      lastAssistantItem = null;
    }

    if (lastAssistantItem && !isCompleted) {
      if (appendSameMsg && lastAssistantItem.text) {
        if (!lastAssistantItem.text.endsWith(text)) {
          lastAssistantItem.text = `${lastAssistantItem.text}\n\n${text}`;
        }
      } else {
        lastAssistantItem.text = text;
      }
      if (msgId) lastAssistantMsgId = msgId;
      return;
    }

    if (!lastAssistantItem) {
      flushTrace();
      const item = {
        id: `claude-msg-${turnSeq || 1}-${stepIdx}`,
        kind: 'assistant',
        text,
        isMilestone: false,
        isProgress: false,
        isFinalReply: Boolean(isCompleted),
        showFooter: Boolean(isCompleted),
        model: modelDisplayName || resolvedModel || thread?.modelDisplayName || thread?.claude?.model || '',
        createdAt: createdAt || lastEventIso || '',
      };
      items.push(item);
      lastAssistantItem = item;
      if (msgId) lastAssistantMsgId = msgId;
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

  const invalidateStaleMeasuredContextWindow = () => {
    if (lastMeasuredContextWindow <= 0) return;
    const cfgChanged =
      turnConfiguredModel.toLowerCase() !== lastMeasuredConfiguredModel.toLowerCase();
    const resolvedChanged =
      Boolean(currentTurnResolvedModel) &&
      currentTurnResolvedModel.toLowerCase() !== lastMeasuredResolvedModel.toLowerCase();
    if (cfgChanged || resolvedChanged) {
      lastMeasuredContextWindow = 0;
      lastMeasuredConfiguredModel = '';
      lastMeasuredResolvedModel = '';
    }
  };

  const updateResolvedModel = (rawModel, { fromRuntime = false } = {}) => {
    const clean = String(rawModel || '').trim();
    if (!clean || !CLAUDE_MODEL_SLUG_RE.test(clean)) return;
    resolvedModel = clean;
    modelDisplayName = formatClaudeModelDisplay(clean, thread?.claude?.effort || '');
    if (fromRuntime) {
      currentTurnResolvedModel = clean;
      invalidateStaleMeasuredContextWindow();
    }
  };

  for (let i = 0; i < list.length; i++) {
    const ev = list[i];
    if (!ev || typeof ev !== 'object') continue;
    maxStepIndex = i;
    const evType = String(ev.type || '').trim();
    const createdAt = String(ev.ptTimestamp || ev.createdAt || ev.created_at || ev.timestamp || '').trim();
    if (createdAt) lastEventIso = createdAt;

    const evSid = String(ev.session_id || ev.sessionId || '').trim();
    const parentToolUseId = String(ev.parent_tool_use_id || ev.parentToolUseId || '').trim();
    const isSubagentEvent = Boolean(parentToolUseId);
    if (!isSubagentEvent && evSid && CLAUDE_SESSION_ID_RE.test(evSid)) {
      claudeSessionId = evSid;
    }

    if (evType === 'pt.ssh_meta') {
      const rpid = Number(ev.remotePid ?? ev.remote_pid ?? 0);
      const rtok = String(ev.runToken ?? ev.run_token ?? '').trim();
      if (Number.isInteger(rpid) && rpid > 0) {
        turnSshRemotePid = rpid;
      }
      if (rtok && CLAUDE_SSH_RUN_TOKEN_RE.test(rtok)) {
        turnSshRunToken = rtok;
      }
      continue;
    }

    if (evType === 'pt.turn_input') {
      const prevTurnConfiguredModel = turnConfiguredModel;
      finalizeCurrentTurn();
      turnSeq = Number(ev.turn) > 0 ? Number(ev.turn) : turnSeq + 1;
      resetPerTurnTracking(createdAt);
      if (ev.model !== undefined) {
        const inputModel = String(ev.model || '').trim();
        if (inputModel && CLAUDE_MODEL_SLUG_RE.test(inputModel)) {
          currentTurnInputModel = inputModel;
          turnConfiguredModel = inputModel;
          if (!resolvedModel || (turnSeq > 1 && inputModel !== prevTurnConfiguredModel)) {
            updateResolvedModel(inputModel);
          }
        } else if (inputModel === '') {
          currentTurnInputModel = '';
          turnConfiguredModel = '';
        }
      }
      invalidateStaleMeasuredContextWindow();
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
          id: `claude-brief-${turnSeq}-${i}`,
          kind: 'task_brief',
          taskText: assignment.taskText,
          contextText: assignment.contextText,
          createdAt,
        });
      } else if (finalText || quotes.length > 0 || outSegments.length > 0 || attachments.length > 0) {
        items.push({
          id: `claude-user-${turnSeq}-${i}`,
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

    if (evType === 'system') {
      if (isSubagentEvent) continue;
      const subtype = String(ev.subtype || '').trim().toLowerCase();
      if (subtype === 'compact_boundary') {
        if (ev.model) updateResolvedModel(ev.model, { fromRuntime: true });
        compactCount += 1;
        continue;
      }
      if (subtype === 'init' || !subtype) {
        if (turnOpenFromInput) {
          turnOpenFromInput = false;
        } else if (turnSeq === 0 || turnClosed) {
          finalizeCurrentTurn();
          turnSeq = turnSeq === 0 ? 1 : turnSeq + 1;
          resetPerTurnTracking(createdAt);
          turnStartItemIdx = items.length;
        }
        if (ev.model) updateResolvedModel(ev.model, { fromRuntime: true });
        turnRunning = true;
        turnClosed = false;
        if (createdAt && !turnStartedIso) turnStartedIso = createdAt;
        if (!activeActivity) activeActivity = 'Thinking';
      } else if (ev.model) {
        updateResolvedModel(ev.model, { fromRuntime: true });
      }
      continue;
    }

    if (evType === 'assistant') {
      if (!turnRunning && (turnSeq === 0 || turnClosed)) {
        finalizeCurrentTurn();
        turnSeq = turnSeq === 0 ? 1 : turnSeq + 1;
        resetPerTurnTracking(createdAt);
        turnStartItemIdx = items.length;
      }
      turnOpenFromInput = false;
      turnRunning = true;
      turnClosed = false;

      const msg = ev.message && typeof ev.message === 'object' ? ev.message : ev;
      if (!isSubagentEvent && msg.model) updateResolvedModel(msg.model, { fromRuntime: true });
      const msgId = String(msg.id || ev.uuid || `assistant-${i}`).trim();

      if (!isSubagentEvent && msg.usage && typeof msg.usage === 'object') {
        const u = msg.usage;
        const msgInp = toNonNegInt(u.input_tokens) + toNonNegInt(u.cache_creation_input_tokens);
        const msgCacheRead = toNonNegInt(u.cache_read_input_tokens);
        const msgOut = toNonNegInt(u.output_tokens);
        const msgCtx = msgInp + msgCacheRead;
        if (msgCtx > 0) {
          turnLastAssistantCtxTokens = msgCtx;
          turnLastAssistantInp = msgInp;
          turnLastAssistantCacheRead = msgCacheRead;
          turnLastAssistantOut = msgOut;
        }
        turnAssistantUsageByMsgId.set(msgId, u);
      }

      const rawBlocks = Array.isArray(msg.content)
        ? msg.content
        : typeof msg.content === 'string' && msg.content.trim()
          ? [{ type: 'text', text: msg.content }]
          : typeof ev.text === 'string' && ev.text.trim()
            ? [{ type: 'text', text: ev.text }]
            : [];

      const assistErrRaw = ev.error ?? msg.error;
      if (!isSubagentEvent && assistErrRaw) {
        const assistErrType =
          typeof assistErrRaw === 'string'
            ? assistErrRaw.trim().toLowerCase()
            : String(assistErrRaw?.type || 'error').trim().toLowerCase();
        turnAssistantErrorType = assistErrType || 'error';
        turnHasError = true;
        if (assistErrType === 'rate_limit') {
          turnRateLimitRejected = true;
        }
        const errBlockTexts = rawBlocks
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text.trim())
          .filter(Boolean);
        const rawErrMsg =
          errBlockTexts.join('\n') ||
          (typeof assistErrRaw === 'object' ? assistErrRaw?.message || '' : '') ||
          `Claude Code assistant error (${turnAssistantErrorType})`;
        const errMsg = redactPotentialSecrets(rawErrMsg);
        if (!turnFailedMessage) turnFailedMessage = errMsg;
        if (!lastError) lastError = errMsg;
        flushTrace();
        items.push({
          id: `claude-assist-err-${turnSeq || 1}-${i}`,
          kind: 'error',
          text: errMsg,
          createdAt: createdAt || lastEventIso || '',
        });
        continue;
      }

      let sameMsgTextAppended = false;
      for (let bIdx = 0; bIdx < rawBlocks.length; bIdx++) {
        const block = rawBlocks[bIdx];
        if (!block || typeof block !== 'object') continue;
        const bType = String(block.type || '').trim();

        if (bType === 'thinking') {
          const thoughtText = sanitizePreserveNewlines(block.thinking || block.text || '').trim();
          if (!thoughtText) continue;
          const thoughtStartAnchor =
            createdAt || lastTraceActivityIso || turnStartedIso || lastEventIso || '';
          const trace = ensureOpenTrace(i, thoughtStartAnchor);
          if (createdAt) {
            trace.endedAt = createdAt;
            lastTraceActivityIso = createdAt;
          }
          closeActiveThought(createdAt);
          const entry = {
            kind: 'thought',
            durationSec: 1,
            text: thoughtText.slice(0, 1200),
            ...(isSubagentEvent ? { subagent: true, parentToolUseId } : {}),
          };
          thoughtTiming.set(entry, {
            startedAt: thoughtStartAnchor,
            endedAt: createdAt || '',
          });
          activeThoughtEntry = entry;
          trace.entries.push(entry);
          if (!isSubagentEvent && !trace.thinking) {
            trace.thinking = sanitizeDisplay(thoughtText.slice(0, 400));
          }
          trace.activeHeader = resolveTraceHeaderFromCalls(trace.calls, trace.thinking);
          if (!turnActiveTool) activeActivity = 'Thinking';
          continue;
        }

        if (bType === 'tool_use') {
          const toolId = String(block.id || `tool-${i}-${bIdx}`).trim();
          const toolName = String(block.name || 'tool').trim();
          const toolInput = block.input && typeof block.input === 'object' ? block.input : {};

          if (toolName === 'TodoWrite') {
            todoToolUseIds.add(toolId);
            if (isSubagentEvent) {
              const subTodoInfo = {
                ...summarizeClaudeToolUse(toolName, toolInput, {
                  baseWorkDir,
                  transport,
                  sshMode,
                  sshRemoteWorkDir,
                }),
                running: false,
                done: true,
                subagent: true,
                parentToolUseId,
              };
              const trace = ensureOpenTrace(i, createdAt);
              if (createdAt) {
                trace.endedAt = createdAt;
                lastTraceActivityIso = createdAt;
              }
              trace.entries.push(subTodoInfo);
              trace.calls.push(subTodoInfo);
              trace.activeHeader = resolveTraceHeaderFromCalls(trace.calls, trace.thinking);
              continue;
            }
            const rawTodos = Array.isArray(toolInput.todos)
              ? toolInput.todos
              : Array.isArray(toolInput.items)
                ? toolInput.items
                : [];
            const visibleTodos = rawTodos
              .map((td) => {
                const title = sanitizeDisplay(td?.content || td?.text || td?.title || '');
                if (!title) return null;
                return {
                  title,
                  status: normalizeTodoStatus(td),
                  currentTitle: sanitizeDisplay(
                    td?.activeForm || td?.content || td?.text || td?.title || '',
                  ),
                };
              })
              .filter(Boolean)
              .slice(0, 12);
            const stepsList = visibleTodos.map(({ title, status }) => ({ title, status }));
            if (stepsList.length > 0) {
              const done = visibleTodos.filter(
                (s) => s.status === 'done' || s.status === 'skipped',
              ).length;
              const activeStep =
                visibleTodos.find((s) => s.status === 'in_progress') ||
                visibleTodos.find((s) => s.status === 'pending');
              turnStepsList = stepsList;
              turnStepsProgress = {
                done,
                total: stepsList.length,
                currentTitle: activeStep ? activeStep.currentTitle : '',
              };
              if (!turnStepsCard) {
                turnStepsCard = {
                  id: `claude-steps-${turnSeq || 1}-${i}`,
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

          if (createdAt) closeActiveThought(createdAt);
          const summarizedTool = summarizeClaudeToolUse(toolName, toolInput, {
            baseWorkDir,
            transport,
            sshMode,
            sshRemoteWorkDir,
          });
          const toolInfo = isSubagentEvent
            ? { ...summarizedTool, subagent: true, parentToolUseId }
            : summarizedTool;
          const trace = ensureOpenTrace(i, createdAt);
          if (createdAt) {
            trace.endedAt = createdAt;
            lastTraceActivityIso = createdAt;
          }
          const existing = toolUseTrackers.get(toolId);
          if (existing) {
            Object.assign(existing, toolInfo);
          } else {
            trace.entries.push(toolInfo);
            trace.calls.push(toolInfo);
            toolUseTrackers.set(toolId, toolInfo);
            turnToolStepCount++;
          }
          trace.activeHeader = resolveTraceHeaderFromCalls(trace.calls, trace.thinking);
          turnActiveTool = toolInfo.target || toolInfo.label;
          turnActiveToolObj = { category: toolInfo.category, target: turnActiveTool };
          activeActivity = turnActiveTool;
          continue;
        }

        if (bType === 'text') {
          const textVal = String(block.text || '');
          if (!textVal.trim()) continue;
          if (isSubagentEvent) {
            const subText = sanitizePreserveNewlines(textVal).trim();
            if (subText) {
              const subStartAnchor =
                createdAt || lastTraceActivityIso || turnStartedIso || lastEventIso || '';
              const trace = ensureOpenTrace(i, subStartAnchor);
              if (createdAt) {
                trace.endedAt = createdAt;
                lastTraceActivityIso = createdAt;
              }
              closeActiveThought(createdAt);
              trace.entries.push({
                kind: 'thought',
                durationSec: 1,
                text: subText.slice(0, 1200),
                subagent: true,
                parentToolUseId,
              });
              trace.activeHeader = resolveTraceHeaderFromCalls(trace.calls, trace.thinking);
            }
            continue;
          }
          applyAssistantText(textVal, {
            stepIdx: i,
            createdAt,
            isCompleted: false,
            msgId,
            appendSameMsg: sameMsgTextAppended || msgId === lastAssistantMsgId,
          });
          sameMsgTextAppended = true;
        }
      }
      continue;
    }

    if (evType === 'user') {
      const msg = ev.message && typeof ev.message === 'object' ? ev.message : ev;
      const rawBlocks = Array.isArray(msg.content) ? msg.content : [];
      for (const block of rawBlocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type !== 'tool_result') continue;
        const toolUseId = String(block.tool_use_id || '').trim();
        const isErr = block.is_error === true;
        const rawText = extractToolResultText(block.content);
        const output = truncateHeadAndTail(
          sanitizeAndRedactMultiline(rawText).trim(),
          1600,
        );

        if (todoToolUseIds.has(toolUseId)) {
          if (!isSubagentEvent && isErr && output) {
            turnLastItemWarning = output;
            turnNonFatalItemErrors.push(output);
          }
          continue;
        }

        const trackedTool = toolUseTrackers.get(toolUseId);
        if (trackedTool) {
          trackedTool.running = false;
          trackedTool.done = true;
          if (isErr) {
            trackedTool.isError = true;
            if (trackedTool.category === 'cmd') trackedTool.exitCode = 1;
            const errPreview = output
              ? output.startsWith('[error]')
                ? output
                : `[error] ${output}`
              : '[error] Tool execution failed';
            trackedTool.outputPreview = errPreview;
            if (!isSubagentEvent && !trackedTool.subagent) {
              const warnMsg = errPreview.slice(0, 400);
              turnLastItemWarning = warnMsg;
              turnNonFatalItemErrors.push(warnMsg);
            }
          } else if (output) {
            if (trackedTool.category === 'edit' && trackedTool.diffPreview) {
              trackedTool.outputPreview = trackedTool.diffPreview;
            } else if (
              trackedTool.category === 'search' &&
              transport === 'ssh' &&
              sshMode === 'remote_mirror' &&
              sshRemoteWorkDir &&
              sshRemoteWorkDir.startsWith('/') &&
              sshRemoteWorkDir !== '/'
            ) {
              const normRemotePrefix = sshRemoteWorkDir.replace(/\/+$/, '');
              trackedTool.outputPreview = output
                .split(`${normRemotePrefix}/`)
                .join('')
                .split(normRemotePrefix)
                .join('.');
            } else {
              trackedTool.outputPreview = output;
            }
          }
          if (turnActiveTool === trackedTool.target) {
            turnActiveTool = '';
            turnActiveToolObj = null;
          }
          if (openTrace) {
            if (createdAt) {
              openTrace.endedAt = createdAt;
              lastTraceActivityIso = createdAt;
            }
            openTrace.activeHeader = resolveTraceHeaderFromCalls(openTrace.calls, openTrace.thinking);
            activeActivity = openTrace.activeHeader || trackedTool.label;
          }
        } else if (!isSubagentEvent && isErr && output) {
          turnLastItemWarning = output.slice(0, 400);
          turnNonFatalItemErrors.push(turnLastItemWarning);
        }
      }
      continue;
    }

    if (evType === 'rate_limit_event') {
      if (isSubagentEvent) continue;
      const info =
        ev.rate_limit_info && typeof ev.rate_limit_info === 'object' ? ev.rate_limit_info : ev;
      const rlStatus = String(info.status || ev.status || '').trim().toLowerCase();
      if (rlStatus === 'rejected') {
        turnRateLimitRejected = true;
        turnHasFatalFailure = true;
        turnHasError = true;
        const rlType = String(
          info.rateLimitType || info.rate_limit_type || ev.rateLimitType || '',
        ).trim();
        const resetsAt = info.resetsAt ?? info.resets_at ?? ev.resetsAt ?? '';
        const rlMsg = `Claude rate limit rejected${rlType ? ` (${rlType})` : ''}${resetsAt ? ` resetsAt=${resetsAt}` : ''}`;
        lastError = rlMsg;
        turnFailedMessage = rlMsg;
        flushTrace();
        items.push({
          id: `claude-rl-${turnSeq || 1}-${i}`,
          kind: 'error',
          text: rlMsg,
          createdAt: createdAt || lastEventIso || '',
        });
        turnActiveTool = '';
        turnActiveToolObj = null;
        activeActivity = '';
      }
      continue;
    }

    if (evType === 'result') {
      if (isSubagentEvent) {
        const subResultText = sanitizePreserveNewlines(
          typeof ev.result === 'string'
            ? ev.result
            : ev.error?.message || (typeof ev.error === 'string' ? ev.error : ''),
        ).trim();
        if (subResultText) {
          const trace = ensureOpenTrace(i, createdAt);
          if (createdAt) {
            trace.endedAt = createdAt;
            lastTraceActivityIso = createdAt;
          }
          trace.entries.push({
            kind: 'thought',
            durationSec: 1,
            text: subResultText.slice(0, 1200),
            subagent: true,
            parentToolUseId,
          });
          trace.activeHeader = resolveTraceHeaderFromCalls(trace.calls, trace.thinking);
        }
        continue;
      }
      turnRunning = false;
      turnClosed = true;
      turnOpenFromInput = false;
      if (createdAt) {
        backfillCurrentTurnTraceEnd(createdAt);
      }

      if (openTrace && Array.isArray(openTrace.calls)) {
        for (const c of openTrace.calls) {
          if (c.running) {
            c.running = false;
            c.done = true;
          }
        }
      }

      const effectiveTurnResolved = currentTurnResolvedModel || resolvedModel;
      const modelCtxWin = extractContextWindowFromModelUsage(ev.modelUsage, [
        effectiveTurnResolved,
        turnConfiguredModel,
        thread?.claude?.model,
      ]);
      if (modelCtxWin > 0) {
        detectedModelContextWindow = modelCtxWin;
        lastMeasuredContextWindow = modelCtxWin;
        lastMeasuredConfiguredModel = turnConfiguredModel;
        lastMeasuredResolvedModel = effectiveTurnResolved;
      }

      const u = ev.usage && typeof ev.usage === 'object' ? ev.usage : null;
      if (u) {
        const rawInp = toNonNegInt(u.input_tokens);
        const cacheCreate = toNonNegInt(u.cache_creation_input_tokens);
        const cacheRead = toNonNegInt(u.cache_read_input_tokens);
        const out = toNonNegInt(u.output_tokens);
        const uncachedInp = rawInp + cacheCreate;
        inputTokens += uncachedInp;
        cacheWriteTokens += cacheCreate;
        cacheReadTokens += cacheRead;
        outputTokens += out;
        turnResultUsageRecorded = true;

        if (turnLastAssistantCtxTokens > 0) {
          contextTokens = turnLastAssistantCtxTokens;
          lastInputTokens = turnLastAssistantInp;
          lastCacheReadTokens = turnLastAssistantCacheRead;
          lastOutputTokens = turnLastAssistantOut;
        } else {
          const fallbackTurnCtx = uncachedInp + cacheRead;
          if (fallbackTurnCtx > 0) contextTokens = fallbackTurnCtx;
          lastInputTokens = uncachedInp;
          lastCacheReadTokens = cacheRead;
          lastOutputTokens = out;
        }
        if (uncachedInp + cacheRead + out > 0) {
          hasAnyUsage = true;
        }
      } else {
        commitTurnAssistantFallbackUsage();
      }

      const cost = Number(ev.total_cost_usd);
      if (Number.isFinite(cost) && cost >= 0) {
        totalCostUsd += cost;
        hasCostUsd = true;
      }

      const subtype = String(ev.subtype || '').trim().toLowerCase();
      const isErrorResult =
        ev.is_error === true || (Boolean(subtype) && subtype !== 'success');

      if (isErrorResult) {
        turnCompletedInTurn = false;
        turnHasFatalFailure = true;
        turnHasError = true;
        const errorsArr = Array.isArray(ev.errors)
          ? ev.errors.map((x) => String(x || '').trim()).filter(Boolean)
          : [];
        const rawErrMsg =
          errorsArr.join('; ') ||
          ev.error?.message ||
          (typeof ev.error === 'string' ? ev.error : '') ||
          (typeof ev.result === 'string' ? ev.result : '') ||
          `Claude Code turn failed (${subtype || 'error'})`;
        const errMsg = redactPotentialSecrets(rawErrMsg);
        lastError = errMsg;
        turnFailedMessage = errMsg;
        flushTrace();
        items.push({
          id: `claude-fail-${turnSeq || 1}-${i}`,
          kind: 'error',
          text: errMsg,
          createdAt: createdAt || lastEventIso || '',
        });
      } else {
        turnCompletedCount++;
        if (createdAt) {
          lastCompletedAt = createdAt;
          turnCompletedAtInTurn = createdAt;
        }
        if (!turnHasFatalFailure) {
          turnCompletedInTurn = true;
        }
        if (lastAssistantItem) {
          applyAssistantText(lastAssistantItem.text, {
            stepIdx: i,
            createdAt: lastAssistantItem.createdAt || createdAt,
            isCompleted: true,
          });
        } else if (typeof ev.result === 'string' && ev.result.trim()) {
          applyAssistantText(ev.result, {
            stepIdx: i,
            createdAt,
            isCompleted: true,
          });
        }
      }

      turnActiveTool = '';
      turnActiveToolObj = null;
      activeActivity = '';
      continue;
    }

    if (evType === 'pt.turn_exit') {
      turnRunning = false;
      turnClosed = true;
      turnOpenFromInput = false;
      commitTurnAssistantFallbackUsage();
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
      if (endedAt && code === 0 && !sig && !turnHasFatalFailure) {
        if (!turnCompletedAtInTurn) {
          lastCompletedAt = endedAt;
          turnCompletedAtInTurn = endedAt;
        }
        if (lastAssistantItem && !lastAssistantItem.isFinalReply) {
          applyAssistantText(lastAssistantItem.text, {
            stepIdx: i,
            createdAt: lastAssistantItem.createdAt || endedAt,
            isCompleted: true,
          });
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
            ? `Claude Code exited with signal ${sig}`
            : code !== null
              ? `Claude Code exited with code ${code}`
              : 'Claude Code process exited unexpectedly without completing the turn.';
          const compactTail = stderrTail.length > 520 ? `...${stderrTail.slice(-520)}` : stderrTail;
          const fullTail = stderrTail.length > 1800 ? `...\n${stderrTail.slice(-1800)}` : stderrTail;
          const errSummary = compactTail ? `${baseMsg}: ${compactTail}`.slice(0, 600) : baseMsg;
          const errDisplay = fullTail ? `${baseMsg}\n${fullTail}`.slice(0, 2000) : baseMsg;
          lastError = errSummary;
          turnFailedMessage = errSummary;
          turnHasError = true;
          if (!turnLastSummary) {
            turnLastSummary = sanitizeDisplay(`[Claude 异常退出] ${errSummary}`).slice(0, 320);
          }
          flushTrace();
          items.push({
            id: `claude-exit-${turnSeq || 1}-${i}`,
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

  const mergedItems = mergePendingUserMessages(items, pendingUserMessages, {
    sanitizeTextFn: sanitizePreserveNewlines,
  });

  let usage = null;
  if (hasAnyUsage) {
    const totalTokens = inputTokens + cacheReadTokens + outputTokens;
    const hasTurnModelEvidence = Boolean(
      currentTurnResolvedModel || currentTurnInputModel !== null,
    );
    const inferredLimit = currentTurnResolvedModel
      ? resolveClaudeCompactLimit([currentTurnResolvedModel, turnConfiguredModel])
      : currentTurnInputModel !== null
        ? resolveClaudeCompactLimit(
            turnSeq > 1
              ? [currentTurnInputModel || resolvedModel]
              : [currentTurnInputModel, thread?.resolvedModel],
          )
        : resolveClaudeCompactLimit([resolvedModel, turnConfiguredModel, thread?.resolvedModel]);
    const passedLimit = Number(compactLimit) > 0 ? Number(compactLimit) : 0;
    const lim =
      detectedModelContextWindow > 0
        ? detectedModelContextWindow
        : lastMeasuredContextWindow > 0
          ? lastMeasuredContextWindow
          : hasTurnModelEvidence
            ? passedLimit > 0 && passedLimit !== 200_000 && passedLimit !== 1_000_000
              ? passedLimit
              : inferredLimit
            : passedLimit > 0
              ? Math.max(passedLimit, inferredLimit > 200_000 ? inferredLimit : 0)
              : inferredLimit;
    const compactPercent =
      lim > 0 ? Math.min(100, Math.max(0, Math.round((contextTokens / lim) * 100))) : null;
    usage = {
      totalTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      contextTokens,
      compactLimit: lim,
      compactPercent,
      compactCount,
      lastInputTokens,
      lastCacheReadTokens,
      lastOutputTokens,
      ...(hasCostUsd ? { costUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000 } : {}),
      source: 'claude',
    };
  }

  const lastStepIndex = maxStepIndex;
  return {
    items: mergedItems,
    stepCount: list.length,
    activeActivity: effectiveRunning ? activeActivity : '',
    claudeSessionId,
    resolvedModel,
    modelDisplayName,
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
    rateLimitRejected: turnRateLimitRejected,
    assistantErrorType: turnAssistantErrorType,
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
    sshRemotePid: turnSshRemotePid,
    sshRunToken: turnSshRunToken,
    usage,
  };
}

export function parseClaudeThreadTimeline(
  threadOrId,
  pendingUserMessages = [],
  { overrideEventsPath = '', runState = '', compactLimit = 0 } = {},
) {
  const { stamp, events } = loadClaudeEvents(threadOrId, { overrideEventsPath });
  const fallbackEndedAt =
    typeof threadOrId === 'object' && threadOrId
      ? String(threadOrId.claude?.exitedAt || threadOrId.lastCompletedAt || '').trim()
      : '';
  const reduced = reduceClaudeEvents(events, {
    thread: typeof threadOrId === 'object' ? threadOrId : null,
    runState,
    compactLimit,
    pendingUserMessages,
    fallbackStderrReader: (seq) => readClaudeTurnStderrTail(threadOrId, seq, { overrideEventsPath }),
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

export function peekClaudeLiveActivity(
  threadOrId,
  { overrideEventsPath = '', runState = '', compactLimit = 0 } = {},
) {
  const { events } = loadClaudeEvents(threadOrId, { overrideEventsPath });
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
      claudeSessionId: '',
      resolvedModel: '',
      modelDisplayName: '',
      turnRunning: false,
      turnCompletedCount: 0,
      turnCompletedInCurrentTurn: false,
      turnCompletedAtInCurrentTurn: '',
      turnExitCode: null,
      turnExitSignal: '',
      lastCompletedAt: '',
      lastError: '',
      hasTurnError: false,
      rateLimitRejected: false,
      assistantErrorType: '',
      hasSubstantiveAssistantText: false,
      nonFatalItemErrors: [],
      lastItemWarning: '',
      sshRemotePid: 0,
      sshRunToken: '',
      usage: null,
    };
  }
  const fallbackEndedAt =
    typeof threadOrId === 'object' && threadOrId
      ? String(threadOrId.claude?.exitedAt || threadOrId.lastCompletedAt || '').trim()
      : '';
  const reduced = reduceClaudeEvents(events, {
    thread: typeof threadOrId === 'object' ? threadOrId : null,
    runState,
    compactLimit,
    fallbackStderrReader: (seq) => readClaudeTurnStderrTail(threadOrId, seq, { overrideEventsPath }),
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
    claudeSessionId: reduced.claudeSessionId,
    resolvedModel: reduced.resolvedModel,
    modelDisplayName: reduced.modelDisplayName,
    turnRunning: reduced.turnRunning,
    turnCompletedCount: reduced.turnCompletedCount,
    turnCompletedInCurrentTurn: reduced.turnCompletedInCurrentTurn,
    turnCompletedAtInCurrentTurn: reduced.turnCompletedAtInCurrentTurn,
    turnExitCode: reduced.turnExitCode,
    turnExitSignal: reduced.turnExitSignal,
    lastCompletedAt: reduced.lastCompletedAt,
    lastError: reduced.lastError,
    hasTurnError: reduced.hasTurnError,
    rateLimitRejected: reduced.rateLimitRejected,
    assistantErrorType: reduced.assistantErrorType,
    hasSubstantiveAssistantText: reduced.hasSubstantiveAssistantText,
    nonFatalItemErrors: reduced.nonFatalItemErrors,
    lastItemWarning: reduced.lastItemWarning,
    sshRemotePid: reduced.sshRemotePid,
    sshRunToken: reduced.sshRunToken,
    usage: reduced.usage,
  };
}

export function extractClaudeThreadCompletion(
  threadOrId,
  { overrideEventsPath = '', compactLimit = 0 } = {},
) {
  const { events } = loadClaudeEvents(threadOrId, { overrideEventsPath });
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
      claudeSessionId: '',
      resolvedModel: '',
      modelDisplayName: '',
      turnCompletedCount: 0,
      turnCompletedInCurrentTurn: false,
      turnCompletedAtInCurrentTurn: '',
      turnExitCode: null,
      turnExitSignal: '',
      lastCompletedAt: '',
      lastError: '',
      hasTurnError: false,
      rateLimitRejected: false,
      assistantErrorType: '',
      hasSubstantiveAssistantText: false,
      nonFatalItemErrors: [],
      lastItemWarning: '',
    };
  }
  const fallbackEndedAt =
    typeof threadOrId === 'object' && threadOrId
      ? String(threadOrId.claude?.exitedAt || threadOrId.lastCompletedAt || '').trim()
      : '';
  const reduced = reduceClaudeEvents(events, {
    thread: typeof threadOrId === 'object' ? threadOrId : null,
    runState: 'RUN_STATE_IDLE',
    compactLimit,
    fallbackStderrReader: (seq) => readClaudeTurnStderrTail(threadOrId, seq, { overrideEventsPath }),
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
    claudeSessionId: reduced.claudeSessionId,
    resolvedModel: reduced.resolvedModel,
    modelDisplayName: reduced.modelDisplayName,
    turnCompletedCount: reduced.turnCompletedCount,
    turnCompletedInCurrentTurn: reduced.turnCompletedInCurrentTurn,
    turnCompletedAtInCurrentTurn: reduced.turnCompletedAtInCurrentTurn,
    turnExitCode: reduced.turnExitCode,
    turnExitSignal: reduced.turnExitSignal,
    lastCompletedAt: reduced.lastCompletedAt,
    lastError: reduced.lastError,
    hasTurnError: reduced.hasTurnError,
    rateLimitRejected: reduced.rateLimitRejected,
    assistantErrorType: reduced.assistantErrorType,
    hasSubstantiveAssistantText: reduced.hasSubstantiveAssistantText,
    nonFatalItemErrors: reduced.nonFatalItemErrors,
    lastItemWarning: reduced.lastItemWarning,
  };
}

export function extractClaudeUsage(
  threadOrId,
  { overrideEventsPath = '', compactLimit = 0 } = {},
) {
  const { events } = loadClaudeEvents(threadOrId, { overrideEventsPath });
  if (!events.length) return null;
  const reduced = reduceClaudeEvents(events, {
    thread: typeof threadOrId === 'object' ? threadOrId : null,
    compactLimit,
  });
  return reduced.usage;
}

export function parseClaudeDurationTurns(events) {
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

    if (evType === 'pt.ssh_meta') {
      continue;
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

    if (evType === 'system') {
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

    if (evType === 'result' || evType === 'pt.turn_exit') {
      turnClosed = true;
    }
  }

  return { turns, hasAnyTimestamp, lastStepMs };
}

export function extractClaudeDuration(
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
  const { stamp, events } = loadClaudeEvents(threadOrId, { overrideEventsPath });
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
        transcriptSource: 'claude-events',
      },
    );
  }

  const parsed = parseClaudeDurationTurns(events);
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
    transcriptSource: 'claude-events',
  });
}

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getStateDir } from '../ls-client.mjs';
import { sanitizeModelDisplayText } from '../model-format.mjs';
import { stripSkillTriggerBlocks } from '../slash-commands.mjs';
import { redactPotentialSecrets } from './codex-client.mjs';
import {
  buildCardSummary,
  buildCoordinatorReport,
  computeDurationFromParsedTurns,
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

function sanitizePreserveNewlines(raw) {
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

export function getCodexRunDir(threadOrId) {
  if (threadOrId && typeof threadOrId === 'object') {
    if (threadOrId.codex?.runDir) return String(threadOrId.codex.runDir);
    const tid = normalizeSafeThreadId(threadOrId.threadId || threadOrId.conversationId);
    return tid ? join(getStateDir(), 'codex-runs', tid) : '';
  }
  const tid = normalizeSafeThreadId(threadOrId);
  return tid ? join(getStateDir(), 'codex-runs', tid) : '';
}

export function getCodexEventsPath(threadOrId) {
  if (threadOrId && typeof threadOrId === 'object' && threadOrId.codex?.eventsFile) {
    return String(threadOrId.codex.eventsFile);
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

function parseJsonlChunkIncremental(buf) {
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

function normalizeTodoStatus(rawItem) {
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

function summarizeCodexItemTool(item, eventType) {
  const type = String(item?.type || '').trim();
  const status = String(item?.status || (eventType === 'item.completed' ? 'completed' : 'in_progress')).trim().toLowerCase();
  const done = eventType === 'item.completed' || isItemDone(status);
  const running = !done;

  if (type === 'command_execution') {
    const cmd = sanitizePreserveNewlines(item.command || item.cmd || 'command').trim();
    const target = sanitizeDisplay(cmd.replace(/\r?\n+/g, ' ').slice(0, 88) || 'command');
    const output = sanitizePreserveNewlines(
      item.aggregated_output || item.output || item.stdout || '',
    ).trim().slice(0, 900);
    const exitCode =
      item.exit_code !== undefined && item.exit_code !== null && Number.isFinite(Number(item.exit_code))
        ? Number(item.exit_code)
        : null;
    const prefixOut =
      exitCode !== null && exitCode !== 0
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
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const primaryPath = String(
      changes[0]?.path || item.path || item.file_path || item.target || 'file',
    ).trim();
    const shortFile = primaryPath ? basename(primaryPath.replace(/\\/g, '/')) : 'file';
    const extraCount = changes.length > 1 ? ` (+${changes.length - 1})` : '';
    const target = sanitizeDisplay(`${shortFile}${extraCount}`);
    const detailLines = changes.length
      ? changes.map((c) => `${c.kind || 'update'}: ${c.path || ''}`).join('\n')
      : primaryPath;
    return {
      kind: 'tool',
      category: 'edit',
      name: 'file_change',
      rawTarget: target,
      target,
      shortFile: sanitizeDisplay(shortFile),
      lineRange: '',
      fileUri: buildFileUri(primaryPath),
      label: target,
      detail: sanitizePreserveNewlines(detailLines),
      outputPreview: sanitizePreserveNewlines(detailLines).slice(0, 900),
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

function readTurnLastMessageFallback(threadOrId, turnSeq) {
  const { lastMsgFile } = getCodexTurnFiles(threadOrId, turnSeq);
  if (!lastMsgFile || !existsSync(lastMsgFile)) return '';
  try {
    return sanitizePreserveNewlines(readFileSync(lastMsgFile, 'utf8')).trim();
  } catch {
    return '';
  }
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
  } = {},
) {
  const list = Array.isArray(events) ? events : [];
  const items = [];
  let codexSessionId = String(thread?.codex?.sessionId || '').trim();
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
  let turnHasError = false;
  let turnFailedMessage = '';
  let lastEventIso = '';

  // Map item.id -> item state within current turn for clean incremental started/updated/completed merges
  let itemTrackers = new Map();

  // Cumulative token usage across turns
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let contextTokens = 0;
  let hasAnyUsage = false;

  const flushTrace = () => {
    if (!openTrace) return;
    const trace = openTrace;
    openTrace = null;
    if (trace.entries.length > 0 || trace.calls.length > 0 || trace.thinking) {
      const sMs = Date.parse(trace.startedAt || '');
      const eMs = Date.parse(trace.endedAt || '');
      trace.durationSec =
        Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs
          ? Math.min(86400, Math.max(1, Math.round((eMs - sMs) / 1000)))
          : 1;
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
    turnHasError = false;
    turnFailedMessage = '';
    itemTrackers = new Map();
    if (anchorIso) lastEventIso = anchorIso;
  };

  const ensureOpenTrace = (stepIdx, createdAt) => {
    if (!openTrace) {
      const startedAt = createdAt || lastEventIso || '';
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
    }
    return openTrace;
  };

  const applyAssistantText = (rawText, { stepIdx, createdAt, isCompleted }) => {
    const text = sanitizePreserveNewlines(rawText).trim();
    if (!text) return;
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
    const createdAt = String(ev.createdAt || ev.created_at || ev.timestamp || '').trim();
    if (createdAt) lastEventIso = createdAt;

    if (evType === 'pt.turn_input') {
      finalizeCurrentTurn();
      turnSeq = Number(ev.turn) > 0 ? Number(ev.turn) : turnSeq + 1;
      resetPerTurnTracking(createdAt);
      turnRunning = true;
      latestUserStepIndex = i;
      if (createdAt) latestUserStepAt = createdAt;

      const rawText = stripSkillTriggerBlocks(sanitizePreserveNewlines(ev.text || ''));
      const assignment = items.length === 0 && ev.isBrief !== false ? splitWorkerAssignment(rawText) : null;
      if (assignment) {
        items.push({
          id: `codex-brief-${turnSeq}-${i}`,
          kind: 'task_brief',
          taskText: assignment.taskText,
          contextText: assignment.contextText,
          createdAt,
        });
      } else if (rawText) {
        items.push({
          id: `codex-user-${turnSeq}-${i}`,
          kind: 'user',
          text: rawText,
          createdAt,
        });
      }
      turnStartItemIdx = items.length;
      activeActivity = 'Thinking';
      continue;
    }

    if (evType === 'thread.started') {
      const sid = String(ev.thread_id || ev.threadId || '').trim();
      if (sid) codexSessionId = sid;
      continue;
    }

    if (evType === 'turn.started') {
      if (turnSeq === 0) turnSeq = 1;
      turnRunning = true;
      if (lastAssistantItem) {
        lastAssistantItem.isFinalReply = false;
        lastAssistantItem.showFooter = false;
      }
      // If no pt.turn_input preceded this turn.started, ensure per-turn tracking stays fresh
      if (latestUserStepIndex === -1 && i === 0) {
        resetPerTurnTracking(createdAt);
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
        const trace = ensureOpenTrace(i, createdAt);
        if (createdAt) trace.endedAt = createdAt;
        const tracked = itemTrackers.get(itemId);
        if (tracked && tracked.kind === 'thought_ref') {
          tracked.ref.text = thoughtText.slice(0, 1200);
        } else {
          const entry = {
            kind: 'thought',
            durationSec: 1,
            text: thoughtText.slice(0, 1200),
          };
          trace.entries.push(entry);
          itemTrackers.set(itemId, { kind: 'thought_ref', ref: entry });
        }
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
          lastError = msg;
          turnFailedMessage = msg;
          turnHasError = true;
          flushTrace();
          items.push({
            id: `codex-err-${turnSeq || 1}-${i}`,
            kind: 'error',
            text: msg,
            createdAt: createdAt || lastEventIso || '',
          });
        }
        continue;
      }

      // Tool-like items: command_execution, file_change, mcp_tool_call, web_search, etc.
      const toolInfo = summarizeCodexItemTool(item, evType);
      const trace = ensureOpenTrace(i, createdAt);
      if (createdAt) trace.endedAt = createdAt;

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
      turnCompletedCount++;
      if (createdAt) lastCompletedAt = createdAt;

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
      const errMsg = redactPotentialSecrets(ev.error?.message || ev.message || 'Codex turn failed');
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
      const code = Number(ev.exitCode);
      const sig = String(ev.signal || '').trim();
      const endedAt = String(ev.endedAt || createdAt || '').trim();
      if (endedAt && !lastCompletedAt && code === 0) {
        lastCompletedAt = endedAt;
      }
      if (code === 0 && !lastAssistantItem && typeof fallbackLastMessageReader === 'function') {
        const fb = fallbackLastMessageReader(Number(ev.turn) || turnSeq || 1);
        if (fb) {
          applyAssistantText(fb, { stepIdx: i, createdAt: endedAt, isCompleted: true });
        }
      }
      if ((Number.isFinite(code) && code !== 0) || sig) {
        if (!turnHasError) {
          const msg = sig
            ? `Codex CLI exited with signal ${sig}`
            : `Codex CLI exited with code ${code}`;
          lastError = msg;
          turnFailedMessage = msg;
          turnHasError = true;
          flushTrace();
          items.push({
            id: `codex-exit-${turnSeq || 1}-${i}`,
            kind: 'error',
            text: msg,
            createdAt: endedAt || lastEventIso || '',
          });
        }
      }
      turnActiveTool = '';
      turnActiveToolObj = null;
      activeActivity = '';
    }
  }

  finalizeCurrentTurn();

  // If process is no longer running, mark any dangling running tools as stopped
  const effectiveRunning = runState ? runState === 'RUN_STATE_RUNNING' : turnRunning;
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
  if (Array.isArray(pendingUserMessages) && pendingUserMessages.length > 0) {
    const existingTexts = new Set(
      items.filter((it) => it.kind === 'user').map((it) => it.text.trim()),
    );
    for (const pm of pendingUserMessages) {
      if (pm?.text && !existingTexts.has(pm.text.trim())) {
        items.push({
          id: pm.id || `pending-${pm.createdAt}`,
          kind: 'user',
          text: sanitizePreserveNewlines(pm.text),
          pending: true,
          createdAt: pm.createdAt || '',
        });
      }
    }
  }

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
    items,
    stepCount: list.length,
    activeActivity: effectiveRunning ? activeActivity : '',
    codexSessionId,
    turnSeq,
    turnRunning,
    turnCompletedCount,
    lastCompletedAt,
    lastError: turnFailedMessage || lastError,
    hasTurnError: turnHasError,
    activeTool: effectiveRunning ? turnActiveTool : '',
    activeToolObj: effectiveRunning ? turnActiveToolObj : null,
    stepsProgress: turnStepsProgress,
    stepsList: turnStepsList,
    toolStepCount: turnToolStepCount,
    needsUserAction: turnNeedsUserAction,
    lastSummary: turnLastSummary,
    fullReport: turnLastFullReport,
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
  const reduced = reduceCodexEvents(events, {
    thread: typeof threadOrId === 'object' ? threadOrId : null,
    runState,
    compactLimit,
    pendingUserMessages,
    fallbackLastMessageReader: (seq) => readTurnLastMessageFallback(threadOrId, seq),
  });
  const effectiveStamp = `${stamp || 'empty'}|p:${(pendingUserMessages || []).length}`;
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
      lastCompletedAt: '',
      lastError: '',
      hasTurnError: false,
      usage: null,
    };
  }
  const reduced = reduceCodexEvents(events, {
    thread: typeof threadOrId === 'object' ? threadOrId : null,
    runState,
    compactLimit,
    fallbackLastMessageReader: (seq) => readTurnLastMessageFallback(threadOrId, seq),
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
    lastCompletedAt: reduced.lastCompletedAt,
    lastError: reduced.lastError,
    hasTurnError: reduced.hasTurnError,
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
      waitingOnBackgroundTask: false,
      pendingTaskIds: [],
      latestUserStepIndex: -1,
      latestUserStepAt: '',
      maxStepIndex: -1,
      codexSessionId: '',
      turnCompletedCount: 0,
      lastError: '',
      hasTurnError: false,
    };
  }
  const reduced = reduceCodexEvents(events, {
    thread: typeof threadOrId === 'object' ? threadOrId : null,
    runState: 'RUN_STATE_IDLE',
    compactLimit,
    fallbackLastMessageReader: (seq) => readTurnLastMessageFallback(threadOrId, seq),
  });
  return {
    stepIndex: reduced.fullReport ? reduced.lastStepIndex : -1,
    cardSummary: reduced.lastSummary,
    fullReport: reduced.fullReport,
    waitingOnBackgroundTask: false,
    pendingTaskIds: [],
    latestUserStepIndex: reduced.latestUserStepIndex,
    latestUserStepAt: reduced.latestUserStepAt,
    maxStepIndex: reduced.maxStepIndex,
    codexSessionId: reduced.codexSessionId,
    turnCompletedCount: reduced.turnCompletedCount,
    lastError: reduced.lastError,
    hasTurnError: reduced.hasTurnError,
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
        ? (ev.endedAt ?? ev.createdAt ?? ev.created_at ?? ev.timestamp)
        : (ev.createdAt ?? ev.created_at ?? ev.timestamp);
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

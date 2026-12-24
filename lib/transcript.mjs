import { existsSync, openSync, fstatSync, readFileSync, readSync, closeSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  buildUserMessageDedupKey,
  buildUserMessageFlatPlaceholderKeys,
  deriveTextAndQuotesFromSegments,
  extractWorkspaceFileAttachmentsFromText,
  formatQuotesAsMarkdown,
  formatSegmentsAsMarkdown,
  formatWorkspaceFileAttachmentsBlock,
  getAppDataDir,
  MESSAGE_SEGMENT_MAX_ITEMS,
  normalizeAttachmentMimeType,
  normalizeMessageQuotes,
  normalizeMessageSegments,
  normalizeThreadAttachmentMetadata,
  sanitizeAttachmentName,
  THREAD_ATTACHMENT_MEDIA_PLACEHOLDER,
} from './ls-client.mjs';
import { hasKnownModelConflict, sanitizeModelDisplayText } from './model-format.mjs';
import { stripSkillTriggerBlocks } from './slash-commands.mjs';

export {
  buildUserMessageDedupKey,
  buildUserMessageFlatPlaceholderKeys,
  deriveTextAndQuotesFromSegments,
  extractWorkspaceFileAttachmentsFromText,
  formatQuotesAsMarkdown,
  formatSegmentsAsMarkdown,
  formatWorkspaceFileAttachmentsBlock,
  getAppDataDir,
  MESSAGE_SEGMENT_MAX_ITEMS,
  normalizeMessageQuotes,
  normalizeMessageSegments,
  normalizeThreadAttachmentMetadata,
  sanitizeAttachmentName,
};

export function getTranscriptPath(conversationId) {
  if (!conversationId || !/^[a-zA-Z0-9_-]{8,128}$/.test(conversationId)) return '';
  return join(getAppDataDir(), 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
}

export function getFullTranscriptPath(transcriptPath) {
  if (!transcriptPath) return '';
  return join(dirname(transcriptPath), 'transcript_full.jsonl');
}

export const TRANSCRIPT_CACHE_MAX_ENTRIES = 256;
export const TRANSCRIPT_CACHE_MAX_BYTES = 48 * 1024 * 1024;

function resolveDefaultMaxBytes() {
  const raw = Number(
    process.env.APT_TRANSCRIPT_CACHE_MAX_BYTES ??
      process.env.PROJECT_THREADS_TRANSCRIPT_CACHE_MAX_BYTES,
  );
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : TRANSCRIPT_CACHE_MAX_BYTES;
}

let activeCacheMaxEntries = TRANSCRIPT_CACHE_MAX_ENTRIES;
let activeCacheMaxBytes = resolveDefaultMaxBytes();
let cacheAccessSeq = 0;

const timelineCache = new Map(); // convId -> { stamp, parsed, _bytes, _seq }
const activityCache = new Map(); // convId -> { stamp, checkedAt, activity, _bytes, _seq }
const modelCache = new Map(); // cacheKey -> { stamp, model, _bytes, _seq }
const usageCache = new Map(); // cacheKey -> { stamp, usage, _bytes, _seq }
const durationCache = new Map(); // cacheKey -> { stamp, parsed, _bytes, _seq }
const fullTranscriptCache = new Map(); // fullPath -> { stamp, onlyNonGeneric, byStepIndex, byLine, _bytes, _seq }
const fullTailStepCache = new Map(); // fullPath -> { stamp, ino, offset, headSig, headSigLen, onlyNonGeneric, byStepIndex, missingIndices, _bytes }
const FULL_TAIL_CACHE_MAX_FILES = 16;
const FULL_TAIL_CACHE_MAX_STEPS = 256;
const FULL_TAIL_CACHE_MAX_BYTES_CAP = 8 * 1024 * 1024;
const FULL_TAIL_MAX_BACKWARD_BYTES = 24 * 1024 * 1024;
let fullTailCacheBytes = 0;

function resolveFullTailMaxBytes() {
  return Math.min(FULL_TAIL_CACHE_MAX_BYTES_CAP, Math.floor(activeCacheMaxBytes * 0.2));
}

function deleteFullTailEntry(fullPath) {
  if (!fullTailStepCache.has(fullPath)) return false;
  const old = fullTailStepCache.get(fullPath);
  if (Number.isFinite(old?._bytes)) {
    fullTailCacheBytes = Math.max(0, fullTailCacheBytes - old._bytes);
  }
  return fullTailStepCache.delete(fullPath);
}

function trimFullTailCacheToBudget() {
  const budget = resolveFullTailMaxBytes();
  while (
    fullTailStepCache.size > FULL_TAIL_CACHE_MAX_FILES ||
    fullTailCacheBytes > budget
  ) {
    if (fullTailStepCache.size === 0) break;
    const oldestKey = fullTailStepCache.keys().next().value;
    if (!deleteFullTailEntry(oldestKey)) break;
  }
}

function setFullTailEntry(fullPath, entry) {
  deleteFullTailEntry(fullPath);
  const budget = resolveFullTailMaxBytes();
  if (budget <= 0) return;
  while (entry.byStepIndex.size > FULL_TAIL_CACHE_MAX_STEPS) {
    entry.byStepIndex.delete(entry.byStepIndex.keys().next().value);
  }
  while (entry.missingIndices.size > FULL_TAIL_CACHE_MAX_STEPS) {
    entry.missingIndices.delete(entry.missingIndices.values().next().value);
  }
  let entryBytes = Math.max(64, estimateValueBytes(entry) + estimateValueBytes(fullPath));
  while (entryBytes > budget && entry.byStepIndex.size > 0) {
    const oldestStepKey = entry.byStepIndex.keys().next().value;
    entry.byStepIndex.delete(oldestStepKey);
    entryBytes = Math.max(64, estimateValueBytes(entry) + estimateValueBytes(fullPath));
  }
  if (entryBytes > budget) return;
  entry._bytes = entryBytes;
  fullTailStepCache.set(fullPath, entry);
  fullTailCacheBytes += entryBytes;
  trimFullTailCacheToBudget();
}

const CACHE_POOLS = {
  timeline: timelineCache,
  activity: activityCache,
  model: modelCache,
  usage: usageCache,
  duration: durationCache,
  fullTranscript: fullTranscriptCache,
};

const poolBytes = {
  timeline: 0,
  activity: 0,
  model: 0,
  usage: 0,
  duration: 0,
  fullTranscript: 0,
};

const cachePoolByMap = new Map(
  Object.entries(CACHE_POOLS).map(([name, map]) => [map, name]),
);

function getTotalCacheBytes() {
  return (
    poolBytes.timeline +
    poolBytes.activity +
    poolBytes.model +
    poolBytes.usage +
    poolBytes.duration +
    poolBytes.fullTranscript
  );
}

function estimateValueBytes(val, depth = 0, seen = null) {
  if (val === null || val === undefined) return 8;
  const t = typeof val;
  if (t === 'string') return 32 + val.length * 2;
  if (t === 'number' || t === 'boolean') return 16;
  if (t !== 'object') return 16;
  if (depth > 8) return 64;
  const tracker = seen || new Set();
  if (tracker.has(val)) return 0;
  tracker.add(val);
  if (Array.isArray(val)) {
    let total = 48;
    for (let i = 0; i < val.length; i++) {
      total += estimateValueBytes(val[i], depth + 1, tracker);
    }
    return total;
  }
  if (val instanceof Map) {
    let total = 64;
    for (const [k, v] of val.entries()) {
      total +=
        estimateValueBytes(k, depth + 1, tracker) +
        estimateValueBytes(v, depth + 1, tracker);
    }
    return total;
  }
  if (val instanceof Set) {
    let total = 48;
    for (const v of val.values()) {
      total += estimateValueBytes(v, depth + 1, tracker);
    }
    return total;
  }
  let total = 64;
  for (const [k, v] of Object.entries(val)) {
    if (k === '_bytes' || k === '_seq') continue;
    total += 24 + k.length * 2 + estimateValueBytes(v, depth + 1, tracker);
  }
  return total;
}

function cacheDelete(cache, key) {
  if (!cache.has(key)) return false;
  const existing = cache.get(key);
  const poolName = cachePoolByMap.get(cache);
  if (poolName && Number.isFinite(existing?._bytes)) {
    poolBytes[poolName] = Math.max(0, poolBytes[poolName] - existing._bytes);
  }
  return cache.delete(key);
}

function evictPoolEntry(poolName, cache, key) {
  if (key === undefined) return false;
  const existing = cache.get(key);
  if (poolName && Number.isFinite(existing?._bytes)) {
    poolBytes[poolName] = Math.max(0, poolBytes[poolName] - existing._bytes);
  }
  return cache.delete(key);
}

function enforceGlobalByteBudget(maxBytes = activeCacheMaxBytes) {
  while (getTotalCacheBytes() > maxBytes) {
    let oldestPoolName = '';
    let oldestCache = null;
    let oldestKey = undefined;
    let oldestSeq = Infinity;
    for (const [name, pool] of Object.entries(CACHE_POOLS)) {
      if (pool.size === 0) continue;
      const firstIter = pool.entries().next();
      if (firstIter.done) continue;
      const [candKey, candVal] = firstIter.value;
      const seq = Number.isFinite(candVal?._seq) ? candVal._seq : 0;
      if (seq < oldestSeq) {
        oldestSeq = seq;
        oldestPoolName = name;
        oldestCache = pool;
        oldestKey = candKey;
      }
    }
    if (!oldestCache) break;
    evictPoolEntry(oldestPoolName, oldestCache, oldestKey);
  }
}

function lruGet(cache, key) {
  if (!cache.has(key)) return undefined;
  const val = cache.get(key);
  cache.delete(key);
  if (val && typeof val === 'object') {
    val._seq = ++cacheAccessSeq;
  }
  cache.set(key, val);
  return val;
}

function lruSet(cache, key, val, maxEntries = activeCacheMaxEntries) {
  const poolName = cachePoolByMap.get(cache);
  if (cache.has(key)) {
    cacheDelete(cache, key);
  }
  const requestedEntries = Math.floor(Number(maxEntries) || 0);
  const effectiveEntries = Math.max(0, Math.min(requestedEntries, activeCacheMaxEntries));
  if (effectiveEntries <= 0 || activeCacheMaxBytes <= 0) {
    return;
  }
  const entryBytes = Math.max(64, estimateValueBytes(val) + estimateValueBytes(key));
  if (entryBytes > activeCacheMaxBytes) {
    return;
  }
  if (val && typeof val === 'object') {
    val._bytes = entryBytes;
    val._seq = ++cacheAccessSeq;
  }
  cache.set(key, val);
  if (poolName) {
    poolBytes[poolName] += entryBytes;
  }
  while (cache.size > effectiveEntries) {
    const oldestKey = cache.keys().next().value;
    evictPoolEntry(poolName, cache, oldestKey);
  }
  enforceGlobalByteBudget(activeCacheMaxBytes);
}

export function configureTranscriptCache({ maxEntries, maxBytes } = {}) {
  if (maxEntries !== undefined) {
    const n = Number(maxEntries);
    activeCacheMaxEntries = Number.isFinite(n) && n >= 0 ? Math.floor(n) : TRANSCRIPT_CACHE_MAX_ENTRIES;
  }
  if (maxBytes !== undefined) {
    const b = Number(maxBytes);
    activeCacheMaxBytes = Number.isFinite(b) && b >= 0 ? Math.floor(b) : resolveDefaultMaxBytes();
  }
  for (const [name, pool] of Object.entries(CACHE_POOLS)) {
    while (pool.size > activeCacheMaxEntries) {
      const oldestKey = pool.keys().next().value;
      evictPoolEntry(name, pool, oldestKey);
    }
  }
  enforceGlobalByteBudget(activeCacheMaxBytes);
  trimFullTailCacheToBudget();
  return getTranscriptCacheStats();
}

export function resetTranscriptCaches({ resetLimits = true } = {}) {
  timelineCache.clear();
  activityCache.clear();
  modelCache.clear();
  usageCache.clear();
  durationCache.clear();
  fullTranscriptCache.clear();
  fullTailStepCache.clear();
  poolBytes.timeline = 0;
  poolBytes.activity = 0;
  poolBytes.model = 0;
  poolBytes.usage = 0;
  poolBytes.duration = 0;
  poolBytes.fullTranscript = 0;
  fullTailCacheBytes = 0;
  cacheAccessSeq = 0;
  if (resetLimits !== false) {
    activeCacheMaxEntries = TRANSCRIPT_CACHE_MAX_ENTRIES;
    activeCacheMaxBytes = resolveDefaultMaxBytes();
  }
}

export function invalidateTranscriptActivity(conversationId) {
  const cid = String(conversationId || '').trim();
  if (!cid) return false;
  const removedActivity = cacheDelete(activityCache, cid);
  let removedTimeline = cacheDelete(timelineCache, cid);
  const tailPrefix = `${cid}\x00`;
  for (const key of [...timelineCache.keys()]) {
    if (typeof key === 'string' && key.startsWith(tailPrefix)) {
      if (cacheDelete(timelineCache, key)) {
        removedTimeline = true;
      }
    }
  }
  const txPath = getTranscriptPath(cid);
  const fullPath = txPath ? getFullTranscriptPath(txPath) : '';
  if (fullPath) {
    deleteFullTailEntry(fullPath);
  }
  return removedActivity || removedTimeline;
}

export function getTranscriptCacheStats() {
  return {
    capacity: activeCacheMaxEntries,
    maxEntries: activeCacheMaxEntries,
    maxBytes: activeCacheMaxBytes,
    totalBytes: getTotalCacheBytes(),
    bytesByPool: { ...poolBytes },
    timeline: timelineCache.size,
    activity: activityCache.size,
    model: modelCache.size,
    usage: usageCache.size,
    duration: durationCache.size,
    fullTranscript: fullTranscriptCache.size,
    fullTail: fullTailStepCache.size,
    fullTailBytes: fullTailCacheBytes,
  };
}

function fileStamp(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

function combinedFileStamp(transcriptPath) {
  const mainStamp = transcriptPath ? fileStamp(transcriptPath) : '';
  if (!mainStamp) return '';
  const fullPath = getFullTranscriptPath(transcriptPath);
  const fullStamp = fullPath ? fileStamp(fullPath) : '';
  return fullStamp ? `${mainStamp}|full:${fullStamp}` : mainStamp;
}

function isStepTruncated(step) {
  if (!step || typeof step !== 'object') return false;
  if (Array.isArray(step.truncated_fields) && step.truncated_fields.length > 0) return true;
  if (typeof step.content === 'string' && step.content.includes('<truncated ')) return true;
  if (typeof step.thinking === 'string' && step.thinking.includes('<truncated ')) return true;
  return false;
}

function isDisplayableTruncatedStep(step) {
  if (!isStepTruncated(step)) return false;
  // GENERIC tool outputs are preview-capped in UI (900 chars) and metadata headers sit at line 1-2,
  // so only non-GENERIC displayable steps ever need transcript_full.jsonl recovery.
  return step.type !== 'GENERIC';
}

const TOP_LEVEL_STEP_INDEX_RE = /(?:^|[{,])\s*"step_index"\s*:\s*(\d+)\s*(?:[,}]|$)/;

function extractTopLevelProbeFields(probe) {
  if (!probe || probe.includes('\\')) {
    return { safe: false, isGeneric: false, stepIndex: null };
  }
  // Cut at the first nested `{` or `[` starting after index 0 so nested fields cannot spoof top-level keys.
  const nestedRel = probe.length > 1 ? probe.slice(1).search(/[{[]/) : -1;
  const topSegment = nestedRel >= 0 ? probe.slice(0, nestedRel + 1) : probe;
  const isGeneric = DURATION_GENERIC_TYPE_RE.test(topSegment);
  const idxMatch = TOP_LEVEL_STEP_INDEX_RE.exec(topSegment);
  return {
    safe: true,
    isGeneric,
    stepIndex: idxMatch ? Number(idxMatch[1]) : null,
  };
}

function readFullTranscriptIndex(fullPath, { onlyNonGeneric = false } = {}) {
  if (!fullPath || !existsSync(fullPath)) return null;
  const stamp = fileStamp(fullPath);
  if (!stamp) return null;

  const cached = lruGet(fullTranscriptCache, fullPath);
  if (cached && cached.stamp === stamp && (!cached.onlyNonGeneric || onlyNonGeneric)) {
    return cached;
  }

  try {
    const byStepIndex = new Map();
    const byLine = new Map();
    let lineIdx = 0;
    const handleRawLine = (line) => {
      if (!line) return;
      const currentLineIdx = lineIdx++;
      if (onlyNonGeneric) {
        const stopIdx = line.search(DURATION_STOP_BEFORE_KEY_RE);
        const probe = stopIdx >= 0 ? line.slice(0, stopIdx) : line.slice(0, 320);
        if (!probe.includes('\\') && DURATION_GENERIC_TYPE_RE.test(probe)) {
          return;
        }
      }
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object') return;
        if (onlyNonGeneric && parsed.type === 'GENERIC') {
          return;
        }
        if (Number.isInteger(parsed.step_index)) {
          byStepIndex.set(parsed.step_index, parsed);
        }
        byLine.set(currentLineIdx, parsed);
      } catch {
        // Ignore malformed lines while keeping lineIdx aligned with filter(Boolean) lines
      }
    };

    const fd = openSync(fullPath, 'r');
    try {
      const st = fstatSync(fd);
      const res = scanFileLinesInRange(fd, 0, st.size, handleRawLine, {
        finalizeUnterminated: true,
      });
      if (res.trailingLine) {
        handleRawLine(res.trailingLine);
      }
    } finally {
      closeSync(fd);
    }

    const entry = { stamp, onlyNonGeneric, byStepIndex, byLine };
    lruSet(fullTranscriptCache, fullPath, entry, activeCacheMaxEntries);
    return entry;
  } catch {
    return null;
  }
}

function findCommittedLineEndOffset(fd, fileSize) {
  if (!Number.isFinite(fileSize) || fileSize <= 0) return 0;
  const lastByte = Buffer.allocUnsafe(1);
  if (readExactBytes(fd, lastByte, 1, fileSize - 1) === 1 && lastByte[0] === 0x0a) {
    return fileSize;
  }
  let cursor = fileSize;
  const chunkBuf = Buffer.allocUnsafe(TRANSCRIPT_STREAM_CHUNK_BYTES);
  while (cursor > 0) {
    const start = Math.max(0, cursor - TRANSCRIPT_STREAM_CHUNK_BYTES);
    const len = cursor - start;
    const n = readExactBytes(fd, chunkBuf, len, start);
    if (n <= 0) break;
    const nlIdx = chunkBuf.subarray(0, n).lastIndexOf(0x0a);
    if (nlIdx !== -1) {
      return start + nlIdx + 1;
    }
    cursor = start;
  }
  return 0;
}

function lookupFullTranscriptStepsByIndices(
  fullPath,
  neededStepIndices,
  { onlyNonGeneric = false } = {},
) {
  const empty = new Map();
  if (!fullPath || !(neededStepIndices instanceof Set) || neededStepIndices.size === 0) {
    return empty;
  }
  if (!existsSync(fullPath)) return empty;
  const stamp = fileStamp(fullPath);
  if (!stamp) return empty;

  const fullCached = lruGet(fullTranscriptCache, fullPath);
  if (
    fullCached &&
    fullCached.stamp === stamp &&
    (!fullCached.onlyNonGeneric || onlyNonGeneric)
  ) {
    return fullCached.byStepIndex;
  }

  const tailCached = fullTailStepCache.get(fullPath);
  const resolved = new Map();
  const remaining = new Set();

  try {
    const fd = openSync(fullPath, 'r');
    let st;
    let committedOffset = 0;
    let tailHasPartialLine = false;
    let headBuf;
    let canAppendResume = false;
    let priorMissing = new Set();
    let prevOffset = 0;

    try {
      st = fstatSync(fd);
      committedOffset = findCommittedLineEndOffset(fd, st.size);
      tailHasPartialLine = committedOffset < st.size;
      headBuf = readFileHeadSigBytes(fd, st.size);
      if (tailCached && (!tailCached.onlyNonGeneric || onlyNonGeneric)) {
        canAppendResume =
          tailCached.stamp === stamp ||
          canResumeIncrementalCache(tailCached, st.ino, st.size, headBuf);
        if (canAppendResume) {
          fullTailStepCache.delete(fullPath);
          fullTailStepCache.set(fullPath, tailCached);
          priorMissing = tailCached.missingIndices || new Set();
          prevOffset = Number.isFinite(tailCached.offset) ? tailCached.offset : 0;
          const sameExactStamp = tailCached.stamp === stamp;
          const partialRetrySet = sameExactStamp ? tailCached.partialRetryIndices || null : null;
          const noNewCommittedBytes = sameExactStamp || committedOffset <= prevOffset;
          for (const idx of neededStepIndices) {
            if (tailCached.byStepIndex.has(idx)) {
              resolved.set(idx, tailCached.byStepIndex.get(idx));
            } else if (
              !(noNewCommittedBytes && priorMissing.has(idx)) &&
              !(sameExactStamp && partialRetrySet?.has(idx))
            ) {
              remaining.add(idx);
            }
          }
          if (remaining.size === 0) {
            return resolved;
          }
        }
      }
      if (!canAppendResume) {
        for (const idx of neededStepIndices) {
          remaining.add(idx);
        }
      }

      const scanBackwardRange = (rangeLow, rangeHigh, targetSet, { useMonotonicStop = true } = {}) => {
        if (rangeHigh <= rangeLow || targetSet.size === 0) return;
        let minNeeded = Infinity;
        if (useMonotonicStop) {
          for (const idx of targetSet) {
            if (idx < minNeeded) minNeeded = idx;
          }
        }
        let cursor = rangeHigh;
        let rightCarryBuf = null;
        let belowMinChunks = 0;
        let scannedBytes = 0;

        const scanSliceLines = (bufSlice) => {
          let chunkMinStep = Infinity;
          let chunkMaxStep = -1;
          let start = 0;
          const len = bufSlice.length;
          while (start < len && targetSet.size > 0) {
            let end = bufSlice.indexOf(0x0a, start);
            if (end === -1) end = len;
            let lineSlice = bufSlice.subarray(start, end);
            if (lineSlice.length > 0 && lineSlice[lineSlice.length - 1] === 0x0d) {
              lineSlice = lineSlice.subarray(0, lineSlice.length - 1);
            }
            if (lineSlice.length > 0) {
              const line = lineSlice.toString('utf8');
              const stopIdx = line.search(DURATION_STOP_BEFORE_KEY_RE);
              const probe = stopIdx >= 0 ? line.slice(0, stopIdx) : line.slice(0, 320);
              const quick = extractTopLevelProbeFields(probe);
              let skipLine = false;
              if (quick.safe) {
                if (quick.stepIndex !== null) {
                  if (quick.stepIndex < chunkMinStep) chunkMinStep = quick.stepIndex;
                  if (quick.stepIndex > chunkMaxStep) chunkMaxStep = quick.stepIndex;
                }
                if (onlyNonGeneric && quick.isGeneric) {
                  skipLine = true;
                } else if (quick.stepIndex !== null && !targetSet.has(quick.stepIndex)) {
                  skipLine = true;
                }
              }
              if (!skipLine) {
                try {
                  const parsed = JSON.parse(line);
                  if (parsed && typeof parsed === 'object') {
                    const pIdx = parsed.step_index;
                    if (Number.isInteger(pIdx)) {
                      if (pIdx < chunkMinStep) chunkMinStep = pIdx;
                      if (pIdx > chunkMaxStep) chunkMaxStep = pIdx;
                      if ((!onlyNonGeneric || parsed.type !== 'GENERIC') && targetSet.has(pIdx)) {
                        resolved.set(pIdx, parsed);
                        targetSet.delete(pIdx);
                      }
                    }
                  }
                } catch {
                  // Skip malformed lines
                }
              }
            }
            start = end + 1;
          }
          return { chunkMinStep, chunkMaxStep };
        };

        while (cursor > rangeLow && targetSet.size > 0) {
          if (scannedBytes >= FULL_TAIL_MAX_BACKWARD_BYTES) break;
          const chunkStart = Math.max(rangeLow, cursor - TRANSCRIPT_STREAM_CHUNK_BYTES);
          const chunkLen = cursor - chunkStart;
          const chunkBuf = Buffer.allocUnsafe(chunkLen);
          const n = readExactBytes(fd, chunkBuf, chunkLen, chunkStart);
          const piece = n < chunkLen ? chunkBuf.subarray(0, n) : chunkBuf;
          scannedBytes += piece.length;
          const combined = rightCarryBuf ? Buffer.concat([piece, rightCarryBuf]) : piece;
          rightCarryBuf = null;

          let completeSlice = combined;
          if (chunkStart > rangeLow) {
            const firstNl = combined.indexOf(0x0a);
            if (firstNl === -1) {
              rightCarryBuf = combined;
              cursor = chunkStart;
              continue;
            }
            rightCarryBuf = Buffer.from(combined.subarray(0, firstNl + 1));
            completeSlice = combined.subarray(firstNl + 1);
          }
          const stats = scanSliceLines(completeSlice);
          cursor = chunkStart;
          if (useMonotonicStop && targetSet.size > 0 && stats.chunkMaxStep >= 0) {
            if (stats.chunkMaxStep < minNeeded) {
              belowMinChunks++;
              if (belowMinChunks >= 2) break;
            } else {
              belowMinChunks = 0;
            }
          }
        }
        if (rightCarryBuf && rightCarryBuf.length > 0 && targetSet.size > 0 && scannedBytes < FULL_TAIL_MAX_BACKWARD_BYTES) {
          scanSliceLines(rightCarryBuf);
        }
      };

      if (canAppendResume && committedOffset > prevOffset) {
        // Phase 1: Scan newly committed newline-terminated region [prevOffset, committedOffset) including priorMissing steps
        const appendLow = Math.max(prevOffset, committedOffset - FULL_TAIL_MAX_BACKWARD_BYTES);
        scanBackwardRange(appendLow, committedOffset, remaining, { useMonotonicStop: false });
        // Phase 2: Only scan older historical region for indices never seen missing in [0, prevOffset)
        if (remaining.size > 0 && prevOffset > 0) {
          const histNeeded = new Set();
          for (const idx of remaining) {
            if (!priorMissing.has(idx)) histNeeded.add(idx);
          }
          if (histNeeded.size > 0) {
            const histLow = Math.max(0, prevOffset - FULL_TAIL_MAX_BACKWARD_BYTES);
            scanBackwardRange(histLow, prevOffset, histNeeded, { useMonotonicStop: true });
            for (const idx of [...remaining]) {
              if (!priorMissing.has(idx) && !histNeeded.has(idx)) {
                remaining.delete(idx);
              }
            }
          }
        }
      } else {
        const scanHigh = canAppendResume ? prevOffset : committedOffset;
        const stopLower = Math.max(0, scanHigh - FULL_TAIL_MAX_BACKWARD_BYTES);
        scanBackwardRange(stopLower, scanHigh, remaining, { useMonotonicStop: true });
      }
    } finally {
      closeSync(fd);
    }

    const nextByStep = canAppendResume ? new Map(tailCached.byStepIndex) : new Map();
    for (const [k, v] of resolved.entries()) {
      nextByStep.set(k, v);
    }
    const nextMissing = new Set();
    if (canAppendResume) {
      for (const mIdx of priorMissing) {
        if (!resolved.has(mIdx)) nextMissing.add(mIdx);
      }
    }
    // Only record missing indices permanently when there is no trailing uncommitted half-line;
    // otherwise keep them in partialRetryIndices (scoped strictly to current file stamp)
    // so they remain retryable once '\n' finishes flushing without polluting nextMissing.
    const nextPartialRetry = new Set();
    if (!tailHasPartialLine) {
      for (const missIdx of remaining) {
        nextMissing.add(missIdx);
      }
    } else {
      if (tailCached?.stamp === stamp && tailCached.partialRetryIndices) {
        for (const pIdx of tailCached.partialRetryIndices) {
          if (!resolved.has(pIdx)) nextPartialRetry.add(pIdx);
        }
      }
      for (const missIdx of remaining) {
        nextPartialRetry.add(missIdx);
      }
    }
    setFullTailEntry(fullPath, {
      stamp,
      ino: st.ino,
      offset: committedOffset,
      headSig: headBuf.toString('base64'),
      headSigLen: headBuf.length,
      onlyNonGeneric,
      byStepIndex: nextByStep,
      missingIndices: nextMissing,
      partialRetryIndices: nextPartialRetry,
    });
    return resolved;
  } catch {
    return resolved;
  }
}

function resolveFullStepsForLoadedLines(
  steps,
  fullPath,
  { isFullRead = false, fullOnlyNonGeneric = false } = {},
) {
  const needsFullCheck = fullOnlyNonGeneric ? isDisplayableTruncatedStep : isStepTruncated;
  if (!fullPath || !Array.isArray(steps) || steps.length === 0 || !steps.some(needsFullCheck)) {
    return { steps, fullLoaded: false };
  }
  let fullStat = null;
  try {
    fullStat = statSync(fullPath);
  } catch {
    return { steps, fullLoaded: false };
  }
  const cacheFriendlyMaxBytes = Math.max(1024 * 1024, Math.floor(activeCacheMaxBytes * 0.4));
  if (isFullRead && fullStat.size <= cacheFriendlyMaxBytes) {
    const fullIndex = readFullTranscriptIndex(fullPath, { onlyNonGeneric: fullOnlyNonGeneric });
    if (!fullIndex) return { steps, fullLoaded: false };
    const resolved = steps.map((step, idx) => {
      if (!needsFullCheck(step)) return step;
      if (Number.isInteger(step?.step_index) && fullIndex.byStepIndex.has(step.step_index)) {
        return fullIndex.byStepIndex.get(step.step_index);
      }
      const lineMatch =
        fullIndex.byLine instanceof Map
          ? fullIndex.byLine.get(idx)
          : idx < fullIndex.byLine.length
            ? fullIndex.byLine[idx]
            : null;
      return lineMatch || step;
    });
    return { steps: resolved, fullLoaded: true };
  }

  const neededStepIndices = new Set();
  for (const step of steps) {
    if (needsFullCheck(step) && Number.isInteger(step?.step_index)) {
      neededStepIndices.add(step.step_index);
    }
  }
  if (neededStepIndices.size === 0) {
    return { steps, fullLoaded: false };
  }
  const byStepIndex = lookupFullTranscriptStepsByIndices(fullPath, neededStepIndices, {
    onlyNonGeneric: fullOnlyNonGeneric,
  });
  if (!byStepIndex || byStepIndex.size === 0) {
    return { steps, fullLoaded: false };
  }
  const resolved = steps.map((step) => {
    if (!needsFullCheck(step)) return step;
    if (Number.isInteger(step?.step_index) && byStepIndex.has(step.step_index)) {
      return byStepIndex.get(step.step_index);
    }
    return step;
  });
  return { steps: resolved, fullLoaded: true };
}

function readTranscriptStepsFromRange(
  fd,
  startOffset,
  endOffset,
  { dropFirstPartialLine = false, finalizeUnterminated = true } = {},
) {
  const steps = [];
  const lineOffsets = [];
  const handleLine = (line, byteOffset) => {
    if (!line) return;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') {
        steps.push(parsed);
        lineOffsets.push(byteOffset);
      }
    } catch {
      // Skip malformed line
    }
  };
  const scanRes = scanFileLinesInRange(fd, startOffset, endOffset, handleLine, {
    dropFirstPartialLine,
    finalizeUnterminated,
  });
  if (scanRes.trailingLine) {
    handleLine(scanRes.trailingLine, scanRes.trailingLineOffset);
  }
  return {
    steps,
    lineOffsets,
    committedOffset: scanRes.committedOffset,
  };
}

export function loadTranscriptSteps({
  conversationId = '',
  overrideTranscriptPath = '',
  tailBytes = 0,
  resolveFull = true,
  allowFullFallback = undefined,
  includeFull = undefined,
  fullOnlyNonGeneric = false,
} = {}) {
  const path =
    overrideTranscriptPath && existsSync(overrideTranscriptPath)
      ? overrideTranscriptPath
      : getTranscriptPath(conversationId);
  const shouldResolveFull =
    resolveFull !== false && allowFullFallback !== false && includeFull !== false;
  const stamp = shouldResolveFull ? combinedFileStamp(path) : fileStamp(path);
  if (!stamp) {
    return { stamp: '', steps: [], fullLoaded: false, truncatedByTail: false };
  }

  let steps = [];
  let isFullRead = true;
  try {
    const fd = openSync(path, 'r');
    try {
      const st = fstatSync(fd);
      if (tailBytes > 0 && st.size > tailBytes) {
        isFullRead = false;
        const tailStart = Math.max(0, st.size - tailBytes);
        let dropFirst = false;
        if (tailStart > 0) {
          const prevByte = Buffer.allocUnsafe(1);
          const nPrev = readExactBytes(fd, prevByte, 1, tailStart - 1);
          dropFirst = nPrev !== 1 || prevByte[0] !== 0x0a;
        }
        steps = readTranscriptStepsFromRange(fd, tailStart, st.size, {
          dropFirstPartialLine: dropFirst,
          finalizeUnterminated: true,
        }).steps;
      } else {
        isFullRead = true;
        steps = readTranscriptStepsFromRange(fd, 0, st.size, {
          dropFirstPartialLine: false,
          finalizeUnterminated: true,
        }).steps;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return { stamp: '', steps: [], fullLoaded: false, truncatedByTail: false };
  }

  let fullLoaded = false;
  if (shouldResolveFull && steps.length > 0) {
    const fullRes = resolveFullStepsForLoadedLines(steps, getFullTranscriptPath(path), {
      isFullRead,
      fullOnlyNonGeneric,
    });
    steps = fullRes.steps;
    fullLoaded = fullRes.fullLoaded;
  }

  return { stamp, steps, fullLoaded, truncatedByTail: !isFullRead };
}

function unquoteArg(val) {
  if (typeof val !== 'string') return val;
  if (val.startsWith('"') && val.endsWith('"')) {
    try {
      return JSON.parse(val);
    } catch {
      return val.slice(1, -1);
    }
  }
  return val;
}

function parseMaybeJson(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return unquoteArg(val);
}

function lowerFirst(s) {
  const str = String(s || '');
  if (!str) return '';
  if (/^[A-Z][a-z]/.test(str)) {
    return str[0].toLowerCase() + str.slice(1);
  }
  return str;
}

/**
 * Formats a running command header while avoiding duplicated "Running run ..." verbs.
 */
function formatRunningCmdHeader(target) {
  const raw = String(target || '').trim();
  if (!raw) return 'Running command';
  const deduped = raw.replace(/^(?:running|run)\s+/i, '').trim() || raw;
  return `Running ${lowerFirst(deduped)}`;
}

/**
 * Resolves a trace's activeHeader from currently running tool entries,
 * falling back to trace.lastFocus when all tools have completed.
 */
function resolveTraceActiveHeader(trace) {
  const entries = Array.isArray(trace?.entries)
    ? trace.entries
    : Array.isArray(trace?.calls)
      ? trace.calls
      : [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || !entry.running) continue;
    return entry.category === 'cmd'
      ? formatRunningCmdHeader(entry.rawTarget || entry.target)
      : trace.lastFocus || entry.target || '';
  }
  return trace?.lastFocus || '';
}

function summarizeToolCall(call) {
  const name = call?.name || 'tool';
  const rawArgs = call?.args || {};
  const args = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    args[k] = unquoteArg(v);
  }

  if (name === 'update_focus') {
    return { skip: true, name, label: String(args.focus || '') };
  }
  if (name === 'enter_plan_mode' || name === 'exit_plan_mode') {
    return { skip: true, name, label: '' };
  }
  if (name === 'update_steps') {
    const stepsRaw = parseMaybeJson(rawArgs.steps);
    if (Array.isArray(stepsRaw) && stepsRaw.length > 0) {
      const stepsList = stepsRaw
        .slice(0, 12)
        .map((s) => ({
          title: String(s?.title || '').trim(),
          status: String(s?.status || 'pending'),
        }))
        .filter((s) => s.title);
      const done = stepsRaw.filter((s) => s?.status === 'done' || s?.status === 'skipped').length;
      const active = stepsRaw.find((s) => s?.status === 'in_progress');
      return {
        skip: true,
        name,
        stepsList: stepsList.length > 0 ? stepsList : null,
        stepsProgress: {
          done,
          total: stepsRaw.length,
          currentTitle: active?.title ? String(active.title) : '',
        },
      };
    }
    return { skip: true, name, label: '' };
  }

  const filePath = args.Path || args.TargetFile || args.AbsolutePath || args.DirectoryPath || '';
  const normPath = filePath ? String(filePath).replace(/\\/g, '/') : '';
  const shortFile = normPath ? basename(normPath) : '';
  const baseUri = normPath
    ? (normPath.startsWith('file://')
        ? normPath
        : `file:///${normPath.replace(/^\/+/, '')}`)
    : '';

  if (/read_file|view_file/.test(name)) {
    const range = args.StartLine ? `:${args.StartLine}-${args.EndLine || ''}` : '';
    const lineRange = args.StartLine
      ? `#L${args.StartLine}${args.EndLine ? `-${args.EndLine}` : ''}`
      : '';
    const fileUri = baseUri
      ? `${baseUri}${args.StartLine ? `#L${args.StartLine}${args.EndLine ? `-L${args.EndLine}` : ''}` : ''}`
      : '';
    const target = `${shortFile || 'file'}${range}`;
    return {
      category: 'read',
      name,
      target,
      shortFile: shortFile || 'file',
      lineRange,
      fileUri,
      label: target,
      detail: String(filePath),
    };
  }
  if (/edit_file|write_file|replace/.test(name)) {
    const target = shortFile || 'file';
    return {
      category: 'edit',
      name,
      target,
      shortFile: shortFile || 'file',
      lineRange: '',
      fileUri: baseUri,
      label: target,
      detail: String(filePath),
    };
  }
  if (/run_command/.test(name)) {
    const target = String(args.toolSummary || args.CommandLine || 'command').slice(0, 88);
    return { category: 'cmd', name, target, label: target, detail: String(args.CommandLine || '') };
  }
  if (/grep|search|find/.test(name)) {
    const target = String(args.query || args.Query || args.Pattern || shortFile || name).slice(0, 68);
    return { category: 'search', name, target, label: target, detail: target };
  }
  if (name === 'invoke_subagent') {
    const typeName = String(args.TypeName || '').trim();
    const role = String(args.Role || '').trim();
    const target = (role ? `${typeName ? `${typeName}: ` : ''}${role}` : typeName || 'subagent').slice(0, 88);
    return {
      category: 'other',
      name,
      target,
      label: target,
      detail: String(args.Prompt || '').slice(0, 160),
    };
  }
  if (name === 'send_message') {
    const recipient = String(args.Recipient || '').trim();
    const target = (recipient ? `message -> ${recipient.slice(0, 12)}` : 'send_message').slice(0, 88);
    return {
      category: 'other',
      name,
      target,
      label: target,
      detail: String(args.Message || '').slice(0, 160),
    };
  }
  if (name === 'manage_subagents') {
    const action = String(args.Action || '').trim();
    const target = (action ? `subagents: ${action}` : 'manage_subagents').slice(0, 88);
    return {
      category: 'other',
      name,
      target,
      label: target,
      detail: JSON.stringify(args).slice(0, 160),
    };
  }
  if (name === 'call_mcp_tool') {
    const target = String(args.ToolName || args.ServerName || 'MCP');
    return { category: 'mcp', name, target, label: target, detail: JSON.stringify(args.Arguments || {}).slice(0, 200) };
  }
  return { category: 'other', name, target: shortFile || name, label: shortFile || name, detail: shortFile || JSON.stringify(args).slice(0, 160) };
}

const TEXT_BLOCK_HEADER_LINE_RE = /^@\[([^\]\r\n]+)\]\s+is a \[Text Block\]:(.*)$/;
const ADDITIONAL_METADATA_TAG_RE = /<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/g;
const METADATA_BLOCK_BOUNDARY_RE =
  /^(?:@\[[^\]\r\n]+\]\s+is a \[[^\]\r\n]+\]:|\/[^\s\r\n]+\s+is a \[[^\]\r\n]+\]:|The current local time is:|The user has (?:uploaded|attached)\b)/i;

function stripMatchedSpanAt(body, start, end) {
  const before = body.slice(0, start);
  const after = body.slice(end);
  if ((before === '' || /[\s\n]$/.test(before)) && /^[ \t]+/.test(after)) {
    return before + after.replace(/^[ \t]+/, '');
  }
  if (/[ \t]+$/.test(before) && /^[ \t]+/.test(after)) {
    return before + after.replace(/^[ \t]+/, '');
  }
  if (/[ \t]+$/.test(before) && (after === '' || /^\r?\n/.test(after))) {
    return before.replace(/[ \t]+$/, '') + after;
  }
  return before + after;
}

function matchAndSplitQuotesWithCursor(rawBody, rawQuotes) {
  const normBody = String(rawBody ?? '').replace(/\r\n?/g, '\n');
  const candidates = rawQuotes.map((rq, idx) => {
    const rawLbl = String(rq?.rawLabel ?? rq?.label ?? '').trim();
    const normLbl = String(rq?.label ?? '').trim();
    return {
      idx,
      rq,
      rawToken: rawLbl ? `@[${rawLbl}]` : '',
      normToken: normLbl && normLbl !== rawLbl ? `@[${normLbl}]` : '',
    };
  });
  const consumed = new Set();
  const matched = [];
  let cursor = 0;

  for (let step = 0; step < candidates.length; step++) {
    let best = null;
    for (const c of candidates) {
      if (consumed.has(c.idx)) continue;
      let pos = c.rawToken ? normBody.indexOf(c.rawToken, cursor) : -1;
      let tokLen = c.rawToken.length;
      if (pos === -1 && c.normToken) {
        pos = normBody.indexOf(c.normToken, cursor);
        tokLen = c.normToken.length;
      }
      if (pos === -1) continue;
      if (!best || pos < best.start || (pos === best.start && c.idx < best.idx)) {
        best = { idx: c.idx, start: pos, end: pos + tokLen, rq: c.rq };
      }
    }
    if (!best) break;
    consumed.add(best.idx);
    matched.push(best);
    cursor = best.end;
  }

  const rawSegments = [];
  for (let i = 0; i < candidates.length; i++) {
    if (!consumed.has(i)) {
      const rq = candidates[i].rq;
      rawSegments.push({ type: 'quote', label: rq.label, text: rq.text });
    }
  }
  let scanCursor = 0;
  for (const m of matched) {
    const beforeText = normBody.slice(scanCursor, m.start).trim();
    if (beforeText) {
      rawSegments.push({ type: 'text', text: beforeText });
    }
    rawSegments.push({ type: 'quote', label: m.rq.label, text: m.rq.text });
    scanCursor = m.end;
  }
  const tailText = normBody.slice(scanCursor).trim();
  if (tailText) {
    rawSegments.push({ type: 'text', text: tailText });
  }

  let strippedBody = normBody;
  for (let i = matched.length - 1; i >= 0; i--) {
    strippedBody = stripMatchedSpanAt(strippedBody, matched[i].start, matched[i].end);
  }
  return {
    text: strippedBody.trim(),
    rawSegments,
  };
}

function extractAdditionalMetadataTextBlocks(metaSource) {
  const rawQuotes = [];
  if (typeof metaSource !== 'string' || !metaSource.includes('<ADDITIONAL_METADATA>')) {
    return rawQuotes;
  }
  ADDITIONAL_METADATA_TAG_RE.lastIndex = 0;
  let match;
  while ((match = ADDITIONAL_METADATA_TAG_RE.exec(metaSource)) !== null) {
    const inner = String(match[1] || '').replace(/\r\n?/g, '\n');
    const lines = inner.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const headerMatch = lines[i].match(TEXT_BLOCK_HEADER_LINE_RE);
      if (!headerMatch) continue;
      const rawLabel = headerMatch[1].trim();
      const inlineTail = headerMatch[2] || '';
      const blockLines = [];
      if (inlineTail.trim() !== '') {
        blockLines.push(inlineTail.replace(/^\s/, ''));
      }
      let j = i + 1;
      for (; j < lines.length; j++) {
        if (METADATA_BLOCK_BOUNDARY_RE.test(lines[j])) {
          break;
        }
        blockLines.push(lines[j]);
      }
      i = j - 1;
      const rawText = blockLines.join('\n').replace(/\n+$/, '');
      rawQuotes.push({
        rawLabel,
        label: rawLabel,
        text: rawText,
      });
    }
  }
  return rawQuotes;
}

function extractOuterUserRequestSpan(s) {
  const openIdx = s.indexOf('<USER_REQUEST>');
  const closeIdx = s.lastIndexOf('</USER_REQUEST>');
  if (openIdx === -1 || closeIdx <= openIdx) return null;
  return {
    inner: s.slice(openIdx + '<USER_REQUEST>'.length, closeIdx),
    outer: `${s.slice(0, openIdx)}${s.slice(closeIdx + '</USER_REQUEST>'.length)}`,
  };
}

function extractTopLevelTrailingMetadataSource(s) {
  let end = s.length;
  const blocks = [];
  while (end > 0) {
    while (end > 0 && /\s/.test(s[end - 1])) end--;
    if (end === 0) break;
    const slice = s.slice(0, end);
    let openTag = '';
    let closeTag = '';
    if (slice.endsWith('</ADDITIONAL_METADATA>')) {
      openTag = '<ADDITIONAL_METADATA>';
      closeTag = '</ADDITIONAL_METADATA>';
    } else if (slice.endsWith('</USER_SETTINGS_CHANGE>')) {
      openTag = '<USER_SETTINGS_CHANGE>';
      closeTag = '</USER_SETTINGS_CHANGE>';
    } else if (slice.endsWith('</SYSTEM_MESSAGE>')) {
      openTag = 'The following is a <SYSTEM_MESSAGE>';
      closeTag = '</SYSTEM_MESSAGE>';
    } else {
      break;
    }
    const bodyEnd = end - closeTag.length;
    const openIdx = slice.lastIndexOf(openTag, bodyEnd);
    if (openIdx === -1) break;
    if (openIdx > 0 && s[openIdx - 1] !== '\n' && s[openIdx - 1] !== '\r') {
      break;
    }
    if (openTag === '<ADDITIONAL_METADATA>') {
      blocks.unshift(s.slice(openIdx, end));
    }
    end = openIdx;
  }
  return blocks.join('\n');
}

function cleanUserContent(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw;

  // Extract outermost <USER_REQUEST> if present (prevents early-close injection)
  const reqSpan = extractOuterUserRequestSpan(s);
  if (reqSpan) {
    return stripSkillTriggerBlocks(reqSpan.inner);
  }

  // Extract agentapi [Message] content=... if present
  const msgIdx = s.indexOf('[Message]');
  if (msgIdx !== -1 && s.includes('content=')) {
    let body = s.slice(s.indexOf('content=', msgIdx) + 'content='.length);
    body = body.replace(/<\/SYSTEM_MESSAGE>[\s\S]*$/i, '').trim();
    if (body) return stripSkillTriggerBlocks(body);
  }

  // Strip system wrappers if raw text
  s = s
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/The following is a <SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .trim();
  return stripSkillTriggerBlocks(s);
}

/**
 * Extracts cleaned user text, structured quote blocks, and ordered `segments` from either a raw
 * Antigravity `transcript.jsonl` step string (with `<ADDITIONAL_METADATA>` `@[label] is a [Text Block]:`)
 * or a structured `userInput.items` array (from LS `GetCascadeTrajectory`).
 */
export function extractUserMessageWithQuotes(raw) {
  if (raw && typeof raw === 'object') {
    const itemList = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.userInput?.items)
        ? raw.userInput.items
        : Array.isArray(raw?.items)
          ? raw.items
          : null;
    if (itemList && itemList.length > 0) {
      const rawQuotes = [];
      const rawSegments = [];
      let textBuf = '';
      let lastTbRawLabel = '';
      let textBufSawLeadingSpace = false;
      const flushTextBuf = (nextTbLabel = '') => {
        if (!textBuf) {
          lastTbRawLabel = '';
          textBufSawLeadingSpace = false;
          return;
        }
        let cleaned = stripSkillTriggerBlocks(textBuf)
          .replace(/\u0000/g, '')
          .replace(/\r\n?/g, '\n')
          .trim();
        const hadLeadingSpace = textBufSawLeadingSpace;
        textBuf = '';
        textBufSawLeadingSpace = false;
        if (lastTbRawLabel && cleaned) {
          const echoTok = `@[${lastTbRawLabel}]`;
          if (cleaned === echoTok) {
            cleaned = '';
          } else if (
            !hadLeadingSpace &&
            cleaned.startsWith(echoTok) &&
            (cleaned.length === echoTok.length || /^[\s\n]/.test(cleaned.slice(echoTok.length)))
          ) {
            cleaned = cleaned.slice(echoTok.length).trim();
          }
        }
        lastTbRawLabel = '';
        if (nextTbLabel && cleaned === `@[${nextTbLabel}]`) {
          cleaned = '';
        }
        if (!cleaned) return;
        rawSegments.push({ type: 'text', text: cleaned });
      };

      for (const entry of itemList) {
        if (!entry || typeof entry !== 'object') continue;
        const tb =
          entry.item && typeof entry.item === 'object' && entry.item.textBlock
            ? entry.item.textBlock
            : entry.textBlock;
        if (tb && typeof tb === 'object') {
          const rawLabel =
            typeof tb.label === 'string' && tb.label.trim() ? tb.label.trim() : 'Quote';
          flushTextBuf(rawLabel);
          const content =
            typeof tb.content === 'string'
              ? tb.content
              : typeof tb.text === 'string'
                ? tb.text
                : '';
          rawQuotes.push({ rawLabel, label: rawLabel, text: content });
          rawSegments.push({ type: 'quote', label: rawLabel, text: content });
          lastTbRawLabel = rawLabel;
          continue;
        }
        if (typeof entry.text === 'string') {
          if (!textBuf) {
            textBufSawLeadingSpace = /^[ \t\r\n]/.test(entry.text);
          }
          textBuf += entry.text;
        }
      }
      flushTextBuf('');

      const segments = normalizeMessageSegments(rawSegments);
      const quotes = normalizeMessageQuotes(rawQuotes);
      const derived = deriveTextAndQuotesFromSegments(segments);
      return {
        text: derived.text,
        quotes,
        segments,
      };
    }
    if (typeof raw.content === 'string') {
      return extractUserMessageWithQuotes(raw.content);
    }
    return { text: '', quotes: [], segments: [] };
  }

  if (typeof raw !== 'string') return { text: '', quotes: [], segments: [] };
  const s = raw;
  const reqSpan = extractOuterUserRequestSpan(s);

  // Never scan [Message] content= wrappers for <ADDITIONAL_METADATA> quote blocks
  if (!reqSpan) {
    const msgIdx = s.indexOf('[Message]');
    if (msgIdx !== -1 && s.includes('content=')) {
      const cleaned = cleanUserContent(s).replace(/\r\n?/g, '\n').trim();
      return {
        text: cleaned,
        quotes: [],
        segments: cleaned ? [{ type: 'text', text: cleaned }] : [],
      };
    }
  }

  const metadataScanSource = reqSpan
    ? reqSpan.outer
    : extractTopLevelTrailingMetadataSource(s);
  const rawQuotes = metadataScanSource
    ? extractAdditionalMetadataTextBlocks(metadataScanSource)
    : [];
  if (rawQuotes.length === 0) {
    const cleaned = cleanUserContent(s).replace(/\r\n?/g, '\n').trim();
    return {
      text: cleaned,
      quotes: [],
      segments: cleaned ? [{ type: 'text', text: cleaned }] : [],
    };
  }

  const normalizedInput = rawQuotes.map((rq) => ({ label: rq.label, text: rq.text }));
  const quotes = normalizeMessageQuotes(normalizedInput);
  const body = cleanUserContent(s);
  const { text, rawSegments } = matchAndSplitQuotesWithCursor(body, rawQuotes);
  const segments = normalizeMessageSegments(rawSegments);
  return { text, quotes, segments };
}

const USER_UPLOADED_MEDIA_URI_RE = /(?:^|\/)\.user_uploaded\/([A-Za-z0-9._-]{1,128})$/;

function extractMediaNameFromUri(rawUri) {
  let clean = String(rawUri || '').trim();
  if (!clean) return '';
  clean = clean.split(/[?#]/)[0].replace(/\\/g, '/');
  const m = clean.match(USER_UPLOADED_MEDIA_URI_RE);
  if (!m) return '';
  const name = m[1];
  if (!name || name === '.' || name === '..' || name.includes('..')) return '';
  return name;
}

export function extractMediaAttachmentsFromStep(step) {
  const rawList = Array.isArray(step?.media)
    ? step.media
    : Array.isArray(step?.userInput?.media)
      ? step.userInput.media
      : [];
  if (rawList.length === 0) return [];
  const out = [];
  for (const m of rawList) {
    if (!m || typeof m !== 'object') continue;
    const mimeType = normalizeAttachmentMimeType(m.mimeType || m.mime_type || '');
    const rawUri = String(m.uri || m.path || '').trim();
    const mediaName = extractMediaNameFromUri(rawUri);
    const uriTail = rawUri ? rawUri.split(/[?#]/)[0].replace(/\\/g, '/').split('/').pop() || '' : '';
    const isImage = Boolean(
      mimeType
        ? mimeType.startsWith('image/')
        : /\.(?:png|jpe?g|webp|gif|heic|heif)$/i.test(mediaName || uriTail),
    );
    const fallbackExt = isImage ? 'png' : '';
    const name = sanitizeAttachmentName(
      m.description || m.name || mediaName || uriTail || (isImage ? 'image' : 'attachment'),
      fallbackExt,
    );
    out.push({
      kind: isImage ? 'image' : 'file',
      name,
      ...(mimeType ? { mimeType } : {}),
      ...(mediaName ? { mediaName } : {}),
      isImage,
    });
    if (out.length >= 16) break;
  }
  return out;
}

function extractUserTurnStepFields(step) {
  const parsedUser = extractUserMessageWithQuotes(
    Array.isArray(step?.userInput?.items) && step.userInput.items.length > 0
      ? step
      : step?.content || '',
  );
  const mediaAttachments = extractMediaAttachmentsFromStep(step);
  const workspaceFiles = [];
  const seenWsPaths = new Set();
  const cleanedSegments = [];

  for (const seg of Array.isArray(parsedUser.segments) ? parsedUser.segments : []) {
    if (!seg || typeof seg !== 'object') continue;
    if (seg.type === 'quote') {
      cleanedSegments.push(seg);
      continue;
    }
    if (seg.type === 'text') {
      const { text: strippedSegText, workspaceFiles: segWsFiles } =
        extractWorkspaceFileAttachmentsFromText(seg.text || '');
      for (const wf of segWsFiles) {
        if (wf?.path && !seenWsPaths.has(wf.path)) {
          seenWsPaths.add(wf.path);
          workspaceFiles.push(wf);
        }
      }
      let finalSegText = strippedSegText;
      if (mediaAttachments.length > 0 && finalSegText === THREAD_ATTACHMENT_MEDIA_PLACEHOLDER) {
        finalSegText = '';
      }
      if (finalSegText) {
        if (cleanedSegments.length > 0 && cleanedSegments[cleanedSegments.length - 1].type === 'text') {
          cleanedSegments[cleanedSegments.length - 1] = {
            type: 'text',
            text: `${cleanedSegments[cleanedSegments.length - 1].text}\n${finalSegText}`,
          };
        } else {
          cleanedSegments.push({ type: 'text', text: finalSegText });
        }
      }
    }
  }

  let text = deriveTextAndQuotesFromSegments(cleanedSegments).text;
  if (cleanedSegments.length === 0 && workspaceFiles.length === 0 && parsedUser.text) {
    const { text: strippedFallback, workspaceFiles: fallbackWsFiles } =
      extractWorkspaceFileAttachmentsFromText(parsedUser.text);
    for (const wf of fallbackWsFiles) {
      if (wf?.path && !seenWsPaths.has(wf.path)) {
        seenWsPaths.add(wf.path);
        workspaceFiles.push(wf);
      }
    }
    text = strippedFallback;
    if (mediaAttachments.length > 0 && text === THREAD_ATTACHMENT_MEDIA_PLACEHOLDER) {
      text = '';
    }
  }
  const hasQuotes =
    parsedUser.quotes.length > 0 || cleanedSegments.some((s) => s.type === 'quote');
  return {
    text,
    quotes: parsedUser.quotes,
    segments: hasQuotes ? cleanedSegments : [],
    attachments: [...mediaAttachments, ...workspaceFiles],
  };
}

function extractSystemMessageEnvelope(rawContent) {
  const raw = String(rawContent || '');
  const msgMatch = raw.match(/(?:^|\n|<SYSTEM_MESSAGE>)\s*\[Message\][^\r\n]*/i);
  if (!msgMatch) return null;
  const line = msgMatch[0];
  const contentTokenIdx = line.search(/\bcontent=/i);
  const headerPrefix = contentTokenIdx >= 0 ? line.slice(0, contentTokenIdx) : line;
  const senderMatch = headerPrefix.match(/\bsender=([^\s\r\n]+)/i);
  const sender = senderMatch ? senderMatch[1].trim() : '';
  const priorityMatch = headerPrefix.match(/\bpriority=([^\s\r\n]+)/i);
  const priority = priorityMatch ? priorityMatch[1].trim() : '';
  return { sender, priority, headerPrefix, line };
}

function parseBackgroundTaskMessage(rawContent, cleaned, taskSummaryById) {
  const env = extractSystemMessageEnvelope(rawContent);
  if (!env) return null;
  if (env.sender && /^(?:agentapi|user)$/i.test(env.sender)) return null;
  const taskSenderMatch = env.sender.match(/^([^\s\r\n]+?\/task-\d+)$/i);
  const canParseTaskBody = !env.sender || Boolean(taskSenderMatch) || /^system$/i.test(env.sender);
  const bodyMatch = canParseTaskBody
    ? String(cleaned || '').match(/^Task id\s+"([^"]+)"\s+finished with result:\s*([\s\S]*)$/i)
    : null;
  const stillRunningMatch =
    !bodyMatch && canParseTaskBody
      ? String(cleaned || '').match(/^Task id\s+"([^"]+)"\s+(is still running[\s\S]*)$/i)
      : null;
  if (!taskSenderMatch && !bodyMatch && !stillRunningMatch) return null;

  const taskId = (bodyMatch?.[1] || stillRunningMatch?.[1] || taskSenderMatch?.[1] || '').trim();
  const rawResult = bodyMatch
    ? bodyMatch[2]
    : stillRunningMatch
      ? stillRunningMatch[2]
      : String(cleaned || '');
  const exitMatch = rawResult.match(/Command exited with code\s+(-?\d+)/i);
  const exitCode = exitMatch ? Number(exitMatch[1]) : 0;

  const output = rawResult
    .replace(/\r\n/g, '\n')
    .replace(/\n*Log:\s*file:\/\/\/[^\s\n]+\s*$/i, '')
    .trim()
    .slice(0, 3000);

  const summary = taskSummaryById.get(taskId) || taskId.split('/').pop() || 'Background task';
  const suffix = stillRunningMatch ? ' running' : ' finished';
  return {
    taskId,
    title: `${summary}${suffix}`,
    exitCode: Number.isFinite(exitCode) ? exitCode : 0,
    output,
  };
}

const WORKER_ASSIGNMENT_TITLE_RE = /^#\s*(?:Worker Thread Assignment|子线程任务分配)\s*[:：]/;
const TASK_INSTRUCTIONS_HEADER_RE = /^##\s*(?:Task Instructions|任务指令)\s*$/m;
const COMPLETION_PROTOCOL_HEADER_RE = /^##\s*(?:Completion & Handback Protocol|完成与汇报规范)\s*$/m;

export function splitWorkerAssignment(text) {
  if (!WORKER_ASSIGNMENT_TITLE_RE.test(text)) return null;
  const taskMatch = TASK_INSTRUCTIONS_HEADER_RE.exec(text);
  if (!taskMatch) return null;

  const beforeTask = text.slice(0, taskMatch.index).trim();
  let taskBody = text.slice(taskMatch.index + taskMatch[0].length);
  const compMatch = COMPLETION_PROTOCOL_HEADER_RE.exec(taskBody);
  if (compMatch) {
    taskBody = taskBody.slice(0, compMatch.index);
  }
  return {
    taskText: taskBody.trim(),
    contextText: beforeTask,
  };
}

function cleanToolOutput(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/^(Created At|Completed At):[^\r\n]*[\r\n]+/gm, '')
    .replace(/The following is a <SYSTEM_MESSAGE>[\s\S]*$/g, '')
    .trim()
    .slice(0, 900);
}

function extractStepEndIso(step) {
  if (step?.type === 'GENERIC' && typeof step.content === 'string') {
    const m = step.content.match(/^Completed At:\s*([^\r\n]+)/m);
    if (m) {
      const ms = Date.parse(m[1].trim());
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    }
  }
  return step?.created_at || '';
}

function computeSpanSeconds(startIso, endIso, minSec = 1, maxSec = 86400) {
  const s = Date.parse(startIso || '');
  const e = Date.parse(endIso || '');
  if (!Number.isFinite(s) || !Number.isFinite(e)) return minSec;
  const diff = Math.round((e - s) / 1000);
  if (diff <= 0) return minSec;
  return Math.min(maxSec, Math.max(minSec, diff));
}

export const FINAL_SUMMARY_HEADING_RE =
  /#{2,4}\s*(?:Thread Summary|线程总结|線程總結|任务总结|任務總結|核心结论|排查结论|总结|總結)/i;
const NON_BG_TASK_TOOL_RE =
  /^(?:read_file|view_file|edit_file|write_file|replace_file_content|multi_replace_file_content|grep_search|find_by_name|list_dir|view_file_outline|view_code_item|manage_task|update_focus|update_steps|enter_plan_mode|exit_plan_mode|ask_question)$/i;
const ACTIVITY_PENDING_BG_TTL_MS = 5000;
const DEFAULT_PENDING_BG_MAX_AGE_MS = 45 * 60 * 1000;
const DEFAULT_BG_TASK_THRESHOLD_MIN = 20;
const UNKNOWN_SEND_FALLBACK_MAX_AGE_MS = 2 * 60 * 1000;

export function resolvePendingBgMaxAgeMs(bgTaskThresholdMin = 0) {
  const parsed = Number(bgTaskThresholdMin);
  const thresholdMin =
    Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_BG_TASK_THRESHOLD_MIN;
  return Math.max(DEFAULT_PENDING_BG_MAX_AGE_MS, (thresholdMin + 15) * 60 * 1000);
}
const SUBAGENT_STEP_HEADER_PREFIX_RE = /^(?:\s*(?:Created At|Completed At):[^\r\n]*[\r\n]+)*/i;
const SUBAGENT_STEP_ERROR_RE =
  /^(?:Encountered error in step execution:|Error:|Blocked:|Denied:|Failed\b|Cannot\b|Unable\b|Tool call (?:denied|rejected)|Hook\b.*\b(?:blocked|denied))/i;
const RESERVED_NON_SUBAGENT_SENDER_RE = /^(?:system|agentapi|user|none|null|true|false)$/i;

function isSubagentIdValid(rawId, conversationId = '') {
  const id = String(rawId || '').trim();
  if (!id || !/^[a-zA-Z0-9_-]{4,128}$/.test(id)) return false;
  if (conversationId && id === conversationId) return false;
  if (/\/task-\d+$/i.test(id)) return false;
  if (RESERVED_NON_SUBAGENT_SENDER_RE.test(id)) return false;
  return true;
}

function formatSubagentSummary({ typeName = '', role = '', subagentId = '' } = {}) {
  const cleanType = String(typeName || '').trim();
  const cleanRole = String(role || '').trim();
  if (cleanType && cleanRole) return `${cleanType}: ${cleanRole}`.slice(0, 88);
  if (cleanRole) return cleanRole.slice(0, 88);
  if (cleanType) return `${cleanType} subagent`.slice(0, 88);
  return subagentId ? `subagent ${String(subagentId).slice(0, 8)}` : 'subagent';
}

function stripGenericTimestampHeaders(content) {
  return String(content || '').replace(SUBAGENT_STEP_HEADER_PREFIX_RE, '').trimStart();
}

function isFailedToolGenericStep(step) {
  if (!step || step.type !== 'GENERIC') return true;
  const status = typeof step.status === 'string' ? step.status.trim().toUpperCase() : '';
  if (status && status !== 'DONE') return true;
  if (step.error) return true;
  if (typeof step.content !== 'string') return true;
  const body = stripGenericTimestampHeaders(step.content);
  if (!body || SUBAGENT_STEP_ERROR_RE.test(body)) return true;
  return false;
}

function extractBalancedJsonObject(text, startIdx) {
  if (typeof text !== 'string' || startIdx < 0 || text[startIdx] !== '{') return '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return text.slice(startIdx, i + 1);
      }
    }
  }
  return '';
}

function extractInvokeSubagentLaunch(step, call = null, conversationId = '') {
  if (call && typeof call === 'object' && call.name !== 'invoke_subagent') {
    return null;
  }
  if (isFailedToolGenericStep(step)) return null;
  if (!call && /^(?:Showing lines \d+|Command exited with code\b|Command output:)/m.test(step.content)) {
    return null;
  }
  const body = stripGenericTimestampHeaders(step.content);
  const headerMatch = body.match(/^Created the following subagent:\s*/i);
  if (!headerMatch) return null;
  const braceIdx = body.indexOf('{', headerMatch[0].length);
  if (braceIdx === -1) return null;
  const jsonSlice = extractBalancedJsonObject(body, braceIdx);
  if (!jsonSlice) return null;

  let subagentId = '';
  try {
    const parsed = JSON.parse(jsonSlice);
    if (parsed && typeof parsed === 'object' && typeof parsed.conversationId === 'string') {
      subagentId = parsed.conversationId.trim();
    }
  } catch {
    const idMatch = jsonSlice.match(/"conversationId"\s*:\s*"([^"\r\n]+)"/);
    if (idMatch?.[1]) subagentId = idMatch[1].trim();
  }
  if (!isSubagentIdValid(subagentId, conversationId)) return null;

  const typeName = call ? String(unquoteArg(call?.args?.TypeName || '') || '').trim() : '';
  const role = call ? String(unquoteArg(call?.args?.Role || '') || '').trim() : '';
  return {
    subagentId,
    typeName,
    role,
    summary: formatSubagentSummary({ typeName, role, subagentId }),
  };
}

function extractSendMessageSubagent(
  step,
  call = null,
  conversationId = '',
  knownSubagents = null,
  excludedParentIds = null,
  { allowUnknownRecipient = false } = {},
) {
  if (call && typeof call === 'object' && call.name !== 'send_message') {
    return null;
  }
  if (isFailedToolGenericStep(step)) return null;
  if (!call && /^(?:Showing lines \d+|Command exited with code\b|Command output:)/m.test(step.content)) {
    return null;
  }
  const body = stripGenericTimestampHeaders(step.content);
  const sentMatch = body.match(
    /^Message\s+(?:sent|delivered)\s+to\s+"?([a-zA-Z0-9_-]{4,128})"?\.?/i,
  );
  const isGenericDelivered = Boolean(call) && !sentMatch && /^Message\s+(?:sent|delivered)\b/i.test(body);
  if (!sentMatch && !isGenericDelivered) return null;

  const argRecipient = call ? String(unquoteArg(call?.args?.Recipient || '') || '').trim() : '';
  const targetId = (sentMatch?.[1] || argRecipient || '').trim();
  if (!isSubagentIdValid(targetId, conversationId)) return null;
  if (excludedParentIds && excludedParentIds.has(targetId)) return null;

  const msgText = call ? String(unquoteArg(call?.args?.Message || '') || '').trim() : '';
  if (/^\s*COMPLETED\s*\/\s*TASK_COMPLETED\b/i.test(msgText)) {
    if (excludedParentIds) excludedParentIds.add(targetId);
    return null;
  }

  const known = knownSubagents?.get(targetId) || null;
  if (!known && (!call || !allowUnknownRecipient)) {
    return null;
  }
  return {
    subagentId: targetId,
    typeName: known?.typeName || '',
    role: known?.role || '',
    summary: known?.summary || formatSubagentSummary({ subagentId: targetId }),
    isUnknownRecipient: !known,
  };
}

function extractManageSubagentsEvent(step, call = null, conversationId = '') {
  if (!call || call.name !== 'manage_subagents') return null;
  const action = String(unquoteArg(call?.args?.Action || '') || '').trim().toLowerCase();
  const status = typeof step?.status === 'string' ? step.status.trim().toUpperCase() : '';
  const body = typeof step?.content === 'string' ? stripGenericTimestampHeaders(step.content) : '';

  if (action === 'kill_all') {
    if (!step || (status && status !== 'DONE') || step.error || SUBAGENT_STEP_ERROR_RE.test(body)) {
      return null;
    }
    return { killAll: true, killedIds: [], listed: [] };
  }

  if (action === 'kill') {
    const rawIds = parseMaybeJson(call?.args?.ConversationIds);
    const ids = Array.isArray(rawIds)
      ? rawIds
          .map((x) => String(x || '').trim())
          .filter((id) => isSubagentIdValid(id, conversationId))
      : typeof rawIds === 'string' && isSubagentIdValid(rawIds.trim(), conversationId)
        ? [rawIds.trim()]
        : [];
    if (ids.length === 0 || !step) return null;
    const isTerminalNotRunning =
      /\b(?:not running|not active|not found|already (?:stopped|killed|dead|terminated))\b/i.test(
        body,
      );
    if (
      !isTerminalNotRunning &&
      (status === 'ERROR' || (status && status !== 'DONE') || step.error || SUBAGENT_STEP_ERROR_RE.test(body))
    ) {
      return null;
    }
    return { killAll: false, killedIds: ids, listed: [] };
  }

  if (action === 'list' && !isFailedToolGenericStep(step)) {
    const jsonMatch = body.match(/(\[[\s\S]*\])/);
    if (jsonMatch) {
      try {
        const arr = JSON.parse(jsonMatch[1]);
        if (Array.isArray(arr)) {
          const listed = arr
            .filter(
              (it) => it && typeof it === 'object' && isSubagentIdValid(it.conversationId, conversationId),
            )
            .map((it) => ({
              subagentId: String(it.conversationId).trim(),
              typeName: String(it.type || '').trim(),
              role: String(it.role || '').trim(),
              summary: formatSubagentSummary({
                typeName: it.type || '',
                role: it.role || '',
                subagentId: it.conversationId,
              }),
            }));
          return { killAll: false, killedIds: [], listed };
        }
      } catch {
        // Ignore malformed manage_subagents list payload
      }
    }
  }
  return null;
}

function parseSubagentMessageEvent(
  step,
  conversationId = '',
  {
    isFirstStep = false,
    excludedParentIds = null,
    knownSubagents = null,
    pendingIds = null,
  } = {},
) {
  if (!step || step.type !== 'SYSTEM_MESSAGE' || typeof step.content !== 'string') return null;
  const env = extractSystemMessageEnvelope(step.content);
  if (!env) return null;

  const cleaned = cleanUserContent(step.content);
  if (
    (!env.sender || /^system$/i.test(env.sender)) &&
    /^\[Notice\]\s*All your subagents and background tasks have been stopped\b/i.test(cleaned)
  ) {
    return { kind: 'notice_all_stopped' };
  }

  const hostFactsMatch =
    !env.sender || /^system$/i.test(env.sender)
      ? cleaned.match(/^\[BROWSER_HOST_FACTS\s+subagent=([^\s\]\r\n]+)\]/i)
      : null;
  if (hostFactsMatch && isSubagentIdValid(hostFactsMatch[1], conversationId)) {
    return {
      kind: 'host_facts',
      subagentId: hostFactsMatch[1].trim(),
      typeName: 'browser',
    };
  }

  const senderId = env.sender;
  if (!isSubagentIdValid(senderId, conversationId)) return null;

  if (isFirstStep && (!Number.isInteger(step.step_index) || step.step_index === 0)) {
    return { kind: 'parent_prompt', parentId: senderId };
  }
  if (excludedParentIds && excludedParentIds.has(senderId)) {
    return null;
  }
  if (knownSubagents || pendingIds) {
    const isKnownOrPending = Boolean(knownSubagents?.has(senderId) || pendingIds?.has(senderId));
    if (!isKnownOrPending) return null;
  }

  return {
    kind: 'subagent_reply',
    subagentId: senderId,
    cleaned,
  };
}

function isTruthyFlag(val) {
  return val === true || String(val || '').trim().toLowerCase() === 'true';
}

const SCHEDULE_TASK_DESC_RE = /^Task Description:\s*(?:Timer|Cron)\s*:/im;
const SCHEDULE_TIMER_DURATION_RE =
  /^Task Description:\s*Timer:\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b/im;
const SCHEDULE_DEFAULT_EXPIRE_GRACE_MS = 30_000;

function parseScheduleDurationTokenMs(amountRaw, unitRaw) {
  const num = Number(amountRaw);
  if (!Number.isFinite(num) || num < 0) return null;
  const u = String(unitRaw || '').trim().toLowerCase();
  if (u === 'ms') return Math.round(num);
  if (u.startsWith('h')) return Math.round(num * 3600 * 1000);
  if (u.startsWith('m')) return Math.round(num * 60 * 1000);
  return Math.round(num * 1000);
}

function extractScheduleTimerMeta(step, call = null) {
  const toolName = call && typeof call === 'object' ? String(call.name || '').trim() : '';
  const content = typeof step?.content === 'string' ? step.content : '';
  const isExplicitSchedule = toolName === 'schedule';
  const isInferredSchedule = !toolName && SCHEDULE_TASK_DESC_RE.test(content);
  if (!isExplicitSchedule && !isInferredSchedule) {
    return null;
  }

  if (isExplicitSchedule && content) {
    // Content sanity cross-check against parallel genericResults misalignment:
    // if the paired GENERIC output explicitly describes a non-Timer/non-Cron command or background shell,
    // treat it conservatively as a blocking bg_task rather than a passive schedule timer.
    if (/^Command running in background\b/im.test(content)) {
      return null;
    }
    const taskDescMatch = content.match(/^Task Description:\s*(.+)$/im);
    if (taskDescMatch && !/^\s*(?:Timer|Cron)\s*:/i.test(taskDescMatch[1])) {
      return null;
    }
  }

  let durationMs = null;
  let timerCondition = '';
  if (isExplicitSchedule) {
    const rawArgs = call.args || {};
    const rawDur = unquoteArg(rawArgs.DurationSeconds);
    if (rawDur !== undefined && rawDur !== null && String(rawDur).trim() !== '') {
      const parsedSec = Number(rawDur);
      if (Number.isFinite(parsedSec) && parsedSec >= 0) {
        durationMs = Math.round(parsedSec * 1000);
      }
    }
    const rawCond = String(unquoteArg(rawArgs.TimerCondition) ?? '').trim();
    if (/^any$/i.test(rawCond)) {
      timerCondition = 'any';
    } else if (/^never$/i.test(rawCond)) {
      timerCondition = 'never';
    } else if (rawCond) {
      timerCondition = rawCond;
    }
  }
  if (durationMs === null && content) {
    const m = content.match(SCHEDULE_TIMER_DURATION_RE);
    if (m) {
      durationMs = parseScheduleDurationTokenMs(m[1], m[2]);
    }
  }
  return {
    isScheduleTimer: true,
    kind: 'timer',
    durationMs,
    timerCondition,
  };
}

function extractBackgroundTaskLaunch(step, call = null, conversationId = '') {
  if (!step || step.type !== 'GENERIC' || typeof step.content !== 'string') return '';

  // Real Antigravity background task launch steps stay in status === 'RUNNING' and never contain
  // synchronous completion markers (`Completed At:`, `Command exited with code`, `Showing lines`).
  if (typeof step.status === 'string' && step.status && step.status !== 'RUNNING') {
    return '';
  }
  if (/^(?:Completed At:|Command exited with code\b|Showing lines \d+)/m.test(step.content)) {
    return '';
  }

  if (call && typeof call === 'object') {
    const toolName = String(call.name || '').trim();
    if (toolName && NON_BG_TASK_TOOL_RE.test(toolName)) {
      return '';
    }
    const rawArgs = call.args || {};
    if (
      (toolName === 'run_command' || toolName === 'schedule') &&
      isTruthyFlag(unquoteArg(rawArgs.IsDaemon))
    ) {
      return '';
    }
  }

  const m = step.content.match(/^Tool is running as a background task with task id:\s*([^\s\r\n]+)/im);
  if (!m) return '';
  const taskId = m[1].trim();
  if (!taskId || /[\\"'*?()[\]{}<>]/.test(taskId)) return '';

  // Reject quoted background task IDs belonging to a different conversation (e.g. inspecting another thread's transcript)
  if (conversationId) {
    const convTaskMatch = taskId.match(/^([a-zA-Z0-9_-]{8,128})\/task-\d+$/i);
    if (convTaskMatch && convTaskMatch[1] !== conversationId) {
      return '';
    }
  }

  return taskId;
}

function extractManageTaskTerminatedIds(step, call = null) {
  const ids = [];
  if (!step || step.type !== 'GENERIC' || typeof step.content !== 'string') return ids;

  const isManageTaskStep =
    call?.name === 'manage_task' ||
    (!call &&
      !/^(?:Showing lines \d+|Command output:)/m.test(step.content) &&
      /^(?:Task:|Task\s+"|Encountered error in step execution:\s*cannot kill task\s+")/m.test(
        step.content,
      ));
  if (!isManageTaskStep) return ids;

  const notRunningMatch = step.content.match(
    /cannot kill task\s+"([^"]+)":\s*task is not running/i,
  );
  if (notRunningMatch?.[1]) ids.push(notRunningMatch[1].trim());

  const cancelledMatch = step.content.match(/^Task\s+"([^"]+)"\s+cancelled\.?/im);
  if (cancelledMatch?.[1]) ids.push(cancelledMatch[1].trim());

  const taskLine = step.content.match(/^Task:\s*([^\s\r\n]+)/m);
  const statusLine = step.content.match(
    /^Status:\s*(DONE|COMPLETED|ERROR|FAILED|CANCELLED|KILLED|STOPPED|FINISHED)\b/im,
  );
  if (taskLine?.[1] && statusLine) {
    ids.push(taskLine[1].trim());
  }

  return ids;
}

function scanPendingBackgroundTasksDetailed(
  steps,
  maxAgeMs = DEFAULT_PENDING_BG_MAX_AGE_MS,
  {
    conversationId = '',
    clearOnFinalSummary = false,
    canceledAt = '',
    bgTasksKilledAt = '',
    nowMs = undefined,
    allowUnknownSendFallback = undefined,
  } = {},
) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { active: [], sawUnresolvedSend: false };
  }

  const pendingMap = new Map(); // taskId -> { taskId, startedAt, summary, kind, ... }
  const anyCondTimerIds = new Set(); // O(1) wakeup index: TimerCondition === 'any'
  const senderCondTimerIds = new Set(); // O(1) wakeup index: specific senderId conditions
  const knownSubagents = new Map(); // subagentId -> { typeName, role, summary }
  const excludedParentIds = new Set();
  const seenGenericStepIndices = new Set();
  const startsFromStepZero = Number.isInteger(steps[0]?.step_index) && steps[0].step_index === 0;
  const allowUnknownSend =
    typeof allowUnknownSendFallback === 'boolean' ? allowUnknownSendFallback : !startsFromStepZero;
  const cleanOwnedConvLower = String(conversationId || '').trim().toLowerCase();

  const isOwnedTaskId = (taskId) => {
    if (!conversationId) return true;
    const convTaskMatch = String(taskId || '').match(/^([a-zA-Z0-9_-]{8,128})\/task-\d+$/i);
    return !convTaskMatch || convTaskMatch[1] === conversationId;
  };

  const doesWakeSenderMatchCondition = (rawSenderId, rawCond) => {
    const sid = String(rawSenderId || '').trim().toLowerCase();
    const cond = String(rawCond || '').trim().toLowerCase();
    if (!sid || !cond || cond === 'any' || cond === 'never') return false;
    if (sid === cond) return true;
    const checkSuffixWithScope = (fullVal, shortVal) => {
      if (!fullVal.endsWith(`/${shortVal}`)) return false;
      const slashIdx = fullVal.indexOf('/');
      const parentPrefix = slashIdx >= 0 ? fullVal.slice(0, slashIdx) : '';
      if (/\/task-\d+$/i.test(fullVal)) {
        if (cleanOwnedConvLower && parentPrefix !== cleanOwnedConvLower) return false;
      } else if (!isOwnedTaskId(fullVal) || (cleanOwnedConvLower && parentPrefix.length >= 8 && parentPrefix !== cleanOwnedConvLower)) {
        return false;
      }
      return true;
    };
    if (sid.includes('/') && !cond.includes('/')) {
      return checkSuffixWithScope(sid, cond);
    }
    if (cond.includes('/') && !sid.includes('/')) {
      return checkSuffixWithScope(cond, sid);
    }
    return false;
  };

  const registerTimerWakeIndex = (taskId, timerCondition) => {
    const cleanCond = String(timerCondition || '').trim().toLowerCase();
    if (cleanCond === 'any') {
      anyCondTimerIds.add(taskId);
    } else if (cleanCond && cleanCond !== 'never') {
      senderCondTimerIds.add(taskId);
    }
  };

  const deletePendingTask = (targetId) => {
    pendingMap.delete(targetId);
    anyCondTimerIds.delete(targetId);
    senderCondTimerIds.delete(targetId);
  };

  const removeMatchingTask = (targetId) => {
    const id = String(targetId || '').trim();
    if (!id) return;
    deletePendingTask(id);
    for (const existingKey of [...pendingMap.keys()]) {
      if (existingKey.endsWith(`/${id}`) || id.endsWith(`/${existingKey}`)) {
        deletePendingTask(existingKey);
      }
    }
  };

  const clearPendingSubagents = () => {
    for (const [key, entry] of [...pendingMap.entries()]) {
      if (entry?.kind === 'subagent') {
        deletePendingTask(key);
      }
    }
  };

  const clearMatchingTimersOnWakeup = ({ anyMessage = false, senderIds = [] } = {}) => {
    if (anyMessage && anyCondTimerIds.size > 0) {
      for (const tid of anyCondTimerIds) {
        pendingMap.delete(tid);
        senderCondTimerIds.delete(tid);
      }
      anyCondTimerIds.clear();
    }
    if (senderCondTimerIds.size > 0 && senderIds.length > 0) {
      const normalizedSenders = senderIds.map((s) => String(s || '').trim()).filter(Boolean);
      if (normalizedSenders.length > 0) {
        for (const tid of [...senderCondTimerIds]) {
          const entry = pendingMap.get(tid);
          if (!entry?.isScheduleTimer) {
            senderCondTimerIds.delete(tid);
            continue;
          }
          const cond = String(entry.timerCondition || '').trim();
          if (normalizedSenders.some((sid) => doesWakeSenderMatchCondition(sid, cond))) {
            deletePendingTask(tid);
          }
        }
      }
    }
  };

  const recordKnownSubagent = (meta) => {
    if (!meta?.subagentId) return;
    const prev = knownSubagents.get(meta.subagentId);
    const typeName = meta.typeName || prev?.typeName || '';
    const role = meta.role || prev?.role || '';
    knownSubagents.set(meta.subagentId, {
      typeName,
      role,
      summary: formatSubagentSummary({ typeName, role, subagentId: meta.subagentId }),
    });
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;

    if (step.type === 'USER_INPUT') {
      if (isUserTurnBoundaryStep(step)) {
        clearMatchingTimersOnWakeup({ anyMessage: true });
      }
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length === 0) {
        if (
          clearOnFinalSummary &&
          pendingMap.size > 0 &&
          typeof step.content === 'string' &&
          FINAL_SUMMARY_HEADING_RE.test(step.content)
        ) {
          pendingMap.clear();
        }
        continue;
      }

      const genericResults = [];
      let gIdx = i + 1;
      while (
        gIdx < steps.length &&
        steps[gIdx]?.type === 'GENERIC' &&
        genericResults.length < calls.length
      ) {
        genericResults.push(steps[gIdx]);
        gIdx++;
      }

      for (let c = 0; c < calls.length; c++) {
        const call = calls[c];
        if (call?.name === 'manage_task') {
          const action = String(unquoteArg(call?.args?.Action || '')).trim().toLowerCase();
          const killedId = String(unquoteArg(call?.args?.TaskId || '')).trim();
          if (action === 'kill' && killedId) {
            removeMatchingTask(killedId);
          }
        }

        const nextStep = genericResults[c];
        if (nextStep) {
          if (Number.isInteger(nextStep.step_index)) {
            seenGenericStepIndices.add(nextStep.step_index);
          }
          for (const doneId of extractManageTaskTerminatedIds(nextStep, call)) {
            removeMatchingTask(doneId);
          }

          const manageSubEv = extractManageSubagentsEvent(nextStep, call, conversationId);
          if (manageSubEv) {
            for (const item of manageSubEv.listed) {
              recordKnownSubagent(item);
            }
            if (manageSubEv.killAll) {
              clearPendingSubagents();
            }
            for (const killedSubId of manageSubEv.killedIds) {
              removeMatchingTask(killedSubId);
            }
          }

          const taskId = extractBackgroundTaskLaunch(nextStep, call, conversationId);
          if (taskId) {
            const info = summarizeToolCall(call);
            const timerMeta = extractScheduleTimerMeta(nextStep, call);
            const summary = !info.skip && info.target ? String(info.target) : '';
            deletePendingTask(taskId);
            pendingMap.set(taskId, {
              taskId,
              startedAt: nextStep.created_at || step.created_at || '',
              summary,
              kind: timerMeta ? 'timer' : 'bg_task',
              ...(timerMeta
                ? {
                    isScheduleTimer: true,
                    durationMs: timerMeta.durationMs,
                    timerCondition: timerMeta.timerCondition,
                  }
                : {}),
            });
            if (timerMeta) {
              registerTimerWakeIndex(taskId, timerMeta.timerCondition);
            }
          }

          const invokeSubEvent = extractInvokeSubagentLaunch(nextStep, call, conversationId);
          const sendSubEvent = !invokeSubEvent
            ? extractSendMessageSubagent(
                nextStep,
                call,
                conversationId,
                knownSubagents,
                excludedParentIds,
                { allowUnknownRecipient: allowUnknownSend },
              )
            : null;
          const subEvent = invokeSubEvent || sendSubEvent;
          if (subEvent) {
            if (!subEvent.isUnknownRecipient) {
              recordKnownSubagent(subEvent);
            }
            const knownMeta = knownSubagents.get(subEvent.subagentId);
            pendingMap.set(subEvent.subagentId, {
              taskId: subEvent.subagentId,
              startedAt: nextStep.created_at || step.created_at || '',
              summary: knownMeta?.summary || subEvent.summary,
              kind: 'subagent',
              ...(subEvent.isUnknownRecipient ? { isUnknownRecipient: true } : {}),
              ...(knownMeta?.typeName ? { subagentType: knownMeta.typeName } : {}),
              ...(knownMeta?.role ? { role: knownMeta.role } : {}),
            });
          }
        }
      }
      continue;
    }

    if (step.type === 'GENERIC' && typeof step.content === 'string') {
      if (Number.isInteger(step.step_index) && seenGenericStepIndices.has(step.step_index)) {
        continue;
      }
      for (const doneId of extractManageTaskTerminatedIds(step, null)) {
        removeMatchingTask(doneId);
      }
      const taskId = extractBackgroundTaskLaunch(step, null, conversationId);
      if (taskId && !pendingMap.has(taskId)) {
        const timerMeta = extractScheduleTimerMeta(step, null);
        pendingMap.set(taskId, {
          taskId,
          startedAt: step.created_at || '',
          summary: timerMeta ? 'schedule' : '',
          kind: timerMeta ? 'timer' : 'bg_task',
          ...(timerMeta
            ? {
                isScheduleTimer: true,
                durationMs: timerMeta.durationMs,
                timerCondition: timerMeta.timerCondition,
              }
            : {}),
        });
        if (timerMeta) {
          registerTimerWakeIndex(taskId, timerMeta.timerCondition);
        }
      }
      const subEvent =
        extractInvokeSubagentLaunch(step, null, conversationId) ||
        extractSendMessageSubagent(
          step,
          null,
          conversationId,
          knownSubagents,
          excludedParentIds,
          { allowUnknownRecipient: false },
        );
      if (subEvent) {
        recordKnownSubagent(subEvent);
        const knownMeta = knownSubagents.get(subEvent.subagentId);
        pendingMap.set(subEvent.subagentId, {
          taskId: subEvent.subagentId,
          startedAt: step.created_at || '',
          summary: knownMeta?.summary || subEvent.summary,
          kind: 'subagent',
          ...(knownMeta?.typeName ? { subagentType: knownMeta.typeName } : {}),
          ...(knownMeta?.role ? { role: knownMeta.role } : {}),
        });
      }
      continue;
    }

    if (step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
      const env = extractSystemMessageEnvelope(step.content);
      if (!env) continue;
      const cleaned = cleanUserContent(step.content);
      const isInterruptedErr = /^Error:\s*The stream was interrupted/i.test(cleaned);
      const isHostFacts = /^\[BROWSER_HOST_FACTS\b/i.test(cleaned);
      const isLowPriorityNotice = /^\[Notice\]/i.test(cleaned);
      const isStillRunningMsg = /\bis still running\b/i.test(cleaned);

      if (!isInterruptedErr) {
        const senderIds = [];
        if (env.sender && !isStillRunningMsg) {
          senderIds.push(env.sender);
        }
        const canFinishTaskForWake =
          !env.sender || /\/task-\d+$/i.test(env.sender) || /^system$/i.test(env.sender);
        const finishedMatchForWake = canFinishTaskForWake
          ? cleaned.match(/^Task id\s+"([^"]+)"\s+finished with result:/i)
          : null;
        if (finishedMatchForWake?.[1]) {
          senderIds.push(finishedMatchForWake[1].trim());
        }
        const anyWake = !isHostFacts && !isLowPriorityNotice;
        clearMatchingTimersOnWakeup({ anyMessage: anyWake, senderIds });
      }

      if (env.sender && /^(?:agentapi|user)$/i.test(env.sender)) continue;

      const canFinishTask =
        !env.sender || /\/task-\d+$/i.test(env.sender) || /^system$/i.test(env.sender);
      const finishedMatch = canFinishTask
        ? cleaned.match(/^Task id\s+"([^"]+)"\s+finished with result:/i)
        : null;
      if (finishedMatch && (isOwnedTaskId(finishedMatch[1]) || pendingMap.has(finishedMatch[1]))) {
        removeMatchingTask(finishedMatch[1]);
        continue;
      }
      const subMsg = parseSubagentMessageEvent(step, conversationId, {
        isFirstStep: i === 0,
        excludedParentIds,
        knownSubagents,
        pendingIds: pendingMap,
      });
      if (subMsg?.kind === 'notice_all_stopped') {
        pendingMap.clear();
        anyCondTimerIds.clear();
        senderCondTimerIds.clear();
        continue;
      }
      if (subMsg?.kind === 'parent_prompt') {
        excludedParentIds.add(subMsg.parentId);
        continue;
      }
      if (subMsg?.kind === 'host_facts') {
        recordKnownSubagent({ subagentId: subMsg.subagentId, typeName: subMsg.typeName });
        const pendingEntry = pendingMap.get(subMsg.subagentId);
        if (pendingEntry?.isUnknownRecipient) {
          delete pendingEntry.isUnknownRecipient;
          const knownMeta = knownSubagents.get(subMsg.subagentId);
          if (knownMeta) {
            pendingEntry.summary = knownMeta.summary || pendingEntry.summary;
            if (knownMeta.typeName) pendingEntry.subagentType = knownMeta.typeName;
          }
        }
        continue;
      }
      if (subMsg?.kind === 'subagent_reply') {
        removeMatchingTask(subMsg.subagentId);
        recordKnownSubagent({ subagentId: subMsg.subagentId });
        continue;
      }
      if (!/\bis still running\b/i.test(cleaned)) {
        const senderTaskMatch = env.sender.match(/^([^\s\r\n]+?\/task-\d+)$/i);
        if (
          senderTaskMatch &&
          (isOwnedTaskId(senderTaskMatch[1]) || pendingMap.has(senderTaskMatch[1]))
        ) {
          removeMatchingTask(senderTaskMatch[1]);
        }
      }
    }
  }

  let hasUnresolvedUnknownSend = false;
  for (const entry of pendingMap.values()) {
    if (entry?.isUnknownRecipient) {
      hasUnresolvedUnknownSend = true;
      break;
    }
  }

  const cleanBgKilledAt = String(bgTasksKilledAt || '').trim();
  const cleanCanceledAt = String(canceledAt || '').trim();
  const cutoffIso =
    cleanBgKilledAt && cleanCanceledAt
      ? cleanBgKilledAt > cleanCanceledAt
        ? cleanBgKilledAt
        : cleanCanceledAt
      : cleanBgKilledAt || cleanCanceledAt;
  const cutoffMs = cutoffIso ? Date.parse(cutoffIso) : NaN;

  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const active = [];
  for (const entry of pendingMap.values()) {
    const startedMs = Date.parse(entry.startedAt || '');
    if (cutoffIso) {
      if (Number.isFinite(startedMs) && Number.isFinite(cutoffMs)) {
        if (startedMs <= cutoffMs) continue;
      } else if (!entry.startedAt) {
        continue;
      }
    }
    let entryMaxAgeMs = entry.isUnknownRecipient
      ? maxAgeMs > 0
        ? Math.min(maxAgeMs, UNKNOWN_SEND_FALLBACK_MAX_AGE_MS)
        : UNKNOWN_SEND_FALLBACK_MAX_AGE_MS
      : maxAgeMs;
    if (entry.isScheduleTimer && Number.isFinite(entry.durationMs) && entry.durationMs >= 0) {
      const timerCapMs = Math.min(
        DEFAULT_PENDING_BG_MAX_AGE_MS,
        entry.durationMs + SCHEDULE_DEFAULT_EXPIRE_GRACE_MS,
      );
      entryMaxAgeMs = entryMaxAgeMs > 0 ? Math.min(entryMaxAgeMs, timerCapMs) : timerCapMs;
    }
    if (
      Number.isFinite(startedMs) &&
      entryMaxAgeMs > 0 &&
      effectiveNowMs - startedMs > entryMaxAgeMs
    ) {
      continue;
    }
    active.push(entry);
  }
  return { active, sawUnresolvedSend: hasUnresolvedUnknownSend };
}

export function scanPendingBackgroundTasks(
  steps,
  maxAgeMs = DEFAULT_PENDING_BG_MAX_AGE_MS,
  options = {},
) {
  return scanPendingBackgroundTasksDetailed(steps, maxAgeMs, options).active;
}

/**
 * Deduplicates and appends optimistic `pendingUserMessages` not yet persisted into
 * transcript/events timelines, supporting structured quotes, interleaved `segments`,
 * Markdown fail-open/`agentapi` fallbacks, and mixed attachments.
 */
function parseStepIndexFromUserItemId(id) {
  if (typeof id !== 'string' || !id) return null;
  const m = /^step-(\d+)$/.exec(id);
  return m ? Number(m[1]) : null;
}

function isUserEntryEligibleForPending(entry, pm, pmBaselineIdx, pmSentAtMs) {
  if (!entry || entry.consumed) return false;
  if (pmBaselineIdx !== null) {
    if (entry.stepIndex !== null) {
      return entry.stepIndex > pmBaselineIdx;
    }
    if (Number.isFinite(entry.createdAtMs) && Number.isFinite(pmSentAtMs)) {
      return entry.createdAtMs >= pmSentAtMs - 5000;
    }
    return pmBaselineIdx < 0;
  }
  if (pm?.enforceSentAtBaseline === true) {
    if (Number.isFinite(entry.createdAtMs) && Number.isFinite(pmSentAtMs)) {
      return entry.createdAtMs >= pmSentAtMs - 5000;
    }
  }
  return true;
}

export function mergePendingUserMessages(
  baseItems,
  pendingUserMessages = [],
  { sanitizeTextFn = null, consumedStepIndices = null, onMatch = null } = {},
) {
  const merged = Array.isArray(baseItems) ? [...baseItems] : [];
  if (!Array.isArray(pendingUserMessages) || pendingUserMessages.length === 0) {
    return merged;
  }

  const userEntries = [];
  for (const it of merged) {
    if (it?.kind !== 'user') continue;
    const stepIndex = parseStepIndexFromUserItemId(it.id);
    const createdAtMs = it.createdAt ? Date.parse(String(it.createdAt)) : NaN;
    const legacyKey = buildUserMessageDedupKey(it.text, it.quotes, it.attachments);
    const itHasSegQuotes =
      Array.isArray(it.segments) && it.segments.some((s) => s?.type === 'quote');
    const segKey = itHasSegQuotes
      ? buildUserMessageDedupKey(it.text, it.quotes, it.attachments, it.segments)
      : '';
    const flatSegKeys = itHasSegQuotes
      ? new Set(buildUserMessageFlatPlaceholderKeys(it.segments, it.quotes, it.attachments))
      : null;
    const itHasQuotes = (Array.isArray(it.quotes) && it.quotes.length > 0) || itHasSegQuotes;
    let plainText = '';
    let collapsedText = '';
    if (!itHasQuotes) {
      const plain = String(it.text ?? '').replace(/\r\n?/g, '\n').trim();
      if (plain && (!Array.isArray(it.attachments) || it.attachments.length === 0)) {
        plainText = plain;
        collapsedText = plain.replace(/\s+/g, ' ');
      }
    }
    const alreadyConsumed = Boolean(
      stepIndex !== null &&
        consumedStepIndices &&
        typeof consumedStepIndices.has === 'function' &&
        consumedStepIndices.has(stepIndex),
    );
    userEntries.push({
      item: it,
      stepIndex,
      createdAtMs,
      legacyKey,
      segKey,
      flatSegKeys,
      plainText,
      collapsedText,
      consumed: alreadyConsumed,
    });
  }

  for (const pm of pendingUserMessages) {
    if (!pm || typeof pm !== 'object') continue;
    const pmText =
      typeof sanitizeTextFn === 'function' ? sanitizeTextFn(pm.text || '') : String(pm.text ?? '');
    const pmQuotes = normalizeMessageQuotes(pm.quotes);
    const pmSegments = normalizeMessageSegments(pm.segments);
    const pmHasSegQuotes = pmSegments.some((s) => s.type === 'quote');
    const pmAttachments = normalizeThreadAttachmentMetadata(pm.attachments);
    if (!pmText.trim() && pmQuotes.length === 0 && !pmHasSegQuotes && pmAttachments.length === 0) {
      continue;
    }

    const pmBaselineIdx = Number.isInteger(pm.baselineUserIdx)
      ? pm.baselineUserIdx
      : Number.isInteger(pm.baselineStepIndex)
        ? pm.baselineStepIndex
        : null;
    const pmSentAtMs = Number.isFinite(Number(pm.sentAtMs))
      ? Number(pm.sentAtMs)
      : pm.createdAt
        ? Date.parse(String(pm.createdAt))
        : NaN;

    let matchedEntry = null;
    if (pmHasSegQuotes) {
      const pmSegKey = buildUserMessageDedupKey(pmText, pmQuotes, pmAttachments, pmSegments);
      const pmFlatKeys = buildUserMessageFlatPlaceholderKeys(
        pmSegments,
        pmQuotes,
        pmAttachments,
      );
      for (const entry of userEntries) {
        if (!isUserEntryEligibleForPending(entry, pm, pmBaselineIdx, pmSentAtMs)) continue;
        if (entry.segKey && entry.segKey === pmSegKey) {
          matchedEntry = entry;
          break;
        }
        if (entry.flatSegKeys && pmFlatKeys.some((fk) => entry.flatSegKeys.has(fk))) {
          matchedEntry = entry;
          break;
        }
      }
    } else {
      const pmKey = buildUserMessageDedupKey(pmText, pmQuotes, pmAttachments);
      for (const entry of userEntries) {
        if (!isUserEntryEligibleForPending(entry, pm, pmBaselineIdx, pmSentAtMs)) continue;
        if (entry.legacyKey === pmKey) {
          matchedEntry = entry;
          break;
        }
      }
    }

    if (!matchedEntry && (pmHasSegQuotes || pmQuotes.length > 0)) {
      const fallbackCandidates = [];
      if (pmHasSegQuotes) {
        const segMd = formatSegmentsAsMarkdown(pmSegments).trim();
        if (segMd) fallbackCandidates.push(segMd);
      }
      if (pmQuotes.length > 0) {
        const quoteMd = formatQuotesAsMarkdown(pmQuotes, pmText).trim();
        if (quoteMd && !fallbackCandidates.includes(quoteMd)) {
          fallbackCandidates.push(quoteMd);
        }
      }
      const wsOnly =
        pmAttachments.length > 0 && pmAttachments.every((a) => a.kind === 'workspace_file');
      const wsPrefix = wsOnly ? formatWorkspaceFileAttachmentsBlock(pmAttachments) : '';

      const fallbackAttKeys =
        pmAttachments.length > 0
          ? fallbackCandidates.map((md) => buildUserMessageDedupKey(md, [], pmAttachments))
          : [];
      const fallbackWsCollapsed =
        pmAttachments.length > 0 && wsPrefix
          ? fallbackCandidates.map((md) => `${wsPrefix} ${md}`.replace(/\r?\n/g, ' ').replace(/\s+/g, ' '))
          : [];
      const fallbackCollapsed =
        pmAttachments.length === 0
          ? fallbackCandidates.map((md) => md.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ')).filter(Boolean)
          : [];

      for (const entry of userEntries) {
        if (!isUserEntryEligibleForPending(entry, pm, pmBaselineIdx, pmSentAtMs)) continue;
        if (pmAttachments.length > 0) {
          if (fallbackAttKeys.includes(entry.legacyKey)) {
            matchedEntry = entry;
            break;
          }
          if (entry.collapsedText && fallbackWsCollapsed.includes(entry.collapsedText)) {
            matchedEntry = entry;
            break;
          }
        } else {
          if (entry.plainText && fallbackCandidates.includes(entry.plainText)) {
            matchedEntry = entry;
            break;
          }
          if (entry.collapsedText && fallbackCollapsed.includes(entry.collapsedText)) {
            matchedEntry = entry;
            break;
          }
        }
      }
    }

    if (matchedEntry) {
      matchedEntry.consumed = true;
      if (typeof onMatch === 'function') {
        try {
          onMatch(pm, matchedEntry);
        } catch {
          // Ignore callback errors
        }
      }
      continue;
    }

    const hasOutQuotes = pmQuotes.length > 0 || pmHasSegQuotes;
    const outSegments = hasOutQuotes
      ? pmHasSegQuotes
        ? pmSegments
        : [
            ...pmQuotes.map((q) => ({ type: 'quote', label: q.label, text: q.text })),
            ...(pmText.trim() ? [{ type: 'text', text: pmText.trim() }] : []),
          ]
      : [];
    merged.push({
      id: pm.id || `pending-${pm.createdAt}`,
      kind: 'user',
      text: pmText,
      ...(pmQuotes.length > 0 ? { quotes: pmQuotes } : {}),
      ...(outSegments.length > 0 ? { segments: outSegments } : {}),
      ...(pmAttachments.length > 0 ? { attachments: pmAttachments } : {}),
      pending: true,
      createdAt: pm.createdAt || '',
    });
  }

  return merged;
}

export function buildPendingUserMessagesStampPart(pendingUserMessages = []) {
  if (!Array.isArray(pendingUserMessages) || pendingUserMessages.length === 0) return '0';
  return `${pendingUserMessages.length}:${pendingUserMessages
    .map(
      (pm) =>
        `${pm?.id || pm?.createdAt || ''}:${Array.isArray(pm?.quotes) ? pm.quotes.length : 0}:${Array.isArray(pm?.segments) ? pm.segments.length : 0}:${Array.isArray(pm?.attachments) ? pm.attachments.length : 0}`,
    )
    .join(',')}`;
}

const LARGE_TIMELINE_TAIL_THRESHOLD_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMELINE_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_EXPANDED_TIMELINE_TAIL_BYTES = 16 * 1024 * 1024;

function runTimelineStepLoop({
  conversationId,
  lines,
  lineOffsets = [],
  cleanBgKilledAt = '',
  killedMs = NaN,
  baseStepCount = 0,
  windowStartOffset = 0,
  truncatedByTail = false,
  initialState = null,
  nowMs = undefined,
}) {
  const items = initialState?.items ? [...initialState.items] : [];
  const taskSummaryById = initialState?.taskSummaryEntries
    ? new Map(initialState.taskSummaryEntries)
    : new Map();
  const toolEntryByBgTaskId = new Map(); // id -> Set<toolEntry>
  const pendingBgTaskIds = new Set();
  const bgTaskKindById = new Map();
  const timerCondById = new Map();
  const timerDeadlineById = new Map();
  const anyCondTimerIds = new Set();
  const senderCondTimerIds = new Set();
  const knownSubagents = initialState?.knownSubagentEntries
    ? new Map(initialState.knownSubagentEntries)
    : new Map();
  const excludedParentIds = initialState?.excludedParentIds
    ? new Set(initialState.excludedParentIds)
    : new Set();
  const cleanOwnedConvLower = String(conversationId || '').trim().toLowerCase();
  let activeActivity = initialState?.activeActivity || '';
  let checkpoint = null;

  const isTimelineOwnedTaskId = (taskId) => {
    if (!conversationId) return true;
    const convTaskMatch = String(taskId || '').match(/^([a-zA-Z0-9_-]{8,128})\/task-\d+$/i);
    return !convTaskMatch || convTaskMatch[1] === conversationId;
  };

  const doesTimelineWakeSenderMatch = (rawSenderId, rawCond) => {
    const sid = String(rawSenderId || '').trim().toLowerCase();
    const cond = String(rawCond || '').trim().toLowerCase();
    if (!sid || !cond || cond === 'any' || cond === 'never') return false;
    if (sid === cond) return true;
    const checkSuffixWithScope = (fullVal, shortVal) => {
      if (!fullVal.endsWith(`/${shortVal}`)) return false;
      const slashIdx = fullVal.indexOf('/');
      const parentPrefix = slashIdx >= 0 ? fullVal.slice(0, slashIdx) : '';
      if (/\/task-\d+$/i.test(fullVal)) {
        if (cleanOwnedConvLower && parentPrefix !== cleanOwnedConvLower) return false;
      } else if (!isTimelineOwnedTaskId(fullVal) || (cleanOwnedConvLower && parentPrefix.length >= 8 && parentPrefix !== cleanOwnedConvLower)) {
        return false;
      }
      return true;
    };
    if (sid.includes('/') && !cond.includes('/')) {
      return checkSuffixWithScope(sid, cond);
    }
    if (cond.includes('/') && !sid.includes('/')) {
      return checkSuffixWithScope(cond, sid);
    }
    return false;
  };

  const registerTimelineTimerWakeIndex = (taskId, timerCondition) => {
    const cleanCond = String(timerCondition || '').trim().toLowerCase();
    if (cleanCond === 'any') {
      anyCondTimerIds.add(taskId);
    } else if (cleanCond && cleanCond !== 'never') {
      senderCondTimerIds.add(taskId);
    }
  };

      const addTimelinePendingToolEntry = (targetId, entry) => {
        if (!targetId || !entry) return;
        let entries = toolEntryByBgTaskId.get(targetId);
        if (!entries) {
          entries = new Set();
          toolEntryByBgTaskId.set(targetId, entries);
        }
        entries.add(entry);
      };

      const markTimelinePendingDone = (targetId) => {
        pendingBgTaskIds.delete(targetId);
        timerCondById.delete(targetId);
        timerDeadlineById.delete(targetId);
        anyCondTimerIds.delete(targetId);
        senderCondTimerIds.delete(targetId);
        const entries = toolEntryByBgTaskId.get(targetId);
        if (entries) {
          for (const launchedEntry of entries) {
            launchedEntry.running = false;
            launchedEntry.done = true;
          }
        }
      };

      const settleTimelineTimersOnWakeup = ({ anyMessage = false, senderIds = [] } = {}) => {
        if (anyMessage && anyCondTimerIds.size > 0) {
          for (const tid of [...anyCondTimerIds]) {
            markTimelinePendingDone(tid);
          }
        }
        if (senderCondTimerIds.size > 0 && senderIds.length > 0) {
          const normalizedSenders = senderIds.map((s) => String(s || '').trim()).filter(Boolean);
          if (normalizedSenders.length > 0) {
            for (const tid of [...senderCondTimerIds]) {
              if (bgTaskKindById.get(tid) !== 'timer') {
                senderCondTimerIds.delete(tid);
                continue;
              }
              const cond = String(timerCondById.get(tid) || '').trim();
              if (normalizedSenders.some((sid) => doesTimelineWakeSenderMatch(sid, cond))) {
                markTimelinePendingDone(tid);
              }
            }
          }
        }
      };

      const recordTimelineKnownSubagent = (meta) => {
        if (!meta?.subagentId) return;
        const prev = knownSubagents.get(meta.subagentId);
        const typeName = meta.typeName || prev?.typeName || '';
        const role = meta.role || prev?.role || '';
        knownSubagents.set(meta.subagentId, {
          typeName,
          role,
          summary: formatSubagentSummary({ typeName, role, subagentId: meta.subagentId }),
        });
      };

      let openTrace = null;
      let turnStepsCard = null;
      let turnStartIdx = initialState ? initialState.turnStartIdx : 0;
      let lastStandaloneAssistantInTurn = null;
      let justSawTaskResult = false;
      let pendingStartAnchorIso = '';
      let prevStepIso = initialState ? initialState.prevStepIso : '';

      const captureTimelineCheckpoint = (localIdx) => ({
        localIdx,
        offset: lineOffsets[localIdx],
        itemsLen: items.length,
        prevStepIso,
        activeActivity,
        stepsBeforeCount: baseStepCount + localIdx,
        turnStartIdx,
        taskSummaryEntries: [...taskSummaryById.entries()],
        knownSubagentEntries: [...knownSubagents.entries()],
        excludedParentIds: [...excludedParentIds],
      });

      const ensureOpenTrace = (stepIndex, stepCreatedAt) => {
        if (!openTrace) {
          const startedAt = pendingStartAnchorIso || stepCreatedAt || '';
          pendingStartAnchorIso = '';
          openTrace = {
            id: `trace-${stepIndex}`,
            kind: 'trace',
            startedAt,
            endedAt: stepCreatedAt || startedAt,
            durationSec: 1,
            activeHeader: '',
            lastFocus: '',
            entries: [],
            thinking: '',
            firstPostTaskNote: null,
            lastProgressNote: null,
            createdAt: startedAt || stepCreatedAt || '',
          };
        }
        return openTrace;
      };

      const flushTrace = (reason = 'other') => {
        if (!openTrace) return;
        const trace = openTrace;
        openTrace = null;

        // Determine if a milestone note should be promoted right above this trace
        let promotedNote = null;
        if (trace.firstPostTaskNote) {
          promotedNote = trace.firstPostTaskNote;
        } else if ((reason === 'tail' || reason === 'task_result') && trace.lastProgressNote) {
          promotedNote = trace.lastProgressNote;
        }

        if (promotedNote) {
          trace.entries = trace.entries.filter(
            (e) => !(e.kind === 'note' && e.stepId === promotedNote.id),
          );
          items.push({
            id: promotedNote.id,
            kind: 'assistant',
            text: promotedNote.text,
            isMilestone: true,
            isProgress: false,
            isFinalReply: false,
            showFooter: false,
            model: promotedNote.model || '',
            createdAt: promotedNote.createdAt || '',
          });
        }

        if (trace.entries.length > 0 || trace.thinking) {
          trace.durationSec = computeSpanSeconds(trace.startedAt, trace.endedAt, 1, 86400);
          trace.activeHeader = resolveTraceActiveHeader(trace);
          delete trace.firstPostTaskNote;
          delete trace.lastProgressNote;
          items.push(trace);
        }
      };

      const finalizeUserTurn = (isEndOfTranscript = false) => {
        flushTrace(isEndOfTranscript ? 'tail' : 'user');
        if (turnStepsCard && Array.isArray(turnStepsCard.steps) && turnStepsCard.steps.length > 0) {
          const lastIdx = items.length - 1;
          if (
            lastIdx >= turnStartIdx &&
            ((items[lastIdx].kind === 'assistant' && !items[lastIdx].isMilestone) ||
              items[lastIdx].kind === 'trace')
          ) {
            items.splice(lastIdx, 0, turnStepsCard);
          } else {
            items.push(turnStepsCard);
          }
        }
        turnStepsCard = null;
        lastStandaloneAssistantInTurn = null;
        justSawTaskResult = false;
      };

      for (let i = 0; i < lines.length; i++) {
        const step = lines[i];
        if (!step || typeof step !== 'object') continue;
        const createdAt = step.created_at || '';

        if (
          step.type === 'USER_INPUT' ||
          (step.type === 'SYSTEM_MESSAGE' && String(step.content || '').includes('[Message]'))
        ) {
          if (/^Error: The stream was interrupted/i.test(step.content || '')) continue;
          let cleaned = '';
          let quotes = [];
          let segments = [];
          let attachments = [];
          if (step.type === 'USER_INPUT') {
            const parsedUser = extractUserTurnStepFields(step);
            cleaned = parsedUser.text;
            quotes = parsedUser.quotes;
            segments = parsedUser.segments;
            attachments = parsedUser.attachments;
          } else {
            const rawCleaned = cleanUserContent(step.content || '');
            const wsExtracted = extractWorkspaceFileAttachmentsFromText(rawCleaned);
            cleaned = wsExtracted.text;
            attachments = wsExtracted.workspaceFiles;
          }
          if (
            (!cleaned && quotes.length === 0 && segments.length === 0 && attachments.length === 0) ||
            cleaned.startsWith('[Project Coordinator Standing Protocol') ||
            cleaned.startsWith('[APT Update]') ||
            cleaned.startsWith('[Project Threads Update]')
          ) {
            continue;
          }

          if (cleaned.startsWith('[THREAD_COMPLETION_SYNC]')) {
            settleTimelineTimersOnWakeup({ anyMessage: true });
            finalizeUserTurn(false);
            if (
              pendingBgTaskIds.size === 0 &&
              !openTrace &&
              !turnStepsCard &&
              Array.isArray(lineOffsets) &&
              lineOffsets[i] > windowStartOffset
            ) {
              checkpoint = captureTimelineCheckpoint(i);
            }
            const tidMatch = cleaned.match(/`((?:thr|pt)-[a-z0-9_-]+|#\d+)`/i);
            const titleMatch = cleaned.match(/\*\*(?:Task Title|任务标题)\*\*:\s*([^\r\n]+)/i);
            const bannerTitle =
              tidMatch && titleMatch
                ? `[${tidMatch[1]} Completed] ${titleMatch[1].trim()}`
                : tidMatch
                  ? `[${tidMatch[1]} Completed]`
                  : 'Thread completion synced';
            items.push({
              id: `step-${step.step_index}`,
              kind: 'task_result',
              taskId: tidMatch ? tidMatch[1] : '',
              title: bannerTitle,
              exitCode: 0,
              output: cleaned.slice(0, 3000),
              createdAt,
            });
            turnStartIdx = items.length;
            pendingStartAnchorIso = createdAt;
            prevStepIso = createdAt;
            activeActivity = '正在思考…';
            continue;
          }

          // Check if this SYSTEM_MESSAGE [Message] is an async background task completion/notification
          if (step.type === 'SYSTEM_MESSAGE') {
            const sysEnv = extractSystemMessageEnvelope(step.content || '');
            const isHostFactsLine = /^\[BROWSER_HOST_FACTS\b/i.test(cleaned);
            const isNoticeLine = /^\[Notice\]/i.test(cleaned);
            const isStillRunningLine = /\bis still running\b/i.test(cleaned);
            if (sysEnv && !isHostFactsLine && !isNoticeLine) {
              const wakeSenders = sysEnv.sender && !isStillRunningLine ? [sysEnv.sender] : [];
              const bgTaskFromLine = parseBackgroundTaskMessage(step.content || '', cleaned, taskSummaryById);
              if (bgTaskFromLine?.taskId && !isStillRunningLine) {
                wakeSenders.push(bgTaskFromLine.taskId);
              }
              settleTimelineTimersOnWakeup({ anyMessage: true, senderIds: wakeSenders });
            }
            const bgTask = parseBackgroundTaskMessage(step.content || '', cleaned, taskSummaryById);
            if (bgTask) {
              if (lastStandaloneAssistantInTurn) {
                lastStandaloneAssistantInTurn.showFooter = false;
                lastStandaloneAssistantInTurn.isFinalReply = false;
              }
              if (bgTask.taskId) {
                markTimelinePendingDone(bgTask.taskId);
              }
              flushTrace('task_result');
              items.push({
                id: `step-${step.step_index}`,
                kind: 'task_result',
                taskId: bgTask.taskId,
                title: bgTask.title,
                exitCode: bgTask.exitCode,
                output: bgTask.output,
                createdAt,
              });
              justSawTaskResult = true;
              pendingStartAnchorIso = createdAt;
              prevStepIso = createdAt;
              activeActivity = '正在思考…';
              continue;
            }
            const subMsg = parseSubagentMessageEvent(step, conversationId, {
              isFirstStep: !truncatedByTail && baseStepCount + i === 0,
              excludedParentIds,
              knownSubagents,
              pendingIds: pendingBgTaskIds,
            });
            if (subMsg?.kind === 'notice_all_stopped') {
              for (const pid of [...pendingBgTaskIds]) {
                markTimelinePendingDone(pid);
              }
              continue;
            }
            if (subMsg?.kind === 'parent_prompt') {
              excludedParentIds.add(subMsg.parentId);
            } else if (subMsg?.kind === 'host_facts') {
              recordTimelineKnownSubagent({
                subagentId: subMsg.subagentId,
                typeName: subMsg.typeName,
              });
              continue;
            } else if (subMsg?.kind === 'subagent_reply') {
              if (lastStandaloneAssistantInTurn) {
                lastStandaloneAssistantInTurn.showFooter = false;
                lastStandaloneAssistantInTurn.isFinalReply = false;
              }
              markTimelinePendingDone(subMsg.subagentId);
              recordTimelineKnownSubagent({ subagentId: subMsg.subagentId });
              const knownMeta = knownSubagents.get(subMsg.subagentId);
              const subTitle = `${knownMeta?.summary || formatSubagentSummary({ subagentId: subMsg.subagentId })} replied`;
              flushTrace('task_result');
              items.push({
                id: `step-${step.step_index}`,
                kind: 'task_result',
                taskId: subMsg.subagentId,
                title: subTitle,
                exitCode: 0,
                output: subMsg.cleaned.slice(0, 3000),
                createdAt,
              });
              justSawTaskResult = true;
              pendingStartAnchorIso = createdAt;
              prevStepIso = createdAt;
              activeActivity = '正在思考…';
              continue;
            }
          }

          // Genuine human / coordinator message starts a new user turn.
          // Mirror scanPendingBackgroundTasksDetailed: SYSTEM_MESSAGE without a valid [Message] envelope does not wake timers.
          if (step.type === 'USER_INPUT' && isUserTurnBoundaryStep(step)) {
            settleTimelineTimersOnWakeup({ anyMessage: true });
          }
          finalizeUserTurn(false);
          if (
            pendingBgTaskIds.size === 0 &&
            !openTrace &&
            !turnStepsCard &&
            Array.isArray(lineOffsets) &&
            lineOffsets[i] > windowStartOffset
          ) {
            checkpoint = captureTimelineCheckpoint(i);
          }

          if (items.length === 0 && cleaned) {
            const assignment = splitWorkerAssignment(cleaned);
            if (assignment) {
              items.push({
                id: `step-${step.step_index}`,
                kind: 'task_brief',
                taskText: assignment.taskText,
                contextText: assignment.contextText,
                createdAt,
              });
              turnStartIdx = items.length;
              pendingStartAnchorIso = createdAt;
              prevStepIso = createdAt;
              continue;
            }
          }

          items.push({
            id: `step-${step.step_index}`,
            kind: 'user',
            text: cleaned,
            ...(quotes.length > 0 ? { quotes } : {}),
            ...(segments.length > 0 ? { segments } : {}),
            ...(attachments.length > 0 ? { attachments } : {}),
            createdAt,
          });
          turnStartIdx = items.length;
          pendingStartAnchorIso = createdAt;
          prevStepIso = createdAt;
          activeActivity = '正在思考…';
          continue;
        }

        if (step.type === 'PLANNER_RESPONSE') {
          if (lastStandaloneAssistantInTurn) {
            lastStandaloneAssistantInTurn.showFooter = false;
            lastStandaloneAssistantInTurn.isFinalReply = false;
          }

          const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
          const content = typeof step.content === 'string' ? step.content.trim() : '';
          const thinking = typeof step.thinking === 'string' ? step.thinking.trim() : '';

          if (calls.length > 0) {
            const trace = ensureOpenTrace(step.step_index, createdAt);
            if (createdAt) trace.endedAt = createdAt;

            // Collect consecutive GENERIC result steps immediately following this PLANNER_RESPONSE
            const genericResults = [];
            let gIdx = i + 1;
            while (
              gIdx < lines.length &&
              lines[gIdx]?.type === 'GENERIC' &&
              genericResults.length < calls.length
            ) {
              genericResults.push(lines[gIdx]);
              gIdx++;
            }
            const isAtTranscriptTail = gIdx >= lines.length;

            if (thinking) {
              const firstGenericIso = genericResults[0]?.created_at || '';
              const thoughtSec =
                firstGenericIso && Date.parse(firstGenericIso) > Date.parse(createdAt || '')
                  ? computeSpanSeconds(createdAt, firstGenericIso, 1, 180)
                  : computeSpanSeconds(prevStepIso || createdAt, createdAt, 1, 180);
              trace.entries.push({
                kind: 'thought',
                durationSec: thoughtSec,
                text: thinking.slice(0, 1200),
              });
              if (!trace.thinking) {
                trace.thinking = thinking.slice(0, 400);
              }
            }

            if (content) {
              const noteObj = {
                id: `step-${step.step_index}-note`,
                text: content,
                model: step.model || '',
                createdAt,
              };
              if (justSawTaskResult && !trace.firstPostTaskNote) {
                trace.firstPostTaskNote = noteObj;
              }
              trace.lastProgressNote = noteObj;
              trace.entries.push({
                kind: 'note',
                stepId: noteObj.id,
                text: content,
              });
            }
            justSawTaskResult = false;

            for (let c = 0; c < calls.length; c++) {
              const nextStep = genericResults[c] || null;
              if (nextStep) {
                const gEnd = extractStepEndIso(nextStep);
                if (gEnd) trace.endedAt = gEnd;
              }

              const info = summarizeToolCall(calls[c]);
              if (info.skip) {
                if (calls[c]?.name === 'update_focus' && info.label) {
                  trace.lastFocus = String(info.label);
                  trace.activeHeader = trace.lastFocus;
                  activeActivity = trace.lastFocus;
                } else if (calls[c]?.name === 'update_steps' && info.stepsList) {
                  turnStepsCard = {
                    id: `steps-${step.step_index}`,
                    kind: 'steps_card',
                    steps: info.stepsList,
                    createdAt,
                  };
                }
                continue;
              }

              if (calls[c]?.name === 'manage_task') {
                const action = String(unquoteArg(calls[c]?.args?.Action || '')).trim().toLowerCase();
                const killedId = String(unquoteArg(calls[c]?.args?.TaskId || '')).trim();
                const clearIds = [...extractManageTaskTerminatedIds(nextStep, calls[c])];
                if (action === 'kill' && killedId) clearIds.push(killedId);
                for (const cid of clearIds) {
                  for (const existing of [...pendingBgTaskIds]) {
                    if (existing === cid || existing.endsWith(`/${cid}`) || cid.endsWith(`/${existing}`)) {
                      markTimelinePendingDone(existing);
                    }
                  }
                }
              }

              const manageSubEv = extractManageSubagentsEvent(nextStep, calls[c], conversationId);
              if (manageSubEv) {
                for (const item of manageSubEv.listed) {
                  recordTimelineKnownSubagent(item);
                }
                if (manageSubEv.killAll) {
                  for (const existing of [...pendingBgTaskIds]) {
                    if (bgTaskKindById.get(existing) === 'subagent') {
                      markTimelinePendingDone(existing);
                    }
                  }
                }
                for (const killedSubId of manageSubEv.killedIds) {
                  if (pendingBgTaskIds.has(killedSubId)) {
                    markTimelinePendingDone(killedSubId);
                  }
                }
              }

              const bgTaskId = extractBackgroundTaskLaunch(nextStep, calls[c], conversationId);
              const timerMeta = bgTaskId ? extractScheduleTimerMeta(nextStep, calls[c]) : null;
              const subEvent =
                !bgTaskId &&
                (extractInvokeSubagentLaunch(nextStep, calls[c], conversationId) ||
                  extractSendMessageSubagent(
                    nextStep,
                    calls[c],
                    conversationId,
                    knownSubagents,
                    excludedParentIds,
                    { allowUnknownRecipient: false },
                  ));
              if (subEvent) {
                recordTimelineKnownSubagent(subEvent);
              }
              const launchedTaskId = bgTaskId || subEvent?.subagentId || '';
              let bgKilledByWatermark = false;
              if (launchedTaskId) {
                const launchIso = nextStep?.created_at || createdAt || '';
                const launchMs = Date.parse(launchIso);
                if (cleanBgKilledAt) {
                  if (Number.isFinite(launchMs) && Number.isFinite(killedMs)) {
                    bgKilledByWatermark = launchMs <= killedMs;
                  } else if (!launchIso) {
                    bgKilledByWatermark = true;
                  }
                }
                if (!bgKilledByWatermark) {
                  if (bgTaskId && info.target) {
                    taskSummaryById.set(bgTaskId, info.target);
                  }
                  pendingBgTaskIds.add(launchedTaskId);
                  bgTaskKindById.set(
                    launchedTaskId,
                    timerMeta ? 'timer' : bgTaskId ? 'bg_task' : 'subagent',
                  );
                  if (timerMeta) {
                    const timerCond = timerMeta.timerCondition || '';
                    timerCondById.set(launchedTaskId, timerCond);
                    registerTimelineTimerWakeIndex(launchedTaskId, timerCond);
                    const timerCapMs =
                      Number.isFinite(timerMeta.durationMs) && timerMeta.durationMs >= 0
                        ? Math.min(
                            DEFAULT_PENDING_BG_MAX_AGE_MS,
                            timerMeta.durationMs + SCHEDULE_DEFAULT_EXPIRE_GRACE_MS,
                          )
                        : DEFAULT_PENDING_BG_MAX_AGE_MS;
                    if (Number.isFinite(launchMs)) {
                      timerDeadlineById.set(launchedTaskId, launchMs + timerCapMs);
                    }
                  }
                }
              }

              const outputPreview = nextStep ? cleanToolOutput(nextStep.content) : '';
              const isRunning = launchedTaskId
                ? !bgKilledByWatermark
                : !nextStep
                  ? isAtTranscriptTail
                  : nextStep.status === 'RUNNING' && isAtTranscriptTail;

              const toolEntry = {
                kind: 'tool',
                category: info.category,
                name: info.name,
                rawTarget: info.target,
                target: info.target,
                shortFile: info.shortFile || '',
                lineRange: info.lineRange || '',
                fileUri: info.fileUri || '',
                label: info.label,
                detail: info.detail,
                outputPreview,
                running: isRunning,
                done: !isRunning && Boolean(nextStep),
              };
              if (launchedTaskId) {
                addTimelinePendingToolEntry(launchedTaskId, toolEntry);
              }
              trace.entries.push(toolEntry);

              trace.activeHeader = resolveTraceActiveHeader(trace);
              activeActivity = isRunning ? info.label : trace.lastFocus || info.label;
            }

            prevStepIso = trace.endedAt || createdAt || prevStepIso;
          } else {
            // Standalone planner response without tool calls
            justSawTaskResult = false;
            if (thinking) {
              const trace = ensureOpenTrace(step.step_index, createdAt);
              const thoughtSec = computeSpanSeconds(prevStepIso || createdAt, createdAt, 1, 180);
              trace.entries.push({
                kind: 'thought',
                durationSec: thoughtSec,
                text: thinking.slice(0, 1200),
              });
              if (!trace.thinking) {
                trace.thinking = thinking.slice(0, 400);
              }
              if (createdAt) trace.endedAt = createdAt;
            }
            flushTrace('assistant');
            if (content) {
              if (FINAL_SUMMARY_HEADING_RE.test(content) && pendingBgTaskIds.size > 0) {
                for (const tid of [...pendingBgTaskIds]) {
                  markTimelinePendingDone(tid);
                }
              }
              const hasPendingBgTask = pendingBgTaskIds.size > 0;
              const assistantItem = {
                id: `step-${step.step_index}`,
                kind: 'assistant',
                text: content,
                isMilestone: false,
                isProgress: false,
                isFinalReply: !hasPendingBgTask,
                showFooter: !hasPendingBgTask,
                model: step.model || '',
                createdAt,
              };
              items.push(assistantItem);
              lastStandaloneAssistantInTurn = assistantItem;
              activeActivity = '';
            }
            prevStepIso = createdAt || prevStepIso;
          }
          continue;
        }

        if (step.type === 'GENERIC') {
          const gEnd = extractStepEndIso(step);
          if (openTrace && gEnd) {
            openTrace.endedAt = gEnd;
          }
          if (gEnd) prevStepIso = gEnd;
          continue;
        }

        if (step.type === 'ERROR_MESSAGE') {
          flushTrace('error');
          const errText = cleanToolOutput(step.content || '执行出错');
          if (errText) {
            items.push({
              id: `step-${step.step_index}`,
              kind: 'error',
              text: errText,
              createdAt,
            });
          }
          activeActivity = '';
          if (createdAt) prevStepIso = createdAt;
        }
      }

      const effectiveNowMs =
        nowMs !== undefined && nowMs !== null && Number.isFinite(Number(nowMs))
          ? Number(nowMs)
          : Date.now();
      let nextTimerExpireAtMs = 0;
      for (const tid of [...timerDeadlineById.keys()]) {
        if (!pendingBgTaskIds.has(tid)) continue;
        const deadlineMs = timerDeadlineById.get(tid);
        if (Number.isFinite(deadlineMs) && effectiveNowMs > deadlineMs) {
          markTimelinePendingDone(tid);
        } else if (Number.isFinite(deadlineMs)) {
          if (!nextTimerExpireAtMs || deadlineMs < nextTimerExpireAtMs) {
            nextTimerExpireAtMs = deadlineMs;
          }
        }
      }

      finalizeUserTurn(true);

      return { items, activeActivity, checkpoint, nextTimerExpireAtMs };
}

export function parseThreadTranscript(
  conversationId,
  pendingUserMessages = [],
  {
    bgTasksKilledAt = '',
    tailBytes = 0,
    maxItems = 0,
    sliceTailItems = true,
    nowMs = undefined,
    consumedStepIndices = null,
    onPendingMatched = null,
  } = {},
) {
  const path = getTranscriptPath(conversationId);
  const fullPath = path ? getFullTranscriptPath(path) : '';
  const mainStamp = path ? fileStamp(path) : '';
  const fullStamp = fullPath ? fileStamp(fullPath) : '';
  const stamp = mainStamp ? (fullStamp ? `${mainStamp}|full:${fullStamp}` : mainStamp) : '';
  const cleanBgKilledAt = String(bgTasksKilledAt || '').trim();
  const killedMs = cleanBgKilledAt ? Date.parse(cleanBgKilledAt) : NaN;
  const baseCacheStamp = stamp && cleanBgKilledAt ? `${stamp}|bk:${cleanBgKilledAt}` : stamp;
  const reqTail = tailBytes > 0 ? Math.max(1024, Math.floor(Number(tailBytes) || 0)) : 0;
  const reqMaxItems = maxItems > 0 ? Math.max(1, Math.floor(Number(maxItems) || 0)) : 0;
  const effectiveNowMs =
    nowMs !== undefined && nowMs !== null && Number.isFinite(Number(nowMs))
      ? Number(nowMs)
      : Date.now();

  let baseItems = [];
  let activeActivity = '';
  let stepCount = 0;
  let truncatedByTail = false;

  if (stamp) {
    let st = null;
    try {
      st = statSync(path);
    } catch {
      st = null;
    }

    let effectiveTailBytes = 0;
    let tailFromMaxItems = false;
    if (st) {
      if (reqTail > 0 && st.size > reqTail) {
        effectiveTailBytes = reqTail;
      } else if (reqMaxItems > 0 && st.size > LARGE_TIMELINE_TAIL_THRESHOLD_BYTES) {
        effectiveTailBytes = DEFAULT_TIMELINE_TAIL_BYTES;
        tailFromMaxItems = true;
      }
    }

    const cacheKey =
      effectiveTailBytes > 0
        ? tailFromMaxItems
          ? `${conversationId}\x00tail`
          : `${conversationId}\x00tb:${effectiveTailBytes}`
        : conversationId;

    const cached = lruGet(timelineCache, cacheKey);
    const timerNotExpiredInCache =
      !cached?.nextTimerExpireAtMs || effectiveNowMs <= cached.nextTimerExpireAtMs;
    const enoughItemsInTailCache =
      !tailFromMaxItems ||
      !cached?.parsed?.truncatedByTail ||
      (Array.isArray(cached?.parsed?.items) && cached.parsed.items.length >= reqMaxItems) ||
      Number(cached?.tailBytesUsed || 0) >= MAX_EXPANDED_TIMELINE_TAIL_BYTES;

    if (cached && cached.stamp === baseCacheStamp && timerNotExpiredInCache && enoughItemsInTailCache) {
      baseItems = cached.parsed.items;
      activeActivity = cached.parsed.activeActivity;
      stepCount = cached.parsed.stepCount;
      truncatedByTail = Boolean(cached.parsed.truncatedByTail);
    } else if (st) {
      let handledByResume = false;
      try {
        const fd = openSync(path, 'r');
        try {
          const headBuf = readFileHeadSigBytes(fd, st.size);
          const headSig = headBuf.toString('base64');
          const headSigLen = headBuf.length;

          const tooFarBehindForTail =
            Boolean(cached?.truncatedByTail) &&
            reqMaxItems > 0 &&
            st.size - (cached.windowStartOffset || 0) >
              Math.max(
                MAX_EXPANDED_TIMELINE_TAIL_BYTES,
                (cached.tailBytesUsed || DEFAULT_TIMELINE_TAIL_BYTES) * 2,
              );

          if (
            cached &&
            !tooFarBehindForTail &&
            timerNotExpiredInCache &&
            enoughItemsInTailCache &&
            cached.bgKilledAt === cleanBgKilledAt &&
            cached.checkpoint &&
            (st.size > cached.offset || mainStamp === cached.mainStamp) &&
            canResumeIncrementalCache(cached, st.ino, st.size, headBuf) &&
            cached.checkpoint.offset >= (cached.windowStartOffset || 0) &&
            cached.checkpoint.offset <= st.size &&
            (!cached.hasUnresolvedFullBeforeCheckpoint || fullStamp === cached.fullStamp)
          ) {
            const cp = cached.checkpoint;
            const deltaRaw = readTranscriptStepsFromRange(fd, cp.offset, st.size, {
              dropFirstPartialLine: false,
              finalizeUnterminated: true,
            });
            const deltaFull = resolveFullStepsForLoadedLines(deltaRaw.steps, fullPath, {
              isFullRead: false,
              fullOnlyNonGeneric: true,
            });
            const loopRes = runTimelineStepLoop({
              conversationId,
              lines: deltaFull.steps,
              lineOffsets: deltaRaw.lineOffsets,
              cleanBgKilledAt,
              killedMs,
              baseStepCount: cp.stepsBeforeCount,
              windowStartOffset: cached.windowStartOffset || 0,
              truncatedByTail: Boolean(cached.truncatedByTail),
              nowMs: effectiveNowMs,
              initialState: {
                items: cached.parsed.items.slice(0, cp.itemsLen),
                turnStartIdx: cp.turnStartIdx,
                prevStepIso: cp.prevStepIso,
                activeActivity: cp.activeActivity,
                taskSummaryEntries: cp.taskSummaryEntries,
                knownSubagentEntries: cp.knownSubagentEntries,
                excludedParentIds: cp.excludedParentIds,
              },
            });
            stepCount = cp.stepsBeforeCount + deltaFull.steps.length;
            activeActivity = loopRes.activeActivity;
            baseItems = loopRes.items;
            truncatedByTail = Boolean(cached.truncatedByTail);
            const nextCheckpoint = loopRes.checkpoint || cp;
            const hasUnresolvedFullBefore =
              Boolean(cached.hasUnresolvedFullBeforeCheckpoint) ||
              (loopRes.checkpoint
                ? deltaFull.steps
                    .slice(0, loopRes.checkpoint.localIdx)
                    .some(isDisplayableTruncatedStep)
                : false);
            const parsed = { items: baseItems, activeActivity, stepCount, truncatedByTail };
            lruSet(
              timelineCache,
              cacheKey,
              {
                stamp: baseCacheStamp,
                mainStamp,
                ino: st.ino,
                offset: deltaRaw.committedOffset,
                windowStartOffset: cached.windowStartOffset || 0,
                tailBytesUsed: cached.tailBytesUsed || effectiveTailBytes,
                truncatedByTail,
                headSig,
                headSigLen,
                fullStamp,
                bgKilledAt: cleanBgKilledAt,
                hasUnresolvedFullBeforeCheckpoint: hasUnresolvedFullBefore,
                nextTimerExpireAtMs: loopRes.nextTimerExpireAtMs || 0,
                checkpoint: nextCheckpoint,
                parsed,
              },
              TRANSCRIPT_CACHE_MAX_ENTRIES,
            );
            handledByResume = true;
          }

          if (!handledByResume) {
            let attemptTailBytes =
              tailFromMaxItems &&
              cached &&
              !enoughItemsInTailCache &&
              Number(cached.tailBytesUsed) > 0
                ? Math.min(
                    MAX_EXPANDED_TIMELINE_TAIL_BYTES,
                    Math.max(Number(cached.tailBytesUsed) * 4, reqMaxItems * 64 * 1024),
                  )
                : effectiveTailBytes;
            let bestRes = null;
            for (let attempt = 0; attempt < 2; attempt++) {
              const tailStart =
                attemptTailBytes > 0 && st.size > attemptTailBytes
                  ? Math.max(0, st.size - attemptTailBytes)
                  : 0;
              let dropFirst = false;
              if (tailStart > 0) {
                const prevByte = Buffer.allocUnsafe(1);
                const nPrev = readExactBytes(fd, prevByte, 1, tailStart - 1);
                dropFirst = nPrev !== 1 || prevByte[0] !== 0x0a;
              }
              const rangeRaw = readTranscriptStepsFromRange(fd, tailStart, st.size, {
                dropFirstPartialLine: dropFirst,
                finalizeUnterminated: true,
              });
              const rangeFull = resolveFullStepsForLoadedLines(rangeRaw.steps, fullPath, {
                isFullRead: tailStart === 0,
                fullOnlyNonGeneric: true,
              });
              const loopRes = runTimelineStepLoop({
                conversationId,
                lines: rangeFull.steps,
                lineOffsets: rangeRaw.lineOffsets,
                cleanBgKilledAt,
                killedMs,
                baseStepCount: 0,
                windowStartOffset: tailStart,
                truncatedByTail: tailStart > 0,
                nowMs: effectiveNowMs,
                initialState: null,
              });
              bestRes = {
                tailStart,
                tailBytesUsed: attemptTailBytes,
                steps: rangeFull.steps,
                committedOffset: rangeRaw.committedOffset,
                loopRes,
              };
              if (
                !tailFromMaxItems ||
                tailStart === 0 ||
                loopRes.items.length >= reqMaxItems ||
                attempt === 1
              ) {
                break;
              }
              const nextTail = Math.min(MAX_EXPANDED_TIMELINE_TAIL_BYTES, attemptTailBytes * 4);
              if (nextTail <= attemptTailBytes) break;
              attemptTailBytes = nextTail;
            }

            if (bestRes) {
              stepCount = bestRes.steps.length;
              baseItems = bestRes.loopRes.items;
              activeActivity = bestRes.loopRes.activeActivity;
              truncatedByTail = bestRes.tailStart > 0;
              const cp = bestRes.loopRes.checkpoint;
              const hasUnresolvedFullBefore = cp
                ? bestRes.steps.slice(0, cp.localIdx).some(isDisplayableTruncatedStep)
                : false;
              const parsed = { items: baseItems, activeActivity, stepCount, truncatedByTail };
              lruSet(
                timelineCache,
                cacheKey,
                {
                  stamp: baseCacheStamp,
                  mainStamp,
                  ino: st.ino,
                  offset: bestRes.committedOffset,
                  windowStartOffset: bestRes.tailStart,
                  tailBytesUsed: bestRes.tailBytesUsed,
                  truncatedByTail,
                  headSig,
                  headSigLen,
                  fullStamp,
                  bgKilledAt: cleanBgKilledAt,
                  hasUnresolvedFullBeforeCheckpoint: hasUnresolvedFullBefore,
                  nextTimerExpireAtMs: bestRes.loopRes.nextTimerExpireAtMs || 0,
                  checkpoint: cp,
                  parsed,
                },
                TRANSCRIPT_CACHE_MAX_ENTRIES,
              );
            }
          }
        } finally {
          closeSync(fd);
        }
      } catch {
        baseItems = [];
        activeActivity = '';
        stepCount = 0;
        truncatedByTail = false;
      }
    }
  }

  // Merge any optimistic pendingUserMessages not yet written into transcript.jsonl
  const merged = mergePendingUserMessages(baseItems, pendingUserMessages, {
    consumedStepIndices,
    onMatch: onPendingMatched,
  });
  const pendingStampPart = buildPendingUserMessagesStampPart(pendingUserMessages);
  const effectiveStamp = `${stamp}|p:${pendingStampPart}`;
  const totalItems = merged.length;
  const shouldSliceTail = sliceTailItems !== false && reqMaxItems > 0;
  const finalItems =
    shouldSliceTail && merged.length > reqMaxItems ? merged.slice(-reqMaxItems) : merged;
  const hasMore = Boolean(truncatedByTail || (shouldSliceTail && merged.length > reqMaxItems));
  return {
    stamp: effectiveStamp,
    stepCount,
    totalItems,
    hasMore,
    activeActivity,
    items: finalItems,
  };
}

export function buildCardSummary(fullText) {
  const clean = String(fullText || '').trim();
  if (!clean) return '';
  const summaryMatch = clean.match(new RegExp(`${FINAL_SUMMARY_HEADING_RE.source}[^\\n]*\\n+([\\s\\S]+)`, 'i'));
  const body = summaryMatch ? summaryMatch[1].trim() : clean;
  return body
    .replace(/```[\s\S]*?```/g, '[代码/SQL片段]')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 320);
}

export function buildCoordinatorReport(fullText, maxChars = 4200) {
  const clean = String(fullText || '').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  const headLen = Math.floor(maxChars * 0.45);
  const tailLen = maxChars - headLen - 40;
  return `${clean.slice(0, headLen).trim()}\n\n...(中间细节已折叠，可在右侧侧边栏展开该线程查看完整记录)...\n\n${clean.slice(-tailLen).trim()}`;
}

export function extractLatestAssistantText(conversationId, overrideTranscriptPath = '') {
  const { steps } = loadTranscriptSteps({
    conversationId,
    overrideTranscriptPath,
    tailBytes: 160 * 1024,
    resolveFull: true,
    fullOnlyNonGeneric: true,
  });
  for (let i = steps.length - 1; i >= 0; i--) {
    const entry = steps[i];
    if (entry?.type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      const text = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (text && calls.length === 0) {
        return {
          stepIndex: Number.isInteger(entry.step_index) ? entry.step_index : 0,
          cardSummary: buildCardSummary(text),
          fullReport: buildCoordinatorReport(text),
        };
      }
    }
  }
  return { stepIndex: -1, cardSummary: '', fullReport: '' };
}

function findLatestUserTurnAndMaxStep(steps) {
  let latestUserStepIndex = -1;
  let latestUserStepAt = '';
  let latestUserText = '';
  let maxStepIndex = -1;
  let latestStepAt = '';
  let latestStepMs = -1;
  let seenLatestUser = false;
  if (!Array.isArray(steps) || steps.length === 0) {
    return { latestUserStepIndex, latestUserStepAt, latestUserText, maxStepIndex, latestStepAt };
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    const entry = steps[i];
    if (!entry || typeof entry !== 'object') continue;
    if (Number.isInteger(entry.step_index) && entry.step_index > maxStepIndex) {
      maxStepIndex = entry.step_index;
    }
    const rawStepTs = entry.created_at ?? entry.timestamp ?? '';
    const stepMs = parseStepTimestampMs(rawStepTs);
    if (stepMs !== null && stepMs > latestStepMs) {
      latestStepMs = stepMs;
      latestStepAt = new Date(stepMs).toISOString();
    }
    if (entry.type === 'GENERIC') {
      const gEnd = extractStepEndIso(entry);
      const gEndMs = parseStepTimestampMs(gEnd);
      if (gEndMs !== null && gEndMs > latestStepMs) {
        latestStepMs = gEndMs;
        latestStepAt = new Date(gEndMs).toISOString();
      }
    }
    if (!seenLatestUser && isUserTurnBoundaryStep(entry)) {
      seenLatestUser = true;
      latestUserStepIndex = Number.isInteger(entry.step_index) ? entry.step_index : -1;
      const rawUserTs = entry.created_at ?? entry.timestamp ?? entry.updated_at ?? '';
      const userTsMs = parseStepTimestampMs(rawUserTs);
      latestUserStepAt =
        userTsMs !== null ? new Date(userTsMs).toISOString() : String(rawUserTs || '').trim();
      latestUserText =
        entry.type === 'USER_INPUT'
          ? String(extractUserTurnStepFields(entry).text || '').trim()
          : String(cleanUserContent(String(entry.content || '')) || '').trim();
    }
  }
  return { latestUserStepIndex, latestUserStepAt, latestUserText, maxStepIndex, latestStepAt };
}

function resolvePendingBackgroundTasksWithTailRecovery({
  steps,
  truncatedByTail = false,
  conversationId = '',
  overrideTranscriptPath = '',
  maxAgeMs = DEFAULT_PENDING_BG_MAX_AGE_MS,
  clearOnFinalSummary = false,
  canceledAt = '',
  bgTasksKilledAt = '',
  nowMs = undefined,
}) {
  const effectiveMaxAgeMs =
    Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : DEFAULT_PENDING_BG_MAX_AGE_MS;
  const detailed = scanPendingBackgroundTasksDetailed(steps, effectiveMaxAgeMs, {
    conversationId,
    clearOnFinalSummary,
    canceledAt,
    bgTasksKilledAt,
    nowMs,
  });
  if (!truncatedByTail || !detailed.sawUnresolvedSend) {
    return detailed.active;
  }
  const { steps: fullSteps } = loadTranscriptSteps({
    conversationId,
    overrideTranscriptPath,
    tailBytes: 0,
    resolveFull: false,
  });
  if (!fullSteps.length) {
    return detailed.active;
  }
  return scanPendingBackgroundTasks(fullSteps, effectiveMaxAgeMs, {
    conversationId,
    clearOnFinalSummary,
    canceledAt,
    bgTasksKilledAt,
    nowMs,
  });
}

function extractThreadCompletionCore(
  conversationId,
  overrideTranscriptPath = '',
  {
    canceledAt = '',
    bgTasksKilledAt = '',
    tailBytes = 160 * 1024,
    includeRawText = false,
    maxAgeMs = DEFAULT_PENDING_BG_MAX_AGE_MS,
    nowMs = undefined,
  } = {},
) {
  const { steps, truncatedByTail } = loadTranscriptSteps({
    conversationId,
    overrideTranscriptPath,
    tailBytes,
    resolveFull: true,
    fullOnlyNonGeneric: true,
  });
  const { latestUserStepIndex, latestUserStepAt, latestUserText, maxStepIndex, latestStepAt } = findLatestUserTurnAndMaxStep(steps);
  const pendingTasks = resolvePendingBackgroundTasksWithTailRecovery({
    steps,
    truncatedByTail,
    conversationId,
    overrideTranscriptPath,
    maxAgeMs,
    clearOnFinalSummary: true,
    canceledAt,
    bgTasksKilledAt,
    nowMs,
  });
  if (pendingTasks.length > 0) {
    return {
      stepIndex: -1,
      cardSummary: '',
      fullReport: '',
      ...(includeRawText ? { rawText: '' } : {}),
      waitingOnBackgroundTask: true,
      pendingTaskIds: pendingTasks.map((x) => x.taskId),
      latestUserStepIndex,
      latestUserStepAt,
      latestUserText,
      maxStepIndex,
      latestStepAt,
    };
  }

  for (let i = steps.length - 1; i >= 0; i--) {
    const entry = steps[i];
    if (entry?.type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      const text = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (text && calls.length === 0) {
        return {
          stepIndex: Number.isInteger(entry.step_index) ? entry.step_index : 0,
          cardSummary: buildCardSummary(text),
          fullReport: buildCoordinatorReport(text),
          ...(includeRawText ? { rawText: text } : {}),
          waitingOnBackgroundTask: false,
          pendingTaskIds: [],
          latestUserStepIndex,
          latestUserStepAt,
          latestUserText,
          maxStepIndex,
          latestStepAt,
        };
      }
    }
  }
  return {
    stepIndex: -1,
    cardSummary: '',
    fullReport: '',
    ...(includeRawText ? { rawText: '' } : {}),
    waitingOnBackgroundTask: false,
    pendingTaskIds: [],
    latestUserStepIndex,
    latestUserStepAt,
    latestUserText,
    maxStepIndex,
    latestStepAt,
  };
}

export function extractThreadCompletion(
  conversationId,
  overrideTranscriptPath = '',
  {
    canceledAt = '',
    bgTasksKilledAt = '',
    maxAgeMs = DEFAULT_PENDING_BG_MAX_AGE_MS,
    nowMs = undefined,
  } = {},
) {
  return extractThreadCompletionCore(conversationId, overrideTranscriptPath, {
    canceledAt,
    bgTasksKilledAt,
    tailBytes: 160 * 1024,
    includeRawText: false,
    maxAgeMs,
    nowMs,
  });
}

/**
 * Reads the full transcript (without the 160 KB tail cap or 4200-char coordinator report
 * truncation) and resolves `<truncated>` steps via `transcript_full.jsonl` to return the
 * complete untruncated latest `PLANNER_RESPONSE` text.
 */
export function extractLatestRawAssistantText(
  conversationId,
  overrideTranscriptPath = '',
  { canceledAt = '', bgTasksKilledAt = '' } = {},
) {
  return extractThreadCompletionCore(conversationId, overrideTranscriptPath, {
    canceledAt,
    bgTasksKilledAt,
    tailBytes: 0,
    includeRawText: true,
  });
}

function isUserTurnBoundaryStep(step) {
  if (!step || typeof step !== 'object') return false;
  const rawContent = typeof step.content === 'string' ? step.content : '';

  if (step.type === 'USER_INPUT') {
    if (step.source && /^SYSTEM/i.test(String(step.source))) return false;
    if (/^Error: The stream was interrupted/i.test(rawContent)) return false;
    const { text: cleaned, quotes, segments, attachments } = extractUserTurnStepFields(step);
    if (
      (!cleaned && quotes.length === 0 && segments.length === 0 && attachments.length === 0) ||
      cleaned.startsWith('[Project Coordinator Standing Protocol') ||
      cleaned.startsWith('[APT Update]') ||
      cleaned.startsWith('[Project Threads Update]')
    ) {
      return false;
    }
    return true;
  }

  if (step.type === 'SYSTEM_MESSAGE') {
    // Hook injections (SYSTEM_SDK) and plain system reminders without [Message] never start a user turn
    if (step.source && String(step.source).toUpperCase() === 'SYSTEM_SDK') return false;
    if (!rawContent.includes('[Message]')) return false;
    if (/^Error: The stream was interrupted/i.test(rawContent)) return false;

    const cleaned = cleanUserContent(rawContent);
    if (
      !cleaned ||
      cleaned.startsWith('[Project Coordinator Standing Protocol') ||
      cleaned.startsWith('[APT Update]') ||
      cleaned.startsWith('[Project Threads Update]') ||
      cleaned.startsWith('[THREAD_COMPLETION_SYNC]') ||
      cleaned.startsWith('[BROWSER_HOST_FACTS') ||
      cleaned.startsWith('[Notice]')
    ) {
      return false;
    }

    // Async background task completion / still-running callbacks belong to the active turn
    if (parseBackgroundTaskMessage(rawContent, cleaned, new Map())) {
      return false;
    }

    const env = extractSystemMessageEnvelope(rawContent);
    if (!env) return false;
    // Low-priority host notices never start a new user turn
    if (/^MESSAGE_PRIORITY_LOW$/i.test(env.priority)) {
      return false;
    }

    // Only agentapi / coordinator follow-up messages (sender=system|agentapi|user) open a new turn;
    // subagent replies (sender=<uuid>) and messages without an explicit sender stay in the active turn.
    if (!env.sender || !/^(?:system|agentapi|user)$/i.test(env.sender)) {
      return false;
    }

    return true;
  }

  return false;
}

export function peekLiveActivity(
  conversationId,
  {
    runState = '',
    canceledAt = '',
    bgTasksKilledAt = '',
    maxAgeMs = DEFAULT_PENDING_BG_MAX_AGE_MS,
    nowMs = undefined,
  } = {},
) {
  const path = getTranscriptPath(conversationId);
  const stamp = path ? fileStamp(path) : '';
  if (!stamp) {
    return {
      activeTool: '',
      activeToolObj: null,
      stepsProgress: null,
      stepsList: null,
      toolStepCount: 0,
      hasPendingBgTask: false,
      hasBlockingBgTask: false,
      hasPendingTimer: false,
      pendingBgTaskSummary: '',
      needsUserAction: false,
      lastSummary: '',
      lastStepIndex: -1,
      latestUserStepIndex: -1,
      latestUserStepAt: '',
      latestUserText: '',
      maxStepIndex: -1,
      latestStepAt: '',
      hasTurnError: false,
      lastError: '',
      hasSubstantiveAssistantText: false,
      userTurnCount: 0,
    };
  }

  const cleanCanceledAt = String(canceledAt || '').trim();
  const cleanBgKilledAt = String(bgTasksKilledAt || '').trim();
  const effectiveCanceledForTasks = runState !== 'RUN_STATE_RUNNING' ? cleanCanceledAt : '';
  const effectiveMaxAgeMs =
    Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : DEFAULT_PENDING_BG_MAX_AGE_MS;
  const maxAgeStampPart = effectiveMaxAgeMs !== DEFAULT_PENDING_BG_MAX_AGE_MS ? `|ma:${effectiveMaxAgeMs}` : '';
  const cacheStamp = `${stamp}|rs:${runState || ''}|ca:${cleanCanceledAt}|bk:${cleanBgKilledAt}${maxAgeStampPart}`;
  const hasExplicitNowMs = Number.isFinite(nowMs);
  const cached = lruGet(activityCache, conversationId);
  if (
    !hasExplicitNowMs &&
    cached &&
    cached.stamp === cacheStamp &&
    (!cached.activity?.hasPendingBgTask || Date.now() - cached.checkedAt < ACTIVITY_PENDING_BG_TTL_MS)
  ) {
    return cached.activity;
  }

  const { steps, truncatedByTail } = loadTranscriptSteps({
    conversationId,
    tailBytes: 160 * 1024,
    resolveFull: false,
  });
  if (!steps.length) {
    return {
      activeTool: '',
      activeToolObj: null,
      stepsProgress: null,
      stepsList: null,
      toolStepCount: 0,
      hasPendingBgTask: false,
      hasBlockingBgTask: false,
      hasPendingTimer: false,
      pendingBgTaskSummary: '',
      needsUserAction: false,
      lastSummary: '',
      lastStepIndex: -1,
      latestUserStepIndex: -1,
      latestUserStepAt: '',
      latestUserText: '',
      maxStepIndex: -1,
      latestStepAt: '',
      hasTurnError: false,
      lastError: '',
      hasSubstantiveAssistantText: false,
      userTurnCount: 0,
    };
  }

  const { latestUserStepIndex, latestUserStepAt, latestUserText, maxStepIndex, latestStepAt } = findLatestUserTurnAndMaxStep(steps);
  const pendingTasks = resolvePendingBackgroundTasksWithTailRecovery({
    steps,
    truncatedByTail,
    conversationId,
    maxAgeMs: effectiveMaxAgeMs,
    clearOnFinalSummary: runState !== 'RUN_STATE_RUNNING',
    canceledAt: effectiveCanceledForTasks,
    bgTasksKilledAt: cleanBgKilledAt,
    nowMs,
  });
  const blockingPendingTasks = pendingTasks.filter((t) => !t?.isScheduleTimer);
  const timerPendingTasks = pendingTasks.filter((t) => Boolean(t?.isScheduleTimer));
  const hasBlockingBgTask = blockingPendingTasks.length > 0;
  const hasPendingTimer = timerPendingTasks.length > 0;
  const hasPendingBgTask = pendingTasks.length > 0;
  const pendingBgTaskSummary = hasBlockingBgTask
    ? blockingPendingTasks[blockingPendingTasks.length - 1]?.summary || ''
    : hasPendingTimer
      ? timerPendingTasks[timerPendingTasks.length - 1]?.summary || ''
      : '';

  let activeTool = '';
  let activeToolObj = null;
  let stepsProgress = null;
  let stepsList = null;
  let toolStepCount = 0;
  let needsUserAction = false;
  let lastSummary = '';
  let lastStepIndex = -1;
  let passedLatestUser = false;
  let hasTurnError = false;
  let lastError = '';
  let hasSubstantiveAssistantText = false;
  let userTurnCount = 0;

  for (let i = steps.length - 1; i >= 0; i--) {
    const entry = steps[i];
    if (!entry || typeof entry !== 'object') continue;
    if (isUserTurnBoundaryStep(entry)) {
      userTurnCount++;
      passedLatestUser = true;
      continue;
    }
    if (entry.type === 'ERROR_MESSAGE') {
      if (!passedLatestUser) {
        hasTurnError = true;
        if (!lastError) {
          const errText = cleanToolOutput(entry.content || '');
          if (errText) lastError = errText.slice(0, 600);
        }
      }
      continue;
    }
    if (entry.type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      if (calls.length > 0) {
        for (let c = calls.length - 1; c >= 0; c--) {
          const call = calls[c];
          if (call?.name === 'ask_question' && !passedLatestUser) {
            needsUserAction = true;
          }
          const info = summarizeToolCall(call);
          if (!passedLatestUser && info.stepsProgress && !stepsProgress) {
            stepsProgress = info.stepsProgress;
            stepsList = info.stepsList || null;
          }
          if (!passedLatestUser && !info.skip) {
            toolStepCount++;
          }
          if (!passedLatestUser && !activeTool) {
            if (call?.name === 'update_focus' && info.label) {
              activeTool = String(info.label);
              activeToolObj = { category: 'focus', target: activeTool };
            } else if (!info.skip) {
              activeTool = info.target || info.label;
              activeToolObj = { category: info.category, target: info.target || info.label };
            }
          }
        }
      }
      const text = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (!passedLatestUser && text) {
        hasSubstantiveAssistantText = true;
      }
      if (!lastSummary && text && calls.length === 0) {
        lastSummary = buildCardSummary(text);
        lastStepIndex = Number.isInteger(entry.step_index) ? entry.step_index : 0;
        if (!passedLatestUser) {
          const tailSlice = text.slice(-260);
          if (
            /[?？]\s*$/.test(tailSlice) ||
            /待确认|请确认|需要你确认|是否需要|waiting on you|please confirm|approve|would you like/i.test(tailSlice)
          ) {
            needsUserAction = true;
          }
        }
      }
    }
  }

  if (hasBlockingBgTask) {
    const latestPending = blockingPendingTasks[blockingPendingTasks.length - 1];
    const pendingCat = latestPending?.kind === 'subagent' ? 'other' : 'cmd';
    const blockingSummary = latestPending?.summary || '';
    if (!activeTool) {
      activeTool = blockingSummary
        ? latestPending?.kind === 'subagent'
          ? `Waiting for ${blockingSummary}`
          : `Running ${blockingSummary}`
        : 'Waiting for background task…';
      activeToolObj = {
        category: pendingCat,
        target: blockingSummary || 'background task',
      };
    } else if (blockingSummary) {
      activeTool = blockingSummary;
      activeToolObj = {
        category: pendingCat,
        target: blockingSummary,
      };
    }
  } else if (hasPendingTimer && runState === 'RUN_STATE_RUNNING' && !activeTool) {
    activeTool = pendingBgTaskSummary || 'schedule';
    activeToolObj = {
      category: 'other',
      target: pendingBgTaskSummary || 'schedule',
    };
  }

  const activity = {
    activeTool,
    activeToolObj,
    stepsProgress,
    stepsList,
    toolStepCount,
    hasPendingBgTask,
    hasBlockingBgTask,
    hasPendingTimer,
    pendingBgTaskSummary,
    needsUserAction,
    lastSummary,
    lastStepIndex,
    latestUserStepIndex,
    latestUserStepAt,
    latestUserText,
    maxStepIndex,
    latestStepAt,
    hasTurnError,
    lastError,
    hasSubstantiveAssistantText,
    userTurnCount,
  };
  if (!hasExplicitNowMs) {
    lruSet(
      activityCache,
      conversationId,
      { stamp: cacheStamp, checkedAt: Date.now(), activity },
      TRANSCRIPT_CACHE_MAX_ENTRIES,
    );
  }
  return activity;
}

/**
 * Extracts the latest model selection / planner response slug from parsed transcript steps.
 * Strips `<USER_REQUEST>` bodies before scanning `<USER_SETTINGS_CHANGE>` so quoted prompt text
 * cannot produce false model matches.
 */
export function extractModelFromSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { displayName: '', modelSlug: '' };
  }
  let settingsDisplayName = '';
  let settingsIdx = -1;
  let plannerSlug = '';
  let plannerDisplayName = '';
  let plannerIdx = -1;
  const postSettingsSlugs = new Set();

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    if (step.type === 'USER_INPUT' && typeof step.content === 'string') {
      const stripped = step.content.replace(/<USER_REQUEST>[\s\S]*?<\/USER_REQUEST>/gi, '');
      const blocks = stripped.match(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi);
      if (blocks) {
        for (const block of blocks) {
          const m = block.match(
            /The user changed setting `Model Selection` from [^\r\n]+? to ([^\r\n<]+)/i,
          );
          const rawCand = m?.[1]?.replace(/\.(?=\s|$)[\s\S]*$/, '').trim() || '';
          const candidate = sanitizeModelDisplayText(rawCand);
          if (candidate && !/^(?:none|unspecified|auto|default)$/i.test(candidate)) {
            settingsDisplayName = candidate;
            settingsIdx = i;
            postSettingsSlugs.clear();
          }
        }
      }
    } else if (step.type === 'PLANNER_RESPONSE') {
      const slug = typeof step.model === 'string' ? step.model.trim() : '';
      const stepDisplay = sanitizeModelDisplayText(
        step.model_display_name || step.modelDisplayName || '',
      );
      if (slug || stepDisplay) {
        if (slug) {
          if (stepDisplay) {
            plannerDisplayName = stepDisplay;
          } else if (slug !== plannerSlug) {
            plannerDisplayName = '';
          }
          plannerSlug = slug;
          if (settingsIdx >= 0) {
            postSettingsSlugs.add(slug.toLowerCase().replace(/-tiered-/g, '-'));
          }
        } else if (stepDisplay) {
          plannerDisplayName = stepDisplay;
        }
        plannerIdx = i;
      }
    }
  }

  let displayName = '';
  if (plannerDisplayName && plannerIdx >= settingsIdx) {
    displayName = plannerDisplayName;
  } else if (settingsDisplayName) {
    if (plannerIdx < settingsIdx) {
      displayName = settingsDisplayName;
    } else if (
      postSettingsSlugs.size <= 1 &&
      (!plannerSlug || !hasKnownModelConflict(settingsDisplayName, plannerSlug))
    ) {
      displayName = settingsDisplayName;
    }
  }
  return {
    displayName,
    modelSlug: plannerSlug,
  };
}

/**
 * Extracts the latest model signal strictly reflecting the most recent `<USER_SETTINGS_CHANGE>`
 * or `PLANNER_RESPONSE` step. Unlike `extractModelFromSteps`, clears stale `modelSlug` when a
 * newer `<USER_SETTINGS_CHANGE>` switched models before the next planner response.
 */
export function extractLatestModelSignalFromSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { displayName: '', modelSlug: '', modelEnum: '' };
  }
  let settingsDisplayName = '';
  let settingsIdx = -1;
  let plannerSlug = '';
  let plannerDisplayName = '';
  let plannerIdx = -1;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    if (step.type === 'USER_INPUT' && typeof step.content === 'string') {
      const stripped = step.content.replace(/<USER_REQUEST>[\s\S]*?<\/USER_REQUEST>/gi, '');
      const blocks = stripped.match(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi);
      if (blocks) {
        for (const block of blocks) {
          const m = block.match(
            /The user changed setting `Model Selection` from [^\r\n]+? to ([^\r\n<]+)/i,
          );
          const rawCand = m?.[1]?.replace(/\.(?=\s|$)[\s\S]*$/, '').trim() || '';
          const candidate = sanitizeModelDisplayText(rawCand);
          if (candidate && !/^(?:none|unspecified|auto|default)$/i.test(candidate)) {
            settingsDisplayName = candidate;
            settingsIdx = i;
          }
        }
      }
    } else if (step.type === 'PLANNER_RESPONSE') {
      const slug = typeof step.model === 'string' ? step.model.trim() : '';
      const stepDisplay = sanitizeModelDisplayText(
        step.model_display_name || step.modelDisplayName || '',
      );
      if (slug || stepDisplay) {
        if (slug) {
          if (stepDisplay) {
            plannerDisplayName = stepDisplay;
          } else if (slug !== plannerSlug) {
            plannerDisplayName = '';
          }
          plannerSlug = slug;
        } else if (stepDisplay) {
          plannerDisplayName = stepDisplay;
        }
        plannerIdx = i;
      }
    }
  }

  if (settingsIdx > plannerIdx && settingsDisplayName) {
    return {
      displayName: settingsDisplayName,
      modelSlug: '',
      modelEnum: '',
    };
  }
  const activeSlug =
    plannerSlug && !/^(?:auto|none|unspecified|inherit|default)$/i.test(plannerSlug)
      ? plannerSlug
      : '';
  const activeEnum = /^MODEL_/i.test(activeSlug) && !/^MODEL_UNSPECIFIED$/i.test(activeSlug)
    ? activeSlug
    : '';
  const activeDisplay =
    plannerDisplayName ||
    (settingsDisplayName && (!activeSlug || !hasKnownModelConflict(settingsDisplayName, activeSlug))
      ? settingsDisplayName
      : '');
  return {
    displayName: activeDisplay,
    modelSlug: activeEnum ? '' : activeSlug,
    modelEnum: activeEnum,
  };
}

const TRANSCRIPT_STREAM_CHUNK_BYTES = 256 * 1024;
const TRANSCRIPT_HEAD_SIG_BYTES = 256;
const TRANSCRIPT_EXTREME_COLD_BYTES = 32 * 1024 * 1024;
const TRANSCRIPT_EXTREME_HEAD_BYTES = 1024 * 1024;
const TRANSCRIPT_EXTREME_TAIL_BYTES = 4 * 1024 * 1024;
const TRANSCRIPT_MODEL_TAIL_CHUNK_BYTES = 256 * 1024;
const TRANSCRIPT_MODEL_MAX_BACKWARD_BYTES = 4 * 1024 * 1024;
const TRANSCRIPT_MODEL_HEAD_FALLBACK_BYTES = 128 * 1024;

const MODEL_LINE_PREFILTER_RE = /PLANNER_RESPONSE|USER_SETTINGS_CHANGE/;
const USAGE_LINE_PREFILTER_RE = /PLANNER_RESPONSE|CHECKPOINT|COMPACTION|SUMMARIZATION/i;

function readExactBytes(fd, buf, length, position) {
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) break;
    total += n;
  }
  return total;
}

function readFileHeadSigBytes(fd, size) {
  const sigLen = Math.min(size, TRANSCRIPT_HEAD_SIG_BYTES);
  if (sigLen <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(sigLen);
  const n = readExactBytes(fd, buf, sigLen, 0);
  return buf.subarray(0, n);
}

function canResumeIncrementalCache(cached, ino, size, headBuf) {
  if (!cached || cached.ino !== ino) return false;
  if (!Number.isFinite(cached.offset) || cached.offset < 0 || cached.offset > size) return false;
  if (typeof cached.headSig !== 'string' || !Number.isFinite(cached.headSigLen)) return false;
  if (cached.headSigLen < 0 || cached.headSigLen > headBuf.length) return false;
  return headBuf.subarray(0, cached.headSigLen).toString('base64') === cached.headSig;
}

/**
 * Streams newline-delimited lines from [startOffset, endOffset) in bounded 256KB byte chunks,
 * preserving multi-byte UTF-8 boundaries across chunks and tracking exact byte offset after `\n`.
 */
function scanFileLinesInRange(
  fd,
  startOffset,
  endOffset,
  onLine,
  { dropFirstPartialLine = false, finalizeUnterminated = true } = {},
) {
  const chunkSize = TRANSCRIPT_STREAM_CHUNK_BYTES;
  const chunkBuf = Buffer.allocUnsafe(chunkSize);
  let pos = Math.max(0, startOffset);
  let committedOffset = pos;
  let currentLineStart = pos;
  let carry = null;
  let droppingFirst = Boolean(dropFirstPartialLine);

  while (pos < endOffset) {
    const toRead = Math.min(chunkSize, endOffset - pos);
    const n = readSync(fd, chunkBuf, 0, toRead, pos);
    if (n <= 0) break;
    const slice = chunkBuf.subarray(0, n);
    let lineStart = 0;
    while (lineStart < n) {
      const nlIdx = slice.indexOf(0x0a, lineStart);
      if (nlIdx === -1) break;
      committedOffset = pos + nlIdx + 1;
      if (droppingFirst) {
        droppingFirst = false;
        carry = null;
        currentLineStart = committedOffset;
        lineStart = nlIdx + 1;
        continue;
      }
      let seg = slice.subarray(lineStart, nlIdx);
      if (carry) {
        seg = Buffer.concat([carry, seg]);
        carry = null;
      }
      if (seg.length > 0 && seg[seg.length - 1] === 0x0d) {
        seg = seg.subarray(0, seg.length - 1);
      }
      if (seg.length > 0) {
        onLine(seg.toString('utf8'), currentLineStart);
      }
      currentLineStart = committedOffset;
      lineStart = nlIdx + 1;
    }
    if (lineStart < n) {
      const rem = slice.subarray(lineStart, n);
      carry = carry ? Buffer.concat([carry, rem]) : Buffer.from(rem);
    }
    pos += n;
  }

  let trailingLine = '';
  const trailingLineOffset = currentLineStart;
  if (finalizeUnterminated && carry && carry.length > 0 && !droppingFirst) {
    let seg = carry;
    if (seg[seg.length - 1] === 0x0d) {
      seg = seg.subarray(0, seg.length - 1);
    }
    if (seg.length > 0) {
      trailingLine = seg.toString('utf8');
    }
  }

  return { committedOffset, trailingLine, trailingLineOffset };
}

function scanColdBoundedTailWithDropCheck(fd, tailStart, fileSize, onLine, finalizeUnterminated) {
  let dropFirst = false;
  if (tailStart > 0) {
    const prevByte = Buffer.allocUnsafe(1);
    const nPrev = readExactBytes(fd, prevByte, 1, tailStart - 1);
    dropFirst = nPrev !== 1 || prevByte[0] !== 0x0a;
  }
  return scanFileLinesInRange(fd, tailStart, fileSize, onLine, {
    dropFirstPartialLine: dropFirst,
    finalizeUnterminated,
  });
}

function parsePrefilteredStepsFromBuffer(buf, prefilterRe) {
  const steps = [];
  let start = 0;
  const len = buf.length;
  while (start < len) {
    let end = buf.indexOf(0x0a, start);
    if (end === -1) end = len;
    let lineSlice = buf.subarray(start, end);
    if (lineSlice.length > 0 && lineSlice[lineSlice.length - 1] === 0x0d) {
      lineSlice = lineSlice.subarray(0, lineSlice.length - 1);
    }
    if (lineSlice.length > 0) {
      const line = lineSlice.toString('utf8');
      if (!prefilterRe || prefilterRe.test(line) || line.includes('\\u')) {
        try {
          steps.push(JSON.parse(line));
        } catch {
          // Skip malformed or partial line
        }
      }
    }
    start = end + 1;
  }
  return steps;
}

function scanTranscriptModelBackward(filePath, fileSize) {
  if (!fileSize || fileSize <= 0) {
    return { displayName: '', modelSlug: '' };
  }
  const fd = openSync(filePath, 'r');
  try {
    if (fileSize <= TRANSCRIPT_MODEL_TAIL_CHUNK_BYTES) {
      const buf = Buffer.allocUnsafe(fileSize);
      const n = readExactBytes(fd, buf, fileSize, 0);
      const steps = parsePrefilteredStepsFromBuffer(buf.subarray(0, n), MODEL_LINE_PREFILTER_RE);
      return extractModelFromSteps(steps);
    }

    const minBackwardOffset = Math.max(0, fileSize - TRANSCRIPT_MODEL_MAX_BACKWARD_BYTES);
    let cursor = fileSize;
    let rightCarryBuf = null;
    const chunkStepArrays = [];
    let bestCandidate = { displayName: '', modelSlug: '' };
    let sawPlannerMatch = false;

    while (cursor > minBackwardOffset) {
      const chunkStart = Math.max(minBackwardOffset, cursor - TRANSCRIPT_MODEL_TAIL_CHUNK_BYTES);
      const chunkLen = cursor - chunkStart;
      const chunkBuf = Buffer.allocUnsafe(chunkLen);
      const n = readExactBytes(fd, chunkBuf, chunkLen, chunkStart);
      const piece = n < chunkLen ? chunkBuf.subarray(0, n) : chunkBuf;
      const combined = rightCarryBuf ? Buffer.concat([piece, rightCarryBuf]) : piece;
      rightCarryBuf = null;

      let completeSlice = combined;
      if (chunkStart > 0) {
        const firstNl = combined.indexOf(0x0a);
        if (firstNl === -1) {
          rightCarryBuf = combined;
          cursor = chunkStart;
          continue;
        }
        rightCarryBuf = Buffer.from(combined.subarray(0, firstNl + 1));
        completeSlice = combined.subarray(firstNl + 1);
      }

      const steps = parsePrefilteredStepsFromBuffer(completeSlice, MODEL_LINE_PREFILTER_RE);
      if (steps.length > 0) {
        chunkStepArrays.push(steps);
        const chronological = chunkStepArrays.slice().reverse().flat();
        bestCandidate = extractModelFromSteps(chronological);
        if (bestCandidate.modelSlug || bestCandidate.displayName) {
          if (bestCandidate.displayName && bestCandidate.modelSlug) {
            return bestCandidate;
          }
          if (
            sawPlannerMatch ||
            chunkStepArrays.some((arr) => arr.some((s) => s?.type === 'USER_INPUT'))
          ) {
            return bestCandidate;
          }
          sawPlannerMatch = true;
        }
      } else if (sawPlannerMatch) {
        return bestCandidate;
      }

      cursor = chunkStart;
    }

    if (sawPlannerMatch && (bestCandidate.modelSlug || bestCandidate.displayName)) {
      return bestCandidate;
    }

    // Fallback to bounded 128KB head read when 4MB tail has only GENERIC tool outputs
    const headLen = Math.min(minBackwardOffset, TRANSCRIPT_MODEL_HEAD_FALLBACK_BYTES);
    if (headLen > 0) {
      const headBuf = Buffer.allocUnsafe(headLen);
      const nHead = readExactBytes(fd, headBuf, headLen, 0);
      const headSteps = parsePrefilteredStepsFromBuffer(
        headBuf.subarray(0, nHead),
        MODEL_LINE_PREFILTER_RE,
      );
      if (headSteps.length > 0) {
        return extractModelFromSteps(headSteps);
      }
    }
    return { displayName: '', modelSlug: '' };
  } catch {
    return { displayName: '', modelSlug: '' };
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads model metadata from a conversation's transcript.jsonl as an offline fallback when LS
 * trajectory metadata is unavailable. Supports `cacheOnly: true` for zero-I/O cached snapshots.
 */
export function extractTranscriptModel(
  conversationId,
  overrideTranscriptPath = '',
  { cacheOnly = false } = {},
) {
  const cacheKey = overrideTranscriptPath || conversationId;
  if (cacheOnly) {
    const cached = cacheKey ? lruGet(modelCache, cacheKey) : undefined;
    return cached?.model || { displayName: '', modelSlug: '' };
  }

  const path =
    overrideTranscriptPath && existsSync(overrideTranscriptPath)
      ? overrideTranscriptPath
      : getTranscriptPath(conversationId);
  let st = null;
  if (path) {
    try {
      st = statSync(path);
    } catch {
      st = null;
    }
  }
  const stamp = st ? `${st.mtimeMs}:${st.size}` : '';
  if (!stamp) {
    return { displayName: '', modelSlug: '' };
  }

  const cached = lruGet(modelCache, cacheKey);
  if (cached && cached.stamp === stamp) return cached.model;

  const model = scanTranscriptModelBackward(path, st.size);
  lruSet(modelCache, cacheKey, { stamp, model }, TRANSCRIPT_CACHE_MAX_ENTRIES);
  return model;
}

/**
 * Tail-scans a transcript file for the latest model signal without mixing stale pre-switch
 * PLANNER_RESPONSE slugs into a newer USER_SETTINGS_CHANGE switch.
 */
export function extractLatestTranscriptModelSignal(conversationId, overrideTranscriptPath = '') {
  const path =
    overrideTranscriptPath && existsSync(overrideTranscriptPath)
      ? overrideTranscriptPath
      : getTranscriptPath(conversationId);
  if (!path) return { displayName: '', modelSlug: '', modelEnum: '' };
  let st = null;
  try {
    st = statSync(path);
  } catch {
    return { displayName: '', modelSlug: '', modelEnum: '' };
  }
  if (!st.size || st.size <= 0) return { displayName: '', modelSlug: '', modelEnum: '' };
  const fd = openSync(path, 'r');
  try {
    const minBackwardOffset = Math.max(0, st.size - TRANSCRIPT_MODEL_MAX_BACKWARD_BYTES);
    let cursor = st.size;
    let rightCarryBuf = null;
    while (cursor > minBackwardOffset) {
      const chunkStart = Math.max(minBackwardOffset, cursor - TRANSCRIPT_MODEL_TAIL_CHUNK_BYTES);
      const chunkLen = cursor - chunkStart;
      const chunkBuf = Buffer.allocUnsafe(chunkLen);
      const n = readExactBytes(fd, chunkBuf, chunkLen, chunkStart);
      const piece = n < chunkLen ? chunkBuf.subarray(0, n) : chunkBuf;
      const combined = rightCarryBuf ? Buffer.concat([piece, rightCarryBuf]) : piece;
      rightCarryBuf = null;

      let completeSlice = combined;
      if (chunkStart > 0) {
        const firstNl = combined.indexOf(0x0a);
        if (firstNl === -1) {
          rightCarryBuf = combined;
          cursor = chunkStart;
          continue;
        }
        rightCarryBuf = Buffer.from(combined.subarray(0, firstNl + 1));
        completeSlice = combined.subarray(firstNl + 1);
      }

      const steps = parsePrefilteredStepsFromBuffer(completeSlice, MODEL_LINE_PREFILTER_RE);
      if (steps.length > 0) {
        const sig = extractLatestModelSignalFromSteps(steps);
        if (sig.displayName || sig.modelSlug || sig.modelEnum) {
          return sig;
        }
      }
      cursor = chunkStart;
    }
    return { displayName: '', modelSlug: '', modelEnum: '' };
  } catch {
    return { displayName: '', modelSlug: '', modelEnum: '' };
  } finally {
    closeSync(fd);
  }
}

function toNonNegInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

const COMPACTION_STEP_TYPE_RE =
  /^(?:CHECKPOINT|COMPACTION|SUMMARIZATION|CORTEX_STEP_TYPE_CHECKPOINT|CORTEX_STEP_TYPE_COMPACTION|CORTEX_STEP_TYPE_SUMMARIZATION)$/i;

function createUsageAccumulator() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    contextTokens: 0,
    explicitCompacts: 0,
    dropCompacts: 0,
    prevUsedByModel: new Map(),
  };
}

function cloneUsageAccumulator(acc) {
  return {
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    contextTokens: acc.contextTokens,
    explicitCompacts: acc.explicitCompacts,
    dropCompacts: acc.dropCompacts,
    prevUsedByModel: new Map(acc.prevUsedByModel),
  };
}

function feedUsageStep(acc, step) {
  if (!step || typeof step !== 'object') return;

  if (typeof step.type === 'string' && COMPACTION_STEP_TYPE_RE.test(step.type)) {
    acc.explicitCompacts++;
    return;
  }

  if (step.type !== 'PLANNER_RESPONSE') return;
  const inp = toNonNegInt(step.input_tokens);
  const cache = toNonNegInt(step.cache_read_tokens);
  const out = toNonNegInt(step.output_tokens);

  acc.inputTokens += inp;
  acc.cacheReadTokens += cache;
  acc.outputTokens += out;

  const used = inp + cache;
  if (used > 0) {
    const modelKey = String(step.model || '').trim().toLowerCase() || '_default';
    const prevUsed = acc.prevUsedByModel.get(modelKey) || 0;
    if (prevUsed > 0 && used < prevUsed * 0.72 && prevUsed - used > 30000) {
      acc.dropCompacts++;
    }
    acc.prevUsedByModel.set(modelKey, used);
    acc.contextTokens = used;
  }
}

function finalizeUsageAccumulator(acc) {
  const totalTokens = acc.inputTokens + acc.cacheReadTokens + acc.outputTokens;
  if (totalTokens <= 0 && acc.contextTokens <= 0) return null;

  return {
    totalTokens,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    contextTokens: acc.contextTokens,
    compactLimit: 0,
    compactPercent: null,
    compactCount: Math.max(acc.explicitCompacts, acc.dropCompacts),
    source: 'transcript',
  };
}

/**
 * Extracts cumulative token usage, latest context occupancy, and compaction count
 * from parsed transcript.jsonl steps.
 */
export function extractUsageFromSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const acc = createUsageAccumulator();
  for (let i = 0; i < steps.length; i++) {
    feedUsageStep(acc, steps[i]);
  }
  return finalizeUsageAccumulator(acc);
}

function feedUsageRawLine(acc, line) {
  if (!USAGE_LINE_PREFILTER_RE.test(line) && !line.includes('\\u')) return;
  try {
    feedUsageStep(acc, JSON.parse(line));
  } catch {
    // Skip malformed or partial line
  }
}

/**
 * Reads token usage & compaction metrics from a conversation's transcript.jsonl as an offline
 * fallback when LS trajectory generator metadata is unavailable. Uses chunked streaming &
 * incremental tail parsing keyed by `{ ino, size, offset, headSig }`.
 */
export function extractTranscriptUsage(conversationId, overrideTranscriptPath = '') {
  const path =
    overrideTranscriptPath && existsSync(overrideTranscriptPath)
      ? overrideTranscriptPath
      : getTranscriptPath(conversationId);
  const quickStamp = path ? fileStamp(path) : '';
  if (!quickStamp) return null;

  const cacheKey = overrideTranscriptPath || conversationId;
  const cached = lruGet(usageCache, cacheKey);
  if (cached && cached.stamp === quickStamp) return cached.usage;

  let usage = null;
  let committedAcc = null;
  let ino = '';
  let size = 0;
  let stamp = quickStamp;
  let committedOffset = 0;
  let headSig = '';
  let headSigLen = 0;

  try {
    const fd = openSync(path, 'r');
    try {
      const st = fstatSync(fd);
      ino = String(st.ino ?? '');
      size = st.size;
      stamp = `${st.mtimeMs}:${st.size}`;
      const headBuf = readFileHeadSigBytes(fd, size);
      headSig = headBuf.toString('base64');
      headSigLen = headBuf.length;

      const startOffset = canResumeIncrementalCache(cached, ino, size, headBuf)
        ? cached.offset
        : 0;
      committedAcc =
        startOffset > 0 && cached?.acc
          ? cloneUsageAccumulator(cached.acc)
          : createUsageAccumulator();

      const lineHandler = (line) => feedUsageRawLine(committedAcc, line);
      let scanRes;
      if (startOffset === 0 && size > TRANSCRIPT_EXTREME_COLD_BYTES) {
        scanFileLinesInRange(fd, 0, TRANSCRIPT_EXTREME_HEAD_BYTES, lineHandler, {
          finalizeUnterminated: false,
        });
        const tailStart = Math.max(
          TRANSCRIPT_EXTREME_HEAD_BYTES,
          size - TRANSCRIPT_EXTREME_TAIL_BYTES,
        );
        scanRes = scanColdBoundedTailWithDropCheck(fd, tailStart, size, lineHandler, true);
      } else {
        scanRes = scanFileLinesInRange(fd, startOffset, size, lineHandler, {
          finalizeUnterminated: true,
        });
      }

      committedOffset = scanRes.committedOffset;
      if (scanRes.trailingLine) {
        const finalAcc = cloneUsageAccumulator(committedAcc);
        feedUsageRawLine(finalAcc, scanRes.trailingLine);
        usage = finalizeUsageAccumulator(finalAcc);
      } else {
        usage = finalizeUsageAccumulator(committedAcc);
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    committedAcc = createUsageAccumulator();
    usage = null;
  }

  lruSet(
    usageCache,
    cacheKey,
    {
      stamp,
      usage,
      acc: committedAcc,
      ino,
      size,
      offset: committedOffset,
      headSig,
      headSigLen,
    },
    TRANSCRIPT_CACHE_MAX_ENTRIES,
  );
  return usage;
}

export function parseStepTimestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  const str = String(value).trim();
  if (!str) return null;
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function isExecutionWorkStep(step) {
  if (!step || typeof step !== 'object') return false;
  const type = typeof step.type === 'string' ? step.type : '';
  return (
    type === 'PLANNER_RESPONSE' ||
    type === 'GENERIC' ||
    COMPACTION_STEP_TYPE_RE.test(type)
  );
}

const DURATION_STOP_BEFORE_KEY_RE = /"(?:content|thinking|tool_calls|args|result|error)"\s*:/;
const DURATION_GENERIC_TYPE_RE = /(?:^\{|,)\s*"type"\s*:\s*"GENERIC"\s*[,}]/;
const DURATION_TS_HEAD_RE = /(?:^|[,{])\s*"(?:created_at|timestamp)"\s*:\s*(?:"([^"\\]{4,64})"|(\d+(?:\.\d+)?))\s*[,}]/;
const DURATION_TS_TAIL_RE = /,\s*"(?:created_at|timestamp)"\s*:\s*(?:"([^"\\]{4,64})"|(\d+(?:\.\d+)?))\s*\}$/;

function createDurationAccumulator() {
  return {
    turns: [],
    hasAnyTimestamp: false,
    lastStepMs: null,
  };
}

function cloneDurationAccumulator(acc) {
  return {
    turns: Array.isArray(acc?.turns) ? acc.turns.map((t) => ({ ...t })) : [],
    hasAnyTimestamp: Boolean(acc?.hasAnyTimestamp),
    lastStepMs: acc?.lastStepMs ?? null,
  };
}

function feedDurationTimestampOnly(acc, stepMs, isExecution = true) {
  if (stepMs !== null) {
    acc.hasAnyTimestamp = true;
    acc.lastStepMs = acc.lastStepMs === null ? stepMs : Math.max(acc.lastStepMs, stepMs);
  }
  if (acc.turns.length === 0) {
    if (!isExecution) return;
    acc.turns.push({
      startMs: stepMs,
      lastNonUserMs: stepMs,
      hasNonUserStep: true,
    });
    return;
  }
  const currentTurn = acc.turns[acc.turns.length - 1];
  currentTurn.hasNonUserStep = true;
  if (currentTurn.startMs === null && stepMs !== null) {
    currentTurn.startMs = stepMs;
  }
  if (stepMs !== null) {
    currentTurn.lastNonUserMs =
      currentTurn.lastNonUserMs === null
        ? stepMs
        : Math.max(currentTurn.lastNonUserMs, stepMs);
  }
}

function feedDurationStep(acc, step) {
  if (!step || typeof step !== 'object') return;
  const stepMs = parseStepTimestampMs(step.created_at ?? step.timestamp);
  if (stepMs !== null) {
    acc.hasAnyTimestamp = true;
    acc.lastStepMs = acc.lastStepMs === null ? stepMs : Math.max(acc.lastStepMs, stepMs);
  }

  if (isUserTurnBoundaryStep(step)) {
    acc.turns.push({
      startMs: stepMs,
      lastNonUserMs: null,
      hasNonUserStep: false,
    });
    return;
  }

  feedDurationTimestampOnly(acc, stepMs, isExecutionWorkStep(step));
}

function tryFeedDurationGenericFast(acc, line) {
  if (!line || line.length < 2) return false;
  if (line.charCodeAt(0) !== 0x7b || line.charCodeAt(line.length - 1) !== 0x7d) return false;
  const headSlice = line.slice(0, Math.min(line.length, 320));
  const stopIdx = headSlice.search(DURATION_STOP_BEFORE_KEY_RE);
  const probe = stopIdx >= 0 ? headSlice.slice(0, stopIdx) : headSlice;
  if (probe.includes('\\') || !DURATION_GENERIC_TYPE_RE.test(probe)) {
    return false;
  }
  if (!line.includes('"created_at"') && !line.includes('"timestamp"')) {
    feedDurationTimestampOnly(acc, null, true);
    return true;
  }
  let tsMatch = DURATION_TS_HEAD_RE.exec(probe);
  if (!tsMatch) {
    const tail = line.slice(Math.max(0, line.length - 180));
    if (!tail.includes('\\')) {
      tsMatch = DURATION_TS_TAIL_RE.exec(tail);
    }
  }
  if (!tsMatch) return false;
  const stepMs = parseStepTimestampMs(tsMatch[1] ?? tsMatch[2]);
  if (stepMs === null) return false;
  feedDurationTimestampOnly(acc, stepMs, true);
  return true;
}

function feedDurationRawLine(acc, line) {
  if (tryFeedDurationGenericFast(acc, line)) return;
  try {
    feedDurationStep(acc, JSON.parse(line));
  } catch {
    // Skip malformed or partial line
  }
}

/**
 * Parses static per-user-turn time boundaries from transcript.jsonl steps (without any dynamic
 * clock assumptions so results can be cached purely by file `mtimeMs:size`).
 */
export function parseDurationTurnsFromSteps(steps) {
  const acc = createDurationAccumulator();
  if (!Array.isArray(steps) || steps.length === 0) {
    return acc;
  }
  for (let i = 0; i < steps.length; i++) {
    feedDurationStep(acc, steps[i]);
  }
  return acc;
}

export function computeDurationFromParsedTurns(
  parsed,
  {
    fallbackCreatedAt = '',
    fallbackCompletedAt = '',
    isRunning = false,
    nowMs = Date.now(),
    pendingTurnStartedAt = '',
    hasFile = false,
    transcriptSource = 'transcript',
  } = {},
) {
  const safeNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const rawTurns = Array.isArray(parsed?.turns) ? parsed.turns : [];
  const turns = rawTurns.map((t) => ({ ...t }));
  const pendingStartMs = parseStepTimestampMs(pendingTurnStartedAt);
  const lastStepMs = parsed?.lastStepMs ?? null;

  if (
    isRunning &&
    pendingStartMs !== null &&
    (lastStepMs === null || pendingStartMs > lastStepMs)
  ) {
    if (turns.length > 0 && turns[turns.length - 1].startMs === null) {
      turns[turns.length - 1].startMs = pendingStartMs;
    } else {
      turns.push({
        startMs: pendingStartMs,
        lastNonUserMs: null,
        hasNonUserStep: false,
      });
    }
  }

  const hasTranscriptTimestamps = Boolean(parsed?.hasAnyTimestamp) && rawTurns.length > 0;
  if (hasTranscriptTimestamps && turns.length > 0) {
    let completedMs = 0;
    if (isRunning) {
      for (let i = 0; i < turns.length - 1; i++) {
        const turn = turns[i];
        if (turn.startMs !== null && turn.lastNonUserMs !== null) {
          completedMs += Math.max(0, turn.lastNonUserMs - turn.startMs);
        }
      }
      const activeTurn = turns[turns.length - 1];
      const activeStartMs =
        activeTurn.startMs !== null
          ? activeTurn.startMs
          : pendingStartMs !== null
            ? pendingStartMs
            : turns.length === 1
              ? parseStepTimestampMs(fallbackCreatedAt)
              : null;
      const currentTurnMs = activeStartMs !== null ? Math.max(0, safeNowMs - activeStartMs) : 0;
      return {
        totalMs: completedMs + currentTurnMs,
        completedMs,
        currentTurnMs,
        activeRunStartedAt: activeStartMs,
        turns: turns.length,
        source: transcriptSource,
      };
    } else {
      let lastTurnMs = 0;
      for (let i = 0; i < turns.length; i++) {
        const turn = turns[i];
        const dur =
          turn.startMs !== null && turn.lastNonUserMs !== null
            ? Math.max(0, turn.lastNonUserMs - turn.startMs)
            : 0;
        completedMs += dur;
        lastTurnMs = dur;
      }
      return {
        totalMs: completedMs,
        completedMs,
        currentTurnMs: lastTurnMs,
        activeRunStartedAt: null,
        turns: turns.length,
        source: transcriptSource,
      };
    }
  }

  const fallbackStartMs = parseStepTimestampMs(fallbackCreatedAt);
  if (fallbackStartMs === null) {
    return {
      totalMs: 0,
      completedMs: 0,
      currentTurnMs: 0,
      activeRunStartedAt: null,
      turns: turns.length,
      source: hasFile ? 'transcript' : 'none',
    };
  }

  if (isRunning) {
    const activeStartMs =
      pendingStartMs !== null && pendingStartMs > fallbackStartMs
        ? pendingStartMs
        : fallbackStartMs;
    const currentTurnMs = Math.max(0, safeNowMs - activeStartMs);
    return {
      totalMs: currentTurnMs,
      completedMs: 0,
      currentTurnMs,
      activeRunStartedAt: activeStartMs,
      turns: Math.max(1, turns.length),
      source: 'fallback',
    };
  }

  const fallbackEndMs = parseStepTimestampMs(fallbackCompletedAt);
  const totalMs = fallbackEndMs !== null ? Math.max(0, fallbackEndMs - fallbackStartMs) : 0;
  return {
    totalMs,
    completedMs: totalMs,
    currentTurnMs: totalMs,
    activeRunStartedAt: null,
    turns: fallbackEndMs !== null ? Math.max(1, turns.length) : turns.length,
    source: 'fallback',
  };
}

/**
 * Extracts active execution duration (excluding inter-turn idle waits) from lightweight
 * `transcript.jsonl` with an `mtimeMs:size` LRU cache and incremental `{ ino, size, offset, headSig }`
 * chunked streaming. Never reads `transcript_full.jsonl`.
 */
export function extractTranscriptDuration(
  conversationId,
  {
    fallbackCreatedAt = '',
    fallbackCompletedAt = '',
    isRunning = false,
    nowMs = Date.now(),
    pendingTurnStartedAt = '',
    overrideTranscriptPath = '',
  } = {},
) {
  const path =
    overrideTranscriptPath && existsSync(overrideTranscriptPath)
      ? overrideTranscriptPath
      : getTranscriptPath(conversationId);
  const quickStamp = path ? fileStamp(path) : '';

  if (!quickStamp) {
    return computeDurationFromParsedTurns(
      { turns: [], hasAnyTimestamp: false, lastStepMs: null },
      {
        fallbackCreatedAt,
        fallbackCompletedAt,
        isRunning,
        nowMs,
        pendingTurnStartedAt,
        hasFile: false,
      },
    );
  }

  const cacheKey = overrideTranscriptPath || conversationId;
  const cached = lruGet(durationCache, cacheKey);
  let parsed = cached && cached.stamp === quickStamp ? cached.parsed : null;

  if (!parsed) {
    let committedAcc = null;
    let ino = '';
    let size = 0;
    let stamp = quickStamp;
    let committedOffset = 0;
    let headSig = '';
    let headSigLen = 0;

    try {
      const fd = openSync(path, 'r');
      try {
        const st = fstatSync(fd);
        ino = String(st.ino ?? '');
        size = st.size;
        stamp = `${st.mtimeMs}:${st.size}`;
        const headBuf = readFileHeadSigBytes(fd, size);
        headSig = headBuf.toString('base64');
        headSigLen = headBuf.length;

        const startOffset = canResumeIncrementalCache(cached, ino, size, headBuf)
          ? cached.offset
          : 0;
        const baseAcc = startOffset > 0 ? (cached?.acc ?? cached?.parsed) : null;
        committedAcc = baseAcc ? cloneDurationAccumulator(baseAcc) : createDurationAccumulator();

        const lineHandler = (line) => feedDurationRawLine(committedAcc, line);
        let scanRes;
        if (startOffset === 0 && size > TRANSCRIPT_EXTREME_COLD_BYTES) {
          scanFileLinesInRange(fd, 0, TRANSCRIPT_EXTREME_HEAD_BYTES, lineHandler, {
            finalizeUnterminated: false,
          });
          const tailStart = Math.max(
            TRANSCRIPT_EXTREME_HEAD_BYTES,
            size - TRANSCRIPT_EXTREME_TAIL_BYTES,
          );
          scanRes = scanColdBoundedTailWithDropCheck(fd, tailStart, size, lineHandler, true);
        } else {
          scanRes = scanFileLinesInRange(fd, startOffset, size, lineHandler, {
            finalizeUnterminated: true,
          });
        }

        committedOffset = scanRes.committedOffset;
        if (scanRes.trailingLine) {
          parsed = cloneDurationAccumulator(committedAcc);
          feedDurationRawLine(parsed, scanRes.trailingLine);
        } else {
          parsed = committedAcc;
          committedAcc = null;
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      parsed = createDurationAccumulator();
      committedAcc = null;
    }

    lruSet(
      durationCache,
      cacheKey,
      {
        stamp,
        parsed,
        ...(committedAcc ? { acc: committedAcc } : {}),
        ino,
        size,
        offset: committedOffset,
        headSig,
        headSigLen,
      },
      TRANSCRIPT_CACHE_MAX_ENTRIES,
    );
  }

  return computeDurationFromParsedTurns(parsed, {
    fallbackCreatedAt,
    fallbackCompletedAt,
    isRunning,
    nowMs,
    pendingTurnStartedAt,
    hasFile: true,
  });
}

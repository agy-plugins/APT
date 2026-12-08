import {
  closeSync,
  fstatSync,
  openSync,
  promises as fsPromises,
  readdirSync,
  readSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { sanitizeAttachmentName } from '../transcript.mjs';
import {
  CLAUDE_MODEL_SLUG_RE,
  CLAUDE_SESSION_ID_RE,
  formatClaudeModelDisplay,
  getClaudeConfigDir,
  resolveClaudeCompactLimit,
} from './claude-client.mjs';
import {
  extractToolResultText,
  summarizeClaudeToolUse,
} from './claude-events.mjs';
import { redactPotentialSecrets } from './codex-client.mjs';
import { normalizeTodoStatus } from './codex-events.mjs';
import {
  buildDetailStamp,
  buildProjectPathMatcher,
  buildTitleFromUserPrompt,
  DETAIL_HEAD_PRESERVE_BYTES,
  extractEventTimestamp,
  inspectSafeNonSymlinkEntryWithin,
  inspectSafeNonSymlinkEntryWithinAsync,
  isPathWithinRealBoundary,
  lruGet,
  lruSet,
  MAX_HEADER_META_BYTES,
  MAX_ROLLOUT_DETAIL_BYTES,
  MAX_SUMMARY_SCAN_BYTES,
  MAX_TIMELINE_EVENTS,
  normalizePathForProjectMatch,
  parseJsonLinesFromBuffer,
  resolveNowMs,
  safeLstat,
  safeLstatAsync,
  safeRealpath,
  safeRealpathAsync,
  sanitizeAndRedactMultiline,
  sanitizeDisplay,
  sanitizeSafeCwd,
  TAIL_SUMMARY_PEEK_BYTES,
  truncateHeadAndTail,
  yieldToEventLoop,
} from './codex-external-sessions.mjs';

export const DEFAULT_EXTERNAL_CLAUDE_SESSIONS_TTL_MS = 15_000;
export const MAX_CLAUDE_DETAIL_BYTES = MAX_ROLLOUT_DETAIL_BYTES; // 4 MB
export const MAX_SESSIONS_INDEX_BYTES = 4 * 1024 * 1024; // 4 MB cap for sessions-index.json
export {
  DETAIL_HEAD_PRESERVE_BYTES,
  MAX_HEADER_META_BYTES,
  MAX_SUMMARY_SCAN_BYTES,
  MAX_TIMELINE_EVENTS,
  TAIL_SUMMARY_PEEK_BYTES,
};

const READ_CHUNK_BYTES = 64 * 1024;
const FILE_META_CACHE_MAX = 8192;
const DIR_SCAN_CACHE_MAX = 64;
const SESSION_FILE_INDEX_MAX = 8192;
const ASYNC_SCAN_BATCH_SIZE = 16;
const ASYNC_WALK_YIELD_EVERY = 32;
const MAX_SUMMARY_SINGLE_LINE_BYTES = 2 * 1024 * 1024;
const HEADER_LINE_PREFIX_BYTES = 32 * 1024;
const BASE64_OMIT_THRESHOLD = 1024;
const PREFIX_TARGET_KEYS = new Set([
  'cwd',
  'isSidechain',
  'type',
  'gitBranch',
  'git_branch',
  'version',
  'timestamp',
]);
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const NON_DIALOGUE_EVENT_TYPES = new Set(['file-history-snapshot', 'progress', 'queue-operation']);
const DIALOGUE_CLASS_EVENT_TYPES = new Set([
  'user',
  'assistant',
  'system',
  'summary',
  'custom-title',
  'result',
]);

const fileMetaCache = new Map(); // `${realFilePath}|${mtimeMs}|${size}` -> cached meta entry
const dirScanCache = new Map(); // scopeSig -> { expiresAt, sessions }
const dirScanInFlight = new Map(); // scopeSig -> Promise
const sessionFileIndex = new Map(); // `${realProjectsRoot}\0${sidLower}` -> { filePath, fileName, projectDir, stamp }
let sessionIndexHits = 0;
let sessionIndexMisses = 0;
let sessionWalkCount = 0;

export function resetExternalClaudeSessionsCache() {
  fileMetaCache.clear();
  dirScanCache.clear();
  dirScanInFlight.clear();
  sessionFileIndex.clear();
  sessionIndexHits = 0;
  sessionIndexMisses = 0;
  sessionWalkCount = 0;
}

export function getExternalClaudeSessionCacheStats() {
  return {
    fileMetaSize: fileMetaCache.size,
    dirScanSize: dirScanCache.size,
    sessionFileIndexSize: sessionFileIndex.size,
    indexHits: sessionIndexHits,
    indexMisses: sessionIndexMisses,
    walkCount: sessionWalkCount,
  };
}

function toNonNegInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/**
 * Validates whether a filename is a top-level Claude Code main session JSONL file,
 * explicitly rejecting `agent-*.jsonl` and non-UUID/session-ID names.
 */
export function parseClaudeSessionFilename(fileName) {
  const name = String(fileName || '').trim();
  if (!/\.jsonl$/i.test(name)) return '';
  const stem = name.slice(0, -6);
  if (!stem || /^agent-/i.test(stem) || !CLAUDE_SESSION_ID_RE.test(stem)) {
    return '';
  }
  return stem;
}

/**
 * Validates an external Claude Code session ID, rejecting empty values, `agent-*` IDs,
 * and IDs outside `CLAUDE_SESSION_ID_RE`.
 */
export function isValidExternalClaudeSessionId(rawId) {
  const clean = String(rawId || '').trim();
  if (!clean || /^agent-/i.test(clean)) return false;
  return CLAUDE_SESSION_ID_RE.test(clean);
}

/**
 * Resolves the external Claude Code projects root (`$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`),
 * allowing explicit test injection via `projectsDir` or `claudeConfigDir`.
 */
export function getClaudeProjectsDir({
  projectsDir = '',
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const explicitProjects = String(projectsDir || '').trim();
  if (explicitProjects) return resolve(explicitProjects);
  const explicitConfig = String(claudeConfigDir || '').trim();
  const baseConfig = explicitConfig ? resolve(explicitConfig) : getClaudeConfigDir(env, homeDir);
  return join(baseConfig, 'projects');
}

/**
 * Strips Claude Code internal wrapper tags (`<system-reminder>`, `<command-name>`,
 * `<command-message>`, `<command-args>`, `<local-command-*>`) before rendering or title extraction.
 */
export function stripClaudeWrapperTags(raw) {
  let s = String(raw ?? '');
  if (!s) return '';
  s = s.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '');
  s = s.replace(/<command-name\b[^>]*>[\s\S]*?<\/command-name>/gi, '');
  s = s.replace(/<command-message\b[^>]*>[\s\S]*?<\/command-message>/gi, '');
  s = s.replace(/<command-args\b[^>]*>[\s\S]*?<\/command-args>/gi, '');
  s = s.replace(/<local-command-[a-zA-Z0-9_-]*\b[^>]*>[\s\S]*?<\/local-command-[a-zA-Z0-9_-]*>/gi, '');
  return s.trim();
}

function buildSingleLineTitle(rawText, { useCardSummary = false } = {}) {
  const stripped = stripClaudeWrapperTags(rawText);
  if (!stripped) return '';
  const clean = sanitizeDisplay(
    redactPotentialSecrets(
      stripped.replace(/\r?\n+/g, ' ').replace(/\s{2,}/g, ' ').trim(),
    ),
  );
  if (!clean) return '';
  const summary = useCardSummary
    ? buildTitleFromUserPrompt(stripped)
    : clean;
  if (!summary) return '';
  if (summary.length <= 120) return summary;
  return `${summary.slice(0, 117).trimEnd()}...`;
}

function extractIsoTimestamp(rawVal) {
  if (typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal > 0) {
    try {
      return new Date(rawVal).toISOString();
    } catch {
      return '';
    }
  }
  const s = String(rawVal || '').trim();
  if (!s) return '';
  return Number.isFinite(Date.parse(s)) ? s : '';
}

function parseSessionsIndexJson(rawText) {
  const map = new Map();
  let parsed = null;
  try {
    parsed = JSON.parse(String(rawText || ''));
  } catch {
    return map;
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)
      ? parsed.entries
      : [];
  for (const item of entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const sid = String(item.sessionId || item.session_id || item.id || '').trim();
    if (!isValidExternalClaudeSessionId(sid)) continue;
    const sidLower = sid.toLowerCase();
    if (UNSAFE_OBJECT_KEYS.has(sidLower)) continue;

    const projectPath = sanitizeSafeCwd(item.projectPath || item.project_path || item.cwd || '');
    const customTitle = buildSingleLineTitle(item.customTitle || item.custom_title || '');
    const summary = buildSingleLineTitle(item.summary || '');
    const rawFirst = stripClaudeWrapperTags(item.firstPrompt || item.first_prompt || '');
    const firstPrompt =
      rawFirst && !/^no\s+prompt$/i.test(rawFirst.trim())
        ? buildSingleLineTitle(rawFirst, { useCardSummary: true })
        : '';
    const gitBranch = sanitizeDisplay(item.gitBranch || item.git_branch || '');
    const created = extractIsoTimestamp(item.created || item.createdAt || '');
    const modified = extractIsoTimestamp(item.modified || item.updatedAt || '');
    const isSidechain = item.isSidechain === true;

    map.set(sidLower, {
      sessionId: sid,
      projectPath,
      customTitle,
      summary,
      firstPrompt,
      gitBranch,
      created,
      modified,
      isSidechain,
    });
  }
  return map;
}

function readSessionsIndexMapSync(projectDirRealPath) {
  const empty = new Map();
  if (!projectDirRealPath) return empty;
  const idxPath = join(projectDirRealPath, 'sessions-index.json');
  const checked = inspectSafeNonSymlinkEntryWithin(idxPath, projectDirRealPath, 'file');
  if (!checked) return empty;
  const size = Number(checked.stat.size) || 0;
  if (size <= 0 || size > MAX_SESSIONS_INDEX_BYTES) return empty;

  let fd = null;
  try {
    fd = openSync(checked.realPath, 'r');
    const st = fstatSync(fd);
    const actualSize = Number(st.size) || 0;
    if (!st.isFile() || actualSize <= 0 || actualSize > MAX_SESSIONS_INDEX_BYTES) {
      return empty;
    }
    const buf = Buffer.allocUnsafe(actualSize);
    let totalRead = 0;
    while (totalRead < actualSize) {
      const n = readSync(fd, buf, totalRead, actualSize - totalRead, totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    return parseSessionsIndexJson(buf.subarray(0, totalRead).toString('utf8'));
  } catch {
    return empty;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

async function readSessionsIndexMapAsync(projectDirRealPath) {
  const empty = new Map();
  if (!projectDirRealPath) return empty;
  const idxPath = join(projectDirRealPath, 'sessions-index.json');
  const checked = await inspectSafeNonSymlinkEntryWithinAsync(idxPath, projectDirRealPath, 'file');
  if (!checked) return empty;
  const size = Number(checked.stat.size) || 0;
  if (size <= 0 || size > MAX_SESSIONS_INDEX_BYTES) return empty;

  let fh = null;
  try {
    fh = await fsPromises.open(checked.realPath, 'r');
    const st = await fh.stat();
    const actualSize = Number(st.size) || 0;
    if (!st.isFile() || actualSize <= 0 || actualSize > MAX_SESSIONS_INDEX_BYTES) {
      return empty;
    }
    const buf = Buffer.allocUnsafe(actualSize);
    let totalRead = 0;
    while (totalRead < actualSize) {
      const { bytesRead } = await fh.read(buf, totalRead, actualSize - totalRead, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    return parseSessionsIndexJson(buf.subarray(0, totalRead).toString('utf8'));
  } catch {
    return empty;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

function getOrReadDirIndexMapSync(projectDirRealPath, dirIndexCache) {
  if (!projectDirRealPath) return new Map();
  if (dirIndexCache && dirIndexCache.has(projectDirRealPath)) {
    return dirIndexCache.get(projectDirRealPath);
  }
  const map = readSessionsIndexMapSync(projectDirRealPath);
  if (dirIndexCache) dirIndexCache.set(projectDirRealPath, map);
  return map;
}

async function getOrReadDirIndexMapAsync(projectDirRealPath, dirIndexCache) {
  if (!projectDirRealPath) return new Map();
  if (dirIndexCache && dirIndexCache.has(projectDirRealPath)) {
    return dirIndexCache.get(projectDirRealPath);
  }
  const map = await readSessionsIndexMapAsync(projectDirRealPath);
  if (dirIndexCache) dirIndexCache.set(projectDirRealPath, map);
  return map;
}

function resolveClaudeImageDisplayName(block, idx = 0) {
  const fallback = `image-${idx + 1}.png`;
  if (!block || typeof block !== 'object') return fallback;
  const explicitName = String(block.name || block.filename || block.title || '').trim();
  if (explicitName) return sanitizeAttachmentName(explicitName, 'png');
  const src = block.source && typeof block.source === 'object' ? block.source : null;
  const media = String(src?.media_type || block.media_type || '').trim().toLowerCase();
  const m = media.match(/^image\/([a-z0-9.+-]+)$/i);
  if (m) {
    const ext = m[1] === 'jpeg' ? 'jpg' : m[1].replace(/[^a-z0-9]/g, '') || 'png';
    return `image-${idx + 1}.${ext}`;
  }
  const url = String(src?.url || block.url || '').trim();
  if (url && !url.startsWith('data:')) {
    const tail = url.split(/[?#]/)[0].replace(/\\/g, '/').split('/').pop() || '';
    if (tail) return sanitizeAttachmentName(tail, 'png');
  }
  return fallback;
}

function extractUserMessageContentAndImages(content) {
  if (typeof content === 'string') {
    const cleanText = sanitizeAndRedactMultiline(stripClaudeWrapperTags(content)).trim();
    return { text: cleanText, attachments: [] };
  }
  if (!Array.isArray(content)) {
    return { text: '', attachments: [] };
  }
  const textParts = [];
  const attachments = [];
  for (const block of content) {
    if (typeof block === 'string') {
      const cleaned = stripClaudeWrapperTags(block);
      if (cleaned) textParts.push(cleaned);
      continue;
    }
    if (!block || typeof block !== 'object') continue;
    const bType = String(block.type || '').trim().toLowerCase();
    if (bType === 'tool_result') continue;
    if (bType === 'image') {
      if (attachments.length < 16) {
        const omitted = Number(block.source?.omittedBase64Bytes) || 0;
        attachments.push({
          kind: 'image',
          name: resolveClaudeImageDisplayName(block, attachments.length),
          ...(block.source?.media_type ? { mediaType: sanitizeDisplay(block.source.media_type) } : {}),
          ...(omitted > 0 ? { sizeBytes: omitted } : {}),
          isImage: true,
          readOnly: true,
        });
      }
      continue;
    }
    if (bType === 'text' || typeof block.text === 'string' || typeof block.input_text === 'string') {
      const rawTxt = block.text ?? block.input_text ?? '';
      const cleaned = stripClaudeWrapperTags(rawTxt);
      if (cleaned) textParts.push(cleaned);
    }
  }
  return {
    text: sanitizeAndRedactMultiline(textParts.join('\n\n')).trim(),
    attachments,
  };
}

function isClaudeModelSlugValid(rawModel) {
  const s = String(rawModel || '').trim();
  if (!s || s === '<synthetic>') return false;
  return CLAUDE_MODEL_SLUG_RE.test(s);
}

function parseClaudeSummaryLine(obj, state) {
  if (!obj || typeof obj !== 'object') return;
  const evType = String(obj.type || '').trim();
  if (NON_DIALOGUE_EVENT_TYPES.has(evType)) {
    return;
  }
  if (obj.isSidechain === true) {
    state.sidechainEventCount += 1;
    return;
  }
  if (DIALOGUE_CLASS_EVENT_TYPES.has(evType)) {
    state.nonSidechainEventCount += 1;
  }

  const ts = extractEventTimestamp(obj);
  if (ts) {
    if (!state.createdAt) state.createdAt = ts;
    state.updatedAt = ts;
  }

  if (!state.cwd && obj.cwd) {
    const safeCwd = sanitizeSafeCwd(obj.cwd);
    if (safeCwd) state.cwd = safeCwd;
  }

  const branch = String(obj.gitBranch || obj.git_branch || '').trim();
  if (branch) {
    state.branch = sanitizeDisplay(branch);
  }
  if (obj.version && !state.cliVersion) {
    state.cliVersion = sanitizeDisplay(obj.version);
  }

  if (evType === 'custom-title') {
    const rawCustom = obj.customTitle ?? obj.custom_title ?? obj.title ?? obj.text ?? '';
    const customTitle = buildSingleLineTitle(rawCustom);
    if (customTitle) state.customTitle = customTitle;
    return;
  }

  if (evType === 'summary') {
    const rawSummary = obj.summary ?? obj.text ?? '';
    const summaryTitle = buildSingleLineTitle(rawSummary);
    if (summaryTitle) state.summaryTitle = summaryTitle;
    return;
  }

  if (evType === 'system') {
    if (isClaudeModelSlugValid(obj.model)) {
      state.model = sanitizeDisplay(obj.model);
    }
    return;
  }

  if (evType === 'assistant') {
    if (obj.isMeta === true || obj.isApiErrorMessage === true) return;
    const msg = obj.message && typeof obj.message === 'object' ? obj.message : obj;
    if (isClaudeModelSlugValid(msg.model)) {
      state.model = sanitizeDisplay(msg.model);
    }
    return;
  }

  if (evType === 'user') {
    if (obj.isMeta === true || obj.isCompactSummary === true) return;
    if (!state.firstUserTitle) {
      const msg = obj.message && typeof obj.message === 'object' ? obj.message : obj;
      const { text } = extractUserMessageContentAndImages(msg.content ?? obj.content);
      if (text) {
        const t = buildSingleLineTitle(text, { useCardSummary: true });
        if (t) state.firstUserTitle = t;
      }
    }
  }
}

function scanJsonStringEnd(str, quoteIdx) {
  let i = quoteIdx + 1;
  while (i < str.length) {
    const code = str.charCodeAt(i);
    if (code === 0x5c) {
      i += 2;
      continue;
    }
    if (code === 0x22) {
      return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Safely extracts top-level (`depth === 1`) JSON literal metadata (`cwd`, `isSidechain`,
 * `type`, `gitBranch`, `version`, `timestamp`) from a bounded UTF-8 line prefix without
 * matching keys inside nested `message` payloads or buffering multi-megabyte lines.
 */
function scanClaudeLinePrefixMeta(prefixBuf) {
  const out = {
    cwd: '',
    isSidechain: null,
    evType: '',
    branch: '',
    cliVersion: '',
    timestamp: '',
  };
  if (!prefixBuf || prefixBuf.length === 0) return out;
  let firstCamelBranch = '';
  let firstSnakeBranch = '';
  const str = prefixBuf.subarray(0, HEADER_LINE_PREFIX_BYTES).toString('utf8');
  let i = 0;
  while (i < str.length && str.charCodeAt(i) <= 0x20) i += 1;
  if (i >= str.length || str[i] !== '{') return out;
  i += 1;

  while (i < str.length) {
    while (i < str.length && (str.charCodeAt(i) <= 0x20 || str[i] === ',')) i += 1;
    if (i >= str.length || str[i] === '}') break;
    if (str[i] !== '"') break;
    const keyEnd = scanJsonStringEnd(str, i);
    if (keyEnd === -1) break;
    let key = '';
    try {
      key = JSON.parse(str.slice(i, keyEnd + 1));
    } catch {
      break;
    }
    i = keyEnd + 1;
    while (i < str.length && str.charCodeAt(i) <= 0x20) i += 1;
    if (i >= str.length || str[i] !== ':') break;
    i += 1;
    while (i < str.length && str.charCodeAt(i) <= 0x20) i += 1;
    if (i >= str.length) break;

    const ch = str[i];
    if (ch === '{' || ch === '[') {
      let subDepth = 1;
      let truncated = false;
      i += 1;
      while (i < str.length && subDepth > 0) {
        const c = str[i];
        if (c === '"') {
          const sEnd = scanJsonStringEnd(str, i);
          if (sEnd === -1) {
            truncated = true;
            break;
          }
          i = sEnd + 1;
        } else if (c === '{' || c === '[') {
          subDepth += 1;
          i += 1;
        } else if (c === '}' || c === ']') {
          subDepth -= 1;
          i += 1;
        } else {
          i += 1;
        }
      }
      if (truncated || subDepth > 0) break;
      continue;
    }

    if (ch === '"') {
      const valEnd = scanJsonStringEnd(str, i);
      if (valEnd === -1) break;
      if (PREFIX_TARGET_KEYS.has(key)) {
        try {
          const val = JSON.parse(str.slice(i, valEnd + 1));
          if (typeof val === 'string') {
            if (key === 'cwd' && !out.cwd) {
              out.cwd = sanitizeSafeCwd(val);
            } else if (key === 'type' && !out.evType) {
              out.evType = val.trim();
            } else if (key === 'gitBranch' && val.trim() && !firstCamelBranch) {
              firstCamelBranch = sanitizeDisplay(val);
            } else if (key === 'git_branch' && val.trim() && !firstSnakeBranch) {
              firstSnakeBranch = sanitizeDisplay(val);
            } else if (key === 'version' && val && !out.cliVersion) {
              out.cliVersion = sanitizeDisplay(val);
            } else if (key === 'timestamp' && !out.timestamp) {
              out.timestamp = extractIsoTimestamp(val);
            }
          }
        } catch {
          // Ignore malformed quoted literal
        }
      }
      i = valEnd + 1;
      continue;
    }

    const valStart = i;
    while (i < str.length && str[i] !== ',' && str[i] !== '}' && str.charCodeAt(i) > 0x20) {
      i += 1;
    }
    const prim = str.slice(valStart, i);
    if (key === 'isSidechain') {
      if (prim === 'true') out.isSidechain = true;
      else if (prim === 'false') out.isSidechain = false;
    } else if (key === 'timestamp' && !out.timestamp && /^\d{10,16}$/.test(prim)) {
      out.timestamp = extractIsoTimestamp(Number(prim));
    }
  }
  out.branch = firstCamelBranch || firstSnakeBranch;
  return out;
}

function createClaudeSummaryConsumer(fileEntry, matcher = null, fallbackCwd = '') {
  const { fileName, fileStat, fileSid } = fileEntry;
  const statSize = Number(fileStat.size) || 0;
  const mtimeMs = Number(fileStat.mtimeMs) || 0;
  const mtimeIso = mtimeMs > 0 ? new Date(mtimeMs).toISOString() : '';
  const state = {
    sessionId: fileSid || parseClaudeSessionFilename(fileName),
    cwd: '',
    createdAt: '',
    updatedAt: '',
    cliVersion: '',
    branch: '',
    model: '',
    customTitle: '',
    summaryTitle: '',
    firstUserTitle: '',
    sidechainEventCount: 0,
    nonSidechainEventCount: 0,
    summaryScannedComplete: false,
  };

  let headBytesRead = 0;
  let leftoverChunks = [];
  let leftoverBytes = 0;
  let pendingLineStartOffset = 0;
  let pendingLinePrefixMeta = null;
  let prefixParsedForCurrentLine = false;
  let stoppedEarlyAfterMeta = false;
  let stoppedForForeignCwd = false;
  let stoppedHeaderUnmatched = false;
  let bombDetected = false;
  let verifiedCwd = '';
  let verifiedCwdMatched = false;

  const getEffectiveCwd = () => state.cwd || fallbackCwd || '';

  const isEffectiveCwdMatched = () => {
    const effCwd = getEffectiveCwd();
    if (!matcher || !effCwd) return false;
    if (effCwd !== verifiedCwd) {
      verifiedCwd = effCwd;
      verifiedCwdMatched = Boolean(matcher.match(effCwd).matched);
    }
    return verifiedCwdMatched;
  };

  const applyPendingPrefixFromBuffer = (buf) => {
    const prefix = scanClaudeLinePrefixMeta(buf);
    pendingLinePrefixMeta = prefix;
    if (NON_DIALOGUE_EVENT_TYPES.has(prefix.evType) || prefix.isSidechain === true) {
      return;
    }
    if (!state.cwd && prefix.cwd) state.cwd = prefix.cwd;
    if (prefix.branch) state.branch = prefix.branch;
    if (!state.cliVersion && prefix.cliVersion) state.cliVersion = prefix.cliVersion;
    if (prefix.timestamp) {
      if (!state.createdAt) state.createdAt = prefix.timestamp;
      state.updatedAt = prefix.timestamp;
    }
  };

  const hasValidPrefixHeaderForOversizedLine = () => {
    if (!pendingLinePrefixMeta) return false;
    const evType = pendingLinePrefixMeta.evType;
    if (!evType || NON_DIALOGUE_EVENT_TYPES.has(evType)) return false;
    if (pendingLinePrefixMeta.isSidechain === true) return false;
    return Boolean(getEffectiveCwd());
  };

  const flushPendingPrefixCounts = () => {
    if (!pendingLinePrefixMeta) return;
    const meta = pendingLinePrefixMeta;
    pendingLinePrefixMeta = null;
    if (NON_DIALOGUE_EVENT_TYPES.has(meta.evType)) return;
    if (meta.isSidechain === true) {
      state.sidechainEventCount += 1;
    } else if (DIALOGUE_CLASS_EVENT_TYPES.has(meta.evType)) {
      state.nonSidechainEventCount += 1;
    }
  };

  const parseHeadBufferSlice = (
    slice,
    isEof,
    checkEarlyStop,
    { stopOnLineComplete = false, sliceStartOffset = headBytesRead } = {},
  ) => {
    const baseOffset = Number.isFinite(sliceStartOffset) ? sliceStartOffset : headBytesRead;
    let slicePos = 0;
    let completedLineDuringSlice = false;
    while (slicePos < slice.length || (isEof && leftoverBytes > 0)) {
      if (leftoverBytes === 0) {
        pendingLineStartOffset = baseOffset + slicePos;
      }
      const nlIdx = slicePos < slice.length ? slice.indexOf(0x0a, slicePos) : -1;
      const hasNl = nlIdx !== -1;
      if (!hasNl && !isEof) {
        const tailPart = slicePos > 0 ? slice.subarray(slicePos) : slice;
        if (tailPart.length > 0) {
          leftoverChunks.push(Buffer.from(tailPart));
          leftoverBytes += tailPart.length;
        }
        if (!prefixParsedForCurrentLine && leftoverBytes > 0) {
          const prefixBuf =
            leftoverChunks.length === 1
              ? leftoverChunks[0]
              : Buffer.concat(leftoverChunks, leftoverBytes);
          applyPendingPrefixFromBuffer(prefixBuf);
          if (leftoverBytes >= HEADER_LINE_PREFIX_BYTES) {
            prefixParsedForCurrentLine = true;
          }
          if (checkEarlyStop && state.cwd) {
            if (!matcher) {
              stoppedEarlyAfterMeta = true;
              headBytesRead = baseOffset + slice.length;
              return 'stop';
            }
            if (!isEffectiveCwdMatched()) {
              stoppedForForeignCwd = true;
              headBytesRead = baseOffset + slice.length;
              return 'stop';
            }
          }
        }
        slicePos = slice.length;
        break;
      }

      const lineSliceEnd = hasNl ? nlIdx : slice.length;
      const part = slicePos < lineSliceEnd ? slice.subarray(slicePos, lineSliceEnd) : Buffer.alloc(0);
      slicePos = hasNl ? nlIdx + 1 : slice.length;

      let lineBuf = part;
      if (leftoverBytes > 0) {
        if (part.length > 0) {
          leftoverChunks.push(part);
          leftoverBytes += part.length;
        }
        lineBuf =
          leftoverChunks.length === 1
            ? leftoverChunks[0]
            : Buffer.concat(leftoverChunks, leftoverBytes);
        leftoverChunks = [];
        leftoverBytes = 0;
      }
      pendingLineStartOffset = baseOffset + slicePos;

      const rawLine = lineBuf.toString('utf8').replace(/\r$/, '').trim();
      pendingLinePrefixMeta = null;
      prefixParsedForCurrentLine = false;

      if (!rawLine) continue;
      if (!hasNl && !rawLine.endsWith('}')) continue;
      try {
        const parsed = JSON.parse(rawLine);
        parseClaudeSummaryLine(parsed, state);
      } catch {
        // Safely tolerate incomplete or malformed JSON lines
      }
      completedLineDuringSlice = true;
      if (checkEarlyStop && state.cwd) {
        if (!matcher) {
          stoppedEarlyAfterMeta = true;
          headBytesRead = baseOffset + slice.length;
          return 'stop';
        }
        if (!isEffectiveCwdMatched()) {
          stoppedForForeignCwd = true;
          headBytesRead = baseOffset + slice.length;
          return 'stop';
        }
      }
    }
    headBytesRead = baseOffset + slice.length;
    if (stopOnLineComplete && completedLineDuringSlice && leftoverBytes === 0) {
      return 'line_done';
    }
    return 'ok';
  };

  const resolveOversizedIncompleteLine = () => {
    if (leftoverBytes <= 0) return true;
    // Only reject/treat as oversized when this single pending line itself reached 2MB;
    // shorter partial lines (e.g. a 100KB progress/sidechain line crossing 2MB offset)
    // discard their partial tail and continue safely.
    if (leftoverBytes < MAX_SUMMARY_SINGLE_LINE_BYTES) {
      leftoverChunks = [];
      leftoverBytes = 0;
      pendingLinePrefixMeta = null;
      prefixParsedForCurrentLine = false;
      pendingLineStartOffset = headBytesRead;
      return true;
    }
    if (!hasValidPrefixHeaderForOversizedLine()) {
      bombDetected = true;
      return false;
    }
    flushPendingPrefixCounts();
    leftoverChunks = [];
    leftoverBytes = 0;
    prefixParsedForCurrentLine = false;
    pendingLineStartOffset = headBytesRead;
    return true;
  };

  const applyTailSlice = (tailSlice, tailOffset) => {
    if (!tailSlice || tailSlice.length === 0) return;
    const { objects } = parseJsonLinesFromBuffer(tailSlice, {
      skipPartialFirstLine: tailOffset > 0,
    });
    for (const obj of objects) {
      parseClaudeSummaryLine(obj, state);
    }
  };

  const needsTailScanAfterHead = () => {
    if (stoppedEarlyAfterMeta || stoppedForForeignCwd || stoppedHeaderUnmatched) return false;
    if (!matcher || !getEffectiveCwd() || !isEffectiveCwdMatched()) return false;
    return true;
  };

  const finalize = (complete) => {
    if (bombDetected) return null;
    flushPendingPrefixCounts();
    state.summaryScannedComplete = Boolean(complete);
    if (!state.createdAt && mtimeIso) state.createdAt = mtimeIso;
    if (!state.updatedAt) state.updatedAt = state.createdAt || mtimeIso;
    return state;
  };

  return {
    state,
    mtimeIso,
    get bombDetected() {
      return bombDetected;
    },
    get headBytesRead() {
      return headBytesRead;
    },
    setHeadBytesRead(n) {
      headBytesRead = n;
    },
    markHeaderUnmatched() {
      stoppedHeaderUnmatched = true;
    },
    hasIncompleteLine() {
      return leftoverBytes > 0;
    },
    getPendingLineBytes() {
      return leftoverBytes;
    },
    getPendingLineStartOffset() {
      return pendingLineStartOffset;
    },
    getOversizedLineReadLimit() {
      return Math.min(statSize, pendingLineStartOffset + MAX_SUMMARY_SINGLE_LINE_BYTES);
    },
    resolveOversizedIncompleteLine,
    isEarlyStopped() {
      return stoppedEarlyAfterMeta || stoppedForForeignCwd;
    },
    hasResolvedCwd() {
      return Boolean(getEffectiveCwd());
    },
    isEffectiveCwdMatched,
    parseHeadBufferSlice,
    applyTailSlice,
    needsTailScanAfterHead,
    finalize,
  };
}

function readClaudeSummaryBoundedSync(fileEntry, matcher = null, fallbackCwd = '') {
  const { filePath, fileStat } = fileEntry;
  const fileSize = Number(fileStat.size) || 0;
  const consumer = createClaudeSummaryConsumer(fileEntry, matcher, fallbackCwd);
  if (fileSize <= 0) {
    return consumer.finalize(true);
  }

  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    let offset = 0;

    const processUntil = (byteLimit, checkEarlyStop, { stopOnLineComplete = false } = {}) => {
      const cap = Math.min(fileSize, byteLimit);
      while (offset < cap) {
        const toRead = Math.min(READ_CHUNK_BYTES, cap - offset);
        if (toRead <= 0) break;
        const chunk = Buffer.allocUnsafe(toRead);
        const chunkStartOffset = offset;
        const bytesRead = readSync(fd, chunk, 0, toRead, chunkStartOffset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        const status = consumer.parseHeadBufferSlice(
          chunk.subarray(0, bytesRead),
          offset >= fileSize,
          checkEarlyStop,
          { stopOnLineComplete, sliceStartOffset: chunkStartOffset },
        );
        consumer.setHeadBytesRead(offset);
        if (status === 'stop') return 'stop';
        if (status === 'line_done') return 'line_done';
      }
      return 'ok';
    };

    let p1 = processUntil(MAX_HEADER_META_BYTES, true);

    if (p1 === 'ok' && consumer.hasIncompleteLine() && offset < fileSize) {
      const singleLineCap = consumer.getOversizedLineReadLimit();
      if (offset < singleLineCap) {
        p1 = processUntil(singleLineCap, true, { stopOnLineComplete: true });
      }
    }

    if (
      p1 === 'ok' &&
      consumer.hasIncompleteLine() &&
      offset < fileSize &&
      !consumer.resolveOversizedIncompleteLine()
    ) {
      return null;
    }

    const earlyStopped = p1 === 'stop' || consumer.isEarlyStopped();
    if (!earlyStopped && offset >= MAX_HEADER_META_BYTES && (!matcher || !consumer.isEffectiveCwdMatched())) {
      consumer.markHeaderUnmatched();
    }

    if (!consumer.needsTailScanAfterHead()) {
      return consumer.finalize(offset >= fileSize && !earlyStopped);
    }

    if (offset < Math.min(fileSize, MAX_SUMMARY_SCAN_BYTES)) {
      processUntil(MAX_SUMMARY_SCAN_BYTES, false);
    }

    if (fileSize > offset) {
      const tailStart = Math.max(offset, fileSize - TAIL_SUMMARY_PEEK_BYTES);
      const tailLen = fileSize - tailStart;
      if (tailLen > 0) {
        const tailBuf = Buffer.allocUnsafe(tailLen);
        let tailRead = 0;
        while (tailRead < tailLen) {
          const n = readSync(fd, tailBuf, tailRead, tailLen - tailRead, tailStart + tailRead);
          if (n <= 0) break;
          tailRead += n;
        }
        if (tailRead > 0) {
          consumer.applyTailSlice(tailBuf.subarray(0, tailRead), tailStart);
        }
      }
    }

    return consumer.finalize(true);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

async function readClaudeSummaryBoundedAsync(fileEntry, matcher = null, fallbackCwd = '') {
  const { filePath, fileStat } = fileEntry;
  const fileSize = Number(fileStat.size) || 0;
  const consumer = createClaudeSummaryConsumer(fileEntry, matcher, fallbackCwd);
  if (fileSize <= 0) {
    return consumer.finalize(true);
  }

  let fh = null;
  try {
    fh = await fsPromises.open(filePath, 'r');
    let offset = 0;

    const processUntilAsync = async (byteLimit, checkEarlyStop, { stopOnLineComplete = false } = {}) => {
      const cap = Math.min(fileSize, byteLimit);
      while (offset < cap) {
        const toRead = Math.min(READ_CHUNK_BYTES, cap - offset);
        if (toRead <= 0) break;
        const chunk = Buffer.allocUnsafe(toRead);
        const chunkStartOffset = offset;
        const { bytesRead } = await fh.read(chunk, 0, toRead, chunkStartOffset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        const status = consumer.parseHeadBufferSlice(
          chunk.subarray(0, bytesRead),
          offset >= fileSize,
          checkEarlyStop,
          { stopOnLineComplete, sliceStartOffset: chunkStartOffset },
        );
        consumer.setHeadBytesRead(offset);
        if (status === 'stop') return 'stop';
        if (status === 'line_done') return 'line_done';
      }
      return 'ok';
    };

    let p1 = await processUntilAsync(MAX_HEADER_META_BYTES, true);

    if (p1 === 'ok' && consumer.hasIncompleteLine() && offset < fileSize) {
      const singleLineCap = consumer.getOversizedLineReadLimit();
      if (offset < singleLineCap) {
        p1 = await processUntilAsync(singleLineCap, true, { stopOnLineComplete: true });
      }
    }

    if (
      p1 === 'ok' &&
      consumer.hasIncompleteLine() &&
      offset < fileSize &&
      !consumer.resolveOversizedIncompleteLine()
    ) {
      return null;
    }

    const earlyStopped = p1 === 'stop' || consumer.isEarlyStopped();
    if (!earlyStopped && offset >= MAX_HEADER_META_BYTES && (!matcher || !consumer.isEffectiveCwdMatched())) {
      consumer.markHeaderUnmatched();
    }

    if (!consumer.needsTailScanAfterHead()) {
      return consumer.finalize(offset >= fileSize && !earlyStopped);
    }

    if (offset < Math.min(fileSize, MAX_SUMMARY_SCAN_BYTES)) {
      await processUntilAsync(MAX_SUMMARY_SCAN_BYTES, false);
    }

    if (fileSize > offset) {
      const tailStart = Math.max(offset, fileSize - TAIL_SUMMARY_PEEK_BYTES);
      const tailLen = fileSize - tailStart;
      if (tailLen > 0) {
        const tailBuf = Buffer.allocUnsafe(tailLen);
        let tailRead = 0;
        while (tailRead < tailLen) {
          const { bytesRead } = await fh.read(tailBuf, tailRead, tailLen - tailRead, tailStart + tailRead);
          if (bytesRead <= 0) break;
          tailRead += bytesRead;
        }
        if (tailRead > 0) {
          consumer.applyTailSlice(tailBuf.subarray(0, tailRead), tailStart);
        }
      }
    }

    return consumer.finalize(true);
  } catch {
    return null;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

function buildMetaCacheKey(filePath, fileStat) {
  return `${filePath}|${Number(fileStat?.mtimeMs) || 0}|${Number(fileStat?.size) || 0}`;
}

function buildMetaCacheEntry(fileEntry, parsed) {
  const { filePath, fileName, fileStat, projectDir, fileSid } = fileEntry;
  const statSize = Number(fileStat.size) || 0;
  const mtimeMs = Number(fileStat.mtimeMs) || 0;
  return {
    stamp: `${mtimeMs}:${statSize}`,
    filePath,
    fileName,
    projectDir: projectDir || dirname(filePath),
    fileSid: fileSid || parseClaudeSessionFilename(fileName),
    fileSize: statSize,
    mtimeMs,
    ...parsed,
  };
}

function getCachedFileMetaIfValid(fileEntry, matcher, fallbackCwd = '') {
  const cacheKey = buildMetaCacheKey(fileEntry.filePath, fileEntry.fileStat);
  const cached = lruGet(fileMetaCache, cacheKey);
  if (!cached) return null;
  if (!matcher || cached.summaryScannedComplete) {
    return cached;
  }
  const effCwd = cached.cwd || fallbackCwd || '';
  if (effCwd && !matcher.match(effCwd).matched) {
    return cached;
  }
  return null;
}

function getOrReadCachedFileMetaSync(fileEntry, matcher = null, fallbackCwd = '') {
  const cached = getCachedFileMetaIfValid(fileEntry, matcher, fallbackCwd);
  if (cached) return cached;

  const parsed = readClaudeSummaryBoundedSync(fileEntry, matcher, fallbackCwd);
  if (!parsed) return null;
  const entry = buildMetaCacheEntry(fileEntry, parsed);
  lruSet(fileMetaCache, buildMetaCacheKey(fileEntry.filePath, fileEntry.fileStat), entry, FILE_META_CACHE_MAX);
  return entry;
}

async function getOrReadCachedFileMetaAsync(fileEntry, matcher = null, fallbackCwd = '') {
  const cached = getCachedFileMetaIfValid(fileEntry, matcher, fallbackCwd);
  if (cached) return cached;

  const parsed = await readClaudeSummaryBoundedAsync(fileEntry, matcher, fallbackCwd);
  if (!parsed) return null;
  const entry = buildMetaCacheEntry(fileEntry, parsed);
  lruSet(fileMetaCache, buildMetaCacheKey(fileEntry.filePath, fileEntry.fileStat), entry, FILE_META_CACHE_MAX);
  return entry;
}

function walkClaudeProjectFilesSafe(projectsRoot) {
  const lstRoot = safeLstat(projectsRoot);
  if (!lstRoot || lstRoot.isSymbolicLink() || !lstRoot.isDirectory()) {
    return { exists: false, realProjectsRoot: '', files: [] };
  }
  const realProjectsRoot = safeRealpath(projectsRoot);
  if (!realProjectsRoot) {
    return { exists: false, realProjectsRoot: '', files: [] };
  }

  sessionWalkCount += 1;
  const files = [];
  let projDirs = [];
  try {
    projDirs = readdirSync(realProjectsRoot, { withFileTypes: true });
  } catch {
    return { exists: false, realProjectsRoot, files: [] };
  }

  for (const projEnt of projDirs) {
    if (!projEnt || projEnt.isSymbolicLink() || !projEnt.isDirectory()) continue;
    const projPath = join(realProjectsRoot, projEnt.name);
    const projChecked = inspectSafeNonSymlinkEntryWithin(projPath, realProjectsRoot, 'dir');
    if (!projChecked) continue;

    let topEntries = [];
    try {
      topEntries = readdirSync(projChecked.realPath, { withFileTypes: true });
    } catch {
      continue;
    }

    // Only scan top-level .jsonl files inside <encoded-cwd>/; NEVER recurse into <uuid>/subagents/ or subdirs
    for (const fEnt of topEntries) {
      if (!fEnt || fEnt.isSymbolicLink() || !fEnt.isFile()) continue;
      const fileSid = parseClaudeSessionFilename(fEnt.name);
      if (!fileSid) continue;
      const fPath = join(projChecked.realPath, fEnt.name);
      const fChecked = inspectSafeNonSymlinkEntryWithin(fPath, projChecked.realPath, 'file');
      if (!fChecked) continue;
      files.push({
        filePath: fChecked.realPath,
        fileName: fEnt.name,
        fileSid,
        fileStat: fChecked.stat,
        projectDir: projChecked.realPath,
      });
    }
  }

  return { exists: true, realProjectsRoot, files };
}

async function walkClaudeProjectFilesSafeAsync(projectsRoot) {
  const lstRoot = await safeLstatAsync(projectsRoot);
  if (!lstRoot || lstRoot.isSymbolicLink() || !lstRoot.isDirectory()) {
    return { exists: false, realProjectsRoot: '', files: [] };
  }
  const realProjectsRoot = await safeRealpathAsync(projectsRoot);
  if (!realProjectsRoot) {
    return { exists: false, realProjectsRoot: '', files: [] };
  }

  sessionWalkCount += 1;
  const files = [];
  let projDirs = [];
  try {
    projDirs = await fsPromises.readdir(realProjectsRoot, { withFileTypes: true });
  } catch {
    return { exists: false, realProjectsRoot, files: [] };
  }

  let opCount = 0;
  const maybeYield = async () => {
    opCount += 1;
    if (opCount % ASYNC_WALK_YIELD_EVERY === 0) {
      await yieldToEventLoop();
    }
  };

  for (const projEnt of projDirs) {
    await maybeYield();
    if (!projEnt || projEnt.isSymbolicLink() || !projEnt.isDirectory()) continue;
    const projPath = join(realProjectsRoot, projEnt.name);
    const projChecked = await inspectSafeNonSymlinkEntryWithinAsync(projPath, realProjectsRoot, 'dir');
    if (!projChecked) continue;

    let topEntries = [];
    try {
      topEntries = await fsPromises.readdir(projChecked.realPath, { withFileTypes: true });
    } catch {
      continue;
    }

    await yieldToEventLoop();
    for (const fEnt of topEntries) {
      await maybeYield();
      if (!fEnt || fEnt.isSymbolicLink() || !fEnt.isFile()) continue;
      const fileSid = parseClaudeSessionFilename(fEnt.name);
      if (!fileSid) continue;
      const fPath = join(projChecked.realPath, fEnt.name);
      const fChecked = await inspectSafeNonSymlinkEntryWithinAsync(fPath, projChecked.realPath, 'file');
      if (!fChecked) continue;
      files.push({
        filePath: fChecked.realPath,
        fileName: fEnt.name,
        fileSid,
        fileStat: fChecked.stat,
        projectDir: projChecked.realPath,
      });
    }
  }

  return { exists: true, realProjectsRoot, files };
}

function buildSessionIndexKey(realProjectsRoot, sidLower) {
  return `${realProjectsRoot}\0${sidLower}`;
}

function recordSessionFileIndexEntry(realProjectsRoot, sidLower, fileEntry, meta) {
  if (!realProjectsRoot || !sidLower || !fileEntry?.filePath) return;
  lruSet(
    sessionFileIndex,
    buildSessionIndexKey(realProjectsRoot, sidLower),
    {
      filePath: fileEntry.filePath,
      fileName: fileEntry.fileName || basename(fileEntry.filePath),
      projectDir: fileEntry.projectDir || dirname(fileEntry.filePath),
      stamp: meta?.stamp || '',
    },
    SESSION_FILE_INDEX_MAX,
  );
}

function isSidechainOnlySession(meta, indexEntry = null) {
  if (!meta) return true;
  if (meta.sidechainEventCount > 0 && meta.nonSidechainEventCount === 0) {
    return true;
  }
  if (indexEntry?.isSidechain === true && meta.nonSidechainEventCount === 0) {
    return true;
  }
  return false;
}

function resolveEffectiveMetaWithIndex(meta, indexEntry = null) {
  const cwd = meta.cwd || indexEntry?.projectPath || '';
  const createdAt = meta.createdAt || indexEntry?.created || (meta.mtimeMs > 0 ? new Date(meta.mtimeMs).toISOString() : '');
  const updatedAt = meta.updatedAt || indexEntry?.modified || createdAt;
  const branch = meta.branch || indexEntry?.gitBranch || '';
  return {
    ...meta,
    cwd,
    createdAt,
    updatedAt,
    branch,
    indexEntry,
  };
}

function isBetterClaudeCandidate(nextMeta, curMeta) {
  if (!curMeta) return true;
  if (!nextMeta) return false;
  const nextMs = Date.parse(nextMeta.updatedAt || nextMeta.createdAt || '') || Number(nextMeta.mtimeMs) || 0;
  const curMs = Date.parse(curMeta.updatedAt || curMeta.createdAt || '') || Number(curMeta.mtimeMs) || 0;
  if (nextMs !== curMs) return nextMs > curMs;
  const nextMtime = Number(nextMeta.mtimeMs) || 0;
  const curMtime = Number(curMeta.mtimeMs) || 0;
  if (nextMtime !== curMtime) return nextMtime > curMtime;
  return (Number(nextMeta.fileSize) || 0) > (Number(curMeta.fileSize) || 0);
}

function buildExternalClaudeSessionSummaryRecord(meta, matchInfo, indexEntry = null) {
  const rawSid = String(meta.sessionId || meta.fileSid || '').trim();
  const validSid = isValidExternalClaudeSessionId(rawSid) ? rawSid : '';
  const sidLower = validSid.toLowerCase();
  const mtimeIso = meta.mtimeMs > 0 ? new Date(meta.mtimeMs).toISOString() : '';
  const updatedAt = meta.updatedAt || indexEntry?.modified || meta.createdAt || mtimeIso;
  const createdAt = meta.createdAt || indexEntry?.created || updatedAt;

  // Title priority: latest custom-title > summary > first real user text > sessions-index.json > Claude <sid8>
  const title =
    meta.customTitle ||
    meta.summaryTitle ||
    meta.firstUserTitle ||
    meta.title ||
    indexEntry?.customTitle ||
    indexEntry?.summary ||
    indexEntry?.firstPrompt ||
    (validSid ? `Claude ${validSid.slice(0, 8)}` : meta.fileName || 'Claude Session');

  const safeCwdOut = sanitizeSafeCwd(meta.cwd || indexEntry?.projectPath || '');
  const branch = meta.branch || indexEntry?.gitBranch || '';

  return {
    engine: 'claude',
    sessionId: validSid,
    compositeKey: sidLower ? `claude:${sidLower}` : '',
    title: sanitizeDisplay(redactPotentialSecrets(title)),
    cwd: safeCwdOut,
    branch: sanitizeDisplay(branch),
    gitCommit: '',
    model: sanitizeDisplay(meta.model || ''),
    reasoningEffort: '',
    cliVersion: sanitizeDisplay(meta.cliVersion || ''),
    modelProvider: 'anthropic',
    originator: 'claude-code',
    source: 'cli',
    createdAt,
    updatedAt,
    fileSize: Number(meta.fileSize) || 0,
    matchedVia: matchInfo.matchedVia || 'repo',
    readOnly: true,
    external: true,
    resumeCommand: validSid ? `claude --resume ${validSid}` : '',
  };
}

function buildDiscoveryScopeParams({
  projectsDir = '',
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
  managedSessionIds = [],
  nowFn = Date.now,
} = {}) {
  const projectsRoot = getClaudeProjectsDir({ projectsDir, claudeConfigDir, env, homeDir });
  const matcher = buildProjectPathMatcher({ repoRoot, worktreePaths, autoCollectWorktrees });
  if (!matcher.hasTargets) {
    return { scoped: false, projectsRoot, matcher };
  }

  const managedSet = new Set(
    (Array.isArray(managedSessionIds) ? managedSessionIds : [...(managedSessionIds || [])])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  );

  const nowMs = resolveNowMs(nowFn);
  const scopeSig = JSON.stringify([
    projectsRoot,
    normalizePathForProjectMatch(repoRoot).norm,
    (Array.isArray(worktreePaths) ? worktreePaths : [])
      .map((w) => normalizePathForProjectMatch(w).norm)
      .sort(),
    autoCollectWorktrees !== false,
    [...managedSet].sort(),
  ]);

  return { scoped: true, projectsRoot, matcher, managedSet, nowMs, scopeSig };
}

function finalizeDiscoveredSessions(
  bestBySid,
  realProjectsRoot,
  scopeSig,
  projectsRoot,
  fallbackNowMs,
  ttlMs,
  useCache,
  nowFn = Date.now,
) {
  for (const [sidKey, { fileEntry, meta }] of bestBySid.entries()) {
    recordSessionFileIndexEntry(realProjectsRoot, sidKey, fileEntry, meta);
  }

  const sessions = [...bestBySid.values()]
    .map(({ meta, matchInfo, indexEntry }) =>
      buildExternalClaudeSessionSummaryRecord(meta, matchInfo, indexEntry),
    )
    .sort((a, b) => {
      const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      if (tb !== ta) return tb - ta;
      return String(b.sessionId).localeCompare(String(a.sessionId));
    });

  if (useCache && ttlMs > 0) {
    const completedAtMs = resolveNowMs(nowFn, fallbackNowMs);
    lruSet(
      dirScanCache,
      scopeSig,
      { expiresAt: completedAtMs + ttlMs, sessions: sessions.map((s) => ({ ...s })) },
      DIR_SCAN_CACHE_MAX,
    );
  }

  return {
    ok: true,
    projectsRoot,
    sessions,
    cacheHit: false,
    scoped: true,
  };
}

/**
 * Discovers read-only external native Claude Code CLI sessions
 * (`<CLAUDE_CONFIG_DIR|~/.claude>/projects/<encoded-cwd>/<sessionId>.jsonl`)
 * strictly scoped to the current project (`repoRoot` + its Git/managed worktrees) via JSONL `cwd`
 * (with same-dir `sessions-index.json` `projectPath` fallback only when JSONL lacks `cwd`),
 * never decoding `<encoded-cwd>`, excluding `agent-*.jsonl`, `subagents/`, and sidechain-only logs.
 */
export function discoverExternalClaudeSessions({
  projectsDir = '',
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
  managedSessionIds = [],
  forceRefresh = false,
  ttlMs = DEFAULT_EXTERNAL_CLAUDE_SESSIONS_TTL_MS,
  nowFn = Date.now,
} = {}) {
  const scope = buildDiscoveryScopeParams({
    projectsDir,
    claudeConfigDir,
    env,
    homeDir,
    repoRoot,
    worktreePaths,
    autoCollectWorktrees,
    managedSessionIds,
    nowFn,
  });
  if (!scope.scoped) {
    return { ok: true, projectsRoot: scope.projectsRoot, sessions: [], cacheHit: false, scoped: false };
  }

  if (!forceRefresh && ttlMs > 0) {
    const cachedDir = lruGet(dirScanCache, scope.scopeSig);
    if (cachedDir && cachedDir.expiresAt > scope.nowMs) {
      return {
        ok: true,
        projectsRoot: scope.projectsRoot,
        sessions: cachedDir.sessions.map((s) => ({ ...s })),
        cacheHit: true,
        scoped: true,
      };
    }
  }

  const walkRes = walkClaudeProjectFilesSafe(scope.projectsRoot);
  if (!walkRes.exists) {
    return { ok: true, projectsRoot: scope.projectsRoot, sessions: [], cacheHit: false, scoped: true };
  }

  const dirIndexCache = new Map();
  const bestBySid = new Map();

  for (const fileEntry of walkRes.files) {
    const sidKey = fileEntry.fileSid.toLowerCase();
    if (scope.managedSet.has(sidKey)) continue;
    const idxMap = getOrReadDirIndexMapSync(fileEntry.projectDir, dirIndexCache);
    const indexEntry = idxMap.get(sidKey) || null;
    const rawMeta = getOrReadCachedFileMetaSync(
      fileEntry,
      scope.matcher,
      indexEntry?.projectPath || '',
    );
    if (!rawMeta || isSidechainOnlySession(rawMeta, indexEntry)) continue;
    const effectiveMeta = resolveEffectiveMetaWithIndex(rawMeta, indexEntry);
    const matchInfo = scope.matcher.match(effectiveMeta.cwd);
    if (!matchInfo.matched) continue;
    const prev = bestBySid.get(sidKey);
    if (!prev || isBetterClaudeCandidate(effectiveMeta, prev.meta)) {
      bestBySid.set(sidKey, { fileEntry, meta: effectiveMeta, matchInfo, indexEntry });
    }
  }

  return finalizeDiscoveredSessions(
    bestBySid,
    walkRes.realProjectsRoot,
    scope.scopeSig,
    scope.projectsRoot,
    scope.nowMs,
    ttlMs,
    true,
    nowFn,
  );
}

/**
 * Asynchronous non-blocking counterpart to `discoverExternalClaudeSessions` with
 * 16-file batching, `setImmediate` event-loop yielding, and `dirScanInFlight` coalescing.
 */
export async function discoverExternalClaudeSessionsAsync({
  projectsDir = '',
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
  managedSessionIds = [],
  forceRefresh = false,
  ttlMs = DEFAULT_EXTERNAL_CLAUDE_SESSIONS_TTL_MS,
  nowFn = Date.now,
} = {}) {
  const scope = buildDiscoveryScopeParams({
    projectsDir,
    claudeConfigDir,
    env,
    homeDir,
    repoRoot,
    worktreePaths,
    autoCollectWorktrees,
    managedSessionIds,
    nowFn,
  });
  if (!scope.scoped) {
    return { ok: true, projectsRoot: scope.projectsRoot, sessions: [], cacheHit: false, scoped: false };
  }

  if (!forceRefresh && ttlMs > 0) {
    const cachedDir = lruGet(dirScanCache, scope.scopeSig);
    if (cachedDir && cachedDir.expiresAt > scope.nowMs) {
      return {
        ok: true,
        projectsRoot: scope.projectsRoot,
        sessions: cachedDir.sessions.map((s) => ({ ...s })),
        cacheHit: true,
        scoped: true,
      };
    }
  }

  if (dirScanInFlight.has(scope.scopeSig)) {
    const shared = await dirScanInFlight.get(scope.scopeSig);
    return {
      ...shared,
      sessions: shared.sessions.map((s) => ({ ...s })),
    };
  }

  const runScan = async () => {
    const walkRes = await walkClaudeProjectFilesSafeAsync(scope.projectsRoot);
    if (!walkRes.exists) {
      return { ok: true, projectsRoot: scope.projectsRoot, sessions: [], cacheHit: false, scoped: true };
    }

    const dirIndexCache = new Map();
    const bestBySid = new Map();

    // Preload unique directory sessions-index.json maps once per subdir before parallel file batches
    const uniqueDirs = [...new Set(walkRes.files.map((f) => f.projectDir).filter(Boolean))];
    for (const d of uniqueDirs) {
      await getOrReadDirIndexMapAsync(d, dirIndexCache);
    }

    for (let i = 0; i < walkRes.files.length; i += ASYNC_SCAN_BATCH_SIZE) {
      const batch = walkRes.files.slice(i, i + ASYNC_SCAN_BATCH_SIZE);
      const batchRes = await Promise.all(
        batch.map(async (fileEntry) => {
          const sidKey = fileEntry.fileSid.toLowerCase();
          if (scope.managedSet.has(sidKey)) return null;
          const idxMap = dirIndexCache.get(fileEntry.projectDir) || new Map();
          const indexEntry = idxMap.get(sidKey) || null;
          const rawMeta = await getOrReadCachedFileMetaAsync(
            fileEntry,
            scope.matcher,
            indexEntry?.projectPath || '',
          );
          if (!rawMeta || isSidechainOnlySession(rawMeta, indexEntry)) return null;
          const effectiveMeta = resolveEffectiveMetaWithIndex(rawMeta, indexEntry);
          const matchInfo = scope.matcher.match(effectiveMeta.cwd);
          if (!matchInfo.matched) return null;
          return { sidKey, fileEntry, meta: effectiveMeta, matchInfo, indexEntry };
        }),
      );
      for (const item of batchRes) {
        if (!item) continue;
        const prev = bestBySid.get(item.sidKey);
        if (!prev || isBetterClaudeCandidate(item.meta, prev.meta)) {
          bestBySid.set(item.sidKey, {
            fileEntry: item.fileEntry,
            meta: item.meta,
            matchInfo: item.matchInfo,
            indexEntry: item.indexEntry,
          });
        }
      }
      if (i + ASYNC_SCAN_BATCH_SIZE < walkRes.files.length) {
        await yieldToEventLoop();
      }
    }

    return finalizeDiscoveredSessions(
      bestBySid,
      walkRes.realProjectsRoot,
      scope.scopeSig,
      scope.projectsRoot,
      scope.nowMs,
      ttlMs,
      true,
      nowFn,
    );
  };

  const scanPromise = runScan();
  dirScanInFlight.set(scope.scopeSig, scanPromise);
  try {
    const res = await scanPromise;
    return {
      ...res,
      sessions: res.sessions.map((s) => ({ ...s })),
    };
  } finally {
    if (dirScanInFlight.get(scope.scopeSig) === scanPromise) {
      dirScanInFlight.delete(scope.scopeSig);
    }
  }
}

function lookupIndexedSessionEntrySync(realProjectsRoot, sidLower, matcher = null, dirIndexCache = null) {
  if (!realProjectsRoot || !sidLower) return null;
  const idxKey = buildSessionIndexKey(realProjectsRoot, sidLower);
  const cached = lruGet(sessionFileIndex, idxKey);
  if (!cached || !cached.filePath) {
    sessionIndexMisses += 1;
    return null;
  }

  const fileName = basename(cached.filePath);
  const fileSid = parseClaudeSessionFilename(fileName);
  if (!fileSid || fileSid.toLowerCase() !== sidLower) {
    sessionFileIndex.delete(idxKey);
    sessionIndexMisses += 1;
    return null;
  }

  const projDir = cached.projectDir || dirname(cached.filePath);
  const projChecked = inspectSafeNonSymlinkEntryWithin(projDir, realProjectsRoot, 'dir');
  if (!projChecked || dirname(projChecked.realPath) !== realProjectsRoot) {
    sessionFileIndex.delete(idxKey);
    sessionIndexMisses += 1;
    return null;
  }

  const fChecked = inspectSafeNonSymlinkEntryWithin(cached.filePath, projChecked.realPath, 'file');
  if (!fChecked || dirname(fChecked.realPath) !== projChecked.realPath) {
    sessionFileIndex.delete(idxKey);
    sessionIndexMisses += 1;
    return null;
  }

  const fileEntry = {
    filePath: fChecked.realPath,
    fileName,
    fileSid,
    fileStat: fChecked.stat,
    projectDir: projChecked.realPath,
  };
  const idxMap = getOrReadDirIndexMapSync(projChecked.realPath, dirIndexCache);
  const indexEntry = idxMap.get(sidLower) || null;
  const rawMeta = getOrReadCachedFileMetaSync(fileEntry, matcher, indexEntry?.projectPath || '');
  if (!rawMeta) {
    sessionFileIndex.delete(idxKey);
    sessionIndexMisses += 1;
    return null;
  }

  sessionIndexHits += 1;
  return { fileEntry, meta: resolveEffectiveMetaWithIndex(rawMeta, indexEntry), indexEntry };
}

async function lookupIndexedSessionEntryAsync(
  realProjectsRoot,
  sidLower,
  matcher = null,
  dirIndexCache = null,
) {
  if (!realProjectsRoot || !sidLower) return null;
  const idxKey = buildSessionIndexKey(realProjectsRoot, sidLower);
  const cached = lruGet(sessionFileIndex, idxKey);
  if (!cached || !cached.filePath) {
    sessionIndexMisses += 1;
    return null;
  }

  const fileName = basename(cached.filePath);
  const fileSid = parseClaudeSessionFilename(fileName);
  if (!fileSid || fileSid.toLowerCase() !== sidLower) {
    sessionFileIndex.delete(idxKey);
    sessionIndexMisses += 1;
    return null;
  }

  const projDir = cached.projectDir || dirname(cached.filePath);
  const projChecked = await inspectSafeNonSymlinkEntryWithinAsync(projDir, realProjectsRoot, 'dir');
  if (!projChecked || dirname(projChecked.realPath) !== realProjectsRoot) {
    sessionFileIndex.delete(idxKey);
    sessionIndexMisses += 1;
    return null;
  }

  const fChecked = await inspectSafeNonSymlinkEntryWithinAsync(
    cached.filePath,
    projChecked.realPath,
    'file',
  );
  if (!fChecked || dirname(fChecked.realPath) !== projChecked.realPath) {
    sessionFileIndex.delete(idxKey);
    sessionIndexMisses += 1;
    return null;
  }

  const fileEntry = {
    filePath: fChecked.realPath,
    fileName,
    fileSid,
    fileStat: fChecked.stat,
    projectDir: projChecked.realPath,
  };
  const idxMap = await getOrReadDirIndexMapAsync(projChecked.realPath, dirIndexCache);
  const indexEntry = idxMap.get(sidLower) || null;
  const rawMeta = await getOrReadCachedFileMetaAsync(
    fileEntry,
    matcher,
    indexEntry?.projectPath || '',
  );
  if (!rawMeta) {
    sessionFileIndex.delete(idxKey);
    sessionIndexMisses += 1;
    return null;
  }

  sessionIndexHits += 1;
  return { fileEntry, meta: resolveEffectiveMetaWithIndex(rawMeta, indexEntry), indexEntry };
}

function isBetterResolvedClaudeCandidate(nextCandidate, curCandidate) {
  if (!curCandidate) return true;
  if (!nextCandidate) return false;
  if (Boolean(nextCandidate.matched) !== Boolean(curCandidate.matched)) {
    return Boolean(nextCandidate.matched);
  }
  return isBetterClaudeCandidate(nextCandidate.meta, curCandidate.meta);
}

function resolveClaudeSessionCandidatesBatchSync(projectsRoot, sidLowers = [], matcher = null) {
  const lstRoot = safeLstat(projectsRoot);
  if (!lstRoot || lstRoot.isSymbolicLink() || !lstRoot.isDirectory()) {
    return { exists: false, realProjectsRoot: '', resolved: new Map() };
  }
  const realProjectsRoot = safeRealpath(projectsRoot);
  if (!realProjectsRoot) {
    return { exists: false, realProjectsRoot: '', resolved: new Map() };
  }

  const dirIndexCache = new Map();
  const resolved = new Map();
  const missing = new Set();
  const fallbackHits = new Map();
  const hasScopedMatcher = Boolean(matcher && matcher.hasTargets);

  for (const sidLower of sidLowers) {
    if (!sidLower) continue;
    const hit = lookupIndexedSessionEntrySync(realProjectsRoot, sidLower, matcher, dirIndexCache);
    if (hit) {
      const hitMatched = !hasScopedMatcher || Boolean(hit.meta.cwd && matcher.match(hit.meta.cwd).matched);
      if (hitMatched) {
        resolved.set(sidLower, { ...hit, indexHit: true });
      } else {
        fallbackHits.set(sidLower, { ...hit, indexHit: true });
        missing.add(sidLower);
      }
    } else {
      missing.add(sidLower);
    }
  }

  if (missing.size === 0) {
    return { exists: true, realProjectsRoot, resolved };
  }

  const walkRes = walkClaudeProjectFilesSafe(projectsRoot);
  if (!walkRes.exists) {
    for (const [sidLower, fbHit] of fallbackHits.entries()) {
      resolved.set(sidLower, fbHit);
    }
    return { exists: false, realProjectsRoot, resolved };
  }

  const bestBySid = new Map();
  for (const fileEntry of walkRes.files) {
    const sLower = fileEntry.fileSid.toLowerCase();
    if (!missing.has(sLower)) continue;
    const idxMap = getOrReadDirIndexMapSync(fileEntry.projectDir, dirIndexCache);
    const indexEntry = idxMap.get(sLower) || null;
    const quickRaw = getOrReadCachedFileMetaSync(fileEntry, null, indexEntry?.projectPath || '');
    if (!quickRaw) continue;
    const quickEff = resolveEffectiveMetaWithIndex(quickRaw, indexEntry);
    const matched = Boolean(hasScopedMatcher && quickEff.cwd && matcher.match(quickEff.cwd).matched);
    const upgradedMeta = matched
      ? resolveEffectiveMetaWithIndex(
          getOrReadCachedFileMetaSync(fileEntry, matcher, indexEntry?.projectPath || '') || quickRaw,
          indexEntry,
        )
      : quickEff;
    const cand = { fileEntry, meta: upgradedMeta, indexEntry, matched };
    const prev = bestBySid.get(sLower);
    if (!prev || isBetterResolvedClaudeCandidate(cand, prev)) {
      bestBySid.set(sLower, cand);
    }
  }

  for (const [sLower, { fileEntry, meta, indexEntry }] of bestBySid.entries()) {
    recordSessionFileIndexEntry(walkRes.realProjectsRoot, sLower, fileEntry, meta);
    resolved.set(sLower, { fileEntry, meta, indexEntry, indexHit: false });
  }
  for (const [sidLower, fbHit] of fallbackHits.entries()) {
    if (!resolved.has(sidLower)) {
      resolved.set(sidLower, fbHit);
    }
  }

  return { exists: true, realProjectsRoot: walkRes.realProjectsRoot, resolved };
}

async function resolveClaudeSessionCandidatesBatchAsync(projectsRoot, sidLowers = [], matcher = null) {
  const lstRoot = await safeLstatAsync(projectsRoot);
  if (!lstRoot || lstRoot.isSymbolicLink() || !lstRoot.isDirectory()) {
    return { exists: false, realProjectsRoot: '', resolved: new Map() };
  }
  const realProjectsRoot = await safeRealpathAsync(projectsRoot);
  if (!realProjectsRoot) {
    return { exists: false, realProjectsRoot: '', resolved: new Map() };
  }

  const dirIndexCache = new Map();
  const resolved = new Map();
  const missing = new Set();
  const fallbackHits = new Map();
  const hasScopedMatcher = Boolean(matcher && matcher.hasTargets);

  for (const sidLower of sidLowers) {
    if (!sidLower) continue;
    const hit = await lookupIndexedSessionEntryAsync(realProjectsRoot, sidLower, matcher, dirIndexCache);
    if (hit) {
      const hitMatched = !hasScopedMatcher || Boolean(hit.meta.cwd && matcher.match(hit.meta.cwd).matched);
      if (hitMatched) {
        resolved.set(sidLower, { ...hit, indexHit: true });
      } else {
        fallbackHits.set(sidLower, { ...hit, indexHit: true });
        missing.add(sidLower);
      }
    } else {
      missing.add(sidLower);
    }
  }

  if (missing.size === 0) {
    return { exists: true, realProjectsRoot, resolved };
  }

  const walkRes = await walkClaudeProjectFilesSafeAsync(projectsRoot);
  if (!walkRes.exists) {
    for (const [sidLower, fbHit] of fallbackHits.entries()) {
      resolved.set(sidLower, fbHit);
    }
    return { exists: false, realProjectsRoot, resolved };
  }

  const candidateFiles = walkRes.files.filter((f) => missing.has(f.fileSid.toLowerCase()));
  const uniqueDirs = [...new Set(candidateFiles.map((f) => f.projectDir).filter(Boolean))];
  for (const d of uniqueDirs) {
    await getOrReadDirIndexMapAsync(d, dirIndexCache);
  }

  const bestBySid = new Map();
  for (let i = 0; i < candidateFiles.length; i += ASYNC_SCAN_BATCH_SIZE) {
    const batch = candidateFiles.slice(i, i + ASYNC_SCAN_BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (fileEntry) => {
        const sLower = fileEntry.fileSid.toLowerCase();
        const idxMap = dirIndexCache.get(fileEntry.projectDir) || new Map();
        const indexEntry = idxMap.get(sLower) || null;
        const quickRaw = await getOrReadCachedFileMetaAsync(
          fileEntry,
          null,
          indexEntry?.projectPath || '',
        );
        if (!quickRaw) return null;
        const quickEff = resolveEffectiveMetaWithIndex(quickRaw, indexEntry);
        const matched = Boolean(hasScopedMatcher && quickEff.cwd && matcher.match(quickEff.cwd).matched);
        const upgradedMeta = matched
          ? resolveEffectiveMetaWithIndex(
              (await getOrReadCachedFileMetaAsync(
                fileEntry,
                matcher,
                indexEntry?.projectPath || '',
              )) || quickRaw,
              indexEntry,
            )
          : quickEff;
        return { sLower, fileEntry, meta: upgradedMeta, indexEntry, matched };
      }),
    );
    for (const item of batchResults) {
      if (!item) continue;
      const prev = bestBySid.get(item.sLower);
      if (!prev || isBetterResolvedClaudeCandidate(item, prev)) {
        bestBySid.set(item.sLower, {
          fileEntry: item.fileEntry,
          meta: item.meta,
          indexEntry: item.indexEntry,
          matched: item.matched,
        });
      }
    }
    if (i + ASYNC_SCAN_BATCH_SIZE < candidateFiles.length) {
      await yieldToEventLoop();
    }
  }

  for (const [sLower, { fileEntry, meta, indexEntry }] of bestBySid.entries()) {
    recordSessionFileIndexEntry(walkRes.realProjectsRoot, sLower, fileEntry, meta);
    resolved.set(sLower, { fileEntry, meta, indexEntry, indexHit: false });
  }
  for (const [sidLower, fbHit] of fallbackHits.entries()) {
    if (!resolved.has(sidLower)) {
      resolved.set(sidLower, fbHit);
    }
  }

  return { exists: true, realProjectsRoot: walkRes.realProjectsRoot, resolved };
}

function stripLargeBase64InContentArray(arr) {
  if (!Array.isArray(arr)) return;
  for (const block of arr) {
    if (!block || typeof block !== 'object') continue;
    const bType = String(block.type || '').trim().toLowerCase();
    if ((bType === 'image' || bType === 'document') && block.source && typeof block.source === 'object') {
      const rawData = block.source.data;
      if (typeof rawData === 'string' && rawData.length > BASE64_OMIT_THRESHOLD) {
        block.source = {
          type: block.source.type || 'base64',
          media_type: block.source.media_type || 'image/png',
          data: '',
          omittedBase64Bytes: rawData.length,
        };
      }
      const rawUrl = block.source.url;
      if (typeof rawUrl === 'string' && /^data:/i.test(rawUrl) && rawUrl.length > BASE64_OMIT_THRESHOLD) {
        const mimeMatch = rawUrl.match(/^data:([^;,\s]+)/i);
        block.source = {
          type: block.source.type || 'url',
          media_type: block.source.media_type || (mimeMatch ? mimeMatch[1] : 'image/png'),
          url: '',
          omittedBase64Bytes: rawUrl.length,
        };
      }
    } else if (bType === 'tool_result' && Array.isArray(block.content)) {
      stripLargeBase64InContentArray(block.content);
    }
  }
}

function stripLargeBase64FromClaudeEvent(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (obj.message && typeof obj.message === 'object' && Array.isArray(obj.message.content)) {
    stripLargeBase64InContentArray(obj.message.content);
  }
  if (Array.isArray(obj.content)) {
    stripLargeBase64InContentArray(obj.content);
  }
  if ('toolUseResult' in obj) {
    delete obj.toolUseResult;
  }
  return obj;
}

function parseClaudeDetailJsonLinesFromBuffer(buf, { skipPartialFirstLine = false } = {}) {
  const objects = [];
  let sidechainEventCount = 0;
  let nonSidechainEventCount = 0;
  if (!buf || buf.length === 0) {
    return { objects, sidechainEventCount, nonSidechainEventCount };
  }
  let start = 0;
  if (skipPartialFirstLine) {
    const firstNl = buf.indexOf(0x0a);
    if (firstNl === -1) {
      return { objects, sidechainEventCount, nonSidechainEventCount };
    }
    start = firstNl + 1;
  }
  while (start < buf.length) {
    const nlIdx = buf.indexOf(0x0a, start);
    const hasNewline = nlIdx !== -1;
    const lineEnd = hasNewline ? nlIdx : buf.length;
    const rawLine = buf.toString('utf8', start, lineEnd).replace(/\r$/, '').trim();
    if (rawLine && (hasNewline || rawLine.endsWith('}'))) {
      try {
        const parsed = JSON.parse(rawLine);
        if (parsed && typeof parsed === 'object') {
          const evType = String(parsed.type || '').trim();
          if (!NON_DIALOGUE_EVENT_TYPES.has(evType)) {
            if (parsed.isSidechain === true) {
              sidechainEventCount += 1;
            } else {
              if (DIALOGUE_CLASS_EVENT_TYPES.has(evType)) {
                nonSidechainEventCount += 1;
              }
              stripLargeBase64FromClaudeEvent(parsed);
              objects.push(parsed);
            }
          }
        }
      } catch {
        // Safely tolerate corrupted or active-write trailing half-line
      }
    }
    if (!hasNewline) break;
    start = nlIdx + 1;
  }
  return { objects, sidechainEventCount, nonSidechainEventCount };
}

/**
 * Safely reads up to `maxBytes` from a verified non-symlink Claude `.jsonl` file inside `realProjectsRoot`.
 * Oversized files (>4MB) are sliced into bounded head + tail segments, stripping large Base64 payloads immediately.
 */
export function readClaudeFileDetailSafe(
  filePath,
  realProjectsRoot,
  { maxBytes = MAX_CLAUDE_DETAIL_BYTES } = {},
) {
  if (!inspectSafeNonSymlinkEntryWithin(filePath, realProjectsRoot, 'file')) {
    return null;
  }
  const budget = Math.max(64 * 1024, Number(maxBytes) || MAX_CLAUDE_DETAIL_BYTES);
  let fd = null;
  try {
    const realFile = safeRealpath(filePath);
    if (!realFile || !isPathWithinRealBoundary(realFile, realProjectsRoot)) return null;
    fd = openSync(realFile, 'r');
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const fileSize = Number(st.size) || 0;
    const mtimeMs = Number(st.mtimeMs) || 0;

    if (fileSize === 0) {
      return {
        objects: [],
        sidechainEventCount: 0,
        nonSidechainEventCount: 0,
        fileSize: 0,
        statSize: 0,
        mtimeMs,
        truncated: false,
        parsedBytes: 0,
      };
    }

    if (fileSize <= budget) {
      const buf = Buffer.allocUnsafe(fileSize);
      let totalRead = 0;
      while (totalRead < fileSize) {
        const n = readSync(fd, buf, totalRead, fileSize - totalRead, totalRead);
        if (n <= 0) break;
        totalRead += n;
      }
      const parsed = parseClaudeDetailJsonLinesFromBuffer(buf.subarray(0, totalRead), {
        skipPartialFirstLine: false,
      });
      return {
        ...parsed,
        fileSize,
        statSize: fileSize,
        mtimeMs,
        truncated: false,
        parsedBytes: totalRead,
      };
    }

    const headBudget = Math.min(DETAIL_HEAD_PRESERVE_BYTES, Math.floor(budget * 0.25));
    const tailBudget = Math.max(32 * 1024, budget - headBudget);
    const headBuf = Buffer.allocUnsafe(headBudget);
    let headRead = 0;
    while (headRead < headBudget) {
      const n = readSync(fd, headBuf, headRead, headBudget - headRead, headRead);
      if (n <= 0) break;
      headRead += n;
    }
    const headParsed = parseClaudeDetailJsonLinesFromBuffer(headBuf.subarray(0, headRead), {
      skipPartialFirstLine: false,
    });

    const tailOffset = Math.max(headRead, fileSize - tailBudget);
    const tailLen = fileSize - tailOffset;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    let tailRead = 0;
    while (tailRead < tailLen) {
      const n = readSync(fd, tailBuf, tailRead, tailLen - tailRead, tailOffset + tailRead);
      if (n <= 0) break;
      tailRead += n;
    }
    const tailParsed = parseClaudeDetailJsonLinesFromBuffer(tailBuf.subarray(0, tailRead), {
      skipPartialFirstLine: tailOffset > 0,
    });

    return {
      objects: [...headParsed.objects, ...tailParsed.objects],
      sidechainEventCount: headParsed.sidechainEventCount + tailParsed.sidechainEventCount,
      nonSidechainEventCount: headParsed.nonSidechainEventCount + tailParsed.nonSidechainEventCount,
      fileSize,
      statSize: fileSize,
      mtimeMs,
      truncated: true,
      parsedBytes: headRead + tailRead,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

/**
 * Asynchronous counterpart to `readClaudeFileDetailSafe`.
 */
export async function readClaudeFileDetailSafeAsync(
  filePath,
  realProjectsRoot,
  { maxBytes = MAX_CLAUDE_DETAIL_BYTES } = {},
) {
  if (!(await inspectSafeNonSymlinkEntryWithinAsync(filePath, realProjectsRoot, 'file'))) {
    return null;
  }
  const budget = Math.max(64 * 1024, Number(maxBytes) || MAX_CLAUDE_DETAIL_BYTES);
  let fh = null;
  try {
    const realFile = await safeRealpathAsync(filePath);
    if (!realFile || !isPathWithinRealBoundary(realFile, realProjectsRoot)) return null;
    fh = await fsPromises.open(realFile, 'r');
    const st = await fh.stat();
    if (!st.isFile()) return null;
    const fileSize = Number(st.size) || 0;
    const mtimeMs = Number(st.mtimeMs) || 0;

    if (fileSize === 0) {
      return {
        objects: [],
        sidechainEventCount: 0,
        nonSidechainEventCount: 0,
        fileSize: 0,
        statSize: 0,
        mtimeMs,
        truncated: false,
        parsedBytes: 0,
      };
    }

    if (fileSize <= budget) {
      const buf = Buffer.allocUnsafe(fileSize);
      let totalRead = 0;
      let chunkCount = 0;
      while (totalRead < fileSize) {
        const toRead = Math.min(READ_CHUNK_BYTES, fileSize - totalRead);
        const { bytesRead } = await fh.read(buf, totalRead, toRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
        chunkCount += 1;
        if (chunkCount % 16 === 0 && totalRead < fileSize) {
          await yieldToEventLoop();
        }
      }
      const parsed = parseClaudeDetailJsonLinesFromBuffer(buf.subarray(0, totalRead), {
        skipPartialFirstLine: false,
      });
      return {
        ...parsed,
        fileSize,
        statSize: fileSize,
        mtimeMs,
        truncated: false,
        parsedBytes: totalRead,
      };
    }

    const headBudget = Math.min(DETAIL_HEAD_PRESERVE_BYTES, Math.floor(budget * 0.25));
    const tailBudget = Math.max(32 * 1024, budget - headBudget);
    const headBuf = Buffer.allocUnsafe(headBudget);
    let headRead = 0;
    while (headRead < headBudget) {
      const { bytesRead } = await fh.read(headBuf, headRead, headBudget - headRead, headRead);
      if (bytesRead <= 0) break;
      headRead += bytesRead;
    }
    const headParsed = parseClaudeDetailJsonLinesFromBuffer(headBuf.subarray(0, headRead), {
      skipPartialFirstLine: false,
    });

    const tailOffset = Math.max(headRead, fileSize - tailBudget);
    const tailLen = fileSize - tailOffset;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    let tailRead = 0;
    let tailChunkCount = 0;
    while (tailRead < tailLen) {
      const toRead = Math.min(READ_CHUNK_BYTES, tailLen - tailRead);
      const { bytesRead } = await fh.read(tailBuf, tailRead, toRead, tailOffset + tailRead);
      if (bytesRead <= 0) break;
      tailRead += bytesRead;
      tailChunkCount += 1;
      if (tailChunkCount % 16 === 0 && tailRead < tailLen) {
        await yieldToEventLoop();
      }
    }
    const tailParsed = parseClaudeDetailJsonLinesFromBuffer(tailBuf.subarray(0, tailRead), {
      skipPartialFirstLine: tailOffset > 0,
    });

    return {
      objects: [...headParsed.objects, ...tailParsed.objects],
      sidechainEventCount: headParsed.sidechainEventCount + tailParsed.sidechainEventCount,
      nonSidechainEventCount: headParsed.nonSidechainEventCount + tailParsed.nonSidechainEventCount,
      fileSize,
      statSize: fileSize,
      mtimeMs,
      truncated: true,
      parsedBytes: headRead + tailRead,
    };
  } catch {
    return null;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

function computeDurationSec(startIso, endIso) {
  const s = Date.parse(String(startIso || ''));
  const e = Date.parse(String(endIso || ''));
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return 1;
  return Math.min(86400, Math.max(1, Math.round((e - s) / 1000)));
}

/**
 * Reduces parsed native Claude Code CLI session JSONL objects into read-only timeline items,
 * session metadata, and context window / token usage, deduplicating `message.id` chunks.
 */
export function reduceExternalClaudeSession(
  events,
  { baseWorkDir = '', fileSize = 0, truncated = false, sessionId = '' } = {},
) {
  const rawList = Array.isArray(events) ? events : [];
  const filtered = [];
  let sidechainCount = 0;
  let nonSidechainCount = 0;
  for (const ev of rawList) {
    if (!ev || typeof ev !== 'object') continue;
    const evType = String(ev.type || '').trim();
    if (NON_DIALOGUE_EVENT_TYPES.has(evType)) continue;
    if (ev.isSidechain === true) {
      sidechainCount += 1;
      continue;
    }
    if (DIALOGUE_CLASS_EVENT_TYPES.has(evType)) {
      nonSidechainCount += 1;
    }
    filtered.push(ev);
    if (filtered.length >= MAX_TIMELINE_EVENTS) break;
  }

  const meta = {
    sessionId: isValidExternalClaudeSessionId(sessionId) ? String(sessionId).trim() : '',
    cwd: '',
    createdAt: '',
    updatedAt: '',
    cliVersion: '',
    branch: '',
    model: '',
    customTitle: '',
    summaryTitle: '',
    firstUserTitle: '',
    sidechainEventCount: sidechainCount,
    nonSidechainEventCount: nonSidechainCount,
    truncated: Boolean(truncated),
    fileSize: Number(fileSize) || 0,
  };

  const items = [];
  let openTrace = null;
  let lastEventIso = '';
  let lastTraceActivityIso = '';
  let lastAssistantItem = null;
  let lastAssistantMsgId = '';
  let stepsCard = null;
  const toolUseTrackers = new Map();
  const todoToolUseIds = new Set();
  const msgDedupState = new Map(); // msgId -> { thoughts: Set, texts: string[], lastTextItem }
  const usageByMsgId = new Map(); // msgId -> { usage, model }
  let latestAssistantUsage = null;
  let latestAssistantModel = '';
  let compactCount = 0;
  let detectedModelContextWindow = 0;
  let totalCostUsd = 0;
  let hasCostUsd = false;
  let resultFallbackUsage = null;

  const ensureTrace = (idx, ts) => {
    if (!openTrace) {
      const startedAt = ts || lastTraceActivityIso || lastEventIso || '';
      openTrace = {
        id: `ext-claude-trace-${idx}`,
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

  const flushTrace = () => {
    if (!openTrace) return;
    const tr = openTrace;
    openTrace = null;
    if (tr.entries.length > 0 || tr.calls.length > 0 || tr.thinking) {
      tr.durationSec = computeDurationSec(tr.startedAt, tr.endedAt || lastEventIso);
      tr.activeHeader = tr.calls[tr.calls.length - 1]?.target || (tr.thinking ? 'Thinking' : '');
      items.push(tr);
    }
  };

  const flushStepsCard = () => {
    if (!stepsCard || !Array.isArray(stepsCard.steps) || stepsCard.steps.length === 0) {
      stepsCard = null;
      return;
    }
    const lastIdx = items.length - 1;
    if (
      lastIdx >= 0 &&
      ((items[lastIdx].kind === 'assistant' && !items[lastIdx].isMilestone) ||
        items[lastIdx].kind === 'trace')
    ) {
      items.splice(lastIdx, 0, stepsCard);
    } else {
      items.push(stepsCard);
    }
    stepsCard = null;
  };

  const getMsgTracker = (msgId) => {
    let entry = msgDedupState.get(msgId);
    if (!entry) {
      entry = { thoughts: new Set(), texts: [], lastTextItem: null };
      msgDedupState.set(msgId, entry);
    }
    return entry;
  };

  const pushUserBubble = (text, attachments, ts, idx) => {
    const cleanText = truncateHeadAndTail(String(text || '').trim(), 24_000);
    const cleanAttachments = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    if (!cleanText && cleanAttachments.length === 0) return;

    flushTrace();
    flushStepsCard();
    if (lastAssistantItem) {
      lastAssistantItem = null;
      lastAssistantMsgId = '';
    }
    if (cleanText && !meta.firstUserTitle) {
      const t = buildSingleLineTitle(cleanText, { useCardSummary: true });
      if (t) meta.firstUserTitle = t;
    }
    items.push({
      id: `ext-claude-user-${idx}`,
      kind: 'user',
      text: cleanText,
      ...(cleanAttachments.length > 0 ? { attachments: cleanAttachments } : {}),
      createdAt: ts || lastEventIso || '',
    });
  };

  for (let i = 0; i < filtered.length; i += 1) {
    const ev = filtered[i];
    const evType = String(ev.type || '').trim();
    const ts = extractEventTimestamp(ev);
    if (ts) {
      lastEventIso = ts;
      if (!meta.createdAt) meta.createdAt = ts;
      meta.updatedAt = ts;
    }

    if (!meta.cwd && ev.cwd) {
      const safeCwd = sanitizeSafeCwd(ev.cwd);
      if (safeCwd) meta.cwd = safeCwd;
    }
    const branch = String(ev.gitBranch || ev.git_branch || '').trim();
    if (branch) meta.branch = sanitizeDisplay(branch);
    if (ev.version && !meta.cliVersion) meta.cliVersion = sanitizeDisplay(ev.version);

    if (evType === 'custom-title') {
      const customTitle = buildSingleLineTitle(
        ev.customTitle ?? ev.custom_title ?? ev.title ?? ev.text ?? '',
      );
      if (customTitle) meta.customTitle = customTitle;
      continue;
    }

    if (evType === 'summary') {
      const summaryTitle = buildSingleLineTitle(ev.summary ?? ev.text ?? '');
      if (summaryTitle) meta.summaryTitle = summaryTitle;
      continue;
    }

    if (evType === 'system') {
      const subtype = String(ev.subtype || '').trim().toLowerCase();
      if (subtype === 'compact_boundary') {
        compactCount += 1;
      }
      if (isClaudeModelSlugValid(ev.model)) {
        meta.model = sanitizeDisplay(ev.model);
      }
      continue;
    }

    if (ev.isMeta === true) {
      continue;
    }

    if (evType === 'user') {
      const msg = ev.message && typeof ev.message === 'object' ? ev.message : ev;
      const rawBlocks = Array.isArray(msg.content) ? msg.content : [];
      for (const block of rawBlocks) {
        if (!block || typeof block !== 'object') continue;
        if (String(block.type || '').trim() !== 'tool_result') continue;
        const toolUseId = String(block.tool_use_id || '').trim();
        const isErr = block.is_error === true;
        const rawText = extractToolResultText(block.content);
        const output = truncateHeadAndTail(sanitizeAndRedactMultiline(rawText).trim(), 1600);
        if (todoToolUseIds.has(toolUseId)) continue;
        const trackedTool = toolUseTrackers.get(toolUseId);
        if (trackedTool) {
          trackedTool.running = false;
          trackedTool.done = true;
          if (isErr) {
            trackedTool.isError = true;
            if (trackedTool.category === 'cmd') trackedTool.exitCode = 1;
            trackedTool.outputPreview = output
              ? output.startsWith('[error]')
                ? output
                : `[error] ${output}`
              : '[error] Tool execution failed';
          } else if (output) {
            if (trackedTool.category === 'edit' && trackedTool.diffPreview) {
              trackedTool.outputPreview = trackedTool.diffPreview;
            } else {
              trackedTool.outputPreview = output;
            }
          }
          if (openTrace && ts) {
            openTrace.endedAt = ts;
            lastTraceActivityIso = ts;
          }
        }
      }

      if (ev.isCompactSummary === true) {
        continue;
      }
      const { text, attachments } = extractUserMessageContentAndImages(msg.content ?? ev.content);
      if (text || attachments.length > 0) {
        pushUserBubble(text, attachments, ts, i);
      }
      continue;
    }

    if (evType === 'assistant') {
      const msg = ev.message && typeof ev.message === 'object' ? ev.message : ev;
      const msgId = String(msg.id || ev.uuid || `assistant-${i}`).trim();
      const isApiErr = ev.isApiErrorMessage === true;
      if (!isApiErr && isClaudeModelSlugValid(msg.model)) {
        meta.model = sanitizeDisplay(msg.model);
      }

      if (!isApiErr && msg.usage && typeof msg.usage === 'object') {
        const u = msg.usage;
        usageByMsgId.set(msgId, { usage: u, model: msg.model || meta.model });
        const ctxSum =
          toNonNegInt(u.input_tokens) +
          toNonNegInt(u.cache_creation_input_tokens) +
          toNonNegInt(u.cache_read_input_tokens);
        if (ctxSum > 0 || !latestAssistantUsage) {
          latestAssistantUsage = u;
          if (isClaudeModelSlugValid(msg.model)) {
            latestAssistantModel = String(msg.model).trim();
          }
        }
      }

      const rawBlocks = Array.isArray(msg.content)
        ? msg.content
        : typeof msg.content === 'string' && msg.content.trim()
          ? [{ type: 'text', text: msg.content }]
          : typeof ev.text === 'string' && ev.text.trim()
            ? [{ type: 'text', text: ev.text }]
            : [];

      const tracker = getMsgTracker(msgId);
      const effectiveBaseWorkDir = baseWorkDir || meta.cwd;

      for (let bIdx = 0; bIdx < rawBlocks.length; bIdx += 1) {
        const block = rawBlocks[bIdx];
        if (!block || typeof block !== 'object') continue;
        const bType = String(block.type || '').trim();

        if (bType === 'thinking') {
          const thoughtText = sanitizeAndRedactMultiline(block.thinking || block.text || '').trim();
          if (!thoughtText || tracker.thoughts.has(thoughtText)) continue;
          tracker.thoughts.add(thoughtText);
          const trace = ensureTrace(i, ts);
          if (ts) {
            trace.endedAt = ts;
            lastTraceActivityIso = ts;
          }
          trace.entries.push({
            kind: 'thought',
            durationSec: 1,
            text: thoughtText.slice(0, 1200),
          });
          if (!trace.thinking) {
            trace.thinking = sanitizeDisplay(thoughtText.slice(0, 400));
          }
          continue;
        }

        if (bType === 'tool_use') {
          const toolId = String(block.id || `tool-${i}-${bIdx}`).trim();
          const toolName = String(block.name || 'tool').trim();
          const toolInput = block.input && typeof block.input === 'object' ? block.input : {};

          if (toolName === 'TodoWrite') {
            todoToolUseIds.add(toolId);
            const rawTodos = Array.isArray(toolInput.todos)
              ? toolInput.todos
              : Array.isArray(toolInput.items)
                ? toolInput.items
                : [];
            const stepsList = rawTodos
              .map((td) => {
                const title = sanitizeDisplay(td?.content || td?.text || td?.title || '');
                if (!title) return null;
                return { title, status: normalizeTodoStatus(td) };
              })
              .filter(Boolean)
              .slice(0, 12);
            if (stepsList.length > 0) {
              if (!stepsCard) {
                stepsCard = {
                  id: `ext-claude-steps-${i}`,
                  kind: 'steps_card',
                  steps: stepsList,
                  createdAt: ts || lastEventIso || '',
                };
              } else {
                stepsCard.steps = stepsList;
              }
            }
            continue;
          }

          const summarized = summarizeClaudeToolUse(toolName, toolInput, {
            baseWorkDir: effectiveBaseWorkDir,
            transport: 'local',
          });
          const existingTool = toolUseTrackers.get(toolId);
          if (existingTool) {
            if (!existingTool.done) {
              Object.assign(existingTool, summarized);
            }
          } else {
            const trace = ensureTrace(i, ts);
            if (ts) {
              trace.endedAt = ts;
              lastTraceActivityIso = ts;
            }
            trace.entries.push(summarized);
            trace.calls.push(summarized);
            toolUseTrackers.set(toolId, summarized);
          }
          continue;
        }

        if (bType === 'text') {
          const textVal = sanitizeAndRedactMultiline(block.text || '').trim();
          if (!textVal) continue;
          if (isApiErr) {
            flushTrace();
            items.push({
              id: `ext-claude-err-${i}-${bIdx}`,
              kind: 'error',
              text: truncateHeadAndTail(textVal, 2000),
              createdAt: ts || lastEventIso || '',
            });
            continue;
          }
          if (tracker.texts.includes(textVal)) continue;

          const clamped = truncateHeadAndTail(textVal, 32_000);
          if (
            tracker.lastTextItem &&
            lastAssistantMsgId === msgId &&
            items[items.length - 1] === tracker.lastTextItem &&
            clamped.startsWith(tracker.lastTextItem.text)
          ) {
            tracker.lastTextItem.text = clamped;
            tracker.texts.push(textVal);
            if (ts) tracker.lastTextItem.createdAt = ts;
            continue;
          }

          if (lastAssistantItem) {
            lastAssistantItem.isFinalReply = false;
            lastAssistantItem.showFooter = false;
          }
          flushTrace();
          const asstItem = {
            id: `ext-claude-asst-${i}-${bIdx}`,
            kind: 'assistant',
            text: clamped,
            isMilestone: false,
            isProgress: false,
            isFinalReply: true,
            showFooter: true,
            model: meta.model ? formatClaudeModelDisplay(meta.model) : '',
            createdAt: ts || lastEventIso || '',
          };
          items.push(asstItem);
          lastAssistantItem = asstItem;
          lastAssistantMsgId = msgId;
          tracker.lastTextItem = asstItem;
          tracker.texts.push(textVal);
        }
      }
      continue;
    }

    if (evType === 'result') {
      if (ev.modelUsage && typeof ev.modelUsage === 'object') {
        const preferred = latestAssistantModel || meta.model;
        if (preferred && ev.modelUsage[preferred]) {
          const cw = toNonNegInt(
            ev.modelUsage[preferred].contextWindow ?? ev.modelUsage[preferred].context_window,
          );
          if (cw > 0) detectedModelContextWindow = cw;
        }
        if (detectedModelContextWindow <= 0) {
          for (const entry of Object.values(ev.modelUsage)) {
            if (!entry || typeof entry !== 'object') continue;
            const cw = toNonNegInt(entry.contextWindow ?? entry.context_window);
            if (cw > 0) {
              detectedModelContextWindow = cw;
              break;
            }
          }
        }
      }
      if (ev.usage && typeof ev.usage === 'object') {
        resultFallbackUsage = ev.usage;
      }
      const cost = Number(ev.total_cost_usd);
      if (Number.isFinite(cost) && cost >= 0) {
        totalCostUsd += cost;
        hasCostUsd = true;
      }
    }
  }

  flushTrace();
  flushStepsCard();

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

  let totalInputTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let hasAnyUsage = false;

  if (usageByMsgId.size > 0) {
    for (const { usage: u } of usageByMsgId.values()) {
      const cacheCreate = toNonNegInt(u.cache_creation_input_tokens);
      const uncached = toNonNegInt(u.input_tokens) + cacheCreate;
      const cacheRead = toNonNegInt(u.cache_read_input_tokens);
      const out = toNonNegInt(u.output_tokens);
      totalInputTokens += uncached;
      totalCacheWriteTokens += cacheCreate;
      totalCacheReadTokens += cacheRead;
      totalOutputTokens += out;
      if (uncached + cacheRead + out > 0) hasAnyUsage = true;
    }
  } else if (resultFallbackUsage) {
    const cacheCreate = toNonNegInt(resultFallbackUsage.cache_creation_input_tokens);
    const uncached = toNonNegInt(resultFallbackUsage.input_tokens) + cacheCreate;
    const cacheRead = toNonNegInt(resultFallbackUsage.cache_read_input_tokens);
    const out = toNonNegInt(resultFallbackUsage.output_tokens);
    totalInputTokens = uncached;
    totalCacheWriteTokens = cacheCreate;
    totalCacheReadTokens = cacheRead;
    totalOutputTokens = out;
    if (uncached + cacheRead + out > 0) hasAnyUsage = true;
  }

  const lastSample = latestAssistantUsage || resultFallbackUsage;
  let lastInputTokens = 0;
  let lastCacheReadTokens = 0;
  let lastOutputTokens = 0;
  let contextTokens = 0;
  if (lastSample) {
    lastInputTokens =
      toNonNegInt(lastSample.input_tokens) + toNonNegInt(lastSample.cache_creation_input_tokens);
    lastCacheReadTokens = toNonNegInt(lastSample.cache_read_input_tokens);
    lastOutputTokens = toNonNegInt(lastSample.output_tokens);
    contextTokens = lastInputTokens + lastCacheReadTokens;
    if (contextTokens > 0 || lastOutputTokens > 0) hasAnyUsage = true;
  }

  let usage = null;
  if (hasAnyUsage) {
    const totalTokens = totalInputTokens + totalCacheReadTokens + totalOutputTokens;
    const modelForLimit = latestAssistantModel || meta.model || '';
    const compactLimit =
      detectedModelContextWindow > 0
        ? detectedModelContextWindow
        : resolveClaudeCompactLimit(modelForLimit);
    const compactPercent =
      compactLimit > 0 ? Math.min(100, Math.max(0, Math.round((contextTokens / compactLimit) * 100))) : null;
    usage = {
      totalTokens,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cacheReadTokens: totalCacheReadTokens,
      ...(totalCacheWriteTokens > 0 ? { cacheWriteTokens: totalCacheWriteTokens } : {}),
      totalInputTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      lastInputTokens,
      lastCacheReadTokens,
      lastOutputTokens,
      contextTokens,
      compactLimit,
      compactPercent,
      compactCount,
      ...(hasCostUsd ? { costUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000 } : {}),
      usageBasis: 'last_turn',
      source: 'claude-external',
    };
  }

  return {
    meta,
    items,
    usage,
  };
}

function prepareBatchSummaryLookup({
  sessionIds = [],
  projectsDir = '',
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
  managedSessionIds = [],
} = {}) {
  const matcher = buildProjectPathMatcher({ repoRoot, worktreePaths, autoCollectWorktrees });
  if (!matcher.hasTargets) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        statusCode: 403,
        errorCode: 'scope_required',
        error: 'A project workspace scope is required to resolve external Claude sessions.',
        results: [],
      },
    };
  }

  const managedSet = new Set(
    (Array.isArray(managedSessionIds) ? managedSessionIds : [...(managedSessionIds || [])])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  );

  const normalized = [];
  const seen = new Set();
  for (const rawSid of Array.isArray(sessionIds) ? sessionIds : []) {
    const cleanSid = typeof rawSid === 'string' ? rawSid.trim() : '';
    if (!isValidExternalClaudeSessionId(cleanSid)) {
      return {
        ok: false,
        errorResult: {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_session_id',
          error: 'Invalid Claude session ID format.',
          results: [],
        },
      };
    }
    const lower = cleanSid.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    normalized.push({ cleanSid, lower });
  }

  if (normalized.length === 0) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_session_id',
        error: 'At least one valid Claude session ID is required.',
        results: [],
      },
    };
  }

  const nonManagedLowers = normalized
    .filter((item) => !managedSet.has(item.lower))
    .map((item) => item.lower);
  const projectsRoot = getClaudeProjectsDir({ projectsDir, claudeConfigDir, env, homeDir });

  return { ok: true, matcher, managedSet, normalized, nonManagedLowers, projectsRoot };
}

/**
 * Resolves lightweight summary metadata and project ownership for a batch of Claude session IDs.
 */
export function resolveExternalClaudeSessionSummariesByIds({
  sessionIds = [],
  projectsDir = '',
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
  managedSessionIds = [],
} = {}) {
  const prep = prepareBatchSummaryLookup({
    sessionIds,
    projectsDir,
    claudeConfigDir,
    env,
    homeDir,
    repoRoot,
    worktreePaths,
    autoCollectWorktrees,
    managedSessionIds,
  });
  if (!prep.ok) return prep.errorResult;

  const { matcher, managedSet, normalized, nonManagedLowers, projectsRoot } = prep;
  const batchRes =
    nonManagedLowers.length > 0
      ? resolveClaudeSessionCandidatesBatchSync(projectsRoot, nonManagedLowers, matcher)
      : { exists: true, realProjectsRoot: '', resolved: new Map() };

  const results = [];
  for (const { cleanSid, lower } of normalized) {
    if (managedSet.has(lower)) {
      results.push({ sessionId: cleanSid, status: 'managed', summary: null });
      continue;
    }
    if (!batchRes.exists) {
      results.push({ sessionId: cleanSid, status: 'not_found', summary: null });
      continue;
    }
    const found = batchRes.resolved.get(lower);
    if (!found || !found.meta) {
      results.push({ sessionId: cleanSid, status: 'not_found', summary: null });
      continue;
    }
    if (isSidechainOnlySession(found.meta, found.indexEntry)) {
      results.push({ sessionId: cleanSid, status: 'not_found', summary: null });
      continue;
    }
    const quickMeta = found.meta;
    const matchInfo = matcher.match(quickMeta.cwd);
    if (!matchInfo.matched) {
      results.push({ sessionId: cleanSid, status: 'forbidden_cross_project', summary: null });
      continue;
    }
    const fullRaw =
      getOrReadCachedFileMetaSync(found.fileEntry, matcher, found.indexEntry?.projectPath || '') ||
      quickMeta;
    const fullMeta = resolveEffectiveMetaWithIndex(fullRaw, found.indexEntry);
    const finalMatch = matcher.match(fullMeta.cwd);
    if (!finalMatch.matched) {
      results.push({ sessionId: cleanSid, status: 'forbidden_cross_project', summary: null });
      continue;
    }
    const summary = buildExternalClaudeSessionSummaryRecord(
      { ...fullMeta, sessionId: cleanSid },
      finalMatch,
      found.indexEntry,
    );
    results.push({
      sessionId: cleanSid,
      status: 'matched',
      summary,
      indexHit: Boolean(found.indexHit),
    });
  }

  return {
    ok: true,
    projectsRoot,
    exists: batchRes.exists,
    results,
  };
}

/**
 * Asynchronous counterpart to `resolveExternalClaudeSessionSummariesByIds`.
 */
export async function resolveExternalClaudeSessionSummariesByIdsAsync({
  sessionIds = [],
  projectsDir = '',
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
  managedSessionIds = [],
} = {}) {
  const prep = prepareBatchSummaryLookup({
    sessionIds,
    projectsDir,
    claudeConfigDir,
    env,
    homeDir,
    repoRoot,
    worktreePaths,
    autoCollectWorktrees,
    managedSessionIds,
  });
  if (!prep.ok) return prep.errorResult;

  const { matcher, managedSet, normalized, nonManagedLowers, projectsRoot } = prep;
  const batchRes =
    nonManagedLowers.length > 0
      ? await resolveClaudeSessionCandidatesBatchAsync(projectsRoot, nonManagedLowers, matcher)
      : { exists: true, realProjectsRoot: '', resolved: new Map() };

  const results = [];
  for (const { cleanSid, lower } of normalized) {
    if (managedSet.has(lower)) {
      results.push({ sessionId: cleanSid, status: 'managed', summary: null });
      continue;
    }
    if (!batchRes.exists) {
      results.push({ sessionId: cleanSid, status: 'not_found', summary: null });
      continue;
    }
    const found = batchRes.resolved.get(lower);
    if (!found || !found.meta) {
      results.push({ sessionId: cleanSid, status: 'not_found', summary: null });
      continue;
    }
    if (isSidechainOnlySession(found.meta, found.indexEntry)) {
      results.push({ sessionId: cleanSid, status: 'not_found', summary: null });
      continue;
    }
    const quickMeta = found.meta;
    const matchInfo = matcher.match(quickMeta.cwd);
    if (!matchInfo.matched) {
      results.push({ sessionId: cleanSid, status: 'forbidden_cross_project', summary: null });
      continue;
    }
    const fullRaw =
      (await getOrReadCachedFileMetaAsync(
        found.fileEntry,
        matcher,
        found.indexEntry?.projectPath || '',
      )) || quickMeta;
    const fullMeta = resolveEffectiveMetaWithIndex(fullRaw, found.indexEntry);
    const finalMatch = matcher.match(fullMeta.cwd);
    if (!finalMatch.matched) {
      results.push({ sessionId: cleanSid, status: 'forbidden_cross_project', summary: null });
      continue;
    }
    const summary = buildExternalClaudeSessionSummaryRecord(
      { ...fullMeta, sessionId: cleanSid },
      finalMatch,
      found.indexEntry,
    );
    results.push({
      sessionId: cleanSid,
      status: 'matched',
      summary,
      indexHit: Boolean(found.indexHit),
    });
  }

  return {
    ok: true,
    projectsRoot,
    exists: batchRes.exists,
    results,
  };
}

function prepareDetailLookup({
  sessionId = '',
  clientStamp = '',
  stamp = '',
  projectsDir = '',
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
  managedSessionIds = [],
  maxBytes = MAX_CLAUDE_DETAIL_BYTES,
} = {}) {
  const cleanSid = String(sessionId || '').trim();
  if (!isValidExternalClaudeSessionId(cleanSid)) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_session_id',
        error: 'Invalid Claude session ID format.',
      },
    };
  }

  const targetLower = cleanSid.toLowerCase();
  const managedSet = new Set(
    (Array.isArray(managedSessionIds) ? managedSessionIds : [...(managedSessionIds || [])])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  );
  if (managedSet.has(targetLower)) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        statusCode: 403,
        errorCode: 'managed_thread_session',
        error: 'Access denied: Claude session is already managed by APT.',
      },
    };
  }

  const matcher = buildProjectPathMatcher({ repoRoot, worktreePaths, autoCollectWorktrees });
  if (!matcher.hasTargets) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        statusCode: 403,
        errorCode: 'scope_required',
        error: 'A project workspace scope is required to inspect external Claude sessions.',
      },
    };
  }

  const projectsRoot = getClaudeProjectsDir({ projectsDir, claudeConfigDir, env, homeDir });
  const budget = Math.max(64 * 1024, Number(maxBytes) || MAX_CLAUDE_DETAIL_BYTES);
  const effectiveClientStamp = String(clientStamp || stamp || '').trim();

  return { ok: true, cleanSid, targetLower, matcher, projectsRoot, budget, effectiveClientStamp };
}

function evaluateDetailPreRead({ batchRes, targetLower, matcher, budget, effectiveClientStamp }) {
  if (!batchRes.exists) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        statusCode: 404,
        errorCode: 'session_not_found',
        error: 'External Claude projects directory does not exist.',
      },
    };
  }

  const found = batchRes.resolved.get(targetLower);
  if (!found || !found.fileEntry || !found.meta) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        statusCode: 404,
        errorCode: 'session_not_found',
        error: 'External Claude session not found.',
      },
    };
  }

  const targetEntry = found.fileEntry;
  const targetMeta = found.meta;
  if (isSidechainOnlySession(targetMeta, found.indexEntry)) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        statusCode: 404,
        errorCode: 'session_not_found',
        error: 'External Claude session not found.',
      },
    };
  }

  // Fail-closed cross-project authorization BEFORE stamp short-circuit or full file load
  const matchInfo = matcher.match(targetMeta.cwd);
  if (!matchInfo.matched) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_cross_project',
        error: 'Access denied: external Claude session belongs to a different project.',
      },
    };
  }

  const statSize = Number(targetEntry.fileStat?.size) || 0;
  const statMtime = Number(targetEntry.fileStat?.mtimeMs) || 0;
  const currentStamp = buildDetailStamp({ mtimeMs: statMtime, statSize, budget, compressed: false });
  if (effectiveClientStamp && effectiveClientStamp === currentStamp) {
    return {
      ok: true,
      unchangedResult: {
        ok: true,
        unchanged: true,
        stamp: currentStamp,
        indexHit: Boolean(found.indexHit),
      },
    };
  }

  return { ok: true, found, targetEntry, targetMeta, statSize };
}

function finalizeDetailPayload({
  cleanSid,
  found,
  targetMeta,
  rawRead,
  matcher,
  repoRoot,
  budget,
  statSize,
}) {
  if (!rawRead) {
    return {
      ok: false,
      statusCode: 404,
      errorCode: 'session_unreadable',
      error: 'External Claude session file could not be read safely.',
    };
  }

  if (
    rawRead.sidechainEventCount > 0 &&
    rawRead.nonSidechainEventCount === 0 &&
    targetMeta.nonSidechainEventCount === 0
  ) {
    return {
      ok: false,
      statusCode: 404,
      errorCode: 'session_not_found',
      error: 'External Claude session not found.',
    };
  }

  const reduced = reduceExternalClaudeSession(rawRead.objects, {
    baseWorkDir: targetMeta.cwd || repoRoot,
    fileSize: rawRead.fileSize,
    truncated: rawRead.truncated,
    sessionId: cleanSid,
  });

  const effectiveCwd = reduced.meta.cwd || targetMeta.cwd || found.indexEntry?.projectPath || '';
  const finalMatch = matcher.match(effectiveCwd);
  if (!finalMatch.matched) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'forbidden_cross_project',
      error: 'Access denied: external Claude session belongs to a different project.',
    };
  }

  const mergedMeta = {
    ...targetMeta,
    ...reduced.meta,
    sessionId: cleanSid,
    cwd: effectiveCwd,
    fileSize: rawRead.fileSize,
    mtimeMs: rawRead.mtimeMs,
    customTitle: reduced.meta.customTitle || targetMeta.customTitle || '',
    summaryTitle: reduced.meta.summaryTitle || targetMeta.summaryTitle || '',
    firstUserTitle: reduced.meta.firstUserTitle || targetMeta.firstUserTitle || '',
    model: reduced.meta.model || targetMeta.model || '',
    branch: reduced.meta.branch || targetMeta.branch || '',
    cliVersion: reduced.meta.cliVersion || targetMeta.cliVersion || '',
    createdAt: reduced.meta.createdAt || targetMeta.createdAt || '',
    updatedAt: reduced.meta.updatedAt || targetMeta.updatedAt || '',
  };

  const summary = buildExternalClaudeSessionSummaryRecord(mergedMeta, finalMatch, found.indexEntry);
  const outStamp = buildDetailStamp({
    mtimeMs: rawRead.mtimeMs,
    statSize: rawRead.statSize ?? statSize,
    budget,
    compressed: false,
  });

  return {
    ok: true,
    unchanged: false,
    stamp: outStamp,
    indexHit: Boolean(found.indexHit),
    session: {
      ...summary,
      truncated: rawRead.truncated,
      parsedBytes: rawRead.parsedBytes,
      totalFileBytes: rawRead.fileSize,
      usage: reduced.usage,
    },
    items: reduced.items,
  };
}

/**
 * Loads the read-only timeline detail for a single external Claude session ID with fail-closed
 * validation, symlink/boundary checks, `sessionId -> filePath` index fast-path, optional `stamp`
 * short-circuit (`unchanged: true`), and strict project `cwd` authorization.
 */
export function loadExternalClaudeSessionDetail({
  sessionId = '',
  clientStamp = '',
  stamp = '',
  projectsDir = '',
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
  managedSessionIds = [],
  maxBytes = MAX_CLAUDE_DETAIL_BYTES,
} = {}) {
  const prep = prepareDetailLookup({
    sessionId,
    clientStamp,
    stamp,
    projectsDir,
    claudeConfigDir,
    env,
    homeDir,
    repoRoot,
    worktreePaths,
    autoCollectWorktrees,
    managedSessionIds,
    maxBytes,
  });
  if (!prep.ok) return prep.errorResult;

  const { cleanSid, targetLower, matcher, projectsRoot, budget, effectiveClientStamp } = prep;
  const batchRes = resolveClaudeSessionCandidatesBatchSync(projectsRoot, [targetLower], matcher);
  const pre = evaluateDetailPreRead({ batchRes, targetLower, matcher, budget, effectiveClientStamp });
  if (!pre.ok) return pre.errorResult;
  if (pre.unchangedResult) return pre.unchangedResult;

  const fallbackCwd = pre.found.indexEntry?.projectPath || '';
  const targetMeta = resolveEffectiveMetaWithIndex(
    getOrReadCachedFileMetaSync(pre.targetEntry, matcher, fallbackCwd) || pre.targetMeta,
    pre.found.indexEntry,
  );
  const rawRead = readClaudeFileDetailSafe(pre.targetEntry.filePath, batchRes.realProjectsRoot, {
    maxBytes,
  });

  return finalizeDetailPayload({
    cleanSid,
    found: pre.found,
    targetMeta,
    rawRead,
    matcher,
    repoRoot,
    budget,
    statSize: pre.statSize,
  });
}

/**
 * Asynchronous counterpart to `loadExternalClaudeSessionDetail`.
 */
export async function loadExternalClaudeSessionDetailAsync({
  sessionId = '',
  clientStamp = '',
  stamp = '',
  projectsDir = '',
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
  managedSessionIds = [],
  maxBytes = MAX_CLAUDE_DETAIL_BYTES,
} = {}) {
  const prep = prepareDetailLookup({
    sessionId,
    clientStamp,
    stamp,
    projectsDir,
    claudeConfigDir,
    env,
    homeDir,
    repoRoot,
    worktreePaths,
    autoCollectWorktrees,
    managedSessionIds,
    maxBytes,
  });
  if (!prep.ok) return prep.errorResult;

  const { cleanSid, targetLower, matcher, projectsRoot, budget, effectiveClientStamp } = prep;
  const batchRes = await resolveClaudeSessionCandidatesBatchAsync(projectsRoot, [targetLower], matcher);
  const pre = evaluateDetailPreRead({ batchRes, targetLower, matcher, budget, effectiveClientStamp });
  if (!pre.ok) return pre.errorResult;
  if (pre.unchangedResult) return pre.unchangedResult;

  const fallbackCwd = pre.found.indexEntry?.projectPath || '';
  const targetMeta = resolveEffectiveMetaWithIndex(
    (await getOrReadCachedFileMetaAsync(pre.targetEntry, matcher, fallbackCwd)) || pre.targetMeta,
    pre.found.indexEntry,
  );
  const rawRead = await readClaudeFileDetailSafeAsync(
    pre.targetEntry.filePath,
    batchRes.realProjectsRoot,
    { maxBytes },
  );

  return finalizeDetailPayload({
    cleanSid,
    found: pre.found,
    targetMeta,
    rawRead,
    matcher,
    repoRoot,
    budget,
    statSize: pre.statSize,
  });
}

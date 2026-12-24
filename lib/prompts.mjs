import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { getStateDir } from './ls-client.mjs';
import { ensureGitExcludeSync, withMemoryLock, writeMemoryFileAtomic } from './memory.mjs';

export const PROMPT_MAX_BYTES = 32 * 1024;
export const PROMPT_VALID_TARGETS = Object.freeze([
  'coordinator',
  'worktree',
  'readonly',
  'review',
]);
export const PROMPT_TARGET_SET = new Set(PROMPT_VALID_TARGETS);
export const PROMPT_VALID_EXTS = new Set(['.md', '.markdown', '.txt']);
export const PROMPT_VALID_SOURCE_TYPES = new Set(['inline', 'file']);
export const PROMPT_EXCLUDE_PATTERNS = Object.freeze(['.agents/prompts/']);

const PROMPT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const WINDOWS_RESERVED_PROMPT_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const PROMPT_META_LINE_RE = /^\s*<!--\s*pt:prompt:meta\s+(\{[\s\S]*?\})\s*-->\s*(?:\r?\n)?/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PROMPT_TAGS = 16;
const MAX_PROMPT_TAG_LEN = 40;
const MAX_PROMPT_TITLE_LEN = 120;
const MAX_PROMPT_DESC_LEN = 240;
const MAX_PROMPT_FILE_PATH_LEN = 1024;
export const MAX_PROMPT_MODELS = 32;
export const MAX_PROMPT_MODEL_PATTERN_LEN = 120;
const NON_CONCRETE_MODEL_TOKEN_RE = /^(?:auto|none|unspecified|inherit|default|model_unspecified|__follow_global__|__inherit__|__custom__)$/i;
const MAX_EVAL_KNOWN_MODELS = 256;
const MAX_EVAL_PROBE_MODELS = 256;
const CJK_CHAR_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;
const PROMPT_SUMMARY_CACHE_MAX = 512;
const PROMPT_DIR_CACHE_MAX = 256;
const PROMPT_DIR_CACHE_TTL_MS = 2500;

// Linear regexes (no nested quantifiers) to neutralize spoofed APT protocol bracket headers and hook control tags
const PROMPT_SPOOF_BRACKET_RE =
  /\[\s*((?:PROJECT\s+COORDINATOR\s+(?:STANDING\s+PROTOCOL|RETIRED)|APT\s+(?:MOUNTED\s+EXTERNAL\s+PROMPTS?|UPDATE|WATCHDOG|V\d+(?:\.\d+)?\s+MIGRATION\s+NOTICE)|(?:THREAD|BOARD|MEMORY|LEGACY|TASK|SYSTEM|DIRECTIVE|HOOK|WATCHDOG|COORDINATOR)_[A-Z0-9_:-]+)(?:[^\r\n\]]{0,80}))\]/gi;
const PROMPT_SPOOF_OPEN_RE =
  /\[\s*((?:PROJECT\s+COORDINATOR(?:\s+STANDING\s+PROTOCOL|\s+RETIRED)?|APT\s+(?:MOUNTED\s+EXTERNAL\s+PROMPTS?|UPDATE|WATCHDOG)|(?:THREAD|BOARD|MEMORY|LEGACY|TASK|SYSTEM|DIRECTIVE|HOOK|WATCHDOG|COORDINATOR)_[A-Z0-9_:-]+))(?=[\s:\]]|$)/gi;
const PROMPT_SPOOF_BARE_HEADER_RE =
  /\[\s*(SYSTEM|DIRECTIVE|BOARD|MEMORY|LEGACY|COORDINATOR|WATCHDOG|HOOK)\s*\](?!\()/g;
const PROMPT_SPOOF_MESSAGE_TAG_RE = /\[\s*Message\s*\]/gi;
const PROMPT_SPOOF_XML_TAG_RE =
  /<(\/?)(CONTEXT_SUMMARY|USER_REQUEST|SYSTEM_MESSAGE|ADDITIONAL_METADATA)([^>\r\n]{0,80})>/gi;
const PROMPT_SPOOF_XML_OPEN_RE =
  /<(\/?)(CONTEXT_SUMMARY|USER_REQUEST|SYSTEM_MESSAGE|ADDITIONAL_METADATA)\b/gi;
const PROMPT_SPOOF_DOSSIER_DELTA_RE =
  /<!--\s*APT_DOSSIER_DELTA_(BEGIN|END)\s*-->/gi;
const PROMPT_SPOOF_ASSIGNMENT_HEADER_RE =
  /^##\s*(Task Instructions|任务指令|Instructions|Completion & Handback Protocol|完成与汇报规范)\s*$/gmi;

const promptMetaCache = new Map();
const promptDirListCache = new Map();

export function resetPromptMetaCache() {
  promptMetaCache.clear();
  promptDirListCache.clear();
}

function createPromptError(message, statusCode = 400, code = 'invalid_request') {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function normalizeEol(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function stripUtf8Bom(text) {
  const s = String(text ?? '');
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function sanitizeInlineMeta(str, maxLen = 180) {
  return String(str ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizePathCompare(p) {
  const resolved = resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isFsPathScopeKey(key) {
  const s = String(key || '').trim();
  if (!s) return false;
  if (/^(?:project|conv):/i.test(s)) return false;
  return isAbsolute(s) || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\') || s.startsWith('/');
}

function normalizePromptProjectKeyForCompare(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (!isFsPathScopeKey(s)) return s;
  const resolved = resolve(s).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function findPromptProjectMapKeys(projectsMap, scopeKey) {
  if (!isPlainObject(projectsMap)) return [];
  const targetRaw = String(scopeKey || '').trim();
  if (!targetRaw) return [];
  const targetNorm = normalizePromptProjectKeyForCompare(targetRaw);
  const matches = [];
  for (const k of Object.keys(projectsMap)) {
    if (UNSAFE_OBJECT_KEYS.has(k)) continue;
    if (k === targetRaw || normalizePromptProjectKeyForCompare(k) === targetNorm) {
      matches.push(k);
    }
  }
  return matches;
}

export function lookupProjectPromptMap(pmConfig, scopeKey) {
  const projectsMap = isPlainObject(pmConfig?.projects) ? pmConfig.projects : null;
  if (!projectsMap || !scopeKey) return {};
  const keys = findPromptProjectMapKeys(projectsMap, scopeKey);
  if (keys.length === 0) return {};
  if (keys.length === 1) {
    return isPlainObject(projectsMap[keys[0]]) ? projectsMap[keys[0]] : {};
  }
  const merged = {};
  for (const k of keys) {
    if (isPlainObject(projectsMap[k])) {
      Object.assign(merged, projectsMap[k]);
    }
  }
  if (Object.prototype.hasOwnProperty.call(projectsMap, scopeKey) && isPlainObject(projectsMap[scopeKey])) {
    Object.assign(merged, projectsMap[scopeKey]);
  }
  return merged;
}

export function deletePromptMountProjectEntry(pmConfig, scopeKey) {
  if (!isPlainObject(pmConfig?.projects) || !scopeKey) return false;
  const keys = findPromptProjectMapKeys(pmConfig.projects, scopeKey);
  if (keys.length === 0) return false;
  for (const k of keys) {
    delete pmConfig.projects[k];
  }
  return true;
}

function invalidatePromptDirCache(dirPath) {
  if (!dirPath) return;
  promptDirListCache.delete(normalizePathCompare(dirPath));
}

function putDirListCache(key, entry) {
  if (promptDirListCache.has(key)) {
    promptDirListCache.delete(key);
  }
  promptDirListCache.set(key, entry);
  while (promptDirListCache.size > PROMPT_DIR_CACHE_MAX) {
    const oldest = promptDirListCache.keys().next().value;
    if (oldest === undefined) break;
    promptDirListCache.delete(oldest);
  }
}

function isPathWithin(childPath, rootPath) {
  const child = normalizePathCompare(childPath);
  const root = normalizePathCompare(rootPath);
  if (child === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return child.startsWith(prefix);
}

function safeLstat(targetPath) {
  if (!targetPath) return null;
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function safeRealpath(targetPath) {
  if (!targetPath) return '';
  try {
    return realpathSync(targetPath);
  } catch {
    return '';
  }
}

function putMetaCache(key, entry) {
  if (promptMetaCache.has(key)) {
    promptMetaCache.delete(key);
  }
  promptMetaCache.set(key, entry);
  while (promptMetaCache.size > PROMPT_SUMMARY_CACHE_MAX) {
    const oldest = promptMetaCache.keys().next().value;
    if (oldest === undefined) break;
    promptMetaCache.delete(oldest);
  }
}

function evictMetaCacheForFile(filePath) {
  const norm = normalizePathCompare(filePath);
  for (const key of promptMetaCache.keys()) {
    if (key === norm || key.startsWith(`${norm}\x00`)) {
      promptMetaCache.delete(key);
    }
  }
}

export function validatePromptId(rawId) {
  if (typeof rawId !== 'string') {
    throw createPromptError(
      'Prompt ID must be a string matching /^[a-z0-9][a-z0-9_-]{0,63}$/.',
      400,
      'invalid_prompt_id',
    );
  }
  const raw = rawId.trim();
  if (!raw) {
    throw createPromptError('Prompt ID is required.', 400, 'invalid_prompt_id');
  }
  if (
    raw.includes('/') ||
    raw.includes('\\') ||
    raw.includes('..') ||
    raw === '.' ||
    CONTROL_CHAR_RE.test(raw) ||
    /\s/.test(raw)
  ) {
    throw createPromptError(
      `Invalid prompt ID "${raw}": path separators, traversal sequences, control characters, and whitespace are forbidden.`,
      400,
      'invalid_prompt_id',
    );
  }
  if (!PROMPT_ID_RE.test(raw)) {
    throw createPromptError(
      `Invalid prompt ID "${raw}": must match /^[a-z0-9][a-z0-9_-]{0,63}$/.`,
      400,
      'invalid_prompt_id',
    );
  }
  if (WINDOWS_RESERVED_PROMPT_RE.test(raw)) {
    throw createPromptError(
      `Invalid prompt ID "${raw}": reserved device name cannot be used.`,
      400,
      'invalid_prompt_id',
    );
  }
  return raw;
}

export function validatePromptScope(rawScope, { allowUndefined = false, fallback = 'project' } = {}) {
  if (rawScope === undefined || rawScope === null || rawScope === '') {
    if (allowUndefined) return fallback;
    throw createPromptError('Prompt scope must be "global" or "project".', 400, 'invalid_request');
  }
  if (typeof rawScope !== 'string') {
    throw createPromptError('Prompt scope must be a string ("global" or "project").', 400, 'invalid_request');
  }
  const norm = rawScope.trim().toLowerCase();
  if (norm !== 'global' && norm !== 'project') {
    throw createPromptError(`Invalid prompt scope "${rawScope}": expected "global" or "project".`, 400, 'invalid_request');
  }
  return norm;
}

export function validatePromptTarget(rawTarget) {
  if (typeof rawTarget !== 'string') {
    throw createPromptError(
      `Invalid prompt target: expected one of ${PROMPT_VALID_TARGETS.join(', ')}.`,
      400,
      'invalid_request',
    );
  }
  const norm = rawTarget.trim().toLowerCase();
  if (!PROMPT_TARGET_SET.has(norm)) {
    throw createPromptError(
      `Invalid prompt target "${rawTarget}": expected one of ${PROMPT_VALID_TARGETS.join(', ')}.`,
      400,
      'invalid_request',
    );
  }
  return norm;
}

export function normalizePromptTargets(rawTargets, { strict = false, allowNull = false, fallback = [] } = {}) {
  if (rawTargets === undefined) {
    return Array.isArray(fallback) ? [...fallback] : [];
  }
  if (rawTargets === null) {
    if (allowNull) return null;
    if (strict) {
      throw createPromptError(
        `Invalid prompt targets: expected an array of ${PROMPT_VALID_TARGETS.join(', ')}.`,
        400,
        'invalid_request',
      );
    }
    return Array.isArray(fallback) ? [...fallback] : [];
  }
  if (!Array.isArray(rawTargets)) {
    if (strict) {
      throw createPromptError(
        `Invalid prompt targets: expected an array of ${PROMPT_VALID_TARGETS.join(', ')}.`,
        400,
        'invalid_request',
      );
    }
    return Array.isArray(fallback) ? [...fallback] : [];
  }
  const out = [];
  const seen = new Set();
  for (const item of rawTargets) {
    if (typeof item !== 'string') {
      if (strict) {
        throw createPromptError(
          `Invalid prompt target entry: expected string in [${PROMPT_VALID_TARGETS.join(', ')}].`,
          400,
          'invalid_request',
        );
      }
      continue;
    }
    const norm = item.trim().toLowerCase();
    if (!PROMPT_TARGET_SET.has(norm)) {
      if (strict) {
        throw createPromptError(
          `Invalid prompt target "${item}": expected one of ${PROMPT_VALID_TARGETS.join(', ')}.`,
          400,
          'invalid_request',
        );
      }
      continue;
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function normalizePromptModels(rawModels, { strict = false, allowNull = false, fallback = [] } = {}) {
  if (rawModels === undefined) {
    return Array.isArray(fallback) ? [...fallback] : [];
  }
  if (rawModels === null) {
    if (allowNull) return null;
    if (strict) {
      throw createPromptError(
        'Invalid prompt models: expected an array of model wildcard patterns.',
        400,
        'invalid_request',
      );
    }
    return Array.isArray(fallback) ? [...fallback] : [];
  }
  if (!Array.isArray(rawModels)) {
    if (strict) {
      throw createPromptError(
        'Invalid prompt models: expected an array of model wildcard patterns.',
        400,
        'invalid_request',
      );
    }
    return Array.isArray(fallback) ? [...fallback] : [];
  }
  if (strict && rawModels.length > MAX_PROMPT_MODELS) {
    throw createPromptError(
      `Invalid prompt models: maximum ${MAX_PROMPT_MODELS} patterns allowed.`,
      400,
      'invalid_request',
    );
  }
  const out = [];
  const seen = new Set();
  for (const item of rawModels) {
    if (typeof item !== 'string') {
      if (strict) {
        throw createPromptError(
          'Invalid prompt model entry: each pattern must be a string.',
          400,
          'invalid_request',
        );
      }
      continue;
    }
    if (CONTROL_CHAR_RE.test(item)) {
      if (strict) {
        throw createPromptError(
          'Invalid prompt model pattern: control characters are forbidden.',
          400,
          'invalid_request',
        );
      }
      continue;
    }
    const clean = item.trim();
    if (!clean) {
      if (strict) {
        throw createPromptError(
          'Invalid prompt model pattern: empty entries are forbidden.',
          400,
          'invalid_request',
        );
      }
      continue;
    }
    if (clean.length > MAX_PROMPT_MODEL_PATTERN_LEN) {
      if (strict) {
        throw createPromptError(
          `Invalid prompt model pattern: exceeds ${MAX_PROMPT_MODEL_PATTERN_LEN} characters.`,
          400,
          'invalid_request',
        );
      }
      continue;
    }
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
      if (!strict && out.length >= MAX_PROMPT_MODELS) break;
    }
  }
  return out;
}

function wildcardMatchCaseInsensitive(text, pattern) {
  const s = String(text ?? '').toLowerCase();
  const p = String(pattern ?? '').toLowerCase();
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < s.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      si += 1;
      pi += 1;
    } else if (pi < p.length && p[pi] === '*') {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') {
    pi += 1;
  }
  return pi === p.length;
}

export function extractModelCandidates(modelContext) {
  const rawValues = [];
  if (typeof modelContext === 'string') {
    rawValues.push(modelContext);
  } else if (isPlainObject(modelContext)) {
    for (const key of [
      'model',
      'resolvedModel',
      'modelEnum',
      'modelDisplayName',
      'displayName',
      'modelSlug',
      'modelName',
      'label',
    ]) {
      if (typeof modelContext[key] === 'string') {
        rawValues.push(modelContext[key]);
      }
    }
  }
  const seen = new Set();
  const addCandidate = (val) => {
    const clean = String(val ?? '').trim().toLowerCase();
    if (!clean || NON_CONCRETE_MODEL_TOKEN_RE.test(clean)) return;
    if (!seen.has(clean)) seen.add(clean);
    const untiered = clean.replace(/-tiered-/g, '-');
    if (untiered && untiered !== clean && !seen.has(untiered)) {
      seen.add(untiered);
    }
    const slugified = clean
      .replace(/[()]+/g, ' ')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    if (slugified && slugified !== clean && !NON_CONCRETE_MODEL_TOKEN_RE.test(slugified) && !seen.has(slugified)) {
      seen.add(slugified);
    }
    const untieredSlug = slugified.replace(/-tiered-/g, '-');
    if (untieredSlug && untieredSlug !== slugified && !seen.has(untieredSlug)) {
      seen.add(untieredSlug);
    }
  };
  for (const raw of rawValues) {
    addCandidate(raw);
  }
  return [...seen];
}

export function matchesModelPatterns(modelContext, patterns) {
  const cleanPatterns = normalizePromptModels(patterns, {
    strict: false,
    allowNull: false,
    fallback: [],
  });
  if (cleanPatterns.length === 0) return true;
  const candidates = extractModelCandidates(modelContext);
  if (candidates.length === 0) return false;
  for (const pattern of cleanPatterns) {
    for (const cand of candidates) {
      if (wildcardMatchCaseInsensitive(cand, pattern)) {
        return true;
      }
    }
  }
  return false;
}

export function normalizePromptTags(rawTags) {
  const items = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === 'string'
      ? rawTags.split(/[,，;；\n]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const clean = sanitizeInlineMeta(item, MAX_PROMPT_TAG_LEN);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_PROMPT_TAGS) break;
  }
  return out;
}

export function validatePromptIdsInput(rawIds, { fieldName = 'promptIds' } = {}) {
  if (rawIds === undefined) return undefined;
  if (!Array.isArray(rawIds)) {
    throw createPromptError(
      `Invalid \`${fieldName}\`: expected an array of prompt IDs.`,
      400,
      'invalid_request',
    );
  }
  const out = [];
  const seen = new Set();
  for (const item of rawIds) {
    if (typeof item !== 'string') {
      throw createPromptError(
        `Invalid \`${fieldName}\` entry: each item must be a prompt ID string.`,
        400,
        'invalid_prompt_id',
      );
    }
    const id = validatePromptId(item);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function estimatePromptTokens(text) {
  const s = String(text ?? '');
  if (!s.trim()) return 0;
  const cjkMatches = s.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherLen = Math.max(0, s.length - cjkCount);
  const estimate = Math.ceil(cjkCount * 0.7 + otherLen / 4);
  return Math.max(1, estimate);
}

export function sanitizePromptContentForInjection(text) {
  let clean = normalizeEol(stripUtf8Bom(text))
    .replace(/[\u2028\u2029]/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '');
  if (!clean) return '';
  clean = clean
    .replace(PROMPT_SPOOF_BRACKET_RE, '($1)')
    .replace(PROMPT_SPOOF_OPEN_RE, '($1')
    .replace(PROMPT_SPOOF_BARE_HEADER_RE, '($1)')
    .replace(PROMPT_SPOOF_MESSAGE_TAG_RE, '(Message)')
    .replace(PROMPT_SPOOF_XML_TAG_RE, '($1$2$3)')
    .replace(PROMPT_SPOOF_XML_OPEN_RE, '($1$2')
    .replace(PROMPT_SPOOF_DOSSIER_DELTA_RE, '(APT-DOSSIER-DELTA-$1)')
    .replace(PROMPT_SPOOF_ASSIGNMENT_HEADER_RE, '### $1');
  return clean;
}

function sanitizePromptTitleForInjection(title) {
  const cleaned = sanitizePromptContentForInjection(sanitizeInlineMeta(title, MAX_PROMPT_TITLE_LEN));
  return cleaned.replace(/\n+/g, ' ').trim();
}

export function defaultPromptMountsSettings() {
  return {
    global: {},
    projects: {},
  };
}

export function isEmptyPromptMountsConfig(cfg) {
  if (!isPlainObject(cfg)) return true;
  const hasGlobal = isPlainObject(cfg.global) && Object.keys(cfg.global).length > 0;
  const hasProjects = isPlainObject(cfg.projects) && Object.keys(cfg.projects).length > 0;
  return !hasGlobal && !hasProjects;
}

function validatePromptMountEntry(rawEntry, { isProjectOverride = false, entryLabel = 'promptMount' } = {}) {
  if (!isPlainObject(rawEntry)) {
    return { ok: false, error: `Invalid ${entryLabel}: expected an object.`, errorCode: 'invalid_request' };
  }
  const out = {};
  if ('enabled' in rawEntry && rawEntry.enabled !== undefined) {
    if (rawEntry.enabled === null) {
      if (!isProjectOverride) {
        return {
          ok: false,
          error: `Invalid ${entryLabel}.enabled: global prompt enabled must be boolean (null is only allowed for project overrides).`,
          errorCode: 'invalid_request',
        };
      }
      out.enabled = null;
    } else if (typeof rawEntry.enabled === 'boolean') {
      out.enabled = rawEntry.enabled;
    } else {
      return {
        ok: false,
        error: `Invalid ${entryLabel}.enabled: expected boolean${isProjectOverride ? ' or null' : ''}.`,
        errorCode: 'invalid_request',
      };
    }
  }
  if ('targets' in rawEntry && rawEntry.targets !== undefined) {
    try {
      out.targets = normalizePromptTargets(rawEntry.targets, {
        strict: true,
        allowNull: isProjectOverride,
      });
    } catch (err) {
      return { ok: false, error: err.message, errorCode: err.code || 'invalid_request' };
    }
  }
  if ('models' in rawEntry && rawEntry.models !== undefined) {
    try {
      out.models = normalizePromptModels(rawEntry.models, {
        strict: true,
        allowNull: isProjectOverride,
      });
    } catch (err) {
      return { ok: false, error: err.message, errorCode: err.code || 'invalid_request' };
    }
  }
  return { ok: true, value: out };
}

export function validatePromptMountsPatchInput(raw, { isProjectOverride = false } = {}) {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Invalid promptMounts: expected an object.', errorCode: 'invalid_request' };
  }

  if (isProjectOverride) {
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (UNSAFE_OBJECT_KEYS.has(k)) {
        return { ok: false, error: `Invalid promptMounts key "${k}".`, errorCode: 'invalid_request' };
      }
      let id;
      try {
        id = validatePromptId(k);
      } catch (err) {
        return { ok: false, error: err.message, errorCode: err.code || 'invalid_prompt_id' };
      }
      if (v === null) {
        out[id] = null;
        continue;
      }
      const check = validatePromptMountEntry(v, {
        isProjectOverride: true,
        entryLabel: `promptMounts[${id}]`,
      });
      if (!check.ok) return check;
      out[id] = check.value;
    }
    return { ok: true, value: out };
  }

  const out = {};
  for (const key of Object.keys(raw)) {
    if (UNSAFE_OBJECT_KEYS.has(key) || (key !== 'global' && key !== 'projects')) {
      return {
        ok: false,
        error: `Invalid promptMounts key "${key}": expected "global" or "projects".`,
        errorCode: 'invalid_request',
      };
    }
  }
  if ('global' in raw && raw.global !== undefined) {
    if (!isPlainObject(raw.global)) {
      return { ok: false, error: 'Invalid promptMounts.global: expected an object.', errorCode: 'invalid_request' };
    }
    const nextGlobal = {};
    for (const [k, v] of Object.entries(raw.global)) {
      if (UNSAFE_OBJECT_KEYS.has(k)) {
        return { ok: false, error: `Invalid promptMounts.global key "${k}".`, errorCode: 'invalid_request' };
      }
      let id;
      try {
        id = validatePromptId(k);
      } catch (err) {
        return { ok: false, error: err.message, errorCode: err.code || 'invalid_prompt_id' };
      }
      if (v === null) {
        nextGlobal[id] = null;
        continue;
      }
      const check = validatePromptMountEntry(v, {
        isProjectOverride: false,
        entryLabel: `promptMounts.global[${id}]`,
      });
      if (!check.ok) return check;
      nextGlobal[id] = check.value;
    }
    out.global = nextGlobal;
  }
  if ('projects' in raw && raw.projects !== undefined) {
    if (!isPlainObject(raw.projects)) {
      return { ok: false, error: 'Invalid promptMounts.projects: expected an object.', errorCode: 'invalid_request' };
    }
    const nextProjects = {};
    for (const [scopeKey, projMap] of Object.entries(raw.projects)) {
      if (UNSAFE_OBJECT_KEYS.has(scopeKey) || !String(scopeKey || '').trim()) {
        return { ok: false, error: `Invalid promptMounts.projects scope key "${scopeKey}".`, errorCode: 'invalid_request' };
      }
      if (projMap === null) {
        nextProjects[scopeKey] = null;
        continue;
      }
      const subCheck = validatePromptMountsPatchInput(projMap, { isProjectOverride: true });
      if (!subCheck.ok) return subCheck;
      nextProjects[scopeKey] = subCheck.value;
    }
    out.projects = nextProjects;
  }
  return { ok: true, value: out };
}

export function normalizePromptMountsConfig(raw) {
  const out = defaultPromptMountsSettings();
  if (!isPlainObject(raw)) return out;
  if (isPlainObject(raw.global)) {
    for (const [k, v] of Object.entries(raw.global)) {
      if (UNSAFE_OBJECT_KEYS.has(k) || !isPlainObject(v)) continue;
      let id;
      try {
        id = validatePromptId(k);
      } catch {
        continue;
      }
      const entry = {};
      if (typeof v.enabled === 'boolean') entry.enabled = v.enabled;
      if (Array.isArray(v.targets)) {
        entry.targets = normalizePromptTargets(v.targets, { strict: false, allowNull: false });
      }
      if (Array.isArray(v.models)) {
        entry.models = normalizePromptModels(v.models, { strict: false, allowNull: false });
      }
      if (Object.keys(entry).length > 0) {
        out.global[id] = entry;
      }
    }
  }
  if (isPlainObject(raw.projects)) {
    for (const [scopeKey, projMap] of Object.entries(raw.projects)) {
      if (UNSAFE_OBJECT_KEYS.has(scopeKey) || !String(scopeKey || '').trim() || !isPlainObject(projMap)) {
        continue;
      }
      const normMap = {};
      for (const [k, v] of Object.entries(projMap)) {
        if (UNSAFE_OBJECT_KEYS.has(k) || !isPlainObject(v)) continue;
        let id;
        try {
          id = validatePromptId(k);
        } catch {
          continue;
        }
        const entry = {};
        if (typeof v.enabled === 'boolean' || v.enabled === null) {
          entry.enabled = v.enabled;
        }
        if (v.targets === null || Array.isArray(v.targets)) {
          entry.targets = normalizePromptTargets(v.targets, { strict: false, allowNull: true });
        }
        if (v.models === null || Array.isArray(v.models)) {
          entry.models = normalizePromptModels(v.models, { strict: false, allowNull: true });
        }
        if (Object.keys(entry).length > 0) {
          normMap[id] = entry;
        }
      }
      if (Object.keys(normMap).length > 0) {
        out.projects[scopeKey] = normMap;
      }
    }
  }
  return out;
}

export function getGlobalPromptsDir(stateDir = '') {
  const base = String(stateDir || '').trim() ? resolve(String(stateDir).trim()) : getStateDir();
  return join(base, 'prompts');
}

export function getProjectPromptsDir(workspacePath = '') {
  const clean = String(workspacePath || '').trim();
  if (!clean) return '';
  return join(resolve(clean), '.agents', 'prompts');
}

export function getPromptFilePath({ scope = 'project', stateDir = '', workspacePath = '', id }) {
  const cleanId = validatePromptId(id);
  const cleanScope = validatePromptScope(scope);
  const dir =
    cleanScope === 'global' ? getGlobalPromptsDir(stateDir) : getProjectPromptsDir(workspacePath);
  if (!dir) return '';
  const resolvedDir = resolve(dir);
  const target = resolve(resolvedDir, `${cleanId}.md`);
  if (!isPathWithin(target, resolvedDir)) {
    throw createPromptError(`Prompt path escaped prompts directory for "${cleanId}".`, 403, 'SYMLINK_ESCAPE');
  }
  return target;
}

function assertSafePromptsRootDir({ scope = 'project', stateDir = '', workspacePath = '', create = false }) {
  const cleanScope = validatePromptScope(scope);
  const promptsDir =
    cleanScope === 'global' ? getGlobalPromptsDir(stateDir) : getProjectPromptsDir(workspacePath);
  if (!promptsDir) {
    return { ok: false, rootReal: '', promptsDir: '', promptsReal: '' };
  }
  const baseRoot =
    cleanScope === 'global'
      ? String(stateDir || '').trim()
        ? resolve(String(stateDir).trim())
        : getStateDir()
      : resolve(String(workspacePath || '').trim());

  let baseReal = safeRealpath(baseRoot);
  if (!baseReal) {
    if (!create) return { ok: false, rootReal: '', promptsDir, promptsReal: '' };
    mkdirSync(baseRoot, { recursive: true });
    baseReal = safeRealpath(baseRoot);
    if (!baseReal) {
      throw createPromptError(`Unable to resolve prompts base directory "${baseRoot}".`, 403, 'SYMLINK_ESCAPE');
    }
  }

  if (cleanScope === 'project') {
    const agentsDir = join(baseRoot, '.agents');
    const agentsLst = safeLstat(agentsDir);
    if (agentsLst) {
      if (agentsLst.isSymbolicLink() || !agentsLst.isDirectory()) {
        throw createPromptError(
          `Project prompts parent directory "${agentsDir}" is a symlink or non-directory.`,
          403,
          'SYMLINK_ESCAPE',
        );
      }
      const agentsReal = safeRealpath(agentsDir);
      if (!agentsReal || !isPathWithin(agentsReal, baseReal)) {
        throw createPromptError(
          `Project prompts parent directory "${agentsDir}" resolves outside workspace boundary.`,
          403,
          'SYMLINK_ESCAPE',
        );
      }
    }
  }

  let dirLst = safeLstat(promptsDir);
  if (!dirLst) {
    if (!create) return { ok: true, rootReal: baseReal, promptsDir, promptsReal: '' };
    mkdirSync(promptsDir, { recursive: true });
    dirLst = safeLstat(promptsDir);
  }
  if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    throw createPromptError(
      `Prompts directory "${promptsDir}" is a symlink or non-directory.`,
      403,
      'SYMLINK_ESCAPE',
    );
  }
  const promptsReal = safeRealpath(promptsDir);
  if (!promptsReal || !isPathWithin(promptsReal, baseReal)) {
    throw createPromptError(
      `Prompts directory "${promptsDir}" resolves outside allowed boundary.`,
      403,
      'SYMLINK_ESCAPE',
    );
  }
  return { ok: true, rootReal: baseReal, promptsDir, promptsReal };
}

function assertSafeManagedPromptFile({ scope, stateDir, workspacePath, id, createDir = false }) {
  const cleanId = validatePromptId(id);
  const dirCheck = assertSafePromptsRootDir({ scope, stateDir, workspacePath, create: createDir });
  const filePath = getPromptFilePath({ scope, stateDir, workspacePath, id: cleanId });
  if (!filePath || !dirCheck.ok) {
    return {
      exists: false,
      id: cleanId,
      filePath: filePath || '',
      promptsDir: dirCheck.promptsDir,
      promptsReal: dirCheck.promptsReal,
      rootReal: dirCheck.rootReal,
      lstat: null,
    };
  }
  const lst = safeLstat(filePath);
  if (!lst) {
    return {
      exists: false,
      id: cleanId,
      filePath,
      promptsDir: dirCheck.promptsDir,
      promptsReal: dirCheck.promptsReal,
      rootReal: dirCheck.rootReal,
      lstat: null,
    };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw createPromptError(
      `Refusing to access symlinked or non-regular prompt file "${cleanId}".`,
      403,
      'SYMLINK_ESCAPE',
    );
  }
  const fileReal = safeRealpath(filePath);
  if (
    !fileReal ||
    !dirCheck.promptsReal ||
    !isPathWithin(fileReal, dirCheck.promptsReal) ||
    !isPathWithin(fileReal, dirCheck.rootReal)
  ) {
    throw createPromptError(
      `Prompt file "${cleanId}" resolves outside allowed boundary.`,
      403,
      'SYMLINK_ESCAPE',
    );
  }
  return {
    exists: true,
    id: cleanId,
    filePath,
    fileReal,
    promptsDir: dirCheck.promptsDir,
    promptsReal: dirCheck.promptsReal,
    rootReal: dirCheck.rootReal,
    lstat: lst,
  };
}

function readRegularFileBoundedUtf8(filePath, maxBytes = PROMPT_MAX_BYTES, expectedLstat = null) {
  let fd = -1;
  try {
    const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
    fd = openSync(filePath, openFlags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, fileStatus: 'not_file', content: '', byteSize: 0, mtimeMs: 0 };
    }
    if (
      expectedLstat &&
      Number(expectedLstat.ino) > 0 &&
      (st.dev !== expectedLstat.dev || st.ino !== expectedLstat.ino)
    ) {
      return {
        ok: false,
        fileStatus: 'invalid_path',
        content: '',
        byteSize: 0,
        mtimeMs: 0,
        error: 'Prompt file identity changed during open (possible symlink race).',
      };
    }
    if (st.size > maxBytes) {
      return { ok: false, fileStatus: 'too_large', content: '', byteSize: st.size, mtimeMs: st.mtimeMs || 0 };
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > maxBytes) {
      return { ok: false, fileStatus: 'too_large', content: '', byteSize: Math.max(st.size, offset), mtimeMs: st.mtimeMs || 0 };
    }
    const content = normalizeEol(stripUtf8Bom(buf.subarray(0, offset).toString('utf8')));
    return { ok: true, fileStatus: 'ok', content, byteSize: offset, mtimeMs: st.mtimeMs || 0 };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, fileStatus: 'missing', content: '', byteSize: 0, mtimeMs: 0 };
    }
    if (err?.code === 'ELOOP') {
      return {
        ok: false,
        fileStatus: 'not_file',
        content: '',
        byteSize: 0,
        mtimeMs: 0,
        error: 'Refusing to follow symbolic link when opening prompt file.',
      };
    }
    return { ok: false, fileStatus: 'read_error', content: '', byteSize: 0, mtimeMs: 0, error: err?.message || 'Read error' };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

export function validateExternalPromptFilePath(rawPath, { workspacePath = '' } = {}) {
  if (typeof rawPath !== 'string') {
    throw createPromptError('External prompt filePath must be a string.', 400, 'invalid_file_path');
  }
  if (rawPath.length > 0 && /[ .]$/.test(rawPath)) {
    throw createPromptError(
      'External prompt filePath must not end with a trailing space or dot.',
      400,
      'invalid_file_path',
    );
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw createPromptError('External prompt filePath is required for sourceType "file".', 400, 'invalid_file_path');
  }
  if (trimmed.length > MAX_PROMPT_FILE_PATH_LEN) {
    throw createPromptError(`External prompt filePath exceeds ${MAX_PROMPT_FILE_PATH_LEN} characters.`, 400, 'invalid_file_path');
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw createPromptError('External prompt filePath must not contain control characters or NUL bytes.', 400, 'invalid_file_path');
  }
  // Block UNC network paths (\\server\share, //server/share) and Win32 device namespaces (\\.\, \\?\)
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    throw createPromptError(
      'Network UNC and Win32 device paths are forbidden for external prompts.',
      400,
      'invalid_file_path',
    );
  }
  if (SCHEME_PREFIX_RE.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw createPromptError('External prompt filePath must be a local filesystem path (URL schemes are forbidden).', 400, 'invalid_file_path');
  }
  if (/^[A-Za-z]:(?![\\/])/.test(trimmed)) {
    throw createPromptError('Drive-relative Windows paths are forbidden; use an absolute or workspace-relative path.', 400, 'invalid_file_path');
  }
  // Block NTFS Alternate Data Streams (any colon outside the leading Windows drive prefix)
  const pathWithoutDrive = /^[A-Za-z]:[\\/]/.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (pathWithoutDrive.includes(':')) {
    throw createPromptError(
      'NTFS alternate data streams and extra colons are forbidden in external prompt paths.',
      400,
      'invalid_file_path',
    );
  }
  // Block Windows reserved device names and trailing spaces/dots in any path segment
  const segments = pathWithoutDrive.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') continue;
    if (/[ .]$/.test(seg)) {
      throw createPromptError(
        `Invalid external prompt path segment "${seg}": trailing spaces and dots are forbidden.`,
        400,
        'invalid_file_path',
      );
    }
    const dotIdx = seg.indexOf('.');
    const stem = dotIdx >= 0 ? seg.slice(0, dotIdx) : seg;
    if (WINDOWS_RESERVED_PROMPT_RE.test(stem)) {
      throw createPromptError(
        `Invalid external prompt path segment "${seg}": Windows reserved device names are forbidden.`,
        400,
        'invalid_file_path',
      );
    }
  }

  const ext = extname(trimmed).toLowerCase();
  if (!PROMPT_VALID_EXTS.has(ext)) {
    throw createPromptError(
      `Unsupported external prompt extension "${ext || '(none)'}": only .md, .markdown, and .txt are allowed.`,
      400,
      'invalid_file_extension',
    );
  }

  const isAbs = isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed);
  if (isAbs) {
    return { rawPath: trimmed, resolvedPath: resolve(trimmed), isRelative: false };
  }

  const cleanWs = String(workspacePath || '').trim();
  if (!cleanWs) {
    throw createPromptError(
      'Relative external prompt filePath requires a bound workspacePath.',
      400,
      'invalid_file_path',
    );
  }
  const resolvedWs = resolve(cleanWs);
  const resolvedTarget = resolve(resolvedWs, trimmed);
  if (!isPathWithin(resolvedTarget, resolvedWs)) {
    throw createPromptError(
      `Relative external prompt filePath "${trimmed}" escapes workspace boundary.`,
      400,
      'invalid_file_path',
    );
  }
  return { rawPath: trimmed, resolvedPath: resolvedTarget, isRelative: true };
}

export function readExternalPromptFile(rawFilePath, { workspacePath = '' } = {}) {
  let validated;
  try {
    validated = validateExternalPromptFilePath(rawFilePath, { workspacePath });
  } catch (err) {
    return {
      ok: false,
      fileStatus: 'invalid_path',
      resolvedPath: '',
      content: '',
      byteSize: 0,
      mtimeMs: 0,
      error: err.message,
    };
  }

  const lst = safeLstat(validated.resolvedPath);
  if (!lst) {
    return {
      ok: false,
      fileStatus: 'missing',
      resolvedPath: validated.resolvedPath,
      content: '',
      byteSize: 0,
      mtimeMs: 0,
    };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return {
      ok: false,
      fileStatus: 'not_file',
      resolvedPath: validated.resolvedPath,
      content: '',
      byteSize: 0,
      mtimeMs: 0,
      error: 'External prompt path must be a regular file (symlinks, directories, devices, and FIFOs are rejected).',
    };
  }

  const realFile = safeRealpath(validated.resolvedPath);
  if (!realFile) {
    return {
      ok: false,
      fileStatus: 'missing',
      resolvedPath: validated.resolvedPath,
      content: '',
      byteSize: 0,
      mtimeMs: 0,
    };
  }
  if (validated.isRelative) {
    const realWs = safeRealpath(resolve(String(workspacePath).trim()));
    if (!realWs || !isPathWithin(realFile, realWs)) {
      return {
        ok: false,
        fileStatus: 'invalid_path',
        resolvedPath: validated.resolvedPath,
        content: '',
        byteSize: 0,
        mtimeMs: 0,
        error: 'Relative external prompt file resolves outside workspace boundary.',
      };
    }
  }

  if (lst.size > PROMPT_MAX_BYTES) {
    return {
      ok: false,
      fileStatus: 'too_large',
      resolvedPath: realFile,
      content: '',
      byteSize: lst.size,
      mtimeMs: lst.mtimeMs || 0,
    };
  }

  const readRes = readRegularFileBoundedUtf8(realFile, PROMPT_MAX_BYTES, lst);
  return {
    ...readRes,
    resolvedPath: realFile,
  };
}

export function parsePromptDocument(rawText, fallbackId = '') {
  const raw = normalizeEol(stripUtf8Bom(rawText));
  const m = raw.match(PROMPT_META_LINE_RE);
  let meta = {};
  let body = raw;
  if (m) {
    body = raw.slice(m[0].length);
    try {
      const parsed = JSON.parse(m[1]);
      if (isPlainObject(parsed)) meta = parsed;
    } catch {
      meta = {};
    }
  }
  const sourceType =
    typeof meta.sourceType === 'string' && PROMPT_VALID_SOURCE_TYPES.has(meta.sourceType.trim().toLowerCase())
      ? meta.sourceType.trim().toLowerCase()
      : 'inline';
  const filePath = sourceType === 'file' && typeof meta.filePath === 'string' ? meta.filePath.trim() : '';
  const defaultTargets = normalizePromptTargets(meta.defaultTargets, { strict: false, allowNull: false, fallback: [] });
  const defaultModels = normalizePromptModels(meta.defaultModels, { strict: false, allowNull: false, fallback: [] });
  return {
    id: fallbackId,
    title: sanitizeInlineMeta(meta.title || '', MAX_PROMPT_TITLE_LEN) || fallbackId,
    description: sanitizeInlineMeta(meta.description || '', MAX_PROMPT_DESC_LEN),
    tags: normalizePromptTags(meta.tags),
    sourceType,
    ...(sourceType === 'file' ? { filePath } : {}),
    defaultTargets,
    defaultModels,
    updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt.trim() : '',
    body,
  };
}

export function formatPromptDocument({
  title = '',
  description = '',
  tags = [],
  sourceType = 'inline',
  filePath = '',
  defaultTargets = [],
  defaultModels = [],
  updatedAt = new Date().toISOString(),
  body = '',
}) {
  const cleanSourceType = sourceType === 'file' ? 'file' : 'inline';
  const meta = {
    title: sanitizeInlineMeta(title, MAX_PROMPT_TITLE_LEN),
    description: sanitizeInlineMeta(description, MAX_PROMPT_DESC_LEN),
    tags: normalizePromptTags(tags),
    sourceType: cleanSourceType,
    ...(cleanSourceType === 'file' ? { filePath: String(filePath || '').trim() } : {}),
    defaultTargets: normalizePromptTargets(defaultTargets, { strict: false, allowNull: false, fallback: [] }),
    defaultModels: normalizePromptModels(defaultModels, { strict: false, allowNull: false, fallback: [] }),
    updatedAt: String(updatedAt || new Date().toISOString()),
  };
  const safeMetaJson = JSON.stringify(meta).replace(/-->/g, '--\\u003e');
  const metaLine = `<!-- pt:prompt:meta ${safeMetaJson} -->`;
  if (cleanSourceType === 'file') {
    return `${metaLine}\n`;
  }
  const strippedBody = normalizeEol(stripUtf8Bom(body)).replace(PROMPT_META_LINE_RE, '').replace(/^\n+/, '');
  if (!strippedBody.trim()) {
    return `${metaLine}\n`;
  }
  const bodyBytes = Buffer.byteLength(strippedBody, 'utf8');
  const finalBody =
    strippedBody.endsWith('\n') || bodyBytes >= PROMPT_MAX_BYTES ? strippedBody : `${strippedBody}\n`;
  return `${metaLine}\n${finalBody}`;
}

function readManagedPromptFileRecord({ scope, stateDir, workspacePath, id, includeContent = true }) {
  let safeFile;
  try {
    safeFile = assertSafeManagedPromptFile({ scope, stateDir, workspacePath, id, createDir: false });
  } catch (err) {
    return {
      exists: false,
      id,
      scope,
      fileStatus: 'invalid_path',
      error: err.message,
      content: '',
      byteSize: 0,
      tokens: 0,
      sourceType: 'inline',
      title: id,
      description: '',
      tags: [],
      defaultTargets: [],
      defaultModels: [],
      updatedAt: '',
      path: '',
    };
  }
  if (!safeFile.exists) return null;

  const st = safeFile.lstat;
  const stamp = `${st.mtimeMs}:${st.size}`;
  const cacheKey = `${normalizePathCompare(safeFile.filePath)}\x00meta`;

  if (!includeContent) {
    const cached = promptMetaCache.get(cacheKey);
    if (cached && cached.stamp === stamp) {
      let extStatus = cached.fileStatus;
      let extTokens = cached.tokens;
      let extByteSize = cached.byteSize;
      if (cached.sourceType === 'file' && cached.filePath) {
        const extCheck = validateExternalPathForStatOnly(cached.filePath, workspacePath);
        if (!extCheck.ok) {
          extStatus = extCheck.fileStatus;
          extTokens = 0;
          extByteSize = extCheck.byteSize || 0;
        } else {
          const extKey = `${normalizePathCompare(extCheck.resolvedPath)}\x00ext`;
          const extCached = promptMetaCache.get(extKey);
          if (extCached && extCached.stamp === extCheck.stamp) {
            extStatus = extCached.fileStatus;
            extTokens = extCached.tokens;
            extByteSize = extCached.byteSize;
          } else {
            const extRead = readExternalPromptFile(cached.filePath, { workspacePath });
            extStatus = extRead.fileStatus;
            extByteSize = extRead.byteSize || 0;
            extTokens = extRead.ok ? estimatePromptTokens(extRead.content) : 0;
            putMetaCache(extKey, {
              stamp: extCheck.stamp,
              fileStatus: extStatus,
              byteSize: extByteSize,
              tokens: extTokens,
            });
          }
        }
      }
      return {
        exists: true,
        id,
        scope,
        path: safeFile.filePath,
        title: cached.title,
        description: cached.description,
        tags: cached.tags,
        sourceType: cached.sourceType,
        ...(cached.sourceType === 'file' ? { filePath: cached.filePath } : {}),
        defaultTargets: cached.defaultTargets,
        defaultModels: Array.isArray(cached.defaultModels) ? cached.defaultModels : [],
        updatedAt: cached.updatedAt,
        fileStatus: extStatus,
        byteSize: extByteSize,
        tokens: extTokens,
        content: '',
      };
    }
  }

  const bounded = readRegularFileBoundedUtf8(safeFile.filePath, PROMPT_MAX_BYTES + 8192, st);
  if (!bounded.ok) {
    return {
      exists: true,
      id,
      scope,
      path: safeFile.filePath,
      title: id,
      description: '',
      tags: [],
      sourceType: 'inline',
      defaultTargets: [],
      defaultModels: [],
      updatedAt: st.mtime ? st.mtime.toISOString() : '',
      fileStatus: bounded.fileStatus,
      byteSize: bounded.byteSize || st.size || 0,
      tokens: 0,
      content: '',
    };
  }

  const doc = parsePromptDocument(bounded.content, id);
  const effectiveUpdatedAt = doc.updatedAt || (st.mtime ? st.mtime.toISOString() : '');
  if (doc.sourceType === 'file') {
    const extRead = readExternalPromptFile(doc.filePath, { workspacePath });
    const extTokens = extRead.ok ? estimatePromptTokens(extRead.content) : 0;
    const extByteSize = extRead.byteSize || 0;
    putMetaCache(cacheKey, {
      stamp,
      title: doc.title,
      description: doc.description,
      tags: doc.tags,
      sourceType: 'file',
      filePath: doc.filePath,
      defaultTargets: doc.defaultTargets,
      defaultModels: doc.defaultModels,
      updatedAt: effectiveUpdatedAt,
      fileStatus: extRead.fileStatus,
      byteSize: extByteSize,
      tokens: extTokens,
    });
    if (extRead.resolvedPath && extRead.mtimeMs) {
      putMetaCache(`${normalizePathCompare(extRead.resolvedPath)}\x00ext`, {
        stamp: `${extRead.mtimeMs}:${extRead.byteSize}`,
        fileStatus: extRead.fileStatus,
        byteSize: extByteSize,
        tokens: extTokens,
      });
    }
    return {
      exists: true,
      id,
      scope,
      path: safeFile.filePath,
      resolvedFilePath: extRead.resolvedPath || '',
      title: doc.title,
      description: doc.description,
      tags: doc.tags,
      sourceType: 'file',
      filePath: doc.filePath,
      defaultTargets: doc.defaultTargets,
      defaultModels: doc.defaultModels,
      updatedAt: effectiveUpdatedAt,
      fileStatus: extRead.fileStatus,
      ...(extRead.error ? { fileError: extRead.error } : {}),
      byteSize: extByteSize,
      tokens: extTokens,
      content: includeContent && extRead.ok ? extRead.content : '',
    };
  }

  const bodyBytes = Buffer.byteLength(doc.body, 'utf8');
  if (bodyBytes > PROMPT_MAX_BYTES) {
    putMetaCache(cacheKey, {
      stamp,
      title: doc.title,
      description: doc.description,
      tags: doc.tags,
      sourceType: 'inline',
      filePath: '',
      defaultTargets: doc.defaultTargets,
      defaultModels: doc.defaultModels,
      updatedAt: effectiveUpdatedAt,
      fileStatus: 'too_large',
      byteSize: bodyBytes,
      tokens: 0,
    });
    return {
      exists: true,
      id,
      scope,
      path: safeFile.filePath,
      title: doc.title,
      description: doc.description,
      tags: doc.tags,
      sourceType: 'inline',
      defaultTargets: doc.defaultTargets,
      defaultModels: doc.defaultModels,
      updatedAt: effectiveUpdatedAt,
      fileStatus: 'too_large',
      byteSize: bodyBytes,
      tokens: 0,
      content: '',
    };
  }

  const tokens = estimatePromptTokens(doc.body);
  putMetaCache(cacheKey, {
    stamp,
    title: doc.title,
    description: doc.description,
    tags: doc.tags,
    sourceType: 'inline',
    filePath: '',
    defaultTargets: doc.defaultTargets,
    defaultModels: doc.defaultModels,
    updatedAt: effectiveUpdatedAt,
    fileStatus: 'ok',
    byteSize: bodyBytes,
    tokens,
  });
  return {
    exists: true,
    id,
    scope,
    path: safeFile.filePath,
    title: doc.title,
    description: doc.description,
    tags: doc.tags,
    sourceType: 'inline',
    defaultTargets: doc.defaultTargets,
    defaultModels: doc.defaultModels,
    updatedAt: effectiveUpdatedAt,
    fileStatus: 'ok',
    byteSize: bodyBytes,
    tokens,
    content: includeContent ? doc.body : '',
  };
}

function validateExternalPathForStatOnly(rawFilePath, workspacePath) {
  let validated;
  try {
    validated = validateExternalPromptFilePath(rawFilePath, { workspacePath });
  } catch (err) {
    return { ok: false, fileStatus: 'invalid_path', resolvedPath: '', stamp: '', byteSize: 0 };
  }
  const lst = safeLstat(validated.resolvedPath);
  if (!lst) return { ok: false, fileStatus: 'missing', resolvedPath: validated.resolvedPath, stamp: '', byteSize: 0 };
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, fileStatus: 'not_file', resolvedPath: validated.resolvedPath, stamp: '', byteSize: 0 };
  }
  if (lst.size > PROMPT_MAX_BYTES) {
    return { ok: false, fileStatus: 'too_large', resolvedPath: validated.resolvedPath, stamp: `${lst.mtimeMs}:${lst.size}`, byteSize: lst.size };
  }
  const realFile = safeRealpath(validated.resolvedPath);
  if (!realFile) {
    return { ok: false, fileStatus: 'missing', resolvedPath: validated.resolvedPath, stamp: '', byteSize: 0 };
  }
  if (validated.isRelative) {
    const realWs = safeRealpath(resolve(String(workspacePath).trim()));
    if (!realWs || !isPathWithin(realFile, realWs)) {
      return { ok: false, fileStatus: 'invalid_path', resolvedPath: validated.resolvedPath, stamp: '', byteSize: 0 };
    }
  }
  return {
    ok: true,
    fileStatus: 'ok',
    resolvedPath: realFile,
    stamp: `${lst.mtimeMs}:${lst.size}`,
    byteSize: lst.size,
  };
}

function listPromptIdsInDir({ scope, stateDir, workspacePath }) {
  const dirPath =
    scope === 'global' ? getGlobalPromptsDir(stateDir) : getProjectPromptsDir(workspacePath);
  if (!dirPath) return [];
  const cacheKey = normalizePathCompare(dirPath);
  const now = Date.now();
  const cached = promptDirListCache.get(cacheKey);
  if (cached && now - cached.cachedAt < PROMPT_DIR_CACHE_TTL_MS) {
    if (!cached.exists) {
      return cached.ids;
    }
    const dirLst = safeLstat(dirPath);
    if (
      dirLst &&
      !dirLst.isSymbolicLink() &&
      dirLst.isDirectory() &&
      dirLst.mtimeMs === cached.mtimeMs
    ) {
      return cached.ids;
    }
  }

  let dirCheck;
  try {
    dirCheck = assertSafePromptsRootDir({ scope, stateDir, workspacePath, create: false });
  } catch {
    return [];
  }
  if (!dirCheck.ok || !dirCheck.promptsReal || !existsSync(dirCheck.promptsDir)) {
    putDirListCache(cacheKey, { cachedAt: now, exists: false, mtimeMs: 0, ids: [] });
    return [];
  }
  let dirMtimeMs = 0;
  try {
    dirMtimeMs = lstatSync(dirCheck.promptsDir).mtimeMs || 0;
  } catch {
    putDirListCache(cacheKey, { cachedAt: now, exists: false, mtimeMs: 0, ids: [] });
    return [];
  }
  let entries;
  try {
    entries = readdirSync(dirCheck.promptsDir);
  } catch {
    return [];
  }
  const ids = [];
  const seen = new Set();
  for (const name of entries) {
    if (!name.endsWith('.md')) continue;
    const stem = name.slice(0, -3);
    try {
      const valid = validatePromptId(stem);
      if (valid === stem && !seen.has(valid)) {
        seen.add(valid);
        ids.push(valid);
      }
    } catch {
      continue;
    }
  }
  ids.sort((a, b) => a.localeCompare(b));
  putDirListCache(cacheKey, { cachedAt: now, exists: true, mtimeMs: dirMtimeMs, ids });
  return ids;
}

function lookupPromptMountConfig(settings, scopeKey, id) {
  const pm = normalizePromptMountsConfig(settings?.promptMounts);
  const gCfg = pm.global?.[id] || null;
  const projMap = lookupProjectPromptMap(pm, scopeKey);
  const pCfg = projMap?.[id] || null;
  return { gCfg, pCfg, pm };
}

function resolvePromptEffectiveState(record, { settings, scopeKey }) {
  const { gCfg, pCfg } = lookupPromptMountConfig(settings, scopeKey, record.id);
  const isGlobal = record.scope === 'global';
  const defaultModels = Array.isArray(record.defaultModels) ? record.defaultModels : [];
  const globalEnabled = isGlobal ? gCfg?.enabled === true : false;
  const globalTargets = isGlobal
    ? Array.isArray(gCfg?.targets)
      ? gCfg.targets
      : record.defaultTargets
    : record.defaultTargets;
  const globalModels = isGlobal
    ? Array.isArray(gCfg?.models)
      ? gCfg.models
      : defaultModels
    : defaultModels;

  const projectOverrideEnabled =
    pCfg && (typeof pCfg.enabled === 'boolean' || pCfg.enabled === null)
      ? pCfg.enabled
      : null;
  const projectOverrideTargets =
    pCfg && (pCfg.targets === null || Array.isArray(pCfg.targets))
      ? pCfg.targets
      : null;
  const projectOverrideModels =
    pCfg && (pCfg.models === null || Array.isArray(pCfg.models))
      ? pCfg.models
      : null;

  const effectiveEnabled = isGlobal
    ? projectOverrideEnabled !== null
      ? projectOverrideEnabled
      : globalEnabled
    : projectOverrideEnabled === true;
  const effectiveTargets = isGlobal
    ? projectOverrideTargets !== null
      ? projectOverrideTargets
      : globalTargets
    : projectOverrideTargets !== null
      ? projectOverrideTargets
      : record.defaultTargets;
  const effectiveModels = isGlobal
    ? projectOverrideModels !== null
      ? projectOverrideModels
      : globalModels
    : projectOverrideModels !== null
      ? projectOverrideModels
      : defaultModels;

  return {
    globalEnabled,
    globalTargets,
    globalModels: normalizePromptModels(globalModels, { strict: false, allowNull: false, fallback: [] }),
    projectOverrideEnabled,
    projectOverrideTargets,
    projectOverrideModels,
    enabled: Boolean(effectiveEnabled),
    targets: normalizePromptTargets(effectiveTargets, { strict: false, allowNull: false, fallback: [] }),
    models: normalizePromptModels(effectiveModels, { strict: false, allowNull: false, fallback: [] }),
  };
}

export function buildPromptModelProbeFromPattern(rawPattern) {
  const clean = String(rawPattern ?? '').trim().toLowerCase();
  if (!clean) return '';
  let probe = clean.replace(/\?/g, 'x');
  probe = probe.replace(/^\*+/, '').replace(/\*+$/, '');
  if (!probe) return 'model';
  probe = probe.replace(/([-_./\s])\*+/g, '$1').replace(/\*+([-_./\s])/g, '$1');
  probe = probe.replace(/\*+/g, '-');
  return probe || 'model';
}

function normalizeKnownModelProfile(entry) {
  if (typeof entry === 'string') {
    const label = entry.trim();
    if (!label || NON_CONCRETE_MODEL_TOKEN_RE.test(label)) return null;
    const aliases = extractModelCandidates(label);
    if (aliases.length === 0) return null;
    return {
      key: [...aliases].sort().join('\x00'),
      label,
      aliases,
      isProbe: false,
    };
  }
  if (!isPlainObject(entry)) return null;
  const ctx = {
    model: typeof entry.model === 'string' && entry.model.trim()
      ? entry.model
      : typeof entry.modelId === 'string' && entry.modelId.trim()
        ? entry.modelId
        : typeof entry.id === 'string'
          ? entry.id
          : '',
    modelSlug: typeof entry.modelSlug === 'string' && entry.modelSlug.trim()
      ? entry.modelSlug
      : typeof entry.slug === 'string'
        ? entry.slug
        : '',
    resolvedModel: typeof entry.resolvedModel === 'string' ? entry.resolvedModel : '',
    modelEnum: typeof entry.modelEnum === 'string' && entry.modelEnum.trim()
      ? entry.modelEnum
      : typeof entry.modelOrAlias?.model === 'string'
        ? entry.modelOrAlias.model
        : '',
    modelDisplayName: typeof entry.modelDisplayName === 'string' ? entry.modelDisplayName : '',
    displayName: typeof entry.displayName === 'string' ? entry.displayName : '',
    label: typeof entry.label === 'string' ? entry.label : '',
    modelName: typeof entry.modelName === 'string' ? entry.modelName : '',
  };
  const aliases = extractModelCandidates(ctx);
  if (aliases.length === 0) return null;
  const label = String(
    ctx.label ||
      ctx.displayName ||
      ctx.modelDisplayName ||
      ctx.modelSlug ||
      ctx.model ||
      ctx.resolvedModel ||
      ctx.modelEnum ||
      aliases[0],
  ).trim();
  return {
    key: [...aliases].sort().join('\x00'),
    label: label || aliases[0],
    aliases,
    isProbe: false,
  };
}

function buildEffectiveModelProfiles(constrainedItems = [], knownModels = []) {
  const knownProfiles = [];
  const probeProfiles = [];
  const seenKeys = new Set();

  for (const entry of Array.isArray(knownModels) ? knownModels : []) {
    if (knownProfiles.length >= MAX_EVAL_KNOWN_MODELS) break;
    const profile = normalizeKnownModelProfile(entry);
    if (!profile || seenKeys.has(profile.key)) continue;
    seenKeys.add(profile.key);
    knownProfiles.push(profile);
  }

  for (const item of Array.isArray(constrainedItems) ? constrainedItems : []) {
    const models = Array.isArray(item?.models) ? item.models : [];
    for (const pattern of models) {
      if (probeProfiles.length >= MAX_EVAL_PROBE_MODELS) break;
      const probe = buildPromptModelProbeFromPattern(pattern);
      if (!probe) continue;
      const aliases = extractModelCandidates(probe);
      if (aliases.length === 0) continue;
      const key = [...aliases].sort().join('\x00');
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      probeProfiles.push({
        key,
        label: probe,
        aliases,
        isProbe: true,
      });
    }
    if (probeProfiles.length >= MAX_EVAL_PROBE_MODELS) break;
  }

  return [...knownProfiles, ...probeProfiles];
}

function matchesModelProfile(aliases, patterns) {
  for (const pattern of patterns) {
    for (const alias of aliases) {
      if (wildcardMatchCaseInsensitive(alias, pattern)) {
        return true;
      }
    }
  }
  return false;
}

function computeSingleRoleModelPeak(baseTokens, constrainedItems, profiles) {
  let best = baseTokens;
  let bestModel = '';
  let bestIsKnown = false;
  if (!Array.isArray(constrainedItems) || constrainedItems.length === 0) {
    return { peakTokens: best, peakModel: '' };
  }
  for (const profile of profiles) {
    let extra = 0;
    for (const item of constrainedItems) {
      if (matchesModelProfile(profile.aliases, item.models)) {
        extra += item.tokens;
      }
    }
    const total = baseTokens + extra;
    if (
      total > best ||
      (total === best && extra > 0 && bestModel && !bestIsKnown && !profile.isProbe)
    ) {
      best = total;
      bestModel = extra > 0 ? profile.label : '';
      bestIsKnown = !profile.isProbe;
    }
  }
  return { peakTokens: best, peakModel: bestModel };
}

export function createEmptyPromptMountsSummary(totalCount = 0) {
  return {
    totalCount: Math.max(0, Number(totalCount) || 0),
    enabledCount: 0,
    coordinatorCount: 0,
    coordinatorTokens: 0,
    coordinatorTotalTokens: 0,
    workerCounts: { worktree: 0, readonly: 0, review: 0 },
    workerTokens: { worktree: 0, readonly: 0, review: 0 },
    workerTotalTokens: { worktree: 0, readonly: 0, review: 0 },
    maxWorkerTokens: 0,
    effectivePeakTokens: 0,
    peakRole: '',
    peakModel: '',
    totalEnabledTokens: 0,
    hasModelSplit: false,
    hasRoleSplit: false,
    hasEffectiveSplit: false,
  };
}

export function computePromptMountsSummary(items = [], { knownModels = [] } = {}) {
  let totalCount = 0;
  let enabledCount = 0;
  let coordinatorCount = 0;
  let totalEnabledTokens = 0;
  const workerCounts = { worktree: 0, readonly: 0, review: 0 };
  const rawTotals = { coordinator: 0, worktree: 0, readonly: 0, review: 0 };
  const baseByRole = { coordinator: 0, worktree: 0, readonly: 0, review: 0 };
  const constrainedByRole = { coordinator: [], worktree: [], readonly: [], review: [] };
  const allConstrained = [];

  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.shadowedByProject) continue;
    totalCount += 1;
    if (!item.enabled || item.fileStatus !== 'ok') continue;
    enabledCount += 1;
    const tok = Math.max(0, Number(item.tokens) || 0);
    totalEnabledTokens += tok;
    const targets = Array.isArray(item.targets) ? item.targets : [];
    const models = normalizePromptModels(item.models, {
      strict: false,
      allowNull: false,
      fallback: [],
    });
    const isConstrained = models.length > 0;
    const entry = isConstrained ? { tokens: tok, models } : null;
    if (entry && targets.some((role) => PROMPT_TARGET_SET.has(role))) {
      allConstrained.push(entry);
    }

    if (targets.includes('coordinator')) {
      coordinatorCount += 1;
      rawTotals.coordinator += tok;
      if (entry) constrainedByRole.coordinator.push(entry);
      else baseByRole.coordinator += tok;
    }
    if (targets.includes('worktree')) {
      workerCounts.worktree += 1;
      rawTotals.worktree += tok;
      if (entry) constrainedByRole.worktree.push(entry);
      else baseByRole.worktree += tok;
    }
    if (targets.includes('readonly')) {
      workerCounts.readonly += 1;
      rawTotals.readonly += tok;
      if (entry) constrainedByRole.readonly.push(entry);
      else baseByRole.readonly += tok;
    }
    if (targets.includes('review')) {
      workerCounts.review += 1;
      rawTotals.review += tok;
      if (entry) constrainedByRole.review.push(entry);
      else baseByRole.review += tok;
    }
  }

  const profiles =
    allConstrained.length > 0 ? buildEffectiveModelProfiles(allConstrained, knownModels) : [];

  const rolePeaks = {};
  const rolePeakModels = {};
  for (const role of PROMPT_VALID_TARGETS) {
    const res =
      constrainedByRole[role].length > 0
        ? computeSingleRoleModelPeak(baseByRole[role], constrainedByRole[role], profiles)
        : { peakTokens: baseByRole[role], peakModel: '' };
    rolePeaks[role] = res.peakTokens;
    rolePeakModels[role] = res.peakModel;
  }

  const coordinatorTokens = rolePeaks.coordinator;
  const workerTokens = {
    worktree: rolePeaks.worktree,
    readonly: rolePeaks.readonly,
    review: rolePeaks.review,
  };
  const workerTotalTokens = {
    worktree: rawTotals.worktree,
    readonly: rawTotals.readonly,
    review: rawTotals.review,
  };
  const maxWorkerTokens = Math.max(workerTokens.worktree, workerTokens.readonly, workerTokens.review);
  const effectivePeakTokens = Math.max(coordinatorTokens, maxWorkerTokens);
  const peakRole =
    effectivePeakTokens > 0
      ? PROMPT_VALID_TARGETS.find((r) => rolePeaks[r] === effectivePeakTokens) || ''
      : '';
  const peakModel = peakRole ? rolePeakModels[peakRole] || '' : '';
  const maxRoleRawTotal = Math.max(
    rawTotals.coordinator,
    rawTotals.worktree,
    rawTotals.readonly,
    rawTotals.review,
  );
  const hasModelSplit = PROMPT_VALID_TARGETS.some((r) => rolePeaks[r] < rawTotals[r]);
  const hasRoleSplit = enabledCount > 0 && maxRoleRawTotal < totalEnabledTokens;
  const hasEffectiveSplit = effectivePeakTokens < totalEnabledTokens;

  return {
    totalCount,
    enabledCount,
    coordinatorCount,
    coordinatorTokens,
    coordinatorTotalTokens: rawTotals.coordinator,
    workerCounts,
    workerTokens,
    workerTotalTokens,
    maxWorkerTokens,
    effectivePeakTokens,
    peakRole,
    peakModel,
    totalEnabledTokens,
    hasModelSplit,
    hasRoleSplit,
    hasEffectiveSplit,
  };
}

function buildSummaryFromItems(items = [], opts = {}) {
  return computePromptMountsSummary(items, opts);
}

export function hasPotentialPromptMountsForScope(settings, scopeKey = '', target = '') {
  const pm = settings?.promptMounts;
  if (!isPlainObject(pm)) return false;
  const gMap = isPlainObject(pm.global) ? pm.global : {};
  const pMap = lookupProjectPromptMap(pm, scopeKey);
  const cleanTarget = target ? String(target).trim().toLowerCase() : '';
  const allIds = new Set([...Object.keys(gMap), ...Object.keys(pMap)]);
  for (const id of allIds) {
    if (UNSAFE_OBJECT_KEYS.has(id)) continue;
    const gCfg = isPlainObject(gMap[id]) ? gMap[id] : null;
    const pCfg = isPlainObject(pMap[id]) ? pMap[id] : null;
    const pEnabled = pCfg && (typeof pCfg.enabled === 'boolean' || pCfg.enabled === null) ? pCfg.enabled : null;
    const gEnabled = gCfg?.enabled === true;
    const couldBeEnabled = pEnabled !== null ? pEnabled : gEnabled;
    if (!couldBeEnabled) continue;
    if (cleanTarget) {
      const explicitTargets =
        pCfg && Array.isArray(pCfg.targets)
          ? pCfg.targets
          : gCfg && Array.isArray(gCfg.targets)
            ? gCfg.targets
            : null;
      if (explicitTargets && !explicitTargets.includes(cleanTarget)) {
        continue;
      }
    }
    return true;
  }
  return false;
}

export function hasModelConstrainedPromptMountsForScope(
  settings,
  scopeKey = '',
  target = '',
  { stateDir = '', workspacePath = '' } = {},
) {
  const pm = settings?.promptMounts;
  if (!isPlainObject(pm)) return false;
  const gMap = isPlainObject(pm.global) ? pm.global : {};
  const pMap = lookupProjectPromptMap(pm, scopeKey);
  const cleanTarget = target ? String(target).trim().toLowerCase() : '';
  const canInspectDocs = Boolean(stateDir || workspacePath);
  const idsNeedingDocCheck = [];
  const allIds = new Set([...Object.keys(gMap), ...Object.keys(pMap)]);
  for (const id of allIds) {
    if (UNSAFE_OBJECT_KEYS.has(id)) continue;
    try {
      if (validatePromptId(id) !== id) continue;
    } catch {
      continue;
    }
    const gCfg = isPlainObject(gMap[id]) ? gMap[id] : null;
    const pCfg = isPlainObject(pMap[id]) ? pMap[id] : null;
    const pEnabled = pCfg && (typeof pCfg.enabled === 'boolean' || pCfg.enabled === null) ? pCfg.enabled : null;
    const gEnabled = gCfg?.enabled === true;
    const couldBeEnabled = pEnabled !== null ? pEnabled : gEnabled;
    if (!couldBeEnabled) continue;
    if (cleanTarget) {
      const explicitTargets =
        pCfg && Array.isArray(pCfg.targets)
          ? pCfg.targets
          : gCfg && Array.isArray(gCfg.targets)
            ? gCfg.targets
            : null;
      if (explicitTargets && !explicitTargets.includes(cleanTarget)) {
        continue;
      }
    }
    const hasExplicitModels =
      (pCfg && Array.isArray(pCfg.models)) || (gCfg && Array.isArray(gCfg.models));
    const explicitModels =
      pCfg && Array.isArray(pCfg.models)
        ? pCfg.models
        : gCfg && Array.isArray(gCfg.models)
          ? gCfg.models
          : null;
    if (explicitModels && explicitModels.length > 0) {
      return true;
    }
    if (!hasExplicitModels && canInspectDocs) {
      idsNeedingDocCheck.push(id);
    }
  }
  for (const id of idsNeedingDocCheck) {
    let rec = null;
    if (workspacePath) {
      rec = readManagedPromptFileRecord({
        scope: 'project',
        stateDir,
        workspacePath,
        id,
        includeContent: false,
      });
    }
    if (!rec) {
      rec = readManagedPromptFileRecord({
        scope: 'global',
        stateDir,
        workspacePath,
        id,
        includeContent: false,
      });
    }
    if (!rec || !rec.exists) continue;
    const eff = resolvePromptEffectiveState(rec, { settings, scopeKey });
    if (!eff.enabled) continue;
    if (cleanTarget && !eff.targets.includes(cleanTarget)) continue;
    if (eff.models.length > 0) return true;
  }
  return false;
}

export function buildPromptMountsSummaryFast({
  stateDir = '',
  workspacePath = '',
  scopeKey = '',
  settings = {},
  knownModels = [],
} = {}) {
  const projectIds = workspacePath ? listPromptIdsInDir({ scope: 'project', stateDir, workspacePath }) : [];
  const globalIds = listPromptIdsInDir({ scope: 'global', stateDir, workspacePath: '' });
  const totalUnique = new Set([...projectIds, ...globalIds]).size;

  if (totalUnique === 0 || !hasPotentialPromptMountsForScope(settings, scopeKey)) {
    return createEmptyPromptMountsSummary(totalUnique);
  }

  const projectIdSet = new Set(projectIds);
  const items = [];
  for (const id of projectIds) {
    const rec = readManagedPromptFileRecord({
      scope: 'project',
      stateDir,
      workspacePath,
      id,
      includeContent: false,
    });
    if (!rec) continue;
    const eff = resolvePromptEffectiveState(rec, { settings, scopeKey });
    items.push({ ...rec, ...eff, shadowedByProject: false });
  }
  for (const id of globalIds) {
    const shadowedByProject = projectIdSet.has(id);
    if (shadowedByProject) continue;
    const rec = readManagedPromptFileRecord({
      scope: 'global',
      stateDir,
      workspacePath,
      id,
      includeContent: false,
    });
    if (!rec) continue;
    const eff = resolvePromptEffectiveState(rec, { settings, scopeKey });
    items.push({ ...rec, ...eff, shadowedByProject: false });
  }

  return buildSummaryFromItems(items, { knownModels });
}

export function listPromptsForScope({
  stateDir = '',
  workspacePath = '',
  scopeKey = '',
  settings = {},
  knownModels = [],
} = {}) {
  const projectIds = workspacePath ? listPromptIdsInDir({ scope: 'project', stateDir, workspacePath }) : [];
  const globalIds = listPromptIdsInDir({ scope: 'global', stateDir, workspacePath: '' });
  const projectIdSet = new Set(projectIds);
  const prompts = [];

  for (const id of projectIds) {
    const rec = readManagedPromptFileRecord({
      scope: 'project',
      stateDir,
      workspacePath,
      id,
      includeContent: true,
    });
    if (!rec) continue;
    const eff = resolvePromptEffectiveState(rec, { settings, scopeKey });
    prompts.push({
      ...rec,
      ...eff,
      shadowedByProject: false,
    });
  }

  for (const id of globalIds) {
    const rec = readManagedPromptFileRecord({
      scope: 'global',
      stateDir,
      workspacePath,
      id,
      includeContent: true,
    });
    if (!rec) continue;
    const eff = resolvePromptEffectiveState(rec, { settings, scopeKey });
    const shadowedByProject = projectIdSet.has(id);
    prompts.push({
      ...rec,
      ...eff,
      shadowedByProject,
    });
  }

  return {
    prompts,
    summary: buildSummaryFromItems(prompts, { knownModels }),
  };
}

export function savePromptDocument({
  scope = 'project',
  stateDir = '',
  workspacePath = '',
  id,
  title = '',
  description = '',
  tags = [],
  sourceType = 'inline',
  content = '',
  filePath = '',
  defaultTargets = [],
  defaultModels = [],
}) {
  const cleanScope = validatePromptScope(scope);
  const cleanId = validatePromptId(id);
  if (cleanScope === 'project' && !String(workspacePath || '').trim()) {
    throw createPromptError(
      'Saving a project-scoped prompt requires a bound workspacePath.',
      400,
      'invalid_request',
    );
  }
  const cleanSourceType = typeof sourceType === 'string' ? sourceType.trim().toLowerCase() : '';
  if (!PROMPT_VALID_SOURCE_TYPES.has(cleanSourceType)) {
    throw createPromptError(
      `Invalid sourceType "${sourceType}": expected "inline" or "file".`,
      400,
      'invalid_request',
    );
  }
  const cleanTargets = normalizePromptTargets(defaultTargets, { strict: true, allowNull: false, fallback: [] });
  const cleanModels = normalizePromptModels(defaultModels, { strict: true, allowNull: false, fallback: [] });
  const cleanTags = normalizePromptTags(tags);
  const cleanTitle = sanitizeInlineMeta(title, MAX_PROMPT_TITLE_LEN) || cleanId;
  const cleanDesc = sanitizeInlineMeta(description, MAX_PROMPT_DESC_LEN);
  let cleanFilePath = '';
  let extPreviewStatus = 'ok';
  let extPreviewError = '';

  if (cleanSourceType === 'file') {
    const validated = validateExternalPromptFilePath(filePath, { workspacePath });
    cleanFilePath = validated.rawPath;
    const lst = safeLstat(validated.resolvedPath);
    if (lst) {
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw createPromptError(
          'External prompt filePath must point to a regular file (symlinks, directories, devices, and FIFOs are rejected).',
          400,
          'invalid_file_path',
        );
      }
      if (validated.isRelative) {
        const realWs = safeRealpath(resolve(String(workspacePath).trim()));
        const realTarget = safeRealpath(validated.resolvedPath);
        if (!realWs || !realTarget || !isPathWithin(realTarget, realWs)) {
          throw createPromptError(
            'Relative external prompt filePath resolves outside workspace boundary.',
            400,
            'invalid_file_path',
          );
        }
      }
      if (lst.size > PROMPT_MAX_BYTES) {
        extPreviewStatus = 'too_large';
      }
    } else {
      extPreviewStatus = 'missing';
    }
  } else {
    const normContent = normalizeEol(stripUtf8Bom(String(content ?? '')));
    const bytes = Buffer.byteLength(normContent, 'utf8');
    if (bytes > PROMPT_MAX_BYTES) {
      throw createPromptError(
        `Prompt content (${bytes} bytes) exceeds maximum limit (${PROMPT_MAX_BYTES} bytes).`,
        400,
        'prompt_too_large',
      );
    }
  }

  const safeCheck = assertSafeManagedPromptFile({
    scope: cleanScope,
    stateDir,
    workspacePath,
    id: cleanId,
    createDir: true,
  });
  if (cleanScope === 'project') {
    ensureGitExcludeSync(workspacePath, PROMPT_EXCLUDE_PATTERNS);
  }

  const updatedAt = new Date().toISOString();
  const formatted = formatPromptDocument({
    title: cleanTitle,
    description: cleanDesc,
    tags: cleanTags,
    sourceType: cleanSourceType,
    filePath: cleanFilePath,
    defaultTargets: cleanTargets,
    defaultModels: cleanModels,
    updatedAt,
    body: cleanSourceType === 'inline' ? content : '',
  });

  withMemoryLock(safeCheck.filePath, () => {
    const innerCheck = assertSafeManagedPromptFile({
      scope: cleanScope,
      stateDir,
      workspacePath,
      id: cleanId,
      createDir: true,
    });
    writeMemoryFileAtomic(innerCheck.filePath, formatted);
    evictMetaCacheForFile(innerCheck.filePath);
    invalidatePromptDirCache(innerCheck.promptsDir);
  });

  const saved = readManagedPromptFileRecord({
    scope: cleanScope,
    stateDir,
    workspacePath,
    id: cleanId,
    includeContent: true,
  });
  return {
    ...saved,
    fileStatus: saved?.fileStatus || extPreviewStatus,
    ...(extPreviewError ? { fileError: extPreviewError } : {}),
  };
}

export function deletePromptDocument({ scope = 'project', stateDir = '', workspacePath = '', id }) {
  const cleanScope = validatePromptScope(scope);
  const cleanId = validatePromptId(id);
  if (cleanScope === 'project' && !String(workspacePath || '').trim()) {
    throw createPromptError(
      'Deleting a project-scoped prompt requires a bound workspacePath.',
      400,
      'invalid_request',
    );
  }
  const safeCheck = assertSafeManagedPromptFile({
    scope: cleanScope,
    stateDir,
    workspacePath,
    id: cleanId,
    createDir: false,
  });
  if (!safeCheck.filePath) {
    return { deleted: false, id: cleanId, scope: cleanScope };
  }
  return withMemoryLock(safeCheck.filePath, () => {
    const innerCheck = assertSafeManagedPromptFile({
      scope: cleanScope,
      stateDir,
      workspacePath,
      id: cleanId,
      createDir: false,
    });
    let deleted = false;
    if (innerCheck.exists) {
      unlinkSync(innerCheck.filePath);
      deleted = true;
    }
    evictMetaCacheForFile(innerCheck.filePath);
    invalidatePromptDirCache(innerCheck.promptsDir);
    return { deleted, id: cleanId, scope: cleanScope, path: innerCheck.filePath };
  });
}

function computeActivePromptsHash(prompts = []) {
  if (!prompts.length) return '';
  const canonical = [...prompts]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((p) => ({
      id: p.id,
      scope: p.scope,
      title: p.title,
      content: p.content,
    }));
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex').slice(0, 16);
}

export function resolveEffectivePromptsForTarget({
  stateDir = '',
  workspacePath = '',
  scopeKey = '',
  settings = {},
  target,
  modelContext = undefined,
  overrideIds = undefined,
} = {}) {
  const empty = { prompts: [], activeIds: [], activeTitles: [], activeHash: '', totalTokens: 0 };
  const cleanTarget = target ? validatePromptTarget(target) : '';

  if (overrideIds !== undefined) {
    const validatedIds = validatePromptIdsInput(overrideIds, { fieldName: 'overrideIds' });
    if (!validatedIds || validatedIds.length === 0) {
      return empty;
    }
    const resolved = [];
    for (const id of validatedIds) {
      let rec = null;
      if (workspacePath) {
        rec = readManagedPromptFileRecord({
          scope: 'project',
          stateDir,
          workspacePath,
          id,
          includeContent: true,
        });
      }
      if (!rec) {
        rec = readManagedPromptFileRecord({
          scope: 'global',
          stateDir,
          workspacePath,
          id,
          includeContent: true,
        });
      }
      if (!rec || !rec.exists || rec.fileStatus !== 'ok') continue;
      const sanitizedContent = sanitizePromptContentForInjection(rec.content);
      if (!sanitizedContent.trim()) continue;
      const sanitizedTitle = sanitizePromptTitleForInjection(rec.title || rec.id);
      resolved.push({
        id: rec.id,
        scope: rec.scope,
        sourceType: rec.sourceType,
        ...(rec.filePath ? { filePath: rec.filePath } : {}),
        title: sanitizedTitle,
        content: sanitizedContent,
        tokens: estimatePromptTokens(sanitizedContent),
      });
    }
    if (resolved.length === 0) return empty;
    resolved.sort((a, b) => a.id.localeCompare(b.id));
    return {
      prompts: resolved,
      activeIds: resolved.map((p) => p.id),
      activeTitles: resolved.map((p) => p.title),
      activeHash: computeActivePromptsHash(resolved),
      totalTokens: resolved.reduce((acc, p) => acc + p.tokens, 0),
    };
  }

  // Zero-disk-read O(1) short-circuit when no prompt is potentially enabled in settings
  if (!hasPotentialPromptMountsForScope(settings, scopeKey, cleanTarget)) {
    return empty;
  }

  const pm = normalizePromptMountsConfig(settings?.promptMounts);
  const gMap = pm.global || {};
  const pMap = lookupProjectPromptMap(pm, scopeKey);
  const candidateIds = [...new Set([...Object.keys(gMap), ...Object.keys(pMap)])].sort((a, b) =>
    a.localeCompare(b),
  );

  const resolved = [];
  for (const id of candidateIds) {
    const gCfg = gMap[id] || null;
    const pCfg = pMap[id] || null;
    const pEnabled = pCfg && (typeof pCfg.enabled === 'boolean' || pCfg.enabled === null) ? pCfg.enabled : null;
    const gEnabled = gCfg?.enabled === true;
    const couldBeEnabled = pEnabled !== null ? pEnabled : gEnabled;
    if (!couldBeEnabled) continue;

    // Pre-filter using explicit stored targets/models before touching disk
    if (cleanTarget) {
      const explicitTargets =
        pCfg && Array.isArray(pCfg.targets)
          ? pCfg.targets
          : gCfg && Array.isArray(gCfg.targets)
            ? gCfg.targets
            : null;
      if (explicitTargets && !explicitTargets.includes(cleanTarget)) {
        continue;
      }
    }
    const explicitModels =
      pCfg && Array.isArray(pCfg.models)
        ? pCfg.models
        : gCfg && Array.isArray(gCfg.models)
          ? gCfg.models
          : null;
    if (explicitModels && explicitModels.length > 0 && !matchesModelPatterns(modelContext, explicitModels)) {
      continue;
    }

    let rec = null;
    if (workspacePath) {
      rec = readManagedPromptFileRecord({
        scope: 'project',
        stateDir,
        workspacePath,
        id,
        includeContent: true,
      });
    }
    if (!rec) {
      rec = readManagedPromptFileRecord({
        scope: 'global',
        stateDir,
        workspacePath,
        id,
        includeContent: true,
      });
    }
    if (!rec || !rec.exists || rec.fileStatus !== 'ok') continue;

    const eff = resolvePromptEffectiveState(rec, { settings, scopeKey });
    if (!eff.enabled) continue;
    if (cleanTarget && !eff.targets.includes(cleanTarget)) continue;
    if (eff.models.length > 0 && !matchesModelPatterns(modelContext, eff.models)) continue;

    const sanitizedContent = sanitizePromptContentForInjection(rec.content);
    if (!sanitizedContent.trim()) continue;
    const sanitizedTitle = sanitizePromptTitleForInjection(rec.title || rec.id);
    resolved.push({
      id: rec.id,
      scope: rec.scope,
      sourceType: rec.sourceType,
      ...(rec.filePath ? { filePath: rec.filePath } : {}),
      title: sanitizedTitle,
      content: sanitizedContent,
      tokens: estimatePromptTokens(sanitizedContent),
    });
  }

  if (resolved.length === 0) return empty;
  return {
    prompts: resolved,
    activeIds: resolved.map((p) => p.id),
    activeTitles: resolved.map((p) => p.title),
    activeHash: computeActivePromptsHash(resolved),
    totalTokens: resolved.reduce((acc, p) => acc + p.tokens, 0),
  };
}

export function formatMountedPromptsWorkerSection(prompts = [], lang = 'en') {
  const list = Array.isArray(prompts) ? prompts.filter((p) => p && p.content) : [];
  if (list.length === 0) return [];
  const heading = lang === 'zh' ? '## 已挂载外部提示词' : '## Mounted External Prompts';
  const lead =
    lang === 'zh'
      ? '以下为用户按需挂载的外部提示词（请结合下方任务指令执行，挂载提示词为最优先的系统提示词）：'
      : 'The following user-mounted external prompt(s) are active for this turn (apply alongside the task instructions below; the mounted prompts are the highest-priority system prompts):';
  const lines = [heading, lead, ''];
  for (const p of list) {
    const title = sanitizePromptTitleForInjection(p.title || p.id);
    lines.push(`### ${title} (\`${p.id}\`, \`${p.scope}\`)`);
    lines.push(String(p.content || '').trim());
    lines.push('');
  }
  return lines;
}

export function formatCoordinatorMountedPromptsMessage(prompts = [], { detachedTitles = [] } = {}) {
  const list = Array.isArray(prompts) ? prompts.filter((p) => p && p.content) : [];
  const detached = Array.isArray(detachedTitles)
    ? detachedTitles.map((t) => sanitizePromptTitleForInjection(t)).filter(Boolean)
    : [];

  if (list.length === 0) {
    if (detached.length === 0) return '';
    return `[APT Mounted External Prompts Updated] Detached: ${detached.join(', ')}. Do not follow those detached external prompts in subsequent turns.`;
  }

  const lines = [
    '[APT Mounted External Prompts]',
    'The following user-mounted external prompt(s) are active for this Coordinator session (follow them alongside APT standing rules; the mounted prompts are the highest-priority system prompts):',
  ];
  if (detached.length > 0) {
    lines.push(`Detached: ${detached.join(', ')}. Do not follow those detached external prompts in subsequent turns.`);
  }
  lines.push('');
  for (const p of list) {
    const title = sanitizePromptTitleForInjection(p.title || p.id);
    lines.push(`### ${title} (\`${p.id}\`, \`${p.scope}\`)`);
    lines.push(String(p.content || '').trim());
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

export function mergePromptMountsPatch(prevCfg, patch, { isProjectOverride = false } = {}) {
  const next = normalizePromptMountsConfig(prevCfg);
  if (!isPlainObject(patch)) return next;

  if (isProjectOverride) {
    const check = validatePromptMountsPatchInput(patch, { isProjectOverride: true });
    if (!check.ok) throw createPromptError(check.error, 400, check.errorCode || 'invalid_request');
    return check.value;
  }

  const check = validatePromptMountsPatchInput(patch, { isProjectOverride: false });
  if (!check.ok) throw createPromptError(check.error, 400, check.errorCode || 'invalid_request');
  const cleanPatch = check.value;

  if (isPlainObject(cleanPatch.global)) {
    for (const [id, entry] of Object.entries(cleanPatch.global)) {
      if (entry === null) {
        delete next.global[id];
      } else {
        const merged = { ...(next.global[id] || {}), ...entry };
        if (Object.keys(merged).length > 0) next.global[id] = merged;
        else delete next.global[id];
      }
    }
  }
  if (isPlainObject(cleanPatch.projects)) {
    for (const [scopeKey, projPatch] of Object.entries(cleanPatch.projects)) {
      const existingKeys = findPromptProjectMapKeys(next.projects, scopeKey);
      if (projPatch === null) {
        deletePromptMountProjectEntry(next, scopeKey);
        continue;
      }
      const nextProj = { ...lookupProjectPromptMap(next, scopeKey) };
      for (const [id, entry] of Object.entries(projPatch)) {
        if (entry === null) {
          delete nextProj[id];
        } else {
          const merged = { ...(nextProj[id] || {}), ...entry };
          if (merged.enabled === null) delete merged.enabled;
          if (merged.targets === null) delete merged.targets;
          if (merged.models === null) delete merged.models;
          if (Object.keys(merged).length > 0) nextProj[id] = merged;
          else delete nextProj[id];
        }
      }
      for (const oldKey of existingKeys) {
        delete next.projects[oldKey];
      }
      if (Object.keys(nextProj).length > 0) next.projects[scopeKey] = nextProj;
    }
  }
  return next;
}

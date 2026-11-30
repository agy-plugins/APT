import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';
import { sanitizeModelDisplayText } from '../model-format.mjs';
import { buildCardSummary } from '../transcript.mjs';
import { CODEX_SESSION_ID_RE, getCodexHome, redactPotentialSecrets } from './codex-client.mjs';

export const DEFAULT_EXTERNAL_SESSIONS_TTL_MS = 8_000;
export const MAX_HEADER_META_BYTES = 512 * 1024; // 512 KB max for session_meta + turn_context
export const MAX_SUMMARY_SCAN_BYTES = 512 * 1024; // 512 KB head scan for matched session title/model
export const TAIL_SUMMARY_PEEK_BYTES = 64 * 1024; // 64 KB tail peek for updatedAt / latest model
export const MAX_ROLLOUT_DETAIL_BYTES = 4 * 1024 * 1024; // 4 MB cap for detail timeline load
export const DETAIL_HEAD_PRESERVE_BYTES = 512 * 1024; // 512 KB head kept when truncating huge logs
export const MAX_TIMELINE_EVENTS = 6000;

const READ_CHUNK_BYTES = 64 * 1024;
const FILE_META_CACHE_MAX = 512;
const DIR_SCAN_CACHE_MAX = 64;
const SESSION_FILE_INDEX_MAX = 1024;

const YEAR_DIR_RE = /^\d{4}$/;
const MONTH_DIR_RE = /^(?:0[1-9]|1[0-2])$/;
const DAY_DIR_RE = /^(?:0[1-9]|[12]\d|3[01])$/;
const ROLLOUT_FILE_RE = /^rollout-.*\.jsonl$/i;
const ROLLOUT_FILENAME_UUID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

const fileMetaCache = new Map(); // realFilePath -> cached meta entry
const dirScanCache = new Map(); // cacheKey -> { expiresAt, rawIndex }
const sessionFileIndex = new Map(); // `${realSessionsRoot}\0${sidLower}` -> { filePath, fileName, stamp }
let sessionIndexHits = 0;
let sessionIndexMisses = 0;
let sessionWalkCount = 0;

export function resetExternalCodexSessionsCache() {
  fileMetaCache.clear();
  dirScanCache.clear();
  sessionFileIndex.clear();
  sessionIndexHits = 0;
  sessionIndexMisses = 0;
  sessionWalkCount = 0;
}

export function getExternalCodexSessionCacheStats() {
  return {
    fileMetaSize: fileMetaCache.size,
    dirScanSize: dirScanCache.size,
    sessionFileIndexSize: sessionFileIndex.size,
    indexHits: sessionIndexHits,
    indexMisses: sessionIndexMisses,
    walkCount: sessionWalkCount,
  };
}

function lruGet(map, key) {
  if (!map.has(key)) return null;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, val, maxEntries) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function sanitizeDisplay(raw) {
  return sanitizeModelDisplayText(raw);
}

function sanitizePreserveNewlines(raw) {
  const s = String(raw ?? '');
  if (!s) return '';
  if (!s.includes('\u00b7')) return s;
  return s.replace(/\u00b7+/g, '-');
}

function sanitizeAndRedactMultiline(raw) {
  const noMiddleDot = sanitizePreserveNewlines(raw);
  if (!noMiddleDot) return '';
  return sanitizePreserveNewlines(redactPotentialSecrets(noMiddleDot));
}

function truncateHeadAndTail(text, maxChars = 1600) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  const headLen = Math.max(120, Math.floor(maxChars * 0.35));
  const tailLen = Math.max(180, maxChars - headLen - 48);
  const omitted = s.length - headLen - tailLen;
  if (omitted <= 0) return s.slice(0, maxChars);
  return `${s.slice(0, headLen).trimEnd()}\n... [omitted ${omitted} chars] ...\n${s.slice(s.length - tailLen).trimStart()}`;
}

function toNonNegInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

// eslint-disable-next-line no-control-regex
const PATH_CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/;

function hasPathControlChars(raw) {
  return PATH_CONTROL_CHAR_RE.test(String(raw ?? ''));
}

function sanitizeSafeCwd(rawPath) {
  const raw = String(rawPath ?? '');
  if (!raw || hasPathControlChars(raw)) return '';
  return raw.trim();
}

function stripWinExtendedPrefix(rawPath) {
  const raw = String(rawPath ?? '');
  if (!raw || hasPathControlChars(raw)) return '';
  const s = raw.trim();
  if (!s) return '';
  if (/^\\\\\?\\UNC\\/i.test(s)) {
    return `\\\\${s.slice(8)}`;
  }
  if (/^\\\\\?\\[a-zA-Z]:[\\/]/.test(s)) {
    return s.slice(4);
  }
  return s;
}

function isWindowsStylePath(rawPath) {
  const s = stripWinExtendedPrefix(rawPath);
  return /^[a-zA-Z]:(?:[\\/]|$)/.test(s) || /^\\\\/.test(s);
}

function normalizePathSlashes(rawPath, useWin32) {
  if (hasPathControlChars(rawPath)) return '';
  const clean = stripWinExtendedPrefix(rawPath);
  if (!clean) return '';
  if (useWin32) {
    let p = win32.resolve(clean.replace(/\//g, '\\'));
    if (p.length > 3) p = p.replace(/[\\]+$/, '');
    return p.toLowerCase();
  }
  let p = posix.resolve(clean.replace(/\\/g, '/'));
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p;
}

/**
 * Normalizes a filesystem path into a canonical style-aware comparison key,
 * preventing Windows/POSIX cross-style collisions and trailing-slash ambiguities.
 */
export function normalizePathForProjectMatch(rawPath) {
  if (hasPathControlChars(rawPath)) return { style: '', norm: '' };
  const clean = stripWinExtendedPrefix(rawPath);
  if (!clean) return { style: '', norm: '' };
  if (isWindowsStylePath(clean)) {
    return { style: 'win32', norm: normalizePathSlashes(clean, true) };
  }
  if (clean.startsWith('/')) {
    return { style: 'posix', norm: normalizePathSlashes(clean, false) };
  }
  const abs = resolve(clean);
  if (hasPathControlChars(abs)) return { style: '', norm: '' };
  const useWin = isWindowsStylePath(abs) || process.platform === 'win32';
  return {
    style: useWin ? 'win32' : 'posix',
    norm: normalizePathSlashes(abs, useWin),
  };
}

/**
 * Boundary-safe path containment check (`child === parent` or strict directory child),
 * ensuring `/repo` never matches `/repo-2` and Windows/POSIX styles never cross-match.
 */
export function isPathEqualOrDescendantCrossPlatform(childPath, parentPath) {
  const c = normalizePathForProjectMatch(childPath);
  const p = normalizePathForProjectMatch(parentPath);
  if (!c.norm || !p.norm || c.style !== p.style) return false;
  if (c.norm === p.norm) return true;
  const sep = p.style === 'win32' ? '\\' : '/';
  const prefix = p.norm.endsWith(sep) ? p.norm : `${p.norm}${sep}`;
  return c.norm.startsWith(prefix);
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

function isPathWithinRealBoundary(candidatePath, realBoundaryDir, platform = process.platform) {
  const cand = normalizePathForProjectMatch(candidatePath);
  const bound = normalizePathForProjectMatch(realBoundaryDir);
  if (!cand.norm || !bound.norm || cand.style !== bound.style) return false;
  if (cand.norm === bound.norm) return true;
  const sep = bound.style === 'win32' ? '\\' : '/';
  const prefix = bound.norm.endsWith(sep) ? bound.norm : `${bound.norm}${sep}`;
  if (platform === 'win32' && cand.style === 'win32') {
    return cand.norm.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return cand.norm.startsWith(prefix);
}

function inspectSafeNonSymlinkEntryWithin(entryPath, realBoundaryDir, expectType = 'file') {
  const lst = safeLstat(entryPath);
  if (!lst || lst.isSymbolicLink()) return null;
  if (expectType === 'file' && !lst.isFile()) return null;
  if (expectType === 'dir' && !lst.isDirectory()) return null;
  const realEntry = safeRealpath(entryPath);
  if (!realEntry || !isPathWithinRealBoundary(realEntry, realBoundaryDir)) return null;
  return { stat: lst, realPath: realEntry };
}

function isSafeNonSymlinkEntryWithin(entryPath, realBoundaryDir, expectType = 'file') {
  return Boolean(inspectSafeNonSymlinkEntryWithin(entryPath, realBoundaryDir, expectType));
}

function resolvePathVariantsWithNearestRealAncestor(rawPath) {
  const clean = stripWinExtendedPrefix(rawPath);
  if (!clean || clean.includes('\0')) {
    return { existsOnDisk: false, rawNorm: null, realNorm: null, ancestorRealNorm: null };
  }
  const rawNorm = normalizePathForProjectMatch(clean);
  if (!rawNorm.norm) {
    return { existsOnDisk: false, rawNorm: null, realNorm: null, ancestorRealNorm: null };
  }
  const canCheckHostFs =
    (rawNorm.style === 'win32' && process.platform === 'win32') ||
    (rawNorm.style === 'posix' && process.platform !== 'win32');
  if (!canCheckHostFs) {
    return { existsOnDisk: false, rawNorm, realNorm: null, ancestorRealNorm: null };
  }

  if (existsSync(clean)) {
    const real = safeRealpath(clean);
    return {
      existsOnDisk: true,
      rawNorm,
      realNorm: real ? normalizePathForProjectMatch(real) : null,
      ancestorRealNorm: null,
    };
  }

  // Walk upward to resolve symlinks on existing ancestors (e.g. /var -> /private/var on macOS)
  let cur = resolve(clean);
  const trail = [];
  for (let i = 0; i < 32; i++) {
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    trail.unshift(basename(cur));
    cur = parent;
    if (existsSync(cur)) {
      const realAnc = safeRealpath(cur);
      if (realAnc) {
        const joined = join(realAnc, ...trail);
        return {
          existsOnDisk: false,
          rawNorm,
          realNorm: null,
          ancestorRealNorm: normalizePathForProjectMatch(joined),
        };
      }
      break;
    }
  }
  return { existsOnDisk: false, rawNorm, realNorm: null, ancestorRealNorm: null };
}

function hasNestedForeignGitBetween(cwdStr, ancestorPathStr, allowedGitDirsSet) {
  if (!cwdStr || !ancestorPathStr || hasPathControlChars(cwdStr) || hasPathControlChars(ancestorPathStr)) {
    return false;
  }
  const realAnc = safeRealpath(ancestorPathStr) || resolve(ancestorPathStr);
  const ancNorm = normalizePathForProjectMatch(realAnc);
  if (!ancNorm.norm) return false;

  let cur = '';
  if (existsSync(cwdStr)) {
    cur = safeRealpath(cwdStr) || resolve(cwdStr);
  } else {
    // Walk up from non-existent deleted subdirectory to nearest existing disk ancestor
    let probe = resolve(cwdStr);
    for (let i = 0; i < 64; i++) {
      if (existsSync(probe)) {
        cur = safeRealpath(probe) || probe;
        break;
      }
      const parent = dirname(probe);
      if (!parent || parent === probe) break;
      probe = parent;
    }
  }
  if (!cur) return false;

  const initialCurNorm = normalizePathForProjectMatch(cur);
  if (!initialCurNorm.norm || !isPathEqualOrDescendantCrossPlatform(initialCurNorm.norm, ancNorm.norm)) {
    return false;
  }

  for (let i = 0; i < 64; i++) {
    const curNorm = normalizePathForProjectMatch(cur);
    if (!curNorm.norm || curNorm.norm === ancNorm.norm) return false;
    if (!isPathEqualOrDescendantCrossPlatform(curNorm.norm, ancNorm.norm)) return false;
    if (existsSync(join(cur, '.git'))) {
      if (!allowedGitDirsSet.has(curNorm.norm)) {
        return true;
      }
      return false;
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return false;
}

/**
 * Resolves the external Codex sessions root (`$CODEX_HOME/sessions` or `~/.codex/sessions`),
 * allowing explicit test injection via `sessionsDir` or `codexHome`.
 */
export function getCodexSessionsDir({
  sessionsDir = '',
  codexHome = '',
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const explicitSessions = String(sessionsDir || '').trim();
  if (explicitSessions) return resolve(explicitSessions);
  const explicitHome = String(codexHome || '').trim();
  const baseHome = explicitHome ? resolve(explicitHome) : getCodexHome(env, homeDir);
  return join(baseHome, 'sessions');
}

function verifyWorktreeDotGitPointer(dotGitFilePath, worktreeDirPath) {
  const st = safeLstat(dotGitFilePath);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 4096) {
    return { valid: false };
  }
  let content = '';
  try {
    content = readFileSync(dotGitFilePath, 'utf8');
  } catch {
    return { valid: false };
  }
  const m = content.match(/^gitdir:\s*(.+)$/im);
  if (!m) return { valid: false };
  const rawTarget = String(m[1] || '').trim();
  if (!rawTarget || hasPathControlChars(rawTarget)) return { valid: false };

  const resolvedGitDir = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(worktreeDirPath, rawTarget);
  const worktreesParent = dirname(resolvedGitDir);
  const mainDotGitDir = dirname(worktreesParent);
  const mainRepoDir = dirname(mainDotGitDir);

  if (
    basename(worktreesParent).toLowerCase() !== 'worktrees' ||
    basename(mainDotGitDir).toLowerCase() !== '.git'
  ) {
    return { valid: false };
  }

  const wtEntryStat = safeLstat(resolvedGitDir);
  const worktreesParentStat = safeLstat(worktreesParent);
  const mainDotGitStat = safeLstat(mainDotGitDir);
  if (
    !wtEntryStat ||
    wtEntryStat.isSymbolicLink() ||
    !wtEntryStat.isDirectory() ||
    !worktreesParentStat ||
    worktreesParentStat.isSymbolicLink() ||
    !worktreesParentStat.isDirectory() ||
    !mainDotGitStat ||
    mainDotGitStat.isSymbolicLink() ||
    !mainDotGitStat.isDirectory()
  ) {
    return { valid: false };
  }

  const realMainDotGit = safeRealpath(mainDotGitDir);
  const realResolvedGitDir = safeRealpath(resolvedGitDir);
  const realMainRepoDir = safeRealpath(mainRepoDir) || mainRepoDir;
  if (!realMainDotGit || !realResolvedGitDir || !isPathWithinRealBoundary(realResolvedGitDir, realMainDotGit)) {
    return { valid: false };
  }

  const backPointerFile = join(realResolvedGitDir, 'gitdir');
  const backStat = safeLstat(backPointerFile);
  if (!backStat || backStat.isSymbolicLink() || !backStat.isFile() || backStat.size > 4096) {
    return { valid: false };
  }
  let rawBack = '';
  try {
    rawBack = readFileSync(backPointerFile, 'utf8').split(/\r?\n/)[0]?.trim() || '';
  } catch {
    return { valid: false };
  }
  if (!rawBack || hasPathControlChars(rawBack)) return { valid: false };

  const targetBack = isAbsolute(rawBack) ? resolve(rawBack) : resolve(realResolvedGitDir, rawBack);
  const backNorm = normalizePathForProjectMatch(safeRealpath(targetBack) || targetBack);
  const dotGitNorm = normalizePathForProjectMatch(safeRealpath(dotGitFilePath) || dotGitFilePath);
  const wtNorm = normalizePathForProjectMatch(safeRealpath(worktreeDirPath) || worktreeDirPath);
  if (!backNorm.norm || (backNorm.norm !== dotGitNorm.norm && backNorm.norm !== wtNorm.norm)) {
    return { valid: false };
  }

  return {
    valid: true,
    resolvedGitDir: realResolvedGitDir,
    mainDotGitDir: realMainDotGit,
    mainRepoDir: realMainRepoDir,
  };
}

/**
 * Resolves a workspace/worktree path to its main Git repository root using pure `node:fs`
 * ancestor inspection (zero `child_process` spawning) with bidirectional `.git` verification.
 */
export function resolveGitRepoRootPureFs(rawPath) {
  const clean = stripWinExtendedPrefix(rawPath);
  if (!clean || !existsSync(clean)) {
    return { exists: false, repoRoot: '', mainRepoRoot: '' };
  }
  const start = safeRealpath(clean) || resolve(clean);
  const startStat = safeLstat(start);
  let cur = startStat && !startStat.isDirectory() ? dirname(start) : start;

  for (let i = 0; i < 64; i++) {
    const dotGit = join(cur, '.git');
    const st = safeLstat(dotGit);
    if (st && !st.isSymbolicLink()) {
      if (st.isDirectory()) {
        return { exists: true, repoRoot: cur, mainRepoRoot: cur };
      }
      if (st.isFile() && st.size <= 4096) {
        const verified = verifyWorktreeDotGitPointer(dotGit, cur);
        if (verified.valid) {
          return { exists: true, repoRoot: cur, mainRepoRoot: verified.mainRepoDir };
        }
        // Forged or broken .git pointer MUST NOT claim an external mainRepoRoot
        return { exists: true, repoRoot: '', mainRepoRoot: '' };
      }
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }

  return { exists: true, repoRoot: '', mainRepoRoot: '' };
}

/**
 * Discovers linked Git worktree directories from `<repoRoot>/.git/worktrees/<name>/gitdir`
 * using pure `node:fs` reads (zero external `git` process spawning).
 */
export function collectGitWorktreePathsFromDotGit(repoRoot) {
  const cleanRoot = stripWinExtendedPrefix(repoRoot);
  if (!cleanRoot || !existsSync(cleanRoot)) return [];
  const realRepo = safeRealpath(cleanRoot) || resolve(cleanRoot);
  let gitDirPath = join(realRepo, '.git');
  const dotGitStat = safeLstat(gitDirPath);
  if (!dotGitStat || dotGitStat.isSymbolicLink()) return [];

  if (dotGitStat.isFile()) {
    const verified = verifyWorktreeDotGitPointer(gitDirPath, realRepo);
    if (!verified.valid) return [];
    gitDirPath = verified.mainDotGitDir;
  } else if (!dotGitStat.isDirectory()) {
    return [];
  }

  const worktreesDir = join(gitDirPath, 'worktrees');
  const wtDirStat = safeLstat(worktreesDir);
  if (!wtDirStat || wtDirStat.isSymbolicLink() || !wtDirStat.isDirectory()) return [];
  const realWorktreesDir = safeRealpath(worktreesDir);
  if (!realWorktreesDir) return [];

  const out = [];
  const seen = new Set();
  let entries = [];
  try {
    entries = readdirSync(realWorktreesDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const ent of entries) {
    if (!ent || ent.isSymbolicLink() || !ent.isDirectory()) continue;
    const entryDir = join(realWorktreesDir, ent.name);
    if (!isSafeNonSymlinkEntryWithin(entryDir, realWorktreesDir, 'dir')) continue;
    const gitdirFile = join(entryDir, 'gitdir');
    const gfStat = safeLstat(gitdirFile);
    if (!gfStat || gfStat.isSymbolicLink() || !gfStat.isFile() || gfStat.size > 4096) continue;
    if (!isSafeNonSymlinkEntryWithin(gitdirFile, realWorktreesDir, 'file')) continue;
    try {
      const rawLine = readFileSync(gitdirFile, 'utf8').split(/\r?\n/)[0]?.trim() || '';
      if (!rawLine || hasPathControlChars(rawLine)) continue;
      const targetDotGit = isAbsolute(rawLine) ? resolve(rawLine) : resolve(entryDir, rawLine);
      const wtRoot =
        basename(targetDotGit).toLowerCase() === '.git' ? dirname(targetDotGit) : targetDotGit;
      const norm = normalizePathForProjectMatch(wtRoot).norm;
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(wtRoot);
      }
    } catch {
      // Ignore unreadable worktree gitdir pointer
    }
  }
  return out;
}

function hasUnlistedWorktreesSegment(cwdInfo, repoInfo) {
  const cwdNorm = cwdInfo?.realNorm?.norm || cwdInfo?.ancestorRealNorm?.norm || cwdInfo?.rawNorm?.norm || '';
  const repoNorm =
    repoInfo?.realNorm?.norm || repoInfo?.ancestorRealNorm?.norm || repoInfo?.rawNorm?.norm || '';
  if (!cwdNorm || !repoNorm || cwdNorm === repoNorm) return false;
  if (!isPathEqualOrDescendantCrossPlatform(cwdNorm, repoNorm)) return false;
  const rel = cwdNorm.slice(repoNorm.length).replace(/^[\\/]+/, '');
  if (!rel) return false;
  return rel.split(/[\\/]/).some((seg) => seg.toLowerCase() === '.worktrees');
}

/**
 * Builds a strict fail-closed path matcher for a single project (`repoRoot` + its known worktrees).
 */
export function buildProjectPathMatcher({
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
} = {}) {
  const cleanRepo = stripWinExtendedPrefix(repoRoot);
  const repoInfo = cleanRepo ? resolvePathVariantsWithNearestRealAncestor(cleanRepo) : null;
  const repoNormSet = new Set();
  if (repoInfo?.realNorm?.norm) repoNormSet.add(repoInfo.realNorm.norm);
  if (repoInfo?.rawNorm?.norm) repoNormSet.add(repoInfo.rawNorm.norm);

  const collectedWts =
    cleanRepo && autoCollectWorktrees !== false ? collectGitWorktreePathsFromDotGit(cleanRepo) : [];
  const rawWts = [
    ...collectedWts,
    ...(Array.isArray(worktreePaths) ? worktreePaths : []),
  ];
  const wtInfos = [];
  const seenWt = new Set();

  for (const raw of rawWts) {
    const clean = stripWinExtendedPrefix(raw);
    if (!clean) continue;
    if (repoNormSet.size > 0 && existsSync(clean)) {
      const wtGit = resolveGitRepoRootPureFs(clean);
      if (wtGit.exists) {
        if (!wtGit.repoRoot || !wtGit.mainRepoRoot) {
          // Unverified / forged .git pointer or non-git directory inside existing wt candidate
          const wtDotGit = join(clean, '.git');
          if (existsSync(wtDotGit)) continue;
        } else {
          const wtMainInfo = resolvePathVariantsWithNearestRealAncestor(wtGit.mainRepoRoot);
          const matchesMain =
            (wtMainInfo.realNorm?.norm && repoNormSet.has(wtMainInfo.realNorm.norm)) ||
            (wtMainInfo.rawNorm?.norm && repoNormSet.has(wtMainInfo.rawNorm.norm));
          if (!matchesMain) continue;
        }
      }
    }
    const info = resolvePathVariantsWithNearestRealAncestor(clean);
    const key = info.realNorm?.norm || info.rawNorm?.norm || '';
    if (!key || seenWt.has(key)) continue;
    seenWt.add(key);
    wtInfos.push({ rawPath: clean, info });
  }

  const allowedGitDirsSet = new Set();
  if (repoInfo?.realNorm?.norm) allowedGitDirsSet.add(repoInfo.realNorm.norm);
  if (repoInfo?.rawNorm?.norm) allowedGitDirsSet.add(repoInfo.rawNorm.norm);
  for (const { info } of wtInfos) {
    if (info.realNorm?.norm) allowedGitDirsSet.add(info.realNorm.norm);
    if (info.rawNorm?.norm) allowedGitDirsSet.add(info.rawNorm.norm);
  }

  const matchesTargetInfo = (cwdStr, cwdInfo, targetInfo) => {
    if (!targetInfo) return false;
    if (cwdInfo.existsOnDisk) {
      // Existing symlink/junction on disk MUST verify realpath containment (blocks repoA/escape -> repoB)
      if (!cwdInfo.realNorm) return false;
      const targetCmp = targetInfo.realNorm || targetInfo.ancestorRealNorm || targetInfo.rawNorm;
      if (!targetCmp) return false;
      return isPathEqualOrDescendantCrossPlatform(cwdInfo.realNorm.norm, targetCmp.norm);
    }
    const targetRaw = targetInfo.rawNorm;
    const targetReal = targetInfo.realNorm || targetInfo.ancestorRealNorm;
    if (cwdInfo.ancestorRealNorm && targetReal) {
      return isPathEqualOrDescendantCrossPlatform(cwdInfo.ancestorRealNorm.norm, targetReal.norm);
    }
    if (cwdInfo.rawNorm && targetRaw) {
      return isPathEqualOrDescendantCrossPlatform(cwdInfo.rawNorm.norm, targetRaw.norm);
    }
    return false;
  };

  return {
    hasTargets: Boolean((repoInfo && repoInfo.rawNorm) || wtInfos.length > 0),
    match(cwdRaw) {
      if (hasPathControlChars(cwdRaw)) {
        return { matched: false, matchedVia: '' };
      }
      const cleanCwd = stripWinExtendedPrefix(cwdRaw);
      if (!cleanCwd) {
        return { matched: false, matchedVia: '' };
      }
      const cwdInfo = resolvePathVariantsWithNearestRealAncestor(cleanCwd);
      if (!cwdInfo.rawNorm) {
        return { matched: false, matchedVia: '' };
      }

      // Check worktrees BEFORE repoRoot so nested worktrees report matchedVia: 'worktree'
      for (const wt of wtInfos) {
        if (matchesTargetInfo(cleanCwd, cwdInfo, wt.info)) {
          if (hasNestedForeignGitBetween(cleanCwd, wt.rawPath, allowedGitDirsSet)) {
            continue;
          }
          return { matched: true, matchedVia: 'worktree', matchedTarget: wt.rawPath };
        }
      }

      if (repoInfo && matchesTargetInfo(cleanCwd, cwdInfo, repoInfo)) {
        if (hasUnlistedWorktreesSegment(cwdInfo, repoInfo)) {
          return { matched: false, matchedVia: '' };
        }
        if (hasNestedForeignGitBetween(cleanCwd, cleanRepo, allowedGitDirsSet)) {
          return { matched: false, matchedVia: '' };
        }
        return { matched: true, matchedVia: 'repo', matchedTarget: cleanRepo };
      }

      return { matched: false, matchedVia: '' };
    },
  };
}

function isBoilerplateUserText(raw) {
  const s = String(raw || '').trim();
  if (!s) return true;
  if (/^#\s*AGENTS\.md instructions\b/i.test(s)) return true;
  if (/^<environment_context>[\s\S]*<\/environment_context>$/i.test(s)) return true;
  if (/^<user_instructions>[\s\S]*<\/user_instructions>$/i.test(s)) return true;
  if (/^<skills_instructions>[\s\S]*<\/skills_instructions>$/i.test(s)) return true;
  if (/^<permissions instructions>[\s\S]*<\/permissions instructions>$/i.test(s)) return true;
  if (/^<collaboration_mode>[\s\S]*<\/collaboration_mode>$/i.test(s)) return true;
  if (/^<tools>[\s\S]*<\/tools>$/i.test(s)) return true;
  if (/^<recommended_plugins>[\s\S]*<\/recommended_plugins>$/i.test(s)) return true;
  if (/^<multi_agent_(?:role|mode)>[\s\S]*<\/multi_agent_(?:role|mode)>$/i.test(s)) return true;
  if (/^<turn_aborted>[\s\S]*<\/turn_aborted>$/i.test(s)) return true;
  return false;
}

function stripInjectedUserWrappers(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '').trim();
  s = s.replace(/<user_instructions>[\s\S]*?<\/user_instructions>/gi, '').trim();
  if (isBoilerplateUserText(s)) return '';
  return s;
}

function extractMessageContentParts(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.trim()) out.push(part);
      continue;
    }
    if (part && typeof part === 'object') {
      const txt = part.text ?? part.input_text ?? part.output_text ?? part.content ?? '';
      if (typeof txt === 'string' && txt.trim()) {
        out.push(txt);
      }
    }
  }
  return out;
}

function extractCleanUserTextFromParts(content, { stripWrappers = true } = {}) {
  const parts = extractMessageContentParts(content);
  const kept = [];
  for (const part of parts) {
    const cleaned = stripWrappers ? stripInjectedUserWrappers(part) : String(part || '').trim();
    if (cleaned) kept.push(cleaned);
  }
  return sanitizePreserveNewlines(kept.join('\n\n')).trim();
}

function extractCleanAssistantText(contentOrPayload) {
  if (!contentOrPayload) return '';
  if (typeof contentOrPayload === 'string') {
    return sanitizePreserveNewlines(contentOrPayload).trim();
  }
  if (Array.isArray(contentOrPayload)) {
    return sanitizePreserveNewlines(extractMessageContentParts(contentOrPayload).join('\n\n')).trim();
  }
  if (typeof contentOrPayload === 'object') {
    if (typeof contentOrPayload.text === 'string' && contentOrPayload.text.trim()) {
      return sanitizePreserveNewlines(contentOrPayload.text).trim();
    }
    if (typeof contentOrPayload.message === 'string' && contentOrPayload.message.trim()) {
      return sanitizePreserveNewlines(contentOrPayload.message).trim();
    }
    if (contentOrPayload.content !== undefined) {
      return extractCleanAssistantText(contentOrPayload.content);
    }
  }
  return '';
}

function extractEnvCwdFromText(rawText) {
  const m = String(rawText || '').match(/<cwd>\s*([^<\r\n]+?)\s*<\/cwd>/i);
  return m ? sanitizeSafeCwd(m[1]) : '';
}

function extractEventTimestamp(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const p = obj.payload && typeof obj.payload === 'object' ? obj.payload : null;
  const cand =
    obj.timestamp ||
    obj.created_at ||
    obj.createdAt ||
    p?.timestamp ||
    p?.completed_at ||
    p?.started_at ||
    '';
  if (typeof cand === 'number' && Number.isFinite(cand) && cand > 0) {
    try {
      return new Date(cand).toISOString();
    } catch {
      return '';
    }
  }
  const s = String(cand || '').trim();
  if (!s) return '';
  return Number.isFinite(Date.parse(s)) ? s : '';
}

function buildTitleFromUserPrompt(rawPrompt) {
  const clean = sanitizeDisplay(
    redactPotentialSecrets(
      String(rawPrompt || '').replace(/\r?\n+/g, ' ').replace(/\s{2,}/g, ' ').trim(),
    ),
  );
  if (!clean) return '';
  const summary = sanitizeDisplay(redactPotentialSecrets(buildCardSummary(clean) || clean));
  if (summary.length <= 120) return summary;
  return `${summary.slice(0, 117).trimEnd()}...`;
}

function parseJsonLinesFromBuffer(buf, { skipPartialFirstLine = false } = {}) {
  const lines = [];
  if (!buf || buf.length === 0) return { objects: lines, endsWithNewline: true };
  let start = 0;
  if (skipPartialFirstLine) {
    const firstNl = buf.indexOf(0x0a);
    if (firstNl === -1) return { objects: lines, endsWithNewline: false };
    start = firstNl + 1;
  }
  while (start < buf.length) {
    const nlIdx = buf.indexOf(0x0a, start);
    const hasNewline = nlIdx !== -1;
    const lineEnd = hasNewline ? nlIdx : buf.length;
    const rawLine = buf.toString('utf8', start, lineEnd).replace(/\r$/, '').trim();
    if (rawLine) {
      if (hasNewline || rawLine.endsWith('}')) {
        try {
          const parsed = JSON.parse(rawLine);
          if (parsed && typeof parsed === 'object') {
            lines.push(parsed);
          }
        } catch {
          // Safely ignore corrupted or truncated trailing line
        }
      }
    }
    if (!hasNewline) break;
    start = nlIdx + 1;
  }
  return { objects: lines, endsWithNewline: buf[buf.length - 1] === 0x0a };
}

function parseRolloutLineMetadata(obj, state) {
  if (!obj || typeof obj !== 'object') return;
  const ts = extractEventTimestamp(obj);
  if (ts) {
    if (!state.createdAt) state.createdAt = ts;
    state.updatedAt = ts;
  }
  const type = String(obj.type || '').trim();
  const p = obj.payload && typeof obj.payload === 'object' ? obj.payload : obj;

  if (type === 'session_meta') {
    const rawSid = String(p.id || p.session_id || p.sessionId || '').trim();
    if (rawSid && CODEX_SESSION_ID_RE.test(rawSid)) {
      state.sessionId = rawSid;
    }
    if (p.cwd && !state.cwd) {
      const safeCwd = sanitizeSafeCwd(p.cwd);
      if (safeCwd) state.cwd = safeCwd;
    }
    if (p.timestamp && !state.createdAt) state.createdAt = String(p.timestamp).trim();
    if (p.cli_version && !state.cliVersion) state.cliVersion = sanitizeDisplay(p.cli_version);
    if (p.model_provider && !state.modelProvider) state.modelProvider = sanitizeDisplay(p.model_provider);
    if (p.originator && !state.originator) state.originator = sanitizeDisplay(p.originator);
    if ((p.source || p.thread_source) && !state.source) {
      state.source = sanitizeDisplay(p.source || p.thread_source);
    }
    if (p.git && typeof p.git === 'object') {
      if (p.git.branch && !state.branch) state.branch = sanitizeDisplay(p.git.branch);
      if (p.git.commit_hash && !state.gitCommit) state.gitCommit = sanitizeDisplay(p.git.commit_hash);
    }
    if (Number(p.context_window) > 0 && !state.contextWindow) {
      state.contextWindow = Number(p.context_window);
    }
    return;
  }

  if (type === 'thread.started') {
    const rawSid = String(obj.thread_id || obj.threadId || p.thread_id || '').trim();
    if (rawSid && CODEX_SESSION_ID_RE.test(rawSid) && !state.sessionId) {
      state.sessionId = rawSid;
    }
    return;
  }

  if (type === 'turn_context') {
    if (p.cwd && !state.cwd) {
      const safeCwd = sanitizeSafeCwd(p.cwd);
      if (safeCwd) state.cwd = safeCwd;
    }
    if (p.model) state.model = sanitizeDisplay(p.model);
    if (p.effort || p.reasoning_effort) {
      state.reasoningEffort = sanitizeDisplay(p.effort || p.reasoning_effort);
    }
    return;
  }

  if (type === 'event_msg') {
    const subType = String(p.type || '').trim();
    if (subType === 'user_message') {
      const txt = extractCleanUserTextFromParts(p.message ?? p.text ?? p.content ?? '');
      if (txt && !state.title) state.title = buildTitleFromUserPrompt(txt);
      return;
    }
    if (subType === 'item_completed' && p.item && typeof p.item === 'object') {
      if (p.item.type === 'UserMessage' && !state.title) {
        const txt = extractCleanUserTextFromParts(p.item.content ?? p.item.text ?? '');
        if (txt) state.title = buildTitleFromUserPrompt(txt);
      }
      return;
    }
  }

  if (type === 'response_item') {
    const itemType = String(p.type || '').trim();
    if (itemType === 'message' && p.role === 'user') {
      if (!state.cwd) {
        for (const part of extractMessageContentParts(p.content)) {
          const envCwd = extractEnvCwdFromText(part);
          if (envCwd) {
            state.cwd = envCwd;
            break;
          }
        }
      }
      if (!state.title) {
        const txt = extractCleanUserTextFromParts(p.content);
        if (txt) state.title = buildTitleFromUserPrompt(txt);
      }
    }
  }
}

function readRolloutSummaryBounded(
  filePath,
  fileStat,
  fileName,
  matcher = null,
) {
  const fileSize = Number(fileStat.size) || 0;
  const mtimeIso = fileStat.mtimeMs > 0 ? new Date(fileStat.mtimeMs).toISOString() : '';
  const state = {
    sessionId: '',
    cwd: '',
    createdAt: '',
    updatedAt: '',
    cliVersion: '',
    modelProvider: '',
    originator: '',
    source: '',
    branch: '',
    gitCommit: '',
    model: '',
    reasoningEffort: '',
    contextWindow: 0,
    title: '',
    summaryScannedComplete: false,
  };

  const fnameMatch = ROLLOUT_FILENAME_UUID_RE.exec(fileName);
  const fallbackSid = fnameMatch && CODEX_SESSION_ID_RE.test(fnameMatch[1]) ? fnameMatch[1] : '';

  if (fileSize <= 0) {
    return { ...state, sessionId: fallbackSid, updatedAt: mtimeIso, createdAt: mtimeIso };
  }

  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    let offset = 0;
    let leftover = Buffer.alloc(0);
    let stoppedForForeignCwd = false;

    const stopAfterMetaOnly = !matcher;
    let stoppedEarlyAfterMeta = false;

    const processChunkUntil = (byteLimit, checkEarlyStop = false) => {
      while (offset < Math.min(fileSize, byteLimit)) {
        const toRead = Math.min(READ_CHUNK_BYTES, Math.min(fileSize, byteLimit) - offset);
        if (toRead <= 0) break;
        const chunk = Buffer.allocUnsafe(toRead);
        const bytesRead = readSync(fd, chunk, 0, toRead, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;

        const combined = leftover.length > 0 ? Buffer.concat([leftover, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
        let lineStart = 0;
        while (lineStart < combined.length) {
          const nlIdx = combined.indexOf(0x0a, lineStart);
          const hasNl = nlIdx !== -1;
          const isEof = offset >= fileSize;
          if (!hasNl && !isEof) {
            leftover = Buffer.from(combined.subarray(lineStart));
            lineStart = combined.length;
            break;
          }
          const lineEnd = hasNl ? nlIdx : combined.length;
          const rawLine = combined.toString('utf8', lineStart, lineEnd).replace(/\r$/, '').trim();
          lineStart = hasNl ? nlIdx + 1 : combined.length;
          if (!hasNl && isEof) leftover = Buffer.alloc(0);

          if (!rawLine) continue;
          try {
            const parsed = JSON.parse(rawLine);
            parseRolloutLineMetadata(parsed, state);
          } catch {
            // Skip malformed lines safely
          }
          if (checkEarlyStop && state.cwd && (state.sessionId || fallbackSid)) {
            if (stopAfterMetaOnly) {
              stoppedEarlyAfterMeta = true;
              return;
            }
            if (matcher && !matcher.match(state.cwd).matched) {
              stoppedForForeignCwd = true;
              return;
            }
          }
        }
        if (lineStart >= combined.length && combined.indexOf(0x0a, combined.length - 1) !== -1) {
          leftover = Buffer.alloc(0);
        }
      }
    };

    // Phase 1: read bounded head up to MAX_HEADER_META_BYTES until session_meta / cwd is found
    processChunkUntil(MAX_HEADER_META_BYTES, true);

    if (!state.sessionId && fallbackSid) {
      state.sessionId = fallbackSid;
    }

    if (stoppedEarlyAfterMeta || stoppedForForeignCwd || (matcher && (!state.cwd || !matcher.match(state.cwd).matched))) {
      state.summaryScannedComplete = false;
      if (!state.createdAt && mtimeIso) state.createdAt = mtimeIso;
      if (!state.updatedAt) state.updatedAt = state.createdAt || mtimeIso;
      return state;
    }

    // Phase 2: only for sessions matching current project, continue bounded head scan up to MAX_SUMMARY_SCAN_BYTES
    if (offset < Math.min(fileSize, MAX_SUMMARY_SCAN_BYTES)) {
      processChunkUntil(MAX_SUMMARY_SCAN_BYTES, false);
    }

    // Phase 3: for large files > offset, peek small tail slice for latest updatedAt / model
    if (fileSize > offset) {
      const tailStart = Math.max(offset, fileSize - TAIL_SUMMARY_PEEK_BYTES);
      const tailLen = fileSize - tailStart;
      if (tailLen > 0) {
        const tailBuf = Buffer.allocUnsafe(tailLen);
        const tailRead = readSync(fd, tailBuf, 0, tailLen, tailStart);
        if (tailRead > 0) {
          const { objects } = parseJsonLinesFromBuffer(tailBuf.subarray(0, tailRead), {
            skipPartialFirstLine: tailStart > 0,
          });
          for (const obj of objects) {
            const ts = extractEventTimestamp(obj);
            if (ts) state.updatedAt = ts;
            if (obj?.type === 'turn_context' && obj.payload?.model) {
              state.model = sanitizeDisplay(obj.payload.model);
            }
          }
        }
      }
    }

    state.summaryScannedComplete = true;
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

  if (!state.sessionId && fallbackSid) {
    state.sessionId = fallbackSid;
  }
  if (!state.createdAt && mtimeIso) state.createdAt = mtimeIso;
  if (!state.updatedAt) state.updatedAt = state.createdAt || mtimeIso;
  return state;
}

function walkRolloutFilesSafe(sessionsRoot) {
  const lstRoot = safeLstat(sessionsRoot);
  if (!lstRoot || lstRoot.isSymbolicLink() || !lstRoot.isDirectory()) {
    return { exists: false, realSessionsRoot: '', files: [] };
  }
  const realSessionsRoot = safeRealpath(sessionsRoot);
  if (!realSessionsRoot) {
    return { exists: false, realSessionsRoot: '', files: [] };
  }

  sessionWalkCount += 1;
  const files = [];
  let years = [];
  try {
    years = readdirSync(realSessionsRoot, { withFileTypes: true });
  } catch {
    return { exists: false, realSessionsRoot, files: [] };
  }

  for (const yEnt of years) {
    if (!yEnt || yEnt.isSymbolicLink() || !yEnt.isDirectory() || !YEAR_DIR_RE.test(yEnt.name)) continue;
    const yPath = join(realSessionsRoot, yEnt.name);
    const yChecked = inspectSafeNonSymlinkEntryWithin(yPath, realSessionsRoot, 'dir');
    if (!yChecked) continue;

    let months = [];
    try {
      months = readdirSync(yChecked.realPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const mEnt of months) {
      if (!mEnt || mEnt.isSymbolicLink() || !mEnt.isDirectory() || !MONTH_DIR_RE.test(mEnt.name)) continue;
      const mPath = join(yChecked.realPath, mEnt.name);
      const mChecked = inspectSafeNonSymlinkEntryWithin(mPath, realSessionsRoot, 'dir');
      if (!mChecked) continue;

      let days = [];
      try {
        days = readdirSync(mChecked.realPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const dEnt of days) {
        if (!dEnt || dEnt.isSymbolicLink() || !dEnt.isDirectory() || !DAY_DIR_RE.test(dEnt.name)) continue;
        const dPath = join(mChecked.realPath, dEnt.name);
        const dChecked = inspectSafeNonSymlinkEntryWithin(dPath, realSessionsRoot, 'dir');
        if (!dChecked) continue;

        let dayEntries = [];
        try {
          dayEntries = readdirSync(dChecked.realPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const fEnt of dayEntries) {
          if (!fEnt || fEnt.isSymbolicLink() || !fEnt.isFile() || !ROLLOUT_FILE_RE.test(fEnt.name)) continue;
          const fPath = join(dChecked.realPath, fEnt.name);
          const fChecked = inspectSafeNonSymlinkEntryWithin(fPath, realSessionsRoot, 'file');
          if (!fChecked) continue;
          files.push({
            filePath: fChecked.realPath,
            fileName: fEnt.name,
            fileStat: fChecked.stat,
          });
        }
      }
    }
  }

  return { exists: true, realSessionsRoot, files };
}

function buildSessionIndexKey(realSessionsRoot, sidLower) {
  return `${realSessionsRoot}\0${sidLower}`;
}

function recordSessionFileIndexEntry(realSessionsRoot, sidLower, fileEntry, meta) {
  if (!realSessionsRoot || !sidLower || !fileEntry?.filePath) return;
  lruSet(
    sessionFileIndex,
    buildSessionIndexKey(realSessionsRoot, sidLower),
    {
      filePath: fileEntry.filePath,
      fileName: fileEntry.fileName || basename(fileEntry.filePath),
      stamp: meta?.stamp || '',
    },
    SESSION_FILE_INDEX_MAX,
  );
}

function lookupIndexedSessionEntry(realSessionsRoot, sidLower, matcher = null) {
  if (!realSessionsRoot || !sidLower) return null;
  const idxKey = buildSessionIndexKey(realSessionsRoot, sidLower);
  const cached = lruGet(sessionFileIndex, idxKey);
  if (!cached || !cached.filePath) {
    sessionIndexMisses += 1;
    return null;
  }

  const fileName = basename(cached.filePath);
  if (!ROLLOUT_FILE_RE.test(fileName)) {
    sessionFileIndex.delete(idxKey);
    sessionIndexMisses += 1;
    return null;
  }

  const checked = inspectSafeNonSymlinkEntryWithin(cached.filePath, realSessionsRoot, 'file');
  if (!checked) {
    sessionFileIndex.delete(idxKey);
    sessionIndexMisses += 1;
    return null;
  }

  const fileEntry = {
    filePath: checked.realPath,
    fileName,
    fileStat: checked.stat,
  };
  const meta = getOrReadCachedFileMeta(fileEntry, matcher);
  if (!meta || !meta.sessionId || meta.sessionId.toLowerCase() !== sidLower) {
    sessionFileIndex.delete(idxKey);
    sessionIndexMisses += 1;
    return null;
  }

  sessionIndexHits += 1;
  return { fileEntry, meta };
}

function resolveSessionCandidatesBatch(sessionsRoot, sidLowers = [], matcher = null) {
  const lstRoot = safeLstat(sessionsRoot);
  if (!lstRoot || lstRoot.isSymbolicLink() || !lstRoot.isDirectory()) {
    return { exists: false, realSessionsRoot: '', resolved: new Map() };
  }
  const realSessionsRoot = safeRealpath(sessionsRoot);
  if (!realSessionsRoot) {
    return { exists: false, realSessionsRoot: '', resolved: new Map() };
  }

  const resolved = new Map();
  const missing = new Set();

  for (const sidLower of sidLowers) {
    if (!sidLower) continue;
    const hit = lookupIndexedSessionEntry(realSessionsRoot, sidLower, null);
    if (hit) {
      resolved.set(sidLower, { ...hit, indexHit: true });
    } else {
      missing.add(sidLower);
    }
  }

  if (missing.size === 0) {
    return { exists: true, realSessionsRoot, resolved };
  }

  const walkRes = walkRolloutFilesSafe(sessionsRoot);
  if (!walkRes.exists) {
    return { exists: false, realSessionsRoot, resolved };
  }

  const bestBySid = new Map();

  for (const fileEntry of walkRes.files) {
    const quickMeta = getOrReadCachedFileMeta(fileEntry, null);
    if (!quickMeta || !quickMeta.sessionId || !CODEX_SESSION_ID_RE.test(quickMeta.sessionId)) continue;
    const sLower = quickMeta.sessionId.toLowerCase();
    if (!missing.has(sLower)) continue;

    const upgradedMeta =
      matcher && quickMeta.cwd && matcher.match(quickMeta.cwd).matched
        ? getOrReadCachedFileMeta(fileEntry, matcher) || quickMeta
        : quickMeta;
    const prev = bestBySid.get(sLower);
    if (!prev || isBetterRolloutCandidate(upgradedMeta, prev.meta)) {
      bestBySid.set(sLower, { fileEntry, meta: upgradedMeta });
    }
  }

  for (const [sLower, { fileEntry, meta }] of bestBySid.entries()) {
    recordSessionFileIndexEntry(walkRes.realSessionsRoot, sLower, fileEntry, meta);
    resolved.set(sLower, { fileEntry, meta, indexHit: false });
  }

  return { exists: true, realSessionsRoot: walkRes.realSessionsRoot, resolved };
}

function getOrReadCachedFileMeta(fileEntry, matcher = null) {
  const { filePath, fileName, fileStat } = fileEntry;
  const stamp = `${Number(fileStat.mtimeMs) || 0}:${Number(fileStat.size) || 0}`;
  const cached = lruGet(fileMetaCache, filePath);
  if (cached && cached.stamp === stamp) {
    if (!matcher || cached.summaryScannedComplete) {
      return cached;
    }
    if (cached.cwd && !matcher.match(cached.cwd).matched) {
      return cached;
    }
    // Cached entry had skipped summary scan for another project; upgrade now that cwd matches
  }

  const parsed = readRolloutSummaryBounded(filePath, fileStat, fileName, matcher);
  if (!parsed) return null;
  const entry = {
    stamp,
    filePath,
    fileName,
    fileSize: Number(fileStat.size) || 0,
    mtimeMs: Number(fileStat.mtimeMs) || 0,
    ...parsed,
  };
  lruSet(fileMetaCache, filePath, entry, FILE_META_CACHE_MAX);
  return entry;
}

function isBetterRolloutCandidate(nextMeta, curMeta) {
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

function buildExternalSessionSummaryRecord(meta, matchInfo) {
  const sid = String(meta.sessionId || '').trim();
  const validSid = CODEX_SESSION_ID_RE.test(sid) ? sid : '';
  const mtimeIso = meta.mtimeMs > 0 ? new Date(meta.mtimeMs).toISOString() : '';
  const updatedAt = meta.updatedAt || meta.createdAt || mtimeIso;
  const createdAt = meta.createdAt || updatedAt;
  const title =
    meta.title ||
    (meta.branch ? `${basename(meta.cwd || '') || 'Codex'} (${meta.branch})` : '') ||
    (validSid ? `Codex ${validSid.slice(0, 8)}` : meta.fileName || 'Codex Session');

  const safeCwdOut = sanitizeSafeCwd(meta.cwd || '');
  return {
    sessionId: validSid,
    title: sanitizeDisplay(title),
    cwd: safeCwdOut,
    branch: sanitizeDisplay(meta.branch || ''),
    gitCommit: sanitizeDisplay(meta.gitCommit || ''),
    model: sanitizeDisplay(meta.model || ''),
    reasoningEffort: sanitizeDisplay(meta.reasoningEffort || ''),
    cliVersion: sanitizeDisplay(meta.cliVersion || ''),
    modelProvider: sanitizeDisplay(meta.modelProvider || ''),
    originator: sanitizeDisplay(meta.originator || ''),
    source: sanitizeDisplay(meta.source || ''),
    createdAt,
    updatedAt,
    fileSize: Number(meta.fileSize) || 0,
    matchedVia: matchInfo.matchedVia || 'repo',
    readOnly: true,
    external: true,
    resumeCommand: validSid ? `codex resume ${validSid}` : '',
  };
}

/**
 * Discovers read-only external native Codex CLI sessions (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`)
 * strictly scoped to the current project (`repoRoot` + its Git/managed worktrees), excluding any
 * `sessionId` already managed by APT (`thr-NNN`), without touching `auth.json` or spawning processes.
 */
export function discoverExternalCodexSessions({
  sessionsDir = '',
  codexHome = '',
  env = process.env,
  homeDir = homedir(),
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
  managedSessionIds = [],
  forceRefresh = false,
  ttlMs = DEFAULT_EXTERNAL_SESSIONS_TTL_MS,
  nowFn = Date.now,
} = {}) {
  const sessionsRoot = getCodexSessionsDir({ sessionsDir, codexHome, env, homeDir });
  const matcher = buildProjectPathMatcher({ repoRoot, worktreePaths, autoCollectWorktrees });
  if (!matcher.hasTargets) {
    return { ok: true, sessionsRoot, sessions: [], cacheHit: false, scoped: false };
  }

  const managedSet = new Set(
    (Array.isArray(managedSessionIds) ? managedSessionIds : [...(managedSessionIds || [])])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  );

  const nowMs = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();
  const scopeSig = JSON.stringify([
    sessionsRoot,
    normalizePathForProjectMatch(repoRoot).norm,
    (Array.isArray(worktreePaths) ? worktreePaths : []).map((w) => normalizePathForProjectMatch(w).norm).sort(),
    autoCollectWorktrees !== false,
    [...managedSet].sort(),
  ]);

  if (!forceRefresh && ttlMs > 0) {
    const cachedDir = lruGet(dirScanCache, scopeSig);
    if (cachedDir && cachedDir.expiresAt > nowMs) {
      return {
        ok: true,
        sessionsRoot,
        sessions: cachedDir.sessions.map((s) => ({ ...s })),
        cacheHit: true,
        scoped: true,
      };
    }
  }

  const walkRes = walkRolloutFilesSafe(sessionsRoot);
  if (!walkRes.exists) {
    return { ok: true, sessionsRoot, sessions: [], cacheHit: false, scoped: true };
  }

  // Deduplicate by sessionId before shaping response records (prefer newest updatedAt / mtimeMs / largest file)
  const bestBySid = new Map();
  for (const fileEntry of walkRes.files) {
    const meta = getOrReadCachedFileMeta(fileEntry, matcher);
    if (!meta || !meta.sessionId || !CODEX_SESSION_ID_RE.test(meta.sessionId)) continue;
    const sidKey = meta.sessionId.toLowerCase();
    if (managedSet.has(sidKey)) continue;
    const matchInfo = matcher.match(meta.cwd);
    if (!matchInfo.matched) continue;
    const prev = bestBySid.get(sidKey);
    if (!prev || isBetterRolloutCandidate(meta, prev.meta)) {
      bestBySid.set(sidKey, { fileEntry, meta, matchInfo });
    }
  }

  for (const [sidKey, { fileEntry, meta }] of bestBySid.entries()) {
    recordSessionFileIndexEntry(walkRes.realSessionsRoot, sidKey, fileEntry, meta);
  }

  const sessions = [...bestBySid.values()]
    .map(({ meta, matchInfo }) => buildExternalSessionSummaryRecord(meta, matchInfo))
    .sort((a, b) => {
      const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      if (tb !== ta) return tb - ta;
      return String(b.sessionId).localeCompare(String(a.sessionId));
    });

  if (ttlMs > 0) {
    lruSet(
      dirScanCache,
      scopeSig,
      { expiresAt: nowMs + ttlMs, sessions: sessions.map((s) => ({ ...s })) },
      DIR_SCAN_CACHE_MAX,
    );
  }

  return {
    ok: true,
    sessionsRoot,
    sessions,
    cacheHit: false,
    scoped: true,
  };
}

function safeParseJsonObj(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = String(raw || '').trim();
  if (!s || (!s.startsWith('{') && !s.startsWith('['))) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function extractApplyPatchPaths(patchText) {
  const files = [];
  const re = /^\*\*\*\s+(Add|Update|Delete)\s+File:\s+(.+)$/gm;
  let m;
  while ((m = re.exec(String(patchText || ''))) !== null) {
    const kindWord = m[1].toLowerCase();
    const filePath = m[2].trim();
    if (filePath) {
      files.push({
        path: filePath,
        kind: kindWord === 'add' ? 'add' : kindWord === 'delete' ? 'delete' : 'update',
      });
    }
  }
  return files;
}

function buildSafeFileEntries(rawEntries, baseWorkDir = '') {
  const MAX_FILES_SHOWN = 50;
  const shown = rawEntries.slice(0, MAX_FILES_SHOWN);
  const files = shown.map((entry) => {
    const rawPath = String(entry?.path || '').trim();
    const shortName = sanitizeDisplay(basename(rawPath.replace(/\\/g, '/')) || rawPath || 'file');
    let fileUri = '';
    if (baseWorkDir && rawPath && !rawPath.includes('\0')) {
      const cleanBase = stripWinExtendedPrefix(baseWorkDir);
      const baseNorm = normalizePathForProjectMatch(cleanBase);
      if (baseNorm.norm) {
        const useWin = baseNorm.style === 'win32';
        const cand = useWin
          ? win32.isAbsolute(rawPath.replace(/\//g, '\\'))
            ? win32.resolve(rawPath.replace(/\//g, '\\'))
            : win32.resolve(cleanBase.replace(/\//g, '\\'), rawPath.replace(/\//g, '\\'))
          : posix.isAbsolute(rawPath.replace(/\\/g, '/'))
            ? posix.resolve(rawPath.replace(/\\/g, '/'))
            : posix.resolve(cleanBase.replace(/\\/g, '/'), rawPath.replace(/\\/g, '/'));
        if (isPathEqualOrDescendantCrossPlatform(cand, cleanBase)) {
          const uriNorm = cand.replace(/\\/g, '/');
          fileUri = /^[a-zA-Z]:\//.test(uriNorm) || uriNorm.startsWith('/')
            ? `file:///${uriNorm.replace(/^\/+/, '')}`
            : '';
        }
      }
    }
    return {
      path: sanitizeDisplay(rawPath),
      shortName,
      kind: sanitizeDisplay(entry?.kind || 'update'),
      fileUri,
    };
  });
  return {
    files,
    moreFilesCount: rawEntries.length > MAX_FILES_SHOWN ? rawEntries.length - MAX_FILES_SHOWN : 0,
  };
}

function extractToolOutputText(rawOutput) {
  if (rawOutput === undefined || rawOutput === null) return '';
  if (typeof rawOutput === 'string') return rawOutput;
  if (Array.isArray(rawOutput)) {
    return rawOutput
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') return part.text ?? part.output ?? part.content ?? '';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof rawOutput === 'object') {
    return String(
      rawOutput.aggregated_output ?? rawOutput.output ?? rawOutput.stdout ?? rawOutput.stderr ?? rawOutput.text ?? JSON.stringify(rawOutput),
    );
  }
  return String(rawOutput);
}

function summarizeExternalCommandTool({
  command = '',
  output = '',
  exitCode = null,
  status = 'completed',
}) {
  const sanitizedCmd = sanitizeAndRedactMultiline(command || 'command').trim();
  const cmd = truncateHeadAndTail(sanitizedCmd || 'command', 2400);
  const target = sanitizeDisplay(sanitizedCmd.replace(/\r?\n+/g, ' ').slice(0, 88) || 'command');
  const cleanOut = truncateHeadAndTail(sanitizeAndRedactMultiline(output).trim(), 1600);
  const numericExit =
    exitCode !== undefined && exitCode !== null && Number.isFinite(Number(exitCode))
      ? Number(exitCode)
      : null;
  const prefixOut =
    numericExit !== null && numericExit !== 0 && !cleanOut.startsWith(`[exit ${numericExit}]`)
      ? `[exit ${numericExit}]${cleanOut ? `\n${cleanOut}` : ''}`
      : cleanOut;
  const done = status !== 'in_progress' && status !== 'running';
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
    exitCode: numericExit,
    running: !done,
    done,
  };
}

function summarizeExternalEditTool({ rawEntries = [], diffText = '', baseWorkDir = '', status = 'completed' }) {
  const { files, moreFilesCount } = buildSafeFileEntries(rawEntries, baseWorkDir);
  const primary = files[0] || { path: 'file', shortName: 'file', fileUri: '' };
  const firstSafe = files.find((f) => f.fileUri) || primary;
  const totalCount = rawEntries.length > 0 ? rawEntries.length : files.length;
  const extraCount = totalCount > 1 ? ` (+${totalCount - 1})` : '';
  const target = sanitizeDisplay(`${primary.shortName || 'file'}${extraCount}`);
  const cleanDiff = truncateHeadAndTail(sanitizeAndRedactMultiline(diffText).trim(), 2800);
  const detailLines = rawEntries
    .slice(0, 50)
    .map((e) => `${e.kind || 'update'}: ${e.path || ''}`)
    .join('\n');
  const done = status !== 'in_progress' && status !== 'running';
  return {
    kind: 'tool',
    category: 'edit',
    name: 'file_change',
    rawTarget: target,
    target,
    shortFile: sanitizeDisplay(primary.shortName || 'file'),
    lineRange: '',
    fileUri: firstSafe.fileUri || '',
    files,
    moreFilesCount,
    diffPreview: cleanDiff,
    label: target,
    detail: sanitizePreserveNewlines(detailLines),
    outputPreview: cleanDiff || sanitizePreserveNewlines(detailLines).slice(0, 900),
    running: !done,
    done,
  };
}

function summarizeExternalGenericTool(name, argsObjOrStr, outputStr, baseWorkDir = '') {
  const cleanName = sanitizeDisplay(name || 'tool');
  const parsedArgs = safeParseJsonObj(argsObjOrStr);
  const lowName = cleanName.toLowerCase();

  if (lowName === 'shell' || lowName === 'shell_command' || lowName === 'exec_command') {
    const cmdStr =
      (parsedArgs &&
        (Array.isArray(parsedArgs.command)
          ? parsedArgs.command.join(' ')
          : parsedArgs.command || parsedArgs.cmd)) ||
      (typeof argsObjOrStr === 'string' ? argsObjOrStr : '');
    let exitCode = null;
    const outStr = extractToolOutputText(outputStr);
    const exitMatch = outStr.match(/(?:^|\n)\s*Process exited with code (-?\d+)/i);
    if (exitMatch) exitCode = Number(exitMatch[1]);
    return summarizeExternalCommandTool({ command: cmdStr, output: outStr, exitCode });
  }

  if (lowName === 'apply_patch') {
    const patchBody =
      (parsedArgs && (parsedArgs.patch || parsedArgs.input || parsedArgs.diff)) ||
      (typeof argsObjOrStr === 'string' ? argsObjOrStr : '');
    const entries = extractApplyPatchPaths(patchBody);
    return summarizeExternalEditTool({
      rawEntries: entries.length ? entries : [{ path: 'patch', kind: 'update' }],
      diffText: patchBody,
      baseWorkDir,
    });
  }

  if (lowName === 'web_search' || lowName === 'web_search_call') {
    const rawQuery = String(parsedArgs?.query || parsedArgs?.q || argsObjOrStr || 'web search');
    const query = sanitizeDisplay(redactPotentialSecrets(rawQuery)).slice(0, 88);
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
      outputPreview: truncateHeadAndTail(sanitizeAndRedactMultiline(extractToolOutputText(outputStr)).trim(), 900),
      running: false,
      done: true,
    };
  }

  const isMcp = lowName.startsWith('mcp__') || lowName.includes('.');
  const target = sanitizeDisplay(cleanName.replace(/^mcp__/, '').replace(/__/g, '/').slice(0, 88));
  const detailStr =
    typeof argsObjOrStr === 'string'
      ? argsObjOrStr
      : argsObjOrStr
        ? JSON.stringify(argsObjOrStr)
        : '';
  return {
    kind: 'tool',
    category: isMcp ? 'mcp' : 'other',
    name: cleanName,
    rawTarget: target,
    target,
    shortFile: '',
    lineRange: '',
    fileUri: '',
    label: target,
    detail: truncateHeadAndTail(sanitizeAndRedactMultiline(detailStr).trim(), 900),
    outputPreview: truncateHeadAndTail(sanitizeAndRedactMultiline(extractToolOutputText(outputStr)).trim(), 900),
    running: false,
    done: true,
  };
}

function computeDurationSec(startIso, endIso) {
  const s = Date.parse(String(startIso || ''));
  const e = Date.parse(String(endIso || ''));
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return 1;
  return Math.min(86400, Math.max(1, Math.round((e - s) / 1000)));
}

/**
 * Reduces parsed Codex rollout JSONL objects into read-only timeline items compatible
 * with Sidecar's `renderThreadItems()` (deduplicating mirrored `response_item` + `event_msg` entries).
 */
export function reduceExternalCodexRollout(
  events,
  { baseWorkDir = '', fileSize = 0, truncated = false } = {},
) {
  const list = Array.isArray(events) ? events.slice(0, MAX_TIMELINE_EVENTS) : [];
  const items = [];
  const meta = {
    sessionId: '',
    cwd: '',
    createdAt: '',
    updatedAt: '',
    cliVersion: '',
    modelProvider: '',
    originator: '',
    source: '',
    branch: '',
    gitCommit: '',
    model: '',
    reasoningEffort: '',
    contextWindow: 0,
    title: '',
    truncated: Boolean(truncated),
    fileSize: Number(fileSize) || 0,
  };

  let openTrace = null;
  let lastEventIso = '';
  let lastTraceActivityIso = '';
  let turnActive = false;
  let hasTurnAssistant = false;
  let lastUserItem = null;
  let lastAssistantItem = null;
  const seenMessageIds = new Set();
  const seenReasoningIds = new Set();
  const callTrackersByCallId = new Map();
  let lastMcpCallFingerprint = '';

  let latestTotalUsage = null;
  let accumInp = 0;
  let accumCache = 0;
  let accumOut = 0;
  let accumCtx = 0;
  let hasAccumUsage = false;

  const ensureTrace = (idx, ts) => {
    if (!openTrace) {
      const startedAt = ts || lastTraceActivityIso || lastEventIso || '';
      openTrace = {
        id: `ext-trace-${idx}`,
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

  const pushUserMessage = (rawText, ts, idx) => {
    const text = truncateHeadAndTail(sanitizeAndRedactMultiline(rawText).trim(), 24_000);
    if (!text) return;
    if (!meta.title) meta.title = buildTitleFromUserPrompt(text);
    // Deduplicate when rollout emits both response_item(user) and event_msg(UserMessage) for the same turn
    if (
      lastUserItem &&
      lastUserItem.text.trim() === text.trim() &&
      items[items.length - 1] === lastUserItem
    ) {
      if (ts && !lastUserItem.createdAt) lastUserItem.createdAt = ts;
      return;
    }
    flushTrace();
    const uItem = {
      id: `ext-user-${idx}`,
      kind: 'user',
      text,
      createdAt: ts || lastEventIso || '',
    };
    items.push(uItem);
    lastUserItem = uItem;
    lastAssistantItem = null;
    hasTurnAssistant = false;
  };

  const pushAssistantMessage = (rawText, { msgId = '', phase = '', ts = '', idx = 0 } = {}) => {
    const cleanId = String(msgId || '').trim();
    if (cleanId && seenMessageIds.has(cleanId)) return;
    const text = truncateHeadAndTail(sanitizeAndRedactMultiline(rawText).trim(), 32_000);
    if (!text) return;
    if (cleanId) seenMessageIds.add(cleanId);

    if (
      !cleanId &&
      lastAssistantItem &&
      items[items.length - 1] === lastAssistantItem &&
      lastAssistantItem.text.trim() === text.trim()
    ) {
      return;
    }

    flushTrace();
    const isFinal = phase ? phase === 'final_answer' : true;
    const item = {
      id: cleanId || `ext-asst-${idx}`,
      kind: 'assistant',
      text,
      isMilestone: false,
      isProgress: false,
      isFinalReply: isFinal,
      showFooter: isFinal,
      model: meta.model || '',
      createdAt: ts || lastEventIso || '',
    };
    items.push(item);
    lastAssistantItem = item;
    hasTurnAssistant = true;
  };

  const pushReasoningThought = (rawText, { reasoningId = '', ts = '', idx = 0 } = {}) => {
    const cleanId = String(reasoningId || '').trim();
    if (cleanId && seenReasoningIds.has(cleanId)) return;
    const text = sanitizeAndRedactMultiline(rawText).trim();
    if (!text) return;
    if (cleanId) seenReasoningIds.add(cleanId);

    const trace = ensureTrace(idx, ts);
    if (ts) {
      trace.endedAt = ts;
      lastTraceActivityIso = ts;
    }
    trace.entries.push({
      kind: 'thought',
      durationSec: 1,
      text: text.slice(0, 1200),
    });
    if (!trace.thinking) trace.thinking = sanitizeDisplay(text.slice(0, 400));
  };

  const pushToolEntry = (toolObj, ts, idx) => {
    if (!toolObj) return null;
    const trace = ensureTrace(idx, ts);
    if (ts) {
      trace.endedAt = ts;
      lastTraceActivityIso = ts;
    }
    trace.entries.push(toolObj);
    trace.calls.push(toolObj);
    return toolObj;
  };

  for (let i = 0; i < list.length; i++) {
    const ev = list[i];
    if (!ev || typeof ev !== 'object') continue;
    const ts = extractEventTimestamp(ev);
    if (ts) {
      lastEventIso = ts;
      if (!meta.createdAt) meta.createdAt = ts;
      meta.updatedAt = ts;
    }

    const evType = String(ev.type || '').trim();
    const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : ev;

    if (evType === 'session_meta') {
      parseRolloutLineMetadata(ev, meta);
      continue;
    }

    if (evType === 'turn_context') {
      parseRolloutLineMetadata(ev, meta);
      continue;
    }

    if (evType === 'token_usage_record') {
      const u = p.turn_token_usage || p.usage || null;
      const tot = p.thread_token_usage || null;
      if (tot && typeof tot === 'object') {
        latestTotalUsage = tot;
      } else if (u && typeof u === 'object') {
        const rawInp = toNonNegInt(u.input_tokens);
        const cache = toNonNegInt(u.cached_input_tokens ?? u.cache_read_tokens);
        accumInp += Math.max(0, rawInp - cache);
        accumCache += cache;
        accumOut += toNonNegInt(u.output_tokens);
        accumCtx = Math.max(accumCtx, rawInp, cache);
        hasAccumUsage = true;
      }
      continue;
    }

    // Direct `codex exec --json` ThreadEvent schema compatibility
    if (evType === 'thread.started') {
      parseRolloutLineMetadata(ev, meta);
      continue;
    }
    if (evType === 'turn.started') {
      turnActive = true;
      hasTurnAssistant = false;
      continue;
    }
    if (evType === 'turn.completed') {
      turnActive = false;
      flushTrace();
      if (ev.usage && typeof ev.usage === 'object') {
        const rawInp = toNonNegInt(ev.usage.input_tokens);
        const cache = toNonNegInt(ev.usage.cached_input_tokens ?? ev.usage.cache_read_tokens);
        accumInp += Math.max(0, rawInp - cache);
        accumCache += cache;
        accumOut += toNonNegInt(ev.usage.output_tokens);
        accumCtx = Math.max(accumCtx, rawInp, cache);
        hasAccumUsage = true;
      }
      continue;
    }
    if (evType === 'turn.failed' || evType === 'error') {
      turnActive = false;
      flushTrace();
      const errMsg = sanitizeAndRedactMultiline(ev.error?.message || ev.message || 'Codex error').trim();
      if (errMsg) {
        items.push({
          id: `ext-err-${i}`,
          kind: 'error',
          text: errMsg,
          createdAt: ts || lastEventIso || '',
        });
      }
      continue;
    }
    if (evType === 'item.completed' || evType === 'item.started' || evType === 'item.updated') {
      const item = ev.item && typeof ev.item === 'object' ? ev.item : null;
      if (!item || evType !== 'item.completed') continue;
      if (item.type === 'agent_message') {
        pushAssistantMessage(extractCleanAssistantText(item), { msgId: item.id || '', ts, idx: i });
      } else if (item.type === 'reasoning') {
        const txt = Array.isArray(item.summary)
          ? item.summary.map((s) => (typeof s === 'string' ? s : s?.text || '')).join('\n')
          : item.text || item.summary || '';
        pushReasoningThought(txt, { reasoningId: item.id || '', ts, idx: i });
      } else if (item.type === 'command_execution') {
        pushToolEntry(
          summarizeExternalCommandTool({
            command: item.command || item.cmd,
            output: item.aggregated_output || item.output || item.stdout,
            exitCode: item.exit_code,
          }),
          ts,
          i,
        );
      } else if (item.type === 'file_change') {
        const changes = Array.isArray(item.changes)
          ? item.changes.map((c) => ({ path: c?.path || c?.file_path || '', kind: c?.kind || 'update' }))
          : item.path
            ? [{ path: item.path, kind: item.change_kind || 'update' }]
            : [];
        pushToolEntry(
          summarizeExternalEditTool({
            rawEntries: changes,
            diffText: item.diff || item.patch || '',
            baseWorkDir: baseWorkDir || meta.cwd,
          }),
          ts,
          i,
        );
      } else if (item.type === 'error') {
        const msg = sanitizeAndRedactMultiline(item.message || 'Codex error').trim();
        if (msg) {
          flushTrace();
          items.push({ id: `ext-err-${i}`, kind: 'error', text: msg, createdAt: ts || lastEventIso || '' });
        }
      }
      continue;
    }

    if (evType === 'event_msg') {
      const subType = String(p.type || '').trim();
      if (subType === 'task_started' || subType === 'turn_started') {
        turnActive = true;
        hasTurnAssistant = false;
        if (Number(p.model_context_window) > 0 && !meta.contextWindow) {
          meta.contextWindow = Number(p.model_context_window);
        }
        continue;
      }
      if (subType === 'task_complete' || subType === 'turn_complete') {
        turnActive = false;
        if (!hasTurnAssistant && p.last_agent_message) {
          pushAssistantMessage(String(p.last_agent_message), { phase: 'final_answer', ts, idx: i });
        }
        flushTrace();
        continue;
      }
      if (subType === 'turn_aborted' || subType === 'error') {
        turnActive = false;
        flushTrace();
        const reason = sanitizeAndRedactMultiline(p.reason || p.message || '').trim();
        if (reason) {
          items.push({
            id: `ext-abort-${i}`,
            kind: 'error',
            text: reason,
            createdAt: ts || lastEventIso || '',
          });
        }
        continue;
      }
      if (subType === 'token_count') {
        const info = p.info && typeof p.info === 'object' ? p.info : null;
        if (info?.total_token_usage && typeof info.total_token_usage === 'object') {
          latestTotalUsage = info.total_token_usage;
        }
        if (Number(info?.model_context_window) > 0 && !meta.contextWindow) {
          meta.contextWindow = Number(info.model_context_window);
        }
        continue;
      }
      if (subType === 'user_message') {
        const txt = extractCleanUserTextFromParts(p.message ?? p.text ?? p.content ?? '');
        if (txt) pushUserMessage(txt, ts, i);
        continue;
      }
      if (subType === 'agent_message') {
        const txt = extractCleanAssistantText(p.message ?? p.text ?? p.content ?? '');
        if (txt) pushAssistantMessage(txt, { msgId: p.id || '', phase: p.phase || '', ts, idx: i });
        continue;
      }
      if (subType === 'agent_reasoning') {
        const txt = String(p.text || p.reasoning || '').trim();
        if (txt) pushReasoningThought(txt, { reasoningId: p.id || '', ts, idx: i });
        continue;
      }
      if (subType === 'exec_command_begin') {
        const callId = String(p.call_id || '').trim();
        const cmd = Array.isArray(p.command) ? p.command.join(' ') : p.command || '';
        const ref = pushToolEntry(
          summarizeExternalCommandTool({ command: cmd, output: '', status: 'in_progress' }),
          ts,
          i,
        );
        if (callId && ref) callTrackersByCallId.set(callId, { kind: 'cmd', ref, command: cmd });
        continue;
      }
      if (subType === 'exec_command_end') {
        const callId = String(p.call_id || '').trim();
        const outStr = [p.formatted_output, p.aggregated_output, p.stdout, p.stderr].filter(Boolean).join('\n');
        const tracked = callId ? callTrackersByCallId.get(callId) : null;
        const cmd = tracked?.command || (Array.isArray(p.command) ? p.command.join(' ') : p.command || '');
        const updated = summarizeExternalCommandTool({
          command: cmd,
          output: outStr,
          exitCode: p.exit_code,
          status: 'completed',
        });
        if (tracked?.ref) Object.assign(tracked.ref, updated);
        else pushToolEntry(updated, ts, i);
        continue;
      }
      if (subType === 'patch_apply_begin' || subType === 'patch_apply_end') {
        const changesObj = p.changes && typeof p.changes === 'object' ? p.changes : {};
        const entries = Object.keys(changesObj).map((filePath) => ({
          path: filePath,
          kind: changesObj[filePath]?.type || 'update',
        }));
        const diff = Object.values(changesObj)
          .map((v) => v?.unified_diff || v?.diff || '')
          .filter(Boolean)
          .join('\n');
        const callId = String(p.call_id || '').trim();
        const tracked = callId ? callTrackersByCallId.get(callId) : null;
        const toolObj = summarizeExternalEditTool({
          rawEntries: entries,
          diffText: diff,
          baseWorkDir: baseWorkDir || meta.cwd,
          status: subType === 'patch_apply_begin' ? 'in_progress' : 'completed',
        });
        if (tracked?.ref) Object.assign(tracked.ref, toolObj);
        else {
          const ref = pushToolEntry(toolObj, ts, i);
          if (callId && ref) callTrackersByCallId.set(callId, { kind: 'edit', ref });
        }
        continue;
      }
      if (subType === 'item_completed' && p.item && typeof p.item === 'object') {
        const item = p.item;
        const itemType = String(item.type || '').trim();
        if (itemType === 'UserMessage') {
          const txt = extractCleanUserTextFromParts(item.content ?? item.text ?? '');
          if (txt) pushUserMessage(txt, ts, i);
        } else if (itemType === 'AgentMessage') {
          const txt = extractCleanAssistantText(item);
          if (txt) {
            pushAssistantMessage(txt, { msgId: item.id || '', phase: item.phase || '', ts, idx: i });
          }
        } else if (itemType === 'Reasoning') {
          const summaryArr = Array.isArray(item.summary_text)
            ? item.summary_text
            : Array.isArray(item.summary)
              ? item.summary.map((s) => (typeof s === 'string' ? s : s?.text || ''))
              : [];
          const txt = summaryArr.filter(Boolean).join('\n') || String(item.summary_text || '');
          if (txt) pushReasoningThought(txt, { reasoningId: item.id || '', ts, idx: i });
        } else if (itemType === 'CommandExecution') {
          pushToolEntry(
            summarizeExternalCommandTool({
              command: item.command || item.cmd,
              output: item.aggregated_output || item.output || item.stdout,
              exitCode: item.exit_code,
              status: item.status || 'completed',
            }),
            ts,
            i,
          );
        } else if (itemType === 'FileChange') {
          const changes = Array.isArray(item.changes)
            ? item.changes.map((c) => ({ path: c?.path || '', kind: c?.kind || 'update' }))
            : item.path
              ? [{ path: item.path, kind: 'update' }]
              : [];
          pushToolEntry(
            summarizeExternalEditTool({
              rawEntries: changes,
              diffText: item.diff || item.patch || '',
              baseWorkDir: baseWorkDir || meta.cwd,
              status: item.status || 'completed',
            }),
            ts,
            i,
          );
        } else if (itemType === 'McpToolCall') {
          const server = String(item.server || 'mcp').trim();
          const tool = String(item.tool || 'call').trim();
          const argsStr = item.arguments ? JSON.stringify(item.arguments) : '';
          const fp = `${tool}|${argsStr}`;
          const outStr = item.error?.message || item.error || (item.result ? JSON.stringify(item.result) : '');
          const toolObj = {
            kind: 'tool',
            category: 'mcp',
            name: `${server}.${tool}`,
            rawTarget: sanitizeDisplay(`${server}/${tool}`.slice(0, 88)),
            target: sanitizeDisplay(`${server}/${tool}`.slice(0, 88)),
            shortFile: '',
            lineRange: '',
            fileUri: '',
            label: sanitizeDisplay(`${server}/${tool}`.slice(0, 88)),
            detail: truncateHeadAndTail(sanitizeAndRedactMultiline(argsStr).trim(), 900),
            outputPreview: truncateHeadAndTail(sanitizeAndRedactMultiline(String(outStr || '')).trim(), 900),
            running: false,
            done: true,
          };
          // Upgrade prior mirrored response_item:function_call entry if it matches this McpToolCall
          if (openTrace && lastMcpCallFingerprint === fp && openTrace.calls.length > 0) {
            Object.assign(openTrace.calls[openTrace.calls.length - 1], toolObj);
          } else {
            pushToolEntry(toolObj, ts, i);
          }
          lastMcpCallFingerprint = '';
        } else if (itemType === 'WebSearch') {
          pushToolEntry(summarizeExternalGenericTool('web_search', { query: item.query }, '', baseWorkDir), ts, i);
        }
        continue;
      }
      continue;
    }

    if (evType === 'response_item') {
      const rType = String(p.type || '').trim();
      if (rType === 'message') {
        const role = String(p.role || '').trim().toLowerCase();
        if (role === 'developer' || role === 'system') continue;
        if (role === 'user') {
          const txt = extractCleanUserTextFromParts(p.content);
          if (txt) pushUserMessage(txt, ts, i);
        } else if (role === 'assistant') {
          const txt = extractCleanAssistantText(p);
          if (txt) pushAssistantMessage(txt, { msgId: p.id || '', phase: p.phase || '', ts, idx: i });
        }
        continue;
      }
      if (rType === 'reasoning') {
        const txt = Array.isArray(p.summary)
          ? p.summary.map((s) => (typeof s === 'string' ? s : s?.text || '')).filter(Boolean).join('\n')
          : String(p.text || p.summary || '').trim();
        if (txt) pushReasoningThought(txt, { reasoningId: p.id || '', ts, idx: i });
        continue;
      }
      if (rType === 'function_call') {
        const callId = String(p.call_id || '').trim();
        const name = String(p.name || 'function').trim();
        const argsStr = typeof p.arguments === 'string' ? p.arguments : JSON.stringify(p.arguments || {});
        const toolObj = summarizeExternalGenericTool(name, argsStr, '', baseWorkDir || meta.cwd);
        const ref = pushToolEntry(toolObj, ts, i);
        if (callId && ref) {
          callTrackersByCallId.set(callId, { kind: 'fn', name, argsStr, ref });
        }
        if (!/^(?:shell|shell_command|exec_command|apply_patch|web_search)$/i.test(name)) {
          lastMcpCallFingerprint = `${name}|${argsStr}`;
        }
        continue;
      }
      if (rType === 'custom_tool_call') {
        const callId = String(p.call_id || '').trim();
        const name = String(p.name || 'custom_tool').trim();
        const inputStr = typeof p.input === 'string' ? p.input : JSON.stringify(p.input || '');
        if (name === 'apply_patch') {
          const ref = pushToolEntry(
            summarizeExternalGenericTool('apply_patch', inputStr, '', baseWorkDir || meta.cwd),
            ts,
            i,
          );
          if (callId && ref) callTrackersByCallId.set(callId, { kind: 'custom', name, argsStr: inputStr, ref });
        } else {
          // For Codex internal JS `exec` tool calls, record with callId so errors or standalone calls remain visible
          const ref = pushToolEntry(
            summarizeExternalGenericTool(name, inputStr, '', baseWorkDir || meta.cwd),
            ts,
            i,
          );
          if (callId && ref) callTrackersByCallId.set(callId, { kind: 'custom', name, argsStr: inputStr, ref });
        }
        continue;
      }
      if (rType === 'function_call_output' || rType === 'custom_tool_call_output') {
        const callId = String(p.call_id || '').trim();
        const tracked = callId ? callTrackersByCallId.get(callId) : null;
        if (tracked?.ref) {
          const updated = summarizeExternalGenericTool(
            tracked.name,
            tracked.argsStr,
            p.output,
            baseWorkDir || meta.cwd,
          );
          Object.assign(tracked.ref, updated);
        }
        continue;
      }
      if (rType === 'local_shell_call') {
        const cmd = Array.isArray(p.action?.command)
          ? p.action.command.join(' ')
          : p.action?.command || p.command || '';
        pushToolEntry(summarizeExternalCommandTool({ command: cmd, output: '' }), ts, i);
        continue;
      }
      if (rType === 'web_search_call') {
        pushToolEntry(
          summarizeExternalGenericTool('web_search', { query: p.action?.query || p.query || '' }, '', baseWorkDir),
          ts,
          i,
        );
      }
    }
  }

  flushTrace();

  let usage = null;
  if (latestTotalUsage) {
    const rawInp = toNonNegInt(latestTotalUsage.input_tokens);
    const cache = toNonNegInt(latestTotalUsage.cached_input_tokens ?? latestTotalUsage.cache_read_tokens);
    const uncachedInp = Math.max(0, rawInp - cache);
    const out = toNonNegInt(latestTotalUsage.output_tokens);
    const totalTokens = uncachedInp + cache + out;
    const lim = meta.contextWindow > 0 ? meta.contextWindow : 0;
    const ctxTok = Math.max(rawInp, cache);
    if (totalTokens > 0) {
      usage = {
        totalTokens,
        inputTokens: uncachedInp,
        outputTokens: out,
        cacheReadTokens: cache,
        contextTokens: ctxTok,
        compactLimit: lim,
        compactPercent: lim > 0 ? Math.min(100, Math.max(0, Math.round((ctxTok / lim) * 100))) : null,
        compactCount: 0,
        source: 'codex-external',
      };
    }
  } else if (hasAccumUsage) {
    const totalTokens = accumInp + accumCache + accumOut;
    const lim = meta.contextWindow > 0 ? meta.contextWindow : 0;
    if (totalTokens > 0) {
      usage = {
        totalTokens,
        inputTokens: accumInp,
        outputTokens: accumOut,
        cacheReadTokens: accumCache,
        contextTokens: accumCtx,
        compactLimit: lim,
        compactPercent: lim > 0 ? Math.min(100, Math.max(0, Math.round((accumCtx / lim) * 100))) : null,
        compactCount: 0,
        source: 'codex-external',
      };
    }
  }

  return {
    meta,
    items,
    usage,
    turnActive,
  };
}

/**
 * Safely reads up to `maxBytes` from a verified non-symlink rollout JSONL file inside `realSessionsRoot`.
 * For files exceeding `maxBytes` (e.g. 100MB logs), reads head + tail segments to bound memory cleanly.
 */
export function readRolloutFileDetailSafe(
  filePath,
  realSessionsRoot,
  { maxBytes = MAX_ROLLOUT_DETAIL_BYTES } = {},
) {
  if (!isSafeNonSymlinkEntryWithin(filePath, realSessionsRoot, 'file')) {
    return null;
  }
  const budget = Math.max(64 * 1024, Number(maxBytes) || MAX_ROLLOUT_DETAIL_BYTES);
  let fd = null;
  try {
    const realFile = safeRealpath(filePath);
    if (!realFile || !isPathWithinRealBoundary(realFile, realSessionsRoot)) return null;
    fd = openSync(realFile, 'r');
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const fileSize = Number(st.size) || 0;
    const mtimeMs = Number(st.mtimeMs) || 0;
    if (fileSize === 0) {
      return { objects: [], fileSize: 0, mtimeMs, truncated: false, parsedBytes: 0 };
    }

    if (fileSize <= budget) {
      const buf = Buffer.allocUnsafe(fileSize);
      let totalRead = 0;
      while (totalRead < fileSize) {
        const n = readSync(fd, buf, totalRead, fileSize - totalRead, totalRead);
        if (n <= 0) break;
        totalRead += n;
      }
      const { objects } = parseJsonLinesFromBuffer(buf.subarray(0, totalRead), {
        skipPartialFirstLine: false,
      });
      return {
        objects,
        fileSize,
        mtimeMs,
        truncated: false,
        parsedBytes: totalRead,
      };
    }

    // Oversized log: read bounded head (for session_meta + initial prompt) + bounded tail (latest turns)
    const headBudget = Math.min(DETAIL_HEAD_PRESERVE_BYTES, Math.floor(budget * 0.25));
    const tailBudget = Math.max(32 * 1024, budget - headBudget);
    const headBuf = Buffer.allocUnsafe(headBudget);
    const headRead = readSync(fd, headBuf, 0, headBudget, 0);
    const headParsed = parseJsonLinesFromBuffer(headBuf.subarray(0, headRead), {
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
    const tailParsed = parseJsonLinesFromBuffer(tailBuf.subarray(0, tailRead), {
      skipPartialFirstLine: tailOffset > 0,
    });

    return {
      objects: [...headParsed.objects, ...tailParsed.objects],
      fileSize,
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
        // Ignore close failure
      }
    }
  }
}

/**
 * Resolves lightweight summary metadata and project ownership for a batch of Codex session IDs
 * using the bounded `sessionId -> filePath` index with automatic scan fallback.
 */
export function resolveExternalCodexSessionSummariesByIds({
  sessionIds = [],
  sessionsDir = '',
  codexHome = '',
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
      statusCode: 403,
      errorCode: 'scope_required',
      error: 'A project workspace scope is required to resolve external Codex sessions.',
      results: [],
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
    if (!cleanSid || !CODEX_SESSION_ID_RE.test(cleanSid)) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_session_id',
        error: 'Invalid Codex session ID format.',
        results: [],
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
      statusCode: 400,
      errorCode: 'invalid_session_id',
      error: 'At least one valid Codex session ID is required.',
      results: [],
    };
  }

  const nonManagedLowers = normalized
    .filter((item) => !managedSet.has(item.lower))
    .map((item) => item.lower);

  const sessionsRoot = getCodexSessionsDir({ sessionsDir, codexHome, env, homeDir });
  const batchRes =
    nonManagedLowers.length > 0
      ? resolveSessionCandidatesBatch(sessionsRoot, nonManagedLowers, matcher)
      : { exists: true, realSessionsRoot: '', resolved: new Map() };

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
    const quickMeta = found.meta;
    const matchInfo = matcher.match(quickMeta.cwd);
    if (!matchInfo.matched) {
      results.push({ sessionId: cleanSid, status: 'forbidden_cross_project', summary: null });
      continue;
    }
    const fullMeta = getOrReadCachedFileMeta(found.fileEntry, matcher) || quickMeta;
    const finalMatch = matcher.match(fullMeta.cwd);
    if (!finalMatch.matched) {
      results.push({ sessionId: cleanSid, status: 'forbidden_cross_project', summary: null });
      continue;
    }
    const summary = buildExternalSessionSummaryRecord(
      { ...fullMeta, sessionId: cleanSid },
      finalMatch,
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
    sessionsRoot,
    exists: batchRes.exists,
    results,
  };
}

/**
 * Loads the read-only timeline detail for a single external Codex session ID with fail-closed
 * `CODEX_SESSION_ID_RE` validation, symlink/boundary checks, `sessionId -> filePath` index fast-path,
 * optional `stamp` short-circuit (`unchanged: true`), and strict project `cwd` authorization.
 */
export function loadExternalCodexSessionDetail({
  sessionId = '',
  clientStamp = '',
  stamp = '',
  sessionsDir = '',
  codexHome = '',
  env = process.env,
  homeDir = homedir(),
  repoRoot = '',
  worktreePaths = [],
  autoCollectWorktrees = true,
  managedSessionIds = [],
  maxBytes = MAX_ROLLOUT_DETAIL_BYTES,
} = {}) {
  const cleanSid = String(sessionId || '').trim();
  if (!cleanSid || !CODEX_SESSION_ID_RE.test(cleanSid)) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'invalid_session_id',
      error: 'Invalid Codex session ID format.',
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
      statusCode: 403,
      errorCode: 'managed_thread_session',
      error: 'Access denied: Codex session is already managed by APT.',
    };
  }

  const matcher = buildProjectPathMatcher({ repoRoot, worktreePaths, autoCollectWorktrees });
  if (!matcher.hasTargets) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'scope_required',
      error: 'A project workspace scope is required to inspect external Codex sessions.',
    };
  }

  const sessionsRoot = getCodexSessionsDir({ sessionsDir, codexHome, env, homeDir });
  const batchRes = resolveSessionCandidatesBatch(sessionsRoot, [targetLower], matcher);
  if (!batchRes.exists) {
    return {
      ok: false,
      statusCode: 404,
      errorCode: 'session_not_found',
      error: 'External Codex sessions directory does not exist.',
    };
  }

  const found = batchRes.resolved.get(targetLower);
  if (!found || !found.fileEntry || !found.meta) {
    return {
      ok: false,
      statusCode: 404,
      errorCode: 'session_not_found',
      error: 'External Codex session not found.',
    };
  }

  const targetEntry = found.fileEntry;
  let targetMeta = found.meta;

  // Fail-closed cross-project authorization BEFORE stamp short-circuit or full rollout load
  const matchInfo = matcher.match(targetMeta.cwd);
  if (!matchInfo.matched) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'forbidden_cross_project',
      error: 'Access denied: external Codex session belongs to a different project.',
    };
  }

  const budget = Math.max(64 * 1024, Number(maxBytes) || MAX_ROLLOUT_DETAIL_BYTES);
  const statSize = Number(targetEntry.fileStat?.size) || 0;
  const statMtime = Number(targetEntry.fileStat?.mtimeMs) || 0;
  const currentStamp = `${statMtime}:${statSize}:${statSize > budget ? 'trunc' : 'full'}`;
  const effectiveClientStamp = String(clientStamp || stamp || '').trim();
  if (effectiveClientStamp && effectiveClientStamp === currentStamp) {
    return {
      ok: true,
      unchanged: true,
      stamp: currentStamp,
      indexHit: Boolean(found.indexHit),
    };
  }

  targetMeta = getOrReadCachedFileMeta(targetEntry, matcher) || targetMeta;

  const rawRead = readRolloutFileDetailSafe(targetEntry.filePath, batchRes.realSessionsRoot, { maxBytes });
  if (!rawRead) {
    return {
      ok: false,
      statusCode: 404,
      errorCode: 'session_unreadable',
      error: 'External Codex session file could not be read safely.',
    };
  }

  const reduced = reduceExternalCodexRollout(rawRead.objects, {
    baseWorkDir: targetMeta.cwd || repoRoot,
    fileSize: rawRead.fileSize,
    truncated: rawRead.truncated,
  });

  // Re-verify reduced cwd if session_meta had been parsed identically
  const effectiveCwd = reduced.meta.cwd || targetMeta.cwd || '';
  const finalMatch = matcher.match(effectiveCwd);
  if (!finalMatch.matched) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'forbidden_cross_project',
      error: 'Access denied: external Codex session belongs to a different project.',
    };
  }

  const summary = buildExternalSessionSummaryRecord(
    {
      ...targetMeta,
      ...reduced.meta,
      sessionId: cleanSid,
      cwd: effectiveCwd,
      fileSize: rawRead.fileSize,
      mtimeMs: rawRead.mtimeMs,
      title: reduced.meta.title || targetMeta.title || '',
    },
    finalMatch,
  );

  const outStamp = `${rawRead.mtimeMs}:${rawRead.fileSize}:${rawRead.truncated ? 'trunc' : 'full'}`;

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

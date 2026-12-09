import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix as posixPath, resolve } from 'node:path';
import { getStateDir, isForbiddenHostStateDirGuardActive } from '../ls-client.mjs';
import { getClaudeRunDir } from './claude-events.mjs';
import {
  buildSshTransportArgs,
  CLAUDE_SSH_DEFAULTS,
  CLAUDE_SSH_MIRROR_LIMITS,
  formatPosixPathExpr,
  normalizeClaudeSshHostKey,
  parseBoundedInteger,
  resolveSshExecutable,
  shellQuotePosix,
  validateClaudeSshHost,
  validateClaudeSshMirrorContentSecretScanMode,
  validateClaudeSshMirrorExcludePatterns,
  validateClaudeSshMirrorRoot,
  validateClaudeSshPort,
  validateClaudeSshRemotePath,
  validateClaudeSshSecretScanExemptPaths,
  wrapPosixShCommand,
} from './claude-ssh.mjs';
import {
  isBinaryBuffer,
  isExcludedSensitiveOrLockPath,
  isFileBinaryHead,
  isPathWithinRoot,
  makePackerError,
  normalizeForBoundaryCompare,
  resolveSafeFileWithinRoot,
  resolveValidatedReviewTargetDir,
  scanTextForHardcodedSecrets,
  throwIfSecretFindings,
} from './claude-ssh-packer.mjs';
import {
  buildSanitizedSubprocessEnv,
  isPidAlive,
  redactPotentialSecrets,
  runExecFile,
} from './codex-client.mjs';
import { resolveGitRepoRootPureFs } from './codex-external-sessions.mjs';

export const CLAUDE_SSH_MIRROR_MAX_REFS = 32;
export const CLAUDE_SSH_MIRROR_MAX_CHAIN_DEPTH = 32;
export const CLAUDE_SSH_MIRROR_OID_RE = /^[0-9a-f]{40}$/i;
export const CLAUDE_SSH_MIRROR_REPO_HASH_RE = /^[0-9a-f]{16}$/;
export const CLAUDE_SSH_MIRROR_SNAP_NAME_RE = /^th-[A-Za-z0-9._-]{1,96}$/;
export const CLAUDE_SSH_MIRROR_MAX_FILES = 40_000;

const CLAUDE_SSH_MIRROR_MAX_SCAN_BYTES_CAP = 256 * 1024 * 1024;
const BLOB_SCAN_CACHE_MAX = 20_000;
const LOCAL_CACHE_LOCK_TTL_MS = 90_000;
const LOCAL_CACHE_LOCK_WAIT_MS = 15_000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const COMMIT_DATE_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/;

const inProcessMirrorSyncQueues = new Map(); // lockKey -> Promise chain
const scannedCleanBlobCache = new Map(); // oid -> { status: 'ok' | 'binary', size: number }

export function resetClaudeSshMirrorBlobCache() {
  scannedCleanBlobCache.clear();
}

export function loadAptMirrorIgnoreRules(checkoutRoot, { readFileSyncFn = readFileSync } = {}) {
  const rootReal = safeRealpath(checkoutRoot);
  if (!rootReal) {
    throw makePackerError(
      'Unable to resolve checkout root realpath for .aptmirrorignore.',
      400,
      'claude_ssh_mirror_ignore_invalid',
    );
  }
  const ignorePath = join(checkoutRoot, '.aptmirrorignore');
  let lst = null;
  try {
    lst = lstatSync(ignorePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return [];
    }
    throw makePackerError(
      `Unable to inspect .aptmirrorignore: ${err?.message || 'lstat failed'}.`,
      400,
      'claude_ssh_mirror_ignore_invalid',
    );
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw makePackerError(
      'Invalid .aptmirrorignore: must be a regular file (symlinks, junctions, and directories are forbidden).',
      400,
      'claude_ssh_mirror_ignore_invalid',
    );
  }
  const ignoreReal = safeRealpath(ignorePath);
  if (
    !ignoreReal ||
    !isPathWithinRoot(ignoreReal, rootReal) ||
    normalizeForBoundaryCompare(ignoreReal) !==
      normalizeForBoundaryCompare(join(rootReal, '.aptmirrorignore'))
  ) {
    throw makePackerError(
      'Invalid .aptmirrorignore: resolved path escapes checkoutRoot boundary.',
      400,
      'claude_ssh_mirror_ignore_invalid',
    );
  }
  const maxBytes = CLAUDE_SSH_MIRROR_LIMITS.maxMirrorIgnoreFileBytes;
  if (Number(lst.size) > maxBytes) {
    throw makePackerError(
      `.aptmirrorignore exceeds maximum size (${maxBytes} bytes).`,
      400,
      'claude_ssh_mirror_ignore_invalid',
    );
  }
  let rawBuf;
  try {
    rawBuf = readFileSyncFn(ignoreReal);
  } catch (err) {
    throw makePackerError(
      `Unable to read .aptmirrorignore: ${err?.message || 'read failed'}.`,
      400,
      'claude_ssh_mirror_ignore_invalid',
    );
  }
  if (rawBuf.length > maxBytes) {
    throw makePackerError(
      `.aptmirrorignore exceeds maximum size (${maxBytes} bytes).`,
      400,
      'claude_ssh_mirror_ignore_invalid',
    );
  }
  if (rawBuf.includes(0)) {
    throw makePackerError(
      'Invalid .aptmirrorignore: NUL byte is forbidden.',
      400,
      'claude_ssh_mirror_ignore_invalid',
    );
  }
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf);
  } catch {
    throw makePackerError(
      'Invalid .aptmirrorignore: file must be valid UTF-8.',
      400,
      'claude_ssh_mirror_ignore_invalid',
    );
  }
  if (text.startsWith('\uFEFF')) {
    text = text.slice(1);
  }
  const lines = text.split(/\r?\n/);
  const rules = [];
  const seen = new Set();
  let effectiveLineCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (/[\x00-\x08\x0b-\x1f\x7f]/.test(rawLine)) {
      throw makePackerError(
        `Invalid .aptmirrorignore line ${i + 1}: control characters are forbidden.`,
        400,
        'claude_ssh_mirror_ignore_invalid',
      );
    }
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    if (CONTROL_CHAR_RE.test(rawLine)) {
      throw makePackerError(
        `Invalid .aptmirrorignore line ${i + 1}: control characters are forbidden in rules.`,
        400,
        'claude_ssh_mirror_ignore_invalid',
      );
    }
    if (trimmed.startsWith('!')) {
      throw makePackerError(
        `Invalid .aptmirrorignore line ${i + 1}: leading "!" negation rules are forbidden.`,
        400,
        'claude_ssh_mirror_ignore_invalid',
      );
    }
    if (trimmed.includes('\\')) {
      throw makePackerError(
        `Invalid .aptmirrorignore line ${i + 1}: backslashes "\\" are forbidden.`,
        400,
        'claude_ssh_mirror_ignore_invalid',
      );
    }
    if (/^[A-Za-z]:/.test(trimmed)) {
      throw makePackerError(
        `Invalid .aptmirrorignore line ${i + 1}: Windows drive prefixes are forbidden.`,
        400,
        'claude_ssh_mirror_ignore_invalid',
      );
    }
    if (trimmed.split('/').some((seg) => seg === '.' || seg === '..')) {
      throw makePackerError(
        `Invalid .aptmirrorignore line ${i + 1}: "." and ".." path segments are forbidden.`,
        400,
        'claude_ssh_mirror_ignore_invalid',
      );
    }
    if (!trimmed.replace(/^\/+|\/+$/g, '')) {
      throw makePackerError(
        `Invalid .aptmirrorignore line ${i + 1}: slash-only pattern is forbidden.`,
        400,
        'claude_ssh_mirror_ignore_invalid',
      );
    }
    effectiveLineCount += 1;
    if (effectiveLineCount > CLAUDE_SSH_MIRROR_LIMITS.maxMirrorIgnoreFileRules) {
      throw makePackerError(
        `Invalid .aptmirrorignore: exceeds maximum ${CLAUDE_SSH_MIRROR_LIMITS.maxMirrorIgnoreFileRules} effective rules.`,
        400,
        'claude_ssh_mirror_ignore_invalid',
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      rules.push(trimmed);
    }
  }
  return rules;
}

function compileSegmentMatcher(rawSeg, { caseInsensitive = false } = {}) {
  let collapsed = '';
  let prevStar = false;
  for (let i = 0; i < rawSeg.length; i++) {
    const ch = rawSeg[i];
    if (ch === '*') {
      if (!prevStar) {
        collapsed += '*';
        prevStar = true;
      }
    } else {
      collapsed += ch;
      prevStar = false;
    }
  }
  if (caseInsensitive) {
    collapsed = collapsed.toLowerCase();
  }
  const normSeg = (seg) => (caseInsensitive ? String(seg || '').toLowerCase() : String(seg || ''));
  if (collapsed === '*') {
    return () => true;
  }
  if (!collapsed.includes('*')) {
    if (!collapsed.includes('?')) {
      return (seg) => normSeg(seg) === collapsed;
    }
    const patLen = collapsed.length;
    return (seg) => {
      const target = normSeg(seg);
      if (target.length !== patLen) return false;
      for (let i = 0; i < patLen; i++) {
        if (collapsed[i] !== '?' && collapsed[i] !== target[i]) return false;
      }
      return true;
    };
  }

  const chunks = collapsed.split('*');
  const head = chunks[0];
  const tail = chunks[chunks.length - 1];
  const middles = chunks.slice(1, -1).filter((c) => c.length > 0);
  let minLen = head.length + tail.length;
  for (const c of middles) minLen += c.length;

  const middleSpecs = middles.map((c) => {
    if (!c.includes('?')) {
      return { chunk: c, hasQ: false };
    }
    const litIndices = [];
    for (let i = 0; i < c.length; i++) {
      if (c[i] !== '?') litIndices.push(i);
    }
    const probeA = litIndices.length > 0 ? litIndices[0] : -1;
    const probeB = litIndices.length > 1 ? litIndices[litIndices.length - 1] : -1;
    const probeC = litIndices.length > 2 ? litIndices[litIndices.length >> 1] : -1;
    return { chunk: c, hasQ: true, probeA, probeB, probeC };
  });

  const matchFixedAt = (text, start, pat) => {
    for (let i = 0; i < pat.length; i++) {
      if (pat[i] !== '?' && pat[i] !== text[start + i]) return false;
    }
    return true;
  };

  return (rawInputSeg) => {
    const seg = normSeg(rawInputSeg);
    if (seg.length < minLen) return false;
    if (head.length > 0 && !matchFixedAt(seg, 0, head)) return false;
    const endLimit = seg.length - tail.length;
    if (tail.length > 0 && !matchFixedAt(seg, endLimit, tail)) return false;
    if (head.length > endLimit) return false;

    let pos = head.length;
    let remMin = minLen - head.length - tail.length;
    for (let k = 0; k < middleSpecs.length; k++) {
      const spec = middleSpecs[k];
      const c = spec.chunk;
      remMin -= c.length;
      const maxStart = endLimit - remMin - c.length;
      if (pos > maxStart) return false;
      if (!spec.hasQ) {
        const idx = seg.indexOf(c, pos);
        if (idx === -1 || idx > maxStart) return false;
        pos = idx + c.length;
        continue;
      }
      if (spec.probeA === -1) {
        pos += c.length;
        continue;
      }
      let found = -1;
      for (let j = pos; j <= maxStart; j++) {
        if (seg[j + spec.probeA] !== c[spec.probeA]) continue;
        if (spec.probeB >= 0 && seg[j + spec.probeB] !== c[spec.probeB]) continue;
        if (spec.probeC >= 0 && seg[j + spec.probeC] !== c[spec.probeC]) continue;
        if (matchFixedAt(seg, j, c)) {
          found = j;
          break;
        }
      }
      if (found === -1) return false;
      pos = found + c.length;
    }
    return true;
  };
}

export function compileMirrorGlobPattern(rawPattern, { caseInsensitive = false } = {}) {
  const raw = String(rawPattern ?? '').trim();
  if (!raw) return () => false;
  const dirOnly = raw.endsWith('/');
  let pat = raw.replace(/\/+$/, '');
  const hasLeadingSlash = pat.startsWith('/');
  pat = pat.replace(/^\/+/, '');
  if (!pat) return () => false;
  const hasInnerSlash = pat.includes('/');
  const rawSegs = pat.split('/').filter(Boolean);
  if (rawSegs.length === 0) return () => false;
  if (rawSegs.some((seg) => seg === '.' || seg === '..')) return () => false;

  const anchoredSegs = !hasLeadingSlash && !hasInnerSlash ? ['**', ...rawSegs] : rawSegs;
  const segs = [];
  for (const s of anchoredSegs) {
    if (s === '**' && segs[segs.length - 1] === '**') continue;
    segs.push(s);
  }

  if (segs.length === 1 && segs[0] === '**') {
    return dirOnly ? (pathSegs) => pathSegs.length >= 2 : () => true;
  }

  const endsWithDoubleStar = segs[segs.length - 1] === '**';
  const blocks = [];
  let curBlock = [];
  for (const s of segs) {
    if (s === '**') {
      blocks.push(curBlock);
      curBlock = [];
    } else {
      curBlock.push(compileSegmentMatcher(s, { caseInsensitive }));
    }
  }
  blocks.push(curBlock);

  const trailingExtra = endsWithDoubleStar && dirOnly ? 2 : endsWithDoubleStar || dirOnly ? 1 : 0;
  const minSegsAfterBlock = new Array(blocks.length).fill(0);
  let acc = trailingExtra;
  for (let i = blocks.length - 1; i >= 0; i--) {
    minSegsAfterBlock[i] = acc;
    acc += blocks[i].length;
  }
  const totalMinSegs = acc;

  const matchBlockAt = (pathSegs, startIdx, block) => {
    for (let k = 0; k < block.length; k++) {
      if (!block[k](pathSegs[startIdx + k])) return false;
    }
    return true;
  };

  return (pathSegs) => {
    const pathLen = pathSegs.length;
    if (pathLen < totalMinSegs) return false;
    const b0 = blocks[0];
    if (b0.length > 0 && !matchBlockAt(pathSegs, 0, b0)) return false;
    let pos = b0.length;
    for (let bi = 1; bi < blocks.length; bi++) {
      const block = blocks[bi];
      if (block.length === 0) {
        return pathLen - pos >= trailingExtra;
      }
      const maxStart = pathLen - minSegsAfterBlock[bi] - block.length;
      let found = -1;
      for (let j = pos; j <= maxStart; j++) {
        if (matchBlockAt(pathSegs, j, block)) {
          found = j;
          break;
        }
      }
      if (found === -1) return false;
      pos = found + block.length;
    }
    return dirOnly ? pos < pathLen : pos <= pathLen;
  };
}

export function compileMirrorIgnoreMatcher(patterns = [], { caseInsensitive = false } = {}) {
  const list = Array.isArray(patterns) ? patterns : [];
  const compiled = [];
  for (const p of list) {
    if (typeof p === 'string' && p.trim()) {
      compiled.push(compileMirrorGlobPattern(p, { caseInsensitive }));
    }
  }
  if (compiled.length === 0) return null;
  return (relPath) => {
    const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!clean) return false;
    const pathSegs = clean.split('/').filter(Boolean);
    if (pathSegs.length === 0) return false;
    for (let i = 0; i < compiled.length; i++) {
      if (compiled[i](pathSegs)) return true;
    }
    return false;
  };
}

function validateMirrorFilterInputs({
  mirrorExcludePatterns = undefined,
  globalMirrorExcludePatterns = undefined,
  projectMirrorExcludePatterns = undefined,
  secretScanExemptPaths = [],
} = {}) {
  const hasLayered =
    globalMirrorExcludePatterns !== undefined || projectMirrorExcludePatterns !== undefined;
  const globalRules =
    globalMirrorExcludePatterns !== undefined
      ? validateClaudeSshMirrorExcludePatterns(globalMirrorExcludePatterns, {
          maxCount: CLAUDE_SSH_MIRROR_LIMITS.maxMirrorExcludePatterns,
        })
      : [];
  const projectRules =
    projectMirrorExcludePatterns !== undefined
      ? validateClaudeSshMirrorExcludePatterns(projectMirrorExcludePatterns, {
          maxCount: CLAUDE_SSH_MIRROR_LIMITS.maxMirrorExcludePatterns,
        })
      : [];
  const directRules =
    mirrorExcludePatterns !== undefined
      ? validateClaudeSshMirrorExcludePatterns(mirrorExcludePatterns, {
          maxCount: hasLayered
            ? CLAUDE_SSH_MIRROR_LIMITS.maxMirrorExcludePatterns * 2
            : CLAUDE_SSH_MIRROR_LIMITS.maxMirrorExcludePatterns,
        })
      : [];
  const validExemptPaths = validateClaudeSshSecretScanExemptPaths(secretScanExemptPaths || [], {
    isProjectOverride: true,
  });

  const settingsUnion = [];
  const seenSettings = new Set();
  for (const p of [...globalRules, ...projectRules, ...directRules]) {
    if (!seenSettings.has(p)) {
      seenSettings.add(p);
      settingsUnion.push(p);
    }
  }

  return {
    globalRules,
    projectRules,
    directRules,
    settingsUnion,
    validExemptPaths,
  };
}

function setScannedCleanBlobCache(oid, entry) {
  if (!oid || !entry) return;
  if (scannedCleanBlobCache.has(oid)) {
    scannedCleanBlobCache.delete(oid);
  } else if (scannedCleanBlobCache.size >= BLOB_SCAN_CACHE_MAX) {
    const oldestKey = scannedCleanBlobCache.keys().next().value;
    if (oldestKey) scannedCleanBlobCache.delete(oldestKey);
  }
  scannedCleanBlobCache.set(oid, entry);
}

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function safeRealpath(targetPath) {
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath);
  } catch {
    return '';
  }
}

function removeDirWithRetries(targetPath) {
  if (!targetPath) return;
  try {
    rmSync(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best-effort temp dir removal
  }
}

function ensurePrivateDirSync(dirPath) {
  if (!dirPath) return;
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // Windows ACLs ignore POSIX 0o700
  }
}

function writeTextFileAtomicSync(filePath, content, { mode = 0o600 } = {}) {
  ensurePrivateDirSync(dirname(filePath));
  const tmpFile = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmpFile, content, { encoding: 'utf8', mode });
    renameSync(tmpFile, filePath);
  } catch (err) {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // ignore temp cleanup
    }
    throw err;
  }
}

function writeAlternatesAtomic(objectsDir, alternateLines = []) {
  const cleanLines = [...new Set(alternateLines.map((l) => String(l || '').trim().replace(/\\/g, '/')).filter(Boolean))];
  const infoDir = join(objectsDir, 'info');
  ensurePrivateDirSync(infoDir);
  const altPath = join(infoDir, 'alternates');
  writeTextFileAtomicSync(altPath, cleanLines.length > 0 ? `${cleanLines.join('\n')}\n` : '');
}

async function withLocalCacheFileLock(
  repoHash,
  localCacheBareDir,
  fn,
  { timeoutMs = LOCAL_CACHE_LOCK_WAIT_MS } = {},
) {
  const cacheParent = dirname(localCacheBareDir);
  ensurePrivateDirSync(cacheParent);
  const lockPath = join(cacheParent, `.lock-${repoHash}.lck`);
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || LOCAL_CACHE_LOCK_WAIT_MS);
  let acquired = false;

  while (!acquired) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), 'utf8');
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      // Reap dead or stale lock holder
      try {
        const st = statSync(lockPath);
        const ageMs = Date.now() - Number(st.mtimeMs || 0);
        let ownerPid = 0;
        try {
          const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
          ownerPid = Number(parsed?.pid) || 0;
        } catch {
          ownerPid = 0;
        }
        const deadOwner = ownerPid > 0 && !isPidAlive(ownerPid);
        if (deadOwner || ageMs > LOCAL_CACHE_LOCK_TTL_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock removed concurrently
      }
      if (Date.now() >= deadline) {
        throw makePackerError(
          `Timed out waiting for local mirror cache lock "${lockPath}".`,
          409,
          'claude_ssh_mirror_sync_busy',
        );
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const curRaw = readFileSync(lockPath, 'utf8');
      const cur = JSON.parse(curRaw);
      if (cur?.token === token) {
        unlinkSync(lockPath);
      }
    } catch {
      // Lock missing or taken over after TTL
    }
  }
}

export function buildRemoteMirrorRepoHash(mainRepoRoot) {
  const clean = String(mainRepoRoot || '').trim();
  if (!clean) {
    throw makePackerError('Repository root is required to compute mirror repo hash.');
  }
  const resolved = safeRealpath(clean) || resolve(clean);
  const norm =
    process.platform === 'win32'
      ? resolved.toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '')
      : resolved.replace(/\/+$/, '');
  return createHash('sha256').update(norm).digest('hex').slice(0, 16);
}

export function sanitizeRemoteMirrorSnapshotName(threadId) {
  const raw = String(threadId ?? '').trim();
  if (!raw) {
    throw makePackerError('threadId is required for remote mirror snapshot.');
  }
  let cleaned = raw
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^[.-]+/, '')
    .replace(/\.+$/, '')
    .replace(/\.{2,}/g, '_')
    .replace(/\.lock$/i, '_lock');
  const needsDisambiguation = cleaned !== raw || !cleaned || raw.length > 88;
  if (!cleaned) cleaned = 'thread';
  if (needsDisambiguation) {
    const shortHash = createHash('sha256').update(raw).digest('hex').slice(0, 6);
    const maxStemLen = Math.max(8, 96 - 1 - shortHash.length);
    const stem = cleaned.slice(0, maxStemLen).replace(/\.+$/, '').replace(/\.lock$/i, '_lock') || 'thread';
    cleaned = `${stem}-${shortHash}`;
  } else if (cleaned.length > 96) {
    cleaned = cleaned.slice(0, 96);
  }
  const name = `th-${cleaned}`;
  if (
    !CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(name) ||
    name.includes('..') ||
    name.endsWith('.') ||
    /\.lock$/i.test(name)
  ) {
    throw makePackerError(`Invalid threadId "${raw}" for remote mirror snapshot.`);
  }
  return name;
}

function resolveSkipSafeNamesList({ skipSafeNames = [], skipSafeThreadIds = [] } = {}) {
  const out = new Set();
  if (Array.isArray(skipSafeNames)) {
    for (const rawName of skipSafeNames) {
      const s = String(rawName || '').trim();
      if (
        s &&
        CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(s) &&
        !s.includes('..') &&
        !s.endsWith('.') &&
        !/\.lock$/i.test(s)
      ) {
        out.add(s);
      }
    }
  }
  if (Array.isArray(skipSafeThreadIds)) {
    for (const rawId of skipSafeThreadIds) {
      const s = String(rawId || '').trim();
      if (!s) continue;
      out.add(sanitizeRemoteMirrorSnapshotName(s));
    }
  }
  return [...out];
}

function validateMirrorNumericOptions({
  maxBundleBytes = CLAUDE_SSH_DEFAULTS.maxBundleBytes,
  snapshotTtlHours = CLAUDE_SSH_DEFAULTS.snapshotTtlHours,
  maxSnapshots = CLAUDE_SSH_DEFAULTS.maxSnapshots,
} = {}) {
  const validMaxBundleBytes = parseBoundedInteger(maxBundleBytes, {
    min: CLAUDE_SSH_MIRROR_LIMITS.minBundleBytes,
    max: CLAUDE_SSH_MIRROR_LIMITS.maxBundleBytes,
    label: 'claude.ssh.maxBundleBytes',
  });
  const validSnapshotTtlHours = parseBoundedInteger(snapshotTtlHours, {
    min: CLAUDE_SSH_MIRROR_LIMITS.minSnapshotTtlHours,
    max: CLAUDE_SSH_MIRROR_LIMITS.maxSnapshotTtlHours,
    label: 'claude.ssh.snapshotTtlHours',
  });
  const validMaxSnapshots = parseBoundedInteger(maxSnapshots, {
    min: CLAUDE_SSH_MIRROR_LIMITS.minMaxSnapshots,
    max: CLAUDE_SSH_MIRROR_LIMITS.maxMaxSnapshots,
    label: 'claude.ssh.maxSnapshots',
  });
  return {
    maxBundleBytes: validMaxBundleBytes,
    snapshotTtlHours: validSnapshotTtlHours,
    maxSnapshots: validMaxSnapshots,
  };
}

function buildIsolatedGitEnv(
  baseEnv = process.env,
  { gitDir = '', objectDir = '', indexFile = '', alternates = [], isolatedHomeDir = '' } = {},
) {
  const cleanEnv = buildSanitizedSubprocessEnv(baseEnv);
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  delete cleanEnv.GIT_OBJECT_DIRECTORY;
  delete cleanEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete cleanEnv.GIT_INDEX_FILE;
  delete cleanEnv.GIT_COMMON_DIR;
  cleanEnv.GIT_NO_LAZY_FETCH = '1';
  cleanEnv.GIT_NO_REPLACE_OBJECTS = '1';
  cleanEnv.GIT_TERMINAL_PROMPT = '0';
  if (isolatedHomeDir) {
    cleanEnv.HOME = isolatedHomeDir;
    cleanEnv.XDG_CONFIG_HOME = isolatedHomeDir;
    cleanEnv.GIT_CONFIG_NOSYSTEM = '1';
    cleanEnv.GIT_CONFIG_GLOBAL = '/dev/null';
  }
  if (gitDir) cleanEnv.GIT_DIR = gitDir;
  if (objectDir) cleanEnv.GIT_OBJECT_DIRECTORY = objectDir;
  if (indexFile) cleanEnv.GIT_INDEX_FILE = indexFile;
  if (Array.isArray(alternates) && alternates.length > 0) {
    const sep = process.platform === 'win32' ? ';' : ':';
    cleanEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = alternates.filter(Boolean).join(sep);
  }
  return cleanEnv;
}

const HOST_GIT_BASE_FLAGS = Object.freeze([
  '--no-optional-locks',
  '--no-replace-objects',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.quotepath=false',
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.safecrlf=false',
  '--literal-pathspecs',
]);

function runGitAsync(
  args,
  cwd,
  {
    env = process.env,
    input = undefined,
    execFileFn = execFile,
    timeoutMs = 20_000,
    maxBuffer = 32 * 1024 * 1024,
  } = {},
) {
  return new Promise((resolveGit, rejectGit) => {
    try {
      const gitArgs = [...HOST_GIT_BASE_FLAGS, ...args];
      const child = execFileFn(
        'git',
        gitArgs,
        {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer,
          timeout: timeoutMs,
          ...(input !== undefined ? { input } : {}),
        },
        (err, stdout, stderr) => {
          if (err) {
            const msg = String(stderr || err.message || 'git command failed').trim();
            const outErr = makePackerError(`Git command failed: ${msg.slice(0, 360)}`);
            outErr.gitExitCode = typeof err.code === 'number' ? err.code : 1;
            outErr.gitStderr = String(stderr || '');
            rejectGit(outErr);
            return;
          }
          resolveGit(String(stdout ?? ''));
        },
      );
      if (input !== undefined && child?.stdin && typeof child.stdin.end === 'function') {
        try {
          child.stdin.on('error', () => {});
          child.stdin.end(input);
        } catch {
          // Ignore synchronous stream closure
        }
      }
    } catch (err) {
      rejectGit(makePackerError(err?.message || 'Failed to invoke git.'));
    }
  });
}

function streamGitCatFileBatch(
  items,
  cwd,
  {
    env = process.env,
    maxBlobBytes = CLAUDE_SSH_MIRROR_MAX_SCAN_BYTES_CAP,
    spawnFn = spawn,
    onBlob,
  } = {},
) {
  if (!Array.isArray(items) || items.length === 0) {
    return Promise.resolve();
  }
  const spawner = typeof spawnFn === 'function' ? spawnFn : spawn;
  return new Promise((resolveStream, rejectStream) => {
    let settled = false;
    let timer = null;
    const child = spawner('git', [...HOST_GIT_BASE_FLAGS, 'cat-file', '--batch'], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        rejectStream(err);
      } else {
        resolveStream();
      }
    };

    const stderrChunks = [];
    let buf = Buffer.alloc(0);
    let idx = 0;
    let expectingSize = -1;
    let currentHeader = '';

    const processBuffer = () => {
      while (!settled) {
        if (expectingSize < 0) {
          const nlIdx = buf.indexOf(10);
          if (nlIdx < 0) break;
          currentHeader = buf.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '');
          buf = buf.subarray(nlIdx + 1);

          if (currentHeader.endsWith(' missing')) {
            finish(
              makePackerError(
                'Repository has missing Git objects (partial/promisor clone is unsupported by remote_mirror).',
                400,
                'claude_ssh_remote_mirror_partial_clone_unsupported',
              ),
            );
            return;
          }
          const parts = currentHeader.split(' ');
          const sizeNum = Number(parts[2]);
          if (parts.length < 3 || !Number.isInteger(sizeNum) || sizeNum < 0) {
            finish(
              makePackerError(
                `Unexpected git cat-file --batch header: "${currentHeader.slice(0, 120)}".`,
                500,
                'claude_ssh_mirror_sync_failed',
              ),
            );
            return;
          }
          if (sizeNum > maxBlobBytes) {
            const overErr = makePackerError(
              `Tracked file "${items[idx]?.relPath || parts[0]}" (${sizeNum} bytes) exceeds remote_mirror maxBundleBytes scan budget (${maxBlobBytes} bytes).`,
              400,
              'claude_ssh_bundle_too_large',
              { actualBytes: sizeNum, maxBundleBytes: maxBlobBytes },
            );
            finish(overErr);
            return;
          }
          expectingSize = sizeNum;
        }

        if (expectingSize >= 0) {
          const need = expectingSize + 1; // payload + trailing LF
          if (buf.length < need) break;
          const payload = buf.subarray(0, expectingSize);
          buf = buf.subarray(need);
          const item = items[idx++];
          expectingSize = -1;
          try {
            onBlob(item, payload);
          } catch (cbErr) {
            finish(cbErr);
            return;
          }
        }
      }
    };

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        buf = buf.length === 0 ? piece : Buffer.concat([buf, piece]);
        processBuffer();
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (stderrChunks.length < 16) {
          stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      });
    }
    child.on('error', (err) => {
      finish(makePackerError(`Failed to run git cat-file --batch: ${err?.message || err}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      processBuffer();
      if (settled) return;
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        if (/promisor|lazy/i.test(stderrText)) {
          finish(
            makePackerError(
              'Partial/promisor clone is unsupported by remote_mirror (GIT_NO_LAZY_FETCH=1).',
              400,
              'claude_ssh_remote_mirror_partial_clone_unsupported',
            ),
          );
          return;
        }
        finish(
          makePackerError(
            `git cat-file --batch exited with code ${code}: ${stderrText.slice(0, 240)}`,
          ),
        );
        return;
      }
      if (idx < items.length) {
        finish(
          makePackerError(
            `git cat-file --batch returned ${idx} of ${items.length} requested objects.`,
          ),
        );
        return;
      }
      finish(null);
    });

    timer = setTimeout(() => {
      finish(makePackerError('Timed out reading tracked Git objects via git cat-file --batch.'));
    }, 45_000);

    if (child.stdin) {
      child.stdin.on('error', () => {});
      const oidLines = `${items.map((it) => it.oid).join('\n')}\n`;
      child.stdin.end(oidLines, 'utf8');
    }
  });
}

async function runWithInProcessMirrorQueue(lockKey, fn) {
  const prev = inProcessMirrorSyncQueues.get(lockKey) || Promise.resolve();
  let releaseNext;
  const current = new Promise((resolveNext) => {
    releaseNext = resolveNext;
  });
  const chained = prev.catch(() => {}).then(() => current);
  inProcessMirrorSyncQueues.set(lockKey, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    releaseNext();
    if (inProcessMirrorSyncQueues.get(lockKey) === chained) {
      inProcessMirrorSyncQueues.delete(lockKey);
    }
  }
}

function runSshBinaryWithStdin({
  binaryPath,
  args,
  env,
  stdinBuffer = null,
  timeoutMs = 60_000,
  execFileFn = execFile,
  spawnFn = null,
}) {
  const hasCustomExecFile = typeof execFileFn === 'function' && execFileFn !== execFile;
  const hasPayload = Boolean(stdinBuffer && stdinBuffer.length > 0);
  if (typeof spawnFn === 'function' || (!hasCustomExecFile && hasPayload)) {
    const spawner = typeof spawnFn === 'function' ? spawnFn : spawn;
    return new Promise((resolveRun) => {
      let settled = false;
      let timer = null;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolveRun(res);
      };
      try {
        const child = spawner(binaryPath, args, {
          env,
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        const maxCapture = 2 * 1024 * 1024;
        if (child.stdout) {
          child.stdout.on('data', (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (stdoutBytes < maxCapture) {
              stdoutChunks.push(buf);
              stdoutBytes += buf.length;
            }
          });
        }
        if (child.stderr) {
          child.stderr.on('data', (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (stderrBytes < maxCapture) {
              stderrChunks.push(buf);
              stderrBytes += buf.length;
            }
          });
        }
        child.on('error', (err) => {
          finish({
            ok: false,
            exitCode: 1,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            error: String(err?.message || 'SSH spawn failed'),
            errCode: String(err?.code || ''),
          });
        });
        child.on('close', (code) => {
          finish({
            ok: code === 0,
            exitCode: typeof code === 'number' ? code : 1,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            error: code === 0 ? '' : `SSH exited with code ${code}`,
            errCode: '',
          });
        });
        timer = setTimeout(() => {
          try {
            child.kill('SIGTERM');
          } catch {
            // Ignore kill error
          }
          finish({
            ok: false,
            exitCode: 124,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            error: `SSH mirror command timed out after ${timeoutMs}ms.`,
            errCode: 'ETIMEDOUT',
          });
        }, timeoutMs);
        if (child.stdin) {
          child.stdin.on('error', () => {});
          if (hasPayload) {
            child.stdin.end(stdinBuffer);
          } else {
            child.stdin.end();
          }
        }
      } catch (err) {
        finish({
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr: '',
          error: String(err?.message || 'Failed to spawn SSH.'),
          errCode: String(err?.code || ''),
        });
      }
    });
  }

  return new Promise((resolveRun) => {
    try {
      const child = execFileFn(
        binaryPath,
        args,
        {
          env,
          shell: false,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          encoding: 'utf8',
          windowsHide: true,
          ...(hasPayload ? { input: stdinBuffer } : {}),
        },
        (err, stdout, stderr) => {
          resolveRun({
            ok: !err,
            exitCode: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
            error: err ? String(err.message || '') : '',
            errCode: err?.code ? String(err.code) : '',
          });
        },
      );
      if (child?.stdin && typeof child.stdin.end === 'function') {
        try {
          child.stdin.on('error', () => {});
          if (hasPayload) {
            child.stdin.end(stdinBuffer);
          } else {
            child.stdin.end();
          }
        } catch {
          // Ignore synchronous stream closure
        }
      }
    } catch (syncErr) {
      resolveRun({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: '',
        error: String(syncErr?.message || syncErr),
        errCode: String(syncErr?.code || ''),
      });
    }
  });
}

async function inspectGitCheckoutContext(effectiveDir, { execFileFn = execFile } = {}) {
  const pureGit = resolveGitRepoRootPureFs(effectiveDir);
  if (!pureGit?.repoRoot) {
    throw makePackerError(
      'Claude Code SSH mode "remote_mirror" requires a valid Git repository or Git worktree.',
      400,
      'claude_ssh_remote_mirror_not_git_repo',
    );
  }
  const cleanEnv = buildIsolatedGitEnv(process.env);
  const revRaw = await runGitAsync(
    ['rev-parse', '--git-dir', '--git-common-dir', '--show-toplevel'],
    effectiveDir,
    { env: cleanEnv, execFileFn },
  );
  const revLines = revRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (revLines.length < 3) {
    throw makePackerError(
      'Unable to resolve Git directory layout for remote_mirror.',
      400,
      'claude_ssh_remote_mirror_not_git_repo',
    );
  }
  const absGitDir = resolve(effectiveDir, revLines[0]);
  const absCommonDir = resolve(effectiveDir, revLines[1]);
  const rawTopLevel = resolve(effectiveDir, revLines[2]);
  const absTopLevel = safeRealpath(rawTopLevel) || rawTopLevel;
  const sourceObjectsDir = join(absCommonDir, 'objects');
  if (!existsSync(sourceObjectsDir)) {
    throw makePackerError(
      `Git objects directory not found at "${sourceObjectsDir}".`,
      400,
      'claude_ssh_remote_mirror_not_git_repo',
    );
  }

  // Detect SHA-256 object format explicitly (unsupported in Phase 1)
  try {
    const objFmt = (
      await runGitAsync(['rev-parse', '--show-object-format'], absTopLevel, {
        env: cleanEnv,
        execFileFn,
      })
    )
      .trim()
      .toLowerCase();
    if (objFmt && objFmt !== 'sha1') {
      throw makePackerError(
        `Git repository object format "${objFmt}" is unsupported in remote_mirror mode (expected sha1).`,
        400,
        'claude_ssh_remote_mirror_unsupported_repo_format',
      );
    }
  } catch (fmtErr) {
    if (fmtErr?.code === 'claude_ssh_remote_mirror_unsupported_repo_format') {
      throw fmtErr;
    }
    try {
      const cfgFmt = (
        await runGitAsync(['config', '--get', 'extensions.objectformat'], absTopLevel, {
          env: cleanEnv,
          execFileFn,
        })
      )
        .trim()
        .toLowerCase();
      if (cfgFmt && cfgFmt !== 'sha1') {
        throw makePackerError(
          `Git repository object format "${cfgFmt}" is unsupported in remote_mirror mode (expected sha1).`,
          400,
          'claude_ssh_remote_mirror_unsupported_repo_format',
        );
      }
    } catch (cfgErr) {
      if (cfgErr?.code === 'claude_ssh_remote_mirror_unsupported_repo_format') {
        throw cfgErr;
      }
    }
  }

  // Detect partial / promisor clones fail-closed (GIT_NO_LAZY_FETCH=1 prevents silent network pulls)
  try {
    const promisorOut = await runGitAsync(
      ['config', '--get-regexp', '^remote\\..*\\.promisor$|^extensions\\.partialclone$'],
      absTopLevel,
      { env: cleanEnv, execFileFn },
    );
    if (promisorOut.trim()) {
      throw makePackerError(
        'Partial/promisor Git clones are unsupported by remote_mirror (requires full local blobs).',
        400,
        'claude_ssh_remote_mirror_partial_clone_unsupported',
      );
    }
  } catch (promErr) {
    if (promErr?.code === 'claude_ssh_remote_mirror_partial_clone_unsupported') {
      throw promErr;
    }
  }

  const mainRepoRoot = pureGit.mainRepoRoot || absTopLevel;
  const repoHash = buildRemoteMirrorRepoHash(mainRepoRoot);

  let headOid = '';
  let headCommitDate = '1970-01-01T00:00:00Z';
  let headBranch = '';
  try {
    const rawHead = await runGitAsync(['rev-parse', '--verify', 'HEAD'], absTopLevel, {
      env: cleanEnv,
      execFileFn,
    });
    const cand = rawHead.trim();
    if (cand.length === 64 && /^[0-9a-f]{64}$/i.test(cand)) {
      throw makePackerError(
        'SHA-256 Git repositories are unsupported in remote_mirror mode.',
        400,
        'claude_ssh_remote_mirror_unsupported_repo_format',
      );
    }
    if (CLAUDE_SSH_MIRROR_OID_RE.test(cand)) {
      headOid = cand.toLowerCase();
    }
  } catch (headErr) {
    if (headErr?.code === 'claude_ssh_remote_mirror_unsupported_repo_format') {
      throw headErr;
    }
    headOid = '';
  }

  if (headOid) {
    try {
      const dateRaw = await runGitAsync(['show', '-s', '--format=%cI', headOid], absTopLevel, {
        env: cleanEnv,
        execFileFn,
      });
      const dateLine = dateRaw.split(/\r?\n/)[0]?.trim() || '';
      if (COMMIT_DATE_RE.test(dateLine)) {
        headCommitDate = dateLine;
      }
    } catch {
      // Fallback to default deterministic timestamp
    }
    try {
      headBranch = (
        await runGitAsync(['rev-parse', '--abbrev-ref', 'HEAD'], absTopLevel, {
          env: cleanEnv,
          execFileFn,
        })
      ).trim();
    } catch {
      headBranch = '';
    }
  }

  return {
    effectiveDir,
    mainRepoRoot,
    absGitDir,
    absCommonDir,
    absTopLevel,
    sourceObjectsDir,
    repoHash,
    headOid,
    headCommitDate,
    headBranch,
  };
}

function parseGitStatusPorcelainZ(rawStatus) {
  const tokens = String(rawStatus || '').split('\0');
  const candidates = new Map(); // relPath -> { x, y, origRel }
  const deletedOrigins = new Set();
  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i++];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const rawRel = entry.slice(3).replace(/\\/g, '/');
    let origRel = '';
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origRel = String(tokens[i++] || '').replace(/\\/g, '/');
      if ((x === 'R' || y === 'R') && origRel) {
        deletedOrigins.add(origRel);
      }
    }
    if (rawRel) {
      candidates.set(rawRel, { x, y, origRel });
    }
  }
  return { candidates, deletedOrigins };
}

function parseGitLsFilesStageZ(rawLs) {
  const tracked = new Map(); // relPath -> { mode, oid, stage }
  const tokens = String(rawLs || '').split('\0');
  for (const rec of tokens) {
    if (!rec) continue;
    const tabIdx = rec.indexOf('\t');
    if (tabIdx <= 0) continue;
    const meta = rec.slice(0, tabIdx).trim().split(/\s+/);
    const relPath = rec.slice(tabIdx + 1).replace(/\\/g, '/');
    if (meta.length < 3 || !relPath) continue;
    const mode = meta[0];
    const oid = meta[1].toLowerCase();
    const stage = Number(meta[2]) || 0;
    if (stage === 0) {
      tracked.set(relPath, { mode, oid, stage });
    } else if (!tracked.has(relPath)) {
      tracked.set(relPath, { mode, oid, stage });
    }
  }
  return tracked;
}

async function queryHeadExecutableModes(absTopLevel, relPaths, headOid, { execFileFn = execFile } = {}) {
  const execSet = new Set();
  if (!headOid || !Array.isArray(relPaths) || relPaths.length === 0) return execSet;
  const cleanEnv = buildIsolatedGitEnv(process.env);
  const BATCH = 80;
  for (let i = 0; i < relPaths.length; i += BATCH) {
    const batch = relPaths.slice(i, i + BATCH);
    try {
      const out = await runGitAsync(['ls-tree', '-z', headOid, '--', ...batch], absTopLevel, {
        env: cleanEnv,
        execFileFn,
      });
      for (const rec of out.split('\0')) {
        if (!rec) continue;
        const tabIdx = rec.indexOf('\t');
        if (tabIdx <= 0) continue;
        const mode = rec.slice(0, 6);
        const pathPart = rec.slice(tabIdx + 1).replace(/\\/g, '/');
        if (mode === '100755' && pathPart) {
          execSet.add(pathPart);
        }
      }
    } catch {
      // Ignore individual mode lookup errors and fall back to 100644
    }
  }
  return execSet;
}

/**
 * Collects and filters the ENTIRE repository/worktree tree anchored at `ctx.absTopLevel`:
 * - Processes deletions/renames before building index entries so deleted/renamed paths never linger.
 * - Excludes sensitive files (`.env`, `.pem`, SSH keys, service-accounts), lockfiles, binaries, and symlinks
 *   across BOTH committed tracked files and uncommitted dirty/untracked files.
 * - Scans every retained text blob (tracked + dirty) for hardcoded secrets (fail-closed 400).
 * - Uses bounded `scannedCleanBlobCache` by OID for fast incremental turns.
 */
async function collectAndFilterFullRepoTree({
  ctx,
  maxBundleBytes = CLAUDE_SSH_DEFAULTS.maxBundleBytes,
  maxMirrorFiles = CLAUDE_SSH_MIRROR_MAX_FILES,
  readDirtyBuffers = true,
  mirrorExcludePatterns = undefined,
  globalMirrorExcludePatterns = undefined,
  projectMirrorExcludePatterns = undefined,
  secretScanExemptPaths = [],
  mirrorContentSecretScanMode = CLAUDE_SSH_DEFAULTS.mirrorContentSecretScanMode,
  validatedFilters = null,
  execFileFn = execFile,
  spawnFn = spawn,
} = {}) {
  const validContentScanMode = validateClaudeSshMirrorContentSecretScanMode(
    mirrorContentSecretScanMode,
    { isProjectOverride: false, allowNull: false },
  );
  const skipContentSecretScan = validContentScanMode === 'off';
  const absTopLevel = ctx.absTopLevel;
  const filterCfg =
    validatedFilters ||
    validateMirrorFilterInputs({
      mirrorExcludePatterns,
      globalMirrorExcludePatterns,
      projectMirrorExcludePatterns,
      secretScanExemptPaths,
    });
  const fileIgnoreRules = loadAptMirrorIgnoreRules(absTopLevel);
  const allCombinedRules = [];
  const seenCombined = new Set();
  for (const r of [...fileIgnoreRules, ...filterCfg.settingsUnion]) {
    if (!seenCombined.has(r)) {
      seenCombined.add(r);
      allCombinedRules.push(r);
    }
  }
  const mirrorIgnoreRuleCount = {
    file: fileIgnoreRules.length,
    global: filterCfg.globalRules.length,
    project: filterCfg.projectRules.length,
    total: allCombinedRules.length,
  };
  const mirrorIgnoreMatcher = compileMirrorIgnoreMatcher(allCombinedRules, {
    caseInsensitive: process.platform === 'win32' || process.platform === 'darwin',
  });
  const secretScanExemptSet = new Set(filterCfg.validExemptPaths);

  const cleanEnv = buildIsolatedGitEnv(process.env);
  const maxTextScanBudget = Math.min(CLAUDE_SSH_MIRROR_MAX_SCAN_BYTES_CAP, maxBundleBytes * 8);

  const [rawLsFiles, rawStatus] = await Promise.all([
    runGitAsync(['ls-files', '-z', '--stage'], absTopLevel, { env: cleanEnv, execFileFn }),
    runGitAsync(
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'],
      absTopLevel,
      { env: cleanEnv, execFileFn },
    ),
  ]);

  const trackedEntries = parseGitLsFilesStageZ(rawLsFiles);
  const { candidates, deletedOrigins } = parseGitStatusPorcelainZ(rawStatus);

  const includedCleanEntries = []; // { relPath, mode, oid, size }
  const includedDirtyEntries = []; // { relPath, absPath, byteSize, mode, buf? }
  const includedDirtyFiles = [];
  const deletedFiles = [];
  const excludedFiles = [];
  const secretScanExemptedFiles = [];
  const seenDeleted = new Set();
  const seenExcluded = new Set();
  const seenExempt = new Set();
  let excludedByMirrorIgnoreCount = 0;

  const recordExcluded = (path, reason) => {
    if (!path || seenExcluded.has(path)) return;
    seenExcluded.add(path);
    if (reason === 'excluded_by_mirror_ignore') {
      excludedByMirrorIgnoreCount += 1;
    }
    excludedFiles.push({ path, reason });
  };
  const recordDeleted = (path) => {
    if (!path || seenDeleted.has(path)) return;
    seenDeleted.add(path);
    deletedFiles.push(path);
  };
  const recordSecretScanExemption = (relPath, findings = []) => {
    if (!relPath || seenExempt.has(relPath)) return;
    seenExempt.add(relPath);
    const hitList = Array.isArray(findings) ? findings : [];
    const rules = [];
    const seenRules = new Set();
    for (const f of hitList) {
      const r = String(f?.rule || '').trim();
      if (r && !seenRules.has(r)) {
        seenRules.add(r);
        rules.push(r);
      }
    }
    secretScanExemptedFiles.push({
      path: relPath,
      matchedSecretRule: rules[0] || '',
      matchedSecretRules: rules,
      secretDetected: hitList.length > 0,
      hitCount: hitList.length,
    });
  };

  let trackedCount = 0;
  let totalTextBytes = 0;
  let estimatedDirtyBytes = 0;

  const assertBudget = (addedFiles, addedBytes, labelPath) => {
    trackedCount += addedFiles;
    totalTextBytes += addedBytes;
    if (trackedCount > maxMirrorFiles) {
      throw makePackerError(
        `Repository file count (${trackedCount}) exceeds remote_mirror limit (${maxMirrorFiles} files).`,
        400,
        'claude_ssh_bundle_too_large',
        { actualBytes: totalTextBytes, maxBundleBytes },
      );
    }
    if (totalTextBytes > maxTextScanBudget) {
      throw makePackerError(
        `Filtered repository text volume (${totalTextBytes} bytes near "${labelPath}") exceeds remote_mirror scan budget for maxBundleBytes=${maxBundleBytes}.`,
        400,
        'claude_ssh_bundle_too_large',
        { actualBytes: totalTextBytes, maxBundleBytes },
      );
    }
  };

  const attachFilterTelemetry = (err) => {
    if (
      err &&
      typeof err === 'object' &&
      (err.code === 'claude_ssh_bundle_too_large' || err.code === 'claude_ssh_secret_detected')
    ) {
      if (!Array.isArray(err.excludedFiles)) err.excludedFiles = excludedFiles;
      err.excludedByMirrorIgnoreCount = excludedByMirrorIgnoreCount;
      err.mirrorIgnoreRuleCount = mirrorIgnoreRuleCount;
      err.secretScanExemptedFiles = secretScanExemptedFiles;
      err.hasSecretScanExemptions = secretScanExemptedFiles.length > 0;
      err.contentSecretScanDisabled = skipContentSecretScan;
    }
    return err;
  };

  try {
    // 1. Process renamed-away origins and deletions cleanly first
    for (const origRel of deletedOrigins) {
      if (candidates.has(origRel)) continue;
      if (
        !origRel ||
        origRel !== origRel.trim() ||
        CONTROL_CHAR_RE.test(origRel) ||
        origRel.split('/').some((s) => !s || s === '.' || s === '..')
      ) {
        continue;
      }
      const excl = isExcludedSensitiveOrLockPath(origRel);
      if (excl.excluded) {
        recordExcluded(origRel, excl.reason);
        continue;
      }
      if (mirrorIgnoreMatcher && mirrorIgnoreMatcher(origRel)) {
        recordExcluded(origRel, 'excluded_by_mirror_ignore');
        continue;
      }
      const absOrig = join(absTopLevel, ...origRel.split('/'));
      if (!safeLstat(absOrig)) {
        recordDeleted(origRel);
      }
    }

    // 2. Enumerate unmodified tracked files & verify via OID secret/binary cache
    const uncachedCleanBlobs = [];
    for (const [cleanRel, entry] of trackedEntries.entries()) {
      if (candidates.has(cleanRel)) continue;
      if (entry.stage !== 0) {
        // Unmerged entry without status candidate fallback
        continue;
      }
      if (
        !cleanRel ||
        cleanRel !== cleanRel.trim() ||
        CONTROL_CHAR_RE.test(cleanRel) ||
        cleanRel.split('/').some((s) => !s || s === '.' || s === '..')
      ) {
        recordExcluded(cleanRel || '<invalid>', 'invalid_path');
        continue;
      }
      const excl = isExcludedSensitiveOrLockPath(cleanRel);
      if (excl.excluded) {
        recordExcluded(cleanRel, excl.reason);
        continue;
      }
      if (mirrorIgnoreMatcher && mirrorIgnoreMatcher(cleanRel)) {
        recordExcluded(cleanRel, 'excluded_by_mirror_ignore');
        continue;
      }
      if (entry.mode === '120000') {
        recordExcluded(cleanRel, 'symlink');
        continue;
      }
      if (entry.mode === '160000') {
        recordExcluded(cleanRel, 'directory_or_submodule');
        continue;
      }
      if (entry.mode !== '100644' && entry.mode !== '100755') {
        recordExcluded(cleanRel, 'non_regular');
        continue;
      }
      if (entry.oid.length === 64) {
        throw makePackerError(
          'SHA-256 Git repositories are unsupported in remote_mirror mode.',
          400,
          'claude_ssh_remote_mirror_unsupported_repo_format',
        );
      }
      if (!CLAUDE_SSH_MIRROR_OID_RE.test(entry.oid)) {
        recordExcluded(cleanRel, 'invalid_oid');
        continue;
      }

      const isExemptPath = secretScanExemptSet.has(cleanRel);
      const cached = scannedCleanBlobCache.get(entry.oid);
      if (cached) {
        if (cached.status === 'binary') {
          recordExcluded(cleanRel, 'binary');
          continue;
        }
        if (!isExemptPath) {
          assertBudget(1, cached.size, cleanRel);
          includedCleanEntries.push({
            relPath: cleanRel,
            mode: entry.mode,
            oid: entry.oid,
            size: cached.size,
          });
          continue;
        }
      }

      uncachedCleanBlobs.push({
        relPath: cleanRel,
        mode: entry.mode,
        oid: entry.oid,
      });
    }

    // Stream uncached tracked blobs in binary-safe batches through `git cat-file --batch`
    const BLOB_BATCH_SIZE = 200;
    for (let i = 0; i < uncachedCleanBlobs.length; i += BLOB_BATCH_SIZE) {
      const chunk = uncachedCleanBlobs.slice(i, i + BLOB_BATCH_SIZE);
      await streamGitCatFileBatch(chunk, absTopLevel, {
        env: cleanEnv,
        maxBlobBytes: maxTextScanBudget,
        spawnFn,
        onBlob(item, payload) {
          if (isBinaryBuffer(payload)) {
            setScannedCleanBlobCache(item.oid, { status: 'binary', size: payload.length });
            recordExcluded(item.relPath, 'binary');
            return;
          }
          const itemExempt = secretScanExemptSet.has(item.relPath);
          if (!skipContentSecretScan) {
            const scan = scanTextForHardcodedSecrets(payload.toString('utf8'), {
              filePath: item.relPath,
            });
            if (itemExempt) {
              // NEVER write OID clean cache for exempted files (prevents cache poisoning across files or revocation)
              recordSecretScanExemption(item.relPath, scan.findings);
            } else {
              throwIfSecretFindings(scan.findings);
              setScannedCleanBlobCache(item.oid, { status: 'ok', size: payload.length });
            }
          }
          // NOTE: When skipContentSecretScan is true ('off'), NEVER write 'ok' to scannedCleanBlobCache
          // so switching back to 'strict' immediately re-scans the uncached blob OID.
          assertBudget(1, payload.length, item.relPath);
          includedCleanEntries.push({
            relPath: item.relPath,
            mode: item.mode,
            oid: item.oid,
            size: payload.length,
          });
        },
      });
    }

    // 3. Process dirty / modified / staged / untracked / deleted status entries anchored at absTopLevel
    const regularDirtyCandidates = [];
    for (const [cleanRel, info] of candidates.entries()) {
      if (
        !cleanRel ||
        cleanRel !== cleanRel.trim() ||
        CONTROL_CHAR_RE.test(cleanRel) ||
        cleanRel.split('/').some((s) => !s || s === '.' || s === '..')
      ) {
        recordExcluded(cleanRel || '<invalid>', 'invalid_path');
        continue;
      }
      const excl = isExcludedSensitiveOrLockPath(cleanRel);
      if (excl.excluded) {
        recordExcluded(cleanRel, excl.reason);
        continue;
      }
      if (mirrorIgnoreMatcher && mirrorIgnoreMatcher(cleanRel)) {
        recordExcluded(cleanRel, 'excluded_by_mirror_ignore');
        continue;
      }
      const absCand = join(absTopLevel, ...cleanRel.split('/'));
      const lst = safeLstat(absCand);
      if (!lst) {
        if (info.x !== '?') {
          recordDeleted(cleanRel);
        }
        continue;
      }
      if (lst.isSymbolicLink()) {
        recordExcluded(cleanRel, 'symlink');
        continue;
      }
      if (lst.isDirectory()) {
        recordExcluded(cleanRel, 'directory_or_submodule');
        continue;
      }
      if (!lst.isFile()) {
        recordExcluded(cleanRel, 'non_regular');
        continue;
      }
      const checked = resolveSafeFileWithinRoot(absTopLevel, cleanRel);
      if (checked.relPath !== cleanRel) {
        recordExcluded(cleanRel, 'invalid_path');
        continue;
      }
      if (isFileBinaryHead(checked.absPath)) {
        recordExcluded(checked.relPath, 'binary');
        continue;
      }
      if (checked.size > maxTextScanBudget) {
        throw makePackerError(
          `Dirty file "${checked.relPath}" (${checked.size} bytes) exceeds remote_mirror maxBundleBytes scan budget (${maxBundleBytes} bytes).`,
          400,
          'claude_ssh_bundle_too_large',
          { actualBytes: checked.size, maxBundleBytes },
        );
      }
      const buf = readFileSync(checked.absPath);
      if (isBinaryBuffer(buf)) {
        recordExcluded(checked.relPath, 'binary');
        continue;
      }
      if (!skipContentSecretScan) {
        const scan = scanTextForHardcodedSecrets(buf.toString('utf8'), { filePath: checked.relPath });
        if (secretScanExemptSet.has(checked.relPath)) {
          recordSecretScanExemption(checked.relPath, scan.findings);
        } else {
          throwIfSecretFindings(scan.findings);
        }
      }
      assertBudget(1, buf.length, checked.relPath);
      estimatedDirtyBytes += buf.length;
      regularDirtyCandidates.push({
        relPath: checked.relPath,
        absPath: checked.absPath,
        byteSize: buf.length,
        isPosixExec: process.platform !== 'win32' && (lst.mode & 0o111) !== 0,
        ...(readDirtyBuffers ? { buf } : {}),
      });
    }

    const headExecSet =
      process.platform === 'win32' && regularDirtyCandidates.length > 0
        ? await queryHeadExecutableModes(
            absTopLevel,
            regularDirtyCandidates.map((c) => c.relPath),
            ctx.headOid,
            { execFileFn },
          )
        : new Set();

    for (const item of regularDirtyCandidates) {
      const mode = item.isPosixExec || headExecSet.has(item.relPath) ? '100755' : '100644';
      includedDirtyFiles.push(item.relPath);
      includedDirtyEntries.push({
        relPath: item.relPath,
        absPath: item.absPath,
        byteSize: item.byteSize,
        mode,
        ...(item.buf ? { buf: item.buf } : {}),
      });
    }
  } catch (err) {
    throw attachFilterTelemetry(err);
  }

  return {
    includedCleanEntries,
    includedDirtyEntries,
    includedFiles: includedDirtyFiles,
    deletedFiles,
    excludedFiles,
    excludedByMirrorIgnoreCount,
    mirrorIgnoreRuleCount,
    mirrorExcludePatterns: filterCfg.settingsUnion,
    secretScanExemptPaths: filterCfg.validExemptPaths,
    secretScanExemptedFiles,
    hasSecretScanExemptions: secretScanExemptedFiles.length > 0,
    contentSecretScanDisabled: skipContentSecretScan,
    treeFileCount: includedCleanEntries.length + includedDirtyEntries.length,
    estimatedDirtyBytes,
    estimatedTreeBytes: totalTextBytes,
  };
}

function resolveLocalCacheBareDir(repoHash, localMirrorCacheDir = '') {
  const cleanCustom = String(localMirrorCacheDir || '').trim();
  const baseDir = cleanCustom ? resolve(cleanCustom) : join(getStateDir(), 'mirror-cache');
  return join(baseDir, `${repoHash}.git`);
}

function buildLocalCacheEmptyHome(localCacheBareDir) {
  const emptyHome = join(dirname(localCacheBareDir), '.git-empty-home');
  ensurePrivateDirSync(emptyHome);
  return emptyHome;
}

function resolveLocalCacheBareDirIfSafe(repoHash, localMirrorCacheDir = '') {
  const cleanCustom = String(localMirrorCacheDir || '').trim();
  if (cleanCustom) {
    return resolveLocalCacheBareDir(repoHash, cleanCustom);
  }
  if (
    isForbiddenHostStateDirGuardActive() &&
    !process.env.ANTIGRAVITY_APP_DATA_DIR &&
    !process.env.ANTIGRAVITY_GEMINI_DIR
  ) {
    return '';
  }
  return resolveLocalCacheBareDir(repoHash, '');
}

async function initIsolatedLocalBareRepo(localCacheBareDir, sourceObjectsDir, cwd, execFileFn) {
  ensurePrivateDirSync(dirname(localCacheBareDir));
  ensurePrivateDirSync(localCacheBareDir);
  const emptyHome = buildLocalCacheEmptyHome(localCacheBareDir);
  const initEnv = buildIsolatedGitEnv(process.env, { isolatedHomeDir: emptyHome });
  await runGitAsync(
    ['init', '--bare', '--template=', '--object-format=sha1', localCacheBareDir],
    cwd,
    { env: initEnv, execFileFn },
  );
  const hooksDir = join(localCacheBareDir, 'hooks');
  ensurePrivateDirSync(hooksDir);
  const bareEnv = buildIsolatedGitEnv(process.env, {
    gitDir: localCacheBareDir,
    isolatedHomeDir: emptyHome,
  });
  await runGitAsync(['config', 'core.sharedRepository', '0600'], cwd, {
    env: bareEnv,
    execFileFn,
  });
  await runGitAsync(['config', 'gc.auto', '0'], cwd, {
    env: bareEnv,
    execFileFn,
  }).catch(() => {});
  await runGitAsync(['config', 'core.hooksPath', hooksDir], cwd, {
    env: bareEnv,
    execFileFn,
  }).catch(() => {});
  if (sourceObjectsDir) {
    writeAlternatesAtomic(join(localCacheBareDir, 'objects'), [sourceObjectsDir]);
  }
}

function quarantineCorruptLocalCache(localCacheBareDir) {
  if (!localCacheBareDir || !existsSync(localCacheBareDir)) return;
  const corruptPath = `${localCacheBareDir}.corrupt-${Date.now()}-${randomBytes(4).toString('hex')}`;
  try {
    renameSync(localCacheBareDir, corruptPath);
  } catch {
    removeDirWithRetries(localCacheBareDir);
    return;
  }
  removeDirWithRetries(corruptPath);
}

/**
 * Prepares isolated temp git objects + filtered Merkle tree WITHOUT touching user `.git/`.
 */
async function buildFilteredTempTreeWorkspace({
  ctx,
  treeData,
  localCacheBareDir = '',
  execFileFn = execFile,
} = {}) {
  let tempWorkDir = '';
  try {
    tempWorkDir = mkdtempSync(join(tmpdir(), 'apt-claude-mirror-'));
    const tempGitDir = join(tempWorkDir, 'git');
    const tempObjectsDir = join(tempGitDir, 'objects');
    const tempIndexFile = join(tempWorkDir, 'index');

    ensurePrivateDirSync(join(tempObjectsDir, 'info'));
    ensurePrivateDirSync(join(tempObjectsDir, 'pack'));
    ensurePrivateDirSync(join(tempGitDir, 'refs', 'apt'));
    writeFileSync(join(tempGitDir, 'HEAD'), 'ref: refs/apt/snapshot\n', 'utf8');

    const alternateLines = [ctx.sourceObjectsDir];
    const cacheObjectsDir = localCacheBareDir ? join(localCacheBareDir, 'objects') : '';
    if (cacheObjectsDir && existsSync(cacheObjectsDir)) {
      alternateLines.push(cacheObjectsDir);
    }
    writeAlternatesAtomic(tempObjectsDir, alternateLines);

    const isoEnv = buildIsolatedGitEnv(process.env, {
      gitDir: tempGitDir,
      objectDir: tempObjectsDir,
      indexFile: tempIndexFile,
    });

    // Hash dirty buffers strictly from memory (zero TOCTOU after secret scan)
    const BATCH_CONCURRENCY = 4;
    for (let i = 0; i < treeData.includedDirtyEntries.length; i += BATCH_CONCURRENCY) {
      const chunk = treeData.includedDirtyEntries.slice(i, i + BATCH_CONCURRENCY);
      const settled = await Promise.allSettled(
        chunk.map(async (entry) => {
          const oid = await runGitAsync(['hash-object', '-w', '--stdin'], ctx.absTopLevel, {
            env: isoEnv,
            input: entry.buf,
            execFileFn,
          });
          entry.blobOid = oid.trim().toLowerCase();
        }),
      );
      const rejected = settled.find((r) => r.status === 'rejected');
      if (rejected) throw rejected.reason;
    }

    const indexLines = [];
    for (const cleanItem of treeData.includedCleanEntries) {
      indexLines.push(`${cleanItem.mode} ${cleanItem.oid}\t${cleanItem.relPath}`);
    }
    for (const dirtyItem of treeData.includedDirtyEntries) {
      indexLines.push(`${dirtyItem.mode} ${dirtyItem.blobOid}\t${dirtyItem.relPath}`);
    }
    if (indexLines.length > 0) {
      const batchInput = `${indexLines.join('\0')}\0`;
      await runGitAsync(['update-index', '-z', '--index-info'], ctx.absTopLevel, {
        env: isoEnv,
        input: batchInput,
        execFileFn,
      });
    } else {
      await runGitAsync(['read-tree', '--empty'], ctx.absTopLevel, {
        env: isoEnv,
        execFileFn,
      });
    }

    const treeOid = (
      await runGitAsync(['write-tree'], ctx.absTopLevel, {
        env: isoEnv,
        execFileFn,
      })
    )
      .trim()
      .toLowerCase();
    if (!CLAUDE_SSH_MIRROR_OID_RE.test(treeOid)) {
      throw makePackerError('Failed to build filtered mirror tree OID.');
    }

    return {
      tempWorkDir,
      tempGitDir,
      tempObjectsDir,
      isoEnv,
      treeOid,
      cleanup: () => removeDirWithRetries(tempWorkDir),
    };
  } catch (err) {
    removeDirWithRetries(tempWorkDir);
    throw err;
  }
}

async function querySanitizedLocalCommits({
  localCacheBareDir,
  candidateOids = [],
  absTopLevel,
  execFileFn = execFile,
} = {}) {
  const sanitizedMap = new Map(); // commitOid -> { commitOid, treeOid, parentOids }
  const internalParentOids = new Set(); // commits that already have at least one child in refs/apt/*
  if (!localCacheBareDir || !existsSync(join(localCacheBareDir, 'objects'))) {
    return { commits: sanitizedMap, internalParentOids };
  }
  const candSet = new Set(
    candidateOids
      .map((o) => String(o || '').trim().toLowerCase())
      .filter((o) => CLAUDE_SSH_MIRROR_OID_RE.test(o)),
  );
  if (candSet.size === 0) return { commits: sanitizedMap, internalParentOids };

  const emptyHome = buildLocalCacheEmptyHome(localCacheBareDir);
  const bareEnv = buildIsolatedGitEnv(process.env, {
    gitDir: localCacheBareDir,
    isolatedHomeDir: emptyHome,
  });
  try {
    // Only commits reachable under APT's own sanitized `refs/apt/` namespace are accepted
    const rawLog = await runGitAsync(
      ['log', '--glob=refs/apt', '--max-count=96', '--format=%H %T %P'],
      absTopLevel,
      { env: bareEnv, execFileFn },
    );
    for (const line of rawLog.split(/\r?\n/)) {
      const parts = line.trim().toLowerCase().split(/\s+/);
      if (parts.length < 2) continue;
      const [cOid, tOid, ...parentParts] = parts;
      const validParents = parentParts.filter((p) => CLAUDE_SSH_MIRROR_OID_RE.test(p));
      for (const pOid of validParents) {
        internalParentOids.add(pOid);
      }
      if (
        candSet.has(cOid) &&
        CLAUDE_SSH_MIRROR_OID_RE.test(cOid) &&
        CLAUDE_SSH_MIRROR_OID_RE.test(tOid) &&
        !sanitizedMap.has(cOid)
      ) {
        sanitizedMap.set(cOid, { commitOid: cOid, treeOid: tOid, parentOids: validParents });
      }
    }
  } catch {
    return { commits: new Map(), internalParentOids: new Set() };
  }
  return { commits: sanitizedMap, internalParentOids };
}

async function querySnapshotChainDepth({
  localCacheBareDir,
  commitOid,
  absTopLevel,
  execFileFn = execFile,
} = {}) {
  if (!localCacheBareDir || !commitOid || !existsSync(join(localCacheBareDir, 'objects'))) {
    return 0;
  }
  const bareEnv = buildIsolatedGitEnv(process.env, {
    gitDir: localCacheBareDir,
    isolatedHomeDir: buildLocalCacheEmptyHome(localCacheBareDir),
  });
  try {
    const out = await runGitAsync(['rev-list', '--count', commitOid], absTopLevel, {
      env: bareEnv,
      execFileFn,
    });
    const count = Number(out.trim());
    return Number.isFinite(count) && count >= 0 ? count : CLAUDE_SSH_MIRROR_MAX_CHAIN_DEPTH;
  } catch {
    return CLAUDE_SSH_MIRROR_MAX_CHAIN_DEPTH;
  }
}

async function verifyBasisObjectReadableInTempTree({
  basisOid,
  tempTree,
  ctx,
  localCacheBareDir,
  execFileFn = execFile,
} = {}) {
  if (!basisOid) return false;
  const alternateLines = [ctx.sourceObjectsDir];
  const cacheObjectsDir = localCacheBareDir ? join(localCacheBareDir, 'objects') : '';
  if (cacheObjectsDir && existsSync(cacheObjectsDir)) {
    alternateLines.push(cacheObjectsDir);
  }
  writeAlternatesAtomic(tempTree.tempObjectsDir, alternateLines);
  try {
    await runGitAsync(['cat-file', '-e', `${basisOid}^{commit}`], ctx.absTopLevel, {
      env: tempTree.isoEnv,
      execFileFn,
    });
    return true;
  } catch {
    return false;
  }
}

async function synthesizeAndBundleSnapshot({
  ctx,
  tempTree,
  localCacheBareDir,
  remoteKnownRefs = [],
  remoteCurOid = '',
  maxBundleBytes = CLAUDE_SSH_DEFAULTS.maxBundleBytes,
  maxChainDepth = CLAUDE_SSH_MIRROR_MAX_CHAIN_DEPTH,
  forceFull = false,
  execFileFn = execFile,
} = {}) {
  const validCandidates = [];
  const seenRefs = new Set();
  if (!forceFull && Array.isArray(remoteKnownRefs)) {
    for (const r of remoteKnownRefs) {
      const clean = String(r || '').trim().toLowerCase();
      if (!CLAUDE_SSH_MIRROR_OID_RE.test(clean) || seenRefs.has(clean)) continue;
      seenRefs.add(clean);
      validCandidates.push(clean);
      if (validCandidates.length >= CLAUDE_SSH_MIRROR_MAX_REFS) break;
    }
  }

  const { commits: sanitizedRemoteCommits, internalParentOids } =
    validCandidates.length > 0
      ? await querySanitizedLocalCommits({
          localCacheBareDir,
          candidateOids: validCandidates,
          absTopLevel: ctx.absTopLevel,
          execFileFn,
        })
      : { commits: new Map(), internalParentOids: new Set() };

  // Reuse remote commit directly if an identical filtered tree already exists on remote
  if (!forceFull) {
    for (const candOid of validCandidates) {
      const match = sanitizedRemoteCommits.get(candOid);
      if (match && match.treeOid === tempTree.treeOid) {
        const readable = await verifyBasisObjectReadableInTempTree({
          basisOid: candOid,
          tempTree,
          ctx,
          localCacheBareDir,
          execFileFn,
        });
        if (!readable) continue;
        writeFileSync(join(tempTree.tempGitDir, 'refs', 'apt', 'snapshot'), `${candOid}\n`, 'utf8');
        return {
          snapshotOid: candOid,
          bundleBuffer: null,
          bundleBytes: 0,
          incremental: false,
          basisCount: 0,
          reusedRemoteCommit: true,
        };
      }
    }
  }

  // Pick newest sanitized remote tip commit within depth budget and verified readable in tempTree.
  // Never fall back onto internal ancestors (`internalParentOids`) or continue a saturated thread chain.
  const depthLimit =
    Number.isInteger(Number(maxChainDepth)) && Number(maxChainDepth) >= 1
      ? Number(maxChainDepth)
      : CLAUDE_SSH_MIRROR_MAX_CHAIN_DEPTH;
  let forceOrphanForDepthCap = false;
  const cleanRemoteCurOid = String(remoteCurOid || '').trim().toLowerCase();
  if (!forceFull && cleanRemoteCurOid && sanitizedRemoteCommits.has(cleanRemoteCurOid)) {
    const curDepth = await querySnapshotChainDepth({
      localCacheBareDir,
      commitOid: cleanRemoteCurOid,
      absTopLevel: ctx.absTopLevel,
      execFileFn,
    });
    if (curDepth >= depthLimit) {
      forceOrphanForDepthCap = true;
    }
  }
  let basisOid = '';
  if (!forceFull && !forceOrphanForDepthCap) {
    for (const candOid of validCandidates) {
      if (!sanitizedRemoteCommits.has(candOid)) continue;
      if (internalParentOids.has(candOid)) continue;
      const depth = await querySnapshotChainDepth({
        localCacheBareDir,
        commitOid: candOid,
        absTopLevel: ctx.absTopLevel,
        execFileFn,
      });
      if (depth >= depthLimit) {
        continue;
      }
      const readable = await verifyBasisObjectReadableInTempTree({
        basisOid: candOid,
        tempTree,
        ctx,
        localCacheBareDir,
        execFileFn,
      });
      if (readable) {
        basisOid = candOid;
        break;
      }
    }
  }

  const commitEnv = {
    ...tempTree.isoEnv,
    GIT_AUTHOR_NAME: 'APT Mirror',
    GIT_AUTHOR_EMAIL: 'apt-mirror@local',
    GIT_COMMITTER_NAME: 'APT Mirror',
    GIT_COMMITTER_EMAIL: 'apt-mirror@local',
    GIT_AUTHOR_DATE: ctx.headCommitDate || '1970-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: ctx.headCommitDate || '1970-01-01T00:00:00Z',
  };
  const commitArgs = ['commit-tree', tempTree.treeOid];
  if (basisOid) {
    commitArgs.push('-p', basisOid);
  }
  commitArgs.push('-m', 'APT remote_mirror filtered snapshot');
  const snapshotOid = (
    await runGitAsync(commitArgs, ctx.absTopLevel, {
      env: commitEnv,
      execFileFn,
    })
  )
    .trim()
    .toLowerCase();
  if (!CLAUDE_SSH_MIRROR_OID_RE.test(snapshotOid)) {
    throw makePackerError('Failed to synthesize valid filtered Git snapshot commit OID.');
  }
  writeFileSync(join(tempTree.tempGitDir, 'refs', 'apt', 'snapshot'), `${snapshotOid}\n`, 'utf8');

  const bundlePath = join(
    tempTree.tempWorkDir,
    forceFull || !basisOid ? `full-${Date.now()}.bundle` : `inc-${Date.now()}.bundle`,
  );
  const bundleArgs = ['bundle', 'create', bundlePath, 'refs/apt/snapshot'];
  if (basisOid) {
    bundleArgs.push(`^${basisOid}`);
  }
  await runGitAsync(bundleArgs, ctx.absTopLevel, {
    env: tempTree.isoEnv,
    timeoutMs: 60_000,
    execFileFn,
  });

  const bundleBuffer = readFileSync(bundlePath);
  const actualBytes = bundleBuffer.length;
  if (actualBytes > maxBundleBytes) {
    throw makePackerError(
      `Git mirror bundle (${actualBytes} bytes) exceeds maxBundleBytes limit (${maxBundleBytes} bytes). Increase maxBundleBytes or reduce repository/dirty size.`,
      400,
      'claude_ssh_bundle_too_large',
      {
        actualBytes,
        maxBundleBytes,
        incremental: Boolean(basisOid),
      },
    );
  }

  return {
    snapshotOid,
    bundleBuffer,
    bundleBytes: actualBytes,
    incremental: Boolean(basisOid),
    basisCount: basisOid ? 1 : 0,
    reusedRemoteCommit: false,
  };
}

async function writeLocalCacheEntryOnce({
  ctx,
  localCacheBareDir,
  tempTree,
  safeName,
  snapshotOid,
  execFileFn = execFile,
} = {}) {
  ensurePrivateDirSync(dirname(localCacheBareDir));
  const emptyHome = buildLocalCacheEmptyHome(localCacheBareDir);
  if (!existsSync(join(localCacheBareDir, 'objects'))) {
    if (existsSync(localCacheBareDir)) {
      quarantineCorruptLocalCache(localCacheBareDir);
    }
    await initIsolatedLocalBareRepo(localCacheBareDir, ctx.sourceObjectsDir, ctx.absTopLevel, execFileFn);
  } else {
    ensurePrivateDirSync(localCacheBareDir);
    writeAlternatesAtomic(join(localCacheBareDir, 'objects'), [ctx.sourceObjectsDir]);
  }
  const bareEnv = buildIsolatedGitEnv(process.env, {
    gitDir: localCacheBareDir,
    isolatedHomeDir: emptyHome,
  });
  await runGitAsync(
    ['fetch', '--no-tags', tempTree.tempGitDir, `+refs/apt/snapshot:refs/apt/threads/${safeName}`],
    ctx.absTopLevel,
    { env: bareEnv, execFileFn },
  );
  await runGitAsync(
    ['update-ref', `refs/apt/threads/${safeName}`, snapshotOid],
    ctx.absTopLevel,
    { env: bareEnv, execFileFn },
  ).catch(() => {});
}

async function persistSnapshotToLocalCache({
  ctx,
  localCacheBareDir,
  tempTree,
  safeName,
  snapshotOid,
  execFileFn = execFile,
} = {}) {
  if (!localCacheBareDir) return;
  try {
    await runWithInProcessMirrorQueue(`local-cache:${ctx.repoHash}`, async () => {
      await withLocalCacheFileLock(ctx.repoHash, localCacheBareDir, async () => {
        try {
          await writeLocalCacheEntryOnce({
            ctx,
            localCacheBareDir,
            tempTree,
            safeName,
            snapshotOid,
            execFileFn,
          });
        } catch {
          quarantineCorruptLocalCache(localCacheBareDir);
          await initIsolatedLocalBareRepo(
            localCacheBareDir,
            ctx.sourceObjectsDir,
            ctx.absTopLevel,
            execFileFn,
          );
          await writeLocalCacheEntryOnce({
            ctx,
            localCacheBareDir,
            tempTree,
            safeName,
            snapshotOid,
            execFileFn,
          });
        }
      });
    });
  } catch (cacheErr) {
    const safeWarn = redactPotentialSecrets(cacheErr?.message || 'local mirror cache update failed').slice(0, 240);
    process.stderr.write(`[apt remote_mirror] warning: local cache persist skipped (${safeWarn})\n`);
  }
}

async function cleanupLocalCacheRefAndRepack({
  repoHash,
  safeName,
  localMirrorCacheDir = '',
  execFileFn = execFile,
} = {}) {
  const localCacheBareDir = resolveLocalCacheBareDirIfSafe(repoHash, localMirrorCacheDir);
  if (!localCacheBareDir || !existsSync(join(localCacheBareDir, 'objects'))) {
    return;
  }
  try {
    await runWithInProcessMirrorQueue(`local-cache:${repoHash}`, async () => {
      await withLocalCacheFileLock(repoHash, localCacheBareDir, async () => {
        const emptyHome = buildLocalCacheEmptyHome(localCacheBareDir);
        const bareEnv = buildIsolatedGitEnv(process.env, {
          gitDir: localCacheBareDir,
          isolatedHomeDir: emptyHome,
        });
        await runGitAsync(
          ['update-ref', '-d', `refs/apt/threads/${safeName}`],
          localCacheBareDir,
          { env: bareEnv, execFileFn },
        ).catch(() => {});
        await runGitAsync(['repack', '-Ad', '-l'], localCacheBareDir, {
          env: bareEnv,
          execFileFn,
        }).catch(() => {});
        await runGitAsync(['prune', '--expire=now'], localCacheBareDir, {
          env: bareEnv,
          execFileFn,
        }).catch(() => {});
      });
    });
  } catch {
    // Best-effort local cache compaction; never fails archive cleanup
  }
}

function buildRemoteGitPrelude() {
  return ['umask 077', 'LC_ALL=C', 'export LC_ALL'];
}

function buildRemoteGitHelperBlock() {
  return [
    'GIT_SAFE_HOME="$MIRROR_ROOT/.git-safe-home"',
    'mkdir -p "$GIT_SAFE_HOME" || exit 71',
    'chmod 700 "$GIT_SAFE_HOME" 2>/dev/null || true',
    'rgit() { ( HOME="$GIT_SAFE_HOME"; XDG_CONFIG_HOME="$GIT_SAFE_HOME"; GIT_CONFIG_NOSYSTEM=1; GIT_CONFIG_GLOBAL=/dev/null; GIT_LFS_SKIP_SMUDGE=1; GIT_TERMINAL_PROMPT=0; export HOME XDG_CONFIG_HOME GIT_CONFIG_NOSYSTEM GIT_CONFIG_GLOBAL GIT_LFS_SKIP_SMUDGE GIT_TERMINAL_PROMPT; exec git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.untrackedCache=false -c gc.auto=0 -c maintenance.auto=false "$@" 9>&-; ); }',
  ];
}

function buildRemoteRepoLockAndTrapParts({ repoHash, restoreSwap = false } = {}) {
  const lockTokenQuoted = shellQuotePosix(randomBytes(8).toString('hex'));
  const restoreSegment = restoreSwap
    ? 'if [ -n "$OLD_DIR" ] && [ -d "$OLD_DIR" ] && [ ! -e "$SNAP_DIR" ]; then mv "$OLD_DIR" "$SNAP_DIR" 2>/dev/null || true; fi; '
    : '';
  const unlockSegment =
    'if [ "$OWNED_MKDIR_LOCK" = "1" ] && [ -f "$LOCK_TOK_FILE" ]; then CUR_LOCK_TOK=$(cat "$LOCK_TOK_FILE" 2>/dev/null || true); if [ "$CUR_LOCK_TOK" = "$LOCK_TOKEN" ]; then rm -f "$LOCK_TOK_FILE" 2>/dev/null || true; rmdir "$LOCK_DIR" 2>/dev/null || true; fi; fi;';
  const body =
    `${restoreSegment}` +
    'if [ -n "$TMP_BUNDLE" ]; then rm -f "$TMP_BUNDLE" 2>/dev/null || true; fi; ' +
    'if [ -n "$TMP_IDX" ]; then rm -f "$TMP_IDX" 2>/dev/null || true; fi; ' +
    'if [ -n "$STAGE_DIR" ]; then rm -rf "$STAGE_DIR" 2>/dev/null || true; fi; ' +
    'if [ -n "$TRASH_DIR" ]; then rm -rf "$TRASH_DIR" 2>/dev/null || true; fi; ' +
    unlockSegment;

  return [
    `LOCK_FILE="$MIRROR_ROOT/.lock-${repoHash}"`,
    `LOCK_DIR="$MIRROR_ROOT/.lockdir-${repoHash}"`,
    'LOCK_TOK_FILE="$LOCK_DIR/token"',
    `LOCK_TOKEN=${lockTokenQuoted}`,
    'OWNED_MKDIR_LOCK=0',
    `cleanup_mirror() { rc=$?; ${body} return "$rc"; }`,
    `on_sig_mirror() { trap - EXIT HUP INT TERM; rc=130; ${body} exit "$rc"; }`,
    "trap 'cleanup_mirror' EXIT",
    "trap 'on_sig_mirror' HUP INT TERM",
    'if command -v flock >/dev/null 2>&1; then exec 9>"$LOCK_FILE" || exit 73; LOCK_TRY=0; while ! flock -n 9 2>/dev/null; do LOCK_TRY=$((LOCK_TRY + 1)); if [ "$LOCK_TRY" -ge 30 ]; then exit 73; fi; sleep 1; done; else LOCK_TRY=0; while ! mkdir "$LOCK_DIR" 2>/dev/null; do if [ -n "$(find "$LOCK_DIR" -prune -mmin +2 2>/dev/null)" ]; then rm -f "$LOCK_TOK_FILE" 2>/dev/null || true; rmdir "$LOCK_DIR" 2>/dev/null || true; fi; LOCK_TRY=$((LOCK_TRY + 1)); if [ "$LOCK_TRY" -ge 30 ]; then exit 73; fi; sleep 1; done; printf "%s\\n" "$LOCK_TOKEN" > "$LOCK_TOK_FILE" 2>/dev/null || { rmdir "$LOCK_DIR" 2>/dev/null || true; exit 73; }; OWNED_MKDIR_LOCK=1; fi',
    'for stale_g in "$SNAP_REPO_DIR"/.trash-* "$SNAP_REPO_DIR"/.stage-* "$SNAP_REPO_DIR"/.old-*; do [ -e "$stale_g" ] || [ -L "$stale_g" ] || continue; rm -rf "$stale_g" 2>/dev/null || true; done',
  ];
}

export function buildMirrorQueryRemoteCommand({
  mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot,
  repoHash,
  safeName,
  snapshotOid = '',
} = {}) {
  const cleanMirrorRoot = validateClaudeSshMirrorRoot(mirrorRoot, { required: true });
  if (!CLAUDE_SSH_MIRROR_REPO_HASH_RE.test(String(repoHash || ''))) {
    throw makePackerError(`Invalid mirror repoHash "${String(repoHash || '')}".`);
  }
  if (!CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(String(safeName || ''))) {
    throw makePackerError(`Invalid mirror snapshot name "${String(safeName || '')}".`);
  }
  const cleanSnapOid = String(snapshotOid || '').trim().toLowerCase();
  if (cleanSnapOid && !CLAUDE_SSH_MIRROR_OID_RE.test(cleanSnapOid)) {
    throw makePackerError(`Invalid mirror snapshotOid "${cleanSnapOid}".`);
  }
  const mirrorExpr = formatPosixPathExpr(cleanMirrorRoot);
  const bareRefExpr = shellQuotePosix(`refs/apt/threads/${safeName}`);

  const scriptParts = [
    ...buildRemoteGitPrelude(),
    `MIRROR_RAW=${mirrorExpr}`,
    'mkdir -p "$MIRROR_RAW" || exit 71',
    'chmod 700 "$MIRROR_RAW" 2>/dev/null || true',
    'MIRROR_ROOT=$(cd "$MIRROR_RAW" && pwd -P) || exit 71',
    ...buildRemoteGitHelperBlock(),
    `BARE_DIR="$MIRROR_ROOT/${repoHash}.git"`,
    'SNAP_BASE="$MIRROR_ROOT/snapshots"',
    `SNAP_REPO_DIR="$SNAP_BASE/${repoHash}"`,
    `SNAP_DIR="$SNAP_REPO_DIR/${safeName}"`,
    'META_DIR="$SNAP_REPO_DIR/.meta"',
    `META_FILE="$META_DIR/${safeName}.oid"`,
    'mkdir -p "$SNAP_BASE" "$SNAP_REPO_DIR" "$META_DIR" || exit 71',
    'chmod 700 "$SNAP_BASE" "$SNAP_REPO_DIR" "$META_DIR" 2>/dev/null || true',
    'printf "PT_MIRROR_ROOT=%s\\n" "$MIRROR_ROOT"',
    'printf "PT_MIRROR_WORK_DIR=%s\\n" "$SNAP_DIR"',
    'if command -v git >/dev/null 2>&1; then printf "PT_MIRROR_GIT=1\\n"; else printf "PT_MIRROR_GIT=0\\n"; exit 127; fi',
    'if [ -d "$BARE_DIR/objects" ]; then printf "PT_MIRROR_BARE=1\\n"; ' +
      `rgit --git-dir="$BARE_DIR" for-each-ref --sort=-committerdate --count=16 --format="PT_MIRROR_REF=%(objectname)" "refs/apt/" 2>/dev/null || true; ` +
      `rgit --git-dir="$BARE_DIR" log --all --max-count=${CLAUDE_SSH_MIRROR_MAX_REFS} --format="PT_MIRROR_REF=%H" 2>/dev/null || true; ` +
      (cleanSnapOid
        ? `if rgit --git-dir="$BARE_DIR" cat-file -e "${cleanSnapOid}^{commit}" 2>/dev/null; then printf "PT_MIRROR_HAS_SNAP=1\\n"; else printf "PT_MIRROR_HAS_SNAP=0\\n"; fi; `
        : '') +
      'else printf "PT_MIRROR_BARE=0\\n"; ' +
      (cleanSnapOid ? 'printf "PT_MIRROR_HAS_SNAP=0\\n"; ' : '') +
      'fi',
    'CUR_OID=""',
    'if [ -d "$SNAP_DIR" ] && [ -f "$META_FILE" ]; then CUR_OID=$(cat "$META_FILE" 2>/dev/null | tr -d " \\r\\n"); fi',
    'printf "PT_MIRROR_CUR_OID=%s\\n" "$CUR_OID"',
    'if [ -d "$SNAP_DIR" ]; then printf "PT_MIRROR_SNAP_DIR=1\\n"; else printf "PT_MIRROR_SNAP_DIR=0\\n"; fi',
    'if [ -n "$CUR_OID" ] && [ -d "$BARE_DIR/objects" ] && rgit --git-dir="$BARE_DIR" cat-file -e "$CUR_OID^{commit}" 2>/dev/null; then printf "PT_MIRROR_CUR_EXISTS=1\\n"; else printf "PT_MIRROR_CUR_EXISTS=0\\n"; fi',
    ...(cleanSnapOid
      ? [
          `if [ "$CUR_OID" = ${shellQuotePosix(cleanSnapOid)} ] && [ -d "$SNAP_DIR" ]; then printf "PT_MIRROR_SNAP_MATCH=1\\n"; else printf "PT_MIRROR_SNAP_MATCH=0\\n"; fi`,
        ]
      : []),
    `printf "PT_MIRROR_REF_SPEC=%s\\n" ${bareRefExpr}`,
  ];
  return wrapPosixShCommand(scriptParts.join('; '));
}

export function buildMirrorApplyRemoteCommand({
  mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot,
  repoHash,
  safeName,
  snapshotOid,
  hasBundle = true,
  skipCheckout = false,
  snapshotTtlHours = CLAUDE_SSH_DEFAULTS.snapshotTtlHours,
  maxSnapshots = CLAUDE_SSH_DEFAULTS.maxSnapshots,
  skipSafeNames = [],
} = {}) {
  const cleanMirrorRoot = validateClaudeSshMirrorRoot(mirrorRoot, { required: true });
  if (!CLAUDE_SSH_MIRROR_REPO_HASH_RE.test(String(repoHash || ''))) {
    throw makePackerError(`Invalid mirror repoHash "${String(repoHash || '')}".`);
  }
  if (!CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(String(safeName || ''))) {
    throw makePackerError(`Invalid mirror snapshot name "${String(safeName || '')}".`);
  }
  if (!CLAUDE_SSH_MIRROR_OID_RE.test(String(snapshotOid || ''))) {
    throw makePackerError(`Invalid mirror snapshotOid "${String(snapshotOid || '')}".`);
  }
  const ttlHours =
    Number.isInteger(Number(snapshotTtlHours)) &&
    Number(snapshotTtlHours) >= CLAUDE_SSH_MIRROR_LIMITS.minSnapshotTtlHours &&
    Number(snapshotTtlHours) <= CLAUDE_SSH_MIRROR_LIMITS.maxSnapshotTtlHours
      ? Number(snapshotTtlHours)
      : CLAUDE_SSH_DEFAULTS.snapshotTtlHours;
  const maxSnaps =
    Number.isInteger(Number(maxSnapshots)) &&
    Number(maxSnapshots) >= CLAUDE_SSH_MIRROR_LIMITS.minMaxSnapshots &&
    Number(maxSnapshots) <= CLAUDE_SSH_MIRROR_LIMITS.maxMaxSnapshots
      ? Number(maxSnapshots)
      : CLAUDE_SSH_DEFAULTS.maxSnapshots;

  const validSkips = new Set([safeName]);
  for (const s of resolveSkipSafeNamesList({ skipSafeNames })) {
    validSkips.add(s);
  }
  const skipListQuoted = shellQuotePosix(` ${[...validSkips].join(' ')} `);
  const mirrorExpr = formatPosixPathExpr(cleanMirrorRoot);
  const oidQuoted = shellQuotePosix(snapshotOid.toLowerCase());
  const ttlMinutes = ttlHours * 60;
  const leaseMinutes = Math.min(120, Math.max(10, ttlMinutes));

  const parts = [
    ...buildRemoteGitPrelude(),
    `MIRROR_RAW=${mirrorExpr}`,
    'mkdir -p "$MIRROR_RAW" || exit 71',
    'chmod 700 "$MIRROR_RAW" 2>/dev/null || true',
    'MIRROR_ROOT=$(cd "$MIRROR_RAW" && pwd -P) || exit 71',
    ...buildRemoteGitHelperBlock(),
    `BARE_DIR="$MIRROR_ROOT/${repoHash}.git"`,
    'SNAP_BASE="$MIRROR_ROOT/snapshots"',
    `SNAP_REPO_DIR="$SNAP_BASE/${repoHash}"`,
    `SNAP_DIR="$SNAP_REPO_DIR/${safeName}"`,
    'META_DIR="$SNAP_REPO_DIR/.meta"',
    `META_FILE="$META_DIR/${safeName}.oid"`,
    `LEASE_FILE="$SNAP_REPO_DIR/.lease-${safeName}"`,
    'mkdir -p "$SNAP_BASE" "$SNAP_REPO_DIR" "$META_DIR" || exit 71',
    'chmod 700 "$SNAP_BASE" "$SNAP_REPO_DIR" "$META_DIR" 2>/dev/null || true',
    'TMP_BUNDLE=""',
    `TMP_IDX="$BARE_DIR/apt-idx-${safeName}.$$"`,
    `STAGE_DIR="$SNAP_REPO_DIR/.stage-${safeName}.$$"`,
    `OLD_DIR="$SNAP_REPO_DIR/.old-${safeName}.$$"`,
    'TRASH_DIR=""',
    ...buildRemoteRepoLockAndTrapParts({ repoHash, restoreSwap: true }),
    'if [ ! -d "$BARE_DIR/objects" ]; then rgit init --bare "$BARE_DIR" >/dev/null || exit 72; fi',
  ];

  if (hasBundle) {
    parts.push(
      `TMP_BUNDLE="$BARE_DIR/apt-bundle-${safeName}.$$.bundle"`,
      'cat > "$TMP_BUNDLE" || exit 74',
      `rgit --git-dir="$BARE_DIR" fetch --no-tags "$TMP_BUNDLE" "+refs/apt/snapshot:refs/apt/threads/${safeName}" 1>&2 || exit 74`,
      'rm -f "$TMP_BUNDLE"',
      'TMP_BUNDLE=""',
    );
  }

  if (!skipCheckout) {
    parts.push(
      `rgit --git-dir="$BARE_DIR" update-ref "refs/apt/threads/${safeName}" ${oidQuoted} 2>/dev/null || true`,
      'rm -rf "$STAGE_DIR" "$OLD_DIR"',
      'mkdir -p "$STAGE_DIR" || exit 76',
      `( GIT_INDEX_FILE="$TMP_IDX"; export GIT_INDEX_FILE; rgit -c core.symlinks=false --git-dir="$BARE_DIR" read-tree ${oidQuoted}; ) || exit 76`,
      '( GIT_INDEX_FILE="$TMP_IDX"; export GIT_INDEX_FILE; rgit -c core.symlinks=false --git-dir="$BARE_DIR" --work-tree="$STAGE_DIR" checkout-index -a -f; ) || exit 76',
      'rm -f "$TMP_IDX"',
      'rm -f "$META_FILE" || exit 77',
      'if [ -e "$SNAP_DIR" ] || [ -L "$SNAP_DIR" ]; then mv "$SNAP_DIR" "$OLD_DIR" || exit 76; fi',
      'if mv "$STAGE_DIR" "$SNAP_DIR"; then rm -rf "$OLD_DIR" 2>/dev/null || true; else if [ -d "$OLD_DIR" ] && [ ! -e "$SNAP_DIR" ]; then mv "$OLD_DIR" "$SNAP_DIR" 2>/dev/null || true; fi; exit 76; fi',
      `printf "%s\\n" ${oidQuoted} > "$META_FILE" || exit 77`,
      '[ -d "$SNAP_DIR" ] || exit 77',
      'chmod 700 "$SNAP_DIR" 2>/dev/null || true',
    );
  } else {
    parts.push(
      '[ -d "$SNAP_DIR" ] || exit 75',
      'CUR_SNAP_META=""',
      'if [ -f "$META_FILE" ]; then CUR_SNAP_META=$(cat "$META_FILE" 2>/dev/null | tr -d " \\r\\n"); fi',
      `[ "$CUR_SNAP_META" = ${oidQuoted} ] || exit 75`,
      'touch -c "$SNAP_DIR" 2>/dev/null || exit 75',
    );
  }

  parts.push(
    'printf "%s\\n" "$$" > "$LEASE_FILE" 2>/dev/null || true',
    'GC_PRUNED=0',
    `for p in "$SNAP_REPO_DIR"/th-*; do [ -d "$p" ] || continue; bname=$(basename "$p"); case "$bname" in *[!A-Za-z0-9._-]*) continue ;; esac; case ${skipListQuoted} in *" $bname "*) continue ;; esac; LEASE_F="$SNAP_REPO_DIR/.lease-$bname"; if [ -e "$LEASE_F" ] && [ -n "$(find "$LEASE_F" -prune -mmin -${leaseMinutes} 2>/dev/null)" ]; then continue; fi; if [ -n "$(find "$p" -prune -mmin +${ttlMinutes} 2>/dev/null)" ]; then rm -f "$META_DIR/$bname.oid" "$LEASE_F" 2>/dev/null || true; GC_TRASH="$SNAP_REPO_DIR/.trash-$bname.$$"; if [ -e "$p" ] || [ -L "$p" ]; then mv "$p" "$GC_TRASH" 2>/dev/null || true; fi; rm -rf "$GC_TRASH" "$p" 2>/dev/null || true; rgit --git-dir="$BARE_DIR" update-ref -d "refs/apt/threads/$bname" 2>/dev/null || true; GC_PRUNED=1; fi; done`,
    `GC_PASS=0; while [ "$GC_PASS" -lt 64 ]; do GC_PASS=$((GC_PASS + 1)); TOTAL=0; OLDEST=""; for p in "$SNAP_REPO_DIR"/th-*; do [ -d "$p" ] || continue; bname=$(basename "$p"); case "$bname" in *[!A-Za-z0-9._-]*) continue ;; esac; TOTAL=$((TOTAL + 1)); case ${skipListQuoted} in *" $bname "*) continue ;; esac; LEASE_F="$SNAP_REPO_DIR/.lease-$bname"; if [ -e "$LEASE_F" ] && [ -n "$(find "$LEASE_F" -prune -mmin -${leaseMinutes} 2>/dev/null)" ]; then continue; fi; if [ -z "$OLDEST" ] || [ -n "$(find "$OLDEST" -prune -newer "$p" 2>/dev/null)" ]; then OLDEST="$p"; fi; done; if [ "$TOTAL" -le ${maxSnaps} ] || [ -z "$OLDEST" ]; then break; fi; OB=$(basename "$OLDEST"); rm -f "$META_DIR/$OB.oid" "$SNAP_REPO_DIR/.lease-$OB" 2>/dev/null || true; GC_TRASH="$SNAP_REPO_DIR/.trash-$OB.$$"; if [ -e "$OLDEST" ] || [ -L "$OLDEST" ]; then mv "$OLDEST" "$GC_TRASH" 2>/dev/null || true; fi; rm -rf "$GC_TRASH" "$OLDEST" 2>/dev/null || true; rgit --git-dir="$BARE_DIR" update-ref -d "refs/apt/threads/$OB" 2>/dev/null || true; GC_PRUNED=1; done`,
    'if [ "$GC_PRUNED" = "1" ]; then rgit --git-dir="$BARE_DIR" repack -Ad >/dev/null 2>&1 || true; rgit --git-dir="$BARE_DIR" prune --expire=now >/dev/null 2>&1 || true; else rgit --git-dir="$BARE_DIR" prune --expire=1.hours.ago >/dev/null 2>&1 || true; fi',
    'printf "PT_MIRROR_WORK_DIR=%s\\n" "$SNAP_DIR"',
    'printf "PT_MIRROR_APPLIED=1\\n"',
  );

  return wrapPosixShCommand(parts.join('; '));
}

export function buildMirrorCleanupRemoteCommand({
  mirrorRoot = '',
  safeName,
  repoHash = '',
} = {}) {
  const cleanMirrorRoot = validateClaudeSshMirrorRoot(mirrorRoot, { required: true });
  if (!CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(String(safeName || ''))) {
    throw makePackerError(`Invalid mirror snapshot name "${String(safeName || '')}".`);
  }
  const cleanRepoHash = String(repoHash || '').trim().toLowerCase();
  if (!CLAUDE_SSH_MIRROR_REPO_HASH_RE.test(cleanRepoHash)) {
    throw makePackerError(`Invalid mirror repoHash "${cleanRepoHash}".`);
  }
  const mirrorExpr = formatPosixPathExpr(cleanMirrorRoot);

  const parts = [
    ...buildRemoteGitPrelude(),
    `MIRROR_RAW=${mirrorExpr}`,
    'if [ ! -d "$MIRROR_RAW" ]; then printf "PT_MIRROR_CLEAN=missing_root\\n"; exit 0; fi',
    'MIRROR_ROOT=$(cd "$MIRROR_RAW" && pwd -P) || exit 1',
    ...buildRemoteGitHelperBlock(),
    `BARE_DIR="$MIRROR_ROOT/${cleanRepoHash}.git"`,
    `SNAP_REPO_DIR="$MIRROR_ROOT/snapshots/${cleanRepoHash}"`,
    `SNAP_DIR="$SNAP_REPO_DIR/${safeName}"`,
    'META_DIR="$SNAP_REPO_DIR/.meta"',
    `META_FILE="$META_DIR/${safeName}.oid"`,
    `LEASE_FILE="$SNAP_REPO_DIR/.lease-${safeName}"`,
    'mkdir -p "$SNAP_REPO_DIR" "$META_DIR" || exit 71',
    'TMP_BUNDLE=""',
    'TMP_IDX=""',
    'STAGE_DIR=""',
    'OLD_DIR=""',
    `TRASH_DIR="$SNAP_REPO_DIR/.trash-${safeName}.$$"`,
    ...buildRemoteRepoLockAndTrapParts({ repoHash: cleanRepoHash, restoreSwap: false }),
    'HAD_TARGET=0',
    'if [ -d "$SNAP_DIR" ] || [ -e "$SNAP_DIR" ] || [ -L "$SNAP_DIR" ] || [ -e "$META_FILE" ] || [ -L "$META_FILE" ] || [ -e "$LEASE_FILE" ] || [ -L "$LEASE_FILE" ]; then HAD_TARGET=1; rm -f "$META_FILE" "$LEASE_FILE" 2>/dev/null || true; if [ -e "$SNAP_DIR" ] || [ -L "$SNAP_DIR" ]; then mv "$SNAP_DIR" "$TRASH_DIR" 2>/dev/null || true; fi; rm -rf "$TRASH_DIR" "$SNAP_DIR" 2>/dev/null || true; fi',
    `if [ -d "$BARE_DIR/objects" ]; then rgit --git-dir="$BARE_DIR" update-ref -d "refs/apt/threads/${safeName}" 2>/dev/null || true; rgit --git-dir="$BARE_DIR" repack -Ad >/dev/null 2>&1 || true; rgit --git-dir="$BARE_DIR" prune --expire=now >/dev/null 2>&1 || true; fi`,
    'if [ -e "$SNAP_DIR" ] || [ -L "$SNAP_DIR" ] || [ -e "$TRASH_DIR" ] || [ -L "$TRASH_DIR" ] || [ -e "$META_FILE" ] || [ -L "$META_FILE" ] || [ -e "$LEASE_FILE" ] || [ -L "$LEASE_FILE" ]; then printf "PT_MIRROR_CLEAN=remove_failed\\n"; exit 1; elif [ "$HAD_TARGET" = "1" ]; then printf "PT_MIRROR_CLEAN=removed\\n"; else printf "PT_MIRROR_CLEAN=already_absent\\n"; fi',
  ];
  return wrapPosixShCommand(parts.join('; '));
}

function validateReturnedSnapshotWorkDir(resolvedWorkDir, expectedSafeName, expectedRepoHash = '') {
  if (!resolvedWorkDir) return;
  const suffix = expectedRepoHash
    ? `/snapshots/${expectedRepoHash}/${expectedSafeName}`
    : `/${expectedSafeName}`;
  const validShape = expectedRepoHash
    ? resolvedWorkDir.startsWith('/') && resolvedWorkDir.endsWith(suffix)
    : resolvedWorkDir.startsWith('/') &&
      new RegExp(`/snapshots/[0-9a-f]{16}/${expectedSafeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(
        resolvedWorkDir,
      );
  if (!validShape) {
    throw makePackerError(
      `Unexpected remote mirror snapshot path "${resolvedWorkDir}" returned by remote host.`,
      400,
      'claude_ssh_mirror_invalid_remote_path',
    );
  }
  validateClaudeSshRemotePath(resolvedWorkDir, {
    required: true,
    allowTrailingSlash: false,
    label: 'remoteWorkDir',
  });
}

function parseMirrorQueryStdout(stdout = '', expectedSafeName = '', expectedRepoHash = '') {
  const lines = String(stdout || '').split(/\r?\n/);
  let resolvedMirrorRoot = '';
  let resolvedWorkDir = '';
  let gitOk = null;
  let bareExists = false;
  let curOid = '';
  let snapDirExists = false;
  let curExistsInBare = false;
  const knownRefs = [];
  const seen = new Set();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('PT_MIRROR_ROOT=')) {
      resolvedMirrorRoot = line.slice('PT_MIRROR_ROOT='.length).trim();
    } else if (line.startsWith('PT_MIRROR_WORK_DIR=')) {
      resolvedWorkDir = line.slice('PT_MIRROR_WORK_DIR='.length).trim();
    } else if (line === 'PT_MIRROR_GIT=1') {
      gitOk = true;
    } else if (line === 'PT_MIRROR_GIT=0') {
      gitOk = false;
    } else if (line === 'PT_MIRROR_BARE=1') {
      bareExists = true;
    } else if (line === 'PT_MIRROR_BARE=0') {
      bareExists = false;
    } else if (line.startsWith('PT_MIRROR_CUR_OID=')) {
      const val = line.slice('PT_MIRROR_CUR_OID='.length).trim().toLowerCase();
      if (CLAUDE_SSH_MIRROR_OID_RE.test(val)) curOid = val;
    } else if (line === 'PT_MIRROR_SNAP_DIR=1') {
      snapDirExists = true;
    } else if (line === 'PT_MIRROR_SNAP_DIR=0') {
      snapDirExists = false;
    } else if (line === 'PT_MIRROR_CUR_EXISTS=1') {
      curExistsInBare = true;
    } else if (line === 'PT_MIRROR_CUR_EXISTS=0') {
      curExistsInBare = false;
    } else if (line.startsWith('PT_MIRROR_REF=')) {
      const oid = line.slice('PT_MIRROR_REF='.length).trim().toLowerCase();
      if (CLAUDE_SSH_MIRROR_OID_RE.test(oid) && !seen.has(oid)) {
        seen.add(oid);
        if (knownRefs.length < CLAUDE_SSH_MIRROR_MAX_REFS) {
          knownRefs.push(oid);
        }
      }
    }
  }

  if (expectedSafeName && resolvedWorkDir) {
    validateReturnedSnapshotWorkDir(resolvedWorkDir, expectedSafeName, expectedRepoHash);
  }

  return {
    resolvedMirrorRoot,
    resolvedWorkDir,
    gitOk,
    bareExists,
    curOid,
    snapDirExists,
    curExistsInBare,
    knownRefs,
  };
}

function parseMirrorApplyStdout(stdout = '', expectedSafeName = '', expectedRepoHash = '') {
  const lines = String(stdout || '').split(/\r?\n/);
  let resolvedWorkDir = '';
  let applied = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('PT_MIRROR_WORK_DIR=')) {
      resolvedWorkDir = line.slice('PT_MIRROR_WORK_DIR='.length).trim();
    } else if (line === 'PT_MIRROR_APPLIED=1') {
      applied = true;
    }
  }
  if (expectedSafeName && resolvedWorkDir) {
    validateReturnedSnapshotWorkDir(resolvedWorkDir, expectedSafeName, expectedRepoHash);
  }
  return { resolvedWorkDir, applied };
}

/**
 * Performs a zero-SSH-dial, zero-.git-write dry-run preview for `remote_mirror` mode,
 * filtering and secret-scanning the whole tree anchored at `ctx.absTopLevel` and returning
 * both dirty-only byte estimate and whole-tree first-sync byte estimate against `maxBundleBytes`.
 */
export async function previewRemoteMirrorSync({
  repoRoot = '',
  targetDir = '',
  targetWorktreePath = '',
  mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot,
  maxBundleBytes = CLAUDE_SSH_DEFAULTS.maxBundleBytes,
  snapshotTtlHours = CLAUDE_SSH_DEFAULTS.snapshotTtlHours,
  maxSnapshots = CLAUDE_SSH_DEFAULTS.maxSnapshots,
  maxMirrorFiles = CLAUDE_SSH_MIRROR_MAX_FILES,
  mirrorExcludePatterns = undefined,
  globalMirrorExcludePatterns = undefined,
  projectMirrorExcludePatterns = undefined,
  secretScanExemptPaths = [],
  mirrorContentSecretScanMode = CLAUDE_SSH_DEFAULTS.mirrorContentSecretScanMode,
  taskPrompt = '',
  execFileFn = execFile,
  spawnFn = spawn,
} = {}) {
  const validContentScanMode = validateClaudeSshMirrorContentSecretScanMode(
    mirrorContentSecretScanMode,
    { isProjectOverride: false, allowNull: false },
  );
  const cleanMirrorRoot = validateClaudeSshMirrorRoot(
    mirrorRoot || CLAUDE_SSH_DEFAULTS.mirrorRoot,
    { required: true },
  );
  const validNums = validateMirrorNumericOptions({
    maxBundleBytes,
    snapshotTtlHours,
    maxSnapshots,
  });
  const validatedFilters = validateMirrorFilterInputs({
    mirrorExcludePatterns,
    globalMirrorExcludePatterns,
    projectMirrorExcludePatterns,
    secretScanExemptPaths,
  });

  const cleanPrompt = String(taskPrompt ?? '').trim();
  if (cleanPrompt) {
    const promptScan = scanTextForHardcodedSecrets(cleanPrompt, { filePath: '<prompt>' });
    throwIfSecretFindings(promptScan.findings);
  }

  const effectiveDir = resolveValidatedReviewTargetDir({
    repoRoot: repoRoot || targetDir,
    targetDir: targetDir || repoRoot,
    targetWorktreePath,
  });
  const ctx = await inspectGitCheckoutContext(effectiveDir, { execFileFn });
  const treeData = await collectAndFilterFullRepoTree({
    ctx,
    maxBundleBytes: validNums.maxBundleBytes,
    maxMirrorFiles,
    readDirtyBuffers: false,
    mirrorContentSecretScanMode: validContentScanMode,
    validatedFilters,
    execFileFn,
    spawnFn,
  });

  const remoteMirrorBaseDir = `${cleanMirrorRoot}/${ctx.repoHash}.git`;
  const remoteSnapshotsDir = `${cleanMirrorRoot}/snapshots/${ctx.repoHash}`;

  return {
    ok: true,
    sshMode: 'remote_mirror',
    mode: 'remote_mirror',
    headCommit: ctx.headOid,
    headCommitShort: ctx.headOid ? ctx.headOid.slice(0, 12) : '',
    headBranch: ctx.headBranch,
    repoHash: ctx.repoHash,
    mainRepoRoot: ctx.mainRepoRoot,
    targetDir: ctx.absTopLevel,
    checkoutRoot: ctx.absTopLevel,
    mirrorRoot: cleanMirrorRoot,
    remoteMirrorBaseDir,
    remoteSnapshotsDir,
    includedFiles: treeData.includedFiles,
    deletedFiles: treeData.deletedFiles,
    skippedFiles: treeData.excludedFiles,
    excludedByMirrorIgnoreCount: treeData.excludedByMirrorIgnoreCount,
    mirrorIgnoreRuleCount: treeData.mirrorIgnoreRuleCount,
    mirrorExcludePatterns: treeData.mirrorExcludePatterns,
    secretScanExemptPaths: treeData.secretScanExemptPaths,
    secretScanExemptedFiles: treeData.secretScanExemptedFiles,
    hasSecretScanExemptions: treeData.hasSecretScanExemptions,
    contentSecretScanDisabled: treeData.contentSecretScanDisabled,
    dirtyFileCount: treeData.includedFiles.length + treeData.deletedFiles.length,
    treeFileCount: treeData.treeFileCount,
    estimatedDirtyBytes: treeData.estimatedDirtyBytes,
    estimatedTreeBytes: treeData.estimatedTreeBytes,
    estimatedFirstSyncBytes: treeData.estimatedTreeBytes,
    maxBundleBytes: validNums.maxBundleBytes,
    snapshotTtlHours: validNums.snapshotTtlHours,
    maxSnapshots: validNums.maxSnapshots,
    overLimit: treeData.estimatedTreeBytes > validNums.maxBundleBytes,
  };
}

/**
 * Synchronizes a sanitized, zero-raw-history filtered snapshot of the local repository/worktree
 * (`ctx.absTopLevel`) to `<mirrorRoot>/snapshots/<repoHash>/<safeName>` via strict one-way SSH
 * `git bundle` streaming, backed by APT's isolated local mirror cache for true incremental chains.
 */
export async function syncRemoteMirror({
  threadId,
  host,
  port = null,
  sshBinaryPath = '',
  mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot,
  connectTimeoutSec = CLAUDE_SSH_DEFAULTS.connectTimeoutSec,
  maxBundleBytes = CLAUDE_SSH_DEFAULTS.maxBundleBytes,
  snapshotTtlHours = CLAUDE_SSH_DEFAULTS.snapshotTtlHours,
  maxSnapshots = CLAUDE_SSH_DEFAULTS.maxSnapshots,
  maxMirrorFiles = CLAUDE_SSH_MIRROR_MAX_FILES,
  maxChainDepth = CLAUDE_SSH_MIRROR_MAX_CHAIN_DEPTH,
  mirrorExcludePatterns = undefined,
  globalMirrorExcludePatterns = undefined,
  projectMirrorExcludePatterns = undefined,
  secretScanExemptPaths = [],
  mirrorContentSecretScanMode = CLAUDE_SSH_DEFAULTS.mirrorContentSecretScanMode,
  localMirrorCacheDir = '',
  repoRoot = '',
  targetDir = '',
  targetWorktreePath = '',
  worktreePath = '',
  taskPrompt = '',
  writable = false,
  recordBaseline = false,
  turnSeq = 1,
  baselineRunDir = '',
  skipSafeNames = [],
  skipSafeThreadIds = [],
  withBareSyncLock = null,
  env = process.env,
  platform = process.platform,
  execFileFn = execFile,
  execFileSyncFn = undefined,
  spawnFn = null,
  skipSystemPathLookup = false,
  resolveSshExecutableFn = resolveSshExecutable,
} = {}) {
  const isWritableSync = writable === true;
  const shouldRecordBaseline = isWritableSync || recordBaseline === true;
  const validTurnSeq =
    Number.isInteger(Number(turnSeq)) && Number(turnSeq) >= 1 ? Number(turnSeq) : 1;
  const validContentScanMode = validateClaudeSshMirrorContentSecretScanMode(
    mirrorContentSecretScanMode,
    { isProjectOverride: false, allowNull: false },
  );
  const validHost = validateClaudeSshHost(host, { required: true });
  const validPort = validateClaudeSshPort(port);
  const hostKey = normalizeClaudeSshHostKey(validHost, validPort);
  const cleanMirrorRoot = validateClaudeSshMirrorRoot(
    mirrorRoot || CLAUDE_SSH_DEFAULTS.mirrorRoot,
    { required: true },
  );
  const validNums = validateMirrorNumericOptions({
    maxBundleBytes,
    snapshotTtlHours,
    maxSnapshots,
  });
  const validatedFilters = validateMirrorFilterInputs({
    mirrorExcludePatterns,
    globalMirrorExcludePatterns,
    projectMirrorExcludePatterns,
    secretScanExemptPaths,
  });
  const safeName = sanitizeRemoteMirrorSnapshotName(threadId);
  const combinedSkipSafeNames = resolveSkipSafeNamesList({
    skipSafeNames,
    skipSafeThreadIds,
  });

  const cleanPrompt = String(taskPrompt ?? '').trim();
  if (cleanPrompt) {
    const promptScan = scanTextForHardcodedSecrets(cleanPrompt, { filePath: '<prompt>' });
    throwIfSecretFindings(promptScan.findings);
  }

  const effectiveDir = resolveValidatedReviewTargetDir({
    repoRoot: repoRoot || targetDir,
    targetDir: targetDir || repoRoot,
    targetWorktreePath,
  });
  const ctx = await inspectGitCheckoutContext(effectiveDir, { execFileFn });

  const treeData = await collectAndFilterFullRepoTree({
    ctx,
    maxBundleBytes: validNums.maxBundleBytes,
    maxMirrorFiles,
    readDirtyBuffers: true,
    mirrorContentSecretScanMode: validContentScanMode,
    validatedFilters,
    execFileFn,
    spawnFn: spawnFn || spawn,
  });

  const sshExe = resolveSshExecutableFn({
    configuredPath: sshBinaryPath,
    platform,
    env,
    ...(execFileSyncFn ? { execFileSyncFn } : {}),
    skipSystemPathLookup,
  });
  if (!sshExe?.found || !sshExe?.binaryPath) {
    throw makePackerError(
      sshBinaryPath
        ? `Configured SSH executable not found or invalid (${sshBinaryPath}).`
        : 'OpenSSH client (ssh) was not found on PATH or standard install locations.',
      400,
      'claude_ssh_binary_missing',
    );
  }

  const localCacheBareDir = resolveLocalCacheBareDir(ctx.repoHash, localMirrorCacheDir);
  const tempTree = await buildFilteredTempTreeWorkspace({
    ctx,
    treeData,
    localCacheBareDir,
    execFileFn,
  });

  const baselineFilesPrePush = shouldRecordBaseline
    ? captureMirrorBaselineFiles({ ctx, treeData })
    : null;

  const childEnv = buildSanitizedSubprocessEnv(env);
  const queryTimeoutMs = Math.max((Number(connectTimeoutSec) || 10) * 1000 + 10_000, 20_000);
  const applyTimeoutMs = Math.max((Number(connectTimeoutSec) || 10) * 1000 + 60_000, 90_000);
  const bareLockKey = `${hostKey}:${ctx.repoHash}`;

  const runBareSyncCriticalSection = async () => {
    const queryCmd = buildMirrorQueryRemoteCommand({
      mirrorRoot: cleanMirrorRoot,
      repoHash: ctx.repoHash,
      safeName,
    });
    const queryArgs = buildSshTransportArgs({
      host: validHost,
      port: validPort,
      connectTimeoutSec,
      remoteCommand: queryCmd,
    });
    const queryRes = await runExecFile(sshExe.binaryPath, queryArgs, {
      env: childEnv,
      timeoutMs: queryTimeoutMs,
      execFileFn,
    });
    if (queryRes.stdout.includes('PT_MIRROR_GIT=0')) {
      throw makePackerError(
        'Remote host does not have `git` available in PATH (required for remote_mirror mode).',
        400,
        'claude_ssh_mirror_remote_git_missing',
      );
    }
    if (!queryRes.ok && !queryRes.stdout.includes('PT_MIRROR_WORK_DIR=')) {
      const safeErr = redactPotentialSecrets(
        queryRes.stderr || queryRes.error || 'SSH mirror query failed.',
      ).slice(0, 320);
      throw makePackerError(
        `SSH remote_mirror preflight query failed: ${safeErr}`,
        502,
        'claude_ssh_mirror_sync_failed',
      );
    }
    const queryParsed = parseMirrorQueryStdout(queryRes.stdout, safeName, ctx.repoHash);

    // P2-B: refresh temp alternates inside the bare-sync critical section before reading basis commits
    const refreshedAlts = [ctx.sourceObjectsDir];
    const localCacheObjs = localCacheBareDir ? join(localCacheBareDir, 'objects') : '';
    if (localCacheObjs && existsSync(localCacheObjs)) {
      refreshedAlts.push(localCacheObjs);
    }
    writeAlternatesAtomic(tempTree.tempObjectsDir, refreshedAlts);

    let bundleInfo = await synthesizeAndBundleSnapshot({
      ctx,
      tempTree,
      localCacheBareDir,
      remoteKnownRefs: queryParsed.knownRefs,
      remoteCurOid: queryParsed.curOid,
      maxBundleBytes: validNums.maxBundleBytes,
      maxChainDepth,
      forceFull: false,
      execFileFn,
    });

    let syncMode = 'full';
    let skipCheckout = false;
    if (bundleInfo.reusedRemoteCommit) {
      if (
        !isWritableSync &&
        queryParsed.snapDirExists &&
        queryParsed.curExistsInBare &&
        queryParsed.curOid === bundleInfo.snapshotOid
      ) {
        syncMode = 'noop';
        skipCheckout = true;
      } else {
        syncMode = 'bare_cached';
        skipCheckout = false;
      }
    } else {
      syncMode = bundleInfo.incremental ? 'incremental' : 'full';
    }

    const executeApply = async (curBundleInfo, { skipCheckoutFlag = false } = {}) => {
      const applyCmd = buildMirrorApplyRemoteCommand({
        mirrorRoot: cleanMirrorRoot,
        repoHash: ctx.repoHash,
        safeName,
        snapshotOid: curBundleInfo.snapshotOid,
        hasBundle: Boolean(curBundleInfo.bundleBuffer),
        skipCheckout: skipCheckoutFlag,
        snapshotTtlHours: validNums.snapshotTtlHours,
        maxSnapshots: validNums.maxSnapshots,
        skipSafeNames: combinedSkipSafeNames,
      });
      const applyArgs = buildSshTransportArgs({
        host: validHost,
        port: validPort,
        connectTimeoutSec,
        remoteCommand: applyCmd,
      });
      return runSshBinaryWithStdin({
        binaryPath: sshExe.binaryPath,
        args: applyArgs,
        env: childEnv,
        stdinBuffer: curBundleInfo.bundleBuffer || null,
        timeoutMs: applyTimeoutMs,
        execFileFn,
        spawnFn,
      });
    };

    let applyRes = await executeApply(bundleInfo, { skipCheckoutFlag: skipCheckout });

    // P2-4: `noop` branch returns exitCode 75 when $SNAP_DIR vanished -> re-checkout immediately
    if (!applyRes.ok && syncMode === 'noop' && applyRes.exitCode === 75) {
      syncMode = 'bare_cached';
      skipCheckout = false;
      applyRes = await executeApply(bundleInfo, { skipCheckoutFlag: false });
    }

    // P2-5: Fall back once to full orphan bundle if incremental OR bare_cached failed (excluding remote lock busy 73)
    if (!applyRes.ok && applyRes.exitCode !== 73 && (syncMode === 'incremental' || syncMode === 'bare_cached')) {
      bundleInfo = await synthesizeAndBundleSnapshot({
        ctx,
        tempTree,
        localCacheBareDir,
        remoteKnownRefs: [],
        maxBundleBytes: validNums.maxBundleBytes,
        maxChainDepth,
        forceFull: true,
        execFileFn,
      });
      syncMode = 'full';
      applyRes = await executeApply(bundleInfo, { skipCheckoutFlag: false });
    }

    if (applyRes.exitCode === 73) {
      throw makePackerError(
        `Remote mirror repository lock timed out or is busy on host "${validHost}" for repo "${ctx.repoHash}".`,
        409,
        'claude_ssh_mirror_sync_busy',
        { repoHash: ctx.repoHash },
      );
    }

    if (!applyRes.ok || !applyRes.stdout.includes('PT_MIRROR_APPLIED=1')) {
      const safeErr = redactPotentialSecrets(
        applyRes.stderr || applyRes.error || 'SSH mirror apply failed.',
      ).slice(0, 320);
      throw makePackerError(
        `SSH remote_mirror sync failed: ${safeErr}`,
        502,
        'claude_ssh_mirror_sync_failed',
      );
    }

    const applyParsed = parseMirrorApplyStdout(applyRes.stdout, safeName, ctx.repoHash);
    const finalRemoteWorkDir = applyParsed.resolvedWorkDir || queryParsed.resolvedWorkDir;
    if (!finalRemoteWorkDir || !finalRemoteWorkDir.startsWith('/')) {
      throw makePackerError(
        'Remote host did not return a valid absolute POSIX remoteWorkDir for remote_mirror.',
        502,
        'claude_ssh_mirror_sync_failed',
      );
    }
    const resolvedMirrorRoot =
      queryParsed.resolvedMirrorRoot ||
      posixPath.dirname(posixPath.dirname(posixPath.dirname(finalRemoteWorkDir)));

    if (!bundleInfo.reusedRemoteCommit) {
      await persistSnapshotToLocalCache({
        ctx,
        localCacheBareDir,
        tempTree,
        safeName,
        snapshotOid: bundleInfo.snapshotOid,
        execFileFn,
      });
    }

    let baselinePath = '';
    if (shouldRecordBaseline && baselineFilesPrePush) {
      const resolvedRunDir = String(baselineRunDir || '').trim() || getClaudeRunDir(threadId);
      if (resolvedRunDir) {
        baselinePath = join(resolvedRunDir, 'mirror-pullback', 'baseline.json');
        const requestedWorktree = String(
          worktreePath || targetWorktreePath || targetDir || repoRoot || ctx.absTopLevel,
        ).trim();
        writeJsonFileAtomicWxSync(baselinePath, {
          version: 1,
          threadId: String(threadId || ''),
          repoHash: ctx.repoHash,
          safeName,
          mirrorRoot: resolvedMirrorRoot,
          mirrorBaseDir: `${resolvedMirrorRoot}/${ctx.repoHash}.git`,
          mirrorSnapshotDir: finalRemoteWorkDir,
          turnSeq: validTurnSeq,
          baseSnapshotOid: bundleInfo.snapshotOid,
          baseTreeOid: tempTree.treeOid,
          headCommit: ctx.headOid,
          worktreePath: requestedWorktree || ctx.absTopLevel,
          worktreeRealPath: ctx.absTopLevel,
          mainRepoRoot: ctx.mainRepoRoot,
          recordedAt: new Date().toISOString(),
          fileCount: Object.keys(baselineFilesPrePush).length,
          files: baselineFilesPrePush,
        });
      }
    }

    return {
      ok: true,
      remoteWorkDir: finalRemoteWorkDir,
      mirrorRoot: resolvedMirrorRoot,
      mirrorBaseDir: `${resolvedMirrorRoot}/${ctx.repoHash}.git`,
      mirrorSnapshotsRepoDir: `${resolvedMirrorRoot}/snapshots/${ctx.repoHash}`,
      mirrorSnapshotDir: finalRemoteWorkDir,
      repoHash: ctx.repoHash,
      mainRepoRoot: ctx.mainRepoRoot,
      targetDir: ctx.absTopLevel,
      checkoutRoot: ctx.absTopLevel,
      worktreeRealPath: ctx.absTopLevel,
      headCommit: ctx.headOid,
      snapshotOid: bundleInfo.snapshotOid,
      treeOid: tempTree.treeOid,
      turnSeq: validTurnSeq,
      writable: isWritableSync,
      baselinePath,
      syncMode,
      bundleBytes: bundleInfo.bundleBytes,
      basisCount: bundleInfo.basisCount,
      includedFiles: treeData.includedFiles,
      deletedFiles: treeData.deletedFiles,
      excludedFiles: treeData.excludedFiles,
      excludedByMirrorIgnoreCount: treeData.excludedByMirrorIgnoreCount,
      mirrorIgnoreRuleCount: treeData.mirrorIgnoreRuleCount,
      secretScanExemptedFiles: treeData.secretScanExemptedFiles,
      hasSecretScanExemptions: treeData.hasSecretScanExemptions,
      contentSecretScanDisabled: treeData.contentSecretScanDisabled,
      treeFileCount: treeData.treeFileCount,
      estimatedDirtyBytes: treeData.estimatedDirtyBytes,
      estimatedTreeBytes: treeData.estimatedTreeBytes,
    };
  };

  try {
    if (typeof withBareSyncLock === 'function') {
      return await withBareSyncLock(
        {
          hostKey,
          repoHash: ctx.repoHash,
          lockKey: bareLockKey,
          threadId,
        },
        () => runWithInProcessMirrorQueue(bareLockKey, runBareSyncCriticalSection),
      );
    }
    return await runWithInProcessMirrorQueue(bareLockKey, runBareSyncCriticalSection);
  } finally {
    tempTree.cleanup();
  }
}

function isSnapshotDirOwnedByMirrorRoot(cleanSnap, cleanMirrorRoot) {
  const withoutTrailing = cleanSnap.replace(/\/+$/, '');
  // <mirrorRoot>/snapshots/<repoHash>/<safeName>
  const snapBaseParent = posixPath.dirname(posixPath.dirname(posixPath.dirname(withoutTrailing)));
  if (!snapBaseParent || snapBaseParent === '.') return false;
  if (cleanMirrorRoot.startsWith('/')) {
    return posixPath.resolve(snapBaseParent) === posixPath.resolve(cleanMirrorRoot);
  }
  if (cleanMirrorRoot.startsWith('~/')) {
    const relSuffix = `/${cleanMirrorRoot.slice(2).replace(/\/+$/, '')}`;
    return snapBaseParent === relSuffix || snapBaseParent.endsWith(relSuffix);
  }
  return false;
}

/**
 * Best-effort cleanup of a single thread's remote snapshot directory on thread archive.
 * Strictly validates `<mirrorRoot>/snapshots/<repoHash>/<safeName>` ownership before deletion.
 */
export async function cleanupRemoteMirrorSnapshot({
  host,
  port = null,
  sshBinaryPath = '',
  mirrorRoot = '',
  repoHash = '',
  threadId = '',
  snapshotDir = '',
  localMirrorCacheDir = '',
  connectTimeoutSec = 5,
  timeoutMs = 4000,
  platform = process.platform,
  env = process.env,
  execFileFn = execFile,
  execFileSyncFn = undefined,
  skipSystemPathLookup = false,
  resolveSshExecutableFn = resolveSshExecutable,
} = {}) {
  let validHost;
  let validPort;
  let safeName;
  let effectiveMirrorRoot = '';
  let effectiveRepoHash = String(repoHash || '').trim().toLowerCase();
  try {
    validHost = validateClaudeSshHost(host, { required: true });
    validPort = validateClaudeSshPort(port);
    safeName = sanitizeRemoteMirrorSnapshotName(threadId);
    const cleanSnap = String(snapshotDir || '').trim();
    if (cleanSnap) {
      validateClaudeSshRemotePath(cleanSnap, {
        required: true,
        allowTrailingSlash: true,
        label: 'snapshotDir',
      });
      const parts = cleanSnap.replace(/\/+$/, '').split('/');
      const snapBaseName = parts[parts.length - 1] || '';
      const snapHashSeg = (parts[parts.length - 2] || '').toLowerCase();
      const parentSnapshots = parts[parts.length - 3] || '';
      if (
        snapBaseName !== safeName ||
        !CLAUDE_SSH_MIRROR_REPO_HASH_RE.test(snapHashSeg) ||
        parentSnapshots !== 'snapshots' ||
        (effectiveRepoHash && effectiveRepoHash !== snapHashSeg)
      ) {
        return { ok: false, cleaned: false, status: 'unsafe_snapshot_path' };
      }
      if (!effectiveRepoHash) effectiveRepoHash = snapHashSeg;
    }
    if (!CLAUDE_SSH_MIRROR_REPO_HASH_RE.test(effectiveRepoHash)) {
      return {
        ok: false,
        cleaned: false,
        status: 'invalid_target',
        error: 'Valid repoHash is required for mirror cleanup.',
      };
    }
    effectiveMirrorRoot = validateClaudeSshMirrorRoot(
      mirrorRoot || CLAUDE_SSH_DEFAULTS.mirrorRoot,
      { required: true },
    );
    if (cleanSnap && !isSnapshotDirOwnedByMirrorRoot(cleanSnap, effectiveMirrorRoot)) {
      return { ok: false, cleaned: false, status: 'unsafe_snapshot_path' };
    }
  } catch (err) {
    return {
      ok: false,
      cleaned: false,
      status: 'invalid_target',
      error: err?.message || 'Invalid mirror cleanup arguments.',
    };
  }

  const sshExe = resolveSshExecutableFn({
    configuredPath: sshBinaryPath,
    platform,
    env,
    ...(execFileSyncFn ? { execFileSyncFn } : {}),
    skipSystemPathLookup,
  });
  if (!sshExe?.found || !sshExe?.binaryPath) {
    return { ok: false, cleaned: false, status: 'ssh_binary_missing' };
  }

  const remoteCommand = buildMirrorCleanupRemoteCommand({
    mirrorRoot: effectiveMirrorRoot,
    safeName,
    repoHash: effectiveRepoHash,
  });
  const boundedConnect = Math.min(Math.max(1, Number(connectTimeoutSec) || 5), 5);
  const boundedTimeout = Math.min(Math.max(1000, Number(timeoutMs) || 4000), 10_000);
  const sshArgs = buildSshTransportArgs({
    host: validHost,
    port: validPort,
    connectTimeoutSec: boundedConnect,
    remoteCommand,
  });
  const childEnv = buildSanitizedSubprocessEnv(env);
  const res = await runExecFile(sshExe.binaryPath, sshArgs, {
    env: childEnv,
    timeoutMs: boundedTimeout,
    execFileFn,
  });

  const m = /PT_MIRROR_CLEAN=(removed|already_absent|missing_root|remove_failed)\b/.exec(
    res.stdout || '',
  );
  await cleanupLocalCacheRefAndRepack({
    repoHash: effectiveRepoHash,
    safeName,
    localMirrorCacheDir,
    execFileFn,
  });
  if (m && m[1] !== 'remove_failed') {
    return {
      ok: true,
      cleaned: m[1] === 'removed',
      status: m[1],
    };
  }
  return {
    ok: false,
    cleaned: false,
    status: m && m[1] === 'remove_failed' ? 'remove_failed' : 'ssh_error',
    error: redactPotentialSecrets(res.stderr || res.error || 'Remote mirror cleanup failed.').slice(
      0,
      300,
    ),
  };
}

export function sha256BufferHex(buf) {
  return createHash('sha256').update(Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '')).digest('hex');
}

export function normalizeEolToLfBuffer(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf || '');
  if (buf.length === 0) return buf;
  let crlfCount = 0;
  for (let i = 1; i < buf.length; i += 1) {
    if (buf[i] === 0x0a && buf[i - 1] === 0x0d) {
      crlfCount += 1;
    }
  }
  if (crlfCount === 0) return buf;
  const out = Buffer.allocUnsafe(buf.length - crlfCount);
  let w = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) {
      continue;
    }
    out[w] = buf[i];
    w += 1;
  }
  return w === out.length ? out : out.subarray(0, w);
}

export function convertLfBufferToCrlf(rawBuf) {
  const lfBuf = normalizeEolToLfBuffer(rawBuf);
  if (lfBuf.length === 0) return lfBuf;
  let lfCount = 0;
  for (let i = 0; i < lfBuf.length; i += 1) {
    if (lfBuf[i] === 0x0a) lfCount += 1;
  }
  if (lfCount === 0) return lfBuf;
  const out = Buffer.allocUnsafe(lfBuf.length + lfCount);
  let w = 0;
  for (let i = 0; i < lfBuf.length; i += 1) {
    if (lfBuf[i] === 0x0a) {
      out[w] = 0x0d;
      out[w + 1] = 0x0a;
      w += 2;
    } else {
      out[w] = lfBuf[i];
      w += 1;
    }
  }
  return out;
}

export function inspectBufferEol(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf || '');
  if (buf.length === 0) {
    return { eolStyle: 'empty', binary: false, normalizedBuf: buf };
  }
  const binary = isBinaryBuffer(buf);
  if (binary) {
    return { eolStyle: 'empty', binary: true, normalizedBuf: buf };
  }
  let crlfCount = 0;
  let lfCount = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) {
      if (i > 0 && buf[i - 1] === 0x0d) {
        crlfCount += 1;
      } else {
        lfCount += 1;
      }
    }
  }
  let eolStyle = 'empty';
  if (crlfCount > 0 && lfCount === 0) {
    eolStyle = 'crlf';
  } else if (lfCount > 0 && crlfCount === 0) {
    eolStyle = 'lf';
  } else if (crlfCount > 0 && lfCount > 0) {
    eolStyle = 'mixed';
  }
  return {
    eolStyle,
    binary: false,
    normalizedBuf: crlfCount > 0 ? normalizeEolToLfBuffer(buf) : buf,
  };
}

export function writeBytesAtomicWxSync(filePath, data, { mode = 0o600 } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
  const tmpPath = join(dir, `.apt-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const effectiveMode = Number.isInteger(mode) ? mode & 0o777 : 0o600;
  let fd = null;
  try {
    fd = openSync(tmpPath, 'wx', effectiveMode);
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    if (process.platform !== 'win32') {
      try {
        fchmodSync(fd, effectiveMode);
      } catch {
        // Best-effort POSIX permission preserve on platforms supporting fchmod
      }
    }
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, filePath);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close cleanup failure
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure after rename
    }
  }
}

export function writeJsonFileAtomicWxSync(filePath, obj) {
  writeBytesAtomicWxSync(filePath, `${JSON.stringify(obj, null, 2)}\n`);
}

function captureMirrorBaselineFiles({ ctx, treeData }) {
  const files = {};
  const setEntry = (relPath, val) => {
    Object.defineProperty(files, relPath, {
      value: val,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  };

  for (const dirtyItem of treeData?.includedDirtyEntries || []) {
    const buf = Buffer.isBuffer(dirtyItem.buf) ? dirtyItem.buf : Buffer.alloc(0);
    const eol = inspectBufferEol(buf);
    setEntry(dirtyItem.relPath, {
      mode: dirtyItem.mode || '100644',
      size: buf.length,
      diskSha256: sha256BufferHex(buf),
      eolNormalizedSha256: sha256BufferHex(eol.normalizedBuf),
      eolStyle: eol.eolStyle,
      binary: eol.binary,
      gitBlobOid: dirtyItem.blobOid || '',
    });
  }

  for (const cleanItem of treeData?.includedCleanEntries || []) {
    if (cleanItem.mode === '120000' || cleanItem.mode === '160000') {
      setEntry(cleanItem.relPath, {
        mode: cleanItem.mode,
        size: 0,
        diskSha256: '',
        eolNormalizedSha256: '',
        eolStyle: 'empty',
        binary: false,
        gitBlobOid: cleanItem.oid || '',
      });
      continue;
    }
    try {
      const safeFile = resolveSafeFileWithinRoot(ctx.absTopLevel, cleanItem.relPath);
      const buf = readFileSync(safeFile.absPath);
      const eol = inspectBufferEol(buf);
      setEntry(cleanItem.relPath, {
        mode: cleanItem.mode || '100644',
        size: buf.length,
        diskSha256: sha256BufferHex(buf),
        eolNormalizedSha256: sha256BufferHex(eol.normalizedBuf),
        eolStyle: eol.eolStyle,
        binary: eol.binary,
        gitBlobOid: cleanItem.oid || '',
      });
    } catch {
      // Skip disappeared or non-regular entry at snapshot freeze time
    }
  }

  return files;
}

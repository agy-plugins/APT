import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getClaudeRunDir } from './claude-events.mjs';
import {
  buildSshTransportArgs,
  CLAUDE_SSH_DEFAULTS,
  formatPosixPathExpr,
  isExcludedSensitiveOrLockPath,
  resolveSshExecutable,
  shellQuotePosix,
  validateClaudeSshHost,
  validateClaudeSshMirrorExcludePatterns,
  validateClaudeSshMirrorRoot,
  validateClaudeSshPort,
  wrapPosixShCommand,
} from './claude-ssh.mjs';
import {
  buildRemoteMirrorRepoHash,
  CLAUDE_SSH_MIRROR_OID_RE,
  CLAUDE_SSH_MIRROR_REPO_HASH_RE,
  CLAUDE_SSH_MIRROR_SNAP_NAME_RE,
  compileMirrorIgnoreMatcher,
  convertLfBufferToCrlf,
  inspectBufferEol,
  loadAptMirrorIgnoreRules,
  normalizeEolToLfBuffer,
  sanitizeRemoteMirrorSnapshotName,
  sha256BufferHex,
  writeBytesAtomicWxSync,
  writeJsonFileAtomicWxSync,
} from './claude-ssh-mirror.mjs';
import {
  isBinaryBuffer,
  isPathWithinRoot,
  makePackerError,
  normalizeForBoundaryCompare,
} from './claude-ssh-packer.mjs';
import {
  buildSanitizedSubprocessEnv,
  redactPotentialSecrets,
} from './codex-client.mjs';

export const PT_PULL_V1_HEADER = 'PT_PULL_V1';
export const PT_PULL_V1_END_PREFIX = 'PT_PULL_V1_END ';
export const DEFAULT_PULLBACK_MAX_FILES = 200;
export const MAX_PULLBACK_MAX_FILES = 500;
export const DEFAULT_PULLBACK_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_PULLBACK_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_PULLBACK_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
export const MAX_PULLBACK_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const PULLBACK_DIR_NAME = 'mirror-pullback';

const PULLBACK_RAW_MAX_BYTES = 4 * 1024 * 1024;
const PULLBACK_STREAM_OVERHEAD_BYTES = 8 * 1024 * 1024;
const DIFF_PREVIEW_MAX_LINES = 400;
const DIFF_PREVIEW_MAX_BYTES = 48 * 1024;
const DIFF_DP_CELL_LIMIT = 250_000;
const WINDOWS_RESERVED_NAME_RE =
  /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|(?:COM|LPT)[0-9\u00b2\u00b3\u00b9])(?:\..*)?$/i;
const WINDOWS_SHORT_NAME_RE = /^[^~]*~\d+(?:\..*)?$/i;
const WINDOWS_ILLEGAL_CHARS_RE = /[:<>"|?*]/;
const HFS_IGNORABLE_UNICODE_RE =
  /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const OID_LOWER_RE = /^[0-9a-f]{40}$/;

const EXEC_SENSITIVE_EXACT_LOWER = new Set([
  '.mcp.json',
  '.envrc',
  '.vscode/tasks.json',
  '.vscode/settings.json',
  '.vscode/launch.json',
  '.gitattributes',
  '.gitmodules',
  '.npmrc',
  '.pnpmfile.cjs',
  '.pre-commit-config.yaml',
  'lefthook.yml',
  '.lefthook.yml',
  'mise.toml',
  '.mise.toml',
  '.gitlab-ci.yml',
]);
const EXEC_SENSITIVE_PREFIXES_LOWER = [
  '.claude/',
  '.devcontainer/',
  '.husky/',
  '.githooks/',
  '.github/workflows/',
  '.github/actions/',
];

export function isExecSensitiveConfigPath(relPath) {
  const norm = String(relPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
  if (!norm) return false;
  if (EXEC_SENSITIVE_EXACT_LOWER.has(norm)) return true;
  if (norm === '.yarnrc' || norm.startsWith('.yarnrc.')) return true;
  for (const prefix of EXEC_SENSITIVE_PREFIXES_LOWER) {
    if (norm.startsWith(prefix)) return true;
  }
  return false;
}

function safeRealpathNative(targetPath) {
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath);
  } catch {
    return safeRealpath(targetPath);
  }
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
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

function safeReadJson(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function gitBlobSha1Hex(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  const header = Buffer.from(`blob ${bytes.length}\0`, 'utf8');
  return createHash('sha1').update(header).update(bytes).digest('hex');
}

function parseNonNegativeIntStrict(raw, label) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) {
    throw makePackerError(
      `Malformed PT_PULL_V1 ${label}: expected non-negative integer.`,
      502,
      'mirror_pullback_protocol_error',
    );
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw makePackerError(
      `Out-of-range PT_PULL_V1 ${label}.`,
      502,
      'mirror_pullback_protocol_error',
    );
  }
  return n;
}

/**
 * Clamp pullback file count and byte budgets within strict hard caps.
 */
export function resolvePullbackBudget({
  maxFiles = DEFAULT_PULLBACK_MAX_FILES,
  maxFileBytes = DEFAULT_PULLBACK_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_PULLBACK_MAX_TOTAL_BYTES,
  allowBinary = false,
} = {}) {
  const clampInt = (val, defVal, minVal, maxVal) => {
    if (val === undefined || val === null || val === '') return defVal;
    const n = Number(val);
    if (!Number.isFinite(n)) return defVal;
    return Math.min(maxVal, Math.max(minVal, Math.trunc(n)));
  };
  return {
    maxFiles: clampInt(maxFiles, DEFAULT_PULLBACK_MAX_FILES, 1, MAX_PULLBACK_MAX_FILES),
    maxFileBytes: clampInt(
      maxFileBytes,
      DEFAULT_PULLBACK_MAX_FILE_BYTES,
      1,
      MAX_PULLBACK_MAX_FILE_BYTES,
    ),
    maxTotalBytes: clampInt(
      maxTotalBytes,
      DEFAULT_PULLBACK_MAX_TOTAL_BYTES,
      1,
      MAX_PULLBACK_MAX_TOTAL_BYTES,
    ),
    allowBinary: allowBinary === true,
  };
}

/**
 * Resolve per-thread pullback staging directory inside `<stateDir>/claude-runs/<safeKey>/mirror-pullback`.
 */
export function getPullbackDirForThread(threadOrId, overrideRunDir = '') {
  const explicitRunDir = String(overrideRunDir || '').trim();
  const runDir = explicitRunDir || getClaudeRunDir(threadOrId);
  return runDir ? join(runDir, PULLBACK_DIR_NAME) : '';
}

export function getPullbackBaselinePath(threadOrId, overrideRunDir = '') {
  const dir = getPullbackDirForThread(threadOrId, overrideRunDir);
  return dir ? join(dir, 'baseline.json') : '';
}

export function getPullbackPatchPath(threadOrId, overrideRunDir = '') {
  const dir = getPullbackDirForThread(threadOrId, overrideRunDir);
  return dir ? join(dir, 'patch.json') : '';
}

export function readPullbackBaseline(threadOrId, overrideRunDir = '') {
  const p = getPullbackBaselinePath(threadOrId, overrideRunDir);
  if (!p) return null;
  return safeReadJson(p);
}

export function readStagedPullbackPatch(threadOrId, overrideRunDir = '') {
  const p = getPullbackPatchPath(threadOrId, overrideRunDir);
  if (!p) return null;
  return safeReadJson(p);
}

export function discardStagedPullbackPatch(threadOrId, overrideRunDir = '') {
  const pullbackDir = getPullbackDirForThread(threadOrId, overrideRunDir);
  if (!pullbackDir) return false;
  const patchPath = join(pullbackDir, 'patch.json');
  const blobsDir = join(pullbackDir, 'blobs');
  let removed = false;
  try {
    if (existsSync(patchPath)) {
      unlinkSync(patchPath);
      removed = true;
    }
  } catch {
    // Ignore cleanup race
  }
  try {
    if (existsSync(blobsDir)) {
      rmSync(blobsDir, { recursive: true, force: true });
      removed = true;
    }
  } catch {
    // Ignore cleanup race
  }
  return removed;
}

/**
 * Validate a relative file path against traversal, reserved Windows names, 8.3 short names, and .git segments.
 */
export function validatePullbackRelativePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) {
    throw makePackerError('Pullback path must be a non-empty string.', 403, 'mirror_pullback_unsafe_path');
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    throw makePackerError('Pullback path contains control characters.', 403, 'mirror_pullback_unsafe_path');
  }
  if (rawPath.includes('\\')) {
    throw makePackerError(`Pullback path "${rawPath}" must use forward slashes only.`, 403, 'mirror_pullback_unsafe_path');
  }
  if (rawPath.startsWith('/') || rawPath.endsWith('/') || /^[A-Za-z]:/.test(rawPath) || rawPath.startsWith('//')) {
    throw makePackerError(`Pullback path "${rawPath}" must be relative without drive/UNC prefix.`, 403, 'mirror_pullback_unsafe_path');
  }
  if (rawPath.includes('//')) {
    throw makePackerError(`Pullback path "${rawPath}" contains empty segments.`, 403, 'mirror_pullback_unsafe_path');
  }
  const segs = rawPath.split('/');
  if (segs.length === 0) {
    throw makePackerError('Pullback path has no segments.', 403, 'mirror_pullback_unsafe_path');
  }
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') {
      throw makePackerError(`Pullback path "${rawPath}" contains traversal segment "${seg}".`, 403, 'mirror_pullback_unsafe_path');
    }
    if (HFS_IGNORABLE_UNICODE_RE.test(seg)) {
      throw makePackerError(`Pullback path "${rawPath}" contains forbidden invisible/ignorable Unicode characters.`, 403, 'mirror_pullback_unsafe_path');
    }
    if (WINDOWS_ILLEGAL_CHARS_RE.test(seg)) {
      throw makePackerError(`Pullback path "${rawPath}" contains illegal Windows/ADS character in "${seg}".`, 403, 'mirror_pullback_unsafe_path');
    }
    if (seg.toLowerCase() === '.git' || seg.normalize('NFKC').toLowerCase() === '.git') {
      throw makePackerError(`Pullback path "${rawPath}" targets forbidden .git directory.`, 403, 'mirror_pullback_git_path');
    }
    const trimmedReserved = seg.replace(/[. ]+$/, '');
    if (WINDOWS_RESERVED_NAME_RE.test(seg) || (trimmedReserved && WINDOWS_RESERVED_NAME_RE.test(trimmedReserved))) {
      throw makePackerError(`Pullback path "${rawPath}" contains Windows reserved name "${seg}".`, 403, 'mirror_pullback_windows_reserved');
    }
    if (WINDOWS_SHORT_NAME_RE.test(seg)) {
      throw makePackerError(`Pullback path "${rawPath}" contains Windows 8.3 short name "${seg}".`, 403, 'mirror_pullback_short_name');
    }
    if (seg.endsWith(' ') || (seg !== '.aptmirrorignore' && seg.endsWith('.') && seg.length > 1)) {
      throw makePackerError(`Pullback path "${rawPath}" has trailing dot or space segment "${seg}".`, 403, 'mirror_pullback_unsafe_path');
    }
  }
  return rawPath;
}

/**
 * Strictly verify that targetPath is a real, non-symlink linked Git worktree distinct from mainRepoRoot.
 */
export function assertValidLinkedGitWorktreeTarget(worktreePath, expectedMainRepoRoot = '') {
  const candidate = String(worktreePath || '').trim();
  if (!candidate || CONTROL_CHAR_RE.test(candidate)) {
    throw makePackerError(
      'Valid linked Git worktree path is required for mirror pullback.',
      400,
      'mirror_pullback_invalid_worktree',
    );
  }
  const resolved = resolve(candidate);
  const lst = safeLstat(resolved);
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
    throw makePackerError(
      `Target worktree "${candidate}" does not exist or is a symbolic link.`,
      403,
      'mirror_pullback_invalid_worktree',
    );
  }
  const worktreeRealPath = safeRealpath(resolved);
  if (!worktreeRealPath) {
    throw makePackerError(
      'Unable to resolve worktree realpath for mirror pullback.',
      403,
      'mirror_pullback_invalid_worktree',
    );
  }
  const rootSegs = worktreeRealPath.split(/[\\/]+/).filter(Boolean);
  if (rootSegs.some((seg) => WINDOWS_SHORT_NAME_RE.test(seg))) {
    throw makePackerError(
      'Worktree realpath contains forbidden Windows 8.3 short name.',
      403,
      'mirror_pullback_invalid_worktree',
    );
  }

  const dotGitPath = join(worktreeRealPath, '.git');
  const dotGitLst = safeLstat(dotGitPath);
  if (!dotGitLst || dotGitLst.isSymbolicLink() || !dotGitLst.isFile()) {
    throw makePackerError(
      `Refusing pullback to "${candidate}": target is not a linked Git worktree (.git must be a regular pointer file, never a main repo .git directory).`,
      403,
      'mirror_pullback_invalid_worktree',
    );
  }

  let dotGitText = '';
  try {
    dotGitText = readFileSync(dotGitPath, 'utf8');
  } catch {
    throw makePackerError(
      `Unable to read worktree .git pointer file in "${candidate}".`,
      403,
      'mirror_pullback_invalid_worktree',
    );
  }
  const m = /^\s*gitdir:\s*(.+?)\s*$/im.exec(dotGitText);
  if (!m || !m[1]) {
    throw makePackerError(
      `Invalid .git pointer content in "${candidate}".`,
      403,
      'mirror_pullback_invalid_worktree',
    );
  }
  const rawGitDir = m[1].trim();
  const absGitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(worktreeRealPath, rawGitDir);
  const gitDirLst = safeLstat(absGitDir);
  if (!gitDirLst || gitDirLst.isSymbolicLink() || !gitDirLst.isDirectory()) {
    throw makePackerError(
      `Linked worktree gitdir "${absGitDir}" is missing or invalid.`,
      403,
      'mirror_pullback_invalid_worktree',
    );
  }
  const realGitDir = safeRealpath(absGitDir);
  if (!realGitDir) {
    throw makePackerError('Unable to resolve linked worktree gitdir.', 403, 'mirror_pullback_invalid_worktree');
  }
  const gitdirBackFile = join(realGitDir, 'gitdir');
  const commonDirFile = join(realGitDir, 'commondir');
  if (!safeLstat(gitdirBackFile)?.isFile() || !safeLstat(commonDirFile)?.isFile()) {
    throw makePackerError(
      `Target "${candidate}" lacks linked worktree gitdir/commondir metadata.`,
      403,
      'mirror_pullback_invalid_worktree',
    );
  }

  let commonRel = '';
  try {
    commonRel = readFileSync(commonDirFile, 'utf8').trim();
  } catch {
    commonRel = '';
  }
  const commonGitDir = commonRel
    ? safeRealpath(isAbsolute(commonRel) ? resolve(commonRel) : resolve(realGitDir, commonRel))
    : null;
  if (!commonGitDir) {
    throw makePackerError('Unable to resolve main repository commondir from worktree.', 403, 'mirror_pullback_invalid_worktree');
  }
  const derivedMainRepoRoot = safeRealpath(dirname(commonGitDir)) || dirname(commonGitDir);
  if (normalizeForBoundaryCompare(worktreeRealPath) === normalizeForBoundaryCompare(derivedMainRepoRoot)) {
    throw makePackerError(
      'Refusing pullback: target worktree resolves to main repository checkout.',
      403,
      'mirror_pullback_invalid_worktree',
    );
  }

  const expectedMain = String(expectedMainRepoRoot || '').trim();
  if (expectedMain) {
    const expectedMainReal = safeRealpath(resolve(expectedMain));
    if (
      expectedMainReal &&
      normalizeForBoundaryCompare(worktreeRealPath) === normalizeForBoundaryCompare(expectedMainReal)
    ) {
      throw makePackerError(
        'Refusing pullback: target worktree equals main repository root.',
        403,
        'mirror_pullback_invalid_worktree',
      );
    }
    if (
      expectedMainReal &&
      normalizeForBoundaryCompare(derivedMainRepoRoot) !== normalizeForBoundaryCompare(expectedMainReal)
    ) {
      throw makePackerError(
        'Worktree main repository mismatch during pullback target verification.',
        403,
        'mirror_pullback_invalid_worktree',
      );
    }
  }

  return {
    worktreePath: resolved,
    worktreeRealPath,
    mainRepoRoot: derivedMainRepoRoot,
    gitDir: realGitDir,
  };
}

/**
 * Resolve a pullback target path inside worktreeRealPath while blocking symlink/junction ancestors and leaves.
 */
export function resolvePullbackTargetPath(worktreeRealPath, relPath) {
  const cleanRel = validatePullbackRelativePath(relPath);
  const rootReal = safeRealpathNative(worktreeRealPath);
  if (!rootReal) {
    throw makePackerError('Worktree root is inaccessible.', 403, 'mirror_pullback_invalid_worktree');
  }
  const segs = cleanRel.split('/');
  let cur = rootReal;
  const missingAncestors = [];
  let deepestExistingNative = rootReal;
  let deepestExistingSegCount = 0;

  for (let i = 0; i < segs.length - 1; i += 1) {
    const seg = segs[i];
    cur = join(cur, seg);
    const lst = safeLstat(cur);
    if (!lst) {
      for (let j = i; j < segs.length - 1; j += 1) {
        missingAncestors.push(join(rootReal, ...segs.slice(0, j + 1)));
      }
      break;
    }
    if (lst.isSymbolicLink()) {
      throw makePackerError(
        `Refusing symlink ancestor directory "${segs.slice(0, i + 1).join('/')}" in worktree.`,
        403,
        'mirror_pullback_symlink_escape',
      );
    }
    if (!lst.isDirectory()) {
      throw makePackerError(
        `Ancestor path "${segs.slice(0, i + 1).join('/')}" is not a directory.`,
        403,
        'mirror_pullback_unsafe_path',
      );
    }
    const curReal = safeRealpathNative(cur);
    if (!curReal || !isPathWithinRoot(curReal, rootReal)) {
      throw makePackerError(
        `Ancestor directory "${segs.slice(0, i + 1).join('/')}" resolves outside worktree (junction/symlink escape).`,
        403,
        'mirror_pullback_symlink_escape',
      );
    }
    const relCheck = relative(normalizeForBoundaryCompare(rootReal), normalizeForBoundaryCompare(curReal));
    if (
      relCheck
        .split(/[\\/]+/)
        .filter(Boolean)
        .some((s) => s.toLowerCase() === '.git' || WINDOWS_SHORT_NAME_RE.test(s))
    ) {
      throw makePackerError(
        `Ancestor resolves to forbidden .git or 8.3 short-name segment: "${cleanRel}".`,
        403,
        'mirror_pullback_symlink_escape',
      );
    }
    deepestExistingNative = curReal;
    deepestExistingSegCount = i + 1;
  }

  const absPath = resolve(rootReal, ...segs);
  if (!isPathWithinRoot(absPath, rootReal)) {
    throw makePackerError(`Target "${cleanRel}" escapes worktree root.`, 403, 'mirror_pullback_unsafe_path');
  }

  const computeAncDiskRel = () => {
    const ancRelRaw = relative(rootReal, deepestExistingNative);
    const ancSegs = ancRelRaw && ancRelRaw !== '.' ? ancRelRaw.split(/[\\/]+/).filter(Boolean) : [];
    return [...ancSegs, ...segs.slice(deepestExistingSegCount)].join('/');
  };

  const leafLst = safeLstat(absPath);
  if (!leafLst) {
    return {
      relPath: cleanRel,
      diskRealRelPath: computeAncDiskRel(),
      absPath,
      exists: false,
      mode: 0o644,
      missingAncestors,
    };
  }
  if (leafLst.isSymbolicLink()) {
    throw makePackerError(
      `Refusing symlinked target file "${cleanRel}".`,
      403,
      'mirror_pullback_symlink_escape',
    );
  }
  if (!leafLst.isFile()) {
    throw makePackerError(
      `Refusing non-regular file target "${cleanRel}".`,
      403,
      'mirror_pullback_unsafe_path',
    );
  }
  const leafReal = safeRealpathNative(absPath);
  if (!leafReal || !isPathWithinRoot(leafReal, rootReal)) {
    throw makePackerError(
      `Target file "${cleanRel}" resolves outside worktree root.`,
      403,
      'mirror_pullback_symlink_escape',
    );
  }
  const leafRelExact = relative(rootReal, leafReal);
  const leafRel = relative(normalizeForBoundaryCompare(rootReal), normalizeForBoundaryCompare(leafReal));
  if (
    leafRel
      .split(/[\\/]+/)
      .filter(Boolean)
      .some((s) => s.toLowerCase() === '.git' || WINDOWS_SHORT_NAME_RE.test(s))
  ) {
    throw makePackerError(
      `Target realpath "${cleanRel}" touches forbidden .git or 8.3 short-name path.`,
      403,
      'mirror_pullback_symlink_escape',
    );
  }

  return {
    relPath: cleanRel,
    diskRealRelPath: leafRelExact.split(/[\\/]+/).filter(Boolean).join('/'),
    absPath: leafReal,
    exists: true,
    size: Number(leafLst.size) || 0,
    mode: Number(leafLst.mode) & 0o777,
    missingAncestors,
  };
}

/**
 * Build POSIX shell command implementing zero-.git PT_PULL_V1 incremental diff extraction.
 */
export function buildMirrorPullRemoteCommand({
  mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot,
  repoHash,
  safeName,
  baseSnapshotOid,
  nonce = '',
  maxFiles = DEFAULT_PULLBACK_MAX_FILES,
  maxFileBytes = DEFAULT_PULLBACK_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_PULLBACK_MAX_TOTAL_BYTES,
} = {}) {
  const cleanMirrorRoot = validateClaudeSshMirrorRoot(mirrorRoot, { required: true });
  if (!CLAUDE_SSH_MIRROR_REPO_HASH_RE.test(String(repoHash || ''))) {
    throw makePackerError(`Invalid mirror repoHash "${String(repoHash || '')}".`, 400, 'mirror_pullback_invalid_args');
  }
  if (!CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(String(safeName || ''))) {
    throw makePackerError(`Invalid mirror safeName "${String(safeName || '')}".`, 400, 'mirror_pullback_invalid_args');
  }
  const cleanBaseOid = String(baseSnapshotOid || '').trim().toLowerCase();
  if (!CLAUDE_SSH_MIRROR_OID_RE.test(cleanBaseOid)) {
    throw makePackerError(`Invalid baseSnapshotOid "${String(baseSnapshotOid || '')}".`, 400, 'mirror_pullback_invalid_args');
  }
  const effectiveNonce = String(nonce || '').trim() || randomBytes(16).toString('hex');
  if (!/^[0-9a-f]{16,64}$/i.test(effectiveNonce)) {
    throw makePackerError('Invalid PT_PULL_V1 nonce.', 400, 'mirror_pullback_invalid_args');
  }
  const budget = resolvePullbackBudget({ maxFiles, maxFileBytes, maxTotalBytes });
  const mirrorExpr = formatPosixPathExpr(cleanMirrorRoot);

  const awkCountExpr = shellQuotePosix('/^:[0-7][0-7][0-7][0-7][0-7][0-7] /{c++} END{print c+0}');
  const awkOidsExpr = shellQuotePosix(
    '/^:[0-7][0-7][0-7][0-7][0-7][0-7] / && ($5 == "A" || $5 == "M") && ($2 == "100644" || $2 == "100755") { if (!seen[$4]++) print $4 }',
  );
  const awkCheckExpr = shellQuotePosix(
    '$1 != "blob" { exit 2 } $2 + 0 > mf { exit 3 } { tot += ($2 + 0); if (tot > mt) exit 4 }',
  );
  const batchCheckFmt = shellQuotePosix('%(objecttype) %(objectsize)');

  const scriptParts = [
    'umask 077',
    'LC_ALL=C',
    'export LC_ALL',
    `MIRROR_RAW=${mirrorExpr}`,
    'MIRROR_ROOT=$(cd "$MIRROR_RAW" 2>/dev/null && pwd -P) || { printf "PT_PULL_V1_ERR=missing_mirror\\n" >&2; exit 72; }',
    `BARE_DIR="$MIRROR_ROOT/${repoHash}.git"`,
    `SNAP_DIR="$MIRROR_ROOT/snapshots/${repoHash}/${safeName}"`,
    `BASE_OID=${shellQuotePosix(cleanBaseOid)}`,
    `PULL_NONCE=${shellQuotePosix(effectiveNonce)}`,
    `MAX_FILES=${budget.maxFiles}`,
    `MAX_FILE_BYTES=${budget.maxFileBytes}`,
    `MAX_TOTAL_BYTES=${budget.maxTotalBytes}`,
    '[ -d "$BARE_DIR/objects" ] && [ -d "$SNAP_DIR" ] || { printf "PT_PULL_V1_ERR=missing_mirror\\n" >&2; exit 72; }',
    'TMP=$(mktemp -d "${TMPDIR:-/tmp}/apt-pull.XXXXXX") || exit 73',
    'trap \'rm -rf "$TMP"\' EXIT',
    'trap \'exit 129\' HUP INT TERM',
    'GIT_SAFE_HOME="$TMP/home"',
    'mkdir -p "$GIT_SAFE_HOME" "$TMP/objects/info" "$TMP/objects/pack" || exit 73',
    'printf "%s\\n" "$BARE_DIR/objects" > "$TMP/objects/info/alternates" || exit 73',
    'pgit() { ( HOME="$GIT_SAFE_HOME"; XDG_CONFIG_HOME="$GIT_SAFE_HOME"; GIT_CONFIG_NOSYSTEM=1; GIT_CONFIG_GLOBAL=/dev/null; GIT_LFS_SKIP_SMUDGE=1; GIT_TERMINAL_PROMPT=0; GIT_DIR="$BARE_DIR"; GIT_WORK_TREE="$SNAP_DIR"; GIT_INDEX_FILE="$TMP/index"; GIT_OBJECT_DIRECTORY="$TMP/objects"; GIT_ALTERNATE_OBJECT_DIRECTORIES="$BARE_DIR/objects"; export HOME XDG_CONFIG_HOME GIT_CONFIG_NOSYSTEM GIT_CONFIG_GLOBAL GIT_LFS_SKIP_SMUDGE GIT_TERMINAL_PROMPT GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES; exec git -c core.bare=false -c core.quotepath=false -c core.autocrlf=false -c core.safecrlf=false -c core.symlinks=false -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.untrackedCache=false -c gc.auto=0 -c maintenance.auto=false "$@"; ) }',
    'pgit cat-file -e "$BASE_OID^{commit}" 2>/dev/null || { printf "PT_PULL_V1_ERR=missing_base_commit\\n" >&2; exit 74; }',
    'pgit read-tree "$BASE_OID" || exit 74',
    'pgit add -A || exit 75',
    'pgit diff-index --cached --raw -z --no-renames "$BASE_OID" > "$TMP/raw.z" || exit 76',
    'pgit diff-index --cached --numstat -z --no-renames "$BASE_OID" > "$TMP/num.z" || exit 76',
    'pgit diff-index --cached --raw --no-renames "$BASE_OID" > "$TMP/raw.txt" || exit 76',
    `ENTRY_COUNT=$(awk ${awkCountExpr} "$TMP/raw.txt")`,
    'if [ "$ENTRY_COUNT" -gt "$MAX_FILES" ]; then printf "PT_PULL_V1_ERR=budget_files_exceeded:%s\\n" "$ENTRY_COUNT" >&2; exit 77; fi',
    `awk ${awkOidsExpr} "$TMP/raw.txt" > "$TMP/oids.txt"`,
    `if [ -s "$TMP/oids.txt" ]; then pgit cat-file --batch-check=${batchCheckFmt} < "$TMP/oids.txt" > "$TMP/sizes.txt" || exit 78; awk -v mf="$MAX_FILE_BYTES" -v mt="$MAX_TOTAL_BYTES" ${awkCheckExpr} "$TMP/sizes.txt" || { rc=$?; printf "PT_PULL_V1_ERR=budget_bytes_exceeded:%s\\n" "$rc" >&2; exit 77; }; fi`,
    'RAW_LEN=$(wc -c < "$TMP/raw.z" | tr -d " \\t\\r\\n")',
    'NUM_LEN=$(wc -c < "$TMP/num.z" | tr -d " \\t\\r\\n")',
    'BATCH_COUNT=$(wc -l < "$TMP/oids.txt" | tr -d " \\t\\r\\n")',
    'printf "PT_PULL_V1\\nRAW_LEN=%s\\n" "$RAW_LEN"',
    'cat "$TMP/raw.z"',
    'printf "NUM_LEN=%s\\n" "$NUM_LEN"',
    'cat "$TMP/num.z"',
    'printf "BATCH_COUNT=%s\\n" "$BATCH_COUNT"',
    'if [ "$BATCH_COUNT" -gt 0 ]; then pgit cat-file --batch < "$TMP/oids.txt" || exit 78; fi',
    'printf "PT_PULL_V1_END %s\\n" "$PULL_NONCE"',
  ];

  const wrappedCommand = wrapPosixShCommand(scriptParts.join('; '));
  return {
    remoteCommand: wrappedCommand,
    nonce: effectiveNonce,
    baseSnapshotOid: cleanBaseOid,
    repoHash,
    safeName,
    budget,
  };
}

/**
 * Parse and authenticate raw Buffer stdout from PT_PULL_V1, verifying framing, nonce, UTF-8 NUL paths, and blob SHA-1s.
 */
export function parsePtPullV1Response(rawStdout, { expectedNonce, budget: rawBudget = {} } = {}) {
  const budget = resolvePullbackBudget(rawBudget);
  const nonce = String(expectedNonce || '').trim();
  if (!nonce) {
    throw makePackerError('Expected nonce is required to parse PT_PULL_V1.', 400, 'mirror_pullback_protocol_error');
  }
  const buf = Buffer.isBuffer(rawStdout) ? rawStdout : Buffer.from(rawStdout ?? '', 'utf8');
  let offset = 0;

  const readLine = (label) => {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) {
      throw makePackerError(
        `Truncated PT_PULL_V1 stream while reading ${label}.`,
        502,
        'mirror_pullback_protocol_error',
      );
    }
    if (nl > offset && buf[nl - 1] === 0x0d) {
      throw makePackerError(
        `Unexpected CR byte in PT_PULL_V1 header line (${label}).`,
        502,
        'mirror_pullback_protocol_error',
      );
    }
    const line = buf.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    return line;
  };

  const headerLine = readLine('header');
  if (headerLine !== PT_PULL_V1_HEADER) {
    throw makePackerError(
      'Invalid PT_PULL_V1 header frame.',
      502,
      'mirror_pullback_protocol_error',
    );
  }

  const rawLenLine = readLine('RAW_LEN');
  if (!rawLenLine.startsWith('RAW_LEN=')) {
    throw makePackerError('Missing RAW_LEN frame in PT_PULL_V1.', 502, 'mirror_pullback_protocol_error');
  }
  const rawLen = parseNonNegativeIntStrict(rawLenLine.slice('RAW_LEN='.length), 'RAW_LEN');
  if (rawLen > PULLBACK_RAW_MAX_BYTES) {
    throw makePackerError('PT_PULL_V1 RAW_LEN exceeds safety bound.', 422, 'mirror_pullback_budget_exceeded');
  }
  if (offset + rawLen > buf.length) {
    throw makePackerError('Truncated RAW_LEN payload in PT_PULL_V1.', 502, 'mirror_pullback_protocol_error');
  }
  const rawZBuf = buf.subarray(offset, offset + rawLen);
  offset += rawLen;

  const numLenLine = readLine('NUM_LEN');
  if (!numLenLine.startsWith('NUM_LEN=')) {
    throw makePackerError('Missing NUM_LEN frame in PT_PULL_V1.', 502, 'mirror_pullback_protocol_error');
  }
  const numLen = parseNonNegativeIntStrict(numLenLine.slice('NUM_LEN='.length), 'NUM_LEN');
  if (numLen > PULLBACK_RAW_MAX_BYTES) {
    throw makePackerError('PT_PULL_V1 NUM_LEN exceeds safety bound.', 422, 'mirror_pullback_budget_exceeded');
  }
  if (offset + numLen > buf.length) {
    throw makePackerError('Truncated NUM_LEN payload in PT_PULL_V1.', 502, 'mirror_pullback_protocol_error');
  }
  const numZBuf = buf.subarray(offset, offset + numLen);
  offset += numLen;

  const batchCountLine = readLine('BATCH_COUNT');
  if (!batchCountLine.startsWith('BATCH_COUNT=')) {
    throw makePackerError('Missing BATCH_COUNT frame in PT_PULL_V1.', 502, 'mirror_pullback_protocol_error');
  }
  const batchCount = parseNonNegativeIntStrict(batchCountLine.slice('BATCH_COUNT='.length), 'BATCH_COUNT');
  if (batchCount > budget.maxFiles) {
    throw makePackerError(
      `PT_PULL_V1 batch count (${batchCount}) exceeds limit (${budget.maxFiles}).`,
      422,
      'mirror_pullback_budget_exceeded',
    );
  }

  const blobsByOid = new Map();
  let totalBatchBytes = 0;
  for (let i = 0; i < batchCount; i += 1) {
    const metaLine = readLine(`batch-meta[${i}]`);
    const match = /^([0-9a-f]{40}) (blob|missing|[a-z]+) ?(\d*)$/.exec(metaLine);
    if (!match || match[2] !== 'blob') {
      throw makePackerError(
        `Unexpected object header in PT_PULL_V1 batch stream: "${metaLine.slice(0, 80)}".`,
        502,
        'mirror_pullback_protocol_error',
      );
    }
    const oid = match[1].toLowerCase();
    const byteSize = parseNonNegativeIntStrict(match[3], `batch[${i}].size`);
    if (byteSize > budget.maxFileBytes) {
      throw makePackerError(
        `Remote file blob ${oid} exceeds maxFileBytes (${byteSize} > ${budget.maxFileBytes}).`,
        422,
        'mirror_pullback_budget_exceeded',
      );
    }
    totalBatchBytes += byteSize;
    if (totalBatchBytes > budget.maxTotalBytes) {
      throw makePackerError(
        `Remote pullback total bytes exceed limit (${totalBatchBytes} > ${budget.maxTotalBytes}).`,
        422,
        'mirror_pullback_budget_exceeded',
      );
    }
    if (offset + byteSize + 1 > buf.length) {
      throw makePackerError(
        `Truncated blob payload for ${oid} in PT_PULL_V1.`,
        502,
        'mirror_pullback_protocol_error',
      );
    }
    const blobBytes = Buffer.from(buf.subarray(offset, offset + byteSize));
    offset += byteSize;
    if (buf[offset] !== 0x0a) {
      throw makePackerError(
        `Missing LF terminator after blob ${oid} in PT_PULL_V1.`,
        502,
        'mirror_pullback_protocol_error',
      );
    }
    offset += 1;

    const computedSha1 = gitBlobSha1Hex(blobBytes);
    if (computedSha1 !== oid) {
      throw makePackerError(
        `Git blob SHA-1 verification failed for ${oid}: computed ${computedSha1}.`,
        502,
        'mirror_pullback_integrity_error',
      );
    }
    blobsByOid.set(oid, blobBytes);
  }

  const endLine = readLine('end-nonce');
  const expectedEnd = `${PT_PULL_V1_END_PREFIX}${nonce}`;
  if (endLine !== expectedEnd) {
    throw makePackerError(
      'PT_PULL_V1 end-frame nonce verification failed.',
      502,
      'mirror_pullback_protocol_error',
    );
  }
  if (offset !== buf.length) {
    throw makePackerError(
      `Trailing unexpected bytes (${buf.length - offset}) after PT_PULL_V1 end frame.`,
      502,
      'mirror_pullback_protocol_error',
    );
  }

  // Parse raw.z (strict pairs of NUL-terminated tokens: metadata\0path\0)
  const rawTokens = [];
  if (rawZBuf.length > 0) {
    let p = 0;
    while (p < rawZBuf.length) {
      const nul = rawZBuf.indexOf(0x00, p);
      if (nul === -1) {
        throw makePackerError('Unterminated NUL token in PT_PULL_V1 raw stream.', 502, 'mirror_pullback_protocol_error');
      }
      rawTokens.push(rawZBuf.subarray(p, nul).toString('utf8'));
      p = nul + 1;
    }
    if (rawTokens.length % 2 !== 0) {
      throw makePackerError('Unpaired raw diff token count in PT_PULL_V1.', 502, 'mirror_pullback_protocol_error');
    }
  }

  // Parse numstat.z (strict NUL-terminated lines: added\tdeleted\tpath\0)
  const numstatByPath = new Map();
  if (numZBuf.length > 0) {
    let p = 0;
    while (p < numZBuf.length) {
      const nul = numZBuf.indexOf(0x00, p);
      if (nul === -1) {
        throw makePackerError('Unterminated NUL token in PT_PULL_V1 numstat stream.', 502, 'mirror_pullback_protocol_error');
      }
      const line = numZBuf.subarray(p, nul).toString('utf8');
      p = nul + 1;
      const firstTab = line.indexOf('\t');
      const secondTab = firstTab === -1 ? -1 : line.indexOf('\t', firstTab + 1);
      if (firstTab === -1 || secondTab === -1) {
        throw makePackerError('Malformed numstat entry in PT_PULL_V1.', 502, 'mirror_pullback_protocol_error');
      }
      const addStr = line.slice(0, firstTab);
      const delStr = line.slice(firstTab + 1, secondTab);
      const numPath = line.slice(secondTab + 1);
      const binaryNumstat = addStr === '-' || delStr === '-';
      numstatByPath.set(numPath, {
        addedLines: binaryNumstat ? null : Number(addStr) || 0,
        deletedLines: binaryNumstat ? null : Number(delStr) || 0,
        binaryNumstat,
      });
    }
  }

  const entries = [];
  let sumEffectiveBytes = 0;
  for (let i = 0; i < rawTokens.length; i += 2) {
    const meta = rawTokens[i];
    const relPath = rawTokens[i + 1];
    const metaMatch = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Za-z0-9]+)$/.exec(meta);
    if (!metaMatch) {
      throw makePackerError(`Malformed raw diff metadata "${meta}".`, 502, 'mirror_pullback_protocol_error');
    }
    const oldMode = metaMatch[1];
    const newMode = metaMatch[2];
    const oldOid = metaMatch[3].toLowerCase();
    const newOid = metaMatch[4].toLowerCase();
    const status = metaMatch[5].toUpperCase();
    if (!['A', 'M', 'D', 'T'].includes(status)) {
      throw makePackerError(`Unsupported PT_PULL_V1 status "${status}".`, 502, 'mirror_pullback_protocol_error');
    }

    let blobBuf = null;
    if ((status === 'A' || status === 'M') && (newMode === '100644' || newMode === '100755')) {
      if (!OID_LOWER_RE.test(newOid) || !blobsByOid.has(newOid)) {
        throw makePackerError(
          `Missing blob payload for ${status} "${relPath}" (${newOid}).`,
          502,
          'mirror_pullback_integrity_error',
        );
      }
      blobBuf = blobsByOid.get(newOid);
      sumEffectiveBytes += blobBuf.length;
      if (sumEffectiveBytes > budget.maxTotalBytes) {
        throw makePackerError(
          `Summed remote diff bytes exceed maxTotalBytes (${sumEffectiveBytes} > ${budget.maxTotalBytes}).`,
          422,
          'mirror_pullback_budget_exceeded',
        );
      }
    }

    const numInfo = numstatByPath.get(relPath) || { addedLines: 0, deletedLines: 0, binaryNumstat: false };
    entries.push({
      path: relPath,
      status,
      oldMode,
      newMode,
      oldOid,
      newOid,
      blobBuf,
      addedLines: numInfo.addedLines ?? 0,
      deletedLines: numInfo.deletedLines ?? 0,
      binaryNumstat: Boolean(numInfo.binaryNumstat),
    });
  }

  if (entries.length > budget.maxFiles) {
    throw makePackerError(
      `Remote diff file count (${entries.length}) exceeds maxFiles (${budget.maxFiles}).`,
      422,
      'mirror_pullback_budget_exceeded',
    );
  }

  return {
    ok: true,
    nonce,
    entryCount: entries.length,
    batchCount,
    totalBatchBytes,
    entries,
  };
}

/**
 * Generate a bounded line-level unified diff preview (with linear fallback above 250,000 DP cells).
 */
export function generateBoundedUnifiedDiff(filePath, beforeRaw, afterRaw, { isDeleted = false, isNew = false } = {}) {
  const beforeStr = normalizeEolToLfBuffer(Buffer.isBuffer(beforeRaw) ? beforeRaw : Buffer.from(beforeRaw || '', 'utf8')).toString('utf8');
  const afterStr = normalizeEolToLfBuffer(Buffer.isBuffer(afterRaw) ? afterRaw : Buffer.from(afterRaw || '', 'utf8')).toString('utf8');
  if (beforeStr === afterStr && !isNew && !isDeleted) {
    return { text: '', truncated: false };
  }

  const headerA = isNew ? '--- /dev/null' : `--- a/${filePath}`;
  const headerB = isDeleted ? '+++ /dev/null' : `+++ b/${filePath}`;
  const aLines = beforeStr === '' ? [] : beforeStr.split('\n');
  const bLines = afterStr === '' ? [] : afterStr.split('\n');
  const outLines = [headerA, headerB];
  let truncated = false;

  if (aLines.length * bLines.length > DIFF_DP_CELL_LIMIT) {
    let prefix = 0;
    const minLen = Math.min(aLines.length, bLines.length);
    while (prefix < minLen && aLines[prefix] === bLines[prefix]) prefix += 1;
    let suffix = 0;
    while (
      suffix < aLines.length - prefix &&
      suffix < bLines.length - prefix &&
      aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const aMidEnd = aLines.length - suffix;
    const bMidEnd = bLines.length - suffix;
    const ctxStart = Math.max(0, prefix - 3);
    const ctxEndA = Math.min(aLines.length, aMidEnd + 3);
    const ctxEndB = Math.min(bLines.length, bMidEnd + 3);
    outLines.push(`@@ -${ctxStart + 1},${ctxEndA - ctxStart} +${ctxStart + 1},${ctxEndB - ctxStart} @@`);
    for (let i = ctxStart; i < prefix; i += 1) outLines.push(` ${aLines[i]}`);
    for (let i = prefix; i < aMidEnd; i += 1) outLines.push(`-${aLines[i]}`);
    for (let i = prefix; i < bMidEnd; i += 1) outLines.push(`+${bLines[i]}`);
    for (let i = aMidEnd; i < ctxEndA; i += 1) outLines.push(` ${aLines[i]}`);
    truncated = true;
  } else {
    const m = aLines.length;
    const n = bLines.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aLines[i] === bLines[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    const ops = [];
    let i = 0;
    let j = 0;
    let lineNoA = 1;
    let lineNoB = 1;
    while (i < m && j < n) {
      if (aLines[i] === bLines[j]) {
        ops.push({ kind: ' ', line: aLines[i], oldNo: lineNoA, newNo: lineNoB });
        i += 1;
        j += 1;
        lineNoA += 1;
        lineNoB += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ kind: '-', line: aLines[i], oldNo: lineNoA, newNo: lineNoB });
        i += 1;
        lineNoA += 1;
      } else {
        ops.push({ kind: '+', line: bLines[j], oldNo: lineNoA, newNo: lineNoB });
        j += 1;
        lineNoB += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: '-', line: aLines[i], oldNo: lineNoA, newNo: lineNoB });
      i += 1;
      lineNoA += 1;
    }
    while (j < n) {
      ops.push({ kind: '+', line: bLines[j], oldNo: lineNoA, newNo: lineNoB });
      j += 1;
      lineNoB += 1;
    }

    const changedIdx = [];
    for (let k = 0; k < ops.length; k += 1) {
      if (ops[k].kind !== ' ') changedIdx.push(k);
    }
    if (changedIdx.length > 0) {
      let hunkStart = Math.max(0, changedIdx[0] - 3);
      let hunkEnd = Math.min(ops.length - 1, changedIdx[0] + 3);
      const flushHunk = (s, e) => {
        const oldStart = ops[s].oldNo;
        const newStart = ops[s].newNo;
        let oldCnt = 0;
        let newCnt = 0;
        const body = [];
        for (let k = s; k <= e; k += 1) {
          if (ops[k].kind === ' ' || ops[k].kind === '-') oldCnt += 1;
          if (ops[k].kind === ' ' || ops[k].kind === '+') newCnt += 1;
          body.push(`${ops[k].kind}${ops[k].line}`);
        }
        outLines.push(`@@ -${oldStart},${oldCnt} +${newStart},${newCnt} @@`);
        for (const bl of body) outLines.push(bl);
      };

      for (let c = 1; c < changedIdx.length; c += 1) {
        const sNext = Math.max(0, changedIdx[c] - 3);
        const eNext = Math.min(ops.length - 1, changedIdx[c] + 3);
        if (sNext <= hunkEnd + 1) {
          hunkEnd = Math.max(hunkEnd, eNext);
        } else {
          flushHunk(hunkStart, hunkEnd);
          hunkStart = sNext;
          hunkEnd = eNext;
        }
      }
      flushHunk(hunkStart, hunkEnd);
    }
  }

  let finalLines = outLines;
  if (finalLines.length > DIFF_PREVIEW_MAX_LINES) {
    finalLines = finalLines.slice(0, DIFF_PREVIEW_MAX_LINES);
    truncated = true;
  }
  let text = finalLines.join('\n');
  if (Buffer.byteLength(text, 'utf8') > DIFF_PREVIEW_MAX_BYTES) {
    text = Buffer.from(text, 'utf8').subarray(0, DIFF_PREVIEW_MAX_BYTES).toString('utf8');
    truncated = true;
  }
  if (truncated) {
    text = `${text}\n... [diff preview truncated]`;
  }
  return { text, truncated };
}

function createPullbackExcludeEvaluator(worktreeRealPath, extraExcludePatterns = []) {
  const ignorePatterns = loadAptMirrorIgnoreRules(worktreeRealPath);
  const validatedExtras = validateClaudeSshMirrorExcludePatterns(extraExcludePatterns || []);
  const combinedPatterns = [
    ...(Array.isArray(ignorePatterns) ? ignorePatterns : []),
    ...validatedExtras,
  ];
  const matchExactFn = compileMirrorIgnoreMatcher(combinedPatterns, { caseInsensitive: false });
  const matchCiFn = compileMirrorIgnoreMatcher(combinedPatterns, { caseInsensitive: true });
  return {
    matchFn: matchCiFn || matchExactFn,
    ignoreRuleCount: combinedPatterns.length,
    isExcluded(relPath) {
      const cand = String(relPath || '');
      const candLower = cand.toLowerCase();
      if (candLower === '.aptmirrorignore') {
        return {
          excluded: true,
          code: 'mirror_pullback_aptmirrorignore_file',
          reason: 'Modifying .aptmirrorignore from remote snapshot is forbidden.',
        };
      }
      const sensitiveOrig = isExcludedSensitiveOrLockPath(cand);
      const sensitiveLower = candLower !== cand ? isExcludedSensitiveOrLockPath(candLower) : null;
      const sensitiveCheck = sensitiveOrig?.excluded ? sensitiveOrig : sensitiveLower;
      if (sensitiveCheck?.excluded) {
        return {
          excluded: true,
          code: 'mirror_pullback_sensitive_path',
          reason: `Sensitive or locked path "${cand}" cannot be written back (${sensitiveCheck.reason || 'restricted'}).`,
        };
      }
      if (
        (typeof matchExactFn === 'function' && matchExactFn(cand)) ||
        (typeof matchCiFn === 'function' && (matchCiFn(cand) || matchCiFn(candLower)))
      ) {
        return {
          excluded: true,
          code: 'mirror_pullback_excluded_rule',
          reason: `Path "${cand}" matches Layer A mirror exclusion rules (.aptmirrorignore / mirrorExcludePatterns).`,
        };
      }
      return { excluded: false, code: '', reason: '' };
    },
  };
}

function inspectWorktreeFileForCas(worktreeRealPath, relPath) {
  try {
    const resolved = resolvePullbackTargetPath(worktreeRealPath, relPath);
    if (!resolved.exists) {
      return {
        ok: true,
        exists: false,
        absPath: resolved.absPath,
        diskRealRelPath: resolved.diskRealRelPath || resolved.relPath,
        mode: 0o644,
        localCasSha256: '',
        eolNormalizedSha256: '',
        eolStyle: 'empty',
        binary: false,
        buf: null,
        errorCode: '',
        errorReason: '',
      };
    }
    const buf = readFileSync(resolved.absPath);
    const eol = inspectBufferEol(buf);
    return {
      ok: true,
      exists: true,
      absPath: resolved.absPath,
      diskRealRelPath: resolved.diskRealRelPath || resolved.relPath,
      mode: resolved.mode ?? 0o644,
      localCasSha256: sha256BufferHex(buf),
      eolNormalizedSha256: sha256BufferHex(eol.normalizedBuf),
      eolStyle: eol.eolStyle,
      binary: eol.binary,
      buf,
      errorCode: '',
      errorReason: '',
    };
  } catch (err) {
    return {
      ok: false,
      exists: false,
      absPath: '',
      diskRealRelPath: '',
      mode: 0o644,
      localCasSha256: '',
      eolNormalizedSha256: '',
      eolStyle: 'empty',
      binary: false,
      buf: null,
      errorCode: err?.code || 'mirror_pullback_unsafe_target',
      errorReason: err?.message || 'Unsafe local target path.',
    };
  }
}

function evaluateEntrySecurityAndConflict({
  entry,
  baselineFiles,
  worktreeRealPath,
  excludeEval,
  budget,
}) {
  const rejectWith = (code, reason, diskInfo = null) => ({
    path: String(entry.path || ''),
    status: entry.status,
    oldMode: entry.oldMode,
    newMode: entry.newMode,
    oldOid: entry.oldOid,
    newOid: entry.newOid,
    addedLines: entry.addedLines || 0,
    deletedLines: entry.deletedLines || 0,
    rejected: true,
    rejectionCode: code,
    rejectionReason: reason,
    conflict: false,
    conflictReason: '',
    applicable: false,
    forceApplicable: false,
    localCasSha256: diskInfo?.localCasSha256 || '',
    baselineSha256: '',
    baselineEolStyle: '',
    targetWriteBuf: null,
    targetEolStyle: 'empty',
    targetSha256: '',
    diffPreview: '',
    diffTruncated: false,
  });

  // 1. Validate path syntax & reserved/8.3/.git
  let cleanRel = '';
  try {
    cleanRel = validatePullbackRelativePath(entry.path);
  } catch (err) {
    return rejectWith(err?.code || 'mirror_pullback_unsafe_path', err?.message || 'Unsafe pullback path.');
  }

  // 2. Reject typechange, symlink, submodule, executable-bit elevation
  if (entry.status === 'T' || entry.oldMode === '120000' || entry.newMode === '120000' || entry.oldMode === '160000' || entry.newMode === '160000') {
    if (entry.oldMode === '120000' || entry.newMode === '120000') {
      return rejectWith('mirror_pullback_symlink_rejected', `Refusing symlink entry "${cleanRel}" (mode 120000).`);
    }
    if (entry.oldMode === '160000' || entry.newMode === '160000') {
      return rejectWith('mirror_pullback_submodule_rejected', `Refusing submodule/gitlink entry "${cleanRel}" (mode 160000).`);
    }
    return rejectWith('mirror_pullback_typechange_rejected', `Refusing non-regular file typechange "${cleanRel}" (status T).`);
  }

  const baselineEntry =
    baselineFiles && Object.prototype.hasOwnProperty.call(baselineFiles, cleanRel)
      ? baselineFiles[cleanRel]
      : null;

  if (entry.status === 'A' && entry.newMode === '100755') {
    return rejectWith('mirror_pullback_exec_bit_rejected', `Refusing executable bit (100755) on new file "${cleanRel}".`);
  }
  if (entry.status === 'M') {
    const baselineWasExec = baselineEntry?.mode === '100755' || entry.oldMode === '100755';
    if (entry.newMode === '100755' && !baselineWasExec) {
      return rejectWith('mirror_pullback_exec_bit_rejected', `Refusing executable bit elevation (100644 -> 100755) on "${cleanRel}".`);
    }
    if (entry.newMode !== '100644' && entry.newMode !== '100755') {
      return rejectWith('mirror_pullback_invalid_mode', `Refusing unsupported file mode "${entry.newMode}" on "${cleanRel}".`);
    }
  }
  if (entry.status === 'D' && entry.oldMode !== '100644' && entry.oldMode !== '100755') {
    return rejectWith('mirror_pullback_invalid_mode', `Refusing delete on non-regular mode "${entry.oldMode}" for "${cleanRel}".`);
  }

  // 3. Reject sensitive / .aptmirrorignore / Layer A excluded paths
  const excl = excludeEval.isExcluded(cleanRel);
  if (excl.excluded) {
    return rejectWith(excl.code, excl.reason);
  }

  // 4. Inspect local worktree target (blocks symlink/junction escape on existing local ancestors or leaf)
  const diskInfo = inspectWorktreeFileForCas(worktreeRealPath, cleanRel);
  if (!diskInfo.ok) {
    return rejectWith(diskInfo.errorCode, diskInfo.errorReason);
  }
  if (diskInfo.diskRealRelPath && diskInfo.diskRealRelPath !== cleanRel) {
    const exclDisk = excludeEval.isExcluded(diskInfo.diskRealRelPath);
    if (exclDisk.excluded) {
      return rejectWith(exclDisk.code, exclDisk.reason, diskInfo);
    }
  }

  // 5. Binary & per-file byte limits for A / M
  let targetWriteBuf = null;
  let targetEolStyle = 'empty';
  let targetSha256 = '';
  if (entry.status === 'A' || entry.status === 'M') {
    const rawBlob = entry.blobBuf || Buffer.alloc(0);
    if (rawBlob.length > budget.maxFileBytes) {
      return rejectWith(
        'mirror_pullback_file_too_large',
        `File "${cleanRel}" (${rawBlob.length} bytes) exceeds maxFileBytes (${budget.maxFileBytes}).`,
        diskInfo,
      );
    }
    if (!budget.allowBinary && isBinaryBuffer(rawBlob)) {
      return rejectWith(
        'mirror_pullback_binary_rejected',
        `Refusing binary file writeback for "${cleanRel}".`,
        diskInfo,
      );
    }

    if (entry.status === 'A') {
      targetWriteBuf = budget.allowBinary && isBinaryBuffer(rawBlob) ? rawBlob : normalizeEolToLfBuffer(rawBlob);
    } else if (baselineEntry?.eolStyle === 'crlf') {
      targetWriteBuf = convertLfBufferToCrlf(rawBlob);
    } else if (baselineEntry?.eolStyle === 'lf') {
      targetWriteBuf = normalizeEolToLfBuffer(rawBlob);
    } else {
      targetWriteBuf = rawBlob;
    }

    if (targetWriteBuf.length > budget.maxFileBytes) {
      return rejectWith(
        'mirror_pullback_file_too_large',
        `File "${cleanRel}" exceeds maxFileBytes after EOL normalization.`,
        diskInfo,
      );
    }
    const targetEol = inspectBufferEol(targetWriteBuf);
    targetEolStyle = targetEol.eolStyle;
    targetSha256 = sha256BufferHex(targetWriteBuf);
  }

  // 6. CRLF-friendly local concurrent modification conflict detection
  let conflict = false;
  let conflictReason = '';
  if (entry.status === 'A') {
    if (diskInfo.exists) {
      conflict = true;
      conflictReason = 'local_file_exists';
    }
  } else if (entry.status === 'M' || entry.status === 'D') {
    if (!baselineEntry) {
      conflict = true;
      conflictReason = 'missing_baseline_entry';
    } else if (!diskInfo.exists) {
      conflict = true;
      conflictReason = 'local_deleted';
    } else {
      const exactMatch = diskInfo.localCasSha256 === baselineEntry.diskSha256;
      const eolEquivalentMatch =
        !diskInfo.binary &&
        !baselineEntry.binary &&
        baselineEntry.eolNormalizedSha256 &&
        diskInfo.eolNormalizedSha256 === baselineEntry.eolNormalizedSha256;
      if (!exactMatch && !eolEquivalentMatch) {
        conflict = true;
        conflictReason = 'local_modified';
      }
    }
  }

  const isExecSensitive =
    isExecSensitiveConfigPath(cleanRel) ||
    Boolean(diskInfo.diskRealRelPath && isExecSensitiveConfigPath(diskInfo.diskRealRelPath));
  if (isExecSensitive) {
    conflict = true;
    conflictReason = conflictReason || 'exec_sensitive_review';
  }

  const diffRes = generateBoundedUnifiedDiff(
    cleanRel,
    diskInfo.exists ? diskInfo.buf : '',
    targetWriteBuf || '',
    { isNew: entry.status === 'A', isDeleted: entry.status === 'D' },
  );

  return {
    path: cleanRel,
    status: entry.status,
    oldMode: entry.oldMode,
    newMode: entry.newMode,
    oldOid: entry.oldOid,
    newOid: entry.newOid,
    addedLines: entry.addedLines || 0,
    deletedLines: entry.deletedLines || 0,
    rejected: false,
    rejectionCode: '',
    rejectionReason: '',
    conflict,
    conflictReason,
    execSensitive: isExecSensitive,
    applicable: !conflict,
    forceApplicable: true,
    localCasSha256: diskInfo.localCasSha256,
    baselineSha256: baselineEntry?.diskSha256 || '',
    baselineEolStyle: baselineEntry?.eolStyle || '',
    targetWriteBuf,
    targetEolStyle,
    targetSha256,
    diffPreview: diffRes.text,
    diffTruncated: diffRes.truncated,
  };
}

function runSshCommandCaptureBuffer(sshBinary, sshArgs, { env, timeoutMs, maxBytes, spawnFn = null, execFileFn = execFile } = {}) {
  if (typeof spawnFn === 'function') {
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const chunks = [];
      const errChunks = [];
      let totalBytes = 0;
      let timer = null;
      let child = null;

      const finish = (err, res) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) rejectPromise(err);
        else resolvePromise(res);
      };

      try {
        child = spawnFn(sshBinary, sshArgs, {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (spawnErr) {
        finish(spawnErr);
        return;
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          try {
            child.kill('SIGTERM');
          } catch {
            // Ignore kill error
          }
          finish(
            makePackerError('SSH pullback command timed out.', 504, 'mirror_pullback_ssh_timeout'),
          );
        }, timeoutMs);
      }

      child.stdout?.on('data', (chunk) => {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += b.length;
        if (maxBytes > 0 && totalBytes > maxBytes) {
          try {
            child.kill('SIGTERM');
          } catch {
            // Ignore kill error
          }
          finish(
            makePackerError(
              `Remote PT_PULL_V1 stream exceeded capture limit (${maxBytes} bytes).`,
              422,
              'mirror_pullback_budget_exceeded',
            ),
          );
          return;
        }
        chunks.push(b);
      });

      child.stderr?.on('data', (chunk) => {
        if (errChunks.reduce((acc, c) => acc + c.length, 0) < 32 * 1024) {
          errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      });

      child.on('error', (err) => {
        finish(err);
      });

      child.on('close', (code, signal) => {
        const stdoutBuf = Buffer.concat(chunks);
        const stderrText = Buffer.concat(errChunks).toString('utf8');
        finish(null, {
          ok: code === 0 && !signal,
          exitCode: code,
          signal: signal || null,
          stdout: stdoutBuf,
          stderr: stderrText,
        });
      });
    });
  }

  return new Promise((resolvePromise) => {
    execFileFn(
      sshBinary,
      sshArgs,
      {
        env,
        timeout: timeoutMs,
        maxBuffer: maxBytes,
        encoding: 'buffer',
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const stdoutBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
        const stderrText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '');
        if (!err) {
          resolvePromise({ ok: true, exitCode: 0, signal: null, stdout: stdoutBuf, stderr: stderrText });
          return;
        }
        const exitCode = typeof err.code === 'number' ? err.code : null;
        resolvePromise({
          ok: false,
          exitCode,
          signal: err.signal || null,
          stdout: stdoutBuf,
          stderr: stderrText || err.message || '',
          error: err,
        });
      },
    );
  });
}

/**
 * Pull raw remote snapshot deltas via PT_PULL_V1 over SSH and parse/verify them.
 */
export async function pullRemoteMirrorChanges({
  threadId,
  host,
  port = null,
  sshBinaryPath = '',
  mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot,
  connectTimeoutSec = CLAUDE_SSH_DEFAULTS.connectTimeoutSec,
  baseSnapshotOid = '',
  mainRepoRoot = '',
  repoHash = '',
  safeName = '',
  maxFiles = DEFAULT_PULLBACK_MAX_FILES,
  maxFileBytes = DEFAULT_PULLBACK_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_PULLBACK_MAX_TOTAL_BYTES,
  allowBinary = false,
  baselineRunDir = '',
  env = process.env,
  platform = process.platform,
  execFileFn = execFile,
  execFileSyncFn = undefined,
  spawnFn = null,
  skipSystemPathLookup = false,
  resolveSshExecutableFn = resolveSshExecutable,
} = {}) {
  const baseline = readPullbackBaseline(threadId, baselineRunDir);
  const validHost = validateClaudeSshHost(host, { required: true });
  const validPort = validateClaudeSshPort(port);
  const effectiveMirrorRoot = validateClaudeSshMirrorRoot(
    mirrorRoot || baseline?.mirrorRoot || CLAUDE_SSH_DEFAULTS.mirrorRoot,
    { required: true },
  );
  const effectiveRepoHash =
    String(repoHash || baseline?.repoHash || '').trim() ||
    (mainRepoRoot ? buildRemoteMirrorRepoHash(mainRepoRoot) : '');
  const effectiveSafeName = String(safeName || baseline?.safeName || '').trim() || sanitizeRemoteMirrorSnapshotName(threadId);
  const effectiveBaseOid = String(baseSnapshotOid || baseline?.baseSnapshotOid || '').trim().toLowerCase();
  if (!CLAUDE_SSH_MIRROR_OID_RE.test(effectiveBaseOid)) {
    throw makePackerError('Missing or invalid baseSnapshotOid for mirror pullback.', 400, 'mirror_pullback_missing_baseline');
  }

  const budget = resolvePullbackBudget({ maxFiles, maxFileBytes, maxTotalBytes, allowBinary });
  const sshExe = resolveSshExecutableFn({
    configuredPath: sshBinaryPath,
    platform,
    env,
    ...(execFileSyncFn ? { execFileSyncFn } : {}),
    skipSystemPathLookup,
  });
  if (!sshExe?.found || !sshExe?.binaryPath) {
    throw makePackerError('OpenSSH client executable not found for mirror pullback.', 400, 'claude_ssh_binary_missing');
  }

  const { remoteCommand, nonce } = buildMirrorPullRemoteCommand({
    mirrorRoot: effectiveMirrorRoot,
    repoHash: effectiveRepoHash,
    safeName: effectiveSafeName,
    baseSnapshotOid: effectiveBaseOid,
    maxFiles: budget.maxFiles,
    maxFileBytes: budget.maxFileBytes,
    maxTotalBytes: budget.maxTotalBytes,
  });

  const sshArgs = buildSshTransportArgs({
    host: validHost,
    port: validPort,
    connectTimeoutSec,
    remoteCommand,
  });
  const childEnv = buildSanitizedSubprocessEnv(env);
  const timeoutMs = Math.max((Number(connectTimeoutSec) || 10) * 1000 + 60_000, 90_000);
  const maxCaptureBytes = budget.maxTotalBytes + PULLBACK_STREAM_OVERHEAD_BYTES;

  const sshRes = await runSshCommandCaptureBuffer(sshExe.binaryPath, sshArgs, {
    env: childEnv,
    timeoutMs,
    maxBytes: maxCaptureBytes,
    spawnFn: spawnFn || (execFileFn === execFile ? spawn : null),
    execFileFn,
  });

  if (!sshRes.ok) {
    if (sshRes.exitCode === 77 || sshRes.stderr.includes('PT_PULL_V1_ERR=budget_')) {
      throw makePackerError(
        `Remote mirror pullback exceeded safety budget: ${redactPotentialSecrets(sshRes.stderr).slice(0, 240)}`,
        422,
        'mirror_pullback_budget_exceeded',
      );
    }
    if (sshRes.exitCode === 72 || sshRes.stderr.includes('PT_PULL_V1_ERR=missing_mirror')) {
      throw makePackerError(
        'Remote mirror bare repository or snapshot directory is missing.',
        404,
        'mirror_pullback_missing_remote_snapshot',
      );
    }
    throw makePackerError(
      `SSH mirror pullback failed: ${redactPotentialSecrets(sshRes.stderr || 'SSH transport error').slice(0, 280)}`,
      502,
      'mirror_pullback_ssh_failed',
    );
  }

  const parsed = parsePtPullV1Response(sshRes.stdout, {
    expectedNonce: nonce,
    budget,
  });

  return {
    ...parsed,
    baseSnapshotOid: effectiveBaseOid,
    repoHash: effectiveRepoHash,
    safeName: effectiveSafeName,
    mirrorRoot: effectiveMirrorRoot,
    baseline,
  };
}

/**
 * Persist evaluated diff entries and staged target blobs atomically under `<pullbackDir>`.
 */
export function stageMirrorPullbackResult({
  threadId,
  baselineRunDir = '',
  turnSeq = 1,
  baseSnapshotOid = '',
  baseTreeOid = '',
  worktreePath = '',
  worktreeRealPath = '',
  mainRepoRoot = '',
  evaluatedEntries = [],
  mirrorWriteMode = 'review_patch',
  statusOverride = '',
  budget = null,
} = {}) {
  const pullbackDir = getPullbackDirForThread(threadId, baselineRunDir);
  if (!pullbackDir) {
    throw makePackerError('Unable to resolve pullback state directory for thread.', 400, 'mirror_pullback_invalid_args');
  }
  const patchId = `patch-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const blobsDir = join(pullbackDir, 'blobs');
  const patchBlobsDir = join(blobsDir, patchId);
  try {
    if (existsSync(blobsDir)) {
      rmSync(blobsDir, { recursive: true, force: true });
    }
  } catch {
    // Ignore stale blob cleanup errors
  }

  let conflictCount = 0;
  let rejectedCount = 0;
  let addedCount = 0;
  let modifiedCount = 0;
  let deletedCount = 0;

  const persistedEntries = evaluatedEntries.map((item, idx) => {
    if (item.status === 'A') addedCount += 1;
    else if (item.status === 'M') modifiedCount += 1;
    else if (item.status === 'D') deletedCount += 1;
    if (item.rejected) rejectedCount += 1;
    if (item.conflict) conflictCount += 1;

    let targetBlobRelPath = '';
    if (!item.rejected && (item.status === 'A' || item.status === 'M') && Buffer.isBuffer(item.targetWriteBuf)) {
      const hashPrefix = (item.targetSha256 || sha256BufferHex(item.targetWriteBuf)).slice(0, 12);
      const blobFileName = `${String(idx).padStart(4, '0')}-${hashPrefix}.bin`;
      targetBlobRelPath = `blobs/${patchId}/${blobFileName}`;
      mkdirSync(patchBlobsDir, { recursive: true, mode: 0o700 });
      writeBytesAtomicWxSync(join(pullbackDir, targetBlobRelPath), item.targetWriteBuf);
    }

    return {
      index: idx,
      path: item.path,
      status: item.status,
      oldMode: item.oldMode,
      newMode: item.newMode,
      oldOid: item.oldOid,
      newOid: item.newOid,
      addedLines: item.addedLines || 0,
      deletedLines: item.deletedLines || 0,
      targetBlobRelPath,
      targetByteSize: Buffer.isBuffer(item.targetWriteBuf) ? item.targetWriteBuf.length : 0,
      targetSha256: item.targetSha256 || '',
      targetEolStyle: item.targetEolStyle || 'empty',
      baselineSha256: item.baselineSha256 || '',
      baselineEolStyle: item.baselineEolStyle || '',
      localCasSha256: item.localCasSha256 || '',
      conflict: Boolean(item.conflict),
      conflictReason: item.conflictReason || '',
      execSensitive: Boolean(item.execSensitive),
      rejected: Boolean(item.rejected),
      rejectionCode: item.rejectionCode || '',
      rejectionReason: item.rejectionReason || '',
      applicable: Boolean(item.applicable),
      forceApplicable: Boolean(item.forceApplicable),
      resolution: item.rejected ? 'rejected' : 'pending',
      diffPreview: item.diffPreview || '',
      diffTruncated: Boolean(item.diffTruncated),
    };
  });

  const derivedStatus =
    statusOverride ||
    (persistedEntries.length === 0
      ? 'clean'
      : rejectedCount > 0 || conflictCount > 0
        ? 'pending_conflict'
        : 'pending_review');

  const nowIso = new Date().toISOString();
  const patchDoc = {
    version: 1,
    patchId,
    threadId: String(threadId || ''),
    turnSeq: Number(turnSeq) || 1,
    status: derivedStatus,
    mirrorWriteMode,
    baseSnapshotOid,
    baseTreeOid,
    worktreePath,
    worktreeRealPath,
    mainRepoRoot,
    fileCount: persistedEntries.length,
    conflictCount,
    rejectedCount,
    addedCount,
    modifiedCount,
    deletedCount,
    budget: resolvePullbackBudget(budget || {}),
    createdAt: nowIso,
    updatedAt: nowIso,
    entries: persistedEntries,
  };

  writeJsonFileAtomicWxSync(join(pullbackDir, 'patch.json'), patchDoc);
  return patchDoc;
}

/**
 * Atomically apply validated pullback entries to the local linked Git worktree with full rollback on I/O failure.
 */
export function applyPullbackChangesToWorktree({
  worktreePath,
  expectedMainRepoRoot = '',
  entries = [],
  pullbackDir = '',
  mirrorExcludePatterns = [],
  budget: rawBudget = {},
  expectedLocalCasByPath = null,
  forceConflictApply = false,
  requireExpectedCasForForce = true,
  invalidateCacheFn = null,
  fsHooks = null,
} = {}) {
  const budget = resolvePullbackBudget(rawBudget);
  const target = assertValidLinkedGitWorktreeTarget(worktreePath, expectedMainRepoRoot);
  const excludeEval = createPullbackExcludeEvaluator(target.worktreeRealPath, mirrorExcludePatterns);

  if (entries.length > budget.maxFiles) {
    throw makePackerError(
      `Batch apply count (${entries.length}) exceeds maxFiles (${budget.maxFiles}).`,
      422,
      'mirror_pullback_budget_exceeded',
    );
  }

  const seenPaths = new Set();
  const preparedOps = [];
  let totalWriteBytes = 0;

  // Phase 0: Strict full pre-validation & live CAS check before ANY filesystem mutation
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.rejected) {
      throw makePackerError(
        `Refusing security-rejected entry "${entry?.path || ''}": ${entry?.rejectionReason || entry?.rejectionCode || 'rejected'}.`,
        403,
        entry?.rejectionCode || 'mirror_pullback_security_rejected',
      );
    }

    const cleanRel = validatePullbackRelativePath(entry.path);
    const lowerKey = cleanRel.toLowerCase();
    if (seenPaths.has(lowerKey)) {
      throw makePackerError(`Duplicate pullback entry path "${cleanRel}".`, 400, 'mirror_pullback_duplicate_path');
    }
    seenPaths.add(lowerKey);

    if (entry.status === 'T' || entry.oldMode === '120000' || entry.newMode === '120000' || entry.oldMode === '160000' || entry.newMode === '160000') {
      throw makePackerError(`Refusing forbidden git entry type/mode on "${cleanRel}".`, 403, 'mirror_pullback_security_rejected');
    }
    if (entry.status === 'A' && entry.newMode === '100755') {
      throw makePackerError(`Refusing executable bit on new file "${cleanRel}".`, 403, 'mirror_pullback_exec_bit_rejected');
    }
    if (entry.status === 'M' && entry.newMode === '100755' && entry.oldMode !== '100755') {
      throw makePackerError(`Refusing executable bit elevation on "${cleanRel}".`, 403, 'mirror_pullback_exec_bit_rejected');
    }

    const excl = excludeEval.isExcluded(cleanRel);
    if (excl.excluded) {
      throw makePackerError(excl.reason, 403, excl.code);
    }

    const targetPathInfo = resolvePullbackTargetPath(target.worktreeRealPath, cleanRel);
    if (targetPathInfo.diskRealRelPath && targetPathInfo.diskRealRelPath !== cleanRel) {
      const exclReal = excludeEval.isExcluded(targetPathInfo.diskRealRelPath);
      if (exclReal.excluded) {
        throw makePackerError(exclReal.reason, 403, exclReal.code);
      }
    }
    let liveCasSha256 = '';
    let existingBuf = null;
    if (targetPathInfo.exists) {
      existingBuf = readFileSync(targetPathInfo.absPath);
      liveCasSha256 = sha256BufferHex(existingBuf);
    }

    if (forceConflictApply) {
      if (requireExpectedCasForForce) {
        if (
          !expectedLocalCasByPath ||
          !Object.prototype.hasOwnProperty.call(expectedLocalCasByPath, cleanRel)
        ) {
          throw makePackerError(
            `force_apply requires expectedLocalCasSha256 for "${cleanRel}".`,
            409,
            'mirror_pullback_cas_mismatch',
            { path: cleanRel, actualLocalCasSha256: liveCasSha256 },
          );
        }
        const expectedCas = String(expectedLocalCasByPath[cleanRel] ?? '');
        if (expectedCas !== liveCasSha256) {
          throw makePackerError(
            `Local file "${cleanRel}" changed since preview (expected CAS "${expectedCas}", actual "${liveCasSha256}").`,
            409,
            'mirror_pullback_cas_mismatch',
            { path: cleanRel, expectedLocalCasSha256: expectedCas, actualLocalCasSha256: liveCasSha256 },
          );
        }
      }
    } else {
      if (entry.conflict) {
        throw makePackerError(
          `Cannot apply conflicting change "${cleanRel}" (${entry.conflictReason || 'conflict'}) without force_apply.`,
          409,
          'mirror_pullback_conflict',
          { path: cleanRel, conflictReason: entry.conflictReason || 'conflict' },
        );
      }
      if (
        entry.localCasSha256 !== undefined &&
        String(entry.localCasSha256 || '') !== liveCasSha256
      ) {
        throw makePackerError(
          `Local file "${cleanRel}" changed on disk after pullback staging (CAS mismatch).`,
          409,
          'mirror_pullback_cas_mismatch',
          { path: cleanRel, expectedLocalCasSha256: String(entry.localCasSha256 || ''), actualLocalCasSha256: liveCasSha256 },
        );
      }
    }

    let writeBuf = null;
    if (entry.status === 'A' || entry.status === 'M') {
      if (Buffer.isBuffer(entry.targetWriteBuf)) {
        writeBuf = entry.targetWriteBuf;
      } else if (entry.targetBlobRelPath && pullbackDir) {
        writeBuf = readFileSync(join(pullbackDir, entry.targetBlobRelPath));
      } else {
        throw makePackerError(`Missing staged target blob for "${cleanRel}".`, 500, 'mirror_pullback_missing_blob');
      }
      if (writeBuf.length > budget.maxFileBytes) {
        throw makePackerError(`Write payload for "${cleanRel}" exceeds maxFileBytes.`, 422, 'mirror_pullback_budget_exceeded');
      }
      if (!budget.allowBinary && isBinaryBuffer(writeBuf)) {
        throw makePackerError(`Refusing binary writeback for "${cleanRel}".`, 403, 'mirror_pullback_binary_rejected');
      }
      totalWriteBytes += writeBuf.length;
      if (totalWriteBytes > budget.maxTotalBytes) {
        throw makePackerError('Total writeback bytes exceed maxTotalBytes.', 422, 'mirror_pullback_budget_exceeded');
      }
    }

    preparedOps.push({
      index: i,
      entry,
      relPath: cleanRel,
      status: entry.status,
      absPath: targetPathInfo.absPath,
      existedBefore: targetPathInfo.exists,
      origPosixMode: targetPathInfo.exists ? (Number(targetPathInfo.mode) & 0o777) : 0o644,
      targetPosixMode: targetPathInfo.exists ? (Number(targetPathInfo.mode) & 0o777) : 0o644,
      backupBuf: existingBuf,
      missingAncestors: targetPathInfo.missingAncestors,
      writeBuf,
      stagedTmpPath: '',
    });
  }

  // Phase 1: Create needed parent directories & write same-dir temp files (no target file modified yet)
  const createdDirs = [];
  const createdDirSet = new Set();
  const cleanupTempFiles = () => {
    for (const op of preparedOps) {
      if (op.stagedTmpPath) {
        try {
          unlinkSync(op.stagedTmpPath);
        } catch {
          // Ignore temp cleanup failure
        }
        op.stagedTmpPath = '';
      }
    }
  };
  const cleanupCreatedDirs = () => {
    for (let k = createdDirs.length - 1; k >= 0; k -= 1) {
      try {
        rmdirSync(createdDirs[k]);
      } catch {
        // Only removes empty dirs we created
      }
    }
  };

  try {
    for (const op of preparedOps) {
      if (op.status === 'A' || op.status === 'M') {
        for (const dirCandidate of op.missingAncestors) {
          if (!existsSync(dirCandidate) && !createdDirSet.has(dirCandidate)) {
            mkdirSync(dirCandidate, { recursive: false });
            createdDirSet.add(dirCandidate);
            createdDirs.push(dirCandidate);
          }
        }
        const parentDir = dirname(op.absPath);
        const tmpPath = join(parentDir, `.apt-pull-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
        const writeMode = Number.isInteger(op.targetPosixMode) ? op.targetPosixMode & 0o777 : 0o644;
        let fd = null;
        try {
          fd = openSync(tmpPath, 'wx', writeMode);
          let off = 0;
          while (off < op.writeBuf.length) {
            off += writeSync(fd, op.writeBuf, off, op.writeBuf.length - off);
          }
          if (process.platform !== 'win32') {
            try {
              fchmodSync(fd, writeMode);
            } catch {
              // Best-effort POSIX permission preserve on platforms supporting fchmod
            }
          }
          if (typeof fsHooks?.onTempFileWritten === 'function') {
            fsHooks.onTempFileWritten(op, writeMode, tmpPath);
          }
          closeSync(fd);
          fd = null;
        } catch (stageErr) {
          if (fd !== null) {
            try {
              closeSync(fd);
            } catch {
              // Ignore
            }
          }
          try {
            unlinkSync(tmpPath);
          } catch {
            // Ignore
          }
          throw stageErr;
        }
        op.stagedTmpPath = tmpPath;
      }
    }
  } catch (prepErr) {
    cleanupTempFiles();
    cleanupCreatedDirs();
    throw makePackerError(
      `Mirror pullback staging failed before commit: ${prepErr?.message || 'write error'}`,
      500,
      'mirror_pullback_stage_failed',
    );
  }

  // Phase 2: Atomic swap / unlink commit with full reverse rollback on any error
  const committedOps = [];
  try {
    for (const op of preparedOps) {
      if (typeof fsHooks?.beforeCommitOp === 'function') {
        fsHooks.beforeCommitOp(op);
      }
      if (op.status === 'A' || op.status === 'M') {
        if (typeof fsHooks?.renameSync === 'function') {
          fsHooks.renameSync(op.stagedTmpPath, op.absPath, op);
        } else {
          renameSync(op.stagedTmpPath, op.absPath);
        }
        op.stagedTmpPath = '';
        committedOps.push(op);
      } else if (op.status === 'D') {
        if (op.existedBefore) {
          if (typeof fsHooks?.unlinkSync === 'function') {
            fsHooks.unlinkSync(op.absPath, op);
          } else {
            unlinkSync(op.absPath);
          }
        }
        committedOps.push(op);
      }
    }
  } catch (commitErr) {
    let rollbackOk = true;
    const rollbackErrors = [];
    for (let k = committedOps.length - 1; k >= 0; k -= 1) {
      const doneOp = committedOps[k];
      try {
        if (doneOp.existedBefore) {
          const rollbackMode = Number.isInteger(doneOp.origPosixMode)
            ? doneOp.origPosixMode & 0o777
            : 0o644;
          writeBytesAtomicWxSync(doneOp.absPath, doneOp.backupBuf, { mode: rollbackMode });
          if (typeof fsHooks?.onRollbackFile === 'function') {
            fsHooks.onRollbackFile(doneOp, rollbackMode);
          }
        } else if (existsSync(doneOp.absPath)) {
          unlinkSync(doneOp.absPath);
        }
      } catch (rbErr) {
        rollbackOk = false;
        rollbackErrors.push(`${doneOp.relPath}: ${rbErr?.message || 'rollback failed'}`);
      }
    }
    cleanupTempFiles();
    cleanupCreatedDirs();
    if (typeof invalidateCacheFn === 'function') {
      try {
        invalidateCacheFn(target.worktreeRealPath);
      } catch {
        // Ignore cache invalidation error during failure path
      }
    }
    throw makePackerError(
      rollbackOk
        ? `Mirror pullback write failed and rolled back cleanly: ${commitErr?.message || 'I/O error'}`
        : `Mirror pullback write failed and rollback reported errors (${rollbackErrors.join('; ')}): ${commitErr?.message || 'I/O error'}`,
      500,
      'mirror_pullback_apply_rollback',
      { rollbackOk, appliedBeforeFailure: committedOps.length },
    );
  }

  if (typeof invalidateCacheFn === 'function') {
    try {
      invalidateCacheFn(target.worktreeRealPath);
    } catch {
      // Ignore cache invalidation errors
    }
  }

  return {
    ok: true,
    appliedCount: committedOps.length,
    appliedPaths: committedOps.map((op) => op.relPath),
    worktreeRealPath: target.worktreeRealPath,
  };
}

/**
 * Full pullback pipeline for a turn: run PT_PULL_V1, evaluate security/CRLF/conflicts, and either auto-apply or stage.
 */
export async function pullAndResolveMirrorTurn({
  threadId,
  host,
  port = null,
  sshBinaryPath = '',
  mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot,
  connectTimeoutSec = CLAUDE_SSH_DEFAULTS.connectTimeoutSec,
  mirrorWriteMode = 'review_patch',
  forceReview = false,
  worktreePath = '',
  mainRepoRoot = '',
  turnSeq = 1,
  mirrorExcludePatterns = [],
  maxFiles = DEFAULT_PULLBACK_MAX_FILES,
  maxFileBytes = DEFAULT_PULLBACK_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_PULLBACK_MAX_TOTAL_BYTES,
  allowBinary = false,
  baselineRunDir = '',
  invalidateCacheFn = null,
  env = process.env,
  platform = process.platform,
  execFileFn = execFile,
  execFileSyncFn = undefined,
  spawnFn = null,
  skipSystemPathLookup = false,
  resolveSshExecutableFn = resolveSshExecutable,
  fsHooks = null,
} = {}) {
  const baseline = readPullbackBaseline(threadId, baselineRunDir);
  if (!baseline || !CLAUDE_SSH_MIRROR_OID_RE.test(String(baseline.baseSnapshotOid || ''))) {
    throw makePackerError('Missing pullback baseline.json for thread.', 400, 'mirror_pullback_missing_baseline');
  }

  const effectiveWorktreePath = String(worktreePath || baseline.worktreePath || baseline.worktreeRealPath || '').trim();
  const effectiveMainRepo = String(mainRepoRoot || baseline.mainRepoRoot || '').trim();
  const verifiedTarget = assertValidLinkedGitWorktreeTarget(effectiveWorktreePath, effectiveMainRepo);
  const budget = resolvePullbackBudget({ maxFiles, maxFileBytes, maxTotalBytes, allowBinary });

  const pullRes = await pullRemoteMirrorChanges({
    threadId,
    host,
    port,
    sshBinaryPath,
    mirrorRoot: mirrorRoot || baseline.mirrorRoot,
    connectTimeoutSec,
    baseSnapshotOid: baseline.baseSnapshotOid,
    mainRepoRoot: verifiedTarget.mainRepoRoot,
    repoHash: baseline.repoHash,
    safeName: baseline.safeName,
    maxFiles: budget.maxFiles,
    maxFileBytes: budget.maxFileBytes,
    maxTotalBytes: budget.maxTotalBytes,
    allowBinary: budget.allowBinary,
    baselineRunDir,
    env,
    platform,
    execFileFn,
    execFileSyncFn,
    spawnFn,
    skipSystemPathLookup,
    resolveSshExecutableFn,
  });

  if (pullRes.entries.length === 0) {
    discardStagedPullbackPatch(threadId, baselineRunDir);
    const nowIso = new Date().toISOString();
    return {
      ok: true,
      status: 'clean',
      patchId: '',
      turnSeq: Number(turnSeq) || Number(baseline.turnSeq) || 1,
      fileCount: 0,
      conflictCount: 0,
      rejectedCount: 0,
      addedCount: 0,
      modifiedCount: 0,
      deletedCount: 0,
      appliedCount: 0,
      updatedAt: nowIso,
      lastError: '',
      patch: null,
    };
  }

  const excludeEval = createPullbackExcludeEvaluator(verifiedTarget.worktreeRealPath, mirrorExcludePatterns);
  const baselineFiles = baseline.files && typeof baseline.files === 'object' ? baseline.files : {};
  const evaluatedEntries = pullRes.entries.map((entry) =>
    evaluateEntrySecurityAndConflict({
      entry,
      baselineFiles,
      worktreeRealPath: verifiedTarget.worktreeRealPath,
      excludeEval,
      budget,
    }),
  );

  const hasConflictOrRejection = evaluatedEntries.some((e) => e.conflict || e.rejected);
  const effectiveTurnSeq = Number(turnSeq) || Number(baseline.turnSeq) || 1;
  const shouldAutoApply = mirrorWriteMode === 'auto_apply' && !forceReview && !hasConflictOrRejection;

  if (shouldAutoApply) {
    const applyRes = applyPullbackChangesToWorktree({
      worktreePath: verifiedTarget.worktreeRealPath,
      expectedMainRepoRoot: verifiedTarget.mainRepoRoot,
      entries: evaluatedEntries,
      mirrorExcludePatterns,
      budget,
      forceConflictApply: false,
      invalidateCacheFn,
      fsHooks,
    });
    const nowIso = new Date().toISOString();
    discardStagedPullbackPatch(threadId, baselineRunDir);
    return {
      ok: true,
      status: 'applied',
      patchId: `applied-${Date.now()}`,
      turnSeq: effectiveTurnSeq,
      fileCount: evaluatedEntries.length,
      conflictCount: 0,
      rejectedCount: 0,
      addedCount: evaluatedEntries.filter((e) => e.status === 'A').length,
      modifiedCount: evaluatedEntries.filter((e) => e.status === 'M').length,
      deletedCount: evaluatedEntries.filter((e) => e.status === 'D').length,
      appliedCount: applyRes.appliedCount,
      appliedPaths: applyRes.appliedPaths,
      updatedAt: nowIso,
      lastError: '',
      patch: null,
    };
  }

  const patchDoc = stageMirrorPullbackResult({
    threadId,
    baselineRunDir,
    turnSeq: effectiveTurnSeq,
    baseSnapshotOid: baseline.baseSnapshotOid,
    baseTreeOid: baseline.baseTreeOid || '',
    worktreePath: effectiveWorktreePath,
    worktreeRealPath: verifiedTarget.worktreeRealPath,
    mainRepoRoot: verifiedTarget.mainRepoRoot,
    evaluatedEntries,
    mirrorWriteMode,
    budget,
  });

  return {
    ok: true,
    status: patchDoc.status,
    patchId: patchDoc.patchId,
    turnSeq: patchDoc.turnSeq,
    fileCount: patchDoc.fileCount,
    conflictCount: patchDoc.conflictCount,
    rejectedCount: patchDoc.rejectedCount,
    addedCount: patchDoc.addedCount,
    modifiedCount: patchDoc.modifiedCount,
    deletedCount: patchDoc.deletedCount,
    appliedCount: 0,
    updatedAt: patchDoc.updatedAt,
    lastError: '',
    patch: patchDoc,
  };
}

/**
 * Build compact thread extra_json summary for mirrorPullback state.
 */
export function buildMirrorPullbackSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const status = String(raw.status || '').trim();
  if (!status) return null;
  return {
    status,
    patchId: String(raw.patchId || ''),
    turnSeq: Number(raw.turnSeq) || 0,
    fileCount: Number(raw.fileCount) || 0,
    conflictCount: Number(raw.conflictCount) || 0,
    rejectedCount: Number(raw.rejectedCount) || 0,
    addedCount: Number(raw.addedCount) || 0,
    modifiedCount: Number(raw.modifiedCount) || 0,
    deletedCount: Number(raw.deletedCount) || 0,
    updatedAt: String(raw.updatedAt || ''),
    lastError: String(raw.lastError || ''),
  };
}

/**
 * Build zero-SSH detail view with live local CAS hashes and bounded diff previews for staged patches.
 */
export function buildMirrorPullbackDetailView({
  thread,
  baselineRunDir = '',
} = {}) {
  const summary = buildMirrorPullbackSummary(thread?.mirrorPullback);
  const runDirOverride = String(baselineRunDir || thread?.claude?.runDir || '').trim();
  const baseline = readPullbackBaseline(thread?.threadId || thread, runDirOverride);
  const patch = readStagedPullbackPatch(thread?.threadId || thread, runDirOverride);

  const worktreeCandidate = String(
    patch?.worktreePath || baseline?.worktreePath || thread?.worktreePath || '',
  ).trim();
  let worktreeRealPath = '';
  if (worktreeCandidate) {
    try {
      worktreeRealPath = assertValidLinkedGitWorktreeTarget(
        worktreeCandidate,
        thread?.repoRoot || baseline?.mainRepoRoot || '',
      ).worktreeRealPath;
    } catch {
      worktreeRealPath = '';
    }
  }

  const entries = (patch?.entries || []).map((entry) => {
    const liveDisk = worktreeRealPath
      ? inspectWorktreeFileForCas(worktreeRealPath, entry.path)
      : { ok: false, localCasSha256: '' };
    const liveLocalCasSha256 = liveDisk.ok ? liveDisk.localCasSha256 : entry.localCasSha256 || '';
    const casDriftedSinceStage =
      Boolean(worktreeRealPath) &&
      liveDisk.ok &&
      entry.localCasSha256 !== undefined &&
      liveLocalCasSha256 !== String(entry.localCasSha256 || '');

    return {
      index: entry.index,
      path: entry.path,
      status: entry.status,
      oldMode: entry.oldMode,
      newMode: entry.newMode,
      addedLines: entry.addedLines || 0,
      deletedLines: entry.deletedLines || 0,
      conflict: Boolean(entry.conflict || casDriftedSinceStage),
      conflictReason: entry.conflictReason || (casDriftedSinceStage ? 'local_changed_after_stage' : ''),
      rejected: Boolean(entry.rejected),
      rejectionCode: entry.rejectionCode || '',
      rejectionReason: entry.rejectionReason || '',
      applicable: Boolean(!entry.rejected && !entry.conflict && !casDriftedSinceStage && entry.resolution !== 'applied'),
      forceApplicable: Boolean(!entry.rejected && entry.resolution !== 'applied'),
      resolution: entry.resolution || 'pending',
      stagedLocalCasSha256: entry.localCasSha256 || '',
      localCasSha256: liveLocalCasSha256,
      casDriftedSinceStage,
      baselineSha256: entry.baselineSha256 || '',
      baselineEolStyle: entry.baselineEolStyle || '',
      targetEolStyle: entry.targetEolStyle || '',
      targetByteSize: entry.targetByteSize || 0,
      diffPreview: entry.diffPreview || '',
      diffTruncated: Boolean(entry.diffTruncated),
    };
  });

  return {
    ok: true,
    threadId: String(thread?.threadId || ''),
    summary,
    status: patch?.status || summary?.status || 'none',
    patchId: patch?.patchId || summary?.patchId || '',
    turnSeq: patch?.turnSeq || summary?.turnSeq || baseline?.turnSeq || 0,
    hasStagedPatch: Boolean(patch),
    hasBaseline: Boolean(baseline),
    baseSnapshotOid: patch?.baseSnapshotOid || baseline?.baseSnapshotOid || '',
    worktreePath: worktreeCandidate,
    worktreeRealPath: worktreeRealPath || patch?.worktreeRealPath || baseline?.worktreeRealPath || '',
    entries,
  };
}

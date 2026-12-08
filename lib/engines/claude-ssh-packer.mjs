import { execFile } from 'node:child_process';
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { CLAUDE_SSH_DEFAULTS } from './claude-ssh.mjs';

export const CLAUDE_SSH_REVIEW_CONTEXT_MODES = new Set([
  'prompt_only',
  'unstaged',
  'staged',
  'head',
  'range',
  'files',
]);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_OR_MIDDLE_DOT_RE = /[\x00-\x1f\x7f\u00b7]/;
const GIT_RANGE_RE = /^[A-Za-z0-9._/^~:@{}\-]{1,256}$/;
const WINDOWS_RESERVED_SEGMENT_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

const EXCLUDED_LOCKFILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'cargo.lock',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock',
]);

const EXCLUDED_EXACT_SENSITIVE_NAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'credentials.json',
]);

const EXCLUDED_SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|ppk)$/i;
const EXCLUDED_SSH_KEY_RE = /^id_(?:rsa|ed25519|ecdsa|dsa)(?:[._-].*)?$/i;
const EXCLUDED_SERVICE_ACCOUNT_RE = /service-account.*\.json$/i;
const EXCLUDED_SECRETS_FILE_RE = /^secrets\./i;

const PLACEHOLDER_SECRET_RE =
  /^(?:your[_-]|example|placeholder|changeme|replace[_-]?me|redacted|dummy|sample|todo|xxx+|\*+|\.{3,}|null|undefined|true|false|\$\{|<[^>]+>|process\.env\.)/i;

const SECRET_RULES = [
  {
    rule: 'pem_private_key',
    re: /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----/,
  },
  {
    rule: 'anthropic_or_openai_key',
    re: /\bsk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{12,}\b|\bsk-[A-Za-z0-9]{20,}\b/,
  },
  {
    rule: 'github_token',
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  },
  {
    rule: 'aws_access_key',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    rule: 'google_api_key',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    rule: 'slack_token',
    re: /\bxox(?:b|p|a|r|s)-[0-9A-Za-z-]{10,}\b/,
  },
  {
    rule: 'jwt_token',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
];

const ASSIGNMENT_SECRET_RE =
  /(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|password|passwd|db_pass|secret)\s*[:=]\s*(?:['"`])?([A-Za-z0-9+/_=.-]{16,})(?:['"`])?/gi;

function makePackerError(message, statusCode = 400, code = 'invalid_request', extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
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
    return '';
  }
}

function normalizeForBoundaryCompare(p) {
  const resolved = resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathWithinRoot(targetPath, rootPath) {
  const cmpRoot = normalizeForBoundaryCompare(rootPath);
  const cmpTarget = normalizeForBoundaryCompare(targetPath);
  const rel = relative(cmpRoot, cmpTarget);
  if (!rel || rel === '.') return true;
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel);
}

function computeShannonEntropy(str) {
  const s = String(str || '');
  if (!s) return 0;
  const freq = new Map();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    freq.set(ch, (freq.get(ch) || 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isHighEntropyAssignmentSecret(candidate) {
  const val = String(candidate || '').trim();
  if (val.length < 16) return false;
  if (PLACEHOLDER_SECRET_RE.test(val)) return false;
  if (/^(.)\1{7,}$/.test(val)) return false;
  if (/\.(?:mjs|cjs|js|ts|tsx|jsx|json|md|yml|yaml|txt|css|html)$/i.test(val)) return false;
  if (computeShannonEntropy(val) < 3.0) return false;
  return true;
}

export function scanTextForHardcodedSecrets(text, { filePath = '<prompt>' } = {}) {
  const raw = String(text ?? '');
  if (!raw) return { ok: true, findings: [] };
  const lines = raw.split(/\r?\n/);
  const findings = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const lineText = lines[idx];
    if (!lineText) continue;
    const lineNum = idx + 1;
    let matchedLine = false;

    for (const { rule, re } of SECRET_RULES) {
      if (re.test(lineText)) {
        findings.push({ rule, path: filePath, line: lineNum });
        matchedLine = true;
        break;
      }
    }
    if (matchedLine) continue;

    ASSIGNMENT_SECRET_RE.lastIndex = 0;
    let m;
    while ((m = ASSIGNMENT_SECRET_RE.exec(lineText)) !== null) {
      if (isHighEntropyAssignmentSecret(m[1])) {
        findings.push({
          rule: 'high_entropy_secret_assignment',
          path: filePath,
          line: lineNum,
        });
        break;
      }
    }
  }

  return {
    ok: findings.length === 0,
    findings,
  };
}

function throwIfSecretFindings(findings) {
  if (!Array.isArray(findings) || findings.length === 0) return;
  const first = findings[0];
  throw makePackerError(
    `Detected potential hardcoded secret (${first.rule} in ${first.path}:${first.line}). Secret values are omitted; remove or exclude sensitive data before sending over SSH.`,
    400,
    'claude_ssh_secret_detected',
    {
      findings: findings.map((f) => ({
        rule: f.rule,
        path: f.path,
        line: f.line,
      })),
    },
  );
}

export function isExcludedSensitiveOrLockPath(relPath) {
  const clean = String(relPath || '').trim().replace(/\\/g, '/');
  if (!clean) return { excluded: false, reason: '' };
  const segs = clean.split('/').filter(Boolean);
  if (segs.some((seg) => seg.toLowerCase() === '.git')) {
    return { excluded: true, reason: 'git_internal' };
  }
  const base = (segs[segs.length - 1] || '').toLowerCase();
  if (EXCLUDED_LOCKFILES.has(base)) {
    return { excluded: true, reason: 'lockfile' };
  }
  if (
    base === '.env' ||
    base.startsWith('.env.') ||
    EXCLUDED_EXACT_SENSITIVE_NAMES.has(base) ||
    EXCLUDED_SENSITIVE_EXT_RE.test(base) ||
    EXCLUDED_SSH_KEY_RE.test(base) ||
    EXCLUDED_SERVICE_ACCOUNT_RE.test(base) ||
    EXCLUDED_SECRETS_FILE_RE.test(base)
  ) {
    return { excluded: true, reason: 'sensitive_file' };
  }
  return { excluded: false, reason: '' };
}

export function isBinaryBuffer(buf) {
  if (!buf || !buf.length) return false;
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function isFileBinaryHead(absPath) {
  let fd = -1;
  try {
    fd = openSync(absPath, 'r');
    const buf = Buffer.allocUnsafe(8192);
    const n = readSync(fd, buf, 0, 8192, 0);
    return isBinaryBuffer(buf.subarray(0, n));
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore fd close error
      }
    }
  }
}

export function computeSafeBacktickFence(content) {
  const text = String(content ?? '');
  let maxLen = 0;
  const matches = text.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxLen) maxLen = m.length;
    }
  }
  return '`'.repeat(Math.max(3, maxLen + 1));
}

function validateRelativeWorkspacePathInput(rawPath) {
  if (typeof rawPath !== 'string') {
    throw makePackerError('reviewContext.files entries must be strings.');
  }
  if (CONTROL_OR_MIDDLE_DOT_RE.test(rawPath)) {
    throw makePackerError('Invalid file path in reviewContext: control or middle-dot characters are forbidden.');
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw makePackerError('Empty file path in reviewContext.files is forbidden.');
  }
  if (rawPath !== rawPath.trimEnd()) {
    throw makePackerError('Invalid file path in reviewContext: trailing spaces are forbidden.');
  }
  if (trimmed.includes(':') || /^[\\/]/.test(trimmed) || isAbsolute(trimmed)) {
    throw makePackerError(`Invalid relative file path "${trimmed}" in reviewContext.files.`);
  }
  const segs = trimmed.split(/[\\/]+/);
  const cleanSegs = [];
  for (const seg of segs) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw makePackerError(`Invalid file path "${trimmed}": ".." traversal is forbidden.`);
    }
    if (seg.toLowerCase() === '.git') {
      throw makePackerError(`Invalid file path "${trimmed}": ".git" paths are forbidden.`);
    }
    if (/[. ]$/.test(seg) || WINDOWS_RESERVED_SEGMENT_RE.test(seg)) {
      throw makePackerError(`Invalid file path segment "${seg}" in reviewContext.files.`);
    }
    cleanSegs.push(seg);
  }
  if (cleanSegs.length === 0) {
    throw makePackerError(`Invalid file path "${trimmed}" in reviewContext.files.`);
  }
  return cleanSegs.join('/');
}

export function validateReviewContextInput(raw) {
  if (raw === undefined || raw === null) {
    return {
      mode: 'prompt_only',
      gitRange: '',
      files: [],
      targetWorktreePath: '',
    };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makePackerError('Invalid reviewContext: expected an object.');
  }
  const rawMode = raw.mode === undefined || raw.mode === null ? 'prompt_only' : raw.mode;
  if (typeof rawMode !== 'string') {
    throw makePackerError('Invalid reviewContext.mode: expected a string.');
  }
  const mode = rawMode.trim().toLowerCase() || 'prompt_only';
  if (!CLAUDE_SSH_REVIEW_CONTEXT_MODES.has(mode)) {
    throw makePackerError(
      `Invalid reviewContext.mode "${rawMode}". Expected one of: ${[...CLAUDE_SSH_REVIEW_CONTEXT_MODES].join(', ')}.`,
    );
  }

  let gitRange = '';
  if (raw.gitRange !== undefined && raw.gitRange !== null) {
    if (typeof raw.gitRange !== 'string') {
      throw makePackerError('Invalid reviewContext.gitRange: expected a string.');
    }
    if (CONTROL_OR_MIDDLE_DOT_RE.test(raw.gitRange)) {
      throw makePackerError('Invalid reviewContext.gitRange: control characters are forbidden.');
    }
    gitRange = raw.gitRange.trim();
    if (gitRange) {
      if (gitRange.startsWith('-') || /\s/.test(gitRange) || !GIT_RANGE_RE.test(gitRange)) {
        throw makePackerError(
          `Invalid reviewContext.gitRange "${gitRange}": must not start with "-" or contain whitespace/shell characters.`,
        );
      }
    }
  }
  if (mode === 'range' && !gitRange) {
    throw makePackerError('reviewContext.gitRange is required when reviewContext.mode is "range".');
  }

  const files = [];
  if (raw.files !== undefined && raw.files !== null) {
    if (!Array.isArray(raw.files)) {
      throw makePackerError('Invalid reviewContext.files: expected an array of relative file paths.');
    }
    if (raw.files.length > 200) {
      throw makePackerError('Invalid reviewContext.files: maximum 200 files allowed.');
    }
    const seen = new Set();
    for (const item of raw.files) {
      const rel = validateRelativeWorkspacePathInput(item);
      if (!seen.has(rel)) {
        seen.add(rel);
        files.push(rel);
      }
    }
  }
  if (mode === 'files' && files.length === 0) {
    throw makePackerError('reviewContext.files must be a non-empty array when reviewContext.mode is "files".');
  }

  let targetWorktreePath = '';
  if (raw.targetWorktreePath !== undefined && raw.targetWorktreePath !== null) {
    if (typeof raw.targetWorktreePath !== 'string') {
      throw makePackerError('Invalid reviewContext.targetWorktreePath: expected a string.');
    }
    if (CONTROL_OR_MIDDLE_DOT_RE.test(raw.targetWorktreePath)) {
      throw makePackerError('Invalid reviewContext.targetWorktreePath: forbidden characters.');
    }
    targetWorktreePath = raw.targetWorktreePath.trim();
  }

  return {
    mode,
    gitRange,
    files,
    targetWorktreePath,
  };
}

function resolveSafeFileWithinRoot(baseDir, relPath) {
  const cleanRel = validateRelativeWorkspacePathInput(relPath);
  const baseResolved = resolve(baseDir);
  const baseLst = safeLstat(baseResolved);
  if (!baseLst || baseLst.isSymbolicLink() || !baseLst.isDirectory()) {
    throw makePackerError('Workspace root is missing, non-directory, or a symbolic link.', 403, 'SYMLINK_ESCAPE');
  }
  const rootReal = safeRealpath(baseResolved);
  if (!rootReal) {
    throw makePackerError('Unable to resolve workspace root realpath.', 403, 'SYMLINK_ESCAPE');
  }

  const segs = cleanRel.split('/');
  let cur = baseResolved;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = join(cur, segs[i]);
    const lst = safeLstat(cur);
    if (!lst) break;
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw makePackerError(`Refusing symlink/non-directory ancestor "${segs.slice(0, i + 1).join('/')}".`, 403, 'SYMLINK_ESCAPE');
    }
    const curReal = safeRealpath(cur);
    if (!curReal || !isPathWithinRoot(curReal, rootReal)) {
      throw makePackerError(`Ancestor directory "${segs.slice(0, i + 1).join('/')}" resolves outside workspace.`, 403, 'SYMLINK_ESCAPE');
    }
  }

  const absPath = resolve(baseResolved, ...segs);
  if (!isPathWithinRoot(absPath, baseResolved)) {
    throw makePackerError(`Path "${cleanRel}" escapes workspace root.`, 403, 'SYMLINK_ESCAPE');
  }
  const lst = safeLstat(absPath);
  if (!lst) {
    throw makePackerError(`File not found: "${cleanRel}".`, 404, 'ENOENT');
  }
  if (lst.isSymbolicLink()) {
    throw makePackerError(`Refusing symlinked file "${cleanRel}".`, 403, 'SYMLINK_ESCAPE');
  }
  if (!lst.isFile()) {
    throw makePackerError(`Target "${cleanRel}" is not a regular file.`, 400, 'NOT_A_FILE');
  }
  const targetReal = safeRealpath(absPath);
  if (!targetReal || !isPathWithinRoot(targetReal, rootReal)) {
    throw makePackerError(`File "${cleanRel}" resolves outside workspace root.`, 403, 'SYMLINK_ESCAPE');
  }
  const realRel = relative(normalizeForBoundaryCompare(rootReal), normalizeForBoundaryCompare(targetReal));
  if (
    realRel
      .split(/[\\/]+/)
      .some((seg) => seg.toLowerCase() === '.git')
  ) {
    throw makePackerError(`Access to ".git" path "${cleanRel}" is forbidden.`, 403, 'SYMLINK_ESCAPE');
  }
  return {
    relPath: cleanRel,
    absPath: targetReal,
    size: Number(lst.size) || 0,
  };
}

export function resolveValidatedReviewTargetDir({
  repoRoot = '',
  targetDir = '',
  targetWorktreePath = '',
} = {}) {
  const baseCandidate = String(repoRoot || targetDir || '').trim();
  if (!baseCandidate || CONTROL_CHAR_RE.test(baseCandidate)) {
    throw makePackerError('Valid workspace or repository directory is required to pack review context.');
  }
  const resolvedBase = resolve(baseCandidate);
  const baseLst = safeLstat(resolvedBase);
  if (!baseLst || baseLst.isSymbolicLink() || !baseLst.isDirectory()) {
    throw makePackerError('Repository root directory is missing or invalid.');
  }
  const realBase = safeRealpath(resolvedBase);
  if (!realBase) {
    throw makePackerError('Unable to resolve repository root directory.');
  }

  const cleanTargetWt = String(targetWorktreePath || '').trim();
  const effectiveCandidate = cleanTargetWt || String(targetDir || '').trim();
  if (!effectiveCandidate) {
    return realBase;
  }

  const resolvedTarget = isAbsolute(effectiveCandidate)
    ? resolve(effectiveCandidate)
    : resolve(realBase, effectiveCandidate);
  const targetLst = safeLstat(resolvedTarget);
  if (!targetLst || targetLst.isSymbolicLink() || !targetLst.isDirectory()) {
    throw makePackerError(
      `Invalid reviewContext.targetWorktreePath "${effectiveCandidate}": directory does not exist or is a symlink.`,
    );
  }
  const realTarget = safeRealpath(resolvedTarget);
  if (!realTarget) {
    throw makePackerError('Unable to resolve targetWorktreePath realpath.');
  }

  if (normalizeForBoundaryCompare(realTarget) === normalizeForBoundaryCompare(realBase)) {
    return realTarget;
  }

  const siblingWtRoot = join(dirname(realBase), '.worktrees', basename(realBase));
  const realSiblingWtRoot = existsSync(siblingWtRoot) ? safeRealpath(siblingWtRoot) : '';
  const insideRepo = isPathWithinRoot(realTarget, realBase);
  const insideSiblingWt = Boolean(realSiblingWtRoot && isPathWithinRoot(realTarget, realSiblingWtRoot));
  const insidePlannedSiblingWt = isPathWithinRoot(realTarget, siblingWtRoot);

  if (!insideRepo && !insideSiblingWt && !insidePlannedSiblingWt) {
    throw makePackerError(
      `Invalid reviewContext.targetWorktreePath "${effectiveCandidate}": must reside inside the bound repository or its sibling .worktrees directory.`,
    );
  }
  return realTarget;
}

function runGitAsync(args, cwd, { execFileFn = execFile, maxBuffer = 8 * 1024 * 1024, timeoutMs = 15000 } = {}) {
  return new Promise((resolveGit, rejectGit) => {
    try {
      execFileFn(
        'git',
        ['-c', 'core.quotepath=false', ...args],
        {
          cwd,
          shell: false,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer,
          timeout: timeoutMs,
        },
        (err, stdout, stderr) => {
          if (err) {
            const msg = String(stderr || err.message || 'git command failed').trim();
            rejectGit(makePackerError(`Git command failed: ${msg.slice(0, 300)}`));
            return;
          }
          resolveGit(String(stdout ?? ''));
        },
      );
    } catch (err) {
      rejectGit(makePackerError(err?.message || 'Failed to invoke git.'));
    }
  });
}

function splitDiffByFileSections(diffText) {
  const raw = String(diffText || '');
  if (!raw.trim()) return [];
  const lines = raw.split(/\r?\n/);
  const sections = [];
  let cur = null;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (cur) sections.push(cur);
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const filePath = m ? m[2] : '<diff>';
      cur = { filePath, lines: [line] };
    } else if (cur) {
      cur.lines.push(line);
    } else {
      cur = { filePath: '<header>', lines: [line] };
    }
  }
  if (cur) sections.push(cur);
  return sections.map((sec) => ({
    filePath: sec.filePath,
    text: sec.lines.join('\n'),
  }));
}

function stripDiffHeaderOnly(sectionText) {
  return /GIT binary patch\b|^Binary files .* differ$/m.test(sectionText);
}

async function collectGitReviewDiff({
  effectiveDir,
  mode,
  gitRange,
  maxPayloadBytes,
  execFileFn = execFile,
}) {
  let nameOnlyArgs;
  let patchPrefixArgs;
  if (mode === 'unstaged') {
    nameOnlyArgs = ['diff', '--name-only', '-z'];
    patchPrefixArgs = ['diff', '--no-ext-diff'];
  } else if (mode === 'staged') {
    nameOnlyArgs = ['diff', '--cached', '--name-only', '-z'];
    patchPrefixArgs = ['diff', '--cached', '--no-ext-diff'];
  } else if (mode === 'head') {
    nameOnlyArgs = ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD'];
    patchPrefixArgs = ['show', '--patch', '--no-ext-diff', '--format=medium', 'HEAD'];
  } else {
    // range
    nameOnlyArgs = ['diff', '--name-only', '-z', gitRange];
    patchPrefixArgs = ['diff', '--no-ext-diff', gitRange];
  }

  const rawNames = await runGitAsync(nameOnlyArgs, effectiveDir, { execFileFn });
  const changedPaths = [...new Set(rawNames.split('\0').map((s) => s.trim()).filter(Boolean))];
  const safeFiles = [];
  const excludedFiles = [];

  for (const rel of changedPaths) {
    const cleanRel = rel.replace(/\\/g, '/');
    const excl = isExcludedSensitiveOrLockPath(cleanRel);
    if (excl.excluded) {
      excludedFiles.push({ path: cleanRel, reason: excl.reason });
      continue;
    }
    if (mode === 'unstaged' || mode === 'staged') {
      const absCand = resolve(effectiveDir, ...cleanRel.split('/'));
      const lst = safeLstat(absCand);
      if (lst && !lst.isSymbolicLink() && lst.isFile() && isFileBinaryHead(absCand)) {
        excludedFiles.push({ path: cleanRel, reason: 'binary' });
        continue;
      }
    }
    safeFiles.push(cleanRel);
  }

  if (safeFiles.length === 0) {
    return {
      diffText: '',
      includedFiles: [],
      excludedFiles,
    };
  }

  const diffChunks = [];
  const BATCH_SIZE = 80;
  const maxGitBuf = Math.max(2 * 1024 * 1024, maxPayloadBytes * 4);
  for (let i = 0; i < safeFiles.length; i += BATCH_SIZE) {
    const batch = safeFiles.slice(i, i + BATCH_SIZE);
    const out = await runGitAsync([...patchPrefixArgs, '--', ...batch], effectiveDir, {
      execFileFn,
      maxBuffer: maxGitBuf,
    });
    if (out) diffChunks.push(out);
  }

  const combinedDiff = diffChunks.join('\n');
  const sections = splitDiffByFileSections(combinedDiff);
  const keptSections = [];
  const includedSet = new Set();

  for (const sec of sections) {
    if (sec.filePath !== '<header>') {
      const excl = isExcludedSensitiveOrLockPath(sec.filePath);
      if (excl.excluded) {
        if (!excludedFiles.some((e) => e.path === sec.filePath)) {
          excludedFiles.push({ path: sec.filePath, reason: excl.reason });
        }
        continue;
      }
      if (stripDiffHeaderOnly(sec.text)) {
        if (!excludedFiles.some((e) => e.path === sec.filePath)) {
          excludedFiles.push({ path: sec.filePath, reason: 'binary' });
        }
        continue;
      }
      includedSet.add(sec.filePath);
    }
    const scan = scanTextForHardcodedSecrets(sec.text, {
      filePath: sec.filePath === '<header>' ? '<git-commit>' : sec.filePath,
    });
    throwIfSecretFindings(scan.findings);
    keptSections.push(sec.text);
  }

  return {
    diffText: keptSections.join('\n').trim(),
    includedFiles: [...includedSet],
    excludedFiles,
  };
}

function readAndPackSafeFilesList({ effectiveDir, relPaths, maxPayloadBytes }) {
  const includedFiles = [];
  const excludedFiles = [];
  const blocks = [];

  for (const rawRel of relPaths) {
    const checked = resolveSafeFileWithinRoot(effectiveDir, rawRel);
    const excl = isExcludedSensitiveOrLockPath(checked.relPath);
    if (excl.excluded) {
      excludedFiles.push({ path: checked.relPath, reason: excl.reason });
      continue;
    }
    if (isFileBinaryHead(checked.absPath)) {
      excludedFiles.push({ path: checked.relPath, reason: 'binary' });
      continue;
    }
    if (checked.size > maxPayloadBytes * 2) {
      throw makePackerError(
        `File "${checked.relPath}" (${checked.size} bytes) exceeds SSH payload budget (${maxPayloadBytes} bytes).`,
        400,
        'claude_ssh_payload_too_large',
        { actualBytes: checked.size, maxPayloadBytes },
      );
    }
    const buf = readFileSync(checked.absPath);
    if (isBinaryBuffer(buf)) {
      excludedFiles.push({ path: checked.relPath, reason: 'binary' });
      continue;
    }
    const text = buf.toString('utf8');
    const scan = scanTextForHardcodedSecrets(text, { filePath: checked.relPath });
    throwIfSecretFindings(scan.findings);
    const fence = computeSafeBacktickFence(text);
    blocks.push(`### File: ${checked.relPath}\n${fence}\n${text}\n${fence}`);
    includedFiles.push(checked.relPath);
  }

  return {
    blocksText: blocks.join('\n\n'),
    includedFiles,
    excludedFiles,
  };
}

export async function packStdinReviewPayload({
  repoRoot = '',
  targetDir = '',
  taskPrompt = '',
  reviewContext = null,
  maxPayloadBytes = CLAUDE_SSH_DEFAULTS.maxPayloadBytes,
  extraFiles = [],
  execFileFn = execFile,
} = {}) {
  const normCtx = validateReviewContextInput(reviewContext);
  const limitBytes =
    Number.isInteger(Number(maxPayloadBytes)) && Number(maxPayloadBytes) >= 256
      ? Number(maxPayloadBytes)
      : CLAUDE_SSH_DEFAULTS.maxPayloadBytes;

  const cleanPrompt = String(taskPrompt ?? '').trim();
  const promptScan = scanTextForHardcodedSecrets(cleanPrompt, { filePath: '<prompt>' });
  throwIfSecretFindings(promptScan.findings);

  const header = [
    '[APT Isolated Stdin Review - Diskless Read-Only Mode]',
    'Local disk tools are disabled. Base your review strictly on the prompt and attached context below.',
  ].join('\n');

  const includedFiles = [];
  const excludedFiles = [];
  const sections = [header];
  if (cleanPrompt) {
    sections.push(cleanPrompt);
  }

  const hasExtraFiles = Array.isArray(extraFiles) && extraFiles.length > 0;
  if (normCtx.mode !== 'prompt_only' || hasExtraFiles) {
    const effectiveDir = resolveValidatedReviewTargetDir({
      repoRoot: repoRoot || targetDir,
      targetDir: targetDir || repoRoot,
      targetWorktreePath: normCtx.targetWorktreePath,
    });

    if (normCtx.mode === 'files') {
      const packedFiles = readAndPackSafeFilesList({
        effectiveDir,
        relPaths: normCtx.files,
        maxPayloadBytes: limitBytes,
      });
      includedFiles.push(...packedFiles.includedFiles);
      excludedFiles.push(...packedFiles.excludedFiles);
      if (packedFiles.blocksText) {
        sections.push(`## Bundled Workspace Files (files)\n\n${packedFiles.blocksText}`);
      }
    } else if (normCtx.mode !== 'prompt_only') {
      const gitRes = await collectGitReviewDiff({
        effectiveDir,
        mode: normCtx.mode,
        gitRange: normCtx.gitRange,
        maxPayloadBytes: limitBytes,
        execFileFn,
      });
      includedFiles.push(...gitRes.includedFiles);
      excludedFiles.push(...gitRes.excludedFiles);
      if (gitRes.diffText) {
        const fence = computeSafeBacktickFence(gitRes.diffText);
        sections.push(
          `## Bundled Git Review Context (${normCtx.mode}${normCtx.gitRange ? `: ${normCtx.gitRange}` : ''})\n${fence}diff\n${gitRes.diffText}\n${fence}`,
        );
      } else {
        sections.push(
          `## Bundled Git Review Context (${normCtx.mode})\n(No eligible non-excluded text diff entries found.)`,
        );
      }
    }

    if (hasExtraFiles) {
      const cleanExtra = [];
      const seenExtra = new Set(includedFiles);
      for (const item of extraFiles) {
        const relCandidate = typeof item === 'string' ? item : item?.path;
        if (!relCandidate) continue;
        const rel = validateRelativeWorkspacePathInput(relCandidate);
        if (!seenExtra.has(rel)) {
          seenExtra.add(rel);
          cleanExtra.push(rel);
        }
      }
      if (cleanExtra.length > 0) {
        const packedExtra = readAndPackSafeFilesList({
          effectiveDir,
          relPaths: cleanExtra,
          maxPayloadBytes: limitBytes,
        });
        includedFiles.push(...packedExtra.includedFiles);
        excludedFiles.push(...packedExtra.excludedFiles);
        if (packedExtra.blocksText) {
          sections.push(`## Attached Workspace Files\n\n${packedExtra.blocksText}`);
        }
      }
    }

    if (excludedFiles.length > 0) {
      const excludedSummary = excludedFiles
        .slice(0, 20)
        .map((e) => `- ${e.path} (${e.reason})`)
        .join('\n');
      sections.push(`## Auto-Excluded Files (${excludedFiles.length})\n${excludedSummary}`);
    }
  }

  const payload = sections.join('\n\n');
  const byteLength = Buffer.byteLength(payload, 'utf8');
  if (byteLength > limitBytes) {
    throw makePackerError(
      `SSH stdin payload (${byteLength} bytes) exceeds maxPayloadBytes limit (${limitBytes} bytes). Narrow reviewContext scope or increase maxPayloadBytes.`,
      400,
      'claude_ssh_payload_too_large',
      {
        actualBytes: byteLength,
        maxPayloadBytes: limitBytes,
      },
    );
  }

  return {
    payload,
    byteLength,
    mode: normCtx.mode,
    includedFiles,
    excludedFiles,
    truncated: false,
  };
}

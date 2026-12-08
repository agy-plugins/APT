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
const WINDOWS_SHORT_NAME_SEGMENT_RE = /~\d+(?:\.[^.]+)?$/;
const MAX_SCAN_LINE_CHUNK_CHARS = 65_536;
const SCAN_LINE_CHUNK_OVERLAP = 512;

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
  /^(?:your[_-]|example|placeholder|changeme|replace[_-]?me|redacted|\[redacted(?:-secret)?\]|dummy|sample|todo|xxx+|\*+|\.{3,}|null|undefined|true|false|\$\{|<[^>]+>|(?:process|import\.meta)\.env\.)/i;

const WHOLE_DOLLAR_IDENT_RE = /^\$[A-Za-z_][A-Za-z0-9_]*$/;
const WHOLE_TEMPLATE_REF_RE = /^(?:\$\([^()]*\)|\{\{[^{}]*\}\})$/;
const OBVIOUS_URL_RE = /^(?:https?|wss?|file|ssh|git|ftp):\/\//i;
const URL_WITH_CREDENTIALS_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s:]*:[^/@\s]+@/i;
const URL_SECRET_QUERY_RE =
  /[?&](?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|secret|password|passwd|token)=[A-Za-z0-9._~+/-]{12,}/i;
const LOWERCASE_PHRASE_OR_KEY_RE =
  /^[a-z]{2,}(?:[_-][a-z]{2,})+$|^[a-z]{2,}(?:\.[a-z]{2,})+$/;
const UNQUOTED_SINGLE_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_ARMOR_HEADER_RE = /^(?:Proc-Type|DEK-Info|Version|Comment|Hash):/i;
const PEM_BASE64_LINE_RE = /^[A-Za-z0-9+/]{16,}={0,2}$|^[A-Za-z0-9+/]{4,}=$/;
const PEM_BASE64_SHORT_TAIL_RE = /^[A-Za-z0-9+/]{1,15}={0,2}$/;

const SECRET_RULES = [
  {
    rule: 'pem_private_key',
    re: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/,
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
    rule: 'sendgrid_api_key',
    re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/,
  },
  {
    rule: 'hashicorp_vault_token',
    re: /\bhvs\.[A-Za-z0-9_-]{16,}\b/,
  },
  {
    rule: 'doppler_token',
    re: /\bdp\.pt\.[A-Za-z0-9_-]{16,}\b/,
  },
  {
    rule: 'jwt_token',
    re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,512}\.eyJ[A-Za-z0-9_-]{10,4096}\.[A-Za-z0-9_-]{10,1024}(?![A-Za-z0-9_-])/,
  },
];

const ASSIGNMENT_KEY_PART =
  '(?:api[_-]?key|secret[_-]?access[_-]?key|secret[_-]?key[_-]?base|secret[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|password|passwd|db_pass|secret)';
const ASSIGNMENT_QUOTED_DQ_CHARS = '[\\x21\\x23-\\x5b\\x5d-\\x7e]{16,}';
const ASSIGNMENT_QUOTED_SQ_CHARS = '[\\x21-\\x26\\x28-\\x5b\\x5d-\\x7e]{16,}';
const ASSIGNMENT_QUOTED_BQ_CHARS = '[\\x21-\\x5b\\x5d-\\x5f\\x61-\\x7e]{16,}';
const ASSIGNMENT_UNQUOTED_CHARS = '[A-Za-z0-9+/_=.-]{16,}';
// Quoted branches allow printable non-whitespace ASCII excluding matching quote and backslash (checked downstream for `${...}`, URLs, and placeholders);
// the unquoted branch is validated downstream by `evaluateAssignmentSecretMatch` to ignore safe code expressions.
const ASSIGNMENT_SECRET_RE = new RegExp(
  `${ASSIGNMENT_KEY_PART}["']?\\s*(?::=|(?<![=!<>])[:=])(?![=>])\\s*(?:"(?<dq>${ASSIGNMENT_QUOTED_DQ_CHARS})"|'(?<sq>${ASSIGNMENT_QUOTED_SQ_CHARS})'|\`(?<bq>${ASSIGNMENT_QUOTED_BQ_CHARS})\`|(?<uq>${ASSIGNMENT_UNQUOTED_CHARS}))`,
  'gi',
);
const UNQUOTED_PROPERTY_CHAIN_RE =
  /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/;
const UNQUOTED_IDENTIFIER_OR_CHAIN_RE =
  /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;
const UNQUOTED_CODE_TRAILING_RE = /^(?:\(|\[|\?\.|!\.)/;
const UNQUOTED_REL_PATH_RE = /^\.\.?\//;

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

export function makePackerError(message, statusCode = 400, code = 'invalid_request', extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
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

function hasTemplateInterpolation(val) {
  const s = String(val || '');
  const idx = s.indexOf('${');
  return idx !== -1 && s.indexOf('}', idx + 2) !== -1;
}

function isCleanCamelCaseIdentifier(seg) {
  const s = String(seg || '');
  if (!/[a-z0-9][A-Z]/.test(s)) return false;
  const digitCount = (s.match(/\d/g) || []).length;
  if (digitCount > 2) return false;
  const rawParts = s
    .replace(/[$_]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (rawParts.length < 2) return false;
  let longWordCount = 0;
  for (const part of rawParts) {
    if (!/^(?:[A-Z]?[a-z]{2,}|[A-Z]{2,5})\d*$/.test(part)) {
      return false;
    }
    const alpha = part.replace(/\d+$/, '');
    if (alpha.length >= 3) longWordCount++;
  }
  return longWordCount >= 2;
}

function isTokenLikeIdentifierSegment(seg) {
  const s = String(seg || '');
  if (s.length < 16) return false;
  if (isCleanCamelCaseIdentifier(s)) return false;
  if (/\d/.test(s)) return true;
  const ent = computeShannonEntropy(s);
  if (ent >= 4.15) return true;
  const upperCount = (s.match(/[A-Z]/g) || []).length;
  return upperCount >= s.length * 0.35 && /[a-z]/.test(s) && ent >= 3.7;
}

function hasTokenLikeSegment(candidate) {
  return String(candidate || '')
    .split('.')
    .some((seg) => isTokenLikeIdentifierSegment(seg));
}

function isSafeWholeVarRef(val) {
  if (WHOLE_TEMPLATE_REF_RE.test(val)) return true;
  if (!WHOLE_DOLLAR_IDENT_RE.test(val)) return false;
  return !val
    .slice(1)
    .split('_')
    .some((seg) => isTokenLikeIdentifierSegment(seg));
}

function isHighEntropyAssignmentSecret(candidate) {
  const val = String(candidate || '').trim();
  if (val.length < 16) return false;
  if (PLACEHOLDER_SECRET_RE.test(val)) return false;
  if (isSafeWholeVarRef(val)) return false;
  if (hasTemplateInterpolation(val)) return false;
  if (
    OBVIOUS_URL_RE.test(val) &&
    !URL_WITH_CREDENTIALS_RE.test(val) &&
    !URL_SECRET_QUERY_RE.test(val)
  ) {
    return false;
  }
  if (LOWERCASE_PHRASE_OR_KEY_RE.test(val)) return false;
  if (/^(.)\1{7,}$/.test(val)) return false;
  if (/\.(?:mjs|cjs|js|ts|tsx|jsx|json|md|yml|yaml|txt|css|html)$/i.test(val)) return false;
  if (computeShannonEntropy(val) < 3.0) return false;
  return true;
}

function extractAssignmentCandidate(match) {
  const groups = match?.groups || {};
  if (groups.dq !== undefined) return { candidate: groups.dq, quoted: true };
  if (groups.sq !== undefined) return { candidate: groups.sq, quoted: true };
  if (groups.bq !== undefined) return { candidate: groups.bq, quoted: true };
  if (groups.uq !== undefined) return { candidate: groups.uq, quoted: false };
  return { candidate: match?.[1] ?? '', quoted: false };
}

function evaluateAssignmentSecretMatch(chunkText, match) {
  const { candidate, quoted } = extractAssignmentCandidate(match);
  if (!quoted) {
    const matchStart = match.index || 0;
    const matchEnd = matchStart + match[0].length;
    const candidateStart = matchStart + match[0].length - candidate.length;
    const nextChar = String(chunkText || '')[matchEnd] || '';
    const hasTrailingEqBeforeQuote =
      candidate.endsWith('=') &&
      !candidate.endsWith('==') &&
      (nextChar === '"' || nextChar === "'" || nextChar === '`');
    const effCandidate = hasTrailingEqBeforeQuote ? candidate.slice(0, -1) : candidate;

    if (UNQUOTED_PROPERTY_CHAIN_RE.test(effCandidate)) {
      const isPlaceholderEnv = PLACEHOLDER_SECRET_RE.test(effCandidate);
      if (isPlaceholderEnv || !hasTokenLikeSegment(effCandidate)) {
        const lastDotIdx = effCandidate.lastIndexOf('.');
        const rewindIndex = lastDotIdx >= 0 ? candidateStart + lastDotIdx + 1 : -1;
        return { valid: false, reason: 'property_chain', rewindIndex };
      }
    }

    if (
      UNQUOTED_SINGLE_IDENT_RE.test(effCandidate) &&
      /[a-z][A-Z]/.test(effCandidate) &&
      !hasTokenLikeSegment(effCandidate)
    ) {
      return { valid: false, reason: 'camel_identifier', rewindIndex: candidateStart };
    }
  }
  if (!isHighEntropyAssignmentSecret(candidate)) {
    return { valid: false, reason: 'entropy_or_placeholder', rewindIndex: -1 };
  }
  if (!quoted) {
    if (UNQUOTED_REL_PATH_RE.test(candidate)) {
      return { valid: false, reason: 'rel_path', rewindIndex: -1 };
    }
    const matchEnd = (match.index || 0) + match[0].length;
    const trailing = String(chunkText || '').slice(matchEnd, matchEnd + 16);
    if (
      UNQUOTED_IDENTIFIER_OR_CHAIN_RE.test(candidate) &&
      !hasTokenLikeSegment(candidate) &&
      UNQUOTED_CODE_TRAILING_RE.test(trailing)
    ) {
      return { valid: false, reason: 'code_trailing', rewindIndex: -1 };
    }
  }
  return { valid: true, reason: '', rewindIndex: -1 };
}

function scanLineChunkForSecrets(chunkText) {
  for (const { rule, re } of SECRET_RULES) {
    if (re.test(chunkText)) {
      return rule;
    }
  }
  ASSIGNMENT_SECRET_RE.lastIndex = 0;
  let m;
  while ((m = ASSIGNMENT_SECRET_RE.exec(chunkText)) !== null) {
    const evalRes = evaluateAssignmentSecretMatch(chunkText, m);
    if (evalRes.valid) {
      return 'high_entropy_secret_assignment';
    }
    if (evalRes.rewindIndex > m.index) {
      ASSIGNMENT_SECRET_RE.lastIndex = evalRes.rewindIndex;
    }
  }
  return '';
}

export function scanTextForHardcodedSecrets(text, { filePath = '<prompt>' } = {}) {
  const raw = String(text ?? '');
  if (!raw) return { ok: true, findings: [] };
  const lines = raw.split(/\r?\n/);
  const findings = [];
  const chunkStep = MAX_SCAN_LINE_CHUNK_CHARS - SCAN_LINE_CHUNK_OVERLAP;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineText = lines[idx];
    if (!lineText) continue;
    const lineNum = idx + 1;

    if (lineText.length <= MAX_SCAN_LINE_CHUNK_CHARS) {
      const hitRule = scanLineChunkForSecrets(lineText);
      if (hitRule) {
        findings.push({ rule: hitRule, path: filePath, line: lineNum });
      }
      continue;
    }

    for (let offset = 0; offset < lineText.length; offset += chunkStep) {
      const slice = lineText.slice(offset, offset + MAX_SCAN_LINE_CHUNK_CHARS);
      const hitRule = scanLineChunkForSecrets(slice);
      if (hitRule) {
        findings.push({ rule: hitRule, path: filePath, line: lineNum });
        break;
      }
      if (offset + MAX_SCAN_LINE_CHUNK_CHARS >= lineText.length) break;
    }
  }

  return {
    ok: findings.length === 0,
    findings,
  };
}

function redactAssignmentSecretsInLine(line) {
  ASSIGNMENT_SECRET_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let m;
  while ((m = ASSIGNMENT_SECRET_RE.exec(line)) !== null) {
    const evalRes = evaluateAssignmentSecretMatch(line, m);
    if (!evalRes.valid) {
      if (evalRes.rewindIndex > m.index) {
        ASSIGNMENT_SECRET_RE.lastIndex = evalRes.rewindIndex;
      }
      continue;
    }
    const { candidate, quoted } = extractAssignmentCandidate(m);
    const full = m[0];
    const valOffsetInFull = quoted
      ? full.length - 1 - candidate.length
      : full.length - candidate.length;
    const absStart = m.index + valOffsetInFull;
    out += line.slice(cursor, absStart) + '[redacted-secret]';
    cursor = absStart + candidate.length;
  }
  return cursor === 0 ? line : out + line.slice(cursor);
}

function findTruncatedPemEndOffset(text, startIdx, limitIdx) {
  let pos = startIdx;
  const lineEnd = text.indexOf('\n', pos);
  const firstLineEnd = lineEnd === -1 || lineEnd > limitIdx ? limitIdx : lineEnd;
  const firstRest = text.slice(pos, firstLineEnd);
  const inlineMatch = /^[ \t]*[A-Za-z0-9+/=]{16,}[ \t]*\r?$/.exec(firstRest);
  if (inlineMatch) {
    pos = firstLineEnd - (firstRest.endsWith('\r') ? 1 : 0);
  } else if (/^[ \t]*\r?$/.test(firstRest)) {
    pos = firstLineEnd;
  } else {
    return pos;
  }
  if (firstLineEnd >= limitIdx || text[firstLineEnd] !== '\n') {
    return pos;
  }
  pos = firstLineEnd + 1;
  let lastConsumedEnd = inlineMatch ? pos - (firstRest.endsWith('\r') ? 2 : 1) : startIdx;
  let seenBase64 = Boolean(inlineMatch);
  while (pos < limitIdx) {
    const nl = text.indexOf('\n', pos);
    const curLineEnd = nl === -1 || nl > limitIdx ? limitIdx : nl;
    const rawLine = text.slice(pos, curLineEnd);
    const lineContentEnd = curLineEnd - (rawLine.endsWith('\r') ? 1 : 0);
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (curLineEnd >= limitIdx) break;
      const nextNl = text.indexOf('\n', curLineEnd + 1);
      const nextEnd = nextNl === -1 || nextNl > limitIdx ? limitIdx : nextNl;
      const nextTrimmed = text.slice(curLineEnd + 1, nextEnd).trim();
      if (
        PEM_ARMOR_HEADER_RE.test(nextTrimmed) ||
        PEM_BASE64_LINE_RE.test(nextTrimmed) ||
        (seenBase64 && PEM_BASE64_SHORT_TAIL_RE.test(nextTrimmed))
      ) {
        pos = curLineEnd + 1;
        continue;
      }
      break;
    }
    if (PEM_ARMOR_HEADER_RE.test(trimmed) || PEM_BASE64_LINE_RE.test(trimmed)) {
      seenBase64 = seenBase64 || PEM_BASE64_LINE_RE.test(trimmed);
      lastConsumedEnd = lineContentEnd;
      if (curLineEnd >= limitIdx) break;
      pos = curLineEnd + 1;
      continue;
    }
    if (seenBase64 && PEM_BASE64_SHORT_TAIL_RE.test(trimmed)) {
      lastConsumedEnd = lineContentEnd;
      if (curLineEnd >= limitIdx) break;
      pos = curLineEnd + 1;
      continue;
    }
    break;
  }
  return lastConsumedEnd;
}

function redactPemBlocksInText(text) {
  const raw = String(text ?? '');
  if (!raw || !raw.includes('-----BEGIN ')) return raw;
  PEM_BEGIN_RE.lastIndex = 0;
  const begins = [];
  let bm;
  while ((bm = PEM_BEGIN_RE.exec(raw)) !== null) {
    begins.push({ start: bm.index, end: bm.index + bm[0].length });
  }
  if (begins.length === 0) return raw;

  const ends = [];
  if (raw.includes('-----END ')) {
    PEM_END_RE.lastIndex = 0;
    let em;
    while ((em = PEM_END_RE.exec(raw)) !== null) {
      ends.push({ start: em.index, end: em.index + em[0].length });
    }
  }

  let out = '';
  let cursor = 0;
  let endPtr = 0;
  for (let i = 0; i < begins.length; i++) {
    const b = begins[i];
    if (b.start < cursor) continue;
    const limitIdx = i + 1 < begins.length ? begins[i + 1].start : raw.length;
    while (endPtr < ends.length && ends[endPtr].start < b.end) {
      endPtr++;
    }
    let replaceEnd;
    if (endPtr < ends.length && ends[endPtr].start < limitIdx) {
      replaceEnd = ends[endPtr].end;
      endPtr++;
    } else {
      replaceEnd = findTruncatedPemEndOffset(raw, b.end, limitIdx);
    }
    out += raw.slice(cursor, b.start) + '[redacted-secret]';
    cursor = replaceEnd;
  }
  return out + raw.slice(cursor);
}

export function redactSecretsInHistoricalText(text) {
  const raw = String(text ?? '');
  if (!raw) return '';
  const pemRedacted = redactPemBlocksInText(raw);
  const lines = pemRedacted.split(/\r?\n/);
  const redactedLines = lines.map((line) => {
    let out = redactAssignmentSecretsInLine(line);
    for (const { re } of SECRET_RULES) {
      const globalRe = new RegExp(re.source, `${re.flags.replace(/g/g, '')}g`);
      out = out.replace(globalRe, '[redacted-secret]');
    }
    return out;
  });
  return redactedLines.join('\n');
}

export function throwIfSecretFindings(findings) {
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

function isWindowsShortNameSegment(seg, platform = process.platform) {
  if (platform !== 'win32') return false;
  return WINDOWS_SHORT_NAME_SEGMENT_RE.test(String(seg || ''));
}

export function validateRelativeWorkspacePathInput(rawPath, { platform = process.platform } = {}) {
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
    if (isWindowsShortNameSegment(seg, platform)) {
      throw makePackerError(`Invalid file path segment "${seg}": Windows 8.3 short names are forbidden.`);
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

export function resolveSafeFileWithinRoot(baseDir, relPath) {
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
  const realSegs = realRel.split(/[\\/]+/).filter(Boolean);
  if (
    realSegs.some((seg) => seg.toLowerCase() === '.git' || isWindowsShortNameSegment(seg))
  ) {
    throw makePackerError(`Access to forbidden or short-name path "${cleanRel}" is not permitted.`, 403, 'SYMLINK_ESCAPE');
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
  platform = process.platform,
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

  if (platform === 'win32') {
    const rawSegs = effectiveCandidate.split(/[\\/]+/).filter(Boolean);
    const baseSegs = resolvedBase.split(/[\\/]+/).filter(Boolean);
    let commonLen = 0;
    while (
      commonLen < rawSegs.length &&
      commonLen < baseSegs.length &&
      rawSegs[commonLen].toLowerCase() === baseSegs[commonLen].toLowerCase()
    ) {
      commonLen += 1;
    }
    const tailSegs = rawSegs.slice(commonLen);
    if (tailSegs.some((seg) => isWindowsShortNameSegment(seg, platform))) {
      throw makePackerError(
        `Invalid reviewContext.targetWorktreePath "${effectiveCandidate}": Windows 8.3 short names are forbidden.`,
      );
    }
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

function runGitAsync(
  args,
  cwd,
  {
    execFileFn = execFile,
    maxBuffer = 8 * 1024 * 1024,
    timeoutMs = 15000,
    literalPathspecs = false,
  } = {},
) {
  return new Promise((resolveGit, rejectGit) => {
    try {
      const gitArgs = [
        '-c',
        'core.quotepath=false',
        '-c',
        'diff.mnemonicPrefix=false',
        '-c',
        'diff.noprefix=false',
        ...(literalPathspecs ? ['--literal-pathspecs'] : []),
        ...args,
      ];
      execFileFn(
        'git',
        gitArgs,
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

function unescapeGitCQuotedString(rawInner) {
  let out = '';
  for (let i = 0; i < rawInner.length; i++) {
    const ch = rawInner[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    if (i + 1 >= rawInner.length) {
      return '';
    }
    const esc = rawInner[++i];
    if (esc === 'n' || esc === 'r' || esc === '0') return '';
    if (esc === 't') out += '\t';
    else if (esc === '\\') out += '\\';
    else if (esc === '"') out += '"';
    else if (/[0-7]{3}/.test(rawInner.slice(i, i + 3))) {
      const code = Number.parseInt(rawInner.slice(i, i + 3), 8);
      if (code < 0x20 || code === 0x7f) return '';
      out += String.fromCharCode(code);
      i += 2;
    } else {
      out += esc;
    }
  }
  return out;
}

function parseQuotedDiffToken(rest, startIdx) {
  if (rest[startIdx] !== '"') return null;
  let i = startIdx + 1;
  let inner = '';
  while (i < rest.length) {
    const ch = rest[i];
    if (ch === '\\') {
      if (i + 1 >= rest.length) return null;
      inner += ch + rest[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"') {
      return {
        value: unescapeGitCQuotedString(inner),
        nextIdx: i + 1,
      };
    }
    inner += ch;
    i += 1;
  }
  return null;
}

function assertValidParsedDiffRelPath(p) {
  if (!p || typeof p !== 'string' || CONTROL_CHAR_RE.test(p) || p.startsWith('/')) {
    return false;
  }
  const segs = p.split(/[\\/]+/);
  return !segs.some((seg) => seg === '..');
}

function parseGitDiffHeaderPaths(line) {
  const rest = String(line || '').slice('diff --git '.length);
  if (!rest) {
    throw makePackerError('Malformed git diff header: missing file paths (fail-closed).', 400, 'claude_ssh_diff_parse_failed');
  }

  let aPath = '';
  let bPath = '';

  if (rest.startsWith('"')) {
    const first = parseQuotedDiffToken(rest, 0);
    if (!first || rest[first.nextIdx] !== ' ' || rest[first.nextIdx + 1] !== '"') {
      throw makePackerError('Malformed quoted git diff header (fail-closed).', 400, 'claude_ssh_diff_parse_failed');
    }
    const second = parseQuotedDiffToken(rest, first.nextIdx + 1);
    if (!second || second.nextIdx !== rest.length) {
      throw makePackerError('Malformed quoted git diff header (fail-closed).', 400, 'claude_ssh_diff_parse_failed');
    }
    if (!first.value.startsWith('a/') || !second.value.startsWith('b/')) {
      throw makePackerError('Unexpected prefix in quoted git diff header (fail-closed).', 400, 'claude_ssh_diff_parse_failed');
    }
    aPath = first.value.slice(2);
    bPath = second.value.slice(2);
  } else {
    // Handle exact same-path edits even when filename itself contains " b/"
    const mid = (rest.length - 1) / 2;
    if (
      Number.isInteger(mid) &&
      mid >= 3 &&
      rest[mid] === ' ' &&
      rest.startsWith('a/') &&
      rest.slice(mid + 1).startsWith('b/') &&
      rest.slice(2, mid) === rest.slice(mid + 3)
    ) {
      aPath = rest.slice(2, mid);
      bPath = aPath;
    } else {
      const m = /^a\/(.+?) b\/(.+)$/.exec(rest);
      if (m) {
        aPath = m[1];
        bPath = m[2];
      }
    }
  }

  if (!assertValidParsedDiffRelPath(aPath) || !assertValidParsedDiffRelPath(bPath)) {
    throw makePackerError(
      'Unable to parse a/ and b/ paths cleanly from git diff header (fail-closed).',
      400,
      'claude_ssh_diff_parse_failed',
    );
  }
  return { aPath, bPath };
}

function splitDiffByFileSections(diffText, { allowCommitHeader = false } = {}) {
  const raw = String(diffText || '');
  if (!raw.trim()) return [];
  const lines = raw.split(/\r?\n/);
  const sections = [];
  let cur = null;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (cur) sections.push(cur);
      const { aPath, bPath } = parseGitDiffHeaderPaths(line);
      cur = { filePath: bPath, aPath, bPath, lines: [line] };
    } else if (cur) {
      cur.lines.push(line);
    } else {
      if (!allowCommitHeader && line.trim() !== '') {
        throw makePackerError(
          'Unexpected non-header content before diff --git section (fail-closed).',
          400,
          'claude_ssh_diff_parse_failed',
        );
      }
      cur = { filePath: '<header>', aPath: '', bPath: '', lines: [line] };
    }
  }
  if (cur) sections.push(cur);
  return sections.map((sec) => ({
    filePath: sec.filePath,
    aPath: sec.aPath,
    bPath: sec.bPath,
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
    patchPrefixArgs = ['diff', '--no-textconv', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/'];
  } else if (mode === 'staged') {
    nameOnlyArgs = ['diff', '--cached', '--name-only', '-z'];
    patchPrefixArgs = ['diff', '--cached', '--no-textconv', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/'];
  } else if (mode === 'head') {
    nameOnlyArgs = ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD'];
    patchPrefixArgs = ['show', '--patch', '--no-textconv', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--format=medium', 'HEAD'];
  } else {
    // range
    nameOnlyArgs = ['diff', '--name-only', '-z', gitRange];
    patchPrefixArgs = ['diff', '--no-textconv', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', gitRange];
  }

  const rawNames = await runGitAsync(nameOnlyArgs, effectiveDir, { execFileFn, literalPathspecs: true });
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
      literalPathspecs: true,
    });
    if (out) diffChunks.push(out);
  }

  const combinedDiff = diffChunks.join('\n');
  const sections = splitDiffByFileSections(combinedDiff, { allowCommitHeader: mode === 'head' });
  const keptSections = [];
  const includedSet = new Set();

  for (const sec of sections) {
    if (sec.filePath !== '<header>') {
      const exclB = isExcludedSensitiveOrLockPath(sec.bPath || sec.filePath);
      const exclA = sec.aPath ? isExcludedSensitiveOrLockPath(sec.aPath) : { excluded: false, reason: '' };
      const excl = exclB.excluded ? exclB : exclA;
      if (excl.excluded) {
        const excludedName = exclB.excluded ? sec.bPath || sec.filePath : sec.aPath;
        if (!excludedFiles.some((e) => e.path === excludedName)) {
          excludedFiles.push({ path: excludedName, reason: excl.reason });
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
        includedFiles,
        excludedFiles,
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

import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { queryThreadConversationIdsByScope, queryThreadWorktreePathsByScope } from '../db.mjs';
import { getAppDataDir, getProjectMetadataSync, getStateDir } from '../ls-client.mjs';
import { normalizeKey, uriToPath } from '../store.mjs';

/**
 * Expands Windows NTFS 8.3 short paths (`GIT~1`, `ENV~1`, `SETTIN~1.JSO`, etc.) via native OS APIs,
 * preventing short-name bypass of the sensitive credentials blacklist.
 */
export const nativeRealpathSync =
  typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

export const FILE_LIST_MAX_ENTRIES = 500;
export const FILE_STREAM_CATEGORY_VALUES = Object.freeze([
  'image',
  'video',
  'audio',
  'markdown',
  'sql',
  'code',
  'text',
  'pdf',
  'file',
]);

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_SEGMENT_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:[ .].*)?$/i;
const SAFE_CONV_OR_RUN_SEG_RE = /^[A-Za-z0-9._-]{1,200}$/;

const ALLOWED_ENV_VARIANTS = new Set(['.env.example', '.env.sample', '.env.template']);
const SENSITIVE_EXACT_NAMES = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.gnupg',
  '.env',
  '.envrc',
  '.npmrc',
  '.netrc',
  '.pepper',
  'ls-endpoint.json',
  'settings.json',
  'managed-tailscale-serve.json',
  'apt-remote',
]);
const SENSITIVE_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.jks'];
const SENSITIVE_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'auth.db'];

const EXT_INFO_MAP = new Map([
  ['.mp4', { mimeType: 'video/mp4', category: 'video', utf8: false, sandbox: false }],
  ['.mov', { mimeType: 'video/quicktime', category: 'video', utf8: false, sandbox: false }],
  ['.m4v', { mimeType: 'video/x-m4v', category: 'video', utf8: false, sandbox: false }],
  ['.webm', { mimeType: 'video/webm', category: 'video', utf8: false, sandbox: false }],
  ['.mkv', { mimeType: 'video/x-matroska', category: 'video', utf8: false, sandbox: false }],
  ['.avi', { mimeType: 'video/x-msvideo', category: 'video', utf8: false, sandbox: false }],
  ['.mp3', { mimeType: 'audio/mpeg', category: 'audio', utf8: false, sandbox: false }],
  ['.m4a', { mimeType: 'audio/mp4', category: 'audio', utf8: false, sandbox: false }],
  ['.wav', { mimeType: 'audio/wav', category: 'audio', utf8: false, sandbox: false }],
  ['.ogg', { mimeType: 'audio/ogg', category: 'audio', utf8: false, sandbox: false }],
  ['.aac', { mimeType: 'audio/aac', category: 'audio', utf8: false, sandbox: false }],
  ['.flac', { mimeType: 'audio/flac', category: 'audio', utf8: false, sandbox: false }],
  ['.opus', { mimeType: 'audio/opus', category: 'audio', utf8: false, sandbox: false }],
  ['.jpg', { mimeType: 'image/jpeg', category: 'image', utf8: false, sandbox: false }],
  ['.jpeg', { mimeType: 'image/jpeg', category: 'image', utf8: false, sandbox: false }],
  ['.png', { mimeType: 'image/png', category: 'image', utf8: false, sandbox: false }],
  ['.webp', { mimeType: 'image/webp', category: 'image', utf8: false, sandbox: false }],
  ['.gif', { mimeType: 'image/gif', category: 'image', utf8: false, sandbox: false }],
  ['.heic', { mimeType: 'image/heic', category: 'image', utf8: false, sandbox: false }],
  ['.heif', { mimeType: 'image/heif', category: 'image', utf8: false, sandbox: false }],
  ['.svg', { mimeType: 'image/svg+xml', category: 'image', utf8: true, sandbox: true }],
  ['.bmp', { mimeType: 'image/bmp', category: 'image', utf8: false, sandbox: false }],
  ['.ico', { mimeType: 'image/x-icon', category: 'image', utf8: false, sandbox: false }],
  ['.avif', { mimeType: 'image/avif', category: 'image', utf8: false, sandbox: false }],
  ['.pdf', { mimeType: 'application/pdf', category: 'pdf', utf8: false, sandbox: false }],
  ['.md', { mimeType: 'text/markdown', category: 'markdown', utf8: true, sandbox: false }],
  ['.markdown', { mimeType: 'text/markdown', category: 'markdown', utf8: true, sandbox: false }],
  ['.mdx', { mimeType: 'text/markdown', category: 'markdown', utf8: true, sandbox: false }],
  ['.txt', { mimeType: 'text/plain', category: 'text', utf8: true, sandbox: false }],
  ['.log', { mimeType: 'text/plain', category: 'text', utf8: true, sandbox: false }],
  ['.csv', { mimeType: 'text/csv', category: 'text', utf8: true, sandbox: false }],
  ['.tsv', { mimeType: 'text/tab-separated-values', category: 'text', utf8: true, sandbox: false }],
  ['.ini', { mimeType: 'text/plain', category: 'text', utf8: true, sandbox: false }],
  ['.conf', { mimeType: 'text/plain', category: 'text', utf8: true, sandbox: false }],
  ['.json', { mimeType: 'application/json', category: 'code', utf8: true, sandbox: false }],
  ['.js', { mimeType: 'text/javascript', category: 'code', utf8: true, sandbox: false }],
  ['.mjs', { mimeType: 'text/javascript', category: 'code', utf8: true, sandbox: false }],
  ['.cjs', { mimeType: 'text/javascript', category: 'code', utf8: true, sandbox: false }],
  ['.jsx', { mimeType: 'text/javascript', category: 'code', utf8: true, sandbox: false }],
  ['.ts', { mimeType: 'text/typescript', category: 'code', utf8: true, sandbox: false }],
  ['.tsx', { mimeType: 'text/typescript', category: 'code', utf8: true, sandbox: false }],
  ['.swift', { mimeType: 'text/x-swift', category: 'code', utf8: true, sandbox: false }],
  ['.py', { mimeType: 'text/x-python', category: 'code', utf8: true, sandbox: false }],
  ['.java', { mimeType: 'text/x-java-source', category: 'code', utf8: true, sandbox: false }],
  ['.sql', { mimeType: 'application/sql', category: 'sql', utf8: true, sandbox: false }],
  ['.sqlite', { mimeType: 'application/x-sqlite3', category: 'sql', utf8: false, sandbox: false }],
  ['.html', { mimeType: 'text/html', category: 'code', utf8: true, sandbox: true }],
  ['.htm', { mimeType: 'text/html', category: 'code', utf8: true, sandbox: true }],
  ['.xhtml', { mimeType: 'application/xhtml+xml', category: 'code', utf8: true, sandbox: true }],
  ['.css', { mimeType: 'text/css', category: 'code', utf8: true, sandbox: false }],
  ['.scss', { mimeType: 'text/x-scss', category: 'code', utf8: true, sandbox: false }],
  ['.yml', { mimeType: 'application/yaml', category: 'code', utf8: true, sandbox: false }],
  ['.yaml', { mimeType: 'application/yaml', category: 'code', utf8: true, sandbox: false }],
  ['.sh', { mimeType: 'application/x-sh', category: 'code', utf8: true, sandbox: false }],
  ['.bash', { mimeType: 'application/x-sh', category: 'code', utf8: true, sandbox: false }],
  ['.zsh', { mimeType: 'application/x-sh', category: 'code', utf8: true, sandbox: false }],
  ['.xml', { mimeType: 'application/xml', category: 'code', utf8: true, sandbox: true }],
  ['.toml', { mimeType: 'application/toml', category: 'code', utf8: true, sandbox: false }],
  ['.rs', { mimeType: 'text/x-rust', category: 'code', utf8: true, sandbox: false }],
  ['.go', { mimeType: 'text/x-go', category: 'code', utf8: true, sandbox: false }],
  ['.c', { mimeType: 'text/x-c', category: 'code', utf8: true, sandbox: false }],
  ['.cpp', { mimeType: 'text/x-c++', category: 'code', utf8: true, sandbox: false }],
  ['.h', { mimeType: 'text/x-c', category: 'code', utf8: true, sandbox: false }],
  ['.hpp', { mimeType: 'text/x-c++', category: 'code', utf8: true, sandbox: false }],
  ['.kt', { mimeType: 'text/x-kotlin', category: 'code', utf8: true, sandbox: false }],
  ['.rb', { mimeType: 'text/x-ruby', category: 'code', utf8: true, sandbox: false }],
  ['.php', { mimeType: 'application/x-httpd-php', category: 'code', utf8: true, sandbox: false }],
]);

const SANDBOX_MIME_TYPES = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
]);

function makeStreamError(statusCode, code, error, extra = {}) {
  return {
    ok: false,
    statusCode,
    headers: {},
    body: {
      ok: false,
      statusCode,
      code,
      errorCode: code,
      error,
      ...extra,
    },
  };
}

function encodeRfc5987ValueChars(str) {
  return encodeURIComponent(String(str || '')).replace(
    /['()*!]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Infers MIME type, UI category, HTTP Content-Type header value, and CSP sandbox requirement.
 */
export function inferFileMimeAndCategory(fileNameOrPath, explicitMime = '') {
  const cleanName = basename(String(fileNameOrPath || '').trim());
  const lowerName = cleanName.toLowerCase();
  const ext = extname(lowerName);
  let info = EXT_INFO_MAP.get(ext) || null;

  if (!info && ALLOWED_ENV_VARIANTS.has(lowerName)) {
    info = { mimeType: 'text/plain', category: 'text', utf8: true, sandbox: false };
  }

  const cleanExplicit = String(explicitMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const mimeType = info?.mimeType || cleanExplicit || 'application/octet-stream';

  let category = info?.category || 'file';
  if (!info && cleanExplicit) {
    if (cleanExplicit.startsWith('image/')) category = 'image';
    else if (cleanExplicit.startsWith('video/')) category = 'video';
    else if (cleanExplicit.startsWith('audio/')) category = 'audio';
    else if (cleanExplicit === 'application/pdf') category = 'pdf';
    else if (cleanExplicit === 'text/markdown' || cleanExplicit === 'text/x-markdown') category = 'markdown';
    else if (cleanExplicit === 'application/sql' || cleanExplicit === 'text/x-sql') category = 'sql';
    else if (cleanExplicit === 'text/plain' || cleanExplicit === 'text/csv') category = 'text';
    else if (
      cleanExplicit.startsWith('text/') ||
      cleanExplicit === 'application/json' ||
      cleanExplicit === 'application/javascript' ||
      cleanExplicit === 'application/typescript' ||
      cleanExplicit === 'application/xml' ||
      cleanExplicit === 'application/yaml' ||
      cleanExplicit === 'application/x-sh' ||
      cleanExplicit === 'application/toml'
    ) {
      category = 'code';
    }
  }

  const requiresSandboxCsp =
    Boolean(info?.sandbox) ||
    SANDBOX_MIME_TYPES.has(mimeType) ||
    ext === '.svg' ||
    ext === '.html' ||
    ext === '.htm' ||
    ext === '.xhtml' ||
    ext === '.xml';

  const isTextLike =
    Boolean(info?.utf8) ||
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'application/javascript' ||
    mimeType === 'application/xml' ||
    mimeType === 'application/xhtml+xml' ||
    mimeType === 'image/svg+xml';

  const contentTypeHeader = isTextLike ? `${mimeType}; charset=utf-8` : mimeType;

  return {
    mimeType,
    category,
    contentTypeHeader,
    requiresSandboxCsp,
  };
}

/**
 * Checks whether any segment in a relative path hits the global sensitive credentials blacklist
 * (case-insensitive). Allows `.env.example`, `.env.sample`, and `.env.template`.
 */
export function isSensitiveSegment(rawSeg) {
  const lower = String(rawSeg || '')
    .trim()
    .toLowerCase()
    .replace(/[. ]+$/g, '');
  if (!lower) return false;
  if (SENSITIVE_EXACT_NAMES.has(lower)) return true;
  if (lower.startsWith('.env') && !ALLOWED_ENV_VARIANTS.has(lower)) return true;
  if (SENSITIVE_SUFFIXES.some((sfx) => lower.endsWith(sfx))) return true;
  if (SENSITIVE_PREFIXES.some((pfx) => lower.startsWith(pfx))) return true;
  return false;
}

export function hasSensitivePathSegments(segmentsOrPath) {
  const segs = Array.isArray(segmentsOrPath)
    ? segmentsOrPath
    : String(segmentsOrPath || '')
        .split(/[\\/]+/)
        .filter(Boolean);
  for (const seg of segs) {
    if (isSensitiveSegment(seg)) return true;
  }
  return false;
}

/**
 * Validates and converts a `uri` or `path` input before any filesystem call.
 * Rejects UNC paths, Windows device paths/names, NUL/control characters, NTFS ADS colons,
 * and non-local or non-file URL schemes Fail-Closed.
 */
export function parseRemoteFileTargetInput(rawInput) {
  if (typeof rawInput !== 'string') {
    return {
      ok: false,
      statusCode: 400,
      code: 'invalid_request',
      error: '`uri` or `path` must be a non-empty string.',
    };
  }
  const trimmed = rawInput.replace(/^\s+/, '');
  if (!trimmed) {
    return {
      ok: false,
      statusCode: 400,
      code: 'invalid_request',
      error: '`uri` or `path` is required.',
    };
  }
  if (/[ ]$/.test(trimmed)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'forbidden_unsafe_path',
      error: 'Trailing spaces in file paths are forbidden.',
    };
  }
  if (CONTROL_CHARS_RE.test(rawInput)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'forbidden_unsafe_path',
      error: 'Control characters and NUL bytes are forbidden in file paths.',
    };
  }
  if (/^[\\/]{2}/.test(trimmed)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'forbidden_unsafe_path',
      error: 'UNC and Windows device paths are forbidden.',
    };
  }

  let fsPath = trimmed;
  if (/^file:/i.test(trimmed)) {
    if (!/^file:\/\/\/|^file:\/\/localhost\//i.test(trimmed)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_unsafe_path',
        error: 'Non-local or malformed file:// URI is forbidden.',
      };
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return {
        ok: false,
        statusCode: 400,
        code: 'invalid_path',
        error: 'Malformed file:// URI.',
      };
    }
    const authHost = String(parsed.hostname || '').trim().toLowerCase();
    if (authHost && authHost !== 'localhost') {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_unsafe_path',
        error: 'Remote file:// authority host is forbidden.',
      };
    }
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(parsed.pathname || '');
    } catch {
      return {
        ok: false,
        statusCode: 400,
        code: 'invalid_path',
        error: 'Invalid percent-encoding in file:// URI.',
      };
    }
    if (CONTROL_CHARS_RE.test(decodedPath)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_unsafe_path',
        error: 'Control characters and NUL bytes are forbidden in file paths.',
      };
    }
    if (/^[\\/]{2}/.test(decodedPath) || /^\/[\\/]/.test(decodedPath) || /^\/?[\\/]{2}/.test(decodedPath)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_unsafe_path',
        error: 'UNC and Windows device paths are forbidden.',
      };
    }
    if (/^\/[A-Za-z]:/.test(decodedPath)) {
      decodedPath = decodedPath.slice(1);
    }
    fsPath = decodedPath;
  } else if (/^[A-Za-z][A-Za-z0-9+.-]{1,}:/.test(trimmed)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'forbidden_unsafe_path',
      error: 'Only local file paths and file:// URIs are permitted.',
    };
  }

  if (!fsPath || CONTROL_CHARS_RE.test(fsPath) || /^[\\/]{2}/.test(fsPath)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'forbidden_unsafe_path',
      error: 'Unsafe UNC or device path is forbidden.',
    };
  }

  const rawSegments = fsPath.split(/[\\/]+/);
  const nonEmptySegments = rawSegments.filter(Boolean);
  if (nonEmptySegments.length === 1 && /^[A-Za-z]:$/.test(nonEmptySegments[0])) {
    return {
      ok: false,
      statusCode: 403,
      code: 'forbidden_unsafe_path',
      error: 'Bare Windows drive path is forbidden.',
    };
  }
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (!seg) continue;
    const isWinDrive = i === 0 && /^[A-Za-z]:$/.test(seg);
    if (isWinDrive) continue;
    if (seg.includes(':')) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_unsafe_path',
        error: 'NTFS stream colons and embedded drive prefixes are forbidden.',
      };
    }
    if (seg !== '.' && seg !== '..' && /[. ]$/.test(seg)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_unsafe_path',
        error: 'Trailing dots or spaces in path segments are forbidden.',
      };
    }
    if (WINDOWS_RESERVED_SEGMENT_RE.test(seg)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_unsafe_path',
        error: `Windows reserved device name "${seg}" is forbidden.`,
      };
    }
  }

  const isAbs = isAbsolute(fsPath) || /^[A-Za-z]:[\\/]/.test(fsPath) || fsPath.startsWith('/');
  return {
    ok: true,
    fsPath,
    isRelative: !isAbs,
  };
}

function cmpPathForHost(p) {
  const s = resolve(String(p || ''));
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function isRealPathWithinRoot(targetReal, rootReal, allowEqual = false) {
  const normTarget = cmpPathForHost(targetReal);
  const normRoot = cmpPathForHost(rootReal);
  const rel = relative(normRoot, normTarget);
  if (rel === '') {
    return Boolean(allowEqual);
  }
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function extractRelativeSegmentsUnder(targetPath, rootPath) {
  const rel = relative(cmpPathForHost(rootPath), cmpPathForHost(targetPath));
  if (rel === '') return [];
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel.split(/[\\/]+/).filter(Boolean);
}

function tryRegisterSafeDirectoryRoot(rawPath, { label = '', kind = 'workspace', allowedContainerReal = '' } = {}) {
  const checkInput = parseRemoteFileTargetInput(rawPath);
  if (!checkInput.ok || checkInput.isRelative) return null;
  const absRaw = resolve(checkInput.fsPath);
  let lst;
  try {
    lst = lstatSync(absRaw);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return null;
  }
  let realPath;
  try {
    realPath = nativeRealpathSync(absRaw);
  } catch {
    return null;
  }
  let realSt;
  try {
    realSt = statSync(realPath);
  } catch {
    return null;
  }
  if (!realSt.isDirectory()) return null;
  if (allowedContainerReal && !isRealPathWithinRoot(realPath, allowedContainerReal, false)) {
    return null;
  }
  const uri = pathToFileURL(realPath).href;
  return {
    label: String(label || basename(realPath) || realPath),
    kind,
    rawPath: absRaw,
    realPath,
    mtimeMs: realSt.mtimeMs,
    uri,
  };
}

/**
 * Collects the 4 Fail-Closed authorized root categories for a registered scopeKey:
 * 1) coordinator `workspacePath` (falling back to `repoRoot` if empty)
 * 2) `project.json` authoritative `folderUris` via `getProjectMetadataSync`
 * 3) `apt.db` active/historical thread worktrees for `scopeKey`
 * 4) `<appDataDir>/brain/<convId>` directories strictly belonging to `scopeKey`
 */
export function collectAuthorizedScopeRoots(db, coord, options = {}) {
  const roots = [];
  const seenReal = new Set();

  const pushRoot = (candidatePath, meta) => {
    const entry = tryRegisterSafeDirectoryRoot(candidatePath, meta);
    if (!entry) return;
    const key = cmpPathForHost(entry.realPath);
    if (seenReal.has(key)) return;
    seenReal.add(key);
    roots.push(entry);
  };

  // 1. Registered project workspacePath (or repoRoot if workspacePath is empty)
  const primaryWs = String(coord?.workspacePath || coord?.repoRoot || '').trim();
  if (primaryWs) {
    pushRoot(primaryWs, {
      label: basename(primaryWs) || String(coord?.projectName || 'Workspace'),
      kind: 'workspace',
    });
  }

  // 2. Authoritative folderUris from project.json (getProjectMetadataSync)
  const projId = String(coord?.projectId || '').trim();
  if (projId && projId !== 'outside-of-project') {
    const meta = getProjectMetadataSync(projId, {
      ...(options.env ? { env: options.env } : {}),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      ...(options.projectsDir ? { projectsDir: options.projectsDir } : {}),
    });
    const folderUris = Array.isArray(meta?.folderUris) ? meta.folderUris : [];
    for (const rawFolderUri of folderUris) {
      const checkUri = parseRemoteFileTargetInput(String(rawFolderUri || ''));
      if (!checkUri.ok || checkUri.isRelative) continue;
      const decodedFolder = uriToPath(rawFolderUri);
      if (decodedFolder) {
        pushRoot(decodedFolder, {
          label: basename(decodedFolder) || decodedFolder,
          kind: 'project_folder',
        });
      }
    }
  }

  // 3. Active & archived Worktree directories registered for this scopeKey
  const wtPaths = queryThreadWorktreePathsByScope(db, coord.key);
  for (const wt of wtPaths) {
    pushRoot(wt, {
      label: basename(wt) || 'Worktree',
      kind: 'worktree',
    });
  }

  // 4. <appDataDir>/brain/<convId> belonging strictly to this scopeKey
  const appDataDir = options.appDataDir || getAppDataDir(options.env || process.env, options.homeDir);
  const brainBase = join(appDataDir, 'brain');
  let brainBaseReal = '';
  try {
    const bLst = lstatSync(brainBase);
    if (!bLst.isSymbolicLink() && bLst.isDirectory()) {
      brainBaseReal = nativeRealpathSync(brainBase);
    }
  } catch {
    brainBaseReal = '';
  }

  const scopeConvRecords = [];
  if (coord?.conversationId) {
    scopeConvRecords.push({
      conversationId: String(coord.conversationId).trim(),
      label: 'Coordinator Artifacts',
    });
  }
  if (Array.isArray(coord?.retiredCoordinators)) {
    for (const rc of coord.retiredCoordinators) {
      const rcid = String(rc?.conversationId || rc?.retiredConvId || '').trim();
      if (rcid) {
        scopeConvRecords.push({
          conversationId: rcid,
          label: `Coordinator (${rcid.slice(0, 8)})`,
        });
      }
    }
  }

  const scopeThreads = queryThreadConversationIdsByScope(db, coord.key);
  for (const th of scopeThreads) {
    if (th.conversationId) {
      const tag = th.localId || th.threadId.slice(0, 10);
      scopeConvRecords.push({
        conversationId: th.conversationId,
        label: tag ? `${tag} Artifacts` : `Artifacts (${th.conversationId.slice(0, 8)})`,
      });
    }
  }

  if (brainBaseReal) {
    for (const rec of scopeConvRecords) {
      const cid = rec.conversationId;
      if (!cid || cid.includes('..') || !SAFE_CONV_OR_RUN_SEG_RE.test(cid)) continue;
      pushRoot(join(brainBase, cid), {
        label: rec.label,
        kind: 'artifacts',
        allowedContainerReal: brainBaseReal,
      });
    }
  }

  // Thread-owned attachment staging directories (Codex/Claude) strictly for /files/stream media playback
  const ownedAttachmentDirs = [];
  const seenAttDirs = new Set();
  let stateDir = '';
  try {
    stateDir = options.stateDir || getStateDir();
  } catch {
    stateDir = '';
  }
  if (stateDir) {
    const codexRunsBase = join(stateDir, 'codex-runs');
    const claudeRunsBase = join(stateDir, 'claude-runs');
    for (const th of scopeThreads) {
      const isClaude = th.engine === 'claude';
      const isCodex = th.engine === 'codex';
      if (!isClaude && !isCodex) continue;
      const runsBase = isClaude ? claudeRunsBase : codexRunsBase;
      let runsBaseReal = '';
      try {
        const rl = lstatSync(runsBase);
        if (!rl.isSymbolicLink() && rl.isDirectory()) {
          runsBaseReal = nativeRealpathSync(runsBase);
        }
      } catch {
        runsBaseReal = '';
      }
      if (!runsBaseReal) continue;

      const rawRunDir = isClaude ? th.claudeRunDir : th.codexRunDir;
      const fallbackSeg = th.threadId || th.conversationId || '';
      const candidateRunDir = rawRunDir || (SAFE_CONV_OR_RUN_SEG_RE.test(fallbackSeg) ? join(runsBase, fallbackSeg) : '');
      if (!candidateRunDir) continue;
      const runEntry = tryRegisterSafeDirectoryRoot(candidateRunDir, {
        label: 'run',
        kind: 'thread_run',
        allowedContainerReal: runsBaseReal,
      });
      if (!runEntry) continue;
      const attEntry = tryRegisterSafeDirectoryRoot(join(runEntry.realPath, 'attachments'), {
        label: 'attachments',
        kind: 'thread_attachments',
        allowedContainerReal: runEntry.realPath,
      });
      if (attEntry) {
        const k = cmpPathForHost(attEntry.realPath);
        if (!seenAttDirs.has(k)) {
          seenAttDirs.add(k);
          ownedAttachmentDirs.push(attEntry);
        }
      }
    }
  }

  return {
    roots,
    ownedAttachmentDirs,
  };
}

/**
 * Resolves and authorizes a target file or directory inside the scope's allowed roots.
 */
export function resolveAuthorizedFileTarget({
  db,
  coord,
  rawTarget,
  allowDirectory = false,
  allowOwnedRunAttachments = false,
  options = {},
}) {
  const parsed = parseRemoteFileTargetInput(rawTarget);
  if (!parsed.ok) {
    return makeStreamError(parsed.statusCode, parsed.code, parsed.error);
  }

  const { roots, ownedAttachmentDirs } = collectAuthorizedScopeRoots(db, coord, options);
  const candidateRoots =
    !allowDirectory && allowOwnedRunAttachments
      ? [...roots, ...ownedAttachmentDirs]
      : roots;

  let resolvedLexical;
  if (parsed.isRelative) {
    const primaryBase = roots[0]?.rawPath || roots[0]?.realPath || '';
    if (!primaryBase) {
      return makeStreamError(
        403,
        'forbidden_outside_scope',
        'No authorized workspace directory exists for this project scope.',
      );
    }
    resolvedLexical = resolve(primaryBase, parsed.fsPath);
  } else {
    resolvedLexical = resolve(parsed.fsPath);
  }

  // Find lexical root match BEFORE any fs access so external probes always return 403
  let lexicalMatchedRoot = null;
  let lexicalRelSegs = null;
  for (const r of candidateRoots) {
    const segsByReal = extractRelativeSegmentsUnder(resolvedLexical, r.realPath);
    if (segsByReal !== null && (allowDirectory || segsByReal.length > 0)) {
      lexicalMatchedRoot = r;
      lexicalRelSegs = segsByReal;
      break;
    }
    const segsByRaw = extractRelativeSegmentsUnder(resolvedLexical, r.rawPath);
    if (segsByRaw !== null && (allowDirectory || segsByRaw.length > 0)) {
      lexicalMatchedRoot = r;
      lexicalRelSegs = segsByRaw;
      break;
    }
  }

  if (!lexicalMatchedRoot) {
    return makeStreamError(
      403,
      'forbidden_outside_scope',
      'Target path is outside authorized project roots.',
    );
  }

  if (hasSensitivePathSegments(lexicalRelSegs)) {
    return makeStreamError(
      403,
      'forbidden_sensitive_file',
      'Access to sensitive credential or configuration files is forbidden.',
    );
  }

  let lst;
  try {
    lst = lstatSync(resolvedLexical);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return makeStreamError(404, 'file_not_found', 'Target path does not exist.');
    }
    return makeStreamError(403, 'forbidden_access', err?.message || 'Cannot stat target path.');
  }

  let realPath;
  try {
    realPath = nativeRealpathSync(resolvedLexical);
  } catch {
    if (lst.isSymbolicLink()) {
      return makeStreamError(
        403,
        'forbidden_symlink',
        'Refusing dangling or unresolvable symbolic link.',
      );
    }
    return makeStreamError(404, 'file_not_found', 'Target path cannot be resolved.');
  }

  let matchedRoot = null;
  let realRelSegs = null;
  for (const r of candidateRoots) {
    const segs = extractRelativeSegmentsUnder(realPath, r.realPath);
    if (segs !== null && (allowDirectory || segs.length > 0)) {
      matchedRoot = r;
      realRelSegs = segs;
      break;
    }
  }

  if (!matchedRoot) {
    return makeStreamError(
      403,
      'forbidden_outside_scope',
      'Resolved realpath escapes authorized project roots.',
    );
  }

  if (hasSensitivePathSegments(realRelSegs)) {
    return makeStreamError(
      403,
      'forbidden_sensitive_file',
      'Resolved target references a forbidden sensitive file or directory.',
    );
  }

  let st;
  try {
    st = statSync(realPath);
  } catch {
    return makeStreamError(404, 'file_not_found', 'Target file is not accessible.');
  }

  if (allowDirectory) {
    if (!st.isDirectory()) {
      return makeStreamError(400, 'not_a_directory', 'Target path is not a directory.');
    }
  } else {
    if (st.isDirectory()) {
      return makeStreamError(400, 'not_a_file', 'Target path is a directory, not a file.');
    }
    if (!st.isFile()) {
      return makeStreamError(
        403,
        'forbidden_file_type',
        'Non-regular files (FIFO, socket, block/character device) are forbidden.',
      );
    }
  }

  return {
    ok: true,
    realPath,
    stat: st,
    matchedRoot,
    roots,
    relSegments: realRelSegs,
  };
}

/**
 * Parses an HTTP `Range` header according to RFC 9110 for single-range byte serving.
 * Multi-range headers gracefully degrade to full `200` delivery.
 */
export function parseByteRangeHeader(rawRangeHeader, totalSize) {
  if (rawRangeHeader === undefined || rawRangeHeader === null) {
    return {
      ok: true,
      isRange: false,
      start: 0,
      end: totalSize > 0 ? totalSize - 1 : 0,
      length: totalSize,
    };
  }
  const raw = Array.isArray(rawRangeHeader)
    ? String(rawRangeHeader[0] || '').trim()
    : String(rawRangeHeader).trim();
  if (!raw) {
    return {
      ok: true,
      isRange: false,
      start: 0,
      end: totalSize > 0 ? totalSize - 1 : 0,
      length: totalSize,
    };
  }
  if (!/^bytes=/i.test(raw)) {
    return {
      ok: true,
      isRange: false,
      start: 0,
      end: totalSize > 0 ? totalSize - 1 : 0,
      length: totalSize,
    };
  }
  const spec = raw.slice('bytes='.length).trim();
  if (!spec) {
    return { ok: false, statusCode: 416 };
  }
  if (totalSize <= 0) {
    return { ok: false, statusCode: 416 };
  }
  if (spec.includes(',')) {
    // Degrade complex multi-range requests cleanly to full 200 stream
    return {
      ok: true,
      isRange: false,
      start: 0,
      end: totalSize - 1,
      length: totalSize,
    };
  }
  const match = spec.match(/^(\d*)-(\d*)$/);
  if (!match) {
    return { ok: false, statusCode: 416 };
  }
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) {
    return { ok: false, statusCode: 416 };
  }
  if (!startStr && endStr) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { ok: false, statusCode: 416 };
    }
    const start = Math.max(0, totalSize - suffix);
    const end = totalSize - 1;
    return {
      ok: true,
      isRange: true,
      start,
      end,
      length: end - start + 1,
    };
  }
  if (startStr && !endStr) {
    const start = Number(startStr);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
      return { ok: false, statusCode: 416 };
    }
    const end = totalSize - 1;
    return {
      ok: true,
      isRange: true,
      start,
      end,
      length: end - start + 1,
    };
  }
  const start = Number(startStr);
  const rawEnd = Number(endStr);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(rawEnd) ||
    start < 0 ||
    start > rawEnd ||
    start >= totalSize
  ) {
    return { ok: false, statusCode: 416 };
  }
  const end = Math.min(rawEnd, totalSize - 1);
  return {
    ok: true,
    isRange: true,
    start,
    end,
    length: end - start + 1,
  };
}

/**
 * Prepares a `GET` / `HEAD /_r/api/v1/files/stream` response descriptor with HTTP `206` Range
 * support and strict security headers (`nosniff`, `ETag`, `Content-Disposition`, SVG/HTML `CSP: sandbox`).
 */
export function prepareAuthorizedFileStream({
  db,
  coord,
  method = 'GET',
  query = {},
  headers = {},
  options = {},
}) {
  const normMethod = String(method || 'GET').toUpperCase();
  if (normMethod !== 'GET' && normMethod !== 'HEAD') {
    return makeStreamError(405, 'method_not_allowed', 'Method not allowed.', {
      allow: 'GET, HEAD',
    });
  }

  const rawTarget = query.uri !== undefined && query.uri !== '' ? query.uri : query.path;
  const resolved = resolveAuthorizedFileTarget({
    db,
    coord,
    rawTarget,
    allowDirectory: false,
    allowOwnedRunAttachments: true,
    options,
  });
  if (!resolved.ok) {
    return resolved;
  }

  const { realPath, stat, relSegments } = resolved;
  const totalSize = Math.max(0, Number(stat.size) || 0);
  const fileName = basename(realPath);
  const auditTarget = Array.isArray(relSegments) && relSegments.length > 0 ? relSegments.join('/') : fileName;
  const mimeInfo = inferFileMimeAndCategory(fileName);
  const etag = `"${totalSize}-${Math.round(Number(stat.mtimeMs) || 0)}"`;
  const rangeRes = parseByteRangeHeader(headers?.range ?? headers?.Range, totalSize);

  const baseHeaders = {
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'private, no-store',
    ETag: etag,
    'Content-Disposition': `inline; filename*=UTF-8''${encodeRfc5987ValueChars(fileName)}`,
    ...(mimeInfo.requiresSandboxCsp
      ? { 'Content-Security-Policy': "sandbox; default-src 'none'" }
      : {}),
  };

  if (!rangeRes.ok) {
    return {
      statusCode: 416,
      headers: {
        ...baseHeaders,
        'Content-Type': mimeInfo.contentTypeHeader,
        'Content-Range': `bytes */${totalSize}`,
        'Content-Length': '0',
      },
      streamSpec: {
        isHead: true,
        isRangeUnsatisfiable: true,
        filePath: realPath,
        totalSize,
        scopeKey: coord.key,
        auditTarget,
      },
    };
  }

  const statusCode = rangeRes.isRange ? 206 : 200;
  const outHeaders = {
    ...baseHeaders,
    'Content-Type': mimeInfo.contentTypeHeader,
    'Content-Length': String(rangeRes.length),
    ...(rangeRes.isRange
      ? { 'Content-Range': `bytes ${rangeRes.start}-${rangeRes.end}/${totalSize}` }
      : {}),
  };

  return {
    statusCode,
    headers: outHeaders,
    streamSpec: {
      isHead: normMethod === 'HEAD' || rangeRes.length === 0,
      isRangeUnsatisfiable: false,
      filePath: realPath,
      start: rangeRes.start,
      end: rangeRes.end,
      length: rangeRes.length,
      totalSize,
      scopeKey: coord.key,
      auditTarget,
    },
  };
}

/**
 * Opens an authorized regular file descriptor without following trailing symlinks where supported,
 * writes HTTP headers only after open+fstat succeed, and guarantees idempotent audit completion
 * across stream end, read error, and premature client disconnection.
 */
export function sendPreparedFileStreamResponse(
  req,
  res,
  prepared,
  {
    onFinish,
    openSyncFn = openSync,
    fstatSyncFn = fstatSync,
    closeSyncFn = closeSync,
    createReadStreamFn = createReadStream,
  } = {},
) {
  const statusCode = Number(prepared?.statusCode) || 200;
  const headersOut = prepared?.headers || {};
  const spec = prepared?.streamSpec;
  let finished = false;
  const finishOnce = (finalStatus, finishReason = 'ok') => {
    if (finished) return;
    finished = true;
    onFinish?.(finalStatus, finishReason);
  };

  if (!spec || spec.isHead || spec.length <= 0) {
    res.writeHead(statusCode, headersOut);
    res.end();
    finishOnce(statusCode, spec?.isRangeUnsatisfiable ? 'range_not_satisfiable' : 'ok');
    return;
  }

  const writePreStreamJsonError = (errStatus, errCode, errMsg, extraHeaders = {}) => {
    const payload = JSON.stringify({
      ok: false,
      statusCode: errStatus,
      code: errCode,
      errorCode: errCode,
      error: errMsg,
    });
    if (!res.headersSent) {
      res.writeHead(errStatus, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
        ...extraHeaders,
      });
      res.end(payload);
    } else {
      try {
        res.end();
      } catch {
        // Ignore end error
      }
    }
    finishOnce(errStatus, errCode);
  };

  let openedFd = null;
  let openedStat = null;
  const noFollowFlag =
    process.platform !== 'win32' && typeof fsConstants?.O_NOFOLLOW === 'number'
      ? fsConstants.O_NOFOLLOW
      : 0;
  try {
    try {
      openedFd = openSyncFn(spec.filePath, (fsConstants?.O_RDONLY || 0) | noFollowFlag);
    } catch (openErr) {
      if (noFollowFlag && openErr?.code === 'EINVAL') {
        openedFd = openSyncFn(spec.filePath, fsConstants?.O_RDONLY || 0);
      } else {
        throw openErr;
      }
    }
    openedStat = fstatSyncFn(openedFd);
    if (!openedStat || typeof openedStat.isFile !== 'function' || !openedStat.isFile()) {
      const err = new Error('Target path is no longer a regular file.');
      err.code = 'ERR_NOT_REGULAR_FILE';
      throw err;
    }
  } catch (openErr) {
    if (typeof openedFd === 'number') {
      try {
        closeSyncFn(openedFd);
      } catch {
        // Ignore close error
      }
    }
    if (openErr?.code === 'ENOENT' || openErr?.code === 'ENOTDIR') {
      writePreStreamJsonError(404, 'file_not_found', 'Target file does not exist.');
      return;
    }
    if (openErr?.code === 'ERR_NOT_REGULAR_FILE' || openErr?.code === 'ELOOP') {
      writePreStreamJsonError(403, 'forbidden_file_type', 'Target file failed descriptor safety check.');
      return;
    }
    writePreStreamJsonError(500, 'stream_read_error', 'Failed to open target file stream.');
    return;
  }

  const actualSize = Math.max(0, Number(openedStat.size) || 0);
  if (statusCode === 206 && (spec.start >= actualSize || spec.end >= actualSize)) {
    try {
      closeSyncFn(openedFd);
    } catch {
      // Ignore close error
    }
    writePreStreamJsonError(
      416,
      'range_not_satisfiable',
      'Requested byte range exceeds current file size.',
      { 'Content-Range': `bytes */${actualSize}` },
    );
    return;
  }

  let stream;
  try {
    stream = createReadStreamFn(null, {
      fd: openedFd,
      autoClose: true,
      start: spec.start,
      end: spec.end,
    });
  } catch {
    try {
      closeSyncFn(openedFd);
    } catch {
      // Ignore close error
    }
    writePreStreamJsonError(500, 'stream_read_error', 'Failed to initialize target file stream.');
    return;
  }

  let cleaned = false;
  const cleanupListeners = () => {
    req?.removeListener?.('aborted', onAborted);
    res?.removeListener?.('close', onPrematureClose);
    res?.removeListener?.('error', onPrematureClose);
  };
  const destroyStream = (abortReason = 'client_aborted') => {
    if (!cleaned) {
      cleaned = true;
      cleanupListeners();
      try {
        stream.destroy();
      } catch {
        // Ignore destroy error
      }
    }
    finishOnce(statusCode, abortReason);
  };
  const onPrematureClose = () => {
    if (!res.writableEnded) {
      destroyStream('client_aborted');
    }
  };
  const onAborted = () => destroyStream('client_aborted');

  // Bind disconnect tracking strictly on res.on('close') + req.on('aborted') (not req.on('close') on Node 16+)
  res?.on?.('close', onPrematureClose);
  res?.on?.('error', onPrematureClose);
  req?.on?.('aborted', onAborted);
  stream.on('close', cleanupListeners);

  stream.on('error', () => {
    if (!res.headersSent) {
      if (!cleaned) {
        cleaned = true;
        cleanupListeners();
        try {
          stream.destroy();
        } catch {
          // Ignore destroy error
        }
      }
      writePreStreamJsonError(500, 'stream_read_error', 'Failed to read target file stream.');
      return;
    }
    destroyStream('stream_read_error');
    try {
      res.end();
    } catch {
      // Ignore end error
    }
  });

  stream.on('end', () => {
    cleanupListeners();
    finishOnce(statusCode, 'ok');
  });

  res.writeHead(statusCode, headersOut);
  stream.pipe(res);
}

/**
 * Lists directory contents or authorized scope root hubs for `GET /_r/api/v1/files/list`.
 */
export function listAuthorizedScopeFiles({ db, coord, query = {}, options = {} }) {
  const { roots } = collectAuthorizedScopeRoots(db, coord, options);
  const publicRoots = roots.map((r) => ({ label: r.label, uri: r.uri }));
  const rawUri = query.uri !== undefined && query.uri !== '' ? query.uri : query.path;
  const hasExplicitUri = typeof rawUri === 'string' && rawUri.trim() !== '';

  if (!hasExplicitUri) {
    if (roots.length === 0) {
      return {
        statusCode: 200,
        body: {
          ok: true,
          scopeKey: coord.key,
          currentUri: '',
          currentLabel: 'Roots',
          parentUri: null,
          roots: publicRoots,
          entries: [],
        },
      };
    }
    if (roots.length > 1) {
      const rootEntries = roots.slice(0, FILE_LIST_MAX_ENTRIES).map((r) => ({
        name: r.label,
        kind: 'dir',
        size: 0,
        mtimeMs: Math.round(Number(r.mtimeMs) || 0),
        mimeType: 'inode/directory',
        category: 'file',
        uri: r.uri,
      }));
      return {
        statusCode: 200,
        body: {
          ok: true,
          scopeKey: coord.key,
          currentUri: '',
          currentLabel: 'Roots',
          parentUri: null,
          roots: publicRoots,
          entries: rootEntries,
        },
      };
    }
  }

  const targetUri = hasExplicitUri ? rawUri : roots[0].uri;
  const resolved = resolveAuthorizedFileTarget({
    db,
    coord,
    rawTarget: targetUri,
    allowDirectory: true,
    allowOwnedRunAttachments: false,
    options,
  });
  if (!resolved.ok) {
    return resolved;
  }

  const { realPath, matchedRoot } = resolved;
  const isAtRoot = cmpPathForHost(realPath) === cmpPathForHost(matchedRoot.realPath);
  const parentUri = isAtRoot ? null : pathToFileURL(dirname(realPath)).href;

  let dirents;
  try {
    dirents = readdirSync(realPath, { withFileTypes: true });
  } catch (err) {
    return makeStreamError(403, 'forbidden_access', err?.message || 'Cannot read directory.');
  }

  const dirs = [];
  const files = [];
  for (const d of dirents) {
    const name = String(d?.name || '');
    if (!name || CONTROL_CHARS_RE.test(name)) continue;
    if (isSensitiveSegment(name)) continue;

    const childPath = join(realPath, name);
    let childLst;
    try {
      childLst = lstatSync(childPath);
    } catch {
      continue;
    }

    let childReal;
    try {
      childReal = nativeRealpathSync(childPath);
    } catch {
      // Skip dangling symlinks
      continue;
    }

    const relFromRoot = extractRelativeSegmentsUnder(childReal, matchedRoot.realPath);
    if (relFromRoot === null || relFromRoot.length === 0 || hasSensitivePathSegments(relFromRoot)) {
      // Skip symlinks escaping root or pointing at sensitive targets
      continue;
    }

    let st;
    try {
      st = statSync(childReal);
    } catch {
      continue;
    }

    if (childLst.isSymbolicLink() && !st.isDirectory() && !st.isFile()) {
      continue;
    }

    if (st.isDirectory()) {
      dirs.push({
        name,
        kind: 'dir',
        size: 0,
        mtimeMs: Math.round(Number(st.mtimeMs) || 0),
        mimeType: 'inode/directory',
        category: 'file',
        uri: pathToFileURL(childReal).href,
      });
    } else if (st.isFile()) {
      const mimeInfo = inferFileMimeAndCategory(basename(childReal));
      files.push({
        name,
        kind: 'file',
        size: Math.max(0, Number(st.size) || 0),
        mtimeMs: Math.round(Number(st.mtimeMs) || 0),
        mimeType: mimeInfo.mimeType,
        category: mimeInfo.category,
        uri: pathToFileURL(childReal).href,
      });
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  const entries = [...dirs, ...files].slice(0, FILE_LIST_MAX_ENTRIES);

  return {
    statusCode: 200,
    body: {
      ok: true,
      scopeKey: coord.key,
      currentUri: pathToFileURL(realPath).href,
      currentLabel: isAtRoot ? matchedRoot.label : basename(realPath) || matchedRoot.label,
      parentUri,
      roots: publicRoots,
      entries,
    },
  };
}

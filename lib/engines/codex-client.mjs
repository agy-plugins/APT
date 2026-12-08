import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { sanitizeModelDisplayText } from '../model-format.mjs';

export const CODEX_INSTALL_COMMAND = 'npm install -g @openai/codex';
export const CODEX_INSTALL_ARGS = Object.freeze(['install', '-g', '@openai/codex']);
export const CODEX_LOGIN_COMMAND = 'codex login';
export const CODEX_NODE_DOWNLOAD_URL = 'https://nodejs.org/';
export const CODEX_DOCS_URL = 'https://github.com/openai/codex';

export const CODEX_MODEL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
export const CODEX_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
export const CODEX_EFFORT_SET = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);
export const CODEX_SANDBOX_MODE_SET = new Set([
  'read-only',
  'workspace-write',
  'danger-full-access',
]);

const CODEX_CONFIG_TOP_WHITELIST = new Set([
  'model',
  'model_provider',
  'model_reasoning_effort',
  'approval_policy',
  'sandbox_mode',
  'service_tier',
  'personality',
]);

export const PROBE_CACHE_TTL_MS = 60_000;
const MODELS_CATALOG_CACHE_MAX = 16;
const BUNDLED_CATALOG_CACHE_MAX = 16;
const BUNDLED_MODELS_TIMEOUT_MS = 4000;
let probeCache = { sig: '', expiresAt: 0, value: null };
const modelsCatalogCache = new Map(); // codexHome -> { stamp, parsedMeta: { fetchedAt, clientVersion, models } }
const bundledModelsCatalogCache = new Map(); // `${binaryPath}|${version}` -> { binaryPath, version, models }
let codexInstallInFlight = false;

export function resetCodexModelsCatalogCache() {
  modelsCatalogCache.clear();
  bundledModelsCatalogCache.clear();
}

export function resetCodexProbeCache() {
  probeCache = { sig: '', expiresAt: 0, value: null };
  modelsCatalogCache.clear();
  bundledModelsCatalogCache.clear();
}

export function isCodexInstallInFlight() {
  return codexInstallInFlight;
}

export function sanitizeCodexText(raw) {
  return sanitizeModelDisplayText(raw);
}

const SUBPROCESS_STRIPPED_ENV_KEYS = new Set([
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_AGENTAPI_EXE',
]);

function stripMiddleDotsPreserveLines(raw) {
  const text = String(raw ?? '');
  if (!text || !text.includes('\u00b7')) return text;
  return text
    .split(/\r?\n/)
    .map((line) => (line.includes('\u00b7') ? line.replace(/\s*\u00b7+\s*/g, ' - ') : line))
    .join('\n');
}

/**
 * Redacts potential secrets/tokens from surfaced Codex error or output text before display/storage
 * while preserving line breaks.
 */
export function redactPotentialSecrets(raw) {
  const redacted = String(raw ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,4096}(?:\.[A-Za-z0-9_-]{1,1024})?(?![A-Za-z0-9_-])/g,
      '[redacted]',
    )
    .replace(
      /\b(ANTIGRAVITY_CSRF_TOKEN|[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|CSRF_TOKEN|_TOKEN|_SECRET|PASSWORD)|AUTHORIZATION|x-api-key)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[redacted]',
    );
  return stripMiddleDotsPreserveLines(redacted);
}

/**
 * Strips host IDE/IPC credential environment variables before spawning external npm/codex child processes.
 */
export function buildSanitizedSubprocessEnv(env = process.env) {
  const src = env && typeof env === 'object' ? env : process.env;
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    if (SUBPROCESS_STRIPPED_ENV_KEYS.has(String(k || '').toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

export function isRegularFile(filePath) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isDirectory(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return false;
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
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

function isPathWithin(childPath, parentPath, platform = process.platform) {
  if (!childPath || !parentPath) return false;
  const norm = (p) => {
    let s = normalizeTargetPath(p);
    if (platform === 'win32') s = s.toLowerCase();
    return s.replace(/[\\/]+$/, '');
  };
  const c = norm(childPath);
  const p = norm(parentPath);
  if (!c || !p) return false;
  if (c === p) return true;
  return c.startsWith(`${p}/`) || c.startsWith(`${p}\\`);
}

function isSafeNonSymlinkEntryWithin(entryPath, realBoundaryDir, expectType = 'file', platform = process.platform) {
  if (!entryPath || !realBoundaryDir) return false;
  let lst;
  try {
    lst = lstatSync(entryPath);
  } catch {
    return false;
  }
  if (lst.isSymbolicLink()) return false;
  if (expectType === 'file' && !lst.isFile()) return false;
  if (expectType === 'dir' && !lst.isDirectory()) return false;
  const realEntry = safeRealpath(entryPath);
  if (!realEntry) return false;
  return isPathWithin(realEntry, realBoundaryDir, platform);
}

const CODEX_PLATFORM_TARGETS = Object.freeze({
  'win32:x64': {
    pkgShort: 'codex-win32-x64',
    triple: 'x86_64-pc-windows-msvc',
    binName: 'codex.exe',
  },
  'win32:arm64': {
    pkgShort: 'codex-win32-arm64',
    triple: 'aarch64-pc-windows-msvc',
    binName: 'codex.exe',
  },
  'darwin:x64': {
    pkgShort: 'codex-darwin-x64',
    triple: 'x86_64-apple-darwin',
    binName: 'codex',
  },
  'darwin:arm64': {
    pkgShort: 'codex-darwin-arm64',
    triple: 'aarch64-apple-darwin',
    binName: 'codex',
  },
  'linux:x64': {
    pkgShort: 'codex-linux-x64',
    triple: 'x86_64-unknown-linux-musl',
    binName: 'codex',
  },
  'linux:arm64': {
    pkgShort: 'codex-linux-arm64',
    triple: 'aarch64-unknown-linux-musl',
    binName: 'codex',
  },
  'android:x64': {
    pkgShort: 'codex-linux-x64',
    triple: 'x86_64-unknown-linux-musl',
    binName: 'codex',
  },
  'android:arm64': {
    pkgShort: 'codex-linux-arm64',
    triple: 'aarch64-unknown-linux-musl',
    binName: 'codex',
  },
});

function readPackageNameSafe(pkgRoot) {
  const pkgJsonPath = join(pkgRoot, 'package.json');
  if (!isRegularFile(pkgJsonPath)) return '';
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    return String(parsed?.name || '').trim();
  } catch {
    return '';
  }
}

function isCodexPackageEntryScript(scriptPath) {
  const clean = normalizeTargetPath(scriptPath);
  if (!clean) return null;
  if (!/^codex\.(?:js|mjs)$/i.test(basename(clean))) return null;
  const binDir = dirname(clean);
  if (basename(binDir).toLowerCase() !== 'bin') return null;
  const pkgRoot = dirname(binDir);
  if (!isDirectory(pkgRoot)) return null;
  const pkgName = readPackageNameSafe(pkgRoot);
  if (pkgName && pkgName !== '@openai/codex') return null;
  const isAtOpenAiCodexDir =
    basename(pkgRoot).toLowerCase() === 'codex' &&
    basename(dirname(pkgRoot)).toLowerCase() === '@openai';
  if (pkgName !== '@openai/codex' && !isAtOpenAiCodexDir) return null;
  return {
    pkgRoot,
    realPkgRoot: safeRealpath(pkgRoot) || pkgRoot,
  };
}

function collectCodexVendorLocations(pkgRoot, realPkgRoot, pkgShort, platform = process.platform) {
  const out = [];
  const seenVendor = new Set();
  const pushLoc = (vendorRoot, pkgBoundaryDir) => {
    const normVendor = normalizeTargetPath(vendorRoot);
    const key = platform === 'win32' ? normVendor.toLowerCase() : normVendor;
    if (seenVendor.has(key)) return;
    seenVendor.add(key);
    out.push({ vendorRoot: normVendor, pkgBoundaryDir: normalizeTargetPath(pkgBoundaryDir) });
  };

  const roots = [pkgRoot];
  if (realPkgRoot && realPkgRoot !== pkgRoot) roots.push(realPkgRoot);

  for (const baseRoot of roots) {
    // 1. Nested layout: node_modules/@openai/codex/node_modules/@openai/codex-<platform>/vendor
    const nestedPkgDir = join(baseRoot, 'node_modules', '@openai', pkgShort);
    pushLoc(join(nestedPkgDir, 'vendor'), nestedPkgDir);

    // 2. Hoisted layout: sibling under @openai or ancestor node_modules/@openai/codex-<platform>/vendor
    if (basename(dirname(baseRoot)).toLowerCase() === '@openai') {
      const siblingPkgDir = join(dirname(baseRoot), pkgShort);
      pushLoc(join(siblingPkgDir, 'vendor'), siblingPkgDir);
    }
    let curDir = dirname(baseRoot);
    for (let depth = 0; depth < 4; depth++) {
      const parent = dirname(curDir);
      const ancPkgDir = join(curDir, 'node_modules', '@openai', pkgShort);
      pushLoc(join(ancPkgDir, 'vendor'), ancPkgDir);
      if (!parent || parent === curDir) break;
      curDir = parent;
    }

    // 3. Legacy bundled layout: @openai/codex/vendor
    pushLoc(join(baseRoot, 'vendor'), baseRoot);
  }
  return out;
}

/**
 * Statically resolves `@openai/codex/bin/codex.js` to its underlying platform native `codex.exe` / `codex`
 * binary inside `@openai/codex-<platform>` (nested or hoisted) or legacy `@openai/codex/vendor`,
 * enforcing `lstatSync` non-symlink + realpath containment checks within the npm package boundary.
 */
export function resolveNativeCodexFromEntryScript(
  scriptPath,
  { platform = process.platform, arch = process.arch } = {},
) {
  const pkgInfo = isCodexPackageEntryScript(scriptPath);
  if (!pkgInfo) return null;
  const targetSpec = CODEX_PLATFORM_TARGETS[`${platform}:${arch}`];
  if (!targetSpec) return null;

  const locations = collectCodexVendorLocations(
    pkgInfo.pkgRoot,
    pkgInfo.realPkgRoot,
    targetSpec.pkgShort,
    platform,
  );

  for (const { vendorRoot, pkgBoundaryDir } of locations) {
    if (!isDirectory(pkgBoundaryDir)) continue;
    const realPkgBoundary = safeRealpath(pkgBoundaryDir);
    if (!realPkgBoundary) continue;
    if (!isSafeNonSymlinkEntryWithin(vendorRoot, realPkgBoundary, 'dir', platform)) continue;

    const tripleDir = join(vendorRoot, targetSpec.triple);
    if (!isSafeNonSymlinkEntryWithin(tripleDir, realPkgBoundary, 'dir', platform)) continue;

    const layouts = [
      { subDir: 'bin', pathCands: ['codex-path', 'path'] },
      { subDir: 'codex', pathCands: ['path', 'codex-path'] },
    ];
    for (const layout of layouts) {
      const subDirPath = join(tripleDir, layout.subDir);
      if (!isSafeNonSymlinkEntryWithin(subDirPath, realPkgBoundary, 'dir', platform)) continue;
      const binPath = join(subDirPath, targetSpec.binName);
      if (!isSafeNonSymlinkEntryWithin(binPath, realPkgBoundary, 'file', platform)) continue;

      let extraPathDir = '';
      for (const pathFolderName of layout.pathCands) {
        const candDir = join(tripleDir, pathFolderName);
        if (isSafeNonSymlinkEntryWithin(candDir, realPkgBoundary, 'dir', platform)) {
          extraPathDir = normalizeTargetPath(candDir);
          break;
        }
      }

      return {
        command: normalizeTargetPath(binPath),
        prefixArgs: [],
        resolvedType: 'native-from-shim',
        scriptPath: normalizeTargetPath(scriptPath),
        codexPackageRoot: normalizeTargetPath(pkgInfo.realPkgRoot),
        ...(extraPathDir ? { extraPathDir } : {}),
      };
    }
  }

  return null;
}

/**
 * Returns true when the given executable path or runtime looks like a Windows GUI host
 * (e.g. `Antigravity.exe` or Electron) rather than a genuine CUI `node.exe` binary.
 */
export function isGuiHostNodeExecutable(
  exePath = process.execPath,
  { platform = process.platform, versions = process.versions } = {},
) {
  if (versions?.electron) return true;
  const clean = String(exePath || '').trim();
  if (!clean) return true;
  const nodeNameRe = platform === 'win32' ? /^node\.exe$/i : /^node(?:\.exe)?$/i;
  return !nodeNameRe.test(basename(clean));
}

/**
 * On Windows, avoids spawning `.js` scripts via GUI hosts (like `Antigravity.exe`) by preferring
 * a genuine CUI `node.exe` in order: shim-colocated `preferredNodeExe` -> `PATH` -> standard
 * `%ProgramFiles%\nodejs\node.exe`, falling back to `fallbackNodeExe` (`process.execPath`) last.
 */
export function resolvePreferredNodeExecutable({
  preferredNodeExe = '',
  fallbackNodeExe = process.execPath,
  env = process.env,
  platform = process.platform,
  versions = process.versions,
  execFileSyncFn = execFileSync,
  skipSystemPathLookup = false,
} = {}) {
  const cleanPref = String(preferredNodeExe || '').trim();
  if (cleanPref && isRegularFile(cleanPref)) {
    const prefBase = basename(cleanPref);
    if (platform !== 'win32' || /^node\.exe$/i.test(prefBase)) {
      return normalizeTargetPath(cleanPref);
    }
  }

  const cleanFallback = String(fallbackNodeExe || '').trim();
  if (platform !== 'win32') {
    return cleanFallback || process.execPath;
  }

  if (!isGuiHostNodeExecutable(cleanFallback, { platform, versions })) {
    return cleanFallback;
  }

  const pathHits = scanPathEnvDirectories(['node.exe'], { env, platform });
  for (const hit of pathHits) {
    if (isRegularFile(hit)) return normalizeTargetPath(hit);
  }
  if (!skipSystemPathLookup) {
    for (const hit of queryPathLookup('node.exe', { platform, env, execFileSyncFn })) {
      if (/^node\.exe$/i.test(basename(hit)) && isRegularFile(hit)) {
        return normalizeTargetPath(hit);
      }
    }
  }

  const pf = String(
    env?.ProgramFiles ?? (skipSystemPathLookup ? '' : 'C:\\Program Files'),
  ).trim();
  const pf86 = String(env?.['ProgramFiles(x86)'] || '').trim();
  const localAppData = String(env?.LOCALAPPDATA || '').trim();
  const stdCandidates = [
    pf ? join(pf, 'nodejs', 'node.exe') : '',
    pf86 ? join(pf86, 'nodejs', 'node.exe') : '',
    localAppData ? join(localAppData, 'Programs', 'nodejs', 'node.exe') : '',
    env?.NVM_SYMLINK ? join(String(env.NVM_SYMLINK).trim(), 'node.exe') : '',
    env?.FNM_MULTISHELL_PATH ? join(String(env.FNM_MULTISHELL_PATH).trim(), 'node.exe') : '',
  ].filter(Boolean);
  for (const cand of stdCandidates) {
    if (isRegularFile(cand)) return normalizeTargetPath(cand);
  }

  return cleanFallback || process.execPath;
}

/**
 * Sanitizes host IPC secrets and applies any `spawnTarget`-specific environment parity
 * (`extraPathDir` prepended to `PATH` and `CODEX_MANAGED_PACKAGE_ROOT` / `CODEX_MANAGED_BY_NPM`).
 */
export function buildCodexSpawnTargetEnv(
  env = process.env,
  spawnTarget = null,
  { platform = process.platform } = {},
) {
  const out = buildSanitizedSubprocessEnv(env);
  if (!spawnTarget || typeof spawnTarget !== 'object') {
    return out;
  }

  const extraPathDir = String(spawnTarget.extraPathDir || '').trim();
  if (extraPathDir) {
    const sepChar = platform === 'win32' ? ';' : ':';
    const pathKeys = Object.keys(out).filter((k) => k.toUpperCase() === 'PATH');
    const curPath = pathKeys.map((k) => String(out[k] ?? '').trim()).find(Boolean) || '';
    const parts = curPath ? splitPathEnv(curPath, platform) : [];
    const normExtra = platform === 'win32' ? extraPathDir.toLowerCase() : extraPathDir;
    const alreadyPresent = parts.some(
      (p) => (platform === 'win32' ? p.toLowerCase() : p) === normExtra,
    );
    const nextPath = alreadyPresent
      ? curPath
      : curPath
        ? `${extraPathDir}${sepChar}${curPath}`
        : extraPathDir;
    for (const k of pathKeys) {
      if (k !== 'PATH') {
        delete out[k];
      }
    }
    out.PATH = nextPath;
  }

  if (spawnTarget.resolvedType === 'native-from-shim') {
    if (spawnTarget.codexPackageRoot) {
      out.CODEX_MANAGED_PACKAGE_ROOT = String(spawnTarget.codexPackageRoot);
    }
    if (
      !out.CODEX_MANAGED_BY_NPM &&
      !out.CODEX_MANAGED_BY_BUN &&
      !out.CODEX_MANAGED_BY_PNPM &&
      !out.CODEX_MANAGED_BY_VITE_PLUS
    ) {
      out.CODEX_MANAGED_BY_NPM = '1';
    }
  }

  return out;
}

export function getCodexHome(env = process.env, homeDir = homedir()) {
  const custom = String(env?.CODEX_HOME || '').trim();
  if (custom) return resolve(custom);
  return join(homeDir, '.codex');
}

function expandShimDirVars(rawTarget, shimDir, platform = process.platform) {
  const sep = platform === 'win32' ? '\\' : '/';
  let out = String(rawTarget || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/%~dp0\\?/gi, `${shimDir}${sep}`)
    .replace(/%dp0%\\?/gi, `${shimDir}${sep}`)
    .replace(/\$basedir[\\/]?/gi, `${shimDir}/`);
  // Normalize Windows backslashes when simulating platform === 'win32' on non-Windows hosts
  if (process.platform !== 'win32' && platform === 'win32') {
    out = out.replace(/\\+/g, '/');
  }
  return out;
}

function resolveCandidateRelativeToDir(cand, baseDir, platform = process.platform) {
  const expanded = expandShimDirVars(cand, baseDir, platform);
  if (!expanded) return '';
  if (isAbsolute(expanded)) return normalizeTargetPath(expanded);
  return resolve(baseDir, expanded);
}

export function normalizeTargetPath(p) {
  try {
    return resolve(p);
  } catch {
    return String(p || '');
  }
}

/**
 * Statically inspects a Windows `.cmd` / `.bat` shim (for `codex.cmd` or `npm.cmd`)
 * to resolve the underlying `.exe` binary or `.js`/`.mjs` Node entry script without
 * ever executing `cmd.exe` or `shell: true`.
 */
export function resolveNpmCmdShimTarget(shimPath, kind = 'codex', { platform = process.platform } = {}) {
  const cleanShim = String(shimPath || '').trim();
  if (!cleanShim || !isRegularFile(cleanShim)) return null;
  const shimDir = dirname(cleanShim);
  let content = '';
  try {
    content = readFileSync(cleanShim, 'utf8');
  } catch {
    return null;
  }

  const exeCandidates = [];
  const scriptCandidates = [];
  const quotedOrBareRe = /"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`<>|&;]+)/g;
  let m;
  while ((m = quotedOrBareRe.exec(content)) !== null) {
    const token = String(m[1] || m[2] || m[3] || '').trim();
    if (!token) continue;
    if (/\.exe$/i.test(token)) {
      exeCandidates.push(token);
    } else if (/\.(?:mjs|cjs|js)$/i.test(token)) {
      scriptCandidates.push(token);
    }
  }

  let foundNodeExe = '';
  for (const rawExe of exeCandidates) {
    const resolved = resolveCandidateRelativeToDir(rawExe, shimDir, platform);
    if (isRegularFile(resolved)) {
      if (/^node(?:\.exe)?$/i.test(basename(resolved))) {
        if (!foundNodeExe) foundNodeExe = resolved;
        continue;
      }
      return { type: 'exe', path: resolved };
    }
  }

  // Prefer CLI entry scripts over generic node.exe references
  const prioritizedScripts = [...scriptCandidates].sort((a, b) => {
    const score = (s) => {
      const low = s.toLowerCase();
      if (kind === 'npm' && low.includes('npm-cli.js')) return 0;
      if (kind === 'codex' && (low.includes('@openai\\codex') || low.includes('@openai/codex') || low.includes('codex.'))) {
        return 0;
      }
      if (kind === 'claude' && (low.includes('@anthropic-ai\\claude-code') || low.includes('@anthropic-ai/claude-code') || low.includes('claude.'))) {
        return 0;
      }
      if (low.includes('node_modules')) return 1;
      return 2;
    };
    return score(a) - score(b);
  });

  for (const rawScript of prioritizedScripts) {
    const resolved = resolveCandidateRelativeToDir(rawScript, shimDir, platform);
    if (isRegularFile(resolved)) {
      return {
        type: 'script',
        path: resolved,
        ...(foundNodeExe ? { nodeExe: foundNodeExe } : {}),
      };
    }
  }

  if (kind === 'codex') {
    const stdFallbacks = [
      join(shimDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
      join(shimDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.mjs'),
    ];
    for (const fb of stdFallbacks) {
      if (isRegularFile(fb)) {
        return {
          type: 'script',
          path: fb,
          ...(foundNodeExe ? { nodeExe: foundNodeExe } : {}),
        };
      }
    }
  } else if (kind === 'claude') {
    const stdFallbacks = [
      join(shimDir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
      join(shimDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.js'),
      join(shimDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.mjs'),
    ];
    for (const fb of stdFallbacks) {
      if (isRegularFile(fb)) {
        return {
          type: 'script',
          path: fb,
          ...(foundNodeExe ? { nodeExe: foundNodeExe } : {}),
        };
      }
    }
  } else if (kind === 'npm') {
    const stdFallbacks = [
      join(shimDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      join(shimDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ];
    for (const fb of stdFallbacks) {
      if (isRegularFile(fb)) {
        return {
          type: 'script',
          path: resolve(fb),
          ...(foundNodeExe ? { nodeExe: foundNodeExe } : {}),
        };
      }
    }
  }

  return null;
}

function resolveScriptCodexSpawnTarget({
  scriptPath,
  sourcePath,
  fallbackType,
  preferredNodeExe = '',
  fallbackNodeExe = process.execPath,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  versions = process.versions,
  execFileSyncFn = execFileSync,
  skipSystemPathLookup = false,
}) {
  const nativeTarget = resolveNativeCodexFromEntryScript(scriptPath, { platform, arch });
  if (nativeTarget) {
    return {
      ...nativeTarget,
      sourcePath,
    };
  }
  const command = resolvePreferredNodeExecutable({
    preferredNodeExe,
    fallbackNodeExe,
    env,
    platform,
    versions,
    execFileSyncFn,
    skipSystemPathLookup,
  });
  return {
    command,
    prefixArgs: [scriptPath],
    resolvedType: fallbackType,
    sourcePath,
    scriptPath,
  };
}

/**
 * Resolves a discovered Codex binary path into safe `shell: false` spawn parameters.
 * Statically unwraps `@openai/codex/bin/codex.js` to its native platform binary when present,
 * and on Windows prefers a genuine CUI `node.exe` when falling back to JS shims.
 * Refuses to execute unresolvable `.cmd`/`.bat`/`.ps1` files or Win32 extensionless POSIX scripts via shell fallback.
 */
export function resolveCodexSpawnTarget(
  binPath,
  {
    platform = process.platform,
    arch = process.arch,
    nodeExe = process.execPath,
    env = process.env,
    versions = process.versions,
    execFileSyncFn = execFileSync,
    skipSystemPathLookup = false,
  } = {},
) {
  const clean = String(binPath || '').trim();
  if (!clean || !isRegularFile(clean)) return null;
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(clean)) {
    const resolved = resolveNpmCmdShimTarget(clean, 'codex', { platform });
    if (!resolved) return null;
    if (resolved.type === 'exe') {
      return {
        command: resolved.path,
        prefixArgs: [],
        resolvedType: 'native-shim',
        sourcePath: clean,
      };
    }
    return resolveScriptCodexSpawnTarget({
      scriptPath: resolved.path,
      sourcePath: clean,
      fallbackType: 'node-shim',
      preferredNodeExe: resolved.nodeExe || '',
      fallbackNodeExe: nodeExe,
      env,
      platform,
      arch,
      versions,
      execFileSyncFn,
      skipSystemPathLookup,
    });
  }
  if (/\.(?:ps1|sh)$/i.test(clean)) {
    return null;
  }
  if (/\.(?:mjs|cjs|js)$/i.test(clean)) {
    return resolveScriptCodexSpawnTarget({
      scriptPath: clean,
      sourcePath: clean,
      fallbackType: 'node-script',
      fallbackNodeExe: nodeExe,
      env,
      platform,
      arch,
      versions,
      execFileSyncFn,
      skipSystemPathLookup,
    });
  }
  if (platform === 'win32') {
    const ext = extname(clean).toLowerCase();
    // Extensionless files on Windows (such as npm's POSIX `codex` shell script) cannot run via shell: false
    if (ext !== '.exe') {
      return null;
    }
  }
  return {
    command: clean,
    prefixArgs: [],
    resolvedType: 'native',
    sourcePath: clean,
  };
}

function compareSemverDesc(a, b) {
  const pa = String(a || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = String(b || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return vb - va;
  }
  return String(b || '').localeCompare(String(a || ''));
}

export function splitPathEnv(pathStr, platform) {
  const sep = platform === 'win32' ? ';' : ':';
  return String(pathStr || '')
    .split(sep)
    .map((x) => x.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

export function queryPathLookup(binName, { platform = process.platform, env = process.env, execFileSyncFn = execFileSync } = {}) {
  const tool = platform === 'win32' ? 'where.exe' : 'which';
  try {
    const out = execFileSyncFn(tool, [binName], {
      env,
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return String(out || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && isRegularFile(l));
  } catch {
    return [];
  }
}

export function scanPathEnvDirectories(names, { env = process.env, platform = process.platform } = {}) {
  const hits = [];
  for (const dir of splitPathEnv(env?.PATH || env?.Path || '', platform)) {
    for (const name of names) {
      const cand = join(dir, name);
      if (isRegularFile(cand)) hits.push(cand);
    }
  }
  return hits;
}

function discoverWindowsT3Codex(homeDir) {
  const base = join(homeDir, '.t3', 'tools', 'codex');
  if (!isDirectory(base)) return [];
  let entries = [];
  try {
    entries = readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return [];
  }
  entries.sort((a, b) => compareSemverDesc(a.name, b.name));
  const out = [];
  for (const ent of entries) {
    const bin = join(base, ent.name, 'bin', 'codex.exe');
    if (isRegularFile(bin)) out.push(bin);
  }
  return out;
}

function discoverWindowsStoreCodex(programFilesDirs) {
  const out = [];
  for (const pf of programFilesDirs) {
    if (!pf) continue;
    const appsDir = join(pf, 'WindowsApps');
    if (!isDirectory(appsDir)) continue;
    let entries = [];
    try {
      entries = readdirSync(appsDir, { withFileTypes: true }).filter(
        (e) => (e.isDirectory() || e.isSymbolicLink()) && /^OpenAI\.Codex_/i.test(e.name),
      );
    } catch {
      continue;
    }
    entries.sort((a, b) => compareSemverDesc(a.name, b.name));
    for (const ent of entries) {
      const exe = join(appsDir, ent.name, 'app', 'resources', 'codex.exe');
      if (isRegularFile(exe)) out.push(exe);
    }
  }
  return out;
}

/**
 * Multi-tier Codex CLI binary discovery across:
 * 1. Explicit user configured path
 * 2. System PATH (scanning env PATH + where.exe / which, preferring native exe over .cmd shim)
 * 3. Platform-specific well-known install locations (.t3/tools, npm global, WindowsApps, Homebrew, etc.)
 */
export function discoverCodexCandidates({
  configuredPath = '',
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  execFileSyncFn = execFileSync,
  skipSystemPathLookup = false,
} = {}) {
  const seen = new Set();
  const candidates = [];
  const push = (p, source) => {
    const clean = String(p || '').trim();
    if (!clean) return;
    const resolved = normalizeTargetPath(clean);
    const dedupKey = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(dedupKey)) return;
    if (isRegularFile(resolved)) {
      seen.add(dedupKey);
      candidates.push({ path: resolved, source });
    }
  };

  // 1. User configured path (explicit override: fail closed if user supplied an invalid/missing path)
  const rawCfg = String(configuredPath || '').trim();
  if (rawCfg) {
    if (isRegularFile(rawCfg)) {
      push(rawCfg, 'configured');
    } else if (isDirectory(rawCfg)) {
      const names = platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat'] : ['codex'];
      for (const n of names) push(join(rawCfg, n), 'configured');
    }
    return candidates;
  }

  // 2. System PATH (direct PATH env scan + where.exe / which)
  const pathNames =
    platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat'] : ['codex'];
  const envHits = scanPathEnvDirectories(pathNames, { env, platform });
  const whichHits = skipSystemPathLookup
    ? []
    : queryPathLookup('codex', { platform, env, execFileSyncFn });
  const allPathHits = [...envHits, ...whichHits]
    .filter((hit) => platform !== 'win32' || Boolean(extname(hit)))
    .sort((a, b) => {
      const rank = (x) => (/\.exe$/i.test(x) ? 0 : /\.(?:cmd|bat)$/i.test(x) ? 2 : 1);
      return rank(a) - rank(b);
    });
  for (const hit of allPathHits) {
    push(hit, 'path');
  }

  // 3. Well-known locations
  if (platform === 'win32') {
    const appData = String(env?.APPDATA || join(homeDir, 'AppData', 'Roaming')).trim();
    const localAppData = String(env?.LOCALAPPDATA || join(homeDir, 'AppData', 'Local')).trim();
    const programFiles = [
      String(env?.ProgramFiles || 'C:\\Program Files').trim(),
      String(env?.['ProgramFiles(x86)'] || '').trim(),
    ].filter(Boolean);

    push(join(appData, 'npm', 'codex.exe'), 'npm-global');
    push(join(appData, 'npm', 'codex.cmd'), 'npm-global');
    push(join(localAppData, 'pnpm', 'codex.exe'), 'pnpm-global');
    push(join(localAppData, 'pnpm', 'codex.cmd'), 'pnpm-global');
    for (const t3 of discoverWindowsT3Codex(homeDir)) {
      push(t3, 't3-tools');
    }
    for (const msix of discoverWindowsStoreCodex(programFiles)) {
      push(msix, 'windows-store');
    }
    push(join(localAppData, 'Programs', 'codex', 'codex.exe'), 'local-programs');
    push(join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe'), 'windows-apps-alias');
  } else {
    push('/opt/homebrew/bin/codex', 'homebrew');
    push('/usr/local/bin/codex', 'usr-local');
    push(join(homeDir, '.npm-global', 'bin', 'codex'), 'npm-global');
    push(join(homeDir, '.local', 'bin', 'codex'), 'local-bin');
    push('/Applications/Codex.app/Contents/Resources/codex', 'desktop-app');
  }

  return candidates;
}

export function resolveCodexExecutable(opts = {}) {
  const candidates = discoverCodexCandidates(opts);
  const {
    platform = process.platform,
    arch = process.arch,
    nodeExe = process.execPath,
    env = process.env,
    versions = process.versions,
    execFileSyncFn = execFileSync,
    skipSystemPathLookup = false,
  } = opts;
  const unresolvableShims = [];
  for (const cand of candidates) {
    const spawnTarget = resolveCodexSpawnTarget(cand.path, {
      platform,
      arch,
      nodeExe,
      env,
      versions,
      execFileSyncFn,
      skipSystemPathLookup,
    });
    if (spawnTarget) {
      return {
        found: true,
        binaryPath: cand.path,
        source: cand.source,
        spawnTarget,
        candidates,
        unresolvableShims,
      };
    }
    unresolvableShims.push(cand.path);
  }
  return {
    found: false,
    binaryPath: '',
    source: '',
    spawnTarget: null,
    candidates,
    unresolvableShims,
  };
}

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseTomlValue(rawVal) {
  const s = String(rawVal || '').trim();
  if (!s) return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return sanitizeCodexText(JSON.parse(s));
      } catch {
        return sanitizeCodexText(s.slice(1, -1));
      }
    }
    return sanitizeCodexText(s.slice(1, -1));
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let cur = '';
    let inQ = '';
    let esc = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (inQ === '"') {
        cur += ch;
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inQ = '';
        continue;
      }
      if (inQ === "'") {
        cur += ch;
        if (ch === "'") inQ = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQ = ch;
        cur += ch;
      } else if (ch === ',') {
        const parsedItem = parseTomlValue(cur);
        if (parsedItem !== '') items.push(parsedItem);
        cur = '';
      } else {
        cur += ch;
      }
    }
    const tail = parseTomlValue(cur);
    if (tail !== '') items.push(tail);
    return items;
  }
  return sanitizeCodexText(s);
}

/**
 * Reads `$CODEX_HOME/config.toml` using a strict non-sensitive key whitelist.
 * Never reads `auth.json`, bearer tokens, API keys, HTTP headers, or custom proxy URLs.
 */
export function readCodexConfigSummary({ codexHome = '', env = process.env, homeDir = homedir() } = {}) {
  const resolvedCodexHome = codexHome || getCodexHome(env, homeDir);
  const cfgPath = join(resolvedCodexHome, 'config.toml');
  const out = {
    exists: false,
    model: '',
    model_provider: '',
    model_reasoning_effort: '',
    approval_policy: '',
    sandbox_mode: '',
    service_tier: '',
    personality: '',
    enabledReasoningEfforts: [],
  };
  if (!isRegularFile(cfgPath)) return out;
  out.exists = true;

  let text = '';
  try {
    text = readFileSync(cfgPath, 'utf8');
  } catch {
    return out;
  }

  const lines = text.split(/\r?\n/);
  let currentSection = '';
  let pendingKey = '';
  let pendingRawVal = '';
  let pendingSection = '';

  const applyKeyValue = (section, key, val) => {
    const normKey = String(key || '').trim();
    if (!section) {
      if (!CODEX_CONFIG_TOP_WHITELIST.has(normKey)) return;
      if (typeof val === 'string') {
        out[normKey] = sanitizeCodexText(val);
      }
      return;
    }
    if (
      section.toLowerCase() === 'desktop' &&
      (normKey === 'enabled-reasoning-efforts' || normKey === 'enabled_reasoning_efforts')
    ) {
      if (Array.isArray(val)) {
        out.enabledReasoningEfforts = val
          .map((x) => String(x || '').trim().toLowerCase())
          .filter((x) => CODEX_EFFORT_SET.has(x));
      }
    }
  };

  for (const rawLine of lines) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (pendingKey) {
      pendingRawVal += ` ${line}`;
      if (pendingRawVal.includes(']')) {
        applyKeyValue(pendingSection, pendingKey, parseTomlValue(pendingRawVal));
        pendingKey = '';
        pendingRawVal = '';
        pendingSection = '';
      }
      continue;
    }

    const secMatch = /^\[\[?([^\]]+?)\]?\]$/.exec(line);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, '');
    const valRaw = line.slice(eqIdx + 1).trim();
    if (valRaw.startsWith('[') && !valRaw.endsWith(']')) {
      pendingKey = key;
      pendingRawVal = valRaw;
      pendingSection = currentSection;
      continue;
    }
    applyKeyValue(currentSection, key, parseTomlValue(valRaw));
  }

  return out;
}

function appendFallbackModelFromConfig(modelsList, configSummary) {
  const out = [...modelsList];
  if (
    configSummary?.model &&
    CODEX_MODEL_SLUG_RE.test(configSummary.model) &&
    !out.some((m) => m.slug === configSummary.model)
  ) {
    const enabled = Array.isArray(configSummary.enabledReasoningEfforts)
      ? configSummary.enabledReasoningEfforts.filter((e) => CODEX_EFFORT_SET.has(e))
      : [];
    const efforts = enabled.length > 0 ? enabled : ['low', 'medium', 'high', 'xhigh'];
    out.unshift({
      slug: configSummary.model,
      displayName: sanitizeCodexText(configSummary.model),
      description: '',
      defaultReasoningLevel:
        CODEX_EFFORT_SET.has(configSummary.model_reasoning_effort)
          ? configSummary.model_reasoning_effort
          : 'medium',
      supportedReasoningLevels: efforts.map((effort) => ({
        effort,
        description: '',
      })),
      contextWindow: 0,
      autoCompactTokenLimit: 0,
      visibility: 'list',
      priority: -1,
    });
  }
  return out;
}

function normalizeCodexCatalogEntries(rawList) {
  if (!Array.isArray(rawList)) return [];
  const mapped = [];
  for (let idx = 0; idx < rawList.length; idx++) {
    const m = rawList[idx];
    if (!m || typeof m !== 'object') continue;
    const slug = String(m.slug || '').trim();
    if (!slug || !CODEX_MODEL_SLUG_RE.test(slug)) continue;
    const rawVis =
      m.visibility === undefined || m.visibility === null
        ? ''
        : String(m.visibility).trim().toLowerCase();
    // Show only visibility === 'list' or omitted visibility; exclude 'hide' and other non-list values
    if (rawVis && rawVis !== 'list') continue;
    const rawLevels = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels
      : Array.isArray(m.supportedReasoningLevels)
        ? m.supportedReasoningLevels
        : [];
    const levels = rawLevels
      .map((r) => ({
        effort: String(r?.effort ?? r ?? '').trim().toLowerCase(),
        description: sanitizeCodexText(r?.description || ''),
      }))
      .filter((r) => CODEX_EFFORT_SET.has(r.effort));
    const defEffort = String(m.default_reasoning_level ?? m.defaultReasoningLevel ?? '')
      .trim()
      .toLowerCase();
    mapped.push({
      slug,
      displayName: sanitizeCodexText(m.display_name || m.displayName || slug) || slug,
      description: sanitizeCodexText(m.description || ''),
      defaultReasoningLevel: CODEX_EFFORT_SET.has(defEffort)
        ? defEffort
        : levels[0]?.effort || 'medium',
      supportedReasoningLevels: levels,
      contextWindow:
        Number(m.context_window ?? m.contextWindow) > 0
          ? Number(m.context_window ?? m.contextWindow)
          : 0,
      autoCompactTokenLimit:
        Number(m.auto_compact_token_limit ?? m.autoCompactTokenLimit) > 0
          ? Number(m.auto_compact_token_limit ?? m.autoCompactTokenLimit)
          : 0,
      visibility: rawVis || 'list',
      priority: Number.isFinite(Number(m.priority)) ? Number(m.priority) : 1000 + idx,
    });
  }
  return mapped.sort((a, b) => a.priority - b.priority);
}

function makeBundledCatalogCacheKey(binaryPath = '', version = '') {
  return `${String(binaryPath || '').trim()}|${String(version || '').trim()}`;
}

function getCachedBundledModels(binaryPath = '', version = '') {
  const cleanBin = String(binaryPath || '').trim();
  if (!cleanBin) return null;
  const cleanVer = String(version || '').trim();
  const exactKey = makeBundledCatalogCacheKey(cleanBin, cleanVer);
  if (bundledModelsCatalogCache.has(exactKey)) {
    const entry = bundledModelsCatalogCache.get(exactKey);
    bundledModelsCatalogCache.delete(exactKey);
    bundledModelsCatalogCache.set(exactKey, entry);
    return entry.models;
  }
  if (!cleanVer) {
    let matched = null;
    for (const entry of bundledModelsCatalogCache.values()) {
      if (entry.binaryPath === cleanBin) matched = entry;
    }
    if (matched) return matched.models;
  }
  return null;
}

function setCachedBundledModels(binaryPath = '', version = '', models = []) {
  const cleanBin = String(binaryPath || '').trim();
  if (!cleanBin) return;
  const cleanVer = String(version || '').trim();
  const key = makeBundledCatalogCacheKey(cleanBin, cleanVer);
  bundledModelsCatalogCache.delete(key);
  bundledModelsCatalogCache.set(key, {
    binaryPath: cleanBin,
    version: cleanVer,
    models: Array.isArray(models) ? models : [],
  });
  if (bundledModelsCatalogCache.size > BUNDLED_CATALOG_CACHE_MAX) {
    const oldestKey = bundledModelsCatalogCache.keys().next().value;
    if (oldestKey !== undefined) bundledModelsCatalogCache.delete(oldestKey);
  }
}

function parseBundledModelsOutput(stdout = '') {
  const raw = String(stdout || '').trim();
  if (!raw) return [];
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const objIdx = raw.indexOf('{');
    const arrIdx = raw.indexOf('[');
    const start =
      objIdx >= 0 && arrIdx >= 0 ? Math.min(objIdx, arrIdx) : Math.max(objIdx, arrIdx);
    if (start >= 0) {
      const endChar = raw[start] === '[' ? ']' : '}';
      const end = raw.lastIndexOf(endChar);
      if (end > start) {
        try {
          parsed = JSON.parse(raw.slice(start, end + 1));
        } catch {
          parsed = null;
        }
      }
    }
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.models)
      ? parsed.models
      : [];
  return normalizeCodexCatalogEntries(rawList);
}

/**
 * Spawns `codex debug models --bundled` strictly with `shell: false` and sanitized env
 * to retrieve built-in CLI models when `models_cache.json` is absent or empty.
 * Caches by `resolvedBinary + version` in memory and silently degrades to `[]` on older/failing CLIs.
 */
export async function readCodexBundledModels({
  spawnTarget = null,
  binaryPath = '',
  version = '',
  env = process.env,
  platform = process.platform,
  timeoutMs = BUNDLED_MODELS_TIMEOUT_MS,
  execFileFn = execFile,
} = {}) {
  if (!spawnTarget || !spawnTarget.command) return [];
  const resolvedBinary = String(binaryPath || spawnTarget.sourcePath || spawnTarget.command || '').trim();
  const cleanVersion = String(version || '').trim();
  const cached = getCachedBundledModels(resolvedBinary, cleanVersion);
  if (cached !== null) {
    return cached;
  }

  const childEnv = buildCodexSpawnTargetEnv(env, spawnTarget, { platform });
  const res = await runExecFile(
    spawnTarget.command,
    [...(spawnTarget.prefixArgs || []), 'debug', 'models', '--bundled'],
    {
      env: childEnv,
      timeoutMs: Math.max(500, Number(timeoutMs) || BUNDLED_MODELS_TIMEOUT_MS),
      execFileFn,
    },
  );
  if (!res.ok) {
    const isTimeout =
      res.errCode === 'ETIMEDOUT' || /\btimed\s*out\b/i.test(res.error || '');
    if (!isTimeout) {
      setCachedBundledModels(resolvedBinary, cleanVersion, []);
    }
    return [];
  }
  const models = parseBundledModelsOutput(res.stdout);
  setCachedBundledModels(resolvedBinary, cleanVersion, models);
  return models;
}

/**
 * Reads `$CODEX_HOME/models_cache.json` (Tier 1), optional in-memory/passed bundled models (Tier 2),
 * and `config.toml` top-level `model` (Tier 3) to construct an offline, zero-billing model catalog.
 * Caches parsed `models_cache.json` by `codexHome` and `mtimeMs:size` on hot poll paths.
 */
export function readCodexModelsCatalog({
  codexHome = '',
  env = process.env,
  homeDir = homedir(),
  configSummary = null,
  bundledModels = null,
  binaryPath = '',
  version = '',
} = {}) {
  const resolvedCodexHome = codexHome || getCodexHome(env, homeDir);
  const cachePath = join(resolvedCodexHome, 'models_cache.json');

  let cacheExists = false;
  let cacheFetchedAt = '';
  let cacheClientVersion = '';
  let tier1Models = [];

  let stat = null;
  try {
    stat = statSync(cachePath);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    modelsCatalogCache.delete(resolvedCodexHome);
  } else {
    const stamp = `${Math.trunc(stat.mtimeMs)}:${stat.size}`;
    const cached = modelsCatalogCache.get(resolvedCodexHome);
    if (cached && cached.stamp === stamp) {
      modelsCatalogCache.delete(resolvedCodexHome);
      modelsCatalogCache.set(resolvedCodexHome, cached);
      cacheExists = true;
      cacheFetchedAt = cached.parsedMeta.fetchedAt;
      cacheClientVersion = cached.parsedMeta.clientVersion;
      tier1Models = cached.parsedMeta.models;
    } else {
      let parsed = null;
      try {
        parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === 'object') {
        const rawList = Array.isArray(parsed.models) ? parsed.models : [];
        const finalList = normalizeCodexCatalogEntries(rawList);
        const parsedMeta = {
          fetchedAt: String(parsed.fetched_at || ''),
          clientVersion: sanitizeCodexText(parsed.client_version || ''),
          models: finalList,
        };
        modelsCatalogCache.delete(resolvedCodexHome);
        modelsCatalogCache.set(resolvedCodexHome, { stamp, parsedMeta });
        if (modelsCatalogCache.size > MODELS_CATALOG_CACHE_MAX) {
          const oldestKey = modelsCatalogCache.keys().next().value;
          if (oldestKey !== undefined) modelsCatalogCache.delete(oldestKey);
        }
        cacheExists = true;
        cacheFetchedAt = parsedMeta.fetchedAt;
        cacheClientVersion = parsedMeta.clientVersion;
        tier1Models = finalList;
      }
    }
  }

  // Tier 1: models_cache.json with >= 1 visible models
  if (tier1Models.length > 0) {
    return {
      exists: cacheExists,
      fetchedAt: cacheFetchedAt,
      clientVersion: cacheClientVersion,
      models: appendFallbackModelFromConfig(tier1Models, configSummary),
      modelsSource: 'cache',
    };
  }

  const effectiveConfig =
    configSummary !== null && configSummary !== undefined
      ? configSummary
      : readCodexConfigSummary({ codexHome: resolvedCodexHome, env, homeDir });

  // Tier 2: passed or cached bundled models from `codex debug models --bundled`
  const rawBundled = Array.isArray(bundledModels)
    ? normalizeCodexCatalogEntries(bundledModels)
    : getCachedBundledModels(binaryPath, version) || [];
  if (rawBundled.length > 0) {
    return {
      exists: cacheExists,
      fetchedAt: cacheFetchedAt,
      clientVersion: cacheClientVersion,
      models: appendFallbackModelFromConfig(rawBundled, effectiveConfig),
      modelsSource: 'bundled',
    };
  }

  // Tier 3: config.toml top-level `model` fallback
  const configModels = appendFallbackModelFromConfig([], effectiveConfig);
  return {
    exists: cacheExists,
    fetchedAt: cacheFetchedAt,
    clientVersion: cacheClientVersion,
    models: configModels,
    modelsSource: configModels.length > 0 ? 'config' : 'none',
  };
}

/**
 * Resolves the 3-tier Codex model catalog asynchronously (`models_cache.json` -> `debug models --bundled` -> `config.toml`).
 */
export async function resolveCodexModelsCatalog({
  codexHome = '',
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  configSummary = null,
  spawnTarget = null,
  binaryPath = '',
  version = '',
  timeoutMs = BUNDLED_MODELS_TIMEOUT_MS,
  execFileFn = execFile,
} = {}) {
  const resolvedCodexHome = codexHome || getCodexHome(env, homeDir);
  const effectiveConfig =
    configSummary !== null && configSummary !== undefined
      ? configSummary
      : readCodexConfigSummary({ codexHome: resolvedCodexHome, env, homeDir });
  const tier1 = readCodexModelsCatalog({
    codexHome: resolvedCodexHome,
    env,
    homeDir,
    configSummary: effectiveConfig,
    binaryPath,
    version,
  });
  if (tier1.modelsSource === 'cache') {
    return tier1;
  }
  if (spawnTarget && spawnTarget.command) {
    const bundled = await readCodexBundledModels({
      spawnTarget,
      binaryPath: binaryPath || spawnTarget.sourcePath || spawnTarget.command,
      version,
      env,
      platform,
      timeoutMs,
      execFileFn,
    });
    if (bundled.length > 0) {
      return readCodexModelsCatalog({
        codexHome: resolvedCodexHome,
        env,
        homeDir,
        configSummary: effectiveConfig,
        bundledModels: bundled,
        binaryPath,
        version,
      });
    }
  }
  return tier1;
}

export function runExecFile(command, args, { env = process.env, timeoutMs = 4000, cwd = undefined, execFileFn = execFile } = {}) {
  return new Promise((resolveExec) => {
    try {
      execFileFn(
        command,
        args,
        {
          cwd,
          env,
          shell: false,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          encoding: 'utf8',
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          resolveExec({
            ok: !err,
            exitCode: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
            error: err ? String(err.message || '') : '',
            errCode: err?.code ? String(err.code) : '',
          });
        },
      );
    } catch (syncErr) {
      resolveExec({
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

export function parseCodexLoginOutput(stdout = '', stderr = '', exitCode = 0) {
  // Real `codex login status` prints "Logged in using ChatGPT" on stderr while stdout is empty.
  const combined = `${String(stdout || '')}\n${String(stderr || '')}`.trim();
  const clean = redactPotentialSecrets(combined.replace(/\r?\n+/g, ' ').trim());
  const isExplicitNotLoggedIn =
    /\bnot\s+logged\s+in\b|\bunauthenticated\b|\blogin\s+required\b/i.test(clean);
  const isLoggedInMatch = /\blogged\s+in\b/i.test(clean);
  const loggedIn = exitCode === 0 && isLoggedInMatch && !isExplicitNotLoggedIn;

  let authMode = '';
  if (loggedIn) {
    if (/chatgpt/i.test(clean)) authMode = 'chatgpt';
    else if (/api\s*key/i.test(clean)) authMode = 'api_key';
    else authMode = 'authenticated';
  }
  return {
    loggedIn,
    authMode,
    statusText: clean.slice(0, 200),
  };
}

/**
 * Discovers how `npm` can be safely spawned without `shell: true` or PowerShell `.ps1` execution policy blocks.
 * On Windows, statically resolves `npm-cli.js` and runs it via a genuine CUI `node.exe`
 * (`resolved.nodeExe` -> `PATH` -> standard `%ProgramFiles%\nodejs\node.exe`), avoiding GUI hosts.
 */
export function resolveNpmSpawnTarget({
  platform = process.platform,
  env = process.env,
  nodeExe = process.execPath,
  versions = process.versions,
  execFileSyncFn = execFileSync,
  skipSystemPathLookup = false,
} = {}) {
  const candidates = [];
  const seen = new Set();
  const push = (p) => {
    const clean = String(p || '').trim();
    if (!clean) return;
    const norm = normalizeTargetPath(clean);
    const key = platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    if (isRegularFile(norm)) {
      seen.add(key);
      candidates.push(norm);
    }
  };

  if (platform === 'win32') {
    for (const p of scanPathEnvDirectories(['npm.cmd', 'npm.exe'], { env, platform })) push(p);
    if (!skipSystemPathLookup) {
      for (const p of queryPathLookup('npm', { platform, env, execFileSyncFn })) {
        if (extname(p)) push(p);
      }
    }
    const preferredNode = resolvePreferredNodeExecutable({
      fallbackNodeExe: nodeExe,
      env,
      platform,
      versions,
      execFileSyncFn,
      skipSystemPathLookup,
    });
    for (const dir of new Set([dirname(nodeExe), dirname(preferredNode)])) {
      push(join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
      push(join(dir, 'npm.cmd'));
    }
    const pf = String(env?.ProgramFiles || 'C:\\Program Files').trim();
    push(join(pf, 'nodejs', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    push(join(pf, 'nodejs', 'npm.cmd'));
  } else {
    for (const p of scanPathEnvDirectories(['npm'], { env, platform })) push(p);
    if (!skipSystemPathLookup) {
      for (const p of queryPathLookup('npm', { platform, env, execFileSyncFn })) push(p);
    }
    push(join(dirname(nodeExe), 'npm'));
    push('/opt/homebrew/bin/npm');
    push('/usr/local/bin/npm');
    push('/usr/bin/npm');
  }

  for (const cand of candidates) {
    if (/\.(?:mjs|cjs|js)$/i.test(cand)) {
      return {
        available: true,
        command: resolvePreferredNodeExecutable({
          fallbackNodeExe: nodeExe,
          env,
          platform,
          versions,
          execFileSyncFn,
          skipSystemPathLookup,
        }),
        prefixArgs: [cand],
        resolvedType: 'node-cli',
        sourcePath: cand,
      };
    }
    if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(cand)) {
      const resolved = resolveNpmCmdShimTarget(cand, 'npm', { platform });
      if (resolved?.type === 'script') {
        return {
          available: true,
          command: resolvePreferredNodeExecutable({
            preferredNodeExe: resolved.nodeExe || '',
            fallbackNodeExe: nodeExe,
            env,
            platform,
            versions,
            execFileSyncFn,
            skipSystemPathLookup,
          }),
          prefixArgs: [resolved.path],
          resolvedType: 'node-cli',
          sourcePath: cand,
          scriptPath: resolved.path,
        };
      }
      if (resolved?.type === 'exe') {
        return {
          available: true,
          command: resolved.path,
          prefixArgs: [],
          resolvedType: 'native-shim',
          sourcePath: cand,
        };
      }
      continue;
    }
    if (/\.(?:ps1)$/i.test(cand)) continue;
    return {
      available: true,
      command: cand,
      prefixArgs: [],
      resolvedType: 'native',
      sourcePath: cand,
    };
  }

  return {
    available: false,
    command: '',
    prefixArgs: [],
    resolvedType: '',
    sourcePath: '',
  };
}

export async function probeNpmAvailability(opts = {}) {
  const target = resolveNpmSpawnTarget(opts);
  if (!target.available) {
    return {
      available: false,
      version: '',
      command: '',
      resolvedType: '',
      sourcePath: '',
    };
  }
  const childEnv = buildSanitizedSubprocessEnv(opts.env || process.env);
  const res = await runExecFile(target.command, [...target.prefixArgs, '--version'], {
    env: childEnv,
    timeoutMs: opts.timeoutMs || 3000,
    execFileFn: opts.execFileFn || execFile,
  });
  const verMatch = `${res.stdout}\n${res.stderr}`.match(/\b(\d+\.\d+\.\d+(?:[-+][^\s]+)?)\b/);
  return {
    available: res.ok || Boolean(verMatch),
    version: verMatch ? verMatch[1] : '',
    command: target.command,
    prefixArgs: target.prefixArgs,
    resolvedType: target.resolvedType,
    sourcePath: target.sourcePath,
  };
}

/**
 * Zero-billing health probe for Codex CLI binary, version, login status (`stdout` + `stderr`),
 * whitelisted `config.toml` keys, offline `models_cache.json` catalog, and `npm` availability.
 */
export async function probeCodexEnvironment(opts = {}) {
  const {
    configuredPath = '',
    forceRefresh = false,
    timeoutMs = 4000,
    env = process.env,
    homeDir = homedir(),
    platform = process.platform,
    arch = process.arch,
    nodeExe = process.execPath,
    versions = process.versions,
    execFileFn = execFile,
    execFileSyncFn = execFileSync,
    skipSystemPathLookup = false,
    disableCache = false,
  } = opts || {};

  const codexHome = opts.codexHome || getCodexHome(env, homeDir);
  const sig = `${configuredPath}|${codexHome}|${platform}|${env?.PATH || env?.Path || ''}`;
  if (!forceRefresh && !disableCache && probeCache.sig === sig && probeCache.expiresAt > Date.now()) {
    return probeCache.value;
  }

  const childEnv = buildSanitizedSubprocessEnv(env);
  const config = readCodexConfigSummary({ codexHome });
  let catalog = readCodexModelsCatalog({ codexHome, configSummary: config });
  const exeInfo = resolveCodexExecutable({
    configuredPath,
    platform,
    arch,
    env: childEnv,
    homeDir,
    nodeExe,
    versions,
    execFileSyncFn,
    skipSystemPathLookup,
  });

  const npmPromise = probeNpmAvailability({
    platform,
    env: childEnv,
    nodeExe,
    versions,
    execFileFn,
    execFileSyncFn,
    skipSystemPathLookup,
    timeoutMs: Math.min(3000, timeoutMs),
  });

  let version = '';
  let loginStatus = {
    checked: false,
    loggedIn: false,
    authMode: '',
    statusText: '',
    error: '',
  };
  let probeError = '';

  if (exeInfo.found && exeInfo.spawnTarget) {
    const { command, prefixArgs } = exeInfo.spawnTarget;
    const codexSpawnEnv = buildCodexSpawnTargetEnv(env, exeInfo.spawnTarget, { platform });
    const [verRes, loginRes] = await Promise.all([
      runExecFile(command, [...prefixArgs, '--version'], { env: codexSpawnEnv, timeoutMs, execFileFn }),
      runExecFile(command, [...prefixArgs, 'login', 'status'], { env: codexSpawnEnv, timeoutMs, execFileFn }),
    ]);

    const verCombined = `${verRes.stdout}\n${verRes.stderr}`;
    const verMatch = verCombined.match(/\b(\d+\.\d+\.\d+(?:[-+.][a-zA-Z0-9._-]+)?)\b/);
    if (verMatch) {
      version = verMatch[1];
    } else if (!verRes.ok) {
      probeError = redactPotentialSecrets(verRes.stderr || verRes.error || 'Failed to read codex version');
    }

    const parsedLogin = parseCodexLoginOutput(loginRes.stdout, loginRes.stderr, loginRes.exitCode);
    loginStatus = {
      checked: true,
      loggedIn: parsedLogin.loggedIn,
      authMode: parsedLogin.authMode,
      statusText: parsedLogin.statusText,
      error: !parsedLogin.loggedIn && !parsedLogin.statusText && loginRes.error
        ? redactPotentialSecrets(loginRes.error)
        : '',
    };

    if (catalog.modelsSource !== 'cache') {
      catalog = await resolveCodexModelsCatalog({
        codexHome,
        configSummary: config,
        spawnTarget: exeInfo.spawnTarget,
        binaryPath: exeInfo.binaryPath,
        version,
        env: codexSpawnEnv,
        platform,
        timeoutMs: Math.min(BUNDLED_MODELS_TIMEOUT_MS, Number(timeoutMs) || BUNDLED_MODELS_TIMEOUT_MS),
        execFileFn,
      });
    }
  } else if (exeInfo.unresolvableShims.length > 0) {
    probeError = `Found shim without resolvable entry script (${exeInfo.unresolvableShims[0]})`;
  }

  const npm = await npmPromise;
  const result = {
    ok: true,
    installed: Boolean(exeInfo.found && exeInfo.spawnTarget),
    binaryPath: exeInfo.binaryPath,
    source: exeInfo.source,
    resolvedType: exeInfo.spawnTarget?.resolvedType || '',
    configuredPath: String(configuredPath || '').trim(),
    version,
    loginStatus,
    npm: {
      available: Boolean(npm.available),
      version: npm.version || '',
      resolvedType: npm.resolvedType || '',
    },
    config,
    models: catalog.models,
    modelsSource: catalog.modelsSource || (catalog.models.length > 0 ? 'config' : 'none'),
    modelsFetchedAt: catalog.fetchedAt || '',
    clientVersion: catalog.clientVersion || '',
    checkedAt: new Date().toISOString(),
    probeError,
  };

  if (!disableCache) {
    if (!probeError && !loginStatus.error) {
      probeCache = {
        sig,
        expiresAt: Date.now() + PROBE_CACHE_TTL_MS,
        value: result,
      };
    } else if (probeCache.sig === sig) {
      probeCache = { sig: '', expiresAt: 0, value: null };
    }
  }
  return result;
}

/**
 * Safe one-click installation of `@openai/codex` via hardcoded whitelist args (`npm install -g @openai/codex`).
 * Enforces an in-process mutex against concurrent re-entry, never uses `shell: true`,
 * degrades cleanly when `npm` is missing, and re-probes environment after completion.
 */
export async function installCodexCli(opts = {}) {
  if (codexInstallInFlight) {
    return {
      ok: false,
      action: 'codex_install',
      errorCode: 'install_in_progress',
      inFlight: true,
      installCommand: CODEX_INSTALL_COMMAND,
      loginCommand: CODEX_LOGIN_COMMAND,
      error: 'Codex CLI installation is already in progress.',
    };
  }

  codexInstallInFlight = true;
  try {
    const {
      configuredPath = '',
      env = process.env,
      homeDir = homedir(),
      platform = process.platform,
      arch = process.arch,
      nodeExe = process.execPath,
      versions = process.versions,
      execFileFn = execFile,
      execFileSyncFn = execFileSync,
      skipSystemPathLookup = false,
      timeoutMs = 180_000,
      probeFn = null,
      npmTargetOverride = null,
    } = opts || {};

    const npmTarget = npmTargetOverride || resolveNpmSpawnTarget({
      platform,
      env,
      nodeExe,
      versions,
      execFileSyncFn,
      skipSystemPathLookup,
    });

    if (!npmTarget || !npmTarget.available || !npmTarget.command) {
      return {
        ok: false,
        action: 'codex_install',
        errorCode: 'npm_not_found',
        npmAvailable: false,
        installed: false,
        needsLogin: false,
        installCommand: CODEX_INSTALL_COMMAND,
        loginCommand: CODEX_LOGIN_COMMAND,
        nodeDownloadUrl: CODEX_NODE_DOWNLOAD_URL,
        codexDocsUrl: CODEX_DOCS_URL,
        error: 'npm was not found on this machine. Install Node.js (which includes npm) or run npm install -g @openai/codex manually.',
      };
    }

    // Strict hardcoded whitelist args — never interpolate client input
    const childEnv = buildSanitizedSubprocessEnv(env);
    const fullArgs = [...(npmTarget.prefixArgs || []), ...CODEX_INSTALL_ARGS];
    const installRes = await runExecFile(npmTarget.command, fullArgs, {
      env: childEnv,
      timeoutMs,
      execFileFn,
    });

    resetCodexProbeCache();
    let probe = typeof probeFn === 'function'
      ? await probeFn({ configuredPath, forceRefresh: true })
      : await probeCodexEnvironment({
          configuredPath,
          forceRefresh: true,
          env: childEnv,
          homeDir,
          platform,
          arch,
          nodeExe,
          versions,
          execFileFn,
          execFileSyncFn,
          skipSystemPathLookup,
        });

    let staleConfiguredPath = '';
    if (installRes.ok && !probe?.installed && configuredPath) {
      const fallbackProbe = typeof probeFn === 'function'
        ? await probeFn({ configuredPath: '', forceRefresh: true })
        : await probeCodexEnvironment({
            configuredPath: '',
            forceRefresh: true,
            env: childEnv,
            homeDir,
            platform,
            arch,
            nodeExe,
            versions,
            execFileFn,
            execFileSyncFn,
            skipSystemPathLookup,
            disableCache: true,
          });
      if (fallbackProbe?.installed) {
        staleConfiguredPath = configuredPath;
        probe = {
          ...fallbackProbe,
          configuredPath,
          staleConfiguredPath,
        };
      }
    }

    const outputTail = redactPotentialSecrets(
      `${installRes.stdout || ''}\n${installRes.stderr || ''}`.trim().slice(-600),
    );
    const installed = Boolean(probe?.installed);
    const ok = Boolean(installRes.ok && installed);
    const needsLogin = Boolean(installed && !probe?.loginStatus?.loggedIn);

    return {
      ok,
      action: 'codex_install',
      npmAvailable: true,
      installed,
      needsLogin,
      ...(staleConfiguredPath
        ? {
            staleConfiguredPath,
            warning: `Codex CLI was installed globally (${probe?.binaryPath || 'PATH'}), but saved custom path "${staleConfiguredPath}" does not exist. Clear the custom binary path override in Settings.`,
          }
        : {}),
      installCommand: CODEX_INSTALL_COMMAND,
      loginCommand: CODEX_LOGIN_COMMAND,
      nodeDownloadUrl: CODEX_NODE_DOWNLOAD_URL,
      codexDocsUrl: CODEX_DOCS_URL,
      probe,
      outputSummary: outputTail,
      ...(!ok
        ? {
            errorCode: !installRes.ok ? 'npm_install_failed' : 'codex_not_detected_after_install',
            error:
              redactPotentialSecrets(installRes.stderr || installRes.error) ||
              'npm install completed, but codex CLI could not be detected automatically.',
          }
        : {}),
    };
  } finally {
    codexInstallInFlight = false;
  }
}

export function validateCodexModelSlug(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!CODEX_MODEL_SLUG_RE.test(s)) {
    throw new Error(`Invalid Codex model slug "${s}".`);
  }
  return s;
}

export function validateCodexEffort(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (!CODEX_EFFORT_SET.has(s)) {
    throw new Error(`Invalid Codex reasoning effort "${raw}".`);
  }
  return s;
}

export function validateCodexSandboxMode(raw, fallback = 'workspace-write') {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallback;
  if (!CODEX_SANDBOX_MODE_SET.has(s)) {
    throw new Error(`Invalid Codex sandbox mode "${raw}".`);
  }
  return s;
}

export function validateCodexSessionId(raw) {
  const s = String(raw || '').trim();
  if (!CODEX_SESSION_ID_RE.test(s)) {
    throw new Error(`Invalid Codex session ID "${s}".`);
  }
  return s;
}

export function validateCodexImagePaths(rawImages = []) {
  if (!Array.isArray(rawImages) || rawImages.length === 0) return [];
  const out = [];
  for (const raw of rawImages) {
    const p = String(raw ?? '').trim();
    if (!p) continue;
    if (/[\u0000\r\n]/.test(p) || p.startsWith('-')) {
      throw new Error(`Invalid Codex image path "${p}".`);
    }
    out.push(p);
  }
  return out;
}

/**
 * Builds strict non-interactive arguments for initial `codex exec --json`.
 * Prompt text is ALWAYS passed via stdin (`-`) to prevent Windows CLI truncation & injection.
 */
export function buildCodexExecArgs({
  lastMsgFile,
  model = '',
  reasoningEffort = '',
  sandboxMode = 'workspace-write',
  skipGitRepoCheck = false,
  images = [],
  imagePaths = [],
} = {}) {
  const validSandbox = validateCodexSandboxMode(sandboxMode, 'workspace-write');
  const validModel = validateCodexModelSlug(model);
  const validEffort = validateCodexEffort(reasoningEffort);
  const validImages = validateCodexImagePaths(
    Array.isArray(images) && images.length > 0 ? images : imagePaths,
  );

  const args = [
    'exec',
    '--json',
    '--color',
    'never',
    '-c',
    'approval_policy="never"',
    '-c',
    `sandbox_mode="${validSandbox}"`,
  ];
  if (lastMsgFile) {
    args.push('-o', String(lastMsgFile));
  }
  if (skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }
  if (validModel) {
    args.push('-m', validModel);
  }
  if (validEffort) {
    args.push('-c', `model_reasoning_effort="${validEffort}"`);
  }
  for (const imgPath of validImages) {
    args.push('-i', imgPath);
  }
  if (validImages.length > 0) {
    args.push('--');
  }
  args.push('-');
  return args;
}

/**
 * Builds strict non-interactive arguments for follow-up `codex exec resume <sessionId> -`.
 * Per verified CLI contract, NEVER passes `-s`/`--sandbox`, `-C`/`--cd`, or `--color`.
 * Working directory is passed via `spawn(..., { cwd })` and sandbox/effort via `-c`.
 */
export function buildCodexResumeArgs({
  sessionId,
  lastMsgFile,
  model = '',
  reasoningEffort = '',
  sandboxMode = 'workspace-write',
  skipGitRepoCheck = false,
  images = [],
  imagePaths = [],
} = {}) {
  const validSessionId = validateCodexSessionId(sessionId);
  const validSandbox = validateCodexSandboxMode(sandboxMode, 'workspace-write');
  const validModel = validateCodexModelSlug(model);
  const validEffort = validateCodexEffort(reasoningEffort);
  const validImages = validateCodexImagePaths(
    Array.isArray(images) && images.length > 0 ? images : imagePaths,
  );

  const args = [
    'exec',
    'resume',
    '--json',
    '-c',
    'approval_policy="never"',
    '-c',
    `sandbox_mode="${validSandbox}"`,
  ];
  if (lastMsgFile) {
    args.push('-o', String(lastMsgFile));
  }
  if (skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }
  if (validModel) {
    args.push('-m', validModel);
  }
  if (validEffort) {
    args.push('-c', `model_reasoning_effort="${validEffort}"`);
  }
  for (const imgPath of validImages) {
    args.push('-i', imgPath);
  }
  if (validImages.length > 0) {
    args.push('--');
  }
  args.push(validSessionId, '-');
  return args;
}

/**
 * Builds an inline Node CommonJS relay script for detached Codex turns so every
 * JSONL stdout line gets an accurate host ISO timestamp (`ptTimestamp`) while
 * keeping the child tree detached, stdin-piped, and stdio-leak-free.
 */
const CODEX_STDOUT_RELAY_SCRIPT = [
  "'use strict';",
  "const cp = require('node:child_process');",
  "const fs = require('node:fs');",
  'const cfg = JSON.parse(process.argv[1]);',
  "const outFd = fs.openSync(cfg.eventsFilePath, 'a');",
  'let closed = false;',
  'function closeOut() {',
  '  if (closed) return;',
  '  closed = true;',
  '  try { fs.closeSync(outFd); } catch {}',
  '}',
  'function writeLine(rawLine) {',
  "  const clean = String(rawLine || '').replace(/\\r$/, '');",
  '  if (!clean) return;',
  '  let out = clean;',
  "  if (clean.startsWith('{')) {",
  '    try {',
  '      const obj = JSON.parse(clean);',
  "      if (obj && typeof obj === 'object' && !Array.isArray(obj) && !obj.ptTimestamp) {",
  '        obj.ptTimestamp = new Date().toISOString();',
  '        out = JSON.stringify(obj);',
  '      }',
  '    } catch {}',
  '  }',
  "  try { fs.writeSync(outFd, out + '\\n', undefined, 'utf8'); } catch {}",
  '}',
  'const sub = cp.spawn(cfg.cmd, cfg.args, {',
  '  env: process.env,',
  '  shell: false,',
  '  windowsHide: true,',
  "  stdio: ['pipe', 'pipe', 'inherit'],",
  '});',
  'if (sub.stdin) {',
  "  sub.stdin.on('error', () => {});",
  "  process.stdin.on('error', () => {});",
  '  process.stdin.pipe(sub.stdin);',
  '}',
  "let buf = '';",
  'if (sub.stdout) {',
  "  sub.stdout.setEncoding('utf8');",
  "  sub.stdout.on('data', (chunk) => {",
  '    buf += chunk;',
  "    let idx = buf.indexOf('\\n');",
  '    while (idx !== -1) {',
  '      writeLine(buf.slice(0, idx));',
  '      buf = buf.slice(idx + 1);',
  "      idx = buf.indexOf('\\n');",
  '    }',
  '  });',
  '}',
  'function forwardSignal(sig) {',
  '  try { if (sub && !sub.killed) sub.kill(sig); } catch {}',
  '}',
  "process.on('SIGTERM', () => forwardSignal('SIGTERM'));",
  "process.on('SIGINT', () => forwardSignal('SIGINT'));",
  "sub.on('error', (err) => {",
  "  try { fs.writeSync(2, String((err && err.message) || err) + '\\n'); } catch {}",
  '  closeOut();',
  '  process.exit(127);',
  '});',
  "sub.on('close', (code, signal) => {",
  '  if (buf) writeLine(buf);',
  '  closeOut();',
  '  if (code !== null && code !== undefined) {',
  '    process.exit(code);',
  '  }',
  "  if (signal && process.platform !== 'win32') {",
  '    try {',
  '      process.removeAllListeners(signal);',
  '      process.kill(process.pid, signal);',
  '    } catch {}',
  '  }',
  '  process.exit(signal ? 128 : 1);',
  '});',
].join('\n');

/**
 * Spawns a detached CLI background turn (`shell: false`, `windowsHide: true`),
 * redirects stdout/stderr to files so the child survives parent exit without broken pipes,
 * stamps JSONL stdout lines with `ptTimestamp` via a lightweight detached relay,
 * and delivers stdin text cleanly before closing stdin.
 */
export function spawnDetachedRelayTurn({
  spawnTarget,
  args,
  cwd,
  stdinText = '',
  childEnv = process.env,
  eventsFilePath,
  stderrFilePath,
  env = process.env,
  platform = process.platform,
  nodeExe = process.execPath,
  versions = process.versions,
  execFileSyncFn = execFileSync,
  skipSystemPathLookup = false,
  spawnFn = spawn,
  useRelay = undefined,
  onExit = null,
  missingTargetMessage = 'CLI executable spawn target is missing.',
  spawnFailedMessage = 'Failed to spawn CLI background process.',
}) {
  if (!spawnTarget || !spawnTarget.command) {
    throw new Error(missingTargetMessage);
  }
  mkdirSync(dirname(eventsFilePath), { recursive: true });
  mkdirSync(dirname(stderrFilePath), { recursive: true });

  const fullArgs = [...(spawnTarget.prefixArgs || []), ...args];
  const useTimestampRelay = useRelay === undefined ? spawnFn === spawn : Boolean(useRelay);
  const stdoutFd = useTimestampRelay ? null : openSync(eventsFilePath, 'a');
  const stderrFd = openSync(stderrFilePath, 'a');
  let child;
  let spawnCmdUsed = spawnTarget.command;
  try {
    if (useTimestampRelay) {
      const relayPayload = JSON.stringify({
        cmd: spawnTarget.command,
        args: fullArgs,
        eventsFilePath,
      });
      const relayNodeExe = resolvePreferredNodeExecutable({
        preferredNodeExe:
          spawnTarget.command && /^node(?:\.exe)?$/i.test(basename(spawnTarget.command))
            ? spawnTarget.command
            : '',
        fallbackNodeExe: nodeExe,
        env,
        platform,
        versions,
        execFileSyncFn,
        skipSystemPathLookup,
      });
      spawnCmdUsed = relayNodeExe;
      child = spawnFn(relayNodeExe, ['-e', CODEX_STDOUT_RELAY_SCRIPT, relayPayload], {
        cwd,
        env: childEnv,
        shell: false,
        detached: true,
        windowsHide: true,
        stdio: ['pipe', 'ignore', stderrFd],
      });
    } else {
      child = spawnFn(spawnTarget.command, fullArgs, {
        cwd,
        env: childEnv,
        shell: false,
        detached: true,
        windowsHide: true,
        stdio: ['pipe', stdoutFd, stderrFd],
      });
    }
  } finally {
    if (stdoutFd !== null) {
      try {
        closeSync(stdoutFd);
      } catch {
        // Ignore fd close error
      }
    }
    try {
      closeSync(stderrFd);
    } catch {
      // Ignore fd close error
    }
  }

  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) {
    throw new Error(spawnFailedMessage);
  }

  if (child.stdin) {
    child.stdin.on('error', () => {
      // Ignore EPIPE if child exits immediately before consuming full stdin
    });
    child.stdin.end(String(stdinText ?? ''), 'utf8');
  }

  if (typeof onExit === 'function') {
    child.once('exit', (code, signal) => {
      onExit({ code, signal: signal || '' });
    });
  }
  child.once('error', () => {
    // Prevent unhandled error event crashes when binary fails after spawn
  });
  child.unref?.();

  return {
    pid: child.pid,
    pidStartedAt: new Date().toISOString(),
    spawnCommand: basename(spawnCmdUsed),
    child,
  };
}

/**
 * Spawns a detached Codex CLI background turn (`shell: false`, `windowsHide: true`),
 * redirects stdout/stderr to files so the child survives parent exit without broken pipes,
 * stamps JSONL stdout lines with `ptTimestamp` via a lightweight detached relay,
 * and delivers prompt text exclusively via `stdin`.
 */
export function spawnCodexTurn({
  spawnTarget,
  args,
  cwd,
  promptText,
  eventsFilePath,
  stderrFilePath,
  env = process.env,
  platform = process.platform,
  nodeExe = process.execPath,
  versions = process.versions,
  execFileSyncFn = execFileSync,
  skipSystemPathLookup = false,
  spawnFn = spawn,
  useRelay = undefined,
  onExit = null,
}) {
  const childEnv = buildCodexSpawnTargetEnv(env, spawnTarget, { platform });
  return spawnDetachedRelayTurn({
    spawnTarget,
    args,
    cwd,
    stdinText: promptText,
    childEnv,
    eventsFilePath,
    stderrFilePath,
    env,
    platform,
    nodeExe,
    versions,
    execFileSyncFn,
    skipSystemPathLookup,
    spawnFn,
    useRelay,
    onExit,
    missingTargetMessage: 'Codex executable spawn target is missing.',
    spawnFailedMessage: 'Failed to spawn Codex CLI background process.',
  });
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function doesWindowsPidMatchExpected(
  pid,
  expectedNames = [],
  execFileFn = execFile,
  fallbackNameRe = /codex|node/i,
) {
  return new Promise((resolveMatch) => {
    try {
      execFileFn(
        'tasklist.exe',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { encoding: 'utf8', timeout: 2000, windowsHide: true },
        (err, stdout) => {
          if (err) {
            // If tasklist itself fails transiently, fail closed instead of killing unrelated PID
            resolveMatch({ known: false, exists: false, matches: false });
            return;
          }
          const line = String(stdout || '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l && !/^INFO:/i.test(l));
          if (!line) {
            resolveMatch({ known: true, exists: false, matches: false });
            return;
          }
          const m = /^"([^"]+)"/.exec(line);
          const procName = String(m ? m[1] : line.split(',')[0]).trim().toLowerCase();
          if (!expectedNames.length) {
            resolveMatch({
              known: true,
              exists: true,
              matches: fallbackNameRe.test(procName),
            });
            return;
          }
          resolveMatch({
            known: true,
            exists: true,
            matches: expectedNames.some((n) => procName === n.toLowerCase()),
          });
        },
      );
    } catch {
      resolveMatch({ known: false, exists: false, matches: false });
    }
  });
}

function doesPosixPidMatchExpected(
  pid,
  expectedNames = [],
  execFileFn = execFile,
  fallbackNameRe = /codex|node/i,
) {
  return new Promise((resolveMatch) => {
    try {
      execFileFn(
        'ps',
        ['-p', String(pid), '-o', 'comm='],
        { encoding: 'utf8', timeout: 2000, windowsHide: true, shell: false },
        (err, stdout) => {
          if (err) {
            // Fail closed when process identity cannot be verified
            resolveMatch({ known: false, exists: false, matches: false });
            return;
          }
          const firstLine = String(stdout || '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find(Boolean);
          if (!firstLine) {
            resolveMatch({ known: true, exists: false, matches: false });
            return;
          }
          const procName = basename(firstLine).toLowerCase();
          if (!expectedNames.length) {
            resolveMatch({
              known: true,
              exists: true,
              matches: fallbackNameRe.test(procName),
            });
            return;
          }
          resolveMatch({
            known: true,
            exists: true,
            matches: expectedNames.some((n) => procName === n.toLowerCase()),
          });
        },
      );
    } catch {
      resolveMatch({ known: false, exists: false, matches: false });
    }
  });
}

/**
 * Safely kills a running external CLI process tree (`codex` or `claude`):
 * - Verifies PID liveness and expected process image name to prevent PID reuse accidents
 * - Fails closed when untracked process identity check cannot complete (`known: false`)
 * - Windows: `taskkill.exe /PID <pid> /T /F`
 * - POSIX: sends `SIGTERM` to `-pid` process group, escalating to `SIGKILL` after bounded grace
 */
export async function killEngineProcessTree(
  pid,
  {
    spawnCommand = '',
    binaryPath = '',
    platform = process.platform,
    execFileFn = execFile,
    killFn = process.kill.bind(process),
    isPidAliveFn = isPidAlive,
    sigkillDelayMs = 2000,
    isTrackedLive = false,
    defaultNames = null,
    fallbackNameRe = /codex|node/i,
  } = {},
) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) {
    return { killed: false, alreadyExited: true };
  }
  if (!isTrackedLive && !isPidAliveFn(numPid)) {
    return { killed: false, alreadyExited: true };
  }

  const expectedNames = [];
  if (spawnCommand) expectedNames.push(basename(spawnCommand));
  if (binaryPath && !/\.(?:cmd|bat|ps1)$/i.test(binaryPath)) {
    expectedNames.push(basename(binaryPath));
  }
  if (expectedNames.length === 0) {
    if (Array.isArray(defaultNames) && defaultNames.length > 0) {
      expectedNames.push(...defaultNames);
    } else {
      expectedNames.push(platform === 'win32' ? 'codex.exe' : 'codex', platform === 'win32' ? 'node.exe' : 'node');
    }
  }

  if (platform === 'win32') {
    if (!isTrackedLive) {
      const check = await doesWindowsPidMatchExpected(numPid, expectedNames, execFileFn, fallbackNameRe);
      if (!check.known) {
        return { killed: false, alreadyExited: false, verificationFailed: true };
      }
      if (!check.exists) {
        return { killed: false, alreadyExited: true };
      }
      if (!check.matches) {
        return { killed: false, alreadyExited: true, pidMismatch: true };
      }
    }
    return new Promise((resolveKill) => {
      try {
        execFileFn(
          'taskkill.exe',
          ['/PID', String(numPid), '/T', '/F'],
          { encoding: 'utf8', timeout: 5000, windowsHide: true },
          (err, stdout, stderr) => {
            if (!err) {
              resolveKill({ killed: true, alreadyExited: false });
              return;
            }
            const msg = `${stdout || ''}\n${stderr || ''}\n${err.message || ''}`;
            if (/not found|no running instance|there is no running instance/i.test(msg)) {
              resolveKill({ killed: false, alreadyExited: true });
              return;
            }
            resolveKill({ killed: false, alreadyExited: !isPidAliveFn(numPid), error: msg.trim() });
          },
        );
      } catch (e) {
        resolveKill({ killed: false, alreadyExited: !isPidAliveFn(numPid), error: String(e?.message || e) });
      }
    });
  }

  if (!isTrackedLive) {
    const check = await doesPosixPidMatchExpected(numPid, expectedNames, execFileFn, fallbackNameRe);
    if (!check.known) {
      return { killed: false, alreadyExited: false, verificationFailed: true };
    }
    if (!check.exists) {
      return { killed: false, alreadyExited: true };
    }
    if (!check.matches) {
      return { killed: false, alreadyExited: true, pidMismatch: true };
    }
  }

  // POSIX process group termination (`detached: true` sets PGID === PID)
  const signalTarget = (sig) => {
    try {
      killFn(-numPid, sig);
      return true;
    } catch (err) {
      if (err?.code === 'ESRCH') {
        try {
          killFn(numPid, sig);
          return true;
        } catch (err2) {
          if (err2?.code === 'ESRCH') return false;
          throw err2;
        }
      }
      throw err;
    }
  };

  try {
    const sent = signalTarget('SIGTERM');
    if (!sent) return { killed: false, alreadyExited: true };
  } catch (err) {
    return { killed: false, alreadyExited: false, error: String(err?.message || err) };
  }

  const deadline = Date.now() + Math.max(50, Number(sigkillDelayMs) || 2000);
  while (Date.now() < deadline) {
    if (!isPidAliveFn(numPid)) {
      return { killed: true, alreadyExited: false };
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  try {
    signalTarget('SIGKILL');
  } catch {
    // Ignore ESRCH race
  }
  return { killed: true, alreadyExited: false, escalatedSigkill: true };
}

export async function killCodexProcessTree(pid, opts = {}) {
  const platform = opts?.platform || process.platform;
  return killEngineProcessTree(pid, {
    ...opts,
    defaultNames: [platform === 'win32' ? 'codex.exe' : 'codex', platform === 'win32' ? 'node.exe' : 'node'],
    fallbackNameRe: /codex|node/i,
  });
}

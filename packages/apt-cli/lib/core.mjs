import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_REPO_URL = 'https://github.com/agy-plugins/APT.git';
export const CANONICAL_APT_REPO_SLUG = 'agy-plugins/APT';
export const LEGACY_APT_REPO_SLUGS = new Set([
  'agy-plugins/project-threads',
  'shawnjim/antigravity-project-threads',
]);
export const KNOWN_APT_NAMES = new Set(['apt', 'project-threads']);
export const KNOWN_APT_DIR_NAMES = new Set(['apt', 'project-threads']);
export const MIN_NODE_VERSION = '22.13.0';
export const CHANNEL_TO_BRANCH = Object.freeze({
  stable: 'main',
  dev: 'dev',
});

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = dirname(MODULE_DIR);
const MANIFEST_REL_PATHS = [
  'plugin.json',
  ['.antigravity-plugin', 'plugin.json'],
  ['.gemini-plugin', 'plugin.json'],
];
const COMMANDS = new Set(['install', 'doctor', 'status']);
const NODE_SQLITE_PROBE = [
  'const parts = process.versions.node.split(".").map(Number);',
  'const ok = parts[0] > 22 || (parts[0] === 22 && parts[1] >= 13);',
  'let sq = false;',
  'try { sq = typeof require("node:sqlite").DatabaseSync === "function"; } catch {}',
  'process.stdout.write(JSON.stringify({ version: process.versions.node, ok, sqliteOk: sq }));',
].join(' ');

const DEFAULT_FS_OPS = {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
};

/**
 * Load CLI package metadata from local package.json without hardcoding package name across copy.
 */
export function loadCliPackageMeta(readFileFn = readFileSync) {
  const pkgPath = resolve(PACKAGE_ROOT, 'package.json');
  try {
    const parsed = JSON.parse(readFileFn(pkgPath, 'utf8'));
    const name = String(parsed?.name || '@agy-plugins/apt').trim() || '@agy-plugins/apt';
    const version = String(parsed?.version || '0.1.0').trim() || '0.1.0';
    return { name, version, packageJsonPath: pkgPath };
  } catch {
    return { name: '@agy-plugins/apt', version: '0.1.0', packageJsonPath: pkgPath };
  }
}

function getPathApi(platform = process.platform) {
  return platform === 'win32' ? win32 : posix;
}

function resolveForPlatform(platform, rawPath) {
  const pathApi = getPathApi(platform);
  const str = String(rawPath || '').trim();
  if (!str) return '';
  if (platform === process.platform) {
    return resolve(str);
  }
  return pathApi.resolve(str);
}

function normalizeComparablePath(targetPath, { platform = process.platform, useRealpath = false, fsOps = DEFAULT_FS_OPS } = {}) {
  const raw = String(targetPath || '').trim();
  if (!raw) return '';
  let resolved = resolveForPlatform(platform, raw);
  if (useRealpath) {
    try {
      resolved = fsOps.realpathSync(resolved);
    } catch {
      // Keep lexical path when target does not exist or cannot be realpathed
    }
  }
  if (platform === 'win32') {
    return resolved.replace(/[\\/]+$/, '').toLowerCase();
  }
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

function isSameComparablePath(a, b, opts = {}) {
  const na = normalizeComparablePath(a, opts);
  const nb = normalizeComparablePath(b, opts);
  return Boolean(na && nb && na === nb);
}

function isPathEqualOrUnder(basePath, targetPath, platform = process.platform) {
  const base = normalizeComparablePath(basePath, { platform });
  const target = normalizeComparablePath(targetPath, { platform });
  if (!base || !target) return false;
  if (base === target) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const trimmedBase = base.endsWith(sep) && base.length > 1 ? base.slice(0, -1) : base;
  return target.startsWith(`${trimmedBase}${sep}`);
}

function hasControlChars(value) {
  return /[\x00-\x1f\x7f]/.test(String(value || ''));
}

/**
 * Validate user-supplied directory path to prevent empty values, control chars, or option injection.
 */
export function validateSafePathOption(rawPath) {
  const raw = String(rawPath ?? '');
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty', error: 'Directory path must not be empty.' };
  }
  if (hasControlChars(trimmed)) {
    return { ok: false, reason: 'control_chars', error: 'Directory path must not contain control characters.' };
  }
  if (trimmed.startsWith('-')) {
    return {
      ok: false,
      reason: 'leading_dash',
      error: 'Directory path must not start with "-" to prevent option injection.',
    };
  }
  return { ok: true, value: trimmed };
}

function defaultExecRunner(command, args = [], opts = {}) {
  const res = spawnSync(command, args, {
    cwd: opts.cwd,
    env: opts.env,
    timeout: opts.timeout ?? 15_000,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    const code = typeof res.status === 'number' ? res.status : 1;
    const errText = String(res.stderr || res.stdout || res.error.message || '').trim();
    return {
      ok: false,
      code,
      errorCode: res.error.code || '',
      stdout: String(res.stdout || ''),
      stderr: String(res.stderr || ''),
      error: errText || 'Command failed',
    };
  }
  const status = typeof res.status === 'number' ? res.status : 1;
  const stdout = String(res.stdout || '');
  const stderr = String(res.stderr || '');
  if (status !== 0) {
    return {
      ok: false,
      code: status,
      errorCode: '',
      stdout,
      stderr,
      error: (stderr || stdout || `Command exited with code ${status}`).trim(),
    };
  }
  return {
    ok: true,
    code: 0,
    errorCode: '',
    stdout,
    stderr,
    error: '',
  };
}

/**
 * Resolve <home>/.gemini directory, matching lib/install-guard.mjs semantics across platforms.
 */
export function resolveGeminiDir({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  fsOps = DEFAULT_FS_OPS,
} = {}) {
  const pathApi = getPathApi(platform);
  const geminiEnv = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim();
  if (geminiEnv) {
    return resolveForPlatform(platform, geminiEnv);
  }
  const appDataEnv = String(env?.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (appDataEnv) {
    const resolvedAppData = resolveForPlatform(platform, appDataEnv);
    const base = pathApi.basename(resolvedAppData).toLowerCase();
    const parentDir = pathApi.dirname(resolvedAppData);
    if (base === 'antigravity') {
      return resolveForPlatform(platform, parentDir);
    }
    if (fsOps.existsSync(pathApi.join(resolvedAppData, 'config'))) {
      return resolvedAppData;
    }
    if (parentDir && parentDir !== resolvedAppData && fsOps.existsSync(pathApi.join(parentDir, 'config'))) {
      return resolveForPlatform(platform, parentDir);
    }
    return resolveForPlatform(platform, parentDir || resolvedAppData);
  }
  return resolveForPlatform(platform, pathApi.join(homeDir, '.gemini'));
}

/**
 * Resolve Antigravity AppData directory, matching lib/migration.mjs semantics across platforms.
 */
export function resolveAppDataDir({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  const pathApi = getPathApi(platform);
  const appDataEnv = String(env?.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (appDataEnv) {
    return resolveForPlatform(platform, appDataEnv);
  }
  const geminiEnv = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim();
  if (geminiEnv) {
    return resolveForPlatform(platform, pathApi.join(resolveForPlatform(platform, geminiEnv), 'antigravity'));
  }
  return resolveForPlatform(platform, pathApi.join(homeDir, '.gemini', 'antigravity'));
}

/**
 * Resolve all canonical, legacy, target, and state paths for APT.
 */
export function resolveAptPaths({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  dir = '',
  fsOps = DEFAULT_FS_OPS,
} = {}) {
  const pathApi = getPathApi(platform);
  const geminiDir = resolveGeminiDir({ env, platform, homeDir, fsOps });
  const appDataDir = resolveAppDataDir({ env, platform, homeDir });
  const pluginsDir = pathApi.join(geminiDir, 'config', 'plugins');
  const configPath = pathApi.join(geminiDir, 'config', 'config.json');
  const canonicalPluginDir = pathApi.join(pluginsDir, 'apt');
  const legacyPluginDir = pathApi.join(pluginsDir, 'project-threads');
  const cleanDir = String(dir || '').trim();
  const targetDir = cleanDir ? resolveForPlatform(platform, cleanDir) : canonicalPluginDir;
  const customTargetDir = Boolean(cleanDir) && !isSameComparablePath(targetDir, canonicalPluginDir, { platform });
  const stateDir = pathApi.join(appDataDir, 'apt');
  const legacyStateDir = pathApi.join(appDataDir, 'project-threads');
  const settingsPath = pathApi.join(stateDir, 'settings.json');
  const legacySettingsPath = pathApi.join(legacyStateDir, 'settings.json');

  return {
    platform,
    homeDir,
    geminiDir,
    pluginsDir,
    configPath,
    canonicalPluginDir,
    legacyPluginDir,
    targetDir,
    customTargetDir,
    appDataDir,
    stateDir,
    legacyStateDir,
    settingsPath,
    legacySettingsPath,
  };
}

function assertNotForbiddenHostStateDir(targetPath, { env = process.env, platform = process.platform, fsOps = DEFAULT_FS_OPS, label = 'apt-cli' } = {}) {
  const forbidFlag =
    String(env?.APT_FORBID_DEFAULT_HOST_STATE_DIR || process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR || '').trim() === '1';
  if (!forbidFlag) return;
  const realOsHome = homedir();
  if (!targetPath || !realOsHome) return;
  const hostPlatform = process.platform;
  const hostPathApi = getPathApi(hostPlatform);
  const defaultHostGeminiDir = resolveForPlatform(hostPlatform, hostPathApi.join(realOsHome, '.gemini'));
  const resolvedTarget = resolveForPlatform(platform, targetPath);
  let realHost = defaultHostGeminiDir;
  let realTarget = resolvedTarget;
  try {
    realHost = fsOps.realpathSync(defaultHostGeminiDir);
  } catch {
    // Keep lexical host dir if it does not exist
  }
  try {
    realTarget = fsOps.realpathSync(resolvedTarget);
  } catch {
    // Keep lexical target if it does not exist
  }
  if (
    platform === hostPlatform &&
    (isPathEqualOrUnder(defaultHostGeminiDir, resolvedTarget, hostPlatform) ||
      isPathEqualOrUnder(realHost, realTarget, hostPlatform) ||
      isPathEqualOrUnder(defaultHostGeminiDir, realTarget, hostPlatform) ||
      isPathEqualOrUnder(realHost, resolvedTarget, hostPlatform))
  ) {
    const err = new Error(
      `FORBIDDEN_HOST_STATE_DIR_IN_TEST (${label}): refusing to access default host .gemini directory "${resolvedTarget}" while APT_FORBID_DEFAULT_HOST_STATE_DIR=1.`,
    );
    err.code = 'FORBIDDEN_HOST_STATE_DIR_IN_TEST';
    throw err;
  }
}

function stripJsonc(rawText) {
  const src = String(rawText || '').replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let stringQuote = '';
  let escaped = false;
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === stringQuote) {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      stringQuote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.replace(/,\s*([}\]])/g, '$1');
}

function readJsoncSafe(filePath, fsOps = DEFAULT_FS_OPS) {
  try {
    if (!fsOps.existsSync(filePath)) return null;
    const raw = fsOps.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return JSON.parse(stripJsonc(raw));
    }
  } catch {
    return null;
  }
}

function parseRepoSlugCandidate(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let clean = raw.replace(/^git\+/i, '');
  const sshMatch = clean.match(/^git@github\.com:([^/\s]+\/[^/\s#?]+)/i);
  if (sshMatch) {
    clean = sshMatch[1];
  } else {
    const urlMatch = clean.match(/github\.com[/:]([^/\s]+\/[^/\s#?]+)/i);
    if (urlMatch) {
      clean = urlMatch[1];
    } else if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(clean)) {
      return '';
    }
  }
  clean = clean.replace(/\.git$/i, '').replace(/\/+$/, '');
  const lower = clean.toLowerCase();
  if (lower === 'agy-plugins/apt' || LEGACY_APT_REPO_SLUGS.has(lower)) {
    return CANONICAL_APT_REPO_SLUG;
  }
  return clean;
}

function extractManifestRepoSlug(manifest) {
  if (!manifest || typeof manifest !== 'object') return '';
  const repoVal =
    typeof manifest.repository === 'string'
      ? manifest.repository
      : manifest.repository?.url || manifest.repository?.repository || '';
  const slugFromRepo = parseRepoSlugCandidate(repoVal);
  if (slugFromRepo === CANONICAL_APT_REPO_SLUG) return CANONICAL_APT_REPO_SLUG;
  const slugFromHome = parseRepoSlugCandidate(manifest.homepage);
  if (slugFromHome === CANONICAL_APT_REPO_SLUG) return CANONICAL_APT_REPO_SLUG;
  return slugFromRepo || slugFromHome || '';
}

function readPluginManifestInfo(pluginDir, { platform = process.platform, fsOps = DEFAULT_FS_OPS } = {}) {
  const pathApi = getPathApi(platform);
  let hasCorruptManifest = false;
  let firstCandidate = '';
  for (const rel of MANIFEST_REL_PATHS) {
    const candidate = Array.isArray(rel) ? pathApi.join(pluginDir, ...rel) : pathApi.join(pluginDir, rel);
    if (!fsOps.existsSync(candidate)) continue;
    if (!firstCandidate) firstCandidate = candidate;
    const parsed = readJsoncSafe(candidate, fsOps);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { manifest: parsed, manifestPath: candidate, corrupt: false };
    }
    hasCorruptManifest = true;
  }
  return { manifest: null, manifestPath: firstCandidate, corrupt: hasCorruptManifest };
}

function readGlobalPluginsMap(configPath, fsOps = DEFAULT_FS_OPS) {
  const parsed = readJsoncSafe(configPath, fsOps);
  if (!parsed || typeof parsed !== 'object' || !parsed.plugins || typeof parsed.plugins !== 'object') {
    return {};
  }
  return parsed.plugins;
}

function resolvePluginEnabled(globalPluginsMap, manifestName, dirName) {
  const keys = [];
  if (manifestName) keys.push(manifestName);
  if (dirName && dirName !== manifestName) keys.push(dirName);

  for (const key of keys) {
    const entry = globalPluginsMap?.[key];
    if (entry && typeof entry === 'object' && typeof entry.enabled === 'boolean') {
      return { enabled: entry.enabled, configKey: key };
    }
  }
  return { enabled: null, configKey: null };
}

/**
 * Generate a copy-pasteable OS-specific manual remove command for a plugin directory.
 * Never executed automatically.
 */
export function buildManualRemoveCommand(dirPath, platform = process.platform) {
  const rawPath = String(dirPath || '');
  if (hasControlChars(rawPath)) return '';
  const cleanPath = rawPath.trim();
  if (!cleanPath) return '';
  if (platform === 'win32') {
    const escaped = cleanPath.replace(/['\u2018\u2019\u201a\u201b]/g, "''");
    return `Remove-Item -LiteralPath '${escaped}' -Recurse -Force`;
  }
  const escaped = cleanPath.replace(/'/g, `'\\''`);
  return `rm -rf -- '${escaped}'`;
}

/**
 * Inspect <geminiDir>/config/plugins with the exact same contract as lib/install-guard.mjs:
 * every directory or symlinked directory entry under pluginsDir matching APT or project-threads
 * is counted (because the Antigravity host loads each matching plugins/* entry separately).
 */
export function inspectInstallGuard({
  paths,
  pluginRoot = '',
  platform = paths?.platform || process.platform,
  fsOps = DEFAULT_FS_OPS,
} = {}) {
  const pathApi = getPathApi(platform);
  const pluginsDir = paths.pluginsDir;
  const configPath = paths.configPath;
  const globalPluginsMap = readGlobalPluginsMap(configPath, fsOps);
  const currentTarget = String(pluginRoot || paths.targetDir || '').trim();
  const currentLexNorm = normalizeComparablePath(currentTarget, { platform, useRealpath: false, fsOps });
  const currentRealNorm = normalizeComparablePath(currentTarget, { platform, useRealpath: true, fsOps });
  const installs = [];

  if (fsOps.existsSync(pluginsDir)) {
    let entries = [];
    try {
      entries = fsOps.readdirSync(pluginsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }

    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith('.')) continue;
      const entryPath = pathApi.join(pluginsDir, entry.name);
      let isDir = typeof entry.isDirectory === 'function' ? entry.isDirectory() : false;
      if (!isDir) {
        try {
          isDir = fsOps.lstatSync(entryPath).isSymbolicLink() && fsOps.existsSync(entryPath);
          if (isDir) {
            isDir = fsOps.readdirSync(entryPath) !== null;
          }
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;

      const { manifest, manifestPath, corrupt } = readPluginManifestInfo(entryPath, { platform, fsOps });
      const manifestName = String(manifest?.name || '').trim().toLowerCase();
      const dirNameLower = entry.name.toLowerCase();
      const repoSlug = extractManifestRepoSlug(manifest);

      const isAptOrLegacy =
        KNOWN_APT_DIR_NAMES.has(dirNameLower) ||
        KNOWN_APT_NAMES.has(manifestName) ||
        repoSlug === CANONICAL_APT_REPO_SLUG;
      if (!isAptOrLegacy) continue;

      let realPath = resolveForPlatform(platform, entryPath);
      try {
        realPath = fsOps.realpathSync(entryPath);
      } catch {
        realPath = resolveForPlatform(platform, entryPath);
      }

      const resolvedEntry = resolveForPlatform(platform, entryPath);
      const entryLexNorm = normalizeComparablePath(resolvedEntry, { platform, useRealpath: false, fsOps });
      const entryRealNorm = normalizeComparablePath(resolvedEntry, { platform, useRealpath: true, fsOps });
      const isCurrent = Boolean(
        currentLexNorm &&
          (entryLexNorm === currentLexNorm ||
            entryRealNorm === currentRealNorm ||
            entryRealNorm === currentLexNorm ||
            entryLexNorm === currentRealNorm),
      );

      const { enabled, configKey } = resolvePluginEnabled(globalPluginsMap, manifestName, entry.name);
      installs.push({
        dirName: entry.name,
        dirPath: resolvedEntry,
        realPath: resolveForPlatform(platform, realPath),
        manifestPath,
        manifestCorrupt: corrupt,
        manifestName,
        displayName: String(manifest?.displayName || manifest?.name || entry.name).trim(),
        version: String(manifest?.version || '').trim(),
        repoSlug,
        enabled,
        configKey,
        isCurrent,
        isTargetMatch: isCurrent,
        removeCommand: buildManualRemoveCommand(resolvedEntry, platform),
      });
    }
  }

  installs.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if ((a.manifestName === 'apt') !== (b.manifestName === 'apt')) {
      return a.manifestName === 'apt' ? -1 : 1;
    }
    return a.dirName.localeCompare(b.dirName);
  });

  if (installs.length >= 2) {
    const primary = installs.find((item) => item.isCurrent) || installs[0];
    const conflicts = installs.filter((item) => item !== primary);
    const hasActiveOrUnknown = conflicts.some((item) => item.enabled !== false);
    return {
      status: 'dual_install',
      hasConflict: true,
      severity: hasActiveOrUnknown ? 'critical' : 'warning',
      pluginsDir,
      configPath,
      installs,
      primary,
      conflicts,
      legacyDirInplace: false,
      legacyOldInstall: false,
    };
  }

  if (installs.length === 1) {
    const single = installs[0];
    const pluginsDirRealNorm = normalizeComparablePath(pluginsDir, { platform, useRealpath: true, fsOps });
    const pluginsDirLexNorm = normalizeComparablePath(pluginsDir, { platform, useRealpath: false, fsOps });
    const sep = platform === 'win32' ? '\\' : '/';
    const rootInsidePlugins =
      Boolean(pluginsDirRealNorm && currentRealNorm && currentRealNorm.startsWith(`${pluginsDirRealNorm}${sep}`)) ||
      Boolean(pluginsDirLexNorm && currentLexNorm && currentLexNorm.startsWith(`${pluginsDirLexNorm}${sep}`));

    const isLegacyInplace =
      single.dirName.toLowerCase() === 'project-threads' &&
      single.manifestName === 'apt' &&
      (single.isCurrent || !rootInsidePlugins);
    const isLegacyOldName =
      single.dirName.toLowerCase() === 'project-threads' &&
      single.manifestName !== 'apt';
    if (isLegacyInplace) {
      return {
        status: 'legacy_dir_inplace',
        hasConflict: false,
        severity: 'info',
        pluginsDir,
        configPath,
        installs,
        primary: single,
        conflicts: [],
        legacyDirInplace: true,
        legacyOldInstall: false,
      };
    }
    return {
      status: 'clean',
      hasConflict: false,
      severity: 'none',
      pluginsDir,
      configPath,
      installs,
      primary: single,
      conflicts: [],
      legacyDirInplace: false,
      legacyOldInstall: isLegacyOldName,
    };
  }

  return {
    status: 'clean',
    hasConflict: false,
    severity: 'none',
    pluginsDir,
    configPath,
    installs: [],
    primary: null,
    conflicts: [],
    legacyDirInplace: false,
    legacyOldInstall: false,
  };
}

/**
 * Inspect git version and availability (including Git for Windows fallback locations via env).
 */
export function detectGit({
  env = process.env,
  platform = process.platform,
  fsOps = DEFAULT_FS_OPS,
  execRunner = defaultExecRunner,
} = {}) {
  const direct = execRunner('git', ['--version'], { env, timeout: 4000 });
  if (direct.ok) {
    const match = direct.stdout.match(/git version\s+([^\s\r\n]+)/i);
    return {
      available: true,
      inPath: true,
      binary: 'git',
      version: match ? match[1] : direct.stdout.trim(),
      detectedFallbackPath: '',
      hintDirs: [],
    };
  }

  if (platform === 'win32') {
    const pathApi = getPathApi('win32');
    const roots = [
      env?.ProgramFiles,
      env?.['ProgramFiles(x86)'],
      env?.LOCALAPPDATA ? pathApi.join(env.LOCALAPPDATA, 'Programs') : '',
    ]
      .map((val) => String(val || '').trim())
      .filter(Boolean);

    const candidates = [];
    for (const base of roots) {
      candidates.push(pathApi.join(base, 'Git', 'cmd', 'git.exe'));
      candidates.push(pathApi.join(base, 'Git', 'mingw64', 'bin', 'git.exe'));
    }
    const hintDirs = Array.from(new Set(candidates.map((cand) => pathApi.dirname(cand))));

    for (const candidate of candidates) {
      if (!fsOps.existsSync(candidate)) continue;
      const probe = execRunner(candidate, ['--version'], { env, timeout: 4000 });
      if (probe.ok) {
        const match = probe.stdout.match(/git version\s+([^\s\r\n]+)/i);
        return {
          available: true,
          inPath: false,
          binary: candidate,
          version: match ? match[1] : probe.stdout.trim(),
          detectedFallbackPath: candidate,
          hintDirs,
        };
      }
    }

    return {
      available: false,
      inPath: false,
      binary: '',
      version: '',
      detectedFallbackPath: '',
      hintDirs: hintDirs.length > 0 ? hintDirs : ['C:\\Program Files\\Git\\cmd', 'C:\\Program Files\\Git\\mingw64\\bin'],
    };
  }

  return {
    available: false,
    inPath: false,
    binary: '',
    version: '',
    detectedFallbackPath: '',
    hintDirs: [],
  };
}

export function parseSemverTuple(rawVersion) {
  const match = String(rawVersion || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function isNodeVersionAtLeastMin(rawVersion) {
  const parsed = parseSemverTuple(rawVersion);
  if (!parsed) return false;
  return parsed.major > 22 || (parsed.major === 22 && parsed.minor >= 13);
}

function defaultCheckNodeSqlite() {
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite');
    return Boolean(mod && typeof mod.DatabaseSync === 'function');
  } catch {
    return false;
  }
}

function findExecutableInEnvPath(names, env, platform, fsOps) {
  const rawPath = String(env?.PATH || env?.Path || env?.path || '').trim();
  if (!rawPath) return [];
  const pathApi = getPathApi(platform);
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = rawPath.split(sep).map((s) => s.trim()).filter(Boolean);
  const results = [];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = pathApi.join(dir, name);
      if (fsOps.existsSync(candidate)) {
        results.push(candidate);
      }
    }
  }
  return results;
}

/**
 * Probe Antigravity 2.0 bundled agy-node across platforms without shell invocation.
 */
export function detectAgyNode({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  fsOps = DEFAULT_FS_OPS,
  execRunner = defaultExecRunner,
} = {}) {
  const pathApi = getPathApi(platform);
  const candidates = [];
  const pushCandidate = (candPath, { source, isElectron = false } = {}) => {
    const clean = String(candPath || '').trim();
    if (!clean) return;
    candidates.push({ path: resolveForPlatform(platform, clean), source, isElectron });
  };

  if (env?.ANTIGRAVITY_AGY_NODE) {
    pushCandidate(env.ANTIGRAVITY_AGY_NODE, { source: 'env:ANTIGRAVITY_AGY_NODE' });
  }
  if (env?.ANTIGRAVITY_USER_DATA_DIR) {
    if (platform === 'win32') {
      pushCandidate(pathApi.join(env.ANTIGRAVITY_USER_DATA_DIR, 'bin', 'agy-node.exe'), { source: 'env:ANTIGRAVITY_USER_DATA_DIR' });
      pushCandidate(pathApi.join(env.ANTIGRAVITY_USER_DATA_DIR, 'bin', 'agy-node.cmd'), { source: 'env:ANTIGRAVITY_USER_DATA_DIR' });
    } else {
      pushCandidate(pathApi.join(env.ANTIGRAVITY_USER_DATA_DIR, 'bin', 'agy-node'), { source: 'env:ANTIGRAVITY_USER_DATA_DIR' });
    }
  }

  if (platform === 'win32') {
    if (env?.APPDATA) {
      pushCandidate(pathApi.join(env.APPDATA, 'Antigravity', 'bin', 'agy-node.exe'), { source: 'appdata' });
      pushCandidate(pathApi.join(env.APPDATA, 'Antigravity', 'bin', 'agy-node.cmd'), { source: 'appdata' });
    }
    if (env?.LOCALAPPDATA) {
      pushCandidate(pathApi.join(env.LOCALAPPDATA, 'Antigravity', 'bin', 'agy-node.exe'), { source: 'localappdata' });
      pushCandidate(pathApi.join(env.LOCALAPPDATA, 'Programs', 'antigravity', 'bin', 'agy-node.exe'), { source: 'localappdata' });
    }
    for (const fromPath of findExecutableInEnvPath(['agy-node.exe', 'agy-node.cmd'], env, platform, fsOps)) {
      pushCandidate(fromPath, { source: 'path' });
    }
    if (env?.LOCALAPPDATA) {
      pushCandidate(pathApi.join(env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe'), {
        source: 'electron',
        isElectron: true,
      });
    }
    if (env?.ProgramFiles) {
      pushCandidate(pathApi.join(env.ProgramFiles, 'Antigravity', 'Antigravity.exe'), {
        source: 'electron',
        isElectron: true,
      });
    }
  } else if (platform === 'darwin') {
    if (homeDir) {
      pushCandidate(pathApi.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'bin', 'agy-node'), { source: 'app-support' });
      pushCandidate(pathApi.join(homeDir, '.gemini', 'antigravity', 'bin', 'agy-node'), { source: 'gemini-home' });
    }
    for (const fromPath of findExecutableInEnvPath(['agy-node'], env, platform, fsOps)) {
      pushCandidate(fromPath, { source: 'path' });
    }
    pushCandidate('/Applications/Antigravity.app/Contents/MacOS/Antigravity', { source: 'electron', isElectron: true });
    if (homeDir) {
      pushCandidate(pathApi.join(homeDir, 'Applications', 'Antigravity.app', 'Contents', 'MacOS', 'Antigravity'), {
        source: 'electron',
        isElectron: true,
      });
    }
  } else {
    const xdgConfig = String(env?.XDG_CONFIG_HOME || (homeDir ? pathApi.join(homeDir, '.config') : '')).trim();
    if (xdgConfig) {
      pushCandidate(pathApi.join(xdgConfig, 'Antigravity', 'bin', 'agy-node'), { source: 'xdg-config' });
    }
    if (homeDir) {
      pushCandidate(pathApi.join(homeDir, '.gemini', 'antigravity', 'bin', 'agy-node'), { source: 'gemini-home' });
    }
    for (const fromPath of findExecutableInEnvPath(['agy-node'], env, platform, fsOps)) {
      pushCandidate(fromPath, { source: 'path' });
    }
    for (const appPath of [
      '/usr/share/antigravity/antigravity',
      '/usr/lib/antigravity/antigravity',
      '/opt/antigravity/antigravity',
      '/opt/Antigravity/antigravity',
      '/opt/Antigravity/Antigravity',
      '/snap/antigravity/current/usr/share/antigravity/antigravity',
    ]) {
      pushCandidate(appPath, { source: 'electron', isElectron: true });
    }
    if (homeDir) {
      pushCandidate(pathApi.join(homeDir, '.local', 'share', 'antigravity', 'antigravity'), { source: 'electron', isElectron: true });
      pushCandidate(pathApi.join(homeDir, '.local', 'share', 'Antigravity', 'antigravity'), { source: 'electron', isElectron: true });
      pushCandidate(pathApi.join(homeDir, 'Applications', 'antigravity', 'antigravity'), { source: 'electron', isElectron: true });
    }
  }

  const seen = new Set();
  let shimCandidate = null;
  const checkedCandidates = [];

  for (const cand of candidates) {
    const norm = normalizeComparablePath(cand.path, { platform });
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    checkedCandidates.push(cand.path);

    if (!fsOps.existsSync(cand.path)) continue;
    try {
      const st = fsOps.lstatSync(cand.path);
      if (st.isDirectory()) continue;
    } catch {
      continue;
    }

    if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(cand.path)) {
      // Avoid invoking .cmd/.bat shims via shell; record shim presence and continue probing binary targets
      if (!shimCandidate) {
        shimCandidate = { ...cand };
      }
      continue;
    }

    const probeEnv = cand.isElectron ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env;
    const probe = execRunner(cand.path, ['-e', NODE_SQLITE_PROBE], {
      env: probeEnv,
      timeout: 4000,
    });
    if (!probe.ok) continue;

    let parsed = null;
    try {
      parsed = JSON.parse(String(probe.stdout || '').trim());
    } catch {
      parsed = null;
    }
    if (parsed && parsed.ok && parsed.sqliteOk) {
      return {
        found: true,
        usable: true,
        verified: true,
        path: cand.path,
        version: String(parsed.version || '').trim(),
        sqliteOk: true,
        via: cand.isElectron ? 'electron' : 'agy-node',
        source: cand.source,
        checkedCandidates,
      };
    }
  }

  if (shimCandidate) {
    return {
      found: true,
      usable: true,
      verified: false,
      path: shimCandidate.path,
      version: '',
      sqliteOk: null,
      via: 'cmd-shim',
      source: shimCandidate.source,
      checkedCandidates,
    };
  }

  return {
    found: false,
    usable: false,
    verified: false,
    path: '',
    version: '',
    sqliteOk: false,
    via: '',
    source: '',
    checkedCandidates,
  };
}

/**
 * Evaluate current Node.js runtime >= 22.13.0 and fallback agy-node availability.
 */
export function detectRuntime({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  nodeVersion = process.versions?.node || '',
  sqliteAvailable = undefined,
  fsOps = DEFAULT_FS_OPS,
  execRunner = defaultExecRunner,
  probeAgyNodeAlways = false,
} = {}) {
  const versionOk = isNodeVersionAtLeastMin(nodeVersion);
  const sqliteOk =
    typeof sqliteAvailable === 'boolean'
      ? sqliteAvailable
      : versionOk
        ? defaultCheckNodeSqlite()
        : false;
  const nodeReady = versionOk && sqliteOk;
  const shouldProbeAgy = !nodeReady || Boolean(env?.ANTIGRAVITY_AGY_NODE) || probeAgyNodeAlways;
  const agyNode = shouldProbeAgy
    ? detectAgyNode({ env, platform, homeDir, fsOps, execRunner })
    : {
        found: false,
        usable: false,
        verified: false,
        path: '',
        version: '',
        sqliteOk: false,
        via: '',
        source: '',
        checkedCandidates: [],
      };

  return {
    minNodeVersion: MIN_NODE_VERSION,
    nodeVersion: String(nodeVersion || '').trim(),
    versionOk,
    sqliteOk,
    nodeReady,
    agyNode,
    ready: nodeReady || Boolean(agyNode.usable),
  };
}

/**
 * Inspect git metadata inside an existing repository directory (strictly read-only: no optional locks).
 */
export function inspectLocalGitRepo(repoDir, {
  env = process.env,
  platform = process.platform,
  gitBinary = 'git',
  execRunner = defaultExecRunner,
} = {}) {
  const empty = {
    isGitRepo: false,
    branch: '',
    detached: false,
    headSha: '',
    shortSha: '',
    isDirty: false,
    remoteUrl: '',
  };
  if (!gitBinary) return empty;
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  const topRes = execRunner(gitBinary, ['--no-optional-locks', 'rev-parse', '--show-toplevel'], { cwd: repoDir, env: gitEnv, timeout: 4000 });
  if (!topRes.ok || !isSameComparablePath(topRes.stdout.trim(), repoDir, { platform })) {
    return empty;
  }

  const branchRes = execRunner(gitBinary, ['--no-optional-locks', 'symbolic-ref', '--short', 'HEAD'], { cwd: repoDir, env: gitEnv, timeout: 4000 });
  const headRes = execRunner(gitBinary, ['--no-optional-locks', 'rev-parse', 'HEAD'], { cwd: repoDir, env: gitEnv, timeout: 4000 });
  const shortRes = execRunner(gitBinary, ['--no-optional-locks', 'rev-parse', '--short', 'HEAD'], { cwd: repoDir, env: gitEnv, timeout: 4000 });
  const statusRes = execRunner(gitBinary, ['--no-optional-locks', 'status', '--porcelain'], { cwd: repoDir, env: gitEnv, timeout: 4000 });
  const remoteRes = execRunner(gitBinary, ['--no-optional-locks', 'remote', 'get-url', 'origin'], { cwd: repoDir, env: gitEnv, timeout: 4000 });

  const dirtyLines = statusRes.ok
    ? statusRes.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0)
    : [];

  return {
    isGitRepo: true,
    branch: branchRes.ok ? branchRes.stdout.trim() : '',
    detached: !branchRes.ok,
    headSha: headRes.ok ? headRes.stdout.trim() : '',
    shortSha: shortRes.ok ? shortRes.stdout.trim() : '',
    isDirty: dirtyLines.length > 0,
    remoteUrl: remoteRes.ok ? remoteRes.stdout.trim() : '',
  };
}

/**
 * Classify target directory state safely without creating or deleting files.
 */
export function inspectTargetDir(targetDir, {
  env = process.env,
  platform = process.platform,
  gitBinary = '',
  fsOps = DEFAULT_FS_OPS,
  execRunner = defaultExecRunner,
} = {}) {
  const pathApi = getPathApi(platform);
  if (!fsOps.existsSync(targetDir)) {
    let brokenLink = false;
    try {
      fsOps.lstatSync(targetDir);
      brokenLink = true;
    } catch {
      brokenLink = false;
    }
    if (brokenLink) {
      return {
        state: 'not_a_directory',
        exists: true,
        isDirectory: false,
        isEmpty: false,
        plugin: null,
        git: inspectLocalGitRepo(targetDir, { gitBinary: '' }),
      };
    }
    return {
      state: 'absent',
      exists: false,
      isDirectory: false,
      isEmpty: true,
      plugin: null,
      git: inspectLocalGitRepo(targetDir, { gitBinary: '' }),
    };
  }

  let isDir = false;
  try {
    const lst = fsOps.lstatSync(targetDir);
    if (lst.isDirectory()) {
      isDir = true;
    } else if (lst.isSymbolicLink()) {
      isDir = fsOps.readdirSync(targetDir) !== null;
    }
  } catch {
    isDir = false;
  }

  if (!isDir) {
    return {
      state: 'not_a_directory',
      exists: true,
      isDirectory: false,
      isEmpty: false,
      plugin: null,
      git: inspectLocalGitRepo(targetDir, { gitBinary: '' }),
    };
  }

  let entries = [];
  try {
    entries = fsOps.readdirSync(targetDir);
  } catch {
    entries = [];
  }
  const isEmpty = entries.length === 0;
  if (isEmpty) {
    return {
      state: 'empty_dir',
      exists: true,
      isDirectory: true,
      isEmpty: true,
      plugin: null,
      git: inspectLocalGitRepo(targetDir, { gitBinary: '' }),
    };
  }

  const { manifest, manifestPath, corrupt } = readPluginManifestInfo(targetDir, { platform, fsOps });
  const manifestName = String(manifest?.name || '').trim().toLowerCase();
  const repoSlug = extractManifestRepoSlug(manifest);
  const dirNameLower = pathApi.basename(targetDir).toLowerCase();
  const hasAptManifest =
    Boolean(manifest) &&
    (KNOWN_APT_NAMES.has(manifestName) || repoSlug === CANONICAL_APT_REPO_SLUG);
  const gitMarkerExists = fsOps.existsSync(pathApi.join(targetDir, '.git'));
  const gitInfo = gitBinary
    ? inspectLocalGitRepo(targetDir, { env, platform, gitBinary, execRunner })
    : {
        isGitRepo: gitMarkerExists,
        branch: '',
        detached: false,
        headSha: '',
        shortSha: '',
        isDirty: false,
        remoteUrl: '',
      };

  if (hasAptManifest) {
    const pluginInfo = {
      name: String(manifest.name || '').trim(),
      displayName: String(manifest.displayName || manifest.name || 'APT').trim(),
      version: String(manifest.version || '').trim(),
      repository: String(manifest.repository?.url || manifest.repository || '').trim(),
      repoSlug,
      manifestPath,
    };
    return {
      state: gitInfo.isGitRepo ? 'apt_git' : 'apt_non_git',
      exists: true,
      isDirectory: true,
      isEmpty: false,
      plugin: pluginInfo,
      git: gitInfo,
    };
  }

  if (corrupt && KNOWN_APT_DIR_NAMES.has(dirNameLower)) {
    return {
      state: 'apt_broken',
      exists: true,
      isDirectory: true,
      isEmpty: false,
      plugin: {
        name: '',
        displayName: '',
        version: '',
        repository: '',
        repoSlug: '',
        manifestPath,
        corrupt: true,
      },
      git: gitInfo,
    };
  }

  return {
    state: 'non_apt_non_empty',
    exists: true,
    isDirectory: true,
    isEmpty: false,
    plugin: null,
    git: gitInfo,
  };
}

/**
 * Read updateChannel from <stateDir>/settings.json (or legacy settings) strictly read-only.
 */
export function readSettingsChannel(paths, fsOps = DEFAULT_FS_OPS) {
  const candidates = [paths.settingsPath, paths.legacySettingsPath].filter(Boolean);
  for (const cand of candidates) {
    if (!fsOps.existsSync(cand)) continue;
    try {
      const raw = fsOps.readFileSync(cand, 'utf8');
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      const rawChannel = String(parsed?.updateChannel || '').trim().toLowerCase();
      const updateChannel = rawChannel === 'stable' || rawChannel === 'dev' ? rawChannel : '';
      return {
        exists: true,
        settingsPath: cand,
        updateChannel: updateChannel || null,
        rawError: '',
      };
    } catch (err) {
      return {
        exists: true,
        settingsPath: cand,
        updateChannel: null,
        rawError: err?.message || 'Invalid JSON in settings.json',
      };
    }
  }
  return {
    exists: false,
    settingsPath: paths.settingsPath,
    updateChannel: null,
    rawError: '',
  };
}

export function detectUiLanguage({ explicitLang = '', env = process.env } = {}) {
  const cleanExplicit = String(explicitLang || '').trim().toLowerCase();
  if (cleanExplicit === 'en') return 'en';
  if (cleanExplicit === 'zh' || cleanExplicit === 'zh-cn' || cleanExplicit === 'zh-tw') return 'zh';

  const envLocale = String(env?.APT_LANG || env?.LC_ALL || env?.LC_MESSAGES || env?.LANG || '').trim();
  if (envLocale) {
    return /^zh(?:[-_.]|$)/i.test(envLocale) ? 'zh' : 'en';
  }
  try {
    const sysLocale = Intl.DateTimeFormat().resolvedOptions().locale || '';
    if (/^zh(?:[-_]|$)/i.test(sysLocale)) return 'zh';
  } catch {
    // Fallback to English when locale API is unavailable
  }
  return 'en';
}

function normalizeLangOption(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'en') return 'en';
  if (clean === 'zh' || clean === 'zh-cn' || clean === 'zh-tw') return 'zh';
  return '';
}

function normalizeChannelOption(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'stable' || clean === 'dev') return clean;
  return '';
}

/**
 * Parse and strictly validate CLI arguments.
 */
export function parseCliArgs(argv = []) {
  const tokens = Array.isArray(argv) ? argv.map((v) => String(v)) : [];
  let command = '';
  let channel = 'stable';
  let channelProvided = false;
  let dryRun = false;
  let json = tokens.includes('--json');
  let dir = '';
  let lang = '';
  let help = false;
  let version = false;

  const takeValue = (idx, inlineVal, flagName) => {
    if (inlineVal !== null) {
      return { value: inlineVal, nextIdx: idx };
    }
    if (idx + 1 >= tokens.length) {
      return { error: `Option "${flagName}" requires a value.` };
    }
    return { value: tokens[idx + 1], nextIdx: idx + 1 };
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--') {
      return { ok: false, errorCode: 'INVALID_OPTION', error: 'Unexpected "--" separator.' };
    }
    if (tok === '-h' || tok === '--help') {
      help = true;
      continue;
    }
    if (tok === '-v' || tok === '--version') {
      version = true;
      continue;
    }
    if (tok === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (tok === '--json') {
      json = true;
      continue;
    }
    if (tok === '--channel' || tok.startsWith('--channel=')) {
      const inline = tok.includes('=') ? tok.slice('--channel='.length) : null;
      const got = takeValue(i, inline, '--channel');
      if (got.error) return { ok: false, errorCode: 'MISSING_OPTION_VALUE', error: got.error, json };
      const norm = normalizeChannelOption(got.value);
      if (!norm) {
        return {
          ok: false,
          errorCode: 'INVALID_CHANNEL',
          error: `Invalid "--channel" value "${got.value}". Expected "stable" or "dev".`,
          json,
        };
      }
      channel = norm;
      channelProvided = true;
      i = got.nextIdx;
      continue;
    }
    if (tok === '--dir' || tok.startsWith('--dir=')) {
      const inline = tok.includes('=') ? tok.slice('--dir='.length) : null;
      const got = takeValue(i, inline, '--dir');
      if (got.error) return { ok: false, errorCode: 'MISSING_OPTION_VALUE', error: got.error, json };
      const safe = validateSafePathOption(got.value);
      if (!safe.ok) {
        return { ok: false, errorCode: 'INVALID_DIR', error: safe.error, json };
      }
      dir = safe.value;
      i = got.nextIdx;
      continue;
    }
    if (tok === '--lang' || tok.startsWith('--lang=')) {
      const inline = tok.includes('=') ? tok.slice('--lang='.length) : null;
      const got = takeValue(i, inline, '--lang');
      if (got.error) return { ok: false, errorCode: 'MISSING_OPTION_VALUE', error: got.error, json };
      const normLang = normalizeLangOption(got.value);
      if (!normLang) {
        return {
          ok: false,
          errorCode: 'INVALID_LANG',
          error: `Invalid "--lang" value "${got.value}". Expected "en" or "zh".`,
          json,
        };
      }
      lang = normLang;
      i = got.nextIdx;
      continue;
    }
    if (tok.startsWith('-')) {
      return {
        ok: false,
        errorCode: 'UNKNOWN_OPTION',
        error: `Unknown option "${tok}". Run with --help to see supported options.`,
        json,
      };
    }

    if (!command) {
      if (!COMMANDS.has(tok)) {
        return {
          ok: false,
          errorCode: 'UNKNOWN_COMMAND',
          error: `Unknown command "${tok}". Expected "install", "doctor", or "status".`,
          json,
        };
      }
      command = tok;
    } else {
      return {
        ok: false,
        errorCode: 'UNEXPECTED_ARGUMENT',
        error: `Unexpected extra argument "${tok}".`,
        json,
      };
    }
  }

  return {
    ok: true,
    command: command || 'install',
    channel,
    channelProvided,
    dryRun,
    json,
    dir,
    lang,
    help,
    version,
  };
}

function formatDualConflictLines(guard, lang) {
  const lines = [];
  if (lang === 'zh') {
    lines.push('检测到多个 APT / 旧版 project-threads 安装目录（已跳过自动删除，请手动安全清理多余目录）：');
  } else {
    lines.push('Detected multiple APT / legacy project-threads plugin directories (never auto-deleted; please remove the unwanted copy manually):');
  }
  for (const item of guard.installs) {
    const enabledLabel =
      item.enabled === true ? (lang === 'zh' ? '已启用' : 'enabled') : item.enabled === false ? (lang === 'zh' ? '已禁用' : 'disabled') : lang === 'zh' ? '未知状态' : 'unknown';
    const ver = item.version ? `v${item.version}` : 'unknown';
    lines.push(`  - [${item.dirName}] ${item.dirPath} (${item.manifestName || 'unknown'} ${ver}, ${enabledLabel})`);
    if (item.removeCommand) {
      lines.push(`    ${item.removeCommand}`);
    }
  }
  return lines;
}

function buildInstallGuideLines(pkgMeta, lang) {
  if (lang === 'zh') {
    return [
      '接下来请按 3 步启用 APT：',
      '  1. 在 Antigravity 2.0 中确认启用 "APT" 插件（必要时重载窗口）',
      '  2. 在主对话中输入 /coord 初始化项目总控协调器',
      '  3. 点击对话窗口右上角 "+" 按钮打开 APT 右侧实时看板',
      `提示：随时可运行 npx ${pkgMeta.name} status 或 doctor 查看插件状态。`,
    ];
  }
  return [
    'Next 3 steps to activate APT:',
    '  1. Enable the "APT" plugin in Antigravity 2.0 (reload window if needed)',
    '  2. Run /coord in your main conversation to initialize the Coordinator',
    '  3. Click the "+" button in the top-right title bar to open the APT live board',
    `Tip: run npx ${pkgMeta.name} status or doctor anytime for diagnostics.`,
  ];
}

function formatHelpText(pkgMeta, lang) {
  const binCmd = `npx ${pkgMeta.name}`;
  if (lang === 'zh') {
    return [
      `${pkgMeta.name} v${pkgMeta.version} - APT (Antigravity Project Threads) 零依赖引导安装与诊断 CLI`,
      '',
      '用法:',
      `  ${binCmd} [install] [--channel stable|dev] [--dry-run] [--dir <path>] [--json] [--lang en|zh]`,
      `  ${binCmd} doctor [--dir <path>] [--json] [--lang en|zh]`,
      `  ${binCmd} status [--dir <path>] [--json] [--lang en|zh]`,
      '',
      '命令:',
      '  install    全新克隆安装 APT（默认动作；已安装或存在冲突时绝不覆盖）',
      '  doctor     体检 git、Node >= 22.13.0 / agy-node、插件目录及双装冲突',
      '  status     只读查看当前版本、Git 分支/短提交、更新渠道与双装摘要',
      '',
      '选项:',
      '  --channel <stable|dev>   选择跟踪渠道：stable -> main（默认），dev -> dev',
      '  --dry-run                仅预览 git clone 计划与目录检查，不写入磁盘',
      '  --dir <path>             覆盖目标插件目录（默认 ~/.gemini/config/plugins/apt）',
      '  --json                   输出结构化 JSON',
      '  --lang <en|zh>           指定输出语言',
      '  -h, --help               显示帮助信息',
      '  -v, --version            显示 CLI 版本号',
      '',
      '说明: 安装器 CLI 本身可在 Node >= 18 下运行；APT 主插件运行时需要 Node >= 22.13.0 或 Antigravity 2.0 内置 agy-node。',
    ].join('\n');
  }
  return [
    `${pkgMeta.name} v${pkgMeta.version} - Zero-dependency installer and diagnostics CLI for APT (Antigravity Project Threads)`,
    '',
    'Usage:',
    `  ${binCmd} [install] [--channel stable|dev] [--dry-run] [--dir <path>] [--json] [--lang en|zh]`,
    `  ${binCmd} doctor [--dir <path>] [--json] [--lang en|zh]`,
    `  ${binCmd} status [--dir <path>] [--json] [--lang en|zh]`,
    '',
    'Commands:',
    '  install    Clone APT into the plugin directory (default action; never overwrites existing installs)',
    '  doctor     Check git, Node >= 22.13.0 / agy-node, plugin directory integrity, and dual-install conflicts',
    '  status     Read-only inspection of installed version, Git branch/SHA, update channel, and conflict state',
    '',
    'Options:',
    '  --channel <stable|dev>   Release channel: stable -> main (default), dev -> dev',
    '  --dry-run                Print planned git clone command and checks without modifying disk',
    '  --dir <path>             Override target plugin directory (default ~/.gemini/config/plugins/apt)',
    '  --json                   Emit machine-readable JSON output',
    '  --lang <en|zh>           Force output language',
    '  -h, --help               Show this help message',
    '  -v, --version            Show CLI version',
    '',
    'Note: This CLI runs on Node >= 18; the APT plugin itself requires Node >= 22.13.0 or Antigravity 2.0 bundled agy-node.',
  ].join('\n');
}

function validateRepoUrl(repoUrl) {
  const clean = String(repoUrl || '').trim();
  if (!clean || hasControlChars(clean) || clean.startsWith('-')) {
    return { ok: false, error: 'Invalid repository URL.' };
  }
  return { ok: true, value: clean };
}

function executeInstall(opts, ctx) {
  const { paths, guard, git, runtime, pkgMeta, lang, fsOps, execRunner, repoUrl } = ctx;
  const branch = CHANNEL_TO_BRANCH[opts.channel];
  const repoCheck = validateRepoUrl(repoUrl);
  if (!repoCheck.ok) {
    return {
      exitCode: 1,
      payload: { ok: false, command: 'install', errorCode: 'INVALID_REPO_URL', error: repoCheck.error },
      lines: [repoCheck.error],
    };
  }

  const targetInspection = inspectTargetDir(paths.targetDir, {
    env: ctx.env,
    platform: ctx.platform,
    gitBinary: git.available ? git.binary : '',
    fsOps,
    execRunner,
  });

  // 1. Check blocking conflicts (never delete or overwrite anything)
  const pathApiContainment = getPathApi(ctx.platform);
  const tryRealpath = (p) => {
    try {
      return fsOps.existsSync(p) ? fsOps.realpathSync(p) : p;
    } catch {
      return p;
    }
  };
  let resolvedTargetForContainment = paths.targetDir;
  const targetParent = pathApiContainment.dirname(paths.targetDir);
  if (fsOps.existsSync(targetParent)) {
    resolvedTargetForContainment = pathApiContainment.join(
      tryRealpath(targetParent),
      pathApiContainment.basename(paths.targetDir),
    );
  }
  const pluginsDirReal = tryRealpath(paths.pluginsDir);
  const targetInsidePluginsDir =
    isPathEqualOrUnder(paths.pluginsDir, paths.targetDir, ctx.platform) ||
    isPathEqualOrUnder(paths.pluginsDir, resolvedTargetForContainment, ctx.platform) ||
    isPathEqualOrUnder(pluginsDirReal, paths.targetDir, ctx.platform) ||
    isPathEqualOrUnder(pluginsDirReal, resolvedTargetForContainment, ctx.platform);
  if (
    targetInsidePluginsDir &&
    (isSameComparablePath(paths.targetDir, paths.pluginsDir, { platform: ctx.platform }) ||
      isSameComparablePath(resolvedTargetForContainment, pluginsDirReal, { platform: ctx.platform }))
  ) {
    const errMsg =
      lang === 'zh'
        ? `目标路径不能直接设为插件容器根目录：${paths.pluginsDir}`
        : `Target path cannot be the plugins container root itself: ${paths.pluginsDir}`;
    return {
      exitCode: 1,
      payload: {
        ok: false,
        command: 'install',
        dryRun: opts.dryRun,
        channel: opts.channel,
        branch,
        errorCode: 'TARGET_CONFLICT',
        error: errMsg,
        paths,
        guard,
        target: targetInspection,
        git,
        runtime,
      },
      lines: [errMsg],
    };
  }

  if (guard.status === 'dual_install' && (!paths.customTargetDir || targetInsidePluginsDir)) {
    const errMsg =
      lang === 'zh'
        ? '检测到双装冲突，已中止安装以避免破坏现有配置。'
        : 'Dual-install conflict detected; aborting install without modifying existing directories.';
    return {
      exitCode: 1,
      payload: {
        ok: false,
        command: 'install',
        dryRun: opts.dryRun,
        channel: opts.channel,
        branch,
        errorCode: 'DUAL_INSTALL_CONFLICT',
        error: errMsg,
        paths,
        guard,
        target: targetInspection,
        git,
        runtime,
      },
      lines: [errMsg, ...formatDualConflictLines(guard, lang)],
    };
  }

  if (targetInspection.state === 'apt_git' || targetInspection.state === 'apt_non_git') {
    const verLabel = targetInspection.plugin?.version ? `v${targetInspection.plugin.version}` : 'unknown';
    const errMsg =
      lang === 'zh'
        ? `目标目录已安装 APT (${verLabel})：${paths.targetDir}。CLI 不会覆盖现有安装，请直接在 APT 设置页使用内置热更新器，或运行 status 查看详情。`
        : `APT (${verLabel}) is already installed at ${paths.targetDir}. Existing installations are never overwritten; use the built-in updater in APT Settings or run "status".`;
    return {
      exitCode: 1,
      payload: {
        ok: false,
        command: 'install',
        dryRun: opts.dryRun,
        channel: opts.channel,
        branch,
        errorCode: 'ALREADY_INSTALLED',
        error: errMsg,
        paths,
        guard,
        target: targetInspection,
        git,
        runtime,
      },
      lines: [errMsg],
    };
  }

  if (
    targetInspection.state === 'non_apt_non_empty' ||
    targetInspection.state === 'not_a_directory' ||
    targetInspection.state === 'apt_broken'
  ) {
    const errMsg =
      lang === 'zh'
        ? `目标路径已存在且不可覆盖（状态: ${targetInspection.state}）：${paths.targetDir}`
        : `Target path exists and cannot be overwritten (state: ${targetInspection.state}): ${paths.targetDir}`;
    return {
      exitCode: 1,
      payload: {
        ok: false,
        command: 'install',
        dryRun: opts.dryRun,
        channel: opts.channel,
        branch,
        errorCode: 'TARGET_CONFLICT',
        error: errMsg,
        paths,
        guard,
        target: targetInspection,
        git,
        runtime,
      },
      lines: [errMsg],
    };
  }

  // Never allow creating a second APT/legacy instance inside pluginsDir when one already exists
  const otherInstalls = guard.installs.filter(
    (item) =>
      !isSameComparablePath(item.dirPath, paths.targetDir, { platform: ctx.platform }) &&
      !isSameComparablePath(item.realPath, resolvedTargetForContainment, { platform: ctx.platform }),
  );
  if (targetInsidePluginsDir && otherInstalls.length > 0) {
    const existingEntry =
      otherInstalls.find((item) => item.dirName.toLowerCase() === 'apt') || otherInstalls[0];
    const isLegacyExisting =
      existingEntry.dirName.toLowerCase() === 'project-threads' ||
      guard.status === 'legacy_dir_inplace' ||
      guard.legacyOldInstall;
    const errorCode = isLegacyExisting ? 'LEGACY_INSTALL_EXISTS' : 'ALREADY_INSTALLED';
    const errMsg = isLegacyExisting
      ? lang === 'zh'
        ? `检测到旧版目录 ${existingEntry.dirPath}，为防止在 ${paths.pluginsDir} 内产生双装冲突，已中止向 ${paths.targetDir} 安装。请先在旧目录内更新或按以下安全命令手动移除后再重装：\n  ${existingEntry.removeCommand || ''}`
        : `Legacy plugin directory exists at ${existingEntry.dirPath}. Aborting install into ${paths.targetDir} to avoid creating a dual install inside ${paths.pluginsDir}. Update in place or remove the legacy directory manually first:\n  ${existingEntry.removeCommand || ''}`
      : lang === 'zh'
        ? `插件目录 ${paths.pluginsDir} 内已存在 APT 实例（${existingEntry.dirPath}），为防止产生双装冲突，已中止向 ${paths.targetDir} 安装。请使用 APT 内置更新器或先手动移除现有副本：\n  ${existingEntry.removeCommand || ''}`
        : `An existing APT installation is already present under ${paths.pluginsDir} (${existingEntry.dirPath}). Aborting install into ${paths.targetDir} to prevent dual-install conflicts. Use the built-in updater or manually remove the existing copy first:\n  ${existingEntry.removeCommand || ''}`;
    return {
      exitCode: 1,
      payload: {
        ok: false,
        command: 'install',
        dryRun: opts.dryRun,
        channel: opts.channel,
        branch,
        errorCode,
        error: errMsg,
        paths,
        guard,
        target: targetInspection,
        git,
        runtime,
      },
      lines: [errMsg],
    };
  }

  const cloneArgs = ['clone', '--branch', branch, '--', repoCheck.value, paths.targetDir];
  const cloneCmdDisplay = `${git.binary || 'git'} ${cloneArgs.join(' ')}`;
  const plan = {
    action: 'git_clone',
    command: git.binary || 'git',
    args: cloneArgs,
    commandLine: cloneCmdDisplay,
    channel: opts.channel,
    branch,
    repoUrl: repoCheck.value,
    targetDir: paths.targetDir,
  };

  if (opts.dryRun) {
    const lines = [];
    if (lang === 'zh') {
      lines.push(`[dry-run] 计划安装 APT (${opts.channel} 渠道 -> 分支 ${branch})`);
      lines.push(`  目标目录: ${paths.targetDir}`);
      lines.push(`  克隆命令: ${cloneCmdDisplay}`);
      if (!git.available) {
        lines.push('  警告: 当前未检测到可用 git，实际安装前请先安装 Git。');
      } else if (!git.inPath && git.detectedFallbackPath) {
        lines.push(`  提示: PATH 中未找到 git，将使用探测到的 ${git.detectedFallbackPath}`);
      }
      if (!runtime.nodeReady) {
        if (runtime.agyNode.usable) {
          lines.push(`  提示: 当前 Node (${runtime.nodeVersion}) 低于 ${MIN_NODE_VERSION}，但已探测到内置 agy-node 兜底 (${runtime.agyNode.path})`);
        } else {
          lines.push(`  警告: 当前 Node (${runtime.nodeVersion}) 低于 ${MIN_NODE_VERSION} 且未检测到内置 agy-node，建议升级 Node 或安装 Antigravity 2.0。`);
        }
      }
    } else {
      lines.push(`[dry-run] Planned APT install (channel: ${opts.channel} -> branch: ${branch})`);
      lines.push(`  Target directory: ${paths.targetDir}`);
      lines.push(`  Planned command : ${cloneCmdDisplay}`);
      if (!git.available) {
        lines.push('  Warning: git was not detected in PATH; install Git before running install.');
      } else if (!git.inPath && git.detectedFallbackPath) {
        lines.push(`  Note: git is not in PATH; detected fallback at ${git.detectedFallbackPath}`);
      }
      if (!runtime.nodeReady) {
        if (runtime.agyNode.usable) {
          lines.push(`  Note: current Node (${runtime.nodeVersion}) is below ${MIN_NODE_VERSION}, but bundled agy-node was found at ${runtime.agyNode.path}`);
        } else {
          lines.push(`  Warning: current Node (${runtime.nodeVersion}) is below ${MIN_NODE_VERSION} and no agy-node was found; upgrade Node or install Antigravity 2.0.`);
        }
      }
    }
    return {
      exitCode: 0,
      payload: {
        ok: true,
        command: 'install',
        dryRun: true,
        channel: opts.channel,
        branch,
        plan,
        paths,
        guard,
        target: targetInspection,
        git,
        runtime,
      },
      lines,
    };
  }

  if (!git.available) {
    const hintText =
      git.hintDirs.length > 0
        ? ` (${git.hintDirs.join(', ')})`
        : '';
    const errMsg =
      lang === 'zh'
        ? `未检测到可用的 git 命令，无法克隆 APT 仓库。请先安装 Git 并确保其位于 PATH 中${hintText}。`
        : `git is required to install APT but was not found. Please install Git and add it to PATH${hintText}.`;
    return {
      exitCode: 1,
      payload: {
        ok: false,
        command: 'install',
        dryRun: false,
        channel: opts.channel,
        branch,
        errorCode: 'GIT_NOT_FOUND',
        error: errMsg,
        plan,
        paths,
        guard,
        target: targetInspection,
        git,
        runtime,
      },
      lines: [errMsg],
    };
  }

  const pathApi = getPathApi(ctx.platform);
  const parentDir = pathApi.dirname(paths.targetDir);
  try {
    fsOps.mkdirSync(parentDir, { recursive: true });
  } catch (err) {
    const detail = err?.message || String(err || 'mkdir failed');
    const errMsg =
      lang === 'zh'
        ? `无法创建安装父目录 ${parentDir}：${detail}`
        : `Failed to create parent directory ${parentDir}: ${detail}`;
    return {
      exitCode: 1,
      payload: {
        ok: false,
        command: 'install',
        dryRun: false,
        channel: opts.channel,
        branch,
        errorCode: 'MKDIR_FAILED',
        error: errMsg,
        cause: err?.code || detail,
        plan,
        paths,
        guard,
        target: targetInspection,
        git,
        runtime,
      },
      lines: [errMsg],
    };
  }

  const cloneRes = execRunner(git.binary, cloneArgs, {
    env: { ...ctx.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: 120_000,
  });

  if (!cloneRes.ok) {
    const errMsg =
      lang === 'zh'
        ? `git clone 执行失败：${cloneRes.error}`
        : `git clone failed: ${cloneRes.error}`;
    return {
      exitCode: 1,
      payload: {
        ok: false,
        command: 'install',
        dryRun: false,
        channel: opts.channel,
        branch,
        errorCode: 'GIT_CLONE_FAILED',
        error: errMsg,
        plan,
        cloneError: cloneRes.error,
        paths,
        guard,
        git,
        runtime,
      },
      lines: [errMsg],
    };
  }

  const installedInspection = inspectTargetDir(paths.targetDir, {
    env: ctx.env,
    platform: ctx.platform,
    gitBinary: git.binary,
    fsOps,
    execRunner,
  });

  const installedVersion = installedInspection.plugin?.version || '';
  const installedSha = installedInspection.git?.shortSha || '';
  const lines = [];
  if (lang === 'zh') {
    lines.push(
      `APT 安装完成！${installedVersion ? `版本 v${installedVersion}` : ''}（渠道: ${opts.channel}，分支: ${branch}${installedSha ? `，提交: ${installedSha}` : ''}）`,
    );
    lines.push(`安装目录: ${paths.targetDir}`);
    if (!git.inPath && git.detectedFallbackPath) {
      lines.push(`提示: PATH 中未找到 git，建议将 ${pathApi.dirname(git.detectedFallbackPath)} 加入系统 PATH，以便内置热更新器正常工作。`);
    }
    if (!runtime.nodeReady) {
      if (runtime.agyNode.usable) {
        lines.push(`运行时提示: 当前系统 Node (${runtime.nodeVersion}) 低于 ${MIN_NODE_VERSION}，APT 将自动使用内置 agy-node 兜底 (${runtime.agyNode.path})。`);
      } else {
        lines.push(`警告: 当前 Node (${runtime.nodeVersion}) 低于 ${MIN_NODE_VERSION} 且未探测到 agy-node，请升级 Node.js >= ${MIN_NODE_VERSION} 或确认 Antigravity 2.0 已就绪。`);
      }
    }
  } else {
    lines.push(
      `APT installed successfully! ${installedVersion ? `v${installedVersion} ` : ''}(channel: ${opts.channel}, branch: ${branch}${installedSha ? `, sha: ${installedSha}` : ''})`,
    );
    lines.push(`Location: ${paths.targetDir}`);
    if (!git.inPath && git.detectedFallbackPath) {
      lines.push(`Note: git was not in PATH; consider adding ${pathApi.dirname(git.detectedFallbackPath)} to PATH for the built-in updater.`);
    }
    if (!runtime.nodeReady) {
      if (runtime.agyNode.usable) {
        lines.push(`Runtime note: system Node (${runtime.nodeVersion}) is below ${MIN_NODE_VERSION}; APT can use bundled agy-node (${runtime.agyNode.path}).`);
      } else {
        lines.push(`Warning: system Node (${runtime.nodeVersion}) is below ${MIN_NODE_VERSION} and no agy-node was detected; upgrade Node.js >= ${MIN_NODE_VERSION} or install Antigravity 2.0.`);
      }
    }
  }
  lines.push('', ...buildInstallGuideLines(pkgMeta, lang));

  return {
    exitCode: 0,
    payload: {
      ok: true,
      command: 'install',
      dryRun: false,
      channel: opts.channel,
      branch,
      plan,
      installed: installedInspection,
      paths,
      guard,
      git,
      runtime,
    },
    lines,
  };
}

function executeDoctor(opts, ctx) {
  const { paths, guard, git, runtime, pkgMeta, lang, fsOps, execRunner } = ctx;
  const targetInspection = inspectTargetDir(paths.targetDir, {
    env: ctx.env,
    platform: ctx.platform,
    gitBinary: git.available ? git.binary : '',
    fsOps,
    execRunner,
  });

  const checks = [];

  // 1. Git check
  if (git.available && git.inPath) {
    checks.push({
      id: 'git',
      status: 'pass',
      blocking: false,
      summary: lang === 'zh' ? `Git 可用 (${git.version})` : `Git available (${git.version})`,
    });
  } else if (git.available && !git.inPath) {
    checks.push({
      id: 'git',
      status: 'warn',
      blocking: false,
      summary:
        lang === 'zh'
          ? `未在 PATH 中找到 git，但在 ${git.detectedFallbackPath} 探测到 Git for Windows (${git.version})，建议将其加入 PATH`
          : `git not in PATH, but Git for Windows (${git.version}) was found at ${git.detectedFallbackPath}; add it to PATH`,
    });
  } else {
    checks.push({
      id: 'git',
      status: 'fail',
      blocking: true,
      summary:
        lang === 'zh'
          ? `未找到 git（Windows 常见路径如 ${git.hintDirs.join(', ') || 'C:\\Program Files\\Git\\mingw64\\bin'}）。请安装 Git 并加入 PATH。`
          : `git not found (common Windows locations: ${git.hintDirs.join(', ') || 'C:\\Program Files\\Git\\mingw64\\bin'}). Install Git and add it to PATH.`,
    });
  }

  // 2. Node.js & agy-node runtime check
  if (runtime.nodeReady) {
    checks.push({
      id: 'runtime',
      status: 'pass',
      blocking: false,
      summary:
        lang === 'zh'
          ? `Node.js v${runtime.nodeVersion} 满足 >= ${MIN_NODE_VERSION} 且支持原生 node:sqlite`
          : `Node.js v${runtime.nodeVersion} meets >= ${MIN_NODE_VERSION} with native node:sqlite`,
    });
  } else if (runtime.agyNode.usable) {
    const verPart = runtime.agyNode.version ? ` v${runtime.agyNode.version}` : '';
    checks.push({
      id: 'runtime',
      status: 'warn',
      blocking: false,
      summary:
        lang === 'zh'
          ? `当前 Node.js v${runtime.nodeVersion} 低于 ${MIN_NODE_VERSION}，但已探测到 Antigravity 内置 agy-node 兜底 (${runtime.agyNode.path}${verPart})`
          : `System Node.js v${runtime.nodeVersion} is below ${MIN_NODE_VERSION}, but Antigravity bundled agy-node fallback was found (${runtime.agyNode.path}${verPart})`,
    });
  } else {
    checks.push({
      id: 'runtime',
      status: 'fail',
      blocking: true,
      summary:
        lang === 'zh'
          ? `当前 Node.js v${runtime.nodeVersion} 低于 ${MIN_NODE_VERSION}（或缺少原生 node:sqlite），且未找到可用的 Antigravity 内置 agy-node。请升级 Node.js >= ${MIN_NODE_VERSION}（推荐 24 LTS）或安装 Antigravity 2.0 / 设置 ANTIGRAVITY_AGY_NODE。`
          : `System Node.js v${runtime.nodeVersion} is below ${MIN_NODE_VERSION} (or lacks node:sqlite) and no bundled agy-node was found. Upgrade Node.js >= ${MIN_NODE_VERSION} (24 LTS recommended) or install Antigravity 2.0 / set ANTIGRAVITY_AGY_NODE.`,
    });
  }

  // 3. Plugin directory & manifest / git integrity
  if (targetInspection.state === 'apt_git') {
    const verLabel = targetInspection.plugin?.version ? `v${targetInspection.plugin.version}` : 'unknown';
    checks.push({
      id: 'plugin_dir',
      status: 'pass',
      blocking: false,
      summary:
        lang === 'zh'
          ? `插件目录健康（${verLabel}，Git 仓库：${paths.targetDir}）`
          : `Plugin directory healthy (${verLabel}, Git repo at ${paths.targetDir})`,
    });
  } else if (targetInspection.state === 'apt_non_git') {
    const verLabel = targetInspection.plugin?.version ? `v${targetInspection.plugin.version}` : 'unknown';
    checks.push({
      id: 'plugin_dir',
      status: 'warn',
      blocking: false,
      summary:
        lang === 'zh'
          ? `插件目录存在 (${verLabel}) 但缺少独立 .git 仓库，内置双渠道更新器将不可用：${paths.targetDir}`
          : `Plugin directory exists (${verLabel}) without an independent .git repo; built-in updater requires Git clone: ${paths.targetDir}`,
    });
  } else if (targetInspection.state === 'apt_broken') {
    checks.push({
      id: 'plugin_dir',
      status: 'fail',
      blocking: true,
      summary:
        lang === 'zh'
          ? `插件目录损坏（plugin.json 无效或缺失）：${paths.targetDir}`
          : `Plugin directory appears corrupted (missing or invalid plugin.json): ${paths.targetDir}`,
    });
  } else if (targetInspection.state === 'non_apt_non_empty' || targetInspection.state === 'not_a_directory') {
    checks.push({
      id: 'plugin_dir',
      status: 'fail',
      blocking: true,
      summary:
        lang === 'zh'
          ? `目标路径存在非 APT 内容冲突（${targetInspection.state}）：${paths.targetDir}`
          : `Target path contains non-APT content (${targetInspection.state}): ${paths.targetDir}`,
    });
  } else if (guard.status === 'legacy_dir_inplace') {
    const legacyEntry = guard.primary;
    checks.push({
      id: 'plugin_dir',
      status: 'warn',
      blocking: false,
      summary:
        lang === 'zh'
          ? `检测到旧版目录名原地升级（${legacyEntry.dirPath}，v${legacyEntry.version || 'unknown'}）；可正常使用，也可手动迁移至 ${paths.canonicalPluginDir}`
          : `Legacy directory in-place install detected (${legacyEntry.dirPath}, v${legacyEntry.version || 'unknown'}); works normally or can be manually migrated to ${paths.canonicalPluginDir}`,
    });
  } else {
    checks.push({
      id: 'plugin_dir',
      status: 'info',
      blocking: false,
      summary:
        lang === 'zh'
          ? `目标目录尚未安装 APT：${paths.targetDir}（可执行 npx ${pkgMeta.name} install 安装）`
          : `APT is not installed yet at ${paths.targetDir} (run "npx ${pkgMeta.name} install" to install)`,
    });
  }

  // 4. Dual-install conflict check
  if (guard.status === 'dual_install') {
    checks.push({
      id: 'install_guard',
      status: 'fail',
      blocking: true,
      summary:
        lang === 'zh'
          ? `检测到 ${guard.installs.length} 个独立 APT/旧版插件目录（双装冲突 ${guard.severity}），请手动清理多余目录`
          : `Detected ${guard.installs.length} separate APT/legacy plugin installs (dual_install, severity: ${guard.severity}); remove duplicate manually`,
    });
  } else if (guard.status === 'legacy_dir_inplace') {
    checks.push({
      id: 'install_guard',
      status: 'pass',
      blocking: false,
      summary:
        lang === 'zh'
          ? '无双装冲突（legacy_dir_inplace 单实例）'
          : 'No dual-install conflict (single legacy_dir_inplace instance)',
    });
  } else {
    checks.push({
      id: 'install_guard',
      status: 'pass',
      blocking: false,
      summary: lang === 'zh' ? '无双装冲突（clean）' : 'No dual-install conflict (clean)',
    });
  }

  const hasBlocking = checks.some((c) => c.blocking);
  const ok = !hasBlocking;
  const lines = [];
  if (lang === 'zh') {
    lines.push(`APT Doctor 诊断结果：${ok ? '通过' : '发现阻断问题'}`);
  } else {
    lines.push(`APT Doctor summary: ${ok ? 'HEALTHY' : 'BLOCKED'}`);
  }
  for (const check of checks) {
    const tag = check.status.toUpperCase();
    lines.push(`  [${tag}] ${check.id}: ${check.summary}`);
  }
  if (guard.status === 'dual_install') {
    lines.push('', ...formatDualConflictLines(guard, lang));
  }

  return {
    exitCode: ok ? 0 : 1,
    payload: {
      ok,
      command: 'doctor',
      checks,
      paths,
      git,
      runtime,
      target: targetInspection,
      guard,
    },
    lines,
  };
}

function executeStatus(opts, ctx) {
  const { paths, guard, git, runtime, lang, fsOps, execRunner } = ctx;
  const targetInspection = inspectTargetDir(paths.targetDir, {
    env: ctx.env,
    platform: ctx.platform,
    gitBinary: git.available ? git.binary : '',
    fsOps,
    execRunner,
  });

  let effectiveInspection = targetInspection;
  let effectiveLocation = paths.targetDir;

  if (
    !paths.customTargetDir &&
    (targetInspection.state === 'absent' || targetInspection.state === 'empty_dir') &&
    guard.installs.length > 0
  ) {
    const primary = guard.primary || guard.installs[0];
    effectiveLocation = primary.dirPath;
    effectiveInspection = inspectTargetDir(primary.dirPath, {
      env: ctx.env,
      platform: ctx.platform,
      gitBinary: git.available ? git.binary : '',
      fsOps,
      execRunner,
    });
  }

  const settings = readSettingsChannel(paths, fsOps);
  const installed =
    effectiveInspection.state === 'apt_git' ||
    effectiveInspection.state === 'apt_non_git';

  let channel = settings.updateChannel || '';
  let channelSource = channel ? 'settings' : '';
  if (!channel && effectiveInspection.git?.isGitRepo && effectiveInspection.git.branch) {
    channel = effectiveInspection.git.branch === 'dev' ? 'dev' : 'stable';
    channelSource = 'git_branch';
  }
  if (!channel) {
    channel = 'stable';
    channelSource = 'default';
  }

  const plugin = effectiveInspection.plugin || {
    name: '',
    displayName: '',
    version: '',
    repository: '',
    repoSlug: '',
    manifestPath: '',
  };

  const lines = [];
  if (lang === 'zh') {
    lines.push(`APT 状态摘要 (${installed ? '已安装' : '未安装'})`);
    lines.push(`  插件目录: ${effectiveLocation}`);
    lines.push(`  目录状态: ${effectiveInspection.state}`);
    if (installed) {
      lines.push(`  插件标识: ${plugin.name || '-'} (v${plugin.version || 'unknown'})`);
    }
    if (effectiveInspection.git?.isGitRepo) {
      lines.push(
        `  Git 状态: 分支 ${effectiveInspection.git.branch || '(detached)'} | 短哈希 ${effectiveInspection.git.shortSha || '-'}${effectiveInspection.git.isDirty ? ' | 有未提交改动' : ''}`,
      );
    } else {
      lines.push('  Git 状态: 非 Git 安装');
    }
    lines.push(`  更新渠道: ${channel} (来源: ${channelSource}${settings.rawError ? `, settings 读取异常: ${settings.rawError}` : ''})`);
    lines.push(`  双装检查: ${guard.status}${guard.hasConflict ? ` (${guard.installs.length} 个目录冲突)` : ''}`);
  } else {
    lines.push(`APT Status (${installed ? 'installed' : 'not installed'})`);
    lines.push(`  Install path: ${effectiveLocation}`);
    lines.push(`  Target state: ${effectiveInspection.state}`);
    if (installed) {
      lines.push(`  Plugin      : ${plugin.name || '-'} (v${plugin.version || 'unknown'})`);
    }
    if (effectiveInspection.git?.isGitRepo) {
      lines.push(
        `  Git         : branch ${effectiveInspection.git.branch || '(detached)'} | sha ${effectiveInspection.git.shortSha || '-'}${effectiveInspection.git.isDirty ? ' | dirty' : ''}`,
      );
    } else {
      lines.push('  Git         : non-git install');
    }
    lines.push(`  Channel     : ${channel} (source: ${channelSource}${settings.rawError ? `, settings error: ${settings.rawError}` : ''})`);
    lines.push(`  InstallGuard: ${guard.status}${guard.hasConflict ? ` (${guard.installs.length} directories)` : ''}`);
  }
  if (guard.status === 'dual_install') {
    lines.push('', ...formatDualConflictLines(guard, lang));
  }

  return {
    exitCode: 0,
    payload: {
      ok: true,
      command: 'status',
      installed,
      installLocation: effectiveLocation,
      targetState: effectiveInspection.state,
      plugin,
      git: effectiveInspection.git,
      settings,
      channel,
      channelSource,
      guard,
      paths,
      runtime,
    },
    lines,
  };
}

/**
 * Main programmable CLI entrypoint. Never exits the host process directly.
 */
export function runCli(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env || process.env;
  const platform = deps.platform || process.platform;
  const homeDir = deps.homeDir !== undefined ? deps.homeDir : homedir();
  const fsOps = { ...DEFAULT_FS_OPS, ...(deps.fsOps || {}) };
  const execRunner = deps.execRunner || defaultExecRunner;
  const pkgMeta = deps.pkgMeta || loadCliPackageMeta(fsOps.readFileSync);
  const repoUrl = deps.repoUrl || DEFAULT_REPO_URL;

  const parsed = parseCliArgs(argv);
  const lang = detectUiLanguage({ explicitLang: parsed.lang || '', env });

  if (!parsed.ok) {
    const payload = {
      ok: false,
      errorCode: parsed.errorCode,
      error: parsed.error,
    };
    return {
      exitCode: 1,
      stdout: parsed.json ? JSON.stringify(payload, null, 2) + '\n' : '',
      stderr: parsed.json ? '' : `${parsed.error}\n`,
      payload,
    };
  }

  if (parsed.help) {
    const helpText = formatHelpText(pkgMeta, lang);
    const payload = { ok: true, command: 'help', name: pkgMeta.name, version: pkgMeta.version, help: helpText };
    return {
      exitCode: 0,
      stdout: parsed.json ? JSON.stringify(payload, null, 2) + '\n' : `${helpText}\n`,
      stderr: '',
      payload,
    };
  }

  if (parsed.version) {
    const payload = { ok: true, command: 'version', name: pkgMeta.name, version: pkgMeta.version };
    return {
      exitCode: 0,
      stdout: parsed.json ? JSON.stringify(payload, null, 2) + '\n' : `${pkgMeta.name} v${pkgMeta.version}\n`,
      stderr: '',
      payload,
    };
  }

  const paths = resolveAptPaths({
    env,
    platform,
    homeDir,
    dir: parsed.dir,
    fsOps,
  });

  const forbidGuardActive =
    String(env?.APT_FORBID_DEFAULT_HOST_STATE_DIR || process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR || '').trim() === '1';
  if (forbidGuardActive) {
    assertNotForbiddenHostStateDir(paths.stateDir, {
      env,
      platform,
      fsOps,
      label: 'apt-cli:stateDir',
    });
    assertNotForbiddenHostStateDir(paths.pluginsDir, {
      env,
      platform,
      fsOps,
      label: 'apt-cli:pluginsDir',
    });
    if (paths.customTargetDir) {
      assertNotForbiddenHostStateDir(paths.targetDir, {
        env,
        platform,
        fsOps,
        label: 'apt-cli:targetDir',
      });
    }
  }

  let guard = inspectInstallGuard({ paths, pluginRoot: paths.targetDir, platform, fsOps });
  // When using default targetDir and plugins/apt does not yet exist, evaluate guard relative to the sole discovered install (e.g. legacy project-threads)
  if (!paths.customTargetDir && !fsOps.existsSync(paths.targetDir) && guard.installs.length === 1) {
    guard = inspectInstallGuard({
      paths,
      pluginRoot: guard.installs[0].dirPath,
      platform,
      fsOps,
    });
  }
  const git = deps.gitInfo || detectGit({ env, platform, fsOps, execRunner });
  const runtime =
    deps.runtimeInfo ||
    detectRuntime({
      env,
      platform,
      homeDir,
      nodeVersion: deps.nodeVersion ?? process.versions?.node ?? '',
      sqliteAvailable: deps.sqliteAvailable,
      fsOps,
      execRunner,
      probeAgyNodeAlways: parsed.command === 'doctor',
    });

  const ctx = {
    env,
    platform,
    homeDir,
    fsOps,
    execRunner,
    pkgMeta,
    repoUrl,
    lang,
    paths,
    guard,
    git,
    runtime,
  };

  let outcome;
  if (parsed.command === 'doctor') {
    outcome = executeDoctor(parsed, ctx);
  } else if (parsed.command === 'status') {
    outcome = executeStatus(parsed, ctx);
  } else {
    outcome = executeInstall(parsed, ctx);
  }

  const payload = {
    ...outcome.payload,
    cli: { name: pkgMeta.name, version: pkgMeta.version },
  };
  if (parsed.json) {
    return {
      exitCode: outcome.exitCode,
      stdout: JSON.stringify(payload, null, 2) + '\n',
      stderr: '',
      payload,
    };
  }

  const text = `${outcome.lines.join('\n')}\n`;
  return {
    exitCode: outcome.exitCode,
    stdout: outcome.exitCode === 0 ? text : '',
    stderr: outcome.exitCode === 0 ? '' : text,
    payload,
  };
}

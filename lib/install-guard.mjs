import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CANONICAL_APT_REPO_SLUG = 'agy-plugins/APT';
export const LEGACY_APT_REPO_SLUGS = new Set([
  'agy-plugins/project-threads',
  'shawnjim/antigravity-project-threads',
]);
export const KNOWN_APT_NAMES = new Set(['apt', 'project-threads']);
export const KNOWN_APT_DIR_NAMES = new Set(['apt', 'project-threads']);

const MODULE_PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const MANIFEST_REL_PATHS = [
  'plugin.json',
  join('.antigravity-plugin', 'plugin.json'),
  join('.gemini-plugin', 'plugin.json'),
];

/**
 * Normalize a filesystem path for reliable comparison across Windows/POSIX.
 */
function normalizeComparablePath(targetPath, useRealpath = false) {
  const raw = String(targetPath || '').trim();
  if (!raw) return '';
  let resolved = resolve(raw);
  if (useRealpath) {
    try {
      resolved = realpathSync(resolved);
    } catch {
      // Keep lexical resolution when path does not exist
    }
  }
  if (process.platform === 'win32') {
    resolved = resolved.replace(/[\\/]+$/, '').toLowerCase();
  } else {
    resolved = resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
  }
  return resolved;
}

/**
 * Resolve default plugin root using APT_PLUGIN_ROOT with PROJECT_THREADS_PLUGIN_ROOT fallback.
 */
export function resolveDefaultPluginRoot(env = process.env) {
  const override = String(env?.APT_PLUGIN_ROOT || env?.PROJECT_THREADS_PLUGIN_ROOT || '').trim();
  return override ? resolve(override) : MODULE_PLUGIN_ROOT;
}

/**
 * Resolve <home>/.gemini directory without importing ls-client.mjs.
 */
export function resolveGeminiDir(env = process.env, homeDir = homedir()) {
  const geminiEnv = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim();
  if (geminiEnv) return resolve(geminiEnv);
  const appDataEnv = String(env?.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (appDataEnv) {
    const base = basename(appDataEnv).toLowerCase();
    const parentDir = dirname(appDataEnv);
    if (base === 'antigravity') return resolve(parentDir);
    if (existsSync(join(appDataEnv, 'config'))) return resolve(appDataEnv);
    if (parentDir && parentDir !== appDataEnv && existsSync(join(parentDir, 'config'))) {
      return resolve(parentDir);
    }
    return resolve(parentDir || appDataEnv);
  }
  return resolve(join(homeDir, '.gemini'));
}

/**
 * Strip JSONC line/block comments and trailing commas while preserving strings.
 */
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

function readJsoncSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8');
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

function readPluginManifestInfo(pluginDir) {
  for (const rel of MANIFEST_REL_PATHS) {
    const candidate = join(pluginDir, rel);
    if (!existsSync(candidate)) continue;
    const parsed = readJsoncSafe(candidate);
    if (parsed && typeof parsed === 'object') {
      return { manifest: parsed, manifestPath: candidate };
    }
  }
  return { manifest: null, manifestPath: '' };
}

function readGlobalPluginsMap(configPath) {
  const parsed = readJsoncSafe(configPath);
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
 * Never executed automatically by APT.
 */
export function buildManualRemoveCommand(dirPath, platform = process.platform) {
  const rawPath = String(dirPath || '');
  if (/[\x00-\x1f\x7f]/.test(rawPath)) return '';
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
 * Inspect <geminiDir>/config/plugins for duplicate APT / project-threads installs or in-place legacy naming.
 */
export function inspectPluginInstallGuard(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const geminiDir = resolve(opts.geminiDir || resolveGeminiDir(env));
  const pluginsDir = join(geminiDir, 'config', 'plugins');
  const configPath = join(geminiDir, 'config', 'config.json');
  const currentPluginRoot = resolve(opts.pluginRoot || resolveDefaultPluginRoot(env));

  const currentLexicalNorm = normalizeComparablePath(currentPluginRoot, false);
  const currentRealNorm = normalizeComparablePath(currentPluginRoot, true);
  const currentManifestInfo = readPluginManifestInfo(currentPluginRoot);
  const currentManifestName = String(currentManifestInfo.manifest?.name || 'apt').trim().toLowerCase() || 'apt';
  const currentDirName = basename(currentPluginRoot);

  const globalPluginsMap = readGlobalPluginsMap(configPath);
  const installs = [];
  let pluginRootMatchedInPluginsDir = false;

  if (existsSync(pluginsDir)) {
    let entries = [];
    try {
      entries = readdirSync(pluginsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }

    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith('.')) continue;
      const entryPath = join(pluginsDir, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir) {
        try {
          isDir = lstatSync(entryPath).isSymbolicLink() && existsSync(entryPath);
          if (isDir) {
            // Confirm symlink resolves to a directory
            isDir = readdirSync(entryPath) !== null;
          }
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;

      const { manifest, manifestPath } = readPluginManifestInfo(entryPath);
      const manifestName = String(manifest?.name || '').trim().toLowerCase();
      const dirNameLower = entry.name.toLowerCase();
      const repoSlug = extractManifestRepoSlug(manifest);

      const isAptOrLegacy =
        KNOWN_APT_DIR_NAMES.has(dirNameLower) ||
        KNOWN_APT_NAMES.has(manifestName) ||
        repoSlug === CANONICAL_APT_REPO_SLUG;

      if (!isAptOrLegacy) continue;

      let realPath = entryPath;
      try {
        realPath = realpathSync(entryPath);
      } catch {
        realPath = resolve(entryPath);
      }

      const entryLexNorm = normalizeComparablePath(entryPath, false);
      const entryRealNorm = normalizeComparablePath(entryPath, true);
      const isCurrent =
        entryLexNorm === currentLexicalNorm ||
        entryRealNorm === currentRealNorm ||
        entryRealNorm === currentLexicalNorm ||
        entryLexNorm === currentRealNorm;
      if (isCurrent) pluginRootMatchedInPluginsDir = true;

      const { enabled, configKey } = resolvePluginEnabled(globalPluginsMap, manifestName, entry.name);
      installs.push({
        dirName: entry.name,
        dirPath: resolve(entryPath),
        realPath: resolve(realPath),
        manifestPath,
        manifestName,
        displayName: String(manifest?.displayName || manifest?.name || entry.name).trim(),
        version: String(manifest?.version || '').trim(),
        repoSlug,
        enabled,
        configKey,
        isCurrent,
        removeCommand: buildManualRemoveCommand(resolve(entryPath), platform),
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
    let currentEntry = installs.find((item) => item.isCurrent) || null;
    if (!currentEntry) {
      currentEntry = installs[0];
    }
    const conflicts = installs.filter((item) => item !== currentEntry);
    const hasActiveOrUnknown = conflicts.some((item) => item.enabled !== false);
    const severity = hasActiveOrUnknown ? 'critical' : 'warning';
    const fpParts = conflicts
      .map((c) => `${normalizeComparablePath(c.dirPath)}=${c.enabled === null ? 'unknown' : String(c.enabled)}`)
      .sort();
    return {
      status: 'dual_install',
      hasConflict: true,
      severity,
      geminiDir,
      pluginsDir,
      configPath,
      currentPluginRoot,
      currentPluginName: currentEntry.manifestName || currentManifestName,
      currentDirName: currentEntry.dirName || currentDirName,
      inplaceDirMismatch:
        Boolean(currentEntry.manifestName) &&
        currentEntry.dirName.toLowerCase() !== currentEntry.manifestName.toLowerCase(),
      installs,
      conflicts,
      fingerprint: `dual_install:${severity}:${fpParts.join('|')}`,
    };
  }

  if (installs.length === 1) {
    const single = installs[0];
    const pluginsDirNorm = normalizeComparablePath(pluginsDir, true);
    const rootInsidePlugins =
      Boolean(pluginsDirNorm) &&
      (currentRealNorm.startsWith(`${pluginsDirNorm}${process.platform === 'win32' ? '\\' : '/'}`) ||
        currentLexicalNorm.startsWith(`${pluginsDirNorm}${process.platform === 'win32' ? '\\' : '/'}`));

    const isLegacyDirInplace =
      single.dirName.toLowerCase() === 'project-threads' &&
      single.manifestName === 'apt' &&
      (single.isCurrent || !rootInsidePlugins);

    if (isLegacyDirInplace) {
      return {
        status: 'legacy_dir_inplace',
        hasConflict: false,
        severity: 'info',
        geminiDir,
        pluginsDir,
        configPath,
        currentPluginRoot,
        currentPluginName: single.manifestName || currentManifestName,
        currentDirName: single.dirName,
        inplaceDirMismatch: true,
        installs,
        conflicts: [],
        fingerprint: '',
      };
    }

    return {
      status: 'clean',
      hasConflict: false,
      severity: 'none',
      geminiDir,
      pluginsDir,
      configPath,
      currentPluginRoot,
      currentPluginName: single.manifestName || currentManifestName,
      currentDirName: single.dirName,
      inplaceDirMismatch:
        Boolean(single.manifestName) &&
        single.dirName.toLowerCase() !== single.manifestName.toLowerCase(),
      installs,
      conflicts: [],
      fingerprint: '',
    };
  }

  return {
    status: 'clean',
    hasConflict: false,
    severity: 'none',
    geminiDir,
    pluginsDir,
    configPath,
    currentPluginRoot,
    currentPluginName: currentManifestName,
    currentDirName,
    inplaceDirMismatch:
      Boolean(pluginRootMatchedInPluginsDir) &&
      currentDirName.toLowerCase() !== currentManifestName.toLowerCase(),
    installs: [],
    conflicts: [],
    fingerprint: '',
  };
}

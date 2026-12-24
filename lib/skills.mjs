import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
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
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { getAppDataDir, getGeminiDir } from './ls-client.mjs';
import { normalizeSkillNameToken, parseSkillFrontmatter } from './slash-commands.mjs';

export const MAX_SKILL_FILE_BYTES = 512 * 1024;
export const MAX_DISPATCH_SKILLS = 16;
export const SKILLS_SCOPE_GROUPS = Object.freeze(['all', 'project', 'global', 'builtin_plugin']);

const SKILLS_CATALOG_TTL_MS = 10_000;
const MAX_SKILLS_CACHE_ENTRIES = 48;
const MAX_SYNC_DEPTH = 8;
const MAX_SYNC_FILES = 200;
const MAX_SYNC_FILE_BYTES = 2 * 1024 * 1024;
const CJK_CHAR_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VALID_SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const IGNORED_SYNC_NAMES = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db']);
const PLUGIN_MANIFEST_REL_PATHS = [
  'plugin.json',
  join('.antigravity-plugin', 'plugin.json'),
  join('.gemini-plugin', 'plugin.json'),
];
const WORKTREE_SYNC_SKILL_REL_DIRS = Object.freeze([
  '.agents/skills',
  '.claude/skills',
  '.codex/skills',
]);

const skillsCatalogCache = new Map();

export function resetSkillsCatalogCache() {
  skillsCatalogCache.clear();
}

function createSkillError(message, statusCode = 400, code = 'invalid_request') {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function sanitizeInlineMeta(str, maxLen = 240) {
  return String(str ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizePosixRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function normalizePathCompare(p) {
  const resolved = resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathWithin(childPath, rootPath) {
  const child = normalizePathCompare(childPath);
  const root = normalizePathCompare(rootPath);
  if (child === root) return true;
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return child.startsWith(rootPrefix);
}

function isFilesystemRoot(absPath) {
  const r = resolve(String(absPath || ''));
  return dirname(r) === r;
}

function safeStat(targetPath) {
  if (!targetPath) return null;
  try {
    return statSync(targetPath);
  } catch {
    return null;
  }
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

function readPathStamp(targetPath) {
  const st = safeStat(targetPath);
  if (!st) return '-';
  const kind = st.isDirectory() ? 'd' : st.isFile() ? 'f' : 'o';
  return `${kind}:${Math.round(st.mtimeMs)}:${st.size}`;
}

function addWatchPath(watchMap, targetPath) {
  if (!watchMap || !targetPath) return;
  const key = resolve(targetPath);
  if (!watchMap.has(key)) {
    watchMap.set(key, readPathStamp(key));
  }
}

function isSafeEntryName(name) {
  const s = String(name || '');
  if (!s || s.startsWith('.')) return false;
  if (s === '.' || s === '..' || s.includes('..')) return false;
  if (s.includes('/') || s.includes('\\')) return false;
  if (CONTROL_CHAR_RE.test(s)) return false;
  return true;
}

function slugifyIdPart(raw, fallback = 'skill') {
  const s = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return s || fallback;
}

function buildStableSkillId(sourceId, dirName, canonicalKey) {
  const hash = createHash('sha256')
    .update(`${sourceId}\0${canonicalKey}`)
    .digest('hex')
    .slice(0, 10);
  const sPart = slugifyIdPart(sourceId, 'sk').slice(0, 20);
  const dPart = slugifyIdPart(dirName, 'item').slice(0, 32);
  return `${sPart}-${dPart}-${hash}`;
}

export function estimateSkillTokens(text) {
  const s = String(text ?? '');
  if (!s.trim()) return 0;
  const cjkMatches = s.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = Math.max(0, s.length - cjkCount);
  return Math.max(1, Math.ceil(cjkCount / 1.5 + nonCjkCount / 4));
}

function isBlockedWindowsDeviceOrUncPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return false;
  // Block Windows extended/device namespaces (\\?\, \\.\, //?/, //./) and UNC shares (\\server\share, //server/share)
  if (/^[/\\]{2}[?.][/\\]/.test(s)) return true;
  if (/^[/\\]{2}[^/\\]/.test(s)) return true;
  if (/^file:[/\\]{2}(?:[?.][/\\]|(?!localhost(?:[/\\]|$))[^/\\]+)/i.test(s)) return true;
  return false;
}

function readRegularFileBoundedBuffer(mdReal, maxBytes = MAX_SKILL_FILE_BYTES) {
  if (!mdReal || isBlockedWindowsDeviceOrUncPath(mdReal)) {
    throw createSkillError('Skill file path is forbidden.', 403, 'forbidden_path');
  }
  const expectedLstat = safeLstat(mdReal);
  if (!expectedLstat) {
    throw createSkillError('Skill file is unavailable.', 404, 'skill_not_found');
  }
  if (expectedLstat.isSymbolicLink() || !expectedLstat.isFile()) {
    throw createSkillError('Skill file failed containment check.', 403, 'forbidden_path');
  }
  if (expectedLstat.size > maxBytes) {
    throw createSkillError('Skill file exceeds 512KB preview limit.', 413, 'skill_too_large');
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  let fd = -1;
  try {
    try {
      fd = openSync(mdReal, openFlags);
    } catch (err) {
      if (err?.code === 'ELOOP') {
        throw createSkillError('Skill file symlink is forbidden.', 403, 'forbidden_path');
      }
      if (err?.code === 'ENOENT') {
        throw createSkillError('Skill file is unavailable.', 404, 'skill_not_found');
      }
      throw createSkillError('Failed to open skill instruction file.', 500, 'skill_read_error');
    }
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw createSkillError('Skill file failed containment check.', 403, 'forbidden_path');
    }
    if (st.dev !== expectedLstat.dev || st.ino !== expectedLstat.ino) {
      throw createSkillError('Skill file changed during read.', 403, 'forbidden_path');
    }
    if (st.size > maxBytes) {
      throw createSkillError('Skill file exceeds 512KB preview limit.', 413, 'skill_too_large');
    }
    const chunks = [];
    let totalRead = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    while (totalRead <= maxBytes) {
      const want = Math.min(chunkBuf.length, maxBytes + 1 - totalRead);
      const n = readSync(fd, chunkBuf, 0, want, null);
      if (n <= 0) break;
      totalRead += n;
      if (totalRead > maxBytes) {
        throw createSkillError('Skill file exceeds 512KB preview limit.', 413, 'skill_too_large');
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    return { buffer: Buffer.concat(chunks, totalRead), stat: st };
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

function assertDestinationChainNoSymlinks(targetPath, worktreeReal) {
  if (!targetPath || !worktreeReal) return false;
  if (isBlockedWindowsDeviceOrUncPath(targetPath)) return false;
  const resolvedTarget = resolve(targetPath);
  if (!isPathWithin(resolvedTarget, worktreeReal)) return false;
  const rel = relative(worktreeReal, resolvedTarget);
  if (!rel) return true;
  if (rel.startsWith('..') || isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cur = worktreeReal;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]);
    let lst;
    try {
      lst = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        // All remaining descendants do not exist yet and live under verified real parent `dirname(cur)`
        return true;
      }
      return false;
    }
    // Reject BOTH live and dangling symlinks / Junctions at every destination segment
    if (lst.isSymbolicLink()) return false;
    const isLast = i === parts.length - 1;
    if (!isLast && !lst.isDirectory()) return false;
    const curReal = safeRealpath(cur);
    if (!curReal || !isPathWithin(curReal, worktreeReal)) return false;
  }
  return true;
}

function uriToFsPath(uriOrPath) {
  if (!uriOrPath) return '';
  const s = String(uriOrPath).trim();
  if (isBlockedWindowsDeviceOrUncPath(s)) return '';
  if (!/^file:/i.test(s)) return s;
  let stripped = s;
  if (/^file:\/\/localhost(?=\/|$)/i.test(stripped)) {
    stripped = stripped.replace(/^file:\/\/localhost/i, '');
  } else if (/^file:\/\//i.test(stripped)) {
    stripped = stripped.replace(/^file:\/\//i, '');
  } else {
    stripped = stripped.replace(/^file:/i, '');
  }
  if (!stripped) return '';
  let p = stripped;
  try {
    p = decodeURIComponent(stripped);
  } catch {
    p = stripped.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  if (isBlockedWindowsDeviceOrUncPath(p)) return '';
  return normalize(p);
}

function readJsonFileSafe(filePath, watchMap = null) {
  addWatchPath(watchMap, filePath);
  const st = safeStat(filePath);
  if (!st || !st.isFile() || st.size > MAX_SKILL_FILE_BYTES) return null;
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readGlobalConfigPlugins(geminiDir, watchMap) {
  const configPath = join(geminiDir, 'config', 'config.json');
  const parsed = readJsonFileSafe(configPath, watchMap);
  return parsed?.plugins && typeof parsed.plugins === 'object' ? parsed.plugins : {};
}

function resolvePluginMeta(pluginDir, globalPluginsMap, watchMap) {
  const dirName = basename(pluginDir);
  let manifest = null;
  for (const rel of PLUGIN_MANIFEST_REL_PATHS) {
    const cand = join(pluginDir, rel);
    addWatchPath(watchMap, cand);
    const st = safeStat(cand);
    if (st && st.isFile()) {
      manifest = readJsonFileSafe(cand, watchMap);
      break;
    }
  }
  const manifestName = String(manifest?.name || '').trim();
  const manifestEntry =
    manifestName && globalPluginsMap && typeof globalPluginsMap === 'object'
      ? globalPluginsMap[manifestName]
      : null;
  const dirEntry =
    dirName && globalPluginsMap && typeof globalPluginsMap === 'object'
      ? globalPluginsMap[dirName]
      : null;
  const configEntry =
    manifestEntry && typeof manifestEntry.enabled === 'boolean'
      ? manifestEntry
      : dirEntry && typeof dirEntry.enabled === 'boolean'
        ? dirEntry
        : manifestEntry || dirEntry || null;
  let enabled = true;
  if (configEntry && typeof configEntry.enabled === 'boolean') {
    enabled = configEntry.enabled;
  } else if (manifest && typeof manifest.disabled === 'boolean') {
    enabled = !manifest.disabled;
  }
  const pluginId = manifestName || dirName;
  const pluginName = String(manifest?.displayName || manifest?.name || dirName).trim() || dirName;
  return {
    dirName,
    pluginId,
    pluginName,
    enabled,
  };
}

function buildEngineVisibility(sourceId) {
  switch (sourceId) {
    case 'project_agents':
      return {
        antigravity: 'native',
        codex: 'native',
        claude: 'bridge',
        claudeReadonlyBlocked: true,
      };
    case 'project_claude':
      return {
        antigravity: 'bridge',
        codex: 'bridge',
        claude: 'native_wt_only',
        claudeReadonlyBlocked: true,
      };
    case 'project_codex':
      return {
        antigravity: 'bridge',
        codex: 'native',
        claude: 'bridge',
        claudeReadonlyBlocked: true,
      };
    case 'global_agents':
      return {
        antigravity: 'native',
        codex: 'native',
        claude: 'bridge',
        claudeReadonlyBlocked: false,
      };
    case 'global_gemini':
      return {
        antigravity: 'native',
        codex: 'bridge',
        claude: 'bridge',
        claudeReadonlyBlocked: false,
      };
    case 'global_codex':
      return {
        antigravity: 'bridge',
        codex: 'native',
        claude: 'bridge',
        claudeReadonlyBlocked: false,
      };
    case 'global_claude':
      return {
        antigravity: 'bridge',
        codex: 'bridge',
        claude: 'native',
        claudeReadonlyBlocked: false,
      };
    case 'builtin':
    case 'plugin':
    default:
      return {
        antigravity: 'native',
        codex: 'bridge',
        claude: 'bridge',
        claudeReadonlyBlocked: false,
      };
  }
}

function findGitRepoBoundary(startDir, watchMap = null) {
  let probe = resolve(startDir);
  for (let i = 0; i < 64; i += 1) {
    const dotGit = join(probe, '.git');
    addWatchPath(watchMap, dotGit);
    if (existsSync(dotGit)) {
      return probe;
    }
    const parent = dirname(probe);
    if (!parent || parent === probe) break;
    probe = parent;
  }
  return '';
}

function formatDisplayPath({ displayPrefix, entryName, fileName = 'SKILL.md' }) {
  return normalizePosixRel(`${displayPrefix}/${entryName}/${fileName}`);
}

function scanSkillRootEntries({
  skillsRoot,
  allowedParentReal = '',
  allowExternalLinkDir = false,
  scope,
  scopeGroup,
  sourceId,
  sourceLabel,
  displayPrefix,
  pluginId = '',
  pluginName = '',
  repoRelativeRoot = '',
  watchMap = null,
}) {
  if (!skillsRoot || isBlockedWindowsDeviceOrUncPath(skillsRoot)) return [];
  addWatchPath(watchMap, skillsRoot);
  const rootLstat = safeLstat(skillsRoot);
  if (!rootLstat) return [];
  const rootStat = safeStat(skillsRoot);
  if (!rootStat || !rootStat.isDirectory()) return [];

  const rootReal = safeRealpath(skillsRoot);
  if (!rootReal || isFilesystemRoot(rootReal) || isBlockedWindowsDeviceOrUncPath(rootReal)) return [];

  // Fail-closed: untrusted project/plugin/builtin roots REQUIRE a valid allowedParentReal boundary
  if (!allowExternalLinkDir && (!allowedParentReal || !isPathWithin(rootReal, allowedParentReal))) {
    return [];
  }

  let entries = [];
  try {
    entries = readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  } catch {
    return [];
  }

  const seenTargetsInRoot = new Set();
  const found = [];
  const engines = buildEngineVisibility(sourceId);

  for (const entry of entries) {
    const entryName = entry?.name || '';
    if (!isSafeEntryName(entryName)) continue;

    const subDir = join(skillsRoot, entryName);
    const subLstat = safeLstat(subDir);
    if (!subLstat) continue;
    const isDirLink = subLstat.isSymbolicLink();

    const subStat = safeStat(subDir);
    if (!subStat || !subStat.isDirectory()) continue;

    const subReal = safeRealpath(subDir);
    if (!subReal || isFilesystemRoot(subReal) || isBlockedWindowsDeviceOrUncPath(subReal)) continue;

    // Anti-cycle protection: target cannot resolve to root itself or any ancestor of root
    if (isPathWithin(rootReal, subReal)) continue;

    // Enforce strict boundary containment for untrusted project/plugin roots (fail-closed)
    if (!allowExternalLinkDir) {
      if (!allowedParentReal || !isPathWithin(subReal, allowedParentReal)) continue;
    }

    const subTargetKey = normalizePathCompare(subReal);
    if (seenTargetsInRoot.has(subTargetKey)) continue;
    seenTargetsInRoot.add(subTargetKey);

    const skillMdPath = join(subDir, 'SKILL.md');
    addWatchPath(watchMap, skillMdPath);
    const mdLstat = safeLstat(skillMdPath);
    if (!mdLstat) continue;
    const isMdLink = mdLstat.isSymbolicLink();
    const mdStat = safeStat(skillMdPath);
    if (!mdStat || !mdStat.isFile()) continue;
    if (mdStat.size > MAX_SKILL_FILE_BYTES) continue;

    // Prevent SKILL.md symlink from escaping its containing skill directory
    const mdReal = safeRealpath(skillMdPath);
    if (!mdReal || isBlockedWindowsDeviceOrUncPath(mdReal) || !isPathWithin(mdReal, subReal)) continue;

    let rawContent = '';
    try {
      rawContent = readRegularFileBoundedBuffer(mdReal, MAX_SKILL_FILE_BYTES).buffer.toString('utf8');
    } catch {
      continue;
    }

    const parsed = parseSkillFrontmatter(rawContent, entryName);
    const cleanName = normalizeSkillNameToken(parsed.name) || normalizeSkillNameToken(entryName);
    if (!cleanName) continue;

    const description = sanitizeInlineMeta(parsed.description || '', 320);
    const summaryTokens = estimateSkillTokens(`${cleanName}: ${description}`);
    const fullTokens = estimateSkillTokens(rawContent);
    const displayPath = formatDisplayPath({ displayPrefix, entryName });
    const relativePath = repoRelativeRoot
      ? normalizePosixRel(`${repoRelativeRoot}/${entryName}/SKILL.md`)
      : '';
    const isLink = Boolean(isDirLink || isMdLink);
    const id = buildStableSkillId(
      pluginId ? `${sourceId}-${pluginId}` : sourceId,
      entryName,
      `${displayPath}\0${normalizePathCompare(mdReal)}`,
    );

    found.push({
      id,
      name: cleanName,
      dirName: entryName,
      description,
      scope,
      scopeGroup,
      sourceId,
      sourceLabel,
      pluginId,
      pluginName,
      displayPath,
      relativePath,
      byteSize: mdStat.size,
      summaryTokens,
      fullTokens,
      isLink,
      linkKind: isDirLink ? (process.platform === 'win32' ? 'junction_or_dir' : 'symlink') : isMdLink ? 'file_symlink' : '',
      disableSlashCommand: Boolean(parsed.disableSlashCommand),
      disableModelInvocation: Boolean(parsed.disableModelInvocation),
      engines: {
        antigravity: engines.antigravity,
        codex: engines.codex,
        claude: engines.claude,
        claudeReadonlyBlocked: Boolean(engines.claudeReadonlyBlocked),
      },
      updatedAtMs: Math.round(mdStat.mtimeMs),
      // Internal server-only fields (stripped before returning public JSON lists)
      _absPath: mdReal,
      _linkPath: skillMdPath,
      _dirReal: subReal,
    });
  }

  return found;
}

function toPublicSkill(entry) {
  return {
    id: entry.id,
    name: entry.name,
    dirName: entry.dirName,
    description: entry.description,
    scope: entry.scope,
    scopeGroup: entry.scopeGroup,
    sourceId: entry.sourceId,
    sourceLabel: entry.sourceLabel,
    pluginId: entry.pluginId,
    pluginName: entry.pluginName,
    displayPath: entry.displayPath,
    relativePath: entry.relativePath,
    byteSize: entry.byteSize,
    summaryTokens: entry.summaryTokens,
    fullTokens: entry.fullTokens,
    isLink: entry.isLink,
    linkKind: entry.linkKind,
    disableSlashCommand: entry.disableSlashCommand,
    disableModelInvocation: entry.disableModelInvocation,
    engines: { ...entry.engines },
    updatedAtMs: entry.updatedAtMs,
  };
}

function buildCacheKey({ geminiDir, appDataDir, homeDir, codexHomeDir, scopeKey, repoDir }) {
  return JSON.stringify([
    resolve(geminiDir || ''),
    resolve(appDataDir || ''),
    resolve(homeDir || ''),
    resolve(codexHomeDir || ''),
    String(scopeKey || ''),
    repoDir ? normalizePathCompare(repoDir) : '',
  ]);
}

function isCatalogCacheValid(entry) {
  if (!entry) return false;
  if (Date.now() - entry.cachedAt >= SKILLS_CATALOG_TTL_MS) return false;
  for (const [p, expectedStamp] of entry.watchEntries) {
    if (readPathStamp(p) !== expectedStamp) {
      return false;
    }
  }
  return true;
}

function resolveCodexHomeDir({ homeDir, codexHomeDir = '', explicitHomePassed = false }) {
  if (codexHomeDir) return resolve(codexHomeDir);
  if (!explicitHomePassed && process.env.CODEX_HOME) {
    return resolve(process.env.CODEX_HOME);
  }
  return join(homeDir, '.codex');
}

function buildSkillsSummary(skills) {
  const scopeCounts = {
    project: 0,
    global: 0,
    builtin_plugin: 0,
    builtin: 0,
    plugin: 0,
  };
  const engineNativeCounts = {
    antigravity: 0,
    codex: 0,
    claude: 0,
  };
  let linkCount = 0;

  for (const s of skills) {
    if (s.scope === 'project') scopeCounts.project += 1;
    else if (s.scope === 'global') scopeCounts.global += 1;
    else if (s.scope === 'builtin') {
      scopeCounts.builtin += 1;
      scopeCounts.builtin_plugin += 1;
    } else if (s.scope === 'plugin') {
      scopeCounts.plugin += 1;
      scopeCounts.builtin_plugin += 1;
    }
    if (s.isLink) linkCount += 1;
    if (s.engines?.antigravity === 'native') engineNativeCounts.antigravity += 1;
    if (s.engines?.codex === 'native') engineNativeCounts.codex += 1;
    if (s.engines?.claude === 'native' || s.engines?.claude === 'native_wt_only') {
      engineNativeCounts.claude += 1;
    }
  }

  return {
    totalCount: skills.length,
    linkCount,
    scopeCounts,
    engineNativeCounts,
  };
}

export function discoverAllSkills({
  scopeKey = '',
  baseDir = '',
  effectiveWorkDir = '',
  worktreePath = '',
  repoRoot = '',
  workspacePath = '',
  geminiDir = '',
  appDataDir = '',
  homeDir = undefined,
  codexHomeDir = '',
  forceRefresh = false,
} = {}) {
  const explicitHomePassed = homeDir !== undefined && homeDir !== '';
  const cleanHomeDir = resolve(explicitHomePassed ? homeDir : homedir());
  const cleanGeminiDir = resolve(
    geminiDir || (explicitHomePassed ? join(cleanHomeDir, '.gemini') : getGeminiDir(process.env, cleanHomeDir)),
  );
  const cleanAppDataDir = resolve(
    appDataDir || getAppDataDir({ ...process.env, ANTIGRAVITY_GEMINI_DIR: cleanGeminiDir }, cleanHomeDir),
  );
  const cleanCodexHomeDir = resolveCodexHomeDir({
    homeDir: cleanHomeDir,
    codexHomeDir,
    explicitHomePassed,
  });

  const repoCandidates = [worktreePath, effectiveWorkDir, repoRoot, workspacePath, baseDir]
    .map((p) => uriToFsPath(p))
    .filter(Boolean);
  let resolvedRepoDir = '';
  for (const cand of repoCandidates) {
    const st = safeStat(cand);
    if (st && st.isDirectory()) {
      resolvedRepoDir = resolve(cand);
      break;
    }
  }

  const cacheKey = buildCacheKey({
    geminiDir: cleanGeminiDir,
    appDataDir: cleanAppDataDir,
    homeDir: cleanHomeDir,
    codexHomeDir: cleanCodexHomeDir,
    scopeKey,
    repoDir: resolvedRepoDir,
  });

  if (!forceRefresh) {
    const cached = skillsCatalogCache.get(cacheKey);
    if (isCatalogCacheValid(cached)) {
      return cached.result;
    }
  }

  const watchMap = new Map();
  const collected = [];
  const byId = new Map();
  const byRealPath = new Map();
  const byDisplayPath = new Map();

  const registerItem = (item) => {
    if (!item || byId.has(item.id)) return;
    collected.push(item);
    byId.set(item.id, item);
    const realKey = normalizePathCompare(item._absPath);
    if (!byRealPath.has(realKey)) {
      byRealPath.set(realKey, item);
    }
    const dispKey = normalizePosixRel(item.displayPath).toLowerCase();
    if (!byDisplayPath.has(dispKey)) {
      byDisplayPath.set(dispKey, item);
    }
    if (item.relativePath) {
      const relKey = normalizePosixRel(item.relativePath).toLowerCase();
      if (!byDisplayPath.has(relKey)) {
        byDisplayPath.set(relKey, item);
      }
    }
  };

  // 1. Project-level roots (strictly contained within git repo boundary or resolvedRepoDir)
  if (resolvedRepoDir) {
    const gitRoot = findGitRepoBoundary(resolvedRepoDir, watchMap);
    const repoBoundary = gitRoot || resolvedRepoDir;
    const repoBoundaryReal = safeRealpath(repoBoundary);
    const projectScanRoots = [
      { rel: '.agents/skills', sourceId: 'project_agents', sourceLabel: '.agents/skills' },
      { rel: '.claude/skills', sourceId: 'project_claude', sourceLabel: '.claude/skills' },
      { rel: '.codex/skills', sourceId: 'project_codex', sourceLabel: '.codex/skills' },
    ];
    const dirsToScan = [resolvedRepoDir];
    if (gitRoot && normalizePathCompare(gitRoot) !== normalizePathCompare(resolvedRepoDir)) {
      dirsToScan.push(gitRoot);
    }
    for (const dir of dirsToScan) {
      for (const spec of projectScanRoots) {
        const relFromBoundary = normalizePosixRel(relative(repoBoundary, join(dir, spec.rel)));
        const items = scanSkillRootEntries({
          skillsRoot: join(dir, spec.rel),
          allowedParentReal: repoBoundaryReal,
          allowExternalLinkDir: false,
          scope: 'project',
          scopeGroup: 'project',
          sourceId: spec.sourceId,
          sourceLabel: spec.sourceLabel,
          displayPrefix: relFromBoundary || spec.rel,
          repoRelativeRoot: relFromBoundary || spec.rel,
          watchMap,
        });
        for (const item of items) registerItem(item);
      }
    }
  }

  // 2. Global user-owned roots (Windows Junction / directory symlink allowed safely with cycle & SKILL.md containment guards)
  const globalRoots = [
    {
      dir: join(cleanHomeDir, '.agents', 'skills'),
      sourceId: 'global_agents',
      sourceLabel: '~/.agents/skills',
      displayPrefix: '~/.agents/skills',
    },
    {
      dir: join(cleanGeminiDir, 'config', 'skills'),
      sourceId: 'global_gemini',
      sourceLabel: '~/.gemini/config/skills',
      displayPrefix: '~/.gemini/config/skills',
    },
    {
      dir: join(cleanCodexHomeDir, 'skills'),
      sourceId: 'global_codex',
      sourceLabel: '~/.codex/skills',
      displayPrefix: '~/.codex/skills',
    },
    {
      dir: join(cleanHomeDir, '.claude', 'skills'),
      sourceId: 'global_claude',
      sourceLabel: '~/.claude/skills',
      displayPrefix: '~/.claude/skills',
    },
  ];
  for (const spec of globalRoots) {
    const items = scanSkillRootEntries({
      skillsRoot: spec.dir,
      allowExternalLinkDir: true,
      scope: 'global',
      scopeGroup: 'global',
      sourceId: spec.sourceId,
      sourceLabel: spec.sourceLabel,
      displayPrefix: spec.displayPrefix,
      watchMap,
    });
    for (const item of items) registerItem(item);
  }

  // 3. Built-in skills (<appDataDir>/builtin/skills)
  const builtinDir = join(cleanAppDataDir, 'builtin');
  const builtinReal = safeRealpath(builtinDir);
  const builtinItems = scanSkillRootEntries({
    skillsRoot: join(builtinDir, 'skills'),
    allowedParentReal: builtinReal,
    allowExternalLinkDir: false,
    scope: 'builtin',
    scopeGroup: 'builtin_plugin',
    sourceId: 'builtin',
    sourceLabel: 'builtin',
    displayPrefix: 'builtin/skills',
    watchMap,
  });
  for (const item of builtinItems) registerItem(item);

  // 4. Installed enabled plugin skills (<geminiDir>/config/plugins/*/skills)
  const globalPluginsMap = readGlobalConfigPlugins(cleanGeminiDir, watchMap);
  const pluginsRoot = join(cleanGeminiDir, 'config', 'plugins');
  addWatchPath(watchMap, pluginsRoot);
  const pluginsRootStat = safeStat(pluginsRoot);
  const pluginsRootReal = pluginsRootStat?.isDirectory() ? safeRealpath(pluginsRoot) : '';
  if (pluginsRootReal) {
    let pluginEntries = [];
    try {
      pluginEntries = readdirSync(pluginsRoot, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      pluginEntries = [];
    }
    for (const ent of pluginEntries) {
      if (!isSafeEntryName(ent?.name)) continue;
      const pluginDir = join(pluginsRoot, ent.name);
      const st = safeStat(pluginDir);
      if (!st || !st.isDirectory()) continue;
      const pluginReal = safeRealpath(pluginDir);
      if (!pluginReal || !isPathWithin(pluginReal, pluginsRootReal)) continue;
      const meta = resolvePluginMeta(pluginDir, globalPluginsMap, watchMap);
      if (!meta.enabled) continue;
      const pItems = scanSkillRootEntries({
        skillsRoot: join(pluginDir, 'skills'),
        allowedParentReal: pluginReal,
        allowExternalLinkDir: false,
        scope: 'plugin',
        scopeGroup: 'builtin_plugin',
        sourceId: 'plugin',
        sourceLabel: `plugin:${meta.pluginId}`,
        displayPrefix: `~/.gemini/config/plugins/${ent.name}/skills`,
        pluginId: meta.pluginId,
        pluginName: meta.pluginName,
        watchMap,
      });
      for (const item of pItems) registerItem(item);
    }
  }

  const publicSkills = collected.map(toPublicSkill);
  const summary = buildSkillsSummary(publicSkills);

  const result = {
    scopeKey: String(scopeKey || ''),
    skills: publicSkills,
    summary,
    _byId: byId,
    _byRealPath: byRealPath,
    _byDisplayPath: byDisplayPath,
  };

  skillsCatalogCache.set(cacheKey, {
    cachedAt: Date.now(),
    watchEntries: [...watchMap.entries()],
    result,
  });
  while (skillsCatalogCache.size > MAX_SKILLS_CACHE_ENTRIES) {
    const oldest = skillsCatalogCache.keys().next().value;
    if (oldest === undefined) break;
    skillsCatalogCache.delete(oldest);
  }

  return result;
}

export function readSkillContentById({
  id = '',
  scopeKey = '',
  baseDir = '',
  effectiveWorkDir = '',
  repoRoot = '',
  workspacePath = '',
  geminiDir = '',
  appDataDir = '',
  homeDir = undefined,
  codexHomeDir = '',
} = {}) {
  const cleanId = String(id || '').trim();
  if (!cleanId || !VALID_SKILL_ID_RE.test(cleanId)) {
    throw createSkillError('Invalid skill ID.', 400, 'invalid_skill_id');
  }
  const catalog = discoverAllSkills({
    scopeKey,
    baseDir,
    effectiveWorkDir,
    repoRoot,
    workspacePath,
    geminiDir,
    appDataDir,
    homeDir,
    codexHomeDir,
  });
  const entry = catalog._byId.get(cleanId);
  if (!entry) {
    throw createSkillError(
      `Skill "${cleanId}" not found or unauthorized in current scope.`,
      404,
      'skill_not_found',
    );
  }

  const mdReal = safeRealpath(entry._absPath);
  if (!mdReal || isBlockedWindowsDeviceOrUncPath(mdReal) || !isPathWithin(mdReal, entry._dirReal)) {
    throw createSkillError('Skill file failed containment check.', 403, 'forbidden_path');
  }
  const { buffer: rawBuf } = readRegularFileBoundedBuffer(mdReal, MAX_SKILL_FILE_BYTES);
  const content = rawBuf.toString('utf8');
  const sha256 = createHash('sha256').update(rawBuf).digest('hex');

  return {
    ok: true,
    action: 'skill_content',
    scopeKey: String(scopeKey || ''),
    skill: toPublicSkill(entry),
    content,
    byteSize: rawBuf.byteLength,
    sha256,
    truncated: false,
  };
}

export function validateSkillRefsInput(rawRefs, { fieldName = 'skillIds' } = {}) {
  if (rawRefs === undefined) return undefined;
  if (!Array.isArray(rawRefs)) {
    throw createSkillError(
      `Invalid \`${fieldName}\`: expected an array of strings.`,
      400,
      'invalid_request',
    );
  }
  if (rawRefs.length > MAX_DISPATCH_SKILLS) {
    throw createSkillError(
      `Too many entries in \`${fieldName}\` (max ${MAX_DISPATCH_SKILLS}).`,
      400,
      'invalid_request',
    );
  }
  const out = [];
  const seen = new Set();
  for (const item of rawRefs) {
    if (typeof item !== 'string') {
      throw createSkillError(
        `Invalid \`${fieldName}\` entry: expected string.`,
        400,
        'invalid_skill_ref',
      );
    }
    const clean = item.trim();
    if (!clean || CONTROL_CHAR_RE.test(clean) || clean.length > 512) {
      throw createSkillError(
        `Invalid \`${fieldName}\` entry.`,
        400,
        'invalid_skill_ref',
      );
    }
    if (fieldName === 'skillIds' && !VALID_SKILL_ID_RE.test(clean)) {
      throw createSkillError(
        `Invalid skill ID "${clean}" in \`${fieldName}\`.`,
        400,
        'invalid_skill_id',
      );
    }
    if (
      fieldName === 'skillPaths' &&
      (isBlockedWindowsDeviceOrUncPath(clean) || (clean.includes('..') && !isAbsolute(clean)))
    ) {
      throw createSkillError(
        `Invalid skill path "${clean}" in \`${fieldName}\`.`,
        400,
        'invalid_skill_path',
      );
    }
    const dedupKey = process.platform === 'win32' && fieldName === 'skillPaths' ? clean.toLowerCase() : clean;
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      out.push(clean);
    }
  }
  return out;
}

export function resolveAuthorizedSkillsForDispatch({
  skillIds = undefined,
  skillPaths = undefined,
  scopeKey = '',
  baseDir = '',
  effectiveWorkDir = '',
  worktreePath = '',
  repoRoot = '',
  workspacePath = '',
  geminiDir = '',
  appDataDir = '',
  homeDir = undefined,
  codexHomeDir = '',
} = {}) {
  const cleanIds = validateSkillRefsInput(skillIds, { fieldName: 'skillIds' }) || [];
  const cleanPaths = validateSkillRefsInput(skillPaths, { fieldName: 'skillPaths' }) || [];
  if (cleanIds.length === 0 && cleanPaths.length === 0) {
    return [];
  }
  if (cleanIds.length + cleanPaths.length > MAX_DISPATCH_SKILLS * 2) {
    throw createSkillError(
      `Too many combined skills attached (max ${MAX_DISPATCH_SKILLS}).`,
      400,
      'invalid_request',
    );
  }

  const catalog = discoverAllSkills({
    scopeKey,
    baseDir,
    effectiveWorkDir,
    worktreePath,
    repoRoot,
    workspacePath,
    geminiDir,
    appDataDir,
    homeDir,
    codexHomeDir,
  });

  const resolved = [];
  const seenReal = new Set();
  const pushUnique = (entry) => {
    const key = normalizePathCompare(entry._absPath);
    if (seenReal.has(key)) return;
    seenReal.add(key);
    resolved.push({
      ...toPublicSkill(entry),
      filePath: entry._absPath,
    });
  };

  for (const id of cleanIds) {
    const entry = catalog._byId.get(id);
    if (!entry) {
      throw createSkillError(
        `Unauthorized or unavailable skill ID "${id}" in current scope.`,
        400,
        'invalid_skill_ref',
      );
    }
    pushUnique(entry);
  }

  const searchBase = uriToFsPath(worktreePath || effectiveWorkDir || repoRoot || workspacePath || baseDir);
  for (const rawPath of cleanPaths) {
    const normDisp = normalizePosixRel(rawPath).toLowerCase();
    let entry = catalog._byDisplayPath.get(normDisp) || null;
    if (!entry) {
      let candFs = uriToFsPath(rawPath);
      if (candFs && candFs.startsWith('~/') && (homeDir || homedir())) {
        candFs = join(homeDir ? resolve(homeDir) : homedir(), candFs.slice(2));
      } else if (candFs && !isAbsolute(candFs) && searchBase) {
        candFs = resolve(searchBase, candFs);
      }
      const candReal = candFs ? safeRealpath(candFs) : '';
      if (candReal) {
        entry = catalog._byRealPath.get(normalizePathCompare(candReal)) || null;
      }
    }
    if (!entry) {
      throw createSkillError(
        `Unauthorized or unavailable skill path "${rawPath}" in current scope.`,
        400,
        'invalid_skill_ref',
      );
    }
    pushUnique(entry);
  }

  if (resolved.length > MAX_DISPATCH_SKILLS) {
    throw createSkillError(
      `Too many combined skills attached (max ${MAX_DISPATCH_SKILLS}).`,
      400,
      'invalid_request',
    );
  }

  return resolved;
}

export function formatAttachedSkillsWorkerSection(
  skills = [],
  lang = 'en',
  {
    worktreePath = '',
    isStdinReview = false,
    isRemoteMirror = false,
    isClaudeReadonly = false,
  } = {},
) {
  const list = Array.isArray(skills) ? skills.filter((s) => s && s.name) : [];
  if (list.length === 0) return [];
  const isZh = lang === 'zh' || /^zh/i.test(String(lang || ''));

  const lines = [];
  if (isStdinReview) {
    lines.push(isZh ? '## 关联技能摘要（无盘只读模式）' : '## Referenced Skills Summary (Diskless Mode)');
    lines.push(
      isZh
        ? '当前处于无盘审查模式，无法读取磁盘文件；仅提供关联技能元数据供参考：'
        : 'Running in diskless mode without file read tools; metadata only is provided for reference:',
    );
    for (const s of list) {
      const desc = sanitizeInlineMeta(s.description || '', 160);
      lines.push(`- **${sanitizeInlineMeta(s.name, 80)}** (\`${sanitizeInlineMeta(s.sourceLabel || s.scope, 60)}\`)${desc ? ` - ${desc}` : ''}`);
    }
    lines.push('');
    return lines;
  }

  if (isRemoteMirror) {
    const mirrorSkills = list.filter((s) => s.scope === 'project' && s.relativePath);
    if (mirrorSkills.length === 0) return [];
    lines.push(isZh ? '## 按需关联的技能（Skills）' : '## Referenced Skills (Read On Demand)');
    lines.push(
      isZh
        ? '以下项目级技能已随镜像同步；请仅在需要时按相对路径使用 `Read` 读取对应 `SKILL.md`（未预加载全文以节省上下文）：'
        : 'Read the matching `SKILL.md` via `Read` using relative paths only when needed (full bodies are not preloaded):',
    );
    for (const s of mirrorSkills) {
      const desc = sanitizeInlineMeta(s.description || '', 160);
      lines.push(
        `- **${sanitizeInlineMeta(s.name, 80)}** (\`${sanitizeInlineMeta(s.sourceLabel || s.scope, 60)}\`): \`${normalizePosixRel(s.relativePath)}\`${desc ? ` — ${desc}` : ''}`,
      );
    }
    lines.push('');
    return lines;
  }

  lines.push(isZh ? '## 按需关联的技能（Skills）' : '## Referenced Skills (Read On Demand)');
  lines.push(
    isZh
      ? '以下技能与本次任务相关；请仅在需要时按路径使用 `read_file` 读取对应 `SKILL.md`（严禁预加载全部全文，仅按需读取）：'
      : 'The following skills apply to this task. Read the corresponding `SKILL.md` with `read_file` on demand only (full contents are intentionally not preloaded):',
  );
  if (isClaudeReadonly && list.some((s) => s.engines?.claudeReadonlyBlocked || s.scope === 'project')) {
    lines.push(
      isZh
        ? '> 注意：Claude Code 只读/评审模式强制 `--setting-sources user`，项目级 Skill 不会被原生自动发现；请严格遵守只读沙箱限制，不得尝试修改权限或放宽约束。'
        : '> Note: Claude Code read-only/review mode enforces `--setting-sources user`, so project-level skills are not natively auto-discovered. Keep all read-only sandbox restrictions intact.',
    );
  }
  for (const s of list) {
    const desc = sanitizeInlineMeta(s.description || '', 160);
    const targetPath =
      worktreePath && s.scope === 'project' && s.relativePath
        ? join(worktreePath, s.relativePath)
        : s.filePath || s.displayPath || '';
    const cleanTarget = sanitizeInlineMeta(targetPath, 400).replace(/`+/g, '');
    const linkSuffix = s.isLink ? (isZh ? ' [软链/Junction]' : ' [link/Junction]') : '';
    lines.push(
      `- **${sanitizeInlineMeta(s.name, 80)}** (\`${sanitizeInlineMeta(s.sourceLabel || s.scope, 60)}\`${linkSuffix}): \`${cleanTarget}\`${desc ? ` — ${desc}` : ''}`,
    );
  }
  lines.push('');
  return lines;
}

function copySkillTreeSafe({
  srcDir,
  dstDir,
  repoRootReal,
  worktreeReal,
  relPrefix,
  stats,
  visitedSrcDirs,
  depth,
}) {
  if (depth > MAX_SYNC_DEPTH || stats.syncedFiles >= MAX_SYNC_FILES) return;
  const srcLstat = safeLstat(srcDir);
  if (!srcLstat || srcLstat.isSymbolicLink() || !srcLstat.isDirectory()) {
    if (srcLstat?.isSymbolicLink()) stats.skippedLinks += 1;
    return;
  }
  const srcReal = safeRealpath(srcDir);
  if (!srcReal || !isPathWithin(srcReal, repoRootReal)) {
    stats.skippedLinks += 1;
    return;
  }
  const srcKey = normalizePathCompare(srcReal);
  if (visitedSrcDirs.has(srcKey)) return;
  visitedSrcDirs.add(srcKey);

  // Never traverse or write through a live or dangling symlink inside destination worktree
  if (!assertDestinationChainNoSymlinks(dstDir, worktreeReal)) {
    stats.skippedLinks += 1;
    return;
  }
  const dstLstat = safeLstat(dstDir);
  if (dstLstat && !dstLstat.isDirectory()) {
    return;
  }

  let entries = [];
  try {
    entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  } catch {
    return;
  }

  for (const ent of entries) {
    if (stats.syncedFiles >= MAX_SYNC_FILES) break;
    const name = ent?.name || '';
    if (!name || IGNORED_SYNC_NAMES.has(name) || name.includes('..') || CONTROL_CHAR_RE.test(name)) {
      continue;
    }
    const srcChild = join(srcDir, name);
    const dstChild = join(dstDir, name);
    const relChild = normalizePosixRel(`${relPrefix}/${name}`);
    const childLstat = safeLstat(srcChild);
    if (!childLstat) continue;
    if (childLstat.isSymbolicLink()) {
      stats.skippedLinks += 1;
      continue;
    }

    if (childLstat.isDirectory()) {
      copySkillTreeSafe({
        srcDir: srcChild,
        dstDir: dstChild,
        repoRootReal,
        worktreeReal,
        relPrefix: relChild,
        stats,
        visitedSrcDirs,
        depth: depth + 1,
      });
      continue;
    }

    if (!childLstat.isFile()) continue;
    if (childLstat.size > MAX_SYNC_FILE_BYTES) continue;

    const srcFileReal = safeRealpath(srcChild);
    if (!srcFileReal || !isPathWithin(srcFileReal, repoRootReal)) {
      stats.skippedLinks += 1;
      continue;
    }

    if (!assertDestinationChainNoSymlinks(dstChild, worktreeReal)) {
      stats.skippedLinks += 1;
      continue;
    }

    const dstChildLstat = safeLstat(dstChild);
    if (dstChildLstat && !dstChildLstat.isFile()) {
      continue;
    }

    if (dstChildLstat) {
      const dstChildReal = safeRealpath(dstChild);
      if (!dstChildReal || !isPathWithin(dstChildReal, worktreeReal)) {
        stats.skippedLinks += 1;
        continue;
      }
      // Compare bytes and mtime: preserve identical files and NEVER overwrite newer/equal worktree edits
      let srcBuf;
      let dstBuf;
      try {
        srcBuf = readFileSync(srcFileReal);
        dstBuf = readFileSync(dstChildReal);
      } catch {
        continue;
      }
      if (srcBuf.equals(dstBuf)) continue;
      if (dstChildLstat.mtimeMs >= childLstat.mtimeMs) {
        stats.skippedExisting += 1;
        continue;
      }
    }

    try {
      const dstParent = dirname(dstChild);
      if (!assertDestinationChainNoSymlinks(dstParent, worktreeReal)) {
        stats.skippedLinks += 1;
        continue;
      }
      mkdirSync(dstParent, { recursive: true });
      const parentReal = safeRealpath(dstParent);
      if (!parentReal || !isPathWithin(parentReal, worktreeReal)) {
        stats.skippedLinks += 1;
        continue;
      }
      const existed = Boolean(dstChildLstat);
      copyFileSync(srcFileReal, dstChild);
      stats.syncedFiles += 1;
      if (!existed) {
        stats.copiedNewRelPaths.push(relChild);
      }
    } catch {
      // Non-fatal best-effort sync
    }
  }
}

export function syncSkillsToWorktree({
  repoRoot = '',
  worktreePath = '',
  relDirs = WORKTREE_SYNC_SKILL_REL_DIRS,
} = {}) {
  const stats = {
    syncedFiles: 0,
    skippedExisting: 0,
    skippedLinks: 0,
    copiedNewRelPaths: [],
  };
  if (!repoRoot || !worktreePath) return stats;
  if (isBlockedWindowsDeviceOrUncPath(repoRoot) || isBlockedWindowsDeviceOrUncPath(worktreePath)) {
    return stats;
  }
  const repoRootReal = safeRealpath(repoRoot);
  const worktreeReal = safeRealpath(worktreePath);
  if (!repoRootReal || !worktreeReal) return stats;
  if (isBlockedWindowsDeviceOrUncPath(repoRootReal) || isBlockedWindowsDeviceOrUncPath(worktreeReal)) {
    return stats;
  }
  if (normalizePathCompare(repoRootReal) === normalizePathCompare(worktreeReal)) {
    return stats;
  }

  for (const rel of relDirs) {
    const cleanRel = normalizePosixRel(rel);
    if (!cleanRel || cleanRel.includes('..')) continue;
    const srcRoot = join(repoRootReal, cleanRel);
    const dstRoot = join(worktreeReal, cleanRel);
    if (!existsSync(srcRoot)) continue;
    const srcRootLstat = safeLstat(srcRoot);
    if (!srcRootLstat || srcRootLstat.isSymbolicLink() || !srcRootLstat.isDirectory()) {
      if (srcRootLstat?.isSymbolicLink()) stats.skippedLinks += 1;
      continue;
    }
    const srcRootReal = safeRealpath(srcRoot);
    if (!srcRootReal || !isPathWithin(srcRootReal, repoRootReal)) {
      stats.skippedLinks += 1;
      continue;
    }
    copySkillTreeSafe({
      srcDir: srcRootReal,
      dstDir: dstRoot,
      repoRootReal,
      worktreeReal,
      relPrefix: cleanRel,
      stats,
      visitedSrcDirs: new Set(),
      depth: 0,
    });
  }

  // IMPORTANT: Never write skill directories into shared $GIT_COMMON_DIR/info/exclude because linked
  // Git worktrees share that file with the main repository, which would hide new uncommitted skills
  // from `git status` and `git add` in the main checkout.
  return stats;
}

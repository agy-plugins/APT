import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { getAppDataDir, getGeminiDir } from './ls-client.mjs';

export const SKILL_TRIGGER_START = '[pt-skill-trigger:start]';
export const SKILL_TRIGGER_END = '[pt-skill-trigger:end]';

const SKILL_TRIGGER_BLOCK_RE = /\s*\[pt-skill-trigger:start\][\s\S]*?\[pt-skill-trigger:end\]/g;
const SLASH_CATALOG_TTL_MS = 15_000;
const MAX_HIERARCHY_DEPTH = 64;
const MAX_INHERITS_DEPTH = 12;
const WORKSPACE_DOT_DIRS = ['.agents', '.agent', '_agents', '_agent'];
const PLUGIN_MANIFEST_REL_PATHS = [
  'plugin.json',
  join('.antigravity-plugin', 'plugin.json'),
  join('.gemini-plugin', 'plugin.json'),
];
const VALID_SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

const SOURCE_LABELS = {
  workspace: { en: 'Workspace', 'zh-CN': '工作区', 'zh-TW': '工作區' },
  plugin: { en: 'Plugin', 'zh-CN': '插件', 'zh-TW': '外掛' },
  global: { en: 'Global', 'zh-CN': '全局', 'zh-TW': '全域' },
  builtin: { en: 'Built-in', 'zh-CN': '内置', 'zh-TW': '內建' },
  host: { en: 'Main Window', 'zh-CN': '主窗口命令', 'zh-TW': '主視窗命令' },
};

export const HOST_MAIN_WINDOW_COMMANDS = Object.freeze([
  {
    name: 'compact',
    command: '/compact',
    descriptions: {
      en: 'Compact conversation history into a checkpoint in the main window.',
      'zh-CN': '在主窗口压缩当前会话上下文并生成检查点。',
      'zh-TW': '在主視窗壓縮目前會話上下文並產生檢查點。',
    },
  },
  {
    name: 'goal',
    command: '/goal',
    descriptions: {
      en: 'Run an autonomous multi-step goal loop in the main window.',
      'zh-CN': '在主窗口开启持久目标驱动模式直至达成目标。',
      'zh-TW': '在主視窗開啟持久目標驅動模式直至達成目標。',
    },
  },
  {
    name: 'schedule',
    command: '/schedule',
    descriptions: {
      en: 'Create a recurring cron job or one-shot reminder in the main window.',
      'zh-CN': '在主窗口创建定时任务或一次性提醒。',
      'zh-TW': '在主視窗建立排程任務或一次性提醒。',
    },
  },
  {
    name: 'browser',
    command: '/browser',
    descriptions: {
      en: 'Launch the host interactive webview browser workflow in the main window.',
      'zh-CN': '在主窗口调用内置浏览器代理执行网页交互任务。',
      'zh-TW': '在主視窗呼叫內建瀏覽器代理執行網頁互動任務。',
    },
  },
  {
    name: 'plan',
    command: '/plan',
    descriptions: {
      en: 'Enter step-by-step planning mode in the main window.',
      'zh-CN': '在主窗口进入分步规划模式后再执行改动。',
      'zh-TW': '在主視窗進入分步規劃模式後再執行改動。',
    },
  },
  {
    name: 'grill-me',
    command: '/grill-me',
    descriptions: {
      en: 'Run an interactive Q&A interview to align design decisions in the main window.',
      'zh-CN': '在主窗口通过交互式追问对齐技术方案与设计决策。',
      'zh-TW': '在主視窗透過互動式追問對齊技術方案與設計決策。',
    },
  },
  {
    name: 'teamwork',
    command: '/teamwork',
    descriptions: {
      en: 'Coordinate a multi-agent team workflow in the main window.',
      'zh-CN': '在主窗口协同多个自主代理并行推进大型任务。',
      'zh-TW': '在主視窗協同多個自主代理平行推進大型任務。',
    },
  },
  {
    name: 'learn',
    command: '/learn',
    descriptions: {
      en: 'Persist a correction or reusable setup into memory via the main window.',
      'zh-CN': '在主窗口沉淀纠正经验与配置规范以供后续复用。',
      'zh-TW': '在主視窗沉澱糾正經驗與設定規範以供後續複用。',
    },
  },
  {
    name: 'boost',
    command: '/boost',
    descriptions: {
      en: 'Activate deep multi-perspective reasoning & verification in the main window.',
      'zh-CN': '在主窗口开启深度思考、多视角审查与严格验证模式。',
      'zh-TW': '在主視窗開啟深度思考、多視角審查與嚴格驗證模式。',
    },
  },
]);

const HOST_COMMAND_NAME_MAP = new Map(
  HOST_MAIN_WINDOW_COMMANDS.map((cmd) => [cmd.name.toLowerCase(), cmd]),
);

const slashCatalogCache = new Map();

export function resetSlashCatalogCache() {
  slashCatalogCache.clear();
}

function normalizeSlashLocale(locale = 'en') {
  const s = String(locale || '').trim();
  if (/^zh[-_](?:tw|hk|mo|hant)/i.test(s)) return 'zh-TW';
  if (/^zh/i.test(s)) return 'zh-CN';
  return 'en';
}

function pickLocalizedText(map, locale = 'en', fallback = '') {
  const loc = normalizeSlashLocale(locale);
  if (!map || typeof map !== 'object') return fallback;
  return map[loc] || map.en || fallback;
}

function uriToFsPath(uriOrPath) {
  if (!uriOrPath) return '';
  const s = String(uriOrPath).trim();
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
  return normalize(p);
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

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return '';
  }
}

function safeStat(targetPath) {
  try {
    return statSync(targetPath);
  } catch {
    return null;
  }
}

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function readPathStamp(targetPath) {
  const st = safeStat(targetPath);
  if (!st) return '-';
  const kind = st.isDirectory() ? 'd' : st.isFile() ? 'f' : 'o';
  return `${kind}:${Math.round(st.mtimeMs)}:${st.size}`;
}

function addWatchPath(watchMap, targetPath) {
  if (!targetPath || !watchMap) return;
  const key = resolve(targetPath);
  if (!watchMap.has(key)) {
    watchMap.set(key, readPathStamp(key));
  }
}

function stripJsonCommentsAndTrailingCommas(raw) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function readJsonFileSafe(filePath, watchMap = null) {
  addWatchPath(watchMap, filePath);
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    try {
      return JSON.parse(raw);
    } catch {
      return JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
    }
  } catch {
    return null;
  }
}

function unquoteYamlScalar(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < s.length; i++) {
      const ch = s[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const trailing = s.slice(i + 1).trim();
        if (!trailing || trailing.startsWith('#')) {
          return s
            .slice(1, i)
            .replace(/\\n/g, '\n')
            .replace(/\\t/g, '\t')
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, '\\');
        }
        break;
      }
    }
  }
  if (s.startsWith("'")) {
    for (let i = 1; i < s.length; i++) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") {
          i++;
          continue;
        }
        const trailing = s.slice(i + 1).trim();
        if (!trailing || trailing.startsWith('#')) {
          return s.slice(1, i).replace(/''/g, "'");
        }
        break;
      }
    }
  }
  return s.replace(/\s+#.*$/, '').trim();
}

function parseYamlBool(val) {
  if (typeof val === 'boolean') return val;
  const s = unquoteYamlScalar(val).toLowerCase();
  if (s === 'true') return true;
  if (s === 'false') return false;
  return null;
}

function collapseMultilineScalar(lines, style) {
  const nonEmptyIndents = lines
    .filter((l) => l.trim().length > 0)
    .map((l) => l.match(/^[ \t]*/)[0].length);
  const minIndent = nonEmptyIndents.length ? Math.min(...nonEmptyIndents) : 0;
  const stripped = lines.map((l) => (l.length >= minIndent ? l.slice(minIndent) : l.trim()));
  if (style.startsWith('|')) {
    return stripped
      .join('\n')
      .replace(/\s+$/g, '')
      .replace(/\n+/g, ' ')
      .trim();
  }
  // Folded scalar (> / >-)
  const paragraphs = [];
  let current = [];
  for (const line of stripped) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (current.length) {
        paragraphs.push(current.join(' '));
        current = [];
      }
    } else {
      current.push(trimmed);
    }
  }
  if (current.length) {
    paragraphs.push(current.join(' '));
  }
  return paragraphs.join(' ').trim();
}

export function parseSkillFrontmatter(rawMarkdown, fallbackName = '') {
  const text = String(rawMarkdown || '').replace(/^\uFEFF/, '');
  const fmMatch = text.match(/^---[ \t]*\r?\n([\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/);
  const fields = {};
  let body = text;

  if (fmMatch) {
    body = text.slice(fmMatch[0].length);
    const lines = String(fmMatch[1] || '').split(/\r?\n/);
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim() || /^\s*#/.test(line)) {
        i++;
        continue;
      }
      // Only parse top-level keys (column 0)
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) {
        i++;
        continue;
      }
      const key = kv[1].trim().toLowerCase();
      const rest = kv[2].trim();
      const restHeader = rest.startsWith('"') || rest.startsWith("'")
        ? rest
        : rest.replace(/\s+#.*$/, '').trim();
      const blockMatch = restHeader.match(/^([>|][+-]?\d*)$/);
      if (blockMatch) {
        const style = blockMatch[1];
        const blockLines = [];
        i++;
        while (i < lines.length) {
          const nextLine = lines[i];
          if (nextLine.trim() === '') {
            blockLines.push('');
            i++;
            continue;
          }
          if (/^[ \t]+/.test(nextLine)) {
            blockLines.push(nextLine);
            i++;
            continue;
          }
          break;
        }
        fields[key] = collapseMultilineScalar(blockLines, style);
        continue;
      }

      if (restHeader === '' || rest.startsWith('#')) {
        // Skip nested map/array children under this key
        fields[key] = '';
        i++;
        while (i < lines.length && (lines[i].trim() === '' || /^[ \t]+/.test(lines[i]))) {
          i++;
        }
        continue;
      }

      fields[key] = unquoteYamlScalar(rest);
      i++;
    }
  }

  const rawName = String(fields.name || '').trim() || String(fallbackName || '').trim();
  const disableSlashCommand = parseYamlBool(fields['disable-slash-command']) === true;
  const disableModelInvocation = parseYamlBool(fields['disable-model-invocation']) === true;

  let description = String(fields.description || '').trim();
  if (!description && body) {
    const bodyLines = body.split(/\r?\n/);
    for (const rawLine of bodyLines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('---') || line.startsWith('```')) continue;
      description = line.slice(0, 220);
      break;
    }
  }

  return {
    name: rawName,
    description,
    disableSlashCommand,
    disableModelInvocation,
  };
}

export function normalizeSkillNameToken(raw) {
  let token = String(raw || '').trim();
  if (token.startsWith('/')) token = token.slice(1);
  if (!token || !VALID_SKILL_NAME_RE.test(token)) return '';
  if (token.includes('..') || token.includes('/') || token.includes('\\')) return '';
  return token;
}

export function extractLeadingSlashCommand(text) {
  const s = String(text || '');
  const match = s.match(/^[ \t]*\/([a-zA-Z0-9][a-zA-Z0-9._:-]{0,127})(?=[ \t\r\n]|$)/m);
  if (!match) return null;
  const name = normalizeSkillNameToken(match[1]);
  if (!name) return null;
  const afterStart = match.index + match[0].length;
  const nextNl = s.indexOf('\n', afterStart);
  const argsText = (nextNl === -1 ? s.slice(afterStart) : s.slice(afterStart, nextNl)).trim();
  return {
    name,
    command: `/${name}`,
    argsText,
  };
}

export function isHostMainWindowCommand(nameOrCommand) {
  const token = normalizeSkillNameToken(nameOrCommand);
  if (!token) return false;
  return HOST_COMMAND_NAME_MAP.has(token.toLowerCase());
}

export function getHostCommandByName(nameOrCommand, locale = 'en') {
  const token = normalizeSkillNameToken(nameOrCommand);
  if (!token) return null;
  const entry = HOST_COMMAND_NAME_MAP.get(token.toLowerCase());
  if (!entry) return null;
  return {
    command: entry.command,
    name: entry.name,
    description: pickLocalizedText(entry.descriptions, locale),
    descriptions: { ...entry.descriptions },
    kind: 'host_command',
    executionMode: 'main_window',
    source: 'host',
    sourceLabel: pickLocalizedText(SOURCE_LABELS.host, locale, 'Main Window'),
    pluginId: '',
    pluginName: '',
  };
}

export function buildHostCommandsList(locale = 'en') {
  return HOST_MAIN_WINDOW_COMMANDS.map((entry) => ({
    command: entry.command,
    name: entry.name,
    description: pickLocalizedText(entry.descriptions, locale),
    descriptions: { ...entry.descriptions },
    kind: 'host_command',
    executionMode: 'main_window',
    source: 'host',
    sourceLabel: pickLocalizedText(SOURCE_LABELS.host, locale, 'Main Window'),
    pluginName: '',
  }));
}

export function formatSkillTriggerBlock(skill) {
  const name = normalizeSkillNameToken(skill?.name || '');
  const filePath = String(skill?.filePath || '').replace(/[\r\n\u0000]/g, '').trim();
  if (!name || !filePath) return '';
  return `\n\n${SKILL_TRIGGER_START}\n/${name} is a Slash Command skill. Read and follow the skill instructions at: ${filePath}\n${SKILL_TRIGGER_END}`;
}

export function stripSkillTriggerBlocks(text) {
  return String(text ?? '')
    .replace(SKILL_TRIGGER_BLOCK_RE, '')
    .trim();
}

function readGlobalConfigPlugins(geminiDir, watchMap) {
  const configPath = join(geminiDir, 'config', 'config.json');
  const parsed = readJsonFileSafe(configPath, watchMap);
  const plugins = parsed?.plugins && typeof parsed.plugins === 'object' ? parsed.plugins : {};
  return plugins;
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

function compilePatternList(patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return [];
  const compiled = [];
  for (const raw of patterns) {
    const p = String(raw || '').trim();
    if (!p || p.length > 160) continue;
    const looksRegex = /[.*+?^${}()|[\]\\]/.test(p);
    if (looksRegex) {
      try {
        compiled.push(new RegExp(`^(?:${p})$`, 'i'));
        continue;
      } catch {
        // Fall through to exact match
      }
    }
    const lower = p.toLowerCase();
    compiled.push({ test: (val) => String(val || '').toLowerCase() === lower });
  }
  return compiled;
}

function matchesEntryFilters(dirName, skillName, includeOnlyList, excludeList) {
  const candidates = [dirName, skillName].filter(Boolean);
  if (includeOnlyList && includeOnlyList.length > 0) {
    const matched = candidates.some((c) => includeOnlyList.some((re) => re.test(c)));
    if (!matched) return false;
  }
  if (excludeList && excludeList.length > 0) {
    const excluded = candidates.some((c) => excludeList.some((re) => re.test(c)));
    if (excluded) return false;
  }
  return true;
}

function scanSkillsDirectoryOneLevel({
  skillsRoot,
  allowedParentReal = '',
  source,
  sourceLabel,
  pluginId = '',
  pluginName = '',
  includeOnly = null,
  exclude = null,
  watchMap,
}) {
  addWatchPath(watchMap, skillsRoot);
  const rootStat = safeStat(skillsRoot);
  if (!rootStat || !rootStat.isDirectory()) return [];
  const rootReal = safeRealpath(skillsRoot);
  if (!rootReal) return [];
  if (allowedParentReal && !isPathWithin(rootReal, allowedParentReal)) return [];

  const includeList = compilePatternList(includeOnly);
  const excludeList = compilePatternList(exclude);

  let entries = [];
  try {
    entries = readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  } catch {
    return [];
  }

  const found = [];
  for (const entry of entries) {
    if (!entry?.name || entry.name.startsWith('.')) continue;
    const subDir = join(skillsRoot, entry.name);
    const subLstat = safeLstat(subDir);
    if (!subLstat) continue;
    const subStat = safeStat(subDir);
    if (!subStat || !subStat.isDirectory()) continue;

    // Prevent symlink traversal escaping the authorized skillsRoot
    const subReal = safeRealpath(subDir);
    if (!subReal || !isPathWithin(subReal, rootReal)) continue;

    const skillMdPath = join(subDir, 'SKILL.md');
    addWatchPath(watchMap, skillMdPath);
    const mdStat = safeStat(skillMdPath);
    if (!mdStat || !mdStat.isFile()) continue;

    const mdReal = safeRealpath(skillMdPath);
    if (!mdReal || !isPathWithin(mdReal, rootReal)) continue;

    let rawContent = '';
    try {
      rawContent = readFileSync(mdReal, 'utf8');
    } catch {
      continue;
    }

    const parsed = parseSkillFrontmatter(rawContent, entry.name);
    if (parsed.disableSlashCommand) continue;
    const cleanName = normalizeSkillNameToken(parsed.name);
    if (!cleanName) continue;

    if (!matchesEntryFilters(entry.name, cleanName, includeList, excludeList)) {
      continue;
    }

    found.push({
      command: `/${cleanName}`,
      name: cleanName,
      dirName: entry.name,
      description: parsed.description,
      kind: 'skill',
      executionMode: 'inline_skill',
      source,
      sourceLabel,
      pluginId,
      pluginName,
      disableModelInvocation: parsed.disableModelInvocation,
      filePath: mdReal,
    });
  }
  return found;
}

function scanPluginsDirectoryOneLevel({
  pluginsRoot,
  allowedParentReal = '',
  source = 'plugin',
  sourceLabel,
  globalPluginsMap,
  includeOnly = null,
  exclude = null,
  watchMap,
}) {
  addWatchPath(watchMap, pluginsRoot);
  const rootStat = safeStat(pluginsRoot);
  if (!rootStat || !rootStat.isDirectory()) return [];
  const rootReal = safeRealpath(pluginsRoot);
  if (!rootReal) return [];
  if (allowedParentReal && !isPathWithin(rootReal, allowedParentReal)) return [];

  const includeList = compilePatternList(includeOnly);
  const excludeList = compilePatternList(exclude);

  let entries = [];
  try {
    entries = readdirSync(pluginsRoot, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  } catch {
    return [];
  }

  const found = [];
  for (const entry of entries) {
    if (!entry?.name || entry.name.startsWith('.')) continue;
    const pluginDir = join(pluginsRoot, entry.name);
    const st = safeStat(pluginDir);
    if (!st || !st.isDirectory()) continue;
    const pluginReal = safeRealpath(pluginDir);
    if (!pluginReal || !isPathWithin(pluginReal, rootReal)) continue;

    if (!matchesEntryFilters(entry.name, entry.name, includeList, excludeList)) {
      continue;
    }

    const meta = resolvePluginMeta(pluginDir, globalPluginsMap, watchMap);
    if (!meta.enabled) continue;

    const skillsDir = join(pluginDir, 'skills');
    const skills = scanSkillsDirectoryOneLevel({
      skillsRoot: skillsDir,
      allowedParentReal: pluginReal,
      source,
      sourceLabel: sourceLabel || meta.pluginName,
      pluginId: meta.pluginId,
      pluginName: meta.pluginName,
      watchMap,
    });
    found.push(...skills);
  }
  return found;
}

function resolveConfiguredPath(rawPath, { anchorDir, repoBoundary, homeDir }) {
  const raw = String(rawPath || '').trim();
  if (!raw) return '';
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    const rest = raw.slice(1).replace(/^[/\\]+/, '');
    return resolve(homeDir, rest);
  }
  if (isAbsolute(raw)) {
    return resolve(raw);
  }
  if (anchorDir) {
    const fromAnchor = resolve(anchorDir, raw);
    if (existsSync(fromAnchor)) return fromAnchor;
  }
  if (repoBoundary) {
    const fromRepo = resolve(repoBoundary, raw);
    if (existsSync(fromRepo)) return fromRepo;
    return fromRepo;
  }
  return anchorDir ? resolve(anchorDir, raw) : '';
}

function processDeclaredJsonConfig({
  configPath,
  kind, // 'skills' | 'plugins'
  anchorDir,
  repoBoundary,
  homeDir,
  globalPluginsMap,
  source,
  sourceLabel,
  watchMap,
  visited = new Set(),
  depth = 0,
}) {
  addWatchPath(watchMap, configPath);
  if (depth > MAX_INHERITS_DEPTH) return [];
  const cfgStat = safeStat(configPath);
  if (!cfgStat || !cfgStat.isFile()) return [];
  const cfgReal = safeRealpath(configPath);
  if (!cfgReal) return [];
  const cfgKey = normalizePathCompare(cfgReal);
  if (visited.has(cfgKey)) return [];
  visited.add(cfgKey);

  const parsed = readJsonFileSafe(cfgReal, watchMap);
  if (!parsed || typeof parsed !== 'object') return [];

  const results = [];
  const topExclude = Array.isArray(parsed.exclude) ? parsed.exclude : [];
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  for (const item of entries) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    const resolvedDir = resolveConfiguredPath(rawPath, { anchorDir, repoBoundary, homeDir });
    if (!resolvedDir) continue;
    const includeOnly = Array.isArray(item?.include_only) ? item.include_only : null;
    const itemExclude = Array.isArray(item?.exclude) ? item.exclude : [];
    const exclude = topExclude.length || itemExclude.length ? [...topExclude, ...itemExclude] : null;
    if (kind === 'skills') {
      results.push(
        ...scanSkillsDirectoryOneLevel({
          skillsRoot: resolvedDir,
          source,
          sourceLabel,
          includeOnly,
          exclude,
          watchMap,
        }),
      );
    } else {
      results.push(
        ...scanPluginsDirectoryOneLevel({
          pluginsRoot: resolvedDir,
          source: 'plugin',
          sourceLabel,
          globalPluginsMap,
          includeOnly,
          exclude,
          watchMap,
        }),
      );
    }
  }

  const inherits = Array.isArray(parsed.inherits) ? parsed.inherits : [];
  for (const inh of inherits) {
    const rawPath = typeof inh === 'string' ? inh : inh?.path;
    const targetCfg = resolveConfiguredPath(rawPath, { anchorDir, repoBoundary, homeDir });
    if (!targetCfg) continue;
    const inheritedItems = processDeclaredJsonConfig({
      configPath: targetCfg,
      kind,
      anchorDir: dirname(targetCfg),
      repoBoundary,
      homeDir,
      globalPluginsMap,
      source,
      sourceLabel,
      watchMap,
      visited,
      depth: depth + 1,
    });
    const includeList = compilePatternList(inh?.include_only);
    const excludeList = compilePatternList(inh?.exclude);
    for (const skill of inheritedItems) {
      if (matchesEntryFilters(skill.dirName || skill.name, skill.name, includeList, excludeList)) {
        results.push(skill);
      }
    }
  }

  return results;
}

function collectWorkspaceHierarchyDirs(effectiveWorkDir, scopeBaseDir, watchMap) {
  const cleanWork = uriToFsPath(effectiveWorkDir);
  const cleanBase = uriToFsPath(scopeBaseDir);
  const startRaw = cleanWork || cleanBase;
  if (!startRaw) return { dirs: [], repoBoundary: '' };

  const startSt = safeStat(startRaw);
  if (!startSt || !startSt.isDirectory()) {
    if (cleanBase && cleanBase !== startRaw) {
      const baseSt = safeStat(cleanBase);
      if (baseSt && baseSt.isDirectory()) {
        return collectWorkspaceHierarchyDirs(cleanBase, cleanBase, watchMap);
      }
    }
    return { dirs: [], repoBoundary: '' };
  }

  const startResolved = resolve(startRaw);
  const baseResolved = cleanBase && safeStat(cleanBase)?.isDirectory() ? resolve(cleanBase) : '';

  // First determine whether startResolved lies inside a Git repository/worktree
  let gitRoot = '';
  let probe = startResolved;
  for (let i = 0; i < MAX_HIERARCHY_DEPTH; i++) {
    const dotGit = join(probe, '.git');
    addWatchPath(watchMap, dotGit);
    if (existsSync(dotGit)) {
      gitRoot = probe;
      break;
    }
    const parent = dirname(probe);
    if (!parent || parent === probe) break;
    probe = parent;
  }

  const dirs = [];
  if (gitRoot) {
    let cur = startResolved;
    for (let i = 0; i < MAX_HIERARCHY_DEPTH; i++) {
      dirs.push(cur);
      if (normalizePathCompare(cur) === normalizePathCompare(gitRoot)) break;
      const parent = dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
    return { dirs, repoBoundary: gitRoot };
  }

  if (baseResolved && isPathWithin(startResolved, baseResolved)) {
    let cur = startResolved;
    for (let i = 0; i < MAX_HIERARCHY_DEPTH; i++) {
      dirs.push(cur);
      if (normalizePathCompare(cur) === normalizePathCompare(baseResolved)) break;
      const parent = dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
    return { dirs, repoBoundary: baseResolved };
  }

  return {
    dirs: [startResolved],
    repoBoundary: startResolved,
  };
}

function toPublicSkill(skill) {
  return {
    command: skill.command,
    name: skill.name,
    description: skill.description || '',
    kind: 'skill',
    executionMode: 'inline_skill',
    source: skill.source,
    sourceLabel: skill.sourceLabel || '',
    pluginId: skill.pluginId || '',
    pluginName: skill.pluginName || '',
    disableModelInvocation: Boolean(skill.disableModelInvocation),
  };
}

function buildEffectiveCacheKey({ geminiDir, appDataDir, scopeKey, effectiveWorkDir, locale }) {
  return JSON.stringify([
    resolve(geminiDir || ''),
    resolve(appDataDir || ''),
    String(scopeKey || ''),
    effectiveWorkDir ? normalizePathCompare(effectiveWorkDir) : '',
    normalizeSlashLocale(locale),
  ]);
}

function isCatalogCacheValid(entry) {
  if (!entry) return false;
  if (Date.now() - entry.cachedAt >= SLASH_CATALOG_TTL_MS) return false;
  for (const [p, expectedStamp] of entry.watchEntries) {
    if (readPathStamp(p) !== expectedStamp) {
      return false;
    }
  }
  return true;
}

export function discoverSlashCatalog({
  scopeKey = '',
  baseDir = '',
  effectiveWorkDir = '',
  worktreePath = '',
  repoRoot = '',
  workspacePath = '',
  locale = 'en',
  geminiDir = '',
  appDataDir = '',
  homeDir = homedir(),
  forceRefresh = false,
} = {}) {
  const cleanGeminiDir = resolve(
    geminiDir || getGeminiDir(process.env, homeDir),
  );
  const cleanAppDataDir = resolve(
    appDataDir || getAppDataDir({ ...process.env, ANTIGRAVITY_GEMINI_DIR: cleanGeminiDir }, homeDir),
  );
  const normLocale = normalizeSlashLocale(locale);

  const workCandidates = [worktreePath, effectiveWorkDir, repoRoot, workspacePath, baseDir]
    .map((p) => uriToFsPath(p))
    .filter(Boolean);
  let resolvedWorkDir = '';
  for (const cand of workCandidates) {
    const st = safeStat(cand);
    if (st && st.isDirectory()) {
      resolvedWorkDir = resolve(cand);
      break;
    }
  }
  const cleanBaseDir = uriToFsPath(baseDir) || resolvedWorkDir;

  const cacheKey = buildEffectiveCacheKey({
    geminiDir: cleanGeminiDir,
    appDataDir: cleanAppDataDir,
    scopeKey,
    effectiveWorkDir: resolvedWorkDir,
    locale: normLocale,
  });

  if (!forceRefresh) {
    const cached = slashCatalogCache.get(cacheKey);
    if (isCatalogCacheValid(cached)) {
      return cached.result;
    }
  }

  const watchMap = new Map();
  const globalPluginsMap = readGlobalConfigPlugins(cleanGeminiDir, watchMap);
  const skillByNameLower = new Map();

  const registerSkill = (skill) => {
    if (!skill?.name) return;
    const key = skill.name.toLowerCase();
    if (!skillByNameLower.has(key)) {
      skillByNameLower.set(key, skill);
    }
  };

  const wsLabel = pickLocalizedText(SOURCE_LABELS.workspace, normLocale, 'Workspace');
  const pluginLabelDefault = pickLocalizedText(SOURCE_LABELS.plugin, normLocale, 'Plugin');
  const globalLabel = pickLocalizedText(SOURCE_LABELS.global, normLocale, 'Global');
  const builtinLabel = pickLocalizedText(SOURCE_LABELS.builtin, normLocale, 'Built-in');

  // L1 & L2: Workspace hierarchy (closest directory -> repository root / baseDir)
  const { dirs: wsDirs, repoBoundary } = collectWorkspaceHierarchyDirs(
    resolvedWorkDir,
    cleanBaseDir,
    watchMap,
  );
  const repoBoundaryReal = repoBoundary ? safeRealpath(repoBoundary) : '';

  // L1: Direct workspace skills & enabled plugins across hierarchy
  for (const dir of wsDirs) {
    const dirReal = safeRealpath(dir);
    const allowedWsParentReal = repoBoundaryReal || dirReal;
    for (const dotName of WORKSPACE_DOT_DIRS) {
      const dotDir = join(dir, dotName);
      addWatchPath(watchMap, dotDir);
      if (!safeStat(dotDir)?.isDirectory()) continue;
      const dotReal = safeRealpath(dotDir);
      if (!dotReal || (allowedWsParentReal && !isPathWithin(dotReal, allowedWsParentReal))) {
        continue;
      }

      const directSkills = scanSkillsDirectoryOneLevel({
        skillsRoot: join(dotDir, 'skills'),
        allowedParentReal: allowedWsParentReal,
        source: 'workspace',
        sourceLabel: wsLabel,
        watchMap,
      });
      for (const s of directSkills) registerSkill(s);

      const wsPlugins = scanPluginsDirectoryOneLevel({
        pluginsRoot: join(dotDir, 'plugins'),
        allowedParentReal: allowedWsParentReal,
        source: 'plugin',
        globalPluginsMap,
        watchMap,
      });
      for (const s of wsPlugins) registerSkill(s);
    }
  }

  // L2: Workspace declarative JSON configs (skills.json & plugins.json)
  for (const dir of wsDirs) {
    for (const dotName of WORKSPACE_DOT_DIRS) {
      const dotDir = join(dir, dotName);
      if (!safeStat(dotDir)?.isDirectory()) continue;

      const declSkills = processDeclaredJsonConfig({
        configPath: join(dotDir, 'skills.json'),
        kind: 'skills',
        anchorDir: dir,
        repoBoundary,
        homeDir,
        globalPluginsMap,
        source: 'workspace',
        sourceLabel: wsLabel,
        watchMap,
      });
      for (const s of declSkills) registerSkill(s);

      const declPlugins = processDeclaredJsonConfig({
        configPath: join(dotDir, 'plugins.json'),
        kind: 'plugins',
        anchorDir: dir,
        repoBoundary,
        homeDir,
        globalPluginsMap,
        source: 'plugin',
        sourceLabel: pluginLabelDefault,
        watchMap,
      });
      for (const s of declPlugins) registerSkill(s);
    }
  }

  // L3: Global discovery skills (~/.gemini/config/skills/*/SKILL.md)
  const globalConfigDir = join(cleanGeminiDir, 'config');
  const globalConfigReal = safeRealpath(globalConfigDir);
  const globalSkills = scanSkillsDirectoryOneLevel({
    skillsRoot: join(globalConfigDir, 'skills'),
    allowedParentReal: globalConfigReal,
    source: 'global',
    sourceLabel: globalLabel,
    watchMap,
  });
  for (const s of globalSkills) registerSkill(s);

  // L4: Global installed & enabled plugins (~/.gemini/config/plugins/<dir>/skills/*/SKILL.md)
  const globalPlugins = scanPluginsDirectoryOneLevel({
    pluginsRoot: join(globalConfigDir, 'plugins'),
    allowedParentReal: globalConfigReal,
    source: 'plugin',
    globalPluginsMap,
    watchMap,
  });
  for (const s of globalPlugins) registerSkill(s);

  // L5: Built-in customizations (<appDataDir>/builtin/skills & <appDataDir>/builtin/plugins)
  const builtinDir = join(cleanAppDataDir, 'builtin');
  const builtinReal = safeRealpath(builtinDir);
  const builtinSkills = scanSkillsDirectoryOneLevel({
    skillsRoot: join(builtinDir, 'skills'),
    allowedParentReal: builtinReal,
    source: 'builtin',
    sourceLabel: builtinLabel,
    watchMap,
  });
  for (const s of builtinSkills) registerSkill(s);

  const builtinPlugins = scanPluginsDirectoryOneLevel({
    pluginsRoot: join(builtinDir, 'plugins'),
    allowedParentReal: builtinReal,
    source: 'plugin',
    globalPluginsMap,
    watchMap,
  });
  for (const s of builtinPlugins) registerSkill(s);

  // L6 (lowest fallback): Global declarative JSON configs (~/.gemini/config/skills.json & plugins.json)
  const globalDeclSkills = processDeclaredJsonConfig({
    configPath: join(globalConfigDir, 'skills.json'),
    kind: 'skills',
    anchorDir: globalConfigDir,
    repoBoundary: globalConfigDir,
    homeDir,
    globalPluginsMap,
    source: 'global',
    sourceLabel: globalLabel,
    watchMap,
  });
  for (const s of globalDeclSkills) registerSkill(s);

  const globalDeclPlugins = processDeclaredJsonConfig({
    configPath: join(globalConfigDir, 'plugins.json'),
    kind: 'plugins',
    anchorDir: globalConfigDir,
    repoBoundary: globalConfigDir,
    homeDir,
    globalPluginsMap,
    source: 'plugin',
    sourceLabel: pluginLabelDefault,
    watchMap,
  });
  for (const s of globalDeclPlugins) registerSkill(s);

  const internalSkills = [...skillByNameLower.values()];
  const publicSkills = internalSkills.map(toPublicSkill);
  const hostCommands = buildHostCommandsList(normLocale);

  const result = {
    skills: publicSkills,
    hostCommands,
    commands: [...publicSkills, ...hostCommands],
    scopeKey: String(scopeKey || ''),
    effectiveWorkDir: resolvedWorkDir,
    locale: normLocale,
    // Internal index kept on server only (never serialized directly in API JSON responses)
    _skillIndex: skillByNameLower,
  };

  slashCatalogCache.set(cacheKey, {
    cachedAt: Date.now(),
    watchEntries: [...watchMap.entries()],
    result,
  });

  if (slashCatalogCache.size > 64) {
    const oldestKey = slashCatalogCache.keys().next().value;
    if (oldestKey !== undefined) slashCatalogCache.delete(oldestKey);
  }

  return result;
}

export function resolveAuthorizedSkill({
  skillName = '',
  messageText = '',
  scopeKey = '',
  baseDir = '',
  effectiveWorkDir = '',
  worktreePath = '',
  repoRoot = '',
  workspacePath = '',
  geminiDir = '',
  appDataDir = '',
  homeDir = homedir(),
  forceRefresh = false,
} = {}) {
  const rawExplicit = String(skillName || '').trim();
  let targetToken = '';
  const explicitRequested = Boolean(rawExplicit);

  if (explicitRequested) {
    targetToken = normalizeSkillNameToken(rawExplicit);
    if (!targetToken) {
      throw new Error('Invalid skill name.');
    }
  } else {
    const leading = extractLeadingSlashCommand(messageText);
    if (!leading) return null;
    if (isHostMainWindowCommand(leading.name)) return null;
    targetToken = leading.name;
  }

  const catalog = discoverSlashCatalog({
    scopeKey,
    baseDir,
    effectiveWorkDir,
    worktreePath,
    repoRoot,
    workspacePath,
    geminiDir,
    appDataDir,
    homeDir,
    forceRefresh,
  });

  const matched = catalog._skillIndex.get(targetToken.toLowerCase()) || null;
  if (!matched) {
    if (explicitRequested) {
      throw new Error(`Unauthorized or unavailable skill "/${targetToken}" in current scope.`);
    }
    return null;
  }

  const st = safeStat(matched.filePath);
  if (!st || !st.isFile()) {
    throw new Error(`Skill instruction file for "/${targetToken}" is unavailable.`);
  }

  return {
    name: matched.name,
    command: matched.command,
    filePath: matched.filePath,
    source: matched.source,
    pluginName: matched.pluginName || '',
  };
}

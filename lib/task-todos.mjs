/**
 * Pure zero-dependency Markdown todo scanning, structural subtree analysis,
 * and lossless line-level CRUD engine for task dossiers and external checklists.
 *
 * Line endings (CRLF/LF), trailing spaces, indented fenced code blocks, and
 * nested note lines are preserved without injecting inline HTML comment IDs.
 * Every todo item is addressed by its deterministic anchor `todoId = "<lineHash16>#<occurrence>"`.
 */

import { createHash } from 'node:crypto';

export const TASK_TODO_TEXT_MAX_LEN = 500;
export const TASK_TODO_NOTE_MAX_LEN = 1000;
export const TASK_TODO_NOTES_MAX_COUNT = 20;
export const TASK_TODO_ITEMS_MAX_COUNT = 50;
export const TASK_TODO_DELETE_MAX_COUNT = 20;
export const TASK_TODO_BATCH_MAX_OPS = 50;
export const TASK_TODO_LIST_DEFAULT_LIMIT = 50;
export const TASK_TODO_LIST_MAX_LIMIT = 200;

export const TASK_TODO_LINE_RE = /^(\s*)([-*+])\s+\[([ xX])\]\s+(.+)$/;

function matchTodoCheckboxLine(line) {
  const m = TASK_TODO_LINE_RE.exec(line);
  if (!m) return null;
  const text = m[4].trimEnd();
  if (!text) return null;
  return {
    indent: m[1],
    marker: m[2],
    checked: m[3].toLowerCase() === 'x',
    text,
  };
}
export const TASK_TODO_THREAD_REF_RE = /(?<![a-zA-Z0-9_-])(thr-\d+)(?![a-zA-Z0-9_-])/gi;
export const TASK_TODO_ACTIONS = new Set([
  'toggle_todo',
  'add_todo',
  'edit_todo',
  'delete_todo',
  'reorder_todo',
]);
export const TODO_CRUD_ACTIONS = new Set(['list', 'insert', 'update', 'delete', 'batch']);

export const DOSSIER_LOCALE_ZH_RE = /[\u4e00-\u9fff]/;
export const DOSSIER_SECTION_ORDER = ['background', 'solution', 'timeline', 'todos', 'docs'];
export const DOSSIER_SECTION_DEFS = {
  background: {
    zh: '背景与目标',
    en: 'Background & Goals',
    placeholderZh: '_暂无背景说明_',
    placeholderEn: '_No background details yet._',
    aliases: [
      '背景与目标',
      '背景',
      '目标与背景',
      'background & goals',
      'background',
      'goals',
    ],
  },
  solution: {
    zh: '解决方案',
    en: 'Solution',
    placeholderZh: '_待补充方案_',
    placeholderEn: '_No solution documented yet._',
    aliases: ['解决方案', '方案设计', '技术方案', 'solution', 'design', 'architecture'],
  },
  timeline: {
    zh: '处理经过（时间线）',
    en: 'Timeline',
    placeholderZh: '_暂无处理记录_',
    placeholderEn: '_No timeline entries yet._',
    aliases: [
      '处理经过（时间线）',
      '处理经过(时间线)',
      '处理经过',
      '时间线',
      '进展时间线',
      'timeline',
      'progress timeline',
      'activity',
    ],
  },
  todos: {
    zh: '当前待办与路线图',
    en: 'Roadmap & Todos',
    placeholderZh: '_暂无待办条目（使用 `- [ ] ...` 添加）_',
    placeholderEn: '_No roadmap items yet (add `- [ ] ...`)._',
    aliases: [
      '当前待办与路线图',
      '待办与路线图',
      '待办事项',
      '路线图',
      '當前待辦與路線圖',
      '待辦與路線圖',
      '待辦事項',
      '路線圖',
      'current todos & roadmap',
      'current roadmap & todos',
      'roadmap & todos',
      'todos & roadmap',
      'roadmap',
      'todos',
      'todo',
      'checklist',
    ],
  },
  docs: {
    zh: '关联文档与链接',
    en: 'Linked Docs & References',
    placeholderZh: '_暂无关联文档_',
    placeholderEn: '_No linked docs yet._',
    aliases: [
      '关联文档与链接',
      '关联文档',
      '参考文档',
      'linked docs & references',
      'linked docs',
      'documents & references',
      'references',
      'docs',
    ],
  },
};

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TODO_LINE_HASH_HEX_RE = /^[0-9a-f]+$/i;
const VALID_TODO_STATUS_FILTERS = new Set(['all', 'open', 'done']);

/**
 * Create a structured dossier/todo error carrying optional `code` and `statusCode`.
 */
export function buildDossierError(message, { code = '', statusCode = 400 } = {}) {
  const err = new Error(message);
  if (code) err.code = code;
  if (statusCode) err.statusCode = statusCode;
  return err;
}

/**
 * Normalize CRLF/CR line endings to LF.
 */
export function normalizeEol(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Compute SHA-256 over EOL-normalized Markdown content.
 */
export function computeDossierContentSha256(content) {
  if (content === undefined || content === null) return '';
  const norm = normalizeEol(String(content));
  return createHash('sha256').update(norm, 'utf8').digest('hex');
}

/**
 * Compute the 16-char SHA-256 hex anchor for a single raw Markdown line.
 */
export function computeTodoLineHash16(rawLine) {
  return createHash('sha256').update(String(rawLine ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * Split text into parallel `lines` and `eols` arrays preserving `\r\n`, `\r`, `\n`, or trailing `""`.
 */
export function splitLinesPreservingEol(rawText) {
  const text = String(rawText ?? '');
  if (!text) return { lines: [], eols: [] };
  const lines = [];
  const eols = [];
  const re = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[0] === '' && m.index === text.length) break;
    lines.push(m[1]);
    eols.push(m[2]);
    if (m.index + m[0].length >= text.length) break;
  }
  return { lines, eols };
}

function detectDominantEol(rawText, preferLf = false) {
  if (preferLf) return '\n';
  return String(rawText ?? '').includes('\r\n') ? '\r\n' : '\n';
}

function joinLinesPreservingEol(lines, eols) {
  let out = '';
  for (let i = 0; i < lines.length; i += 1) {
    out += `${lines[i] ?? ''}${eols[i] ?? ''}`;
  }
  return out;
}

/**
 * Advance fenced code block parser state across one Markdown line.
 */
export function stepFenceState(line, state) {
  const trimmed = String(line || '').trim();
  if (!state) {
    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (!openMatch) return null;
    const fence = openMatch[1];
    const ch = fence[0];
    if (ch === '`' && openMatch[2].includes('`')) return null;
    return { ch, len: fence.length };
  }
  const closeMatch = new RegExp(`^${state.ch}{${state.len},}\\s*$`).test(trimmed);
  return closeMatch ? null : state;
}

/**
 * Strip trailing whitespace and closing ATX `#` characters linearly from right to left.
 */
export function stripTrailingHeadingHashes(str) {
  const s = String(str ?? '').trimEnd();
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 35 /* '#' */) {
    end -= 1;
  }
  return s.slice(0, end).trim();
}

/**
 * Strip trailing LF (`\n`) characters linearly in O(trailing newlines) time.
 */
export function trimTrailingNewlines(str) {
  const s = String(str ?? '');
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 10 /* '\n' */) {
    end -= 1;
  }
  return end === s.length ? s : s.slice(0, end);
}

/**
 * Strip both leading and trailing LF (`\n`) characters linearly without tail-quantifier regex backtracking.
 */
export function trimEdgeNewlines(str) {
  const s = String(str ?? '');
  let start = 0;
  let end = s.length;
  while (start < end && s.charCodeAt(start) === 10 /* '\n' */) start += 1;
  while (end > start && s.charCodeAt(end - 1) === 10 /* '\n' */) end -= 1;
  return start === 0 && end === s.length ? s : s.slice(start, end);
}

/**
 * Map a Markdown heading title to a canonical dossier section key when recognized.
 */
export function resolveDossierSectionKeyFromHeading(headingText) {
  let s = String(headingText ?? '').trimEnd();
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 35 /* '#' */) {
    end -= 1;
  }
  if (end < s.length) {
    s = s.slice(0, end).trimEnd();
  }
  end = s.length;
  if (
    end > 0 &&
    (s.charCodeAt(end - 1) === 58 /* ':' */ || s.charCodeAt(end - 1) === 0xFF1A /* '：' */)
  ) {
    while (
      end > 0 &&
      (s.charCodeAt(end - 1) === 58 /* ':' */ || s.charCodeAt(end - 1) === 0xFF1A /* '：' */)
    ) {
      end -= 1;
    }
    s = s.slice(0, end).trimEnd();
  }
  const norm = s.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!norm) return '';
  for (const key of DOSSIER_SECTION_ORDER) {
    if (DOSSIER_SECTION_DEFS[key].aliases.includes(norm)) {
      return key;
    }
  }
  return '';
}

/**
 * Detect primary prose language (`'zh'` or `'en'`) from task metadata and/or text.
 */
export function detectDossierLang(task, extraText = '') {
  const sample = `${task?.title || ''} ${task?.summary || ''} ${extraText || ''}`;
  return DOSSIER_LOCALE_ZH_RE.test(sample) ? 'zh' : 'en';
}

/**
 * Return true if a line equals one of the localized empty-section placeholder lines.
 */
export function isDossierPlaceholderTextLine(line) {
  const s = String(line || '').trim();
  if (!s) return false;
  for (const def of Object.values(DOSSIER_SECTION_DEFS)) {
    if (s === def.placeholderZh || s === def.placeholderEn) return true;
  }
  return false;
}

export function trimEdgeBlankLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return lines.slice(start, end);
}

export function detectTodoPriorityTag(rawText) {
  const s = String(rawText || '');
  if (!s) return '';
  if (/(?<![a-zA-Z0-9])P0(?![a-zA-Z0-9])/i.test(s)) return 'P0';
  if (/最优先|最優先/.test(s)) return '最优先';
  if (/(?<![a-zA-Z0-9])P1(?![a-zA-Z0-9])/i.test(s)) return 'P1';
  if (/选拍|選拍/.test(s)) return '选拍';
  return '';
}

export function extractTodoLinkedThreadIds(rawText) {
  const s = String(rawText || '');
  if (!s) return [];
  const out = [];
  const seen = new Set();
  TASK_TODO_THREAD_REF_RE.lastIndex = 0;
  let m;
  while ((m = TASK_TODO_THREAD_REF_RE.exec(s)) !== null) {
    const tid = m[1].toLowerCase();
    if (!seen.has(tid)) {
      seen.add(tid);
      out.push(tid);
    }
  }
  return out;
}

/**
 * Extract first top-level Markdown H1 heading outside fenced code blocks.
 */
export function extractMarkdownDocumentTitle(markdown, fallbackTitle = '') {
  const lines = normalizeEol(markdown || '').split('\n');
  let fence = null;
  for (const line of lines) {
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    const h1 = /^#\s+(.+)$/.exec(line);
    if (h1) {
      const cleaned = stripTrailingHeadingHashes(h1[1]);
      if (cleaned) return cleaned;
    }
  }
  return String(fallbackTitle || '').trim();
}

export function measureTodoIndentWidth(line) {
  const m = /^([ \t]*)/.exec(String(line || ''));
  if (!m) return 0;
  let width = 0;
  for (const ch of m[1]) {
    width += ch === '\t' ? 4 : 1;
  }
  return width;
}

export function validateTodoTextInput(rawText) {
  if (typeof rawText !== 'string') {
    throw buildDossierError('Todo `text` must be a non-empty string.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (CONTROL_CHAR_RE.test(rawText)) {
    throw buildDossierError(
      'Invalid todo `text`: newlines and control characters are not allowed.',
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  const cleanText = rawText.replace(/\u00b7+/g, '-').trim();
  if (!cleanText) {
    throw buildDossierError('Todo `text` cannot be empty.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (cleanText.length > TASK_TODO_TEXT_MAX_LEN) {
    throw buildDossierError(
      `Todo \`text\` must not exceed ${TASK_TODO_TEXT_MAX_LEN} characters.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  return cleanText;
}

export function validateTodoNoteLineInput(rawNote, fieldName = 'note') {
  if (typeof rawNote !== 'string') {
    throw buildDossierError(`\`${fieldName}\` must be a non-empty string.`, {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (CONTROL_CHAR_RE.test(rawNote)) {
    throw buildDossierError(
      `Invalid \`${fieldName}\`: newlines and control characters are not allowed.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  const clean = rawNote.replace(/\u00b7+/g, '-').trim();
  if (!clean) {
    throw buildDossierError(`\`${fieldName}\` cannot be empty.`, {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const withoutBullet = clean.replace(/^[-*+]\s+(?=\S)/, '').trim();
  if (!withoutBullet) {
    throw buildDossierError(`\`${fieldName}\` cannot be empty.`, {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (/^\[([ xX])\]\s+/.test(withoutBullet) || /^[-*+]\s+\[([ xX])\]\s+/.test(clean)) {
    throw buildDossierError(
      `Invalid \`${fieldName}\`: note lines cannot use task checkbox syntax \`- [ ]\`.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  if (withoutBullet.length > TASK_TODO_NOTE_MAX_LEN) {
    throw buildDossierError(
      `\`${fieldName}\` must not exceed ${TASK_TODO_NOTE_MAX_LEN} characters.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  return withoutBullet;
}

export function validateTodoNotesArray(rawNotes, fieldName = 'notes') {
  if (rawNotes === undefined) return undefined;
  if (!Array.isArray(rawNotes)) {
    throw buildDossierError(`\`${fieldName}\` must be an array of non-empty strings.`, {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (rawNotes.length > TASK_TODO_NOTES_MAX_COUNT) {
    throw buildDossierError(
      `\`${fieldName}\` cannot contain more than ${TASK_TODO_NOTES_MAX_COUNT} note lines.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  return rawNotes.map((entry, idx) => validateTodoNoteLineInput(entry, `${fieldName}[${idx}]`));
}

export function parseNonNegativeIntSelector(val, fieldName) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number') {
    if (!Number.isInteger(val) || val < 0) {
      throw buildDossierError(`Invalid \`${fieldName}\`: expected a non-negative integer.`, {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    return val;
  }
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    if (Number.isSafeInteger(n) && n >= 0) return n;
  }
  throw buildDossierError(`Invalid \`${fieldName}\`: expected a non-negative integer.`, {
    code: 'invalid_request',
    statusCode: 400,
  });
}

export function parseOptionalBooleanStrict(val, fieldName) {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
  }
  throw buildDossierError(`Invalid \`${fieldName}\`: expected a boolean.`, {
    code: 'invalid_request',
    statusCode: 400,
  });
}

export function parseTodoLineHashSelector(rawVal, fieldName = 'lineHash') {
  if (rawVal === undefined || rawVal === null || rawVal === '') {
    return { hash: '', occ: null };
  }
  if (typeof rawVal !== 'string' || CONTROL_CHAR_RE.test(rawVal)) {
    throw buildDossierError(`Invalid \`${fieldName}\`: expected a non-empty hex string.`, {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const trimmed = rawVal.trim().toLowerCase();
  if (!trimmed) {
    throw buildDossierError(`Invalid \`${fieldName}\`: cannot be empty.`, {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    const hashPart = trimmed.slice(0, hashIdx);
    const occPart = trimmed.slice(hashIdx + 1);
    if (!TODO_LINE_HASH_HEX_RE.test(hashPart) || !/^\d+$/.test(occPart)) {
      throw buildDossierError(`Invalid \`${fieldName}\`: malformed occurrence selector.`, {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    const occ = Number(occPart);
    if (!Number.isSafeInteger(occ) || occ < 0) {
      throw buildDossierError(
        `Invalid \`${fieldName}\`: occurrence must be a non-negative integer.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }
    return { hash: hashPart, occ };
  }
  if (!TODO_LINE_HASH_HEX_RE.test(trimmed)) {
    throw buildDossierError(`Invalid \`${fieldName}\`: expected a valid hex string.`, {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  return { hash: trimmed, occ: null };
}

export function attachTodoOccurrences(todos) {
  const counts = new Map();
  return todos.map((td) => {
    const occ = counts.get(td.lineHash) || 0;
    counts.set(td.lineHash, occ + 1);
    return { ...td, occurrence: occ };
  });
}

export function resolveTodoSelector(
  todosWithOcc,
  { todoIndex = null, lineIndex = null, hash = '', occ = null } = {},
) {
  let target = null;
  if (todoIndex !== null) {
    target = todosWithOcc.find((td) => td.todoIndex === todoIndex) || null;
    if (target && lineIndex !== null && target.lineIndex !== lineIndex) {
      target = null;
    }
  } else if (lineIndex !== null) {
    target = todosWithOcc.find((td) => td.lineIndex === lineIndex) || null;
  } else if (hash) {
    if (occ !== null) {
      target = todosWithOcc.find((td) => td.lineHash === hash && td.occurrence === occ) || null;
    } else {
      target = todosWithOcc.find((td) => td.lineHash === hash) || null;
    }
  }
  if (!target) return null;
  if (hash && target.lineHash !== hash) return null;
  if (occ !== null && target.occurrence !== occ) return null;
  return target;
}

function computeTodoLineBlocks(scanned, { includeLines = true } = {}) {
  const lines = scanned?.lines || [];
  const todos = scanned?.todos || [];
  const boundEnd =
    !scanned?.includeAllSections && scanned?.hasTodosSection
      ? scanned.endLineIndex
      : lines.length;
  const blocks = [];

  for (let k = 0; k < todos.length; k += 1) {
    const td = todos[k];
    const start = td.lineIndex;
    const baseIndent = measureTodoIndentWidth(td.indent);
    let blockEnd = start + 1;
    let fence = null;

    for (let j = start + 1; j < boundEnd; j += 1) {
      const line = lines[j];
      if (fence !== null) {
        fence = stepFenceState(line, fence);
        blockEnd = j + 1;
        continue;
      }
      if (!line.trim()) {
        continue;
      }
      const nextFence = stepFenceState(line, null);
      if (nextFence !== null) {
        if (measureTodoIndentWidth(line) <= baseIndent) {
          break;
        }
        fence = nextFence;
        blockEnd = j + 1;
        continue;
      }
      if (/^\s{0,3}#{1,6}\s+\S/.test(line)) {
        break;
      }
      const lineIndent = measureTodoIndentWidth(line);
      if (lineIndent <= baseIndent) {
        break;
      }
      blockEnd = j + 1;
    }

    blocks.push({
      todoIndex: td.todoIndex,
      lineIndex: start,
      indentWidth: baseIndent,
      start,
      end: blockEnd,
      lines: includeLines ? lines.slice(start, blockEnd) : null,
    });
  }
  return blocks;
}

function hasSiblingGroupBreakBetween(lines, prevBlock, currBlock, prevTodo, currTodo) {
  if (!prevTodo || !currTodo) return true;
  if (prevTodo.parentTodoIndex !== currTodo.parentTodoIndex) return true;
  if (prevTodo.indentWidth !== currTodo.indentWidth) return true;
  if (currTodo.todoIndex !== prevTodo.subtreeEndIndex) return true;

  const w = currTodo.indentWidth;
  let fence = null;
  for (let j = prevBlock.end; j < currBlock.start; j += 1) {
    const line = lines[j];
    if (fence !== null) {
      fence = stepFenceState(line, fence);
      continue;
    }
    const nextFence = stepFenceState(line, null);
    if (nextFence !== null) {
      if (w > 0 && measureTodoIndentWidth(line) < w) {
        return true;
      }
      fence = nextFence;
      continue;
    }
    if (!line.trim()) {
      continue;
    }
    if (/^\s{0,3}#{1,6}\s+\S/.test(line)) {
      return true;
    }
    if (measureTodoIndentWidth(line) < w) {
      return true;
    }
  }
  return false;
}

function annotateTodoHierarchyAndBlocks(scanned, { includeBlockLines = true } = {}) {
  const lines = scanned?.lines || [];
  const rawTodos = scanned?.todos || [];
  if (rawTodos.length === 0) {
    return { todos: [], blocks: [] };
  }

  const blocks = computeTodoLineBlocks(scanned, { includeLines: includeBlockLines });
  const ancestorStack = [];
  const enriched = [];

  for (let k = 0; k < rawTodos.length; k += 1) {
    const td = rawTodos[k];
    const blk = blocks[k];
    const w = blk.indentWidth;
    while (
      ancestorStack.length > 0 &&
      (td.lineIndex >= ancestorStack[ancestorStack.length - 1].blockEnd ||
        ancestorStack[ancestorStack.length - 1].indentWidth >= w)
    ) {
      ancestorStack.pop();
    }
    const parentTodoIndex =
      ancestorStack.length > 0 ? ancestorStack[ancestorStack.length - 1].todoIndex : null;
    const depth = ancestorStack.length;
    let subtreeEndIndex = k + 1;
    while (subtreeEndIndex < rawTodos.length && rawTodos[subtreeEndIndex].lineIndex < blk.end) {
      subtreeEndIndex += 1;
    }
    enriched.push({
      ...td,
      indentWidth: w,
      depth,
      parentTodoIndex,
      siblingGroupId: 0,
      subtreeEndIndex,
      childCount: Math.max(0, subtreeEndIndex - k - 1),
    });
    ancestorStack.push({ todoIndex: k, indentWidth: w, blockEnd: blk.end });
  }

  const lastByBucket = new Map();
  let nextGroupId = 0;
  for (let k = 0; k < enriched.length; k += 1) {
    const curr = enriched[k];
    const bucketKey = `${curr.parentTodoIndex === null ? 'root' : curr.parentTodoIndex}:${curr.indentWidth}`;
    const prevBucket = lastByBucket.get(bucketKey) || null;
    let groupId;
    if (
      prevBucket &&
      !hasSiblingGroupBreakBetween(
        lines,
        blocks[prevBucket.lastIndex],
        blocks[k],
        enriched[prevBucket.lastIndex],
        curr,
      )
    ) {
      groupId = prevBucket.groupId;
    } else {
      groupId = nextGroupId;
      nextGroupId += 1;
    }
    curr.siblingGroupId = groupId;
    lastByBucket.set(bucketKey, { lastIndex: k, groupId });
  }

  return { todos: enriched, blocks };
}

/**
 * Fence-aware scan of Markdown checkboxes, indented hierarchy (`blocks[k]`), note lines,
 * headings index, and stable line anchors (`todoId = "<lineHash16>#<occurrence>"`).
 */
export function scanMarkdownTodos(
  markdown,
  { includeAllSections = false, linesOverride = null, lightweight = false } = {},
) {
  const hasLinesOverride = Array.isArray(linesOverride);
  const normText = hasLinesOverride ? '' : normalizeEol(markdown || '');
  const includeAll = Boolean(includeAllSections);
  const lines = hasLinesOverride ? linesOverride : (normText ? normText.split('\n') : []);
  if (lines.length === 0) {
    return {
      lines: [],
      todos: [],
      blocks: [],
      sections: [],
      headings: [],
      hasTodosSection: false,
      headingLineIndex: -1,
      startLineIndex: -1,
      endLineIndex: -1,
      includeAllSections: includeAll,
      todosSection: {
        found: false,
        headingLineIndex: -1,
        headingLevel: 0,
        startLineIndex: -1,
        endLineIndex: -1,
      },
    };
  }
  let fence = null;
  let inTodosSectionNow = false;
  let currentSectionGroup = '';
  let currentSectionHeading = '';
  let currentSectionOrder = 0;
  const todosSection = {
    found: false,
    headingLineIndex: -1,
    headingLevel: 0,
    startLineIndex: -1,
    endLineIndex: -1,
  };
  const headings = [];
  const openHeadingsStack = [];
  const sectionItems = [];
  const docItems = [];
  const allItems = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }

    const hMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (hMatch) {
      const headingRaw = hMatch[2].trimEnd();
      if (!headingRaw) continue;
      const level = hMatch[1].length;
      const headingTitle = stripTrailingHeadingHashes(headingRaw);
      const secKey = resolveDossierSectionKeyFromHeading(headingRaw);
      while (
        openHeadingsStack.length > 0 &&
        openHeadingsStack[openHeadingsStack.length - 1].level >= level
      ) {
        const closed = openHeadingsStack.pop();
        closed.endLineIndex = i;
      }
      if (level === 1) {
        currentSectionGroup = '';
        currentSectionHeading = '';
      } else if (level === 2) {
        currentSectionGroup = headingTitle;
        currentSectionHeading = '';
        currentSectionOrder += 1;
      } else if (level === 3) {
        currentSectionHeading = headingTitle;
        currentSectionOrder += 1;
      }
      const headingMeta = {
        lineIndex: i,
        level,
        title: headingTitle,
        group: currentSectionGroup,
        heading: currentSectionHeading,
        order: currentSectionOrder,
        secKey,
        startLineIndex: i + 1,
        endLineIndex: lines.length,
        inTodosSection: false,
      };
      if (!todosSection.found) {
        if (level <= 3 && secKey === 'todos') {
          todosSection.found = true;
          todosSection.headingLineIndex = i;
          todosSection.headingLevel = level;
          todosSection.startLineIndex = i + 1;
          todosSection.endLineIndex = lines.length;
          inTodosSectionNow = true;
          headingMeta.inTodosSection = true;
        }
      } else if (inTodosSectionNow) {
        if (level <= todosSection.headingLevel || (secKey && secKey !== 'todos')) {
          todosSection.endLineIndex = i;
          inTodosSectionNow = false;
        } else {
          headingMeta.inTodosSection = true;
        }
      }
      headings.push(headingMeta);
      openHeadingsStack.push(headingMeta);
      continue;
    }

    const cbMatch = matchTodoCheckboxLine(line);
    if (!cbMatch) continue;

    const item = {
      todoIndex: 0,
      lineIndex: i,
      indent: cbMatch.indent,
      marker: cbMatch.marker,
      checked: cbMatch.checked,
      text: cbMatch.text,
      rawLine: line,
      lineHash: lightweight ? '' : computeTodoLineHash16(line),
      inTodosSection: inTodosSectionNow,
      sectionGroup: currentSectionGroup,
      sectionHeading: currentSectionHeading,
      sectionOrder: currentSectionOrder,
      noteLines: [],
      priorityTag: lightweight ? null : detectTodoPriorityTag(cbMatch.text),
      linkedThreadIds: lightweight ? [] : extractTodoLinkedThreadIds(cbMatch.text),
    };

    allItems.push(item);
    if (inTodosSectionNow) {
      sectionItems.push(item);
    } else if (!todosSection.found) {
      docItems.push(item);
    }
  }

  const picked = includeAll ? allItems : (todosSection.found ? sectionItems : docItems);
  const indexedTodos = picked.map((item, idx) => ({
    ...item,
    todoIndex: idx,
    inTodosSection: includeAll ? Boolean(item.inTodosSection) : todosSection.found,
  }));
  const annotated = annotateTodoHierarchyAndBlocks(
    {
      lines,
      todos: indexedTodos,
      hasTodosSection: todosSection.found,
      endLineIndex: todosSection.endLineIndex,
      includeAllSections: includeAll,
    },
    { includeBlockLines: !lightweight },
  );

  if (lightweight) {
    const finalTodos = annotated.todos.map((td) => ({
      ...td,
      occurrence: 0,
      selector: '',
      todoId: '',
      parentTodoId: null,
    }));
    return {
      lines,
      todos: finalTodos,
      blocks: annotated.blocks,
      sections: [],
      headings,
      hasTodosSection: todosSection.found,
      headingLineIndex: todosSection.headingLineIndex,
      startLineIndex: todosSection.startLineIndex,
      endLineIndex: todosSection.endLineIndex,
      includeAllSections: includeAll,
      todosSection,
    };
  }

  const counts = new Map();
  const tempSelectors = annotated.todos.map((td) => {
    const occ = counts.get(td.lineHash) || 0;
    counts.set(td.lineHash, occ + 1);
    return { occ, selector: `${td.lineHash}#${occ}` };
  });

  const sectionMap = new Map();
  const finalTodos = annotated.todos.map((td, idx) => {
    const blk = annotated.blocks[idx];
    const nextTodoLine =
      idx + 1 < annotated.todos.length ? annotated.todos[idx + 1].lineIndex : lines.length;
    const scanEnd = Math.min(nextTodoLine, blk ? blk.end : td.lineIndex + 1);
    const noteLines = [];
    let noteFence = null;
    for (let j = td.lineIndex + 1; j < scanEnd; j += 1) {
      const nl = lines[j];
      const nextNoteFence = stepFenceState(nl, noteFence);
      if (noteFence !== null || nextNoteFence !== null) {
        noteFence = nextNoteFence;
        continue;
      }
      if (!nl.trim()) continue;
      if (measureTodoIndentWidth(nl) <= td.indentWidth) break;
      if (matchTodoCheckboxLine(nl)) break;
      const cleanedNote = nl.trim().replace(/^[-*+]\s+(?=\S)/, '').trim();
      if (cleanedNote) noteLines.push(cleanedNote);
    }
    const { occ, selector } = tempSelectors[idx];
    const parentTodoId =
      td.parentTodoIndex !== null && tempSelectors[td.parentTodoIndex]
        ? tempSelectors[td.parentTodoIndex].selector
        : null;

    const secMapKey = `${td.sectionOrder}\x00${td.sectionGroup}\x00${td.sectionHeading}`;
    let secSummary = sectionMap.get(secMapKey);
    if (!secSummary) {
      secSummary = {
        order: td.sectionOrder,
        group: td.sectionGroup,
        heading: td.sectionHeading,
        totalCount: 0,
        doneCount: 0,
      };
      sectionMap.set(secMapKey, secSummary);
    }
    secSummary.totalCount += 1;
    if (td.checked) secSummary.doneCount += 1;

    return {
      ...td,
      noteLines,
      occurrence: occ,
      selector,
      todoId: selector,
      parentTodoId,
    };
  });

  return {
    lines,
    todos: finalTodos,
    blocks: annotated.blocks,
    sections: [...sectionMap.values()],
    headings,
    hasTodosSection: todosSection.found,
    headingLineIndex: todosSection.headingLineIndex,
    startLineIndex: todosSection.startLineIndex,
    endLineIndex: todosSection.endLineIndex,
    includeAllSections: includeAll,
    todosSection,
  };
}

export function scanTaskDossierTodos(markdown, opts = {}) {
  return scanMarkdownTodos(markdown, opts);
}

/**
 * Parse task dossier Markdown todo checkboxes in a fence-aware pass.
 */
export function parseTaskDossierTodos(markdown, opts = {}) {
  const scanned = scanMarkdownTodos(markdown, opts);
  return {
    todos: scanned.todos,
    sections: scanned.sections || [],
    hasTodosSection: scanned.hasTodosSection,
    headingLineIndex: scanned.headingLineIndex,
    startLineIndex: scanned.startLineIndex,
    endLineIndex: scanned.endLineIndex,
  };
}

/**
 * Parse task checkbox roadmap progress (`done`, `total`, `nextTodo`, `updatedAt`) from Markdown.
 */
export function parseDossierRoadmapSummary(markdown, updatedAt = '', maxNextTodoLen = 120) {
  const scanned = scanMarkdownTodos(markdown);
  if (!scanned || scanned.todos.length === 0) return null;

  let done = 0;
  let nextTodo = '';
  for (const item of scanned.todos) {
    if (item.checked) {
      done += 1;
    } else if (!nextTodo) {
      const rawTodo = String(item.text || '')
        .replace(/\u00b7+/g, '-')
        .replace(/\s+/g, ' ')
        .trim();
      nextTodo =
        rawTodo.length > maxNextTodoLen
          ? `${rawTodo.slice(0, maxNextTodoLen - 3).trim()}...`
          : rawTodo;
    }
  }

  return {
    done,
    total: scanned.todos.length,
    nextTodo,
    updatedAt: String(updatedAt || '').trim(),
  };
}

/**
 * Project scanned todos into compact API/MCP output items with filter and pagination support.
 */
export function queryTodosFromScanned(
  scanned,
  {
    status = 'all',
    section = '',
    query = '',
    includeNotes = false,
    limit = TASK_TODO_LIST_DEFAULT_LIMIT,
    offset = 0,
    sourceId = '',
    unbounded = false,
  } = {},
) {
  const normStatus = String(status || 'all').trim().toLowerCase() || 'all';
  if (!VALID_TODO_STATUS_FILTERS.has(normStatus)) {
    throw buildDossierError(
      `Invalid \`status\` filter "${status}". Expected all, open, or done.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  const wantSection = String(section || '').trim().toLowerCase();
  const wantQuery = String(query || '').trim().toLowerCase();
  const showNotes = parseOptionalBooleanStrict(includeNotes, 'includeNotes') === true;
  const useUnbounded = Boolean(unbounded);
  const parsedOffset = parseNonNegativeIntSelector(offset, 'offset');
  const effOffset = useUnbounded || parsedOffset === null ? 0 : parsedOffset;
  let effLimit = TASK_TODO_LIST_DEFAULT_LIMIT;
  if (!useUnbounded && limit !== undefined && limit !== null && limit !== '') {
    const rawLimit = parseNonNegativeIntSelector(limit, 'limit');
    if (rawLimit === null || rawLimit < 1) {
      throw buildDossierError('Invalid `limit`: expected a positive integer.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    effLimit = Math.min(TASK_TODO_LIST_MAX_LIMIT, rawLimit);
  }

  const allTodos = scanned?.todos || [];
  let matched = [];
  for (const td of allTodos) {
    if (normStatus === 'open' && td.checked) continue;
    if (normStatus === 'done' && !td.checked) continue;
    if (wantSection) {
      const grp = String(td.sectionGroup || '').toLowerCase();
      const hdg = String(td.sectionHeading || '').toLowerCase();
      if (!grp.includes(wantSection) && !hdg.includes(wantSection)) {
        continue;
      }
    }
    if (wantQuery) {
      const haystack = [
        td.text,
        td.sectionGroup,
        td.sectionHeading,
        td.priorityTag,
        ...(td.linkedThreadIds || []),
        ...(td.noteLines || []),
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(wantQuery)) continue;
    }
    const item = {
      ...(sourceId ? { sourceId } : {}),
      todoId: td.todoId || td.selector,
      todoIndex: td.todoIndex,
      lineIndex: td.lineIndex,
      checked: Boolean(td.checked),
      text: td.text,
      depth: Number.isInteger(td.depth) ? td.depth : 0,
      parentTodoId: td.parentTodoId || null,
      sectionGroup: td.sectionGroup || '',
      sectionHeading: td.sectionHeading || '',
      priorityTag: td.priorityTag || '',
      linkedThreadIds: Array.isArray(td.linkedThreadIds) ? td.linkedThreadIds : [],
    };
    if (showNotes) {
      item.noteLines = Array.isArray(td.noteLines) ? td.noteLines : [];
    }
    matched.push(item);
  }

  const sliced = useUnbounded ? matched : matched.slice(effOffset, effOffset + effLimit);
  return {
    totalMatched: matched.length,
    todos: sliced,
    hasMore: useUnbounded ? false : effOffset + sliced.length < matched.length,
  };
}

// ---------------------------------------------------------------------------
// Internal Line-Level & EOL-Preserving Buffer Engine
// ---------------------------------------------------------------------------

function createBuffer(rawContent, preferLf = false) {
  const raw = String(rawContent ?? '');
  const eol = detectDominantEol(raw, preferLf);
  const { lines, eols } = splitLinesPreservingEol(raw);
  return {
    lines: [...lines],
    eols: [...eols],
    tokens: lines.map(() => ''),
    eol,
    preferLf,
  };
}

function serializeBuffer(buf) {
  if (buf.preferLf) {
    const joined = trimTrailingNewlines(buf.lines.join('\n'));
    return joined ? `${joined}\n` : '';
  }
  return joinLinesPreservingEol(buf.lines, buf.eols);
}

function isInsideFenceAt(linesArr, checkIdx) {
  let fence = null;
  for (let i = 0; i < linesArr.length; i += 1) {
    const nextFence = stepFenceState(linesArr[i], fence);
    if (i === checkIdx) {
      return fence !== null || nextFence !== null;
    }
    fence = nextFence;
  }
  return false;
}

function spliceDeleteLines(buf, start, deleteCount, { collapseBlankAtGap = true, minBound = 0, maxBound = -1 } = {}) {
  if (deleteCount <= 0) return 0;
  buf.lines.splice(start, deleteCount);
  buf.eols.splice(start, deleteCount);
  buf.tokens.splice(start, deleteCount);
  if (!collapseBlankAtGap) return 0;

  let collapsedCount = 0;
  let upper = maxBound >= 0 ? Math.min(buf.lines.length, maxBound - deleteCount) : buf.lines.length;
  while (
    start > minBound &&
    start < upper &&
    !buf.lines[start - 1].trim() &&
    !buf.lines[start].trim() &&
    !isInsideFenceAt(buf.lines, start) &&
    !isInsideFenceAt(buf.lines, start - 1)
  ) {
    buf.lines.splice(start, 1);
    buf.eols.splice(start, 1);
    buf.tokens.splice(start, 1);
    collapsedCount += 1;
    upper -= 1;
  }
  return collapsedCount;
}

function spliceInsertLines(buf, insertAt, newLines, newTokens = null) {
  if (!Array.isArray(newLines) || newLines.length === 0) return;
  const eol = buf.eol;
  const idx = Math.max(0, Math.min(buf.lines.length, insertAt));
  if (idx > 0 && !buf.eols[idx - 1]) {
    buf.eols[idx - 1] = eol;
  }
  const insertedEols = newLines.map(() => eol);
  const tokens = Array.isArray(newTokens) ? newTokens : newLines.map(() => '');
  buf.lines.splice(idx, 0, ...newLines);
  buf.eols.splice(idx, 0, ...insertedEols);
  buf.tokens.splice(idx, 0, ...tokens);
}

function appendLinesAtEnd(buf, newLines, newTokens = null) {
  spliceInsertLines(buf, buf.lines.length, newLines, newTokens);
}

function formatTodoBlockLines(item, indent = '', marker = '-') {
  const mark = item.checked ? 'x' : ' ';
  const lines = [`${indent}${marker} [${mark}] ${item.text}`];
  for (const n of item.notes || []) {
    lines.push(`${indent}  - ${n}`);
  }
  return lines;
}

function reindentBlockLines(blockLines, fromIndentWidth, toIndentWidth) {
  const delta = toIndentWidth - fromIndentWidth;
  if (delta === 0) return [...blockLines];
  let fence = null;
  let fenceDelta = delta;
  return blockLines.map((line, i) => {
    const nextFence = stepFenceState(line, fence);
    if (fence === null && nextFence !== null) {
      fence = nextFence;
      if (!line.trim()) return line;
      const curWidth = measureTodoIndentWidth(line);
      const nextWidth = Math.max(0, curWidth + delta);
      fenceDelta = nextWidth - curWidth;
      const trimmedStart = line.replace(/^[ \t]*/, '');
      return `${' '.repeat(nextWidth)}${trimmedStart}`;
    }
    if (fence !== null && i > 0) {
      const closingFence = nextFence === null;
      fence = nextFence;
      if (!line.trim()) return line;
      const curWidth = measureTodoIndentWidth(line);
      const nextWidth = Math.max(0, curWidth + fenceDelta);
      const trimmedStart = line.replace(/^[ \t]*/, '');
      if (closingFence) fenceDelta = delta;
      return `${' '.repeat(nextWidth)}${trimmedStart}`;
    }
    fence = nextFence;
    if (!line.trim()) return line;
    const curWidth = measureTodoIndentWidth(line);
    const trimmedStart = line.replace(/^[ \t]*/, '');
    const nextWidth = Math.max(0, curWidth + delta);
    return `${' '.repeat(nextWidth)}${trimmedStart}`;
  });
}

function findDirectNoteSpan(buf, scanned, td, blk) {
  const todos = scanned.todos || [];
  const nextTodoLine =
    td.todoIndex + 1 < todos.length ? todos[td.todoIndex + 1].lineIndex : buf.lines.length;
  const scanEnd = Math.min(nextTodoLine, blk.end);
  const noteIndices = [];
  let fence = null;
  for (let j = td.lineIndex + 1; j < scanEnd; j += 1) {
    const line = buf.lines[j];
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    if (!line.trim()) continue;
    if (measureTodoIndentWidth(line) <= td.indentWidth) break;
    if (matchTodoCheckboxLine(line)) break;
    noteIndices.push(j);
  }
  return { scanEnd, noteIndices };
}

function clearPlaceholdersInTodosSection(buf, scanned, task = null) {
  if (!scanned.hasTodosSection) return 0;
  const s = scanned.startLineIndex;
  const e = scanned.endLineIndex;
  let removed = 0;
  let fence = null;
  for (let i = s; i < e - removed; i += 1) {
    const line = buf.lines[i];
    const nextFence = stepFenceState(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    if (isDossierPlaceholderTextLine(line)) {
      buf.lines.splice(i, 1);
      buf.eols.splice(i, 1);
      buf.tokens.splice(i, 1);
      removed += 1;
      i -= 1;
    }
  }
  return removed;
}

function findSectionHeadingMatch(scanned, { sectionHeading = '', sectionGroup = '', sectionOrder = null } = {}) {
  const wantHeading = String(sectionHeading || '').trim();
  const wantGroup = String(sectionGroup || '').trim();
  const wantHeadingLower = wantHeading.toLowerCase();
  const wantGroupLower = wantGroup.toLowerCase();
  const wantOrder = Number.isInteger(sectionOrder) && sectionOrder > 0 ? sectionOrder : null;
  const headings = scanned.headings || [];

  for (const h of headings) {
    if (wantOrder && h.order === wantOrder) return h;
  }
  if (wantHeading) {
    for (const h of headings) {
      if (h.level === 3 && h.title.toLowerCase() === wantHeadingLower) {
        if (!wantGroupLower || h.group.toLowerCase() === wantGroupLower) return h;
      }
    }
    for (const h of headings) {
      if (h.title.toLowerCase() === wantHeadingLower) return h;
    }
  }
  if (wantGroup && !wantHeading) {
    for (const h of headings) {
      if (h.level === 2 && h.title.toLowerCase() === wantGroupLower) return h;
    }
  }
  return null;
}

function computeSectionInsertionLine(buf, scanned, headingMeta, position = 'bottom') {
  const secStart = headingMeta.startLineIndex;
  const secEnd = headingMeta.endLineIndex;
  if (position === 'top') {
    let idx = secStart;
    while (idx < secEnd && !buf.lines[idx].trim()) idx += 1;
    while (idx < secEnd && /^\s*>/.test(buf.lines[idx])) idx += 1;
    while (idx < secEnd && !buf.lines[idx].trim()) idx += 1;
    return idx;
  }
  let lastNonBlank = headingMeta.lineIndex;
  for (let i = secStart; i < secEnd; i += 1) {
    if (buf.lines[i].trim()) lastNonBlank = i;
  }
  return lastNonBlank + 1;
}

function normalizeSectionHeadingText(rawHeading, fieldName) {
  if (rawHeading === undefined || rawHeading === null || rawHeading === '') return '';
  if (typeof rawHeading !== 'string' || CONTROL_CHAR_RE.test(rawHeading)) {
    throw buildDossierError(`Invalid \`${fieldName}\`: expected a single-line heading.`, {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  return rawHeading.replace(/^#+\s*/, '').replace(/\u00b7+/g, '-').trim();
}

function resolveAnchorSelectorParam(params, prefix = '') {
  if (prefix) {
    const cap = prefix.charAt(0).toUpperCase() + prefix.slice(1);
    const idVal = params[`${prefix}TodoId`];
    const hashVal = params[`${prefix}LineHash`];
    const idxVal = params[`${prefix}TodoIndex`];
    const lineVal = params[`${prefix}LineIndex`];
    return {
      todoId: idVal !== undefined ? idVal : params.todoId,
      selector: params.selector,
      lineHash: hashVal !== undefined ? hashVal : params.lineHash,
      todoIndex: idxVal !== undefined ? idxVal : params.todoIndex,
      lineIndex: lineVal !== undefined ? lineVal : params.lineIndex,
    };
  }
  return {
    todoId: params.todoId,
    selector: params.selector,
    lineHash: params.lineHash,
    todoIndex: params.todoIndex,
    lineIndex: params.lineIndex,
  };
}

function parseTargetSelectorParams(raw, { requireTarget = true, primaryField = 'todoId' } = {}) {
  const rawAnchor =
    raw.todoId !== undefined && raw.todoId !== null && raw.todoId !== ''
      ? raw.todoId
      : raw.selector !== undefined && raw.selector !== null && raw.selector !== ''
        ? raw.selector
        : raw.lineHash;
  const fieldName =
    raw.todoId !== undefined && raw.todoId !== null && raw.todoId !== ''
      ? primaryField
      : raw.selector !== undefined && raw.selector !== null && raw.selector !== ''
        ? 'selector'
        : 'lineHash';
  const hashSel = parseTodoLineHashSelector(rawAnchor, fieldName);
  const todoIndex = parseNonNegativeIntSelector(raw.todoIndex, 'todoIndex');
  const lineIndex = parseNonNegativeIntSelector(raw.lineIndex, 'lineIndex');
  if (requireTarget && !hashSel.hash && todoIndex === null && lineIndex === null) {
    throw buildDossierError(`\`${primaryField}\` is required.`, {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  return {
    hasAny: Boolean(hashSel.hash || todoIndex !== null || lineIndex !== null),
    hash: hashSel.hash,
    occ: hashSel.occ,
    todoIndex,
    lineIndex,
    rawLabel: rawAnchor ? String(rawAnchor) : todoIndex !== null ? `#${todoIndex}` : `L${lineIndex}`,
  };
}

function resolveSnapshotAnchorToken(snapshotTodos, tokenToLineIndex, lineTokens, selectorObj, opIndex = null) {
  const matched = resolveTodoSelector(snapshotTodos, selectorObj);
  if (!matched) {
    const err = buildDossierError(
      `Target todo item (${selectorObj.rawLabel}) changed or no longer matches disk.`,
      { code: 'dossier_conflict', statusCode: 409 },
    );
    if (opIndex !== null) err.failedOpIndex = opIndex;
    throw err;
  }
  return matched;
}

function locateByToken(scannedNow, lineTokens, token) {
  const idx = lineTokens.indexOf(token);
  if (idx < 0) return null;
  return scannedNow.todos.find((td) => td.lineIndex === idx) || null;
}

function normalizeInsertItems(params) {
  const rawItems = params.items;
  if (rawItems !== undefined) {
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw buildDossierError('`items` must be a non-empty array.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (rawItems.length > TASK_TODO_ITEMS_MAX_COUNT) {
      throw buildDossierError(
        `Cannot insert more than ${TASK_TODO_ITEMS_MAX_COUNT} todo items at once.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }
    return rawItems.map((entry, idx) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw buildDossierError(`Invalid entry at items[${idx}]: expected an object.`, {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      const checked = parseOptionalBooleanStrict(entry.checked, `items[${idx}].checked`);
      return {
        text: validateTodoTextInput(entry.text),
        checked: Boolean(checked),
        notes: validateTodoNotesArray(entry.notes, `items[${idx}].notes`) || [],
      };
    });
  }
  const checked = parseOptionalBooleanStrict(params.checked, 'checked');
  return [
    {
      text: validateTodoTextInput(params.text),
      checked: Boolean(checked),
      notes: validateTodoNotesArray(params.notes, 'notes') || [],
    },
  ];
}

function parseInsertPlacementParams(params) {
  const hasAfter = Boolean(
    params.afterTodoId !== undefined && params.afterTodoId !== null && params.afterTodoId !== '',
  );
  const hasBefore = Boolean(
    params.beforeTodoId !== undefined && params.beforeTodoId !== null && params.beforeTodoId !== '',
  );
  const hasParent = Boolean(
    params.parentTodoId !== undefined && params.parentTodoId !== null && params.parentTodoId !== '',
  );
  const anchorCount = (hasAfter ? 1 : 0) + (hasBefore ? 1 : 0) + (hasParent ? 1 : 0);
  if (anchorCount > 1) {
    throw buildDossierError(
      'Specify at most one anchor among `afterTodoId`, `beforeTodoId`, and `parentTodoId`.',
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  const rawPos =
    params.position === undefined || params.position === null || params.position === ''
      ? 'bottom'
      : String(params.position).trim().toLowerCase();
  if (rawPos !== 'top' && rawPos !== 'bottom') {
    throw buildDossierError(
      `Invalid todo position "${params.position}". Expected "top" or "bottom".`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  const sectionHeading = normalizeSectionHeadingText(params.sectionHeading, 'sectionHeading');
  const sectionGroup = normalizeSectionHeadingText(params.sectionGroup, 'sectionGroup');
  const sectionOrder = parseNonNegativeIntSelector(params.sectionOrder, 'sectionOrder');
  const createSectionIfMissing =
    parseOptionalBooleanStrict(params.createSectionIfMissing, 'createSectionIfMissing') === true;

  return {
    afterSel: hasAfter
      ? parseTargetSelectorParams(
          { todoId: params.afterTodoId },
          { requireTarget: true, primaryField: 'afterTodoId' },
        )
      : null,
    beforeSel: hasBefore
      ? parseTargetSelectorParams(
          { todoId: params.beforeTodoId },
          { requireTarget: true, primaryField: 'beforeTodoId' },
        )
      : null,
    parentSel: hasParent
      ? parseTargetSelectorParams(
          { todoId: params.parentTodoId },
          { requireTarget: true, primaryField: 'parentTodoId' },
        )
      : null,
    position: rawPos,
    sectionHeading,
    sectionGroup,
    sectionOrder,
    createSectionIfMissing,
  };
}

function resolveInsertionPoint(
  buf,
  scanned,
  placement,
  { anchorTodo = null, isDossier = true, task = null, sampleText = '' } = {},
) {
  const { position, sectionHeading, sectionGroup, sectionOrder, createSectionIfMissing } =
    placement;

  if (anchorTodo) {
    const blk = scanned.blocks[anchorTodo.todoIndex];
    if (placement.parentSel) {
      const childIndent = `${anchorTodo.indent}  `;
      const marker = anchorTodo.marker || '-';
      if (position === 'top') {
        const nextTodo = scanned.todos[anchorTodo.todoIndex + 1];
        const firstChildLine =
          nextTodo && nextTodo.lineIndex < blk.end ? nextTodo.lineIndex : blk.end;
        return { insertAt: firstChildLine, indent: childIndent, marker };
      }
      return { insertAt: blk.end, indent: childIndent, marker };
    }
    if (placement.afterSel) {
      return { insertAt: blk.end, indent: anchorTodo.indent, marker: anchorTodo.marker || '-' };
    }
    return {
      insertAt: anchorTodo.lineIndex,
      indent: anchorTodo.indent,
      marker: anchorTodo.marker || '-',
    };
  }

  // Clear placeholders in todos section if inserting into a dossier
  if (isDossier && scanned.hasTodosSection) {
    const removed = clearPlaceholdersInTodosSection(buf, scanned, task);
    if (removed > 0) {
      scanned = scanMarkdownTodos(buf.lines.join('\n'), { includeAllSections: !isDossier });
    }
  }

  if (sectionHeading || sectionGroup || sectionOrder) {
    const matchedHeading = findSectionHeadingMatch(scanned, {
      sectionHeading,
      sectionGroup,
      sectionOrder,
    });
    if (matchedHeading) {
      const insertAt = computeSectionInsertionLine(buf, scanned, matchedHeading, position);
      return { insertAt, indent: '', marker: '-', scanned };
    }
    if (!createSectionIfMissing) {
      throw buildDossierError(
        `Section "${sectionHeading || sectionGroup || sectionOrder}" not found.`,
        { code: 'section_not_found', statusCode: 400 },
      );
    }

    const lang = detectDossierLang(task || {}, `${buf.lines.join('\n')}\n${sampleText}`);
    const newHeadingTitle = sectionHeading || sectionGroup;
    if (isDossier) {
      if (scanned.hasTodosSection) {
        const subHeadingLine = `### ${newHeadingTitle}`;
        const secInsert = computeSectionInsertionLine(
          buf,
          scanned,
          {
            lineIndex: scanned.headingLineIndex,
            startLineIndex: scanned.startLineIndex,
            endLineIndex: scanned.endLineIndex,
          },
          'bottom',
        );
        const prefixBlank = secInsert > scanned.startLineIndex && buf.lines[secInsert - 1]?.trim() ? [''] : [];
        spliceInsertLines(buf, secInsert, [...prefixBlank, subHeadingLine, '']);
        return {
          insertAt: secInsert + prefixBlank.length + 2,
          indent: '',
          marker: '-',
          reScanNeeded: true,
        };
      }
      const todosTitle = DOSSIER_SECTION_DEFS.todos[lang === 'zh' ? 'zh' : 'en'];
      const topGap = buf.lines.length > 0 && buf.lines[buf.lines.length - 1].trim() ? [''] : [];
      const createdHeadings = [...topGap, `## ${todosTitle}`, '', `### ${newHeadingTitle}`, ''];
      appendLinesAtEnd(buf, createdHeadings);
      return { insertAt: buf.lines.length, indent: '', marker: '-', reScanNeeded: true };
    }

    const topGap = buf.lines.length > 0 && buf.lines[buf.lines.length - 1].trim() ? [''] : [];
    const headingPrefix = sectionGroup && sectionHeading ? `## ${sectionGroup}` : '';
    const toAppend = headingPrefix
      ? [...topGap, headingPrefix, '', `### ${sectionHeading}`, '']
      : [...topGap, `## ${newHeadingTitle}`, ''];
    appendLinesAtEnd(buf, toAppend);
    return { insertAt: buf.lines.length, indent: '', marker: '-', reScanNeeded: true };
  }

  // Default dossier todos section or general doc placement
  if (isDossier) {
    if (scanned.hasTodosSection) {
      const insertAt = computeSectionInsertionLine(
        buf,
        scanned,
        {
          lineIndex: scanned.headingLineIndex,
          startLineIndex: scanned.startLineIndex,
          endLineIndex: scanned.endLineIndex,
        },
        position,
      );
      if (position === 'top' && insertAt > 0 && buf.lines[insertAt - 1]?.trim() === `## ${buf.lines[scanned.headingLineIndex]?.replace(/^#+\s*/, '')}`) {
        // Ensure spacing rule handled cleanly on LF normalization
      }
      return { insertAt, indent: '', marker: '-', scanned };
    }
    const lang = detectDossierLang(task || {}, `${buf.lines.join('\n')}\n${sampleText}`);
    const headingLine = `## ${DOSSIER_SECTION_DEFS.todos[lang === 'zh' ? 'zh' : 'en']}`;
    const topGap = buf.lines.length > 0 && buf.lines[buf.lines.length - 1].trim() ? [''] : [];
    appendLinesAtEnd(buf, [...topGap, headingLine, '']);
    return { insertAt: buf.lines.length, indent: '', marker: '-', reScanNeeded: true };
  }

  if (buf.lines.length === 0) {
    return { insertAt: 0, indent: '', marker: '-' };
  }
  if (position === 'top') {
    let idx = 0;
    while (idx < buf.lines.length && !buf.lines[idx].trim()) idx += 1;
    if (idx < buf.lines.length && /^#\s+/.test(buf.lines[idx])) {
      idx += 1;
      while (idx < buf.lines.length && !buf.lines[idx].trim()) idx += 1;
    }
    return { insertAt: idx, indent: '', marker: '-' };
  }
  let lastNonBlank = buf.lines.length - 1;
  while (lastNonBlank >= 0 && !buf.lines[lastNonBlank].trim()) lastNonBlank -= 1;
  return { insertAt: lastNonBlank + 1, indent: '', marker: '-' };
}

function normalizeSectionBlankSpacingInTodos(buf, includeAllSections) {
  if (includeAllSections) return;
  const scanned = scanMarkdownTodos(null, {
    includeAllSections: false,
    linesOverride: buf.lines,
    lightweight: true,
  });
  if (!scanned.hasTodosSection) return;
  const hIdx = scanned.headingLineIndex;
  const s = scanned.startLineIndex;
  const e = scanned.endLineIndex;
  let bodyStart = s;
  let bodyEnd = e;
  while (bodyStart < bodyEnd && !buf.lines[bodyStart].trim()) bodyStart += 1;
  while (bodyEnd > bodyStart && !buf.lines[bodyEnd - 1].trim()) bodyEnd -= 1;

  const nextLines = [...buf.lines.slice(0, hIdx + 1), '', ...buf.lines.slice(bodyStart, bodyEnd)];
  const nextTokens = [...buf.tokens.slice(0, hIdx + 1), '', ...buf.tokens.slice(bodyStart, bodyEnd)];
  if (e < buf.lines.length) {
    nextLines.push('', ...buf.lines.slice(e));
    nextTokens.push('', ...buf.tokens.slice(e));
  }
  buf.lines = nextLines;
  buf.tokens = nextTokens;
  buf.eols = nextLines.map(() => buf.eol);
}

function executeSingleInsertOnBuffer(
  buf,
  items,
  placement,
  {
    includeAllSections = false,
    isDossier = true,
    task = null,
    resolvedAnchorLineToken = '',
    nextNewToken = () => '',
  } = {},
) {
  const needsSelectorLookup =
    !resolvedAnchorLineToken && Boolean(placement.afterSel || placement.beforeSel || placement.parentSel);
  let scanned = scanMarkdownTodos(null, {
    includeAllSections,
    linesOverride: buf.lines,
    lightweight: !needsSelectorLookup,
  });
  let anchorTodo = null;
  if (resolvedAnchorLineToken) {
    anchorTodo = locateByToken(scanned, buf.tokens, resolvedAnchorLineToken);
    if (!anchorTodo) {
      throw buildDossierError('Anchor todo item no longer exists in document.', {
        code: 'dossier_conflict',
        statusCode: 409,
      });
    }
  } else if (placement.afterSel || placement.beforeSel || placement.parentSel) {
    const sel = placement.afterSel || placement.beforeSel || placement.parentSel;
    anchorTodo = resolveTodoSelector(scanned.todos, sel);
    if (!anchorTodo) {
      throw buildDossierError(
        `Anchor todo item (${sel.rawLabel}) changed or no longer matches the document on disk.`,
        { code: 'dossier_conflict', statusCode: 409 },
      );
    }
  }

  const targetPlace = resolveInsertionPoint(buf, scanned, placement, {
    anchorTodo,
    isDossier,
    task,
    sampleText: items[0]?.text || '',
  });
  let insertAt = targetPlace.insertAt;
  const blockLines = [];
  const blockTokens = [];
  const insertedTodoTokens = [];
  for (const it of items) {
    const formatted = formatTodoBlockLines(it, targetPlace.indent, targetPlace.marker);
    const mainToken = nextNewToken();
    insertedTodoTokens.push(mainToken);
    for (let li = 0; li < formatted.length; li += 1) {
      blockLines.push(formatted[li]);
      blockTokens.push(li === 0 ? mainToken : '');
    }
  }

  if (isDossier && !anchorTodo && scanned.hasTodosSection && !placement.sectionHeading && !placement.sectionGroup) {
    // Ensure a blank line between `##` heading and first inserted body line if inserted at heading+1
    if (insertAt === scanned.headingLineIndex + 1) {
      spliceInsertLines(buf, insertAt, ['', ...blockLines], ['', ...blockTokens]);
      insertAt += 1;
    } else {
      spliceInsertLines(buf, insertAt, blockLines, blockTokens);
    }
  } else {
    spliceInsertLines(buf, insertAt, blockLines, blockTokens);
  }

  return { insertedTodoTokens };
}

function executeSingleUpdateOnBuffer(
  buf,
  params,
  {
    includeAllSections = false,
    isDossier = true,
    task = null,
    resolvedTargetToken = '',
    resolvedMoveAnchorToken = '',
    targetTodo = null,
  } = {},
) {
  const hasMoveTo = params.moveTo !== undefined && params.moveTo !== null;
  let scanned = scanMarkdownTodos(null, {
    includeAllSections,
    linesOverride: buf.lines,
    lightweight: Boolean(resolvedTargetToken || (targetTodo?.todoId && !hasMoveTo)),
  });
  let target = targetTodo;
  if (!target && resolvedTargetToken) {
    target = locateByToken(scanned, buf.tokens, resolvedTargetToken);
  }
  if (!target) {
    const sel = parseTargetSelectorParams(params, { requireTarget: true, primaryField: 'todoId' });
    target = resolveTodoSelector(scanned.todos, sel);
  }
  if (!target) {
    throw buildDossierError(
      'Target todo item changed or no longer matches the document on disk.',
      { code: 'dossier_conflict', statusCode: 409 },
    );
  }

  const checkedVal = parseOptionalBooleanStrict(params.checked, 'checked');
  const hasText = params.text !== undefined;
  const nextText = hasText ? validateTodoTextInput(params.text) : target.text;
  const hasNotes = params.notes !== undefined;
  const nextNotes = hasNotes ? validateTodoNotesArray(params.notes, 'notes') : null;
  const hasAppendNote = params.appendNote !== undefined;
  const appendNoteText = hasAppendNote
    ? validateTodoNoteLineInput(params.appendNote, 'appendNote')
    : '';

  if (
    checkedVal === undefined &&
    !hasText &&
    !hasNotes &&
    !hasAppendNote &&
    !hasMoveTo
  ) {
    throw buildDossierError(
      'At least one update field (`checked`, `text`, `notes`, `appendNote`, or `moveTo`) is required.',
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  if (hasNotes && hasAppendNote) {
    throw buildDossierError('Cannot combine `notes` and `appendNote` in the same update.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }

  const rawPreTodoIds = collectSubtreeTodoIdsFromScan(
    scanned.todos,
    target,
    hasMoveTo,
  );
  const preTodoIds = [];
  const seenPreTodoIds = new Set();
  const addPreTodoId = (id) => {
    if (id && !seenPreTodoIds.has(id)) {
      seenPreTodoIds.add(id);
      preTodoIds.push(id);
    }
  };
  if (target?.todoId) addPreTodoId(target.todoId);
  for (const id of rawPreTodoIds) addPreTodoId(id);
  const targetToken = buf.tokens[target.lineIndex] || `upd:${target.lineIndex}`;
  if (!buf.tokens[target.lineIndex]) buf.tokens[target.lineIndex] = targetToken;

  // 1. Update checkbox / text on main line
  if (checkedVal !== undefined || hasText) {
    const nextChecked = checkedVal !== undefined ? checkedVal : target.checked;
    if (hasText) {
      buf.lines[target.lineIndex] = `${target.indent}${target.marker} [${nextChecked ? 'x' : ' '}] ${nextText}`;
    } else {
      const origLine = buf.lines[target.lineIndex];
      const replaced = origLine.replace(
        /^(\s*[-*+]\s+\[)([ xX])(\]\s+.*)$/,
        (_, p1, _cur, p3) => `${p1}${nextChecked ? 'x' : ' '}${p3}`,
      );
      buf.lines[target.lineIndex] =
        replaced !== origLine || target.checked === nextChecked
          ? replaced
          : `${target.indent}${target.marker} [${nextChecked ? 'x' : ' '}] ${target.text}`;
    }
  }

  // 2. Update or append direct indented notes
  if (hasNotes || hasAppendNote) {
    scanned = scanMarkdownTodos(null, {
      includeAllSections,
      linesOverride: buf.lines,
      lightweight: true,
    });
    target = locateByToken(scanned, buf.tokens, targetToken) || scanned.todos[target.todoIndex];
    const blk = scanned.blocks[target.todoIndex];
    const { scanEnd, noteIndices } = findDirectNoteSpan(buf, scanned, target, blk);

    if (hasNotes) {
      // Remove existing direct note lines in descending order
      for (let k = noteIndices.length - 1; k >= 0; k -= 1) {
        spliceDeleteLines(buf, noteIndices[k], 1, { collapseBlankAtGap: false });
      }
      if (nextNotes.length > 0) {
        const insertNoteAt = noteIndices.length > 0 ? noteIndices[0] : target.lineIndex + 1;
        const formattedNotes = nextNotes.map((n) => `${target.indent}  - ${n}`);
        spliceInsertLines(buf, insertNoteAt, formattedNotes);
      }
    } else if (hasAppendNote) {
      const insertNoteAt =
        noteIndices.length > 0
          ? noteIndices[noteIndices.length - 1] + 1
          : Math.min(scanEnd, target.lineIndex + 1);
      spliceInsertLines(buf, insertNoteAt, [`${target.indent}  - ${appendNoteText}`]);
    }
  }

  // 3. Subtree moveTo if requested
  if (hasMoveTo) {
    if (typeof params.moveTo !== 'object' || Array.isArray(params.moveTo)) {
      throw buildDossierError('Invalid `moveTo`: expected an object.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    const movePlacement = parseInsertPlacementParams(params.moveTo);
    const needsDestSelectorLookup =
      !resolvedMoveAnchorToken &&
      Boolean(movePlacement.afterSel || movePlacement.beforeSel || movePlacement.parentSel);
    scanned = scanMarkdownTodos(null, {
      includeAllSections,
      linesOverride: buf.lines,
      lightweight: !needsDestSelectorLookup,
    });
    target = locateByToken(scanned, buf.tokens, targetToken);
    if (!target) {
      throw buildDossierError('Todo item disappeared before move.', {
        code: 'dossier_conflict',
        statusCode: 409,
      });
    }
    const blk = scanned.blocks[target.todoIndex];

    let destAnchor = null;
    if (resolvedMoveAnchorToken) {
      destAnchor = locateByToken(scanned, buf.tokens, resolvedMoveAnchorToken);
      if (!destAnchor) {
        throw buildDossierError('Destination anchor todo changed or no longer exists.', {
          code: 'dossier_conflict',
          statusCode: 409,
        });
      }
    } else if (movePlacement.afterSel || movePlacement.beforeSel || movePlacement.parentSel) {
      const sel = movePlacement.afterSel || movePlacement.beforeSel || movePlacement.parentSel;
      destAnchor = resolveTodoSelector(scanned.todos, sel);
      if (!destAnchor) {
        throw buildDossierError(
          `Destination todo item (${sel.rawLabel}) changed or no longer matches the document on disk.`,
          { code: 'dossier_conflict', statusCode: 409 },
        );
      }
    }

    if (destAnchor) {
      if (
        destAnchor.todoIndex >= target.todoIndex &&
        destAnchor.todoIndex < target.subtreeEndIndex
      ) {
        throw buildDossierError(
          'Cannot move a todo item into itself or its own nested descendant subtree.',
          { code: 'invalid_todo_reorder_hierarchy', statusCode: 400 },
        );
      }
    }

    // Determine target indent & insertion point BEFORE cutting [blk.start, blk.end)
    let destIndentWidth = 0;
    let rawInsertAt = -1;
    if (destAnchor) {
      const destBlk = scanned.blocks[destAnchor.todoIndex];
      if (movePlacement.parentSel) {
        destIndentWidth = destAnchor.indentWidth + 2;
        if (movePlacement.position === 'top') {
          const nextTodo = scanned.todos[destAnchor.todoIndex + 1];
          rawInsertAt =
            nextTodo && nextTodo.lineIndex < destBlk.end ? nextTodo.lineIndex : destBlk.end;
        } else {
          rawInsertAt = destBlk.end;
        }
      } else if (movePlacement.afterSel) {
        destIndentWidth = destAnchor.indentWidth;
        rawInsertAt = destBlk.end;
      } else {
        destIndentWidth = destAnchor.indentWidth;
        rawInsertAt = destAnchor.lineIndex;
      }
    } else {
      // Section/position moveTo: cut first so section creation/resolution sees clean buffer
      const movedLines = buf.lines.slice(blk.start, blk.end);
      const movedTokens = buf.tokens.slice(blk.start, blk.end);
      const adjustedLines = reindentBlockLines(movedLines, target.indentWidth, 0);
      spliceDeleteLines(buf, blk.start, blk.end - blk.start, { collapseBlankAtGap: true });
      const rescanAfterCut = scanMarkdownTodos(null, {
        includeAllSections,
        linesOverride: buf.lines,
        lightweight: true,
      });
      const place = resolveInsertionPoint(buf, rescanAfterCut, movePlacement, {
        anchorTodo: null,
        isDossier,
        task,
        sampleText: target.text,
      });
      spliceInsertLines(buf, place.insertAt, adjustedLines, movedTokens);
      return { targetToken, preTodoIds, movedSubtree: hasMoveTo };
    }

    const movedLen = blk.end - blk.start;
    const movedLines = reindentBlockLines(
      buf.lines.slice(blk.start, blk.end),
      target.indentWidth,
      destIndentWidth,
    );
    const movedTokens = buf.tokens.slice(blk.start, blk.end);

    const collapsedCount = spliceDeleteLines(buf, blk.start, movedLen, {
      collapseBlankAtGap: true,
    });

    let destIdx;
    if (rawInsertAt <= blk.start) {
      destIdx = rawInsertAt;
    } else if (rawInsertAt <= blk.end + collapsedCount) {
      destIdx = blk.start;
    } else {
      destIdx = rawInsertAt - movedLen - collapsedCount;
    }
    destIdx = Math.max(0, Math.min(buf.lines.length, destIdx));
    spliceInsertLines(buf, destIdx, movedLines, movedTokens);
  }

  return { targetToken, preTodoIds, movedSubtree: hasMoveTo };
}

function collectSubtreeTodoIdsFromScan(scannedTodos, rootTodo, cascade) {
  const out = [];
  if (!rootTodo) return out;
  const start = rootTodo.todoIndex;
  const end = cascade ? Math.max(start + 1, rootTodo.subtreeEndIndex ?? start + 1) : start + 1;
  for (let idx = start; idx < end; idx += 1) {
    const id = scannedTodos?.[idx]?.todoId;
    if (id) out.push(id);
  }
  return out;
}

function executeSingleDeleteOnBuffer(
  buf,
  targets,
  { cascade = false, includeAllSections = false, isDossier = true, task = null, scannedOverride = null } = {},
) {
  const allTokenized = targets.length > 0 && targets.every((t) => Boolean(t.token));
  const scanned =
    scannedOverride ||
    scanMarkdownTodos(null, {
      includeAllSections,
      linesOverride: buf.lines,
      lightweight: allTokenized,
    });
  const resolvedItems = [];
  for (const t of targets) {
    const td = t.token ? locateByToken(scanned, buf.tokens, t.token) : resolveTodoSelector(scanned.todos, t);
    const displayTodoId = t.preTodoId || td?.todoId || '';
    if (!td) {
      const err = buildDossierError(
        `Target todo item (${t.rawLabel || t.token}) changed or no longer matches disk.`,
        { code: 'dossier_conflict', statusCode: 409 },
      );
      if (Number.isInteger(t.opIndex)) err.failedOpIndex = t.opIndex;
      throw err;
    }
    const childCount = Math.max(0, (td.subtreeEndIndex ?? td.todoIndex + 1) - td.todoIndex - 1);
    if (childCount > 0 && !cascade) {
      const err = buildDossierError(
        `Todo "${displayTodoId}" has ${childCount} nested child todo(s). Set cascade=true to delete the subtree.`,
        { code: 'todo_has_children', statusCode: 400 },
      );
      err.childCount = childCount;
      err.todoId = displayTodoId;
      if (Number.isInteger(t.opIndex)) err.failedOpIndex = t.opIndex;
      throw err;
    }
    const subtreeTodoIds =
      Array.isArray(t.subtreeTodoIds) && t.subtreeTodoIds.length > 0
        ? t.subtreeTodoIds
        : collectSubtreeTodoIdsFromScan(scanned.todos, td, cascade);
    if (subtreeTodoIds.length === 0 && displayTodoId) {
      subtreeTodoIds.push(displayTodoId);
    }
    resolvedItems.push({
      td,
      blk: scanned.blocks[td.todoIndex],
      todoId: displayTodoId,
      subtreeTodoIds,
    });
  }

  // Sort outer-first, drop enclosed nested intervals so overlapping parent+child never splice twice or OOB,
  // then reverse bottom-up before mutating buf.lines.
  const sortedAsc = resolvedItems.sort(
    (a, b) => a.blk.start - b.blk.start || b.blk.end - a.blk.end,
  );
  const nonOverlapping = [];
  let outerMaxEnd = -1;
  for (const item of sortedAsc) {
    if (item.blk.end <= outerMaxEnd) continue;
    nonOverlapping.push(item);
    if (item.blk.end > outerMaxEnd) outerMaxEnd = item.blk.end;
  }

  const touchedTodoIds = [];
  const seenTouchedIds = new Set();
  for (const item of nonOverlapping) {
    for (const id of item.subtreeTodoIds) {
      if (id && !seenTouchedIds.has(id)) {
        seenTouchedIds.add(id);
        touchedTodoIds.push(id);
      }
    }
    if (item.todoId && !seenTouchedIds.has(item.todoId)) {
      seenTouchedIds.add(item.todoId);
      touchedTodoIds.push(item.todoId);
    }
  }

  const blocksDesc = [...nonOverlapping].reverse();
  const deletedSummaries = [];
  const minBound = !includeAllSections && scanned.hasTodosSection ? scanned.startLineIndex : 0;
  for (let i = 0; i < blocksDesc.length; i += 1) {
    const { td, blk, todoId } = blocksDesc[i];
    const curStart = blk.start;
    const curEnd = blk.end;
    if (curStart < 0 || curEnd > buf.lines.length || curStart >= curEnd) continue;

    spliceDeleteLines(buf, curStart, curEnd - curStart, {
      collapseBlankAtGap: true,
      minBound,
    });
    deletedSummaries.push({
      todoId,
      todoIndex: td.todoIndex,
      lineIndex: td.lineIndex,
      text: td.text,
      checked: td.checked,
      childCount: td.childCount || 0,
    });
  }

  if (deletedSummaries.length > 0 && !includeAllSections && scanned.hasTodosSection) {
    const afterScan = scanMarkdownTodos(null, {
      includeAllSections: false,
      linesOverride: buf.lines,
      lightweight: true,
    });
    if (afterScan.hasTodosSection) {
      const bodyLines = buf.lines.slice(afterScan.startLineIndex, afterScan.endLineIndex);
      const trimmedBody = trimEdgeBlankLines(bodyLines);
      if (trimmedBody.every((l) => !l.trim())) {
        const lang = detectDossierLang(task || {}, buf.lines.join('\n'));
        const placeholder =
          DOSSIER_SECTION_DEFS.todos[lang === 'zh' ? 'placeholderZh' : 'placeholderEn'];
        const hIdx = afterScan.headingLineIndex;
        const sIdx = afterScan.startLineIndex;
        const eIdx = afterScan.endLineIndex;
        const hasAfter = eIdx < buf.lines.length;
        const nextLines = [
          ...buf.lines.slice(0, hIdx + 1),
          '',
          placeholder,
          ...(hasAfter ? ['', ...buf.lines.slice(eIdx)] : []),
        ];
        const nextTokens = [
          ...buf.tokens.slice(0, hIdx + 1),
          '',
          '',
          ...(hasAfter ? ['', ...buf.tokens.slice(eIdx)] : []),
        ];
        buf.lines = nextLines;
        buf.tokens = nextTokens;
        buf.eols = nextLines.map(() => buf.eol);
      }
    }
  }

  if (deletedSummaries.length > 0 && includeAllSections && !scanned.hasTodosSection) {
    while (buf.lines.length > 0 && !buf.lines[0].trim()) {
      buf.lines.shift();
      buf.eols.shift();
      buf.tokens.shift();
    }
  }

  return { deleted: deletedSummaries.reverse(), touchedTodoIds };
}

function executeBatchOpsOnBuffer(
  buf,
  ops,
  { includeAllSections = false, isDossier = true, task = null } = {},
) {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw buildDossierError('`ops` must be a non-empty array for batch.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (ops.length > TASK_TODO_BATCH_MAX_OPS) {
    throw buildDossierError(
      `Batch cannot exceed ${TASK_TODO_BATCH_MAX_OPS} operations.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }

  const snapshot = scanMarkdownTodos(null, { includeAllSections, linesOverride: buf.lines });
  // Tag every pre-batch todo line so earlier ops never break pre-batch todoId resolution for later ops
  for (const td of snapshot.todos) {
    buf.tokens[td.lineIndex] = `snap:${td.todoIndex}`;
  }

  // Pass 1: Validate every op + resolve every pre-batch todoId + detect conflicting ops (e.g. delete parent vs edit child)
  const compiled = [];
  const deletedCoverage = new Map(); // snapTodoIndex -> opIndex
  const touchedNodes = new Map(); // snapTodoIndex -> { opIndex, kind }

  const markConflict = (idxA, idxB, msg) => {
    const err = buildDossierError(msg, { code: 'batch_conflict', statusCode: 400 });
    err.failedOpIndex = Math.max(idxA, idxB);
    throw err;
  };

  for (let i = 0; i < ops.length; i += 1) {
    const rawOp = ops[i];
    if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) {
      const err = buildDossierError(`Invalid op at ops[${i}]: expected an object.`, {
        code: 'invalid_request',
        statusCode: 400,
      });
      err.failedOpIndex = i;
      throw err;
    }
    const kind = String(rawOp.op || rawOp.action || '').trim().toLowerCase();
    if (kind !== 'insert' && kind !== 'update' && kind !== 'delete') {
      const err = buildDossierError(
        `Invalid batch op "${rawOp.op || ''}" at ops[${i}]. Expected insert, update, or delete.`,
        { code: 'invalid_request', statusCode: 400 },
      );
      err.failedOpIndex = i;
      throw err;
    }

    try {
      if (kind === 'insert') {
        const items = normalizeInsertItems(rawOp);
        const placement = parseInsertPlacementParams(rawOp);
        const anchorSel = placement.afterSel || placement.beforeSel || placement.parentSel;
        let anchorToken = '';
        if (anchorSel) {
          const anchor = resolveSnapshotAnchorToken(snapshot.todos, null, null, anchorSel, i);
          anchorToken = `snap:${anchor.todoIndex}`;
          if (deletedCoverage.has(anchor.todoIndex)) {
            markConflict(
              deletedCoverage.get(anchor.todoIndex),
              i,
              `Batch conflict: ops[${i}] anchors on todo deleted by ops[${deletedCoverage.get(anchor.todoIndex)}].`,
            );
          }
          touchedNodes.set(anchor.todoIndex, { opIndex: i, kind: 'anchor' });
        }
        compiled.push({ kind, items, placement, anchorToken });
      } else if (kind === 'update') {
        const targetSel = parseTargetSelectorParams(rawOp, {
          requireTarget: true,
          primaryField: 'todoId',
        });
        const target = resolveSnapshotAnchorToken(snapshot.todos, null, null, targetSel, i);
        const checkedVal = parseOptionalBooleanStrict(rawOp.checked, 'checked');
        if (rawOp.text !== undefined) validateTodoTextInput(rawOp.text);
        if (rawOp.notes !== undefined) validateTodoNotesArray(rawOp.notes, 'notes');
        if (rawOp.appendNote !== undefined) validateTodoNoteLineInput(rawOp.appendNote, 'appendNote');
        if (rawOp.notes !== undefined && rawOp.appendNote !== undefined) {
          throw buildDossierError('Cannot combine `notes` and `appendNote` in the same update.', {
            code: 'invalid_request',
            statusCode: 400,
          });
        }
        if (
          checkedVal === undefined &&
          rawOp.text === undefined &&
          rawOp.notes === undefined &&
          rawOp.appendNote === undefined &&
          (rawOp.moveTo === undefined || rawOp.moveTo === null)
        ) {
          throw buildDossierError(
            'At least one update field (`checked`, `text`, `notes`, `appendNote`, or `moveTo`) is required.',
            { code: 'invalid_request', statusCode: 400 },
          );
        }
        if (deletedCoverage.has(target.todoIndex)) {
          markConflict(
            deletedCoverage.get(target.todoIndex),
            i,
            `Batch conflict: ops[${i}] updates todo deleted by ops[${deletedCoverage.get(target.todoIndex)}].`,
          );
        }
        touchedNodes.set(target.todoIndex, { opIndex: i, kind: 'update' });

        let moveAnchorToken = '';
        if (rawOp.moveTo !== undefined && rawOp.moveTo !== null) {
          if (typeof rawOp.moveTo !== 'object' || Array.isArray(rawOp.moveTo)) {
            throw buildDossierError('Invalid `moveTo`: expected an object.', {
              code: 'invalid_request',
              statusCode: 400,
            });
          }
          const mp = parseInsertPlacementParams(rawOp.moveTo);
          const mSel = mp.afterSel || mp.beforeSel || mp.parentSel;
          if (mSel) {
            const dest = resolveSnapshotAnchorToken(snapshot.todos, null, null, mSel, i);
            if (dest.todoIndex >= target.todoIndex && dest.todoIndex < target.subtreeEndIndex) {
              throw buildDossierError(
                'Cannot move a todo item into itself or its own nested descendant subtree.',
                { code: 'invalid_todo_reorder_hierarchy', statusCode: 400 },
              );
            }
            if (deletedCoverage.has(dest.todoIndex)) {
              markConflict(
                deletedCoverage.get(dest.todoIndex),
                i,
                `Batch conflict: ops[${i}] moves todo relative to item deleted by ops[${deletedCoverage.get(dest.todoIndex)}].`,
              );
            }
            moveAnchorToken = `snap:${dest.todoIndex}`;
            touchedNodes.set(dest.todoIndex, { opIndex: i, kind: 'move_anchor' });
          }
        }
        const preTodoIds = collectSubtreeTodoIdsFromScan(
          snapshot.todos,
          target,
          Boolean(rawOp.moveTo !== undefined && rawOp.moveTo !== null),
        );
        compiled.push({
          kind,
          params: rawOp,
          targetToken: `snap:${target.todoIndex}`,
          moveAnchorToken,
          preTodoIds,
        });
      } else {
        // delete
        const cascade = parseOptionalBooleanStrict(rawOp.cascade, 'cascade') === true;
        const idList = Array.isArray(rawOp.todoIds)
          ? rawOp.todoIds
          : rawOp.todoId !== undefined ||
              rawOp.selector !== undefined ||
              rawOp.lineHash !== undefined ||
              rawOp.todoIndex !== undefined ||
              rawOp.lineIndex !== undefined
            ? [
                {
                  todoId: rawOp.todoId,
                  selector: rawOp.selector,
                  lineHash: rawOp.lineHash,
                  todoIndex: rawOp.todoIndex,
                  lineIndex: rawOp.lineIndex,
                },
              ]
            : null;
        if (!idList || idList.length === 0) {
          throw buildDossierError('`todoId` or non-empty `todoIds` is required for delete.', {
            code: 'invalid_request',
            statusCode: 400,
          });
        }
        if (idList.length > TASK_TODO_DELETE_MAX_COUNT) {
          throw buildDossierError(
            `Cannot delete more than ${TASK_TODO_DELETE_MAX_COUNT} items in one op.`,
            { code: 'invalid_request', statusCode: 400 },
          );
        }
        const delTokens = [];
        const seenDelSnap = new Set();
        for (const entry of idList) {
          const rawEntryObj =
            typeof entry === 'string' ? { todoId: entry } : entry && typeof entry === 'object' ? entry : {};
          const sel = parseTargetSelectorParams(rawEntryObj, {
            requireTarget: true,
            primaryField: 'todoId',
          });
          const td = resolveSnapshotAnchorToken(snapshot.todos, null, null, sel, i);
          if (seenDelSnap.has(td.todoIndex)) {
            throw buildDossierError(`Duplicate target todo "${td.todoId}" in delete op.`, {
              code: 'invalid_request',
              statusCode: 400,
            });
          }
          seenDelSnap.add(td.todoIndex);
          if (td.childCount > 0 && !cascade) {
            const err = buildDossierError(
              `Todo "${td.todoId}" has ${td.childCount} nested child todo(s). Set cascade=true to delete the subtree.`,
              { code: 'todo_has_children', statusCode: 400 },
            );
            err.childCount = td.childCount;
            err.todoId = td.todoId;
            throw err;
          }
          const spanEnd = cascade ? td.subtreeEndIndex : td.todoIndex + 1;
          for (let subIdx = td.todoIndex; subIdx < spanEnd; subIdx += 1) {
            if (touchedNodes.has(subIdx)) {
              const prev = touchedNodes.get(subIdx);
              markConflict(
                prev.opIndex,
                i,
                `Batch conflict: ops[${i}] deletes todo subtree touched by ops[${prev.opIndex}].`,
              );
            }
            if (deletedCoverage.has(subIdx) && deletedCoverage.get(subIdx) !== i) {
              markConflict(
                deletedCoverage.get(subIdx),
                i,
                `Batch conflict: ops[${i}] overlaps deletion from ops[${deletedCoverage.get(subIdx)}].`,
              );
            }
          }
          for (let subIdx = td.todoIndex; subIdx < spanEnd; subIdx += 1) {
            deletedCoverage.set(subIdx, i);
          }
          const subtreeTodoIds = collectSubtreeTodoIdsFromScan(snapshot.todos, td, cascade);
          delTokens.push({
            token: `snap:${td.todoIndex}`,
            rawLabel: sel.rawLabel,
            opIndex: i,
            preTodoId: td.todoId,
            subtreeTodoIds,
          });
        }
        compiled.push({ kind, cascade, delTokens });
      }
    } catch (err) {
      if (err && !Number.isInteger(err.failedOpIndex)) err.failedOpIndex = i;
      throw err;
    }
  }

  // Pass 2: Execute validated operations on buffer
  let newSeq = 0;
  const nextNewToken = () => {
    newSeq += 1;
    return `new:${newSeq}`;
  };
  const opResults = [];
  for (let i = 0; i < compiled.length; i += 1) {
    const c = compiled[i];
    try {
      if (c.kind === 'insert') {
        const res = executeSingleInsertOnBuffer(buf, c.items, c.placement, {
          includeAllSections,
          isDossier,
          task,
          resolvedAnchorLineToken: c.anchorToken,
          nextNewToken,
        });
        opResults.push({ op: 'insert', insertedTokens: res.insertedTodoTokens });
      } else if (c.kind === 'update') {
        const res = executeSingleUpdateOnBuffer(buf, c.params, {
          includeAllSections,
          isDossier,
          task,
          resolvedTargetToken: c.targetToken,
          resolvedMoveAnchorToken: c.moveAnchorToken,
        });
        opResults.push({
          op: 'update',
          targetToken: res.targetToken,
          preTodoIds: c.preTodoIds || res.preTodoIds || [],
          movedSubtree: Boolean(res.movedSubtree),
        });
      } else {
        const delRes = executeSingleDeleteOnBuffer(buf, c.delTokens, {
          cascade: c.cascade,
          includeAllSections,
          isDossier,
          task,
        });
        opResults.push({
          op: 'delete',
          deleted: delRes.deleted,
          deletedTodoIds: delRes.touchedTodoIds,
        });
      }
    } catch (err) {
      if (err && !Number.isInteger(err.failedOpIndex)) err.failedOpIndex = i;
      throw err;
    }
  }

  return { opResults };
}

/**
 * Pure entry point for structured CRUD operations (`insert`, `update`, `delete`, `batch`)
 * on a Markdown task dossier or external checklist file.
 */
export function applyTodoOpsToMarkdown(
  rawContent,
  {
    action = '',
    includeAllSections = false,
    isDossier = true,
    task = null,
    ...params
  } = {},
) {
  const normAction = String(action || '').trim().toLowerCase();
  if (!TODO_CRUD_ACTIONS.has(normAction) || normAction === 'list') {
    throw buildDossierError(
      `Invalid applyTodoOpsToMarkdown action "${action}". Expected insert, update, delete, or batch.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }

  const preferLf = Boolean(isDossier);
  const buf = createBuffer(rawContent, preferLf);
  let meta = {};

  if (normAction === 'insert') {
    const items = normalizeInsertItems(params);
    const placement = parseInsertPlacementParams(params);
    let newSeq = 0;
    const nextNewToken = () => `new:${(newSeq += 1)}`;
    const insRes = executeSingleInsertOnBuffer(buf, items, placement, {
      includeAllSections,
      isDossier,
      task,
      nextNewToken,
    });
    meta.insertedTokens = insRes.insertedTodoTokens;
  } else if (normAction === 'update') {
    const updRes = executeSingleUpdateOnBuffer(buf, params, {
      includeAllSections,
      isDossier,
      task,
    });
    meta.targetToken = updRes.targetToken;
    meta.preTodoIds = updRes.preTodoIds || [];
    meta.movedSubtree = Boolean(updRes.movedSubtree);
  } else if (normAction === 'delete') {
    const scannedBefore = scanMarkdownTodos(null, {
      includeAllSections,
      linesOverride: buf.lines,
    });
    const cascade = parseOptionalBooleanStrict(params.cascade, 'cascade') === true;
    const idList = Array.isArray(params.todoIds)
      ? params.todoIds
      : [
          {
            todoId: params.todoId,
            selector: params.selector,
            lineHash: params.lineHash,
            todoIndex: params.todoIndex,
            lineIndex: params.lineIndex,
          },
        ];
    if (idList.length === 0) {
      throw buildDossierError('`todoId` or non-empty `todoIds` is required for delete.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    if (idList.length > TASK_TODO_DELETE_MAX_COUNT) {
      throw buildDossierError(
        `Cannot delete more than ${TASK_TODO_DELETE_MAX_COUNT} todo items at once.`,
        { code: 'invalid_request', statusCode: 400 },
      );
    }
    const seenKeys = new Set();
    const targets = idList.map((entry, idx) => {
      const obj =
        typeof entry === 'string'
          ? { todoId: entry }
          : entry && typeof entry === 'object'
            ? entry
            : {};
      const sel = parseTargetSelectorParams(obj, { requireTarget: true, primaryField: 'todoId' });
      const resolved = resolveTodoSelector(scannedBefore.todos, sel);
      if (!resolved) {
        throw buildDossierError(
          `Target todo item (${sel.rawLabel}) changed or no longer matches disk.`,
          { code: 'dossier_conflict', statusCode: 409 },
        );
      }
      if (seenKeys.has(resolved.todoIndex)) {
        throw buildDossierError(`Duplicate target "${resolved.todoId}" in todoIds[${idx}].`, {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      seenKeys.add(resolved.todoIndex);
      return { token: null, ...sel };
    });
    const delRes = executeSingleDeleteOnBuffer(buf, targets, {
      cascade,
      includeAllSections,
      isDossier,
      task,
      scannedOverride: scannedBefore,
    });
    meta.deleted = delRes.deleted;
    meta.deletedTodoIds = delRes.touchedTodoIds;
  } else if (normAction === 'batch') {
    const batchRes = executeBatchOpsOnBuffer(buf, params.ops, {
      includeAllSections,
      isDossier,
      task,
    });
    meta.opResults = batchRes.opResults;
  }

  if (preferLf && !includeAllSections) {
    // Normalize dossier body spacing when todos section exists (without touching fenced blocks inside todos)
    normalizeSectionBlankSpacingInTodos(buf, false);
  }

  const nextContent = serializeBuffer(buf);
  const parsedAfter = scanMarkdownTodos(nextContent, { includeAllSections });
  const touchedTodoIds = [];
  const seenTouched = new Set();
  const pushTouchedTodoId = (id) => {
    if (id && !seenTouched.has(id)) {
      seenTouched.add(id);
      touchedTodoIds.push(id);
    }
  };
  if (meta.insertedTokens) {
    for (const tk of meta.insertedTokens) {
      const found = locateByToken(parsedAfter, buf.tokens, tk);
      if (found) pushTouchedTodoId(found.todoId);
    }
  } else if (meta.targetToken) {
    for (const id of meta.preTodoIds || []) {
      pushTouchedTodoId(id);
    }
    const found = locateByToken(parsedAfter, buf.tokens, meta.targetToken);
    if (found) {
      if (meta.movedSubtree) {
        for (const id of collectSubtreeTodoIdsFromScan(parsedAfter.todos, found, true)) {
          pushTouchedTodoId(id);
        }
      } else {
        pushTouchedTodoId(found.todoId);
      }
    }
  } else if (Array.isArray(meta.deletedTodoIds) || Array.isArray(meta.deleted)) {
    for (const id of meta.deletedTodoIds || []) {
      pushTouchedTodoId(id);
    }
    for (const d of meta.deleted || []) {
      pushTouchedTodoId(d.todoId);
    }
  } else if (Array.isArray(meta.opResults)) {
    for (const r of meta.opResults) {
      for (const tk of r.insertedTokens || []) {
        const found = locateByToken(parsedAfter, buf.tokens, tk);
        if (found) pushTouchedTodoId(found.todoId);
      }
      for (const id of r.preTodoIds || []) {
        pushTouchedTodoId(id);
      }
      if (r.targetToken) {
        const found = locateByToken(parsedAfter, buf.tokens, r.targetToken);
        if (found) {
          if (r.movedSubtree) {
            for (const id of collectSubtreeTodoIdsFromScan(parsedAfter.todos, found, true)) {
              pushTouchedTodoId(id);
            }
          } else {
            pushTouchedTodoId(found.todoId);
          }
        }
      }
      for (const id of r.deletedTodoIds || []) {
        pushTouchedTodoId(id);
      }
      for (const d of r.deleted || []) {
        pushTouchedTodoId(d.todoId);
      }
    }
  }

  return {
    ok: true,
    action: normAction,
    content: nextContent,
    markdown: nextContent,
    contentSha256: computeDossierContentSha256(nextContent),
    parsed: parsedAfter,
    touchedTodoIds,
    deleted: meta.deleted || undefined,
    opResults: meta.opResults || undefined,
    inserted: meta.insertedTokens
      ? meta.insertedTokens.map((tk) => locateByToken(parsedAfter, buf.tokens, tk)).filter(Boolean)
      : undefined,
    todo: meta.targetToken
      ? locateByToken(parsedAfter, buf.tokens, meta.targetToken)
      : meta.insertedTokens?.[0]
        ? locateByToken(parsedAfter, buf.tokens, meta.insertedTokens[0])
        : meta.deleted?.[0] || null,
  };
}

/**
 * Backwards-compatible wrapper for single legacy task dossier actions
 * (`toggle_todo`, `add_todo`, `edit_todo`, `delete_todo`, `reorder_todo`).
 * Uses `blocks[k]` subtree deletion so `delete_todo` no longer leaves orphaned indented children/notes.
 */
export function applyTodoMutationToMarkdown(
  existingMarkdown,
  {
    action = '',
    todoIndex = undefined,
    lineIndex = undefined,
    lineHash = undefined,
    fromTodoIndex = undefined,
    fromLineIndex = undefined,
    fromLineHash = undefined,
    toTodoIndex = undefined,
    targetIndex = undefined,
    toLineIndex = undefined,
    toLineHash = undefined,
    text = undefined,
    checked = undefined,
    position = undefined,
    cascade = false,
    includeAllSections = false,
    task = null,
  } = {},
) {
  const normAction = String(action || '').trim().toLowerCase();
  if (!TASK_TODO_ACTIONS.has(normAction)) {
    throw buildDossierError(
      `Invalid todo action "${action}". Expected one of: toggle_todo, add_todo, edit_todo, delete_todo, reorder_todo.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }

  const normText = normalizeEol(existingMarkdown || '');
  const includeAll = Boolean(includeAllSections);

  if (normAction === 'add_todo') {
    const res = applyTodoOpsToMarkdown(normText, {
      action: 'insert',
      text,
      position,
      includeAllSections: includeAll,
      isDossier: true,
      task,
    });
    return {
      ok: true,
      action: normAction,
      markdown: res.markdown,
      todo: res.todo,
      touchedTodoIds: res.touchedTodoIds || (res.todo?.todoId ? [res.todo.todoId] : []),
      parsed: parseTaskDossierTodos(res.markdown, { includeAllSections: includeAll }),
    };
  }

  const scanned = scanMarkdownTodos(normText, { includeAllSections: includeAll });

  if (normAction === 'reorder_todo') {
    const rawFromTodo = fromTodoIndex !== undefined ? fromTodoIndex : todoIndex;
    const rawFromLine = fromLineIndex !== undefined ? fromLineIndex : lineIndex;
    const rawFromHash = fromLineHash !== undefined ? fromLineHash : lineHash;
    const rawToTodo = toTodoIndex !== undefined ? toTodoIndex : targetIndex;

    const pFromTodoIdx = parseNonNegativeIntSelector(rawFromTodo, 'fromTodoIndex');
    const pFromLineIdx = parseNonNegativeIntSelector(rawFromLine, 'fromLineIndex');
    const fromHashSel = parseTodoLineHashSelector(rawFromHash, 'fromLineHash');

    const pToTodoIdx = parseNonNegativeIntSelector(rawToTodo, 'toTodoIndex');
    const pToLineIdx = parseNonNegativeIntSelector(toLineIndex, 'toLineIndex');
    const toHashSel = parseTodoLineHashSelector(toLineHash, 'toLineHash');

    if (pFromTodoIdx === null && pFromLineIdx === null && !fromHashSel.hash) {
      throw buildDossierError(
        '`fromTodoIndex`, `fromLineIndex`, or `fromLineHash` is required for reorder_todo.',
        { code: 'invalid_request', statusCode: 400 },
      );
    }
    if (pToTodoIdx === null && pToLineIdx === null && !toHashSel.hash) {
      throw buildDossierError(
        '`toTodoIndex`, `targetIndex`, `toLineIndex`, or `toLineHash` is required for reorder_todo.',
        { code: 'invalid_request', statusCode: 400 },
      );
    }

    const sourceTodo = resolveTodoSelector(scanned.todos, {
      todoIndex: pFromTodoIdx,
      lineIndex: pFromLineIdx,
      hash: fromHashSel.hash,
      occ: fromHashSel.occ,
    });
    if (!sourceTodo) {
      throw buildDossierError(
        'Source todo item changed or no longer matches the dossier on disk.',
        { code: 'dossier_conflict', statusCode: 409 },
      );
    }

    const destTodo = resolveTodoSelector(scanned.todos, {
      todoIndex: pToTodoIdx,
      lineIndex: pToLineIdx,
      hash: toHashSel.hash,
      occ: toHashSel.occ,
    });
    if (!destTodo) {
      throw buildDossierError(
        'Target todo position changed or no longer matches the dossier on disk.',
        { code: 'dossier_conflict', statusCode: 409 },
      );
    }

    const fromIdx = sourceTodo.todoIndex;
    const toIdx = destTodo.todoIndex;
    if (fromIdx === toIdx) {
      const parsedSame = parseTaskDossierTodos(normText, { includeAllSections: includeAll });
      return {
        ok: true,
        action: normAction,
        noop: true,
        fromIndex: fromIdx,
        toIndex: toIdx,
        markdown: normText,
        todo: parsedSame.todos[fromIdx] || null,
        parsed: parsedSame,
      };
    }

    if (toIdx > sourceTodo.todoIndex && toIdx < sourceTodo.subtreeEndIndex) {
      throw buildDossierError(
        'Cannot reorder a parent todo into its own nested sub-todo block.',
        { code: 'invalid_todo_reorder_hierarchy', statusCode: 400 },
      );
    }
    if (sourceTodo.indentWidth !== destTodo.indentWidth) {
      throw buildDossierError(
        'Cannot reorder todo items across different indentation levels.',
        { code: 'invalid_todo_reorder_hierarchy', statusCode: 400 },
      );
    }
    if (sourceTodo.parentTodoIndex !== destTodo.parentTodoIndex) {
      throw buildDossierError(
        'Cannot reorder todo items across different parent todos.',
        { code: 'invalid_todo_reorder_hierarchy', statusCode: 400 },
      );
    }
    if (sourceTodo.siblingGroupId !== destTodo.siblingGroupId) {
      throw buildDossierError(
        'Cannot reorder todo items across separate sections or subheadings.',
        { code: 'invalid_todo_reorder_hierarchy', statusCode: 400 },
      );
    }

    const movedSubtreePreIds = collectSubtreeTodoIdsFromScan(scanned.todos, sourceTodo, true);
    const blocks = scanned.blocks || computeTodoLineBlocks(scanned);
    const groupTodos = scanned.todos.filter((td) => td.siblingGroupId === sourceTodo.siblingGroupId);
    const groupBlocks = groupTodos.map((td) => blocks[td.todoIndex]);
    const fromGroupPos = groupTodos.findIndex((td) => td.todoIndex === fromIdx);
    const toGroupPos = groupTodos.findIndex((td) => td.todoIndex === toIdx);
    if (fromGroupPos < 0 || toGroupPos < 0) {
      throw buildDossierError(
        'Source and target todo items must belong to the same contiguous sibling group.',
        { code: 'invalid_todo_reorder_hierarchy', statusCode: 400 },
      );
    }

    const reorderedGroupBlocks = [...groupBlocks];
    const [movedBlock] = reorderedGroupBlocks.splice(fromGroupPos, 1);
    reorderedGroupBlocks.splice(toGroupPos, 0, movedBlock);

    const outLines = [];
    let cursor = 0;
    let movedLandingLineIndex = -1;
    for (let i = 0; i < groupBlocks.length; i += 1) {
      outLines.push(...scanned.lines.slice(cursor, groupBlocks[i].start));
      if (reorderedGroupBlocks[i] === movedBlock) {
        movedLandingLineIndex = outLines.length;
      }
      outLines.push(...reorderedGroupBlocks[i].lines);
      cursor = groupBlocks[i].end;
    }
    outLines.push(...scanned.lines.slice(cursor));
    const nextMarkdown = outLines.join('\n');
    const parsedAfter = parseTaskDossierTodos(nextMarkdown, { includeAllSections: includeAll });
    const landedTodo =
      parsedAfter.todos.find((td) => td.lineIndex === movedLandingLineIndex) ||
      parsedAfter.todos[toIdx] ||
      null;
    const landedTodoIndex = landedTodo ? landedTodo.todoIndex : toIdx;
    const movedSubtreePostIds = landedTodo
      ? collectSubtreeTodoIdsFromScan(parsedAfter.todos, landedTodo, true)
      : [];
    return {
      ok: true,
      action: normAction,
      noop: false,
      fromIndex: fromIdx,
      toIndex: landedTodoIndex,
      markdown: nextMarkdown,
      todo: landedTodo,
      touchedTodoIds: [...new Set([...movedSubtreePreIds, ...movedSubtreePostIds])],
      parsed: parsedAfter,
    };
  }

  const parsedTodoIdx = parseNonNegativeIntSelector(todoIndex, 'todoIndex');
  const parsedLineIdx = parseNonNegativeIntSelector(lineIndex, 'lineIndex');
  const hashSel = parseTodoLineHashSelector(lineHash, 'lineHash');
  const cleanLineHash = hashSel.hash;
  if (parsedTodoIdx === null && parsedLineIdx === null && !cleanLineHash) {
    throw buildDossierError(
      `\`todoIndex\`, \`lineIndex\`, or \`lineHash\` is required for ${normAction}.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }

  if (normAction === 'toggle_todo' || normAction === 'edit_todo') {
    const explicitChecked =
      normAction === 'toggle_todo' ? parseOptionalBooleanStrict(checked, 'checked') : undefined;
    const cleanEditText = normAction === 'edit_todo' ? validateTodoTextInput(text) : undefined;
    const target = resolveTodoSelector(scanned.todos, {
      todoIndex: parsedTodoIdx,
      lineIndex: parsedLineIdx,
      hash: cleanLineHash,
      occ: hashSel.occ,
    });
    if (!target) {
      throw buildDossierError(
        'Target todo item changed or no longer matches the dossier on disk.',
        { code: 'dossier_conflict', statusCode: 409 },
      );
    }
    const nextChecked =
      normAction === 'toggle_todo'
        ? explicitChecked !== undefined
          ? explicitChecked
          : !target.checked
        : target.checked;
    const nextText = normAction === 'edit_todo' ? cleanEditText : target.text;
    const updatedLine = `${target.indent}${target.marker} [${nextChecked ? 'x' : ' '}] ${nextText}`;
    const nextLines = [...scanned.lines];
    nextLines[target.lineIndex] = updatedLine;
    const nextMarkdown = nextLines.join('\n');
    const parsedAfter = parseTaskDossierTodos(nextMarkdown, { includeAllSections: includeAll });
    const updatedTodo = parsedAfter.todos[target.todoIndex] || null;
    return {
      ok: true,
      action: normAction,
      markdown: nextMarkdown,
      todo: updatedTodo,
      touchedTodoIds: [...new Set([target.todoId, updatedTodo?.todoId].filter(Boolean))],
      parsed: parsedAfter,
    };
  }

  // delete_todo -> use subtree/block-safe deletion Engine
  const target = resolveTodoSelector(scanned.todos, {
    todoIndex: parsedTodoIdx,
    lineIndex: parsedLineIdx,
    hash: cleanLineHash,
    occ: hashSel.occ,
  });
  if (!target) {
    throw buildDossierError(
      'Target todo item changed or no longer matches the dossier on disk.',
      { code: 'dossier_conflict', statusCode: 409 },
    );
  }
  const cascadeFlag = parseOptionalBooleanStrict(cascade, 'cascade') === true;
  const delRes = applyTodoOpsToMarkdown(normText, {
    action: 'delete',
    todoId: target.todoId,
    cascade: cascadeFlag,
    includeAllSections: includeAll,
    isDossier: true,
    task,
  });
  return {
    ok: true,
    action: normAction,
    markdown: delRes.markdown,
    todo: { ...target },
    touchedTodoIds: delRes.touchedTodoIds || (target.todoId ? [target.todoId] : []),
    parsed: parseTaskDossierTodos(delRes.markdown, { includeAllSections: includeAll }),
  };
}

/**
 * Losslessly toggle or append a todo checkbox inside an external/mounted checklist `.md` file
 * while preserving original line endings (`\r\n` / `\n`), trailing whitespace, indented fenced code blocks,
 * and nested note lines byte-for-byte.
 */
export function applyChecklistDocTodoMutation(
  rawContent,
  {
    action = '',
    selector = undefined,
    lineHash = undefined,
    todoIndex = undefined,
    lineIndex = undefined,
    checked = undefined,
    text = undefined,
    sectionGroup = '',
    sectionHeading = '',
    sectionOrder = undefined,
    position = undefined,
  } = {},
) {
  const normAction = String(action || '').trim().toLowerCase();
  if (normAction !== 'toggle_doc_todo' && normAction !== 'add_doc_todo') {
    throw buildDossierError(
      `Invalid checklist doc action "${action}". Expected toggle_doc_todo or add_doc_todo.`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  const rawStr = String(rawContent ?? '');
  const scanned = scanMarkdownTodos(rawStr, { includeAllSections: true });

  if (normAction === 'toggle_doc_todo') {
    const rawSel =
      selector !== undefined && selector !== null && selector !== '' ? selector : lineHash;
    const hashSel = parseTodoLineHashSelector(rawSel, selector !== undefined ? 'selector' : 'lineHash');
    const parsedTodoIdx = parseNonNegativeIntSelector(todoIndex, 'todoIndex');
    const parsedLineIdx = parseNonNegativeIntSelector(lineIndex, 'lineIndex');
    if (!hashSel.hash && parsedTodoIdx === null && parsedLineIdx === null) {
      throw buildDossierError(
        '`selector`, `lineHash`, `todoIndex`, or `lineIndex` is required for toggle_doc_todo.',
        { code: 'invalid_request', statusCode: 400 },
      );
    }
    const explicitChecked = parseOptionalBooleanStrict(checked, 'checked');
    const target = resolveTodoSelector(scanned.todos, {
      todoIndex: parsedTodoIdx,
      lineIndex: parsedLineIdx,
      hash: hashSel.hash,
      occ: hashSel.occ,
    });
    if (!target) {
      throw buildDossierError(
        'Target checklist todo item changed or no longer matches the document on disk.',
        { code: 'dossier_conflict', statusCode: 409 },
      );
    }

    const nextChecked = explicitChecked !== undefined ? explicitChecked : !target.checked;
    const { lines, eols } = splitLinesPreservingEol(rawStr);
    const origLine = lines[target.lineIndex];
    if (origLine === undefined) {
      throw buildDossierError('Target line index is out of range for checklist document.', {
        code: 'dossier_conflict',
        statusCode: 409,
      });
    }
    const updatedLine = origLine.replace(
      /^(\s*[-*+]\s+\[)([ xX])(\]\s+.*)$/,
      (_, p1, _cur, p3) => `${p1}${nextChecked ? 'x' : ' '}${p3}`,
    );
    if (updatedLine === origLine && target.checked !== nextChecked) {
      throw buildDossierError('Unable to update target checkbox line format.', {
        code: 'dossier_conflict',
        statusCode: 409,
      });
    }
    lines[target.lineIndex] = updatedLine;
    const nextRaw = joinLinesPreservingEol(lines, eols);
    const parsedAfter = scanMarkdownTodos(nextRaw, { includeAllSections: true });
    const updatedTodo = parsedAfter.todos[target.todoIndex] || null;
    return {
      ok: true,
      action: normAction,
      content: nextRaw,
      contentSha256: computeDossierContentSha256(nextRaw),
      todo: updatedTodo,
      parsed: parsedAfter,
    };
  }

  // add_doc_todo
  const cleanText = validateTodoTextInput(text);
  const rawPos =
    position === undefined || position === null || position === ''
      ? 'bottom'
      : String(position).trim().toLowerCase();
  if (rawPos !== 'top' && rawPos !== 'bottom') {
    throw buildDossierError(
      `Invalid todo position "${position}". Expected "top" or "bottom".`,
      { code: 'invalid_request', statusCode: 400 },
    );
  }
  const eol = rawStr.includes('\r\n') ? '\r\n' : '\n';
  const newTodoLine = `- [ ] ${cleanText}`;
  const { lines, eols } = splitLinesPreservingEol(rawStr);

  if (lines.length === 0) {
    const nextRaw = `${newTodoLine}${eol}`;
    const parsedAfter = scanMarkdownTodos(nextRaw, { includeAllSections: true });
    return {
      ok: true,
      action: normAction,
      content: nextRaw,
      contentSha256: computeDossierContentSha256(nextRaw),
      todo: parsedAfter.todos[0] || null,
      parsed: parsedAfter,
    };
  }

  const wantOrder =
    sectionOrder !== undefined && sectionOrder !== null && sectionOrder !== ''
      ? Number(sectionOrder)
      : null;
  const wantGroup = String(sectionGroup || '').trim();
  const wantHeading = String(sectionHeading || '').trim();
  let secStart = -1;
  let secEnd = lines.length;
  let secHeadingLine = -1;

  if ((Number.isInteger(wantOrder) && wantOrder > 0) || wantHeading || wantGroup) {
    let fence = null;
    let curGroup = '';
    let curHeading = '';
    let curOrder = 0;
    let matchedLevel = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i];
      const nextFence = stepFenceState(l, fence);
      if (fence !== null || nextFence !== null) {
        fence = nextFence;
        continue;
      }
      const hm = /^(#{1,6})\s+(.+)$/.exec(l);
      if (!hm) continue;
      const hmRaw = hm[2].trimEnd();
      if (!hmRaw) continue;
      const lvl = hm[1].length;
      const hTitle = stripTrailingHeadingHashes(hmRaw);
      if (lvl === 1) {
        curGroup = '';
        curHeading = '';
      } else if (lvl === 2) {
        curGroup = hTitle;
        curHeading = '';
        curOrder += 1;
      } else if (lvl === 3) {
        curHeading = hTitle;
        curOrder += 1;
      }

      if (secHeadingLine >= 0) {
        if (lvl <= matchedLevel) {
          secEnd = i;
          break;
        }
        continue;
      }

      const orderMatch = Number.isInteger(wantOrder) && wantOrder > 0 && curOrder === wantOrder;
      const headingMatch = wantHeading && curHeading === wantHeading;
      const groupMatch = !wantHeading && wantGroup && curGroup === wantGroup && lvl === 2;
      if (orderMatch || headingMatch || groupMatch) {
        secHeadingLine = i;
        secStart = i + 1;
        matchedLevel = lvl;
      }
    }
  }

  let insertAfterIdx = lines.length - 1;
  if (secHeadingLine >= 0) {
    if (rawPos === 'top') {
      insertAfterIdx = secHeadingLine;
      while (insertAfterIdx + 1 < secEnd && !lines[insertAfterIdx + 1].trim()) {
        insertAfterIdx += 1;
      }
      while (insertAfterIdx + 1 < secEnd && /^\s*>/.test(lines[insertAfterIdx + 1])) {
        insertAfterIdx += 1;
      }
    } else {
      let lastNonBlank = secHeadingLine;
      for (let i = secStart; i < secEnd; i += 1) {
        if (lines[i].trim()) lastNonBlank = i;
      }
      insertAfterIdx = lastNonBlank;
    }
  } else if (rawPos === 'top') {
    insertAfterIdx = -1;
  } else {
    let lastNonBlank = lines.length - 1;
    while (lastNonBlank >= 0 && !lines[lastNonBlank].trim()) {
      lastNonBlank -= 1;
    }
    insertAfterIdx = lastNonBlank;
  }

  let nextRaw = '';
  if (insertAfterIdx < 0) {
    nextRaw = `${newTodoLine}${eol}${rawStr}`;
  } else {
    if (!eols[insertAfterIdx]) {
      eols[insertAfterIdx] = eol;
    }
    const insertedEol = eols[insertAfterIdx] || eol;
    lines.splice(insertAfterIdx + 1, 0, newTodoLine);
    eols.splice(insertAfterIdx + 1, 0, insertedEol);
    nextRaw = joinLinesPreservingEol(lines, eols);
  }

  const parsedAfter = scanMarkdownTodos(nextRaw, { includeAllSections: true });
  const addedTodo =
    parsedAfter.todos.find((td) => td.lineIndex === insertAfterIdx + 1) ||
    parsedAfter.todos[parsedAfter.todos.length - 1] ||
    null;

  return {
    ok: true,
    action: normAction,
    content: nextRaw,
    contentSha256: computeDossierContentSha256(nextRaw),
    todo: addedTodo,
    parsed: parsedAfter,
  };
}

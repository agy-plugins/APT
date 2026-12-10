import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = join(__dirname, '..');
const THEME_CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const INDEX_HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');

function readLf(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  assert.equal(raw.charCodeAt(0) === 0xfeff, false, `${filePath} 不允许包含 UTF-8 BOM`);
  if (filePath.endsWith('.mjs')) {
    assert.equal(raw.includes('\r\n'), false, `${filePath} 必须严格使用 LF 行尾`);
  }
  return raw.replace(/\r\n/g, '\n');
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractCssRuleBlock(css, selectorPrefix) {
  const escaped = selectorPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|\\n)${escaped}`).exec(css);
  assert.ok(m, `缺少预期 CSS 规则头: ${selectorPrefix}`);
  const open = css.indexOf('{', m.index);
  assert.notEqual(open, -1, `CSS 规则缺少开括号: ${selectorPrefix}`);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  assert.fail(`CSS 规则括号未闭合: ${selectorPrefix}`);
}

function assertBoxInsetHairlineRule(css, selectorPrefix, { leftPx, linePct = 74 } = {}) {
  const blk = extractCssRuleBlock(css, selectorPrefix);
  assert.match(blk, /content:\s*['"]['"];/, `${selectorPrefix} 须定义空 content 伪元素`);
  assert.match(blk, /position:\s*absolute;/, `${selectorPrefix} 须使用 position: absolute`);
  assert.match(blk, new RegExp(`left:\\s*${leftPx}px;`), `${selectorPrefix} left 应内缩 ${leftPx}px`);
  assert.match(blk, new RegExp(`right:\\s*${leftPx}px;`), `${selectorPrefix} right 应内缩 ${leftPx}px`);
  assert.match(blk, /top:\s*0;/, `${selectorPrefix} 须置于盒内 top: 0 规避 paint 裁切`);
  assert.match(blk, /height:\s*1px;/, `${selectorPrefix} 须为 1px 细线`);
  assert.match(
    blk,
    new RegExp(`background:\\s*color-mix\\(in srgb,\\s*var\\(--pt-line\\)\\s+${linePct}%,\\s*transparent\\);`),
    `${selectorPrefix} 背景须使用 ${linePct}% 柔和 --pt-line`,
  );
  assert.match(blk, /pointer-events:\s*none;/, `${selectorPrefix} 须设置 pointer-events: none`);
  return blk;
}

test('tsk-068 伴侣多轨与实况速览行渐隐 1px 分割线（四态对称 + 动效/语义色零退化）', () => {
  const css = stripCssComments(readLf(THEME_CSS_PATH));

  // 1. 总控伴侣 .gc-tracks 顶部分隔线 + 呼吸留白 + 四态对称
  const gcTracksBlk = extractCssRuleBlock(css, '.gc-tracks {');
  assert.match(gcTracksBlk, /margin-top:\s*3px;/);
  assert.match(gcTracksBlk, /padding-top:\s*9px;/);
  assert.match(gcTracksBlk, /border-top:\s*1px solid color-mix\(in srgb,\s*var\(--pt-line\)\s+76%,\s*transparent\);/);
  for (const stateTracksPrefix of [
    ':root[data-theme="light"] .gc-tracks {',
    ':root[data-status-tint="off"] .gc-tracks {',
    ':root[data-theme="light"][data-status-tint="off"] .gc-tracks {',
  ]) {
    assert.match(
      extractCssRuleBlock(css, stateTracksPrefix),
      /border-top-color:\s*color-mix\(in srgb,\s*var\(--pt-line\)\s+76%,\s*transparent\);/,
      `${stateTracksPrefix} 四态顶部分隔线须保持一致柔和`,
    );
  }

  assert.match(extractCssRuleBlock(css, '.gc-tracks-list {'), /gap:\s*0;/);
  const gcTrackRowBlk = extractCssRuleBlock(css, '.gc-track-row {');
  assert.match(gcTrackRowBlk, /position:\s*relative;/);
  assert.match(gcTrackRowBlk, /padding:\s*5px 7px;/);
  const gcTrackSelBlk = extractCssRuleBlock(css, '.gc-track-row.is-selected {');
  assert.match(gcTrackSelBlk, /z-index:\s*1;/);
  assert.match(gcTrackSelBlk, /margin:\s*2px 0;/);

  assertBoxInsetHairlineRule(css, '.gc-track-row + .gc-track-row::before {', { leftPx: 8, linePct: 74 });
  const gcTrackHideBlk = extractCssRuleBlock(
    css,
    '.gc-track-row:is(:hover:not(:disabled), :focus-visible:not(:disabled), .is-selected, .is-active)::before,',
  );
  assert.match(gcTrackHideBlk, /opacity:\s*0;/);
  assert.match(
    css,
    /\.gc-track-row:is\(:hover:not\(:disabled\),\s*:focus-visible:not\(:disabled\),\s*\.is-selected,\s*\.is-active\)\s*\+\s*\.gc-track-row::before/,
  );

  // 严保 .gc-pill.* 在 Tint OFF 下保留语义色、浅色未填格特异度与 6 皮肤动效
  assert.equal(/\[data-status-tint="off"\]\s+\.gc-pill\b/.test(css), false);
  assert.match(css, /:root\[data-theme="light"\]\s+\.gc-seg:not\(\.is-filled\):not\(\.is-active\)\s*\{/);

  // 2. 实况速览卡与已归档行 (.running-list > .qrow, .tasks-body .qrow) 盒内 top: 0 渐隐 1px 细线
  assert.match(extractCssRuleBlock(css, '.running-list,\n.card-rows {'), /gap:\s*0;/);
  assert.match(extractCssRuleBlock(css, '.tasks-subsec {'), /gap:\s*0;/);
  const qrowInnerBlk = extractCssRuleBlock(css, '.running-list > .qrow,\n.tasks-body .qrow {');
  assert.match(qrowInnerBlk, /padding:\s*9px 10px;/);
  assert.match(qrowInnerBlk, /border-color:\s*transparent;/);
  assert.match(qrowInnerBlk, /background:\s*transparent;/);
  const qrowActiveBlk = extractCssRuleBlock(css, '.running-list > .qrow.active-main,\n.tasks-body .qrow.active-main {');
  assert.match(qrowActiveBlk, /z-index:\s*1;/);
  assert.match(qrowActiveBlk, /margin:\s*2px 0;/);

  assertBoxInsetHairlineRule(css, '.running-list > .qrow + .qrow::before,\n.tasks-body .qrow + .qrow::before {', {
    leftPx: 10,
    linePct: 72,
  });
  const qrowHideBlk = extractCssRuleBlock(
    css,
    '.running-list > .qrow:is(:hover, :focus-visible, :focus-within, .active-main)::before,',
  );
  assert.match(qrowHideBlk, /opacity:\s*0;/);
  assert.match(
    css,
    /\.running-list > \.qrow:is\(:hover,\s*:focus-visible,\s*:focus-within,\s*\.active-main\) \+ \.qrow::before/,
  );
  assert.match(
    css,
    /\.tasks-body \.qrow:is\(:hover,\s*:focus-visible,\s*:focus-within,\s*\.active-main\) \+ \.qrow::before/,
  );

  // Tint OFF 下实况/已归档悬停行同样保持柔雾无边框，同时保留 .qrow.active-main 聚焦环与 .run-dot 动效
  for (const offHoverPrefix of [
    ':root[data-status-tint="off"] .running-list > .qrow:not(.active-main):hover,',
    ':root[data-theme="light"][data-status-tint="off"] .running-list > .qrow:not(.active-main):hover,',
  ]) {
    const blk = extractCssRuleBlock(css, offHoverPrefix);
    assert.match(blk, /border-color:\s*transparent;/);
    assert.match(blk, /background:\s*var\(--pt-hover\);/);
  }
  assert.match(extractCssRuleBlock(css, '.qrow.active-main {'), /box-shadow:[\s\S]*?0 0 0 2px/);
  assert.match(extractCssRuleBlock(css, '.run-dot {'), /animation:\s*ptPulse 1\.6s ease-in-out infinite;/);
});

test('tsk-068 全盘其余扁平列表（知识库、Worktree、已归档任务/线程/外部会话、按标签筛选浮层、关联弹窗）渐隐 1px 细线', () => {
  const css = stripCssComments(readLf(THEME_CSS_PATH));

  // 1. 知识库主题列表
  assert.match(extractCssRuleBlock(css, '.mem-topics-list {'), /gap:\s*0;/);
  const memCardBlk = extractCssRuleBlock(css, '.mem-topic-card {');
  assert.match(memCardBlk, /position:\s*relative;/);
  assert.match(memCardBlk, /padding:\s*10px 10px;/);
  assert.match(extractCssRuleBlock(css, '.mem-topic-card.is-active {'), /z-index:\s*1;\s*margin:\s*2px 0;/);
  assertBoxInsetHairlineRule(css, '.mem-topics-list > .mem-topic-card + .mem-topic-card::before,', {
    leftPx: 10,
    linePct: 74,
  });
  const memHideBlk = extractCssRuleBlock(
    css,
    '.mem-topics-list > .mem-topic-card:is(:hover, :focus-visible, :focus-within, .is-active)::before,',
  );
  assert.match(memHideBlk, /opacity:\s*0;/);

  // 2. Worktree 列表
  assert.match(extractCssRuleBlock(css, '.wt-grid {'), /gap:\s*0;/);
  assert.match(extractCssRuleBlock(css, '.wt-card {'), /position:\s*relative;/);
  assertBoxInsetHairlineRule(css, '.wt-grid > .wt-card + .wt-card::before,', {
    leftPx: 10,
    linePct: 74,
  });
  const wtHideBlk = extractCssRuleBlock(
    css,
    '.wt-grid > .wt-card:is(:hover, :focus-visible, :focus-within, .is-selected, .active-main)::before,',
  );
  assert.match(wtHideBlk, /opacity:\s*0;/);

  // 3. 已归档任务区：折叠头分隔线 + 任务列表渐隐细线 + 任务内关联已归档线程子列表细线
  assert.match(
    extractCssRuleBlock(css, '.archived-card-hdr {'),
    /border-bottom:\s*1px solid color-mix\(in srgb,\s*var\(--pt-line\)\s+76%,\s*transparent\);/,
  );
  assert.match(
    extractCssRuleBlock(css, '.archived-card.is-collapsed .archived-card-hdr,\n.archived-card.is-collapsed .card-head {'),
    /border-bottom:\s*0;/,
  );
  const archSecBodyBlk = extractCssRuleBlock(css, '.pt-ctask-arch-sec-body {');
  assert.match(archSecBodyBlk, /padding-top:\s*8px;/);
  assert.match(archSecBodyBlk, /border-top:\s*1px solid color-mix\(in srgb,\s*var\(--pt-line\)\s+76%,\s*transparent\);/);

  assert.match(extractCssRuleBlock(css, '.pt-ctask-arch-tasks-list {'), /gap:\s*0;/);
  assert.match(extractCssRuleBlock(css, '.pt-ctask-arch-task-item {'), /position:\s*relative;/);
  for (const archItemFlatPrefix of [
    '.pt-ctask-arch-tasks-list > .pt-ctask-arch-task-item,\n:root[data-theme="light"] .pt-ctask-arch-tasks-list > .pt-ctask-arch-task-item {',
    ':root[data-status-tint="off"] .pt-ctask-arch-tasks-list > .pt-ctask-arch-task-item {',
    ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-arch-tasks-list > .pt-ctask-arch-task-item {',
  ]) {
    const blk = extractCssRuleBlock(css, archItemFlatPrefix);
    assert.match(blk, /border-color:\s*transparent;/);
    assert.match(blk, /background:\s*transparent;/);
    assert.match(blk, /box-shadow:\s*none;/);
  }
  assertBoxInsetHairlineRule(
    css,
    '.pt-ctask-arch-tasks-list > .pt-ctask-arch-task-item + .pt-ctask-arch-task-item::before,',
    { leftPx: 10, linePct: 74 },
  );
  const archTaskHideBlk = extractCssRuleBlock(
    css,
    '.pt-ctask-arch-tasks-list > .pt-ctask-arch-task-item:is(:hover, :focus-visible, :focus-within, .is-selected, .is-active)::before,',
  );
  assert.match(archTaskHideBlk, /opacity:\s*0;/);

  assert.match(extractCssRuleBlock(css, '.pt-ctask-arch-list {'), /gap:\s*0;/);
  assert.match(
    extractCssRuleBlock(css, '.pt-ctask-arch-task-item > .pt-ctask-arch-list {'),
    /border-top:\s*1px solid color-mix\(in srgb,\s*var\(--pt-line\)\s+74%,\s*transparent\);/,
  );
  assertBoxInsetHairlineRule(css, '.pt-ctask-arch-list > .qrow + .qrow::before {', {
    leftPx: 10,
    linePct: 72,
  });
  const archChildHideBlk = extractCssRuleBlock(
    css,
    '.pt-ctask-arch-list > .qrow:is(:hover, :focus-visible, :focus-within, .active-main)::before,',
  );
  assert.match(archChildHideBlk, /opacity:\s*0;/);

  // 4. 外部会话列表 (.ext-codex-card 带 content-visibility: auto 必须盒内 top: 0)
  assert.match(extractCssRuleBlock(css, '.ext-codex-list {'), /gap:\s*0;/);
  const extCardBlk = extractCssRuleBlock(css, '.ext-codex-card {');
  assert.match(extCardBlk, /position:\s*relative;/);
  assert.match(extCardBlk, /content-visibility:\s*auto;/);
  assertBoxInsetHairlineRule(css, '.ext-codex-list > .ext-codex-card + .ext-codex-card::before,', {
    leftPx: 10,
    linePct: 74,
  });
  const extHideBlk = extractCssRuleBlock(
    css,
    '.ext-codex-list > .ext-codex-card:is(:hover, :focus-visible, :focus-within, .is-selected, .active-main)::before,',
  );
  assert.match(extHideBlk, /opacity:\s*0;/);

  // 5. 按标签筛选浮层下拉列表
  assert.match(extractCssRuleBlock(css, '.pt-arch-label-pop-search {'), /border-bottom:\s*1px solid var\(--pt-line\);/);
  assert.match(extractCssRuleBlock(css, '.pt-arch-label-pop-list {'), /gap:\s*0;/);
  const popItemBlk = extractCssRuleBlock(css, '.pt-arch-label-pop-item {');
  assert.match(popItemBlk, /position:\s*relative;/);
  assert.match(popItemBlk, /padding:\s*6\.5px 8px;/);
  assertBoxInsetHairlineRule(
    css,
    '.pt-arch-label-pop-list > .pt-arch-label-pop-item + .pt-arch-label-pop-item::before,',
    { leftPx: 8, linePct: 74 },
  );
  const popHideBlk = extractCssRuleBlock(
    css,
    '.pt-arch-label-pop-list > .pt-arch-label-pop-item:is(:hover, :focus-visible, .is-focused, .is-selected)::before,',
  );
  assert.match(popHideBlk, /opacity:\s*0;/);

  // 6. 关联线程弹窗列表
  assert.match(extractCssRuleBlock(css, '.pt-ctask-modal-link-list {'), /gap:\s*0;/);
  const linkItemBlk = extractCssRuleBlock(css, '.pt-ctask-modal-link-item {');
  assert.match(linkItemBlk, /position:\s*relative;/);
  assert.match(linkItemBlk, /padding:\s*8\.5px 9px;/);
  assertBoxInsetHairlineRule(
    css,
    '.pt-ctask-modal-link-list > .pt-ctask-modal-link-item + .pt-ctask-modal-link-item::before,',
    { leftPx: 9, linePct: 74 },
  );
  const linkHideBlk = extractCssRuleBlock(
    css,
    '.pt-ctask-modal-link-list > .pt-ctask-modal-link-item:is(:hover, :focus-visible, :focus-within, .is-selected, .is-active)::before,',
  );
  assert.match(linkHideBlk, /opacity:\s*0;/);
});

test('tsk-068 红线守恒：19 处 infinite、0 transition: all、0 裸 --pt-surface、9 类受护卡零左条、零 U+00B7', () => {
  const cssRaw = readLf(THEME_CSS_PATH);
  const css = stripCssComments(cssRaw);
  const html = readLf(INDEX_HTML_PATH);
  const js = readLf(APP_JS_PATH);
  const selfRaw = readLf(fileURLToPath(import.meta.url));

  const infMatches = css.match(/\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `theme.css 非注释 infinite 必须精确等于 19，当前为 ${infMatches.length}`);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(css), false, '禁止 transition: all');
  assert.equal(/--pt-surface\b(?!-)/.test(css), false, '禁止使用裸 --pt-surface 变量');

  const nineCards = [
    'overview-live-card',
    'running-card',
    'tasks-card',
    'qrow',
    'o2-th',
    'pt-ctask-card',
    'pt-ctask-arch-task-item',
    'decision-card',
    'ext-codex-card',
  ];
  const cardRe = new RegExp(`\\.(?:${nineCards.join('|')})(?![A-Za-z0-9_-])`);
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = ruleRe.exec(css)) !== null) {
    const sels = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    const body = m[2];
    for (const sel of sels) {
      if (cardRe.test(sel)) {
        assert.equal(/\bborder-left(?:-width|-style|-color)?\s*:/i.test(body), false, `受护卡片禁用 border-left*: ${sel}`);
        assert.equal(
          /\binset\s+(?!0(?:\s|px\b))-?[0-9.]+px\s+0\b/i.test(body),
          false,
          `受护卡片禁用横向 inset: ${sel}`,
        );
      }
    }
  }

  for (const [label, src] of [
    ['theme.css', cssRaw],
    ['index.html', html],
    ['app.js', js],
    ['tests/overview-companion-dividers-ui.test.mjs', selfRaw],
  ]) {
    assert.equal(src.includes('\u00b7'), false, `${label} 严禁包含中圆点 U+00B7`);
  }
});

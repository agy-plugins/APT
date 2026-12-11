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

function calcSelectorSpecificity(selector) {
  const cleaned = selector.replace(/::[a-zA-Z0-9_-]+/g, ' ');
  const ids = (cleaned.match(/#[A-Za-z0-9_-]+/g) || []).length;
  const classesAttrsPseudo = (cleaned.match(/\.[A-Za-z0-9_-]+|\[[^\]]+\]|:(?!not\(|has\(|is\(|where\()[a-zA-Z0-9_-]+/g) || []).length;
  return ids * 100 + classesAttrsPseudo * 10;
}

function maxSpecificityFor(cssNoComments, matcherFn) {
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let maxSpec = -1;
  let match;
  while ((match = ruleRe.exec(cssNoComments)) !== null) {
    const selectors = match[1].split(',').map((s) => s.trim()).filter(Boolean);
    const body = match[2];
    for (const sel of selectors) {
      if (matcherFn(sel, body)) {
        const spec = calcSelectorSpecificity(sel);
        if (spec > maxSpec) maxSpec = spec;
      }
    }
  }
  return maxSpec;
}

test('tsk-068 风格 1 柔雾细线：覆盖全盘容器、嵌套块、扁平行、无框编号、微胶囊与交互控件', () => {
  const cssRaw = readLf(THEME_CSS_PATH);
  const css = stripCssComments(cssRaw);
  const html = readLf(INDEX_HTML_PATH);

  // 1. 外层容器统一：10px 圆角 (--pt-r-lg) + 1px 细线 + 浅色 #ffffff 与克制浅影
  assert.match(css, /:root\[data-theme="light"\]\s+\.pt-card:not\(\.goal-card\):not\(\.overview-live-card\)\s*\{[^}]*background:\s*#ffffff;[^}]*border-color:\s*var\(--pt-line\);[^}]*box-shadow:\s*0 1px 2px rgba\(15,\s*23,\s*42,\s*0\.04\);/);
  for (const outerPrefix of [
    '.decisions-panel {',
    '.lib-card {',
    '.drawer {',
    '.mem-migrate-banner {',
    '.migration-transition-banner {',
    '.pt-arch-search-toolbar {',
    '.pt-dossier-bg-bar {'
  ]) {
    const blk = extractCssRuleBlock(css, outerPrefix);
    assert.match(blk, /border-radius:\s*var\(--pt-r-lg\);/, `${outerPrefix} 应收敛为 10px 圆角 (--pt-r-lg)`);
  }
  assert.match(css, /:root\[data-theme="light"\]\s+\.decisions-panel\s*\{[^}]*box-shadow:\s*0 1px 2px rgba\(15,\s*23,\s*42,\s*0\.04\);/);
  assert.match(css, /:root\[data-theme="light"\]\s+\.drawer\s*\{[^}]*background:\s*#ffffff;[^}]*box-shadow:\s*0 1px 2px rgba\(15,\s*23,\s*42,\s*0\.04\);/);
  assert.match(css, /:root\[data-theme="light"\]\s+\.pt-dossier-bg-bar\s*\{[^}]*background:\s*#ffffff;[^}]*box-shadow:\s*0 1px 2px rgba\(15,\s*23,\s*42,\s*0\.04\);/);
  assert.match(extractCssRuleBlock(css, '.pt-modal {'), /border:\s*1px solid var\(--pt-line\);/);
  assert.match(extractCssRuleBlock(css, '.gc-skin-popover {'), /border-radius:\s*var\(--pt-r-lg\);[^}]*border:\s*1px solid var\(--pt-line\);/s);
  assert.match(extractCssRuleBlock(css, '.pt-ctx-popover {'), /border-radius:\s*var\(--pt-r-lg\);[^}]*border:\s*1px solid var\(--pt-line\);/s);
  assert.match(extractCssRuleBlock(css, '.pt-arch-label-popover {'), /border-radius:\s*var\(--pt-r-lg\);[^}]*border:\s*1px solid var\(--pt-line\);/s);
  assert.match(css, /\.goal-card\[data-mood="working"\]/);
  assert.match(css, /:root\[data-theme="light"\]\s+\.goal-card:not\(\[data-mood="unbound"\]\)\s+#goal-kicker-text/);

  // 2. 内层嵌套块去硬双框：柔和透明细线或分层底色
  assert.match(extractCssRuleBlock(css, '.goal-companion {'), /border:\s*1px solid color-mix\(in srgb,\s*var\(--gc-accent\)\s*14%,\s*var\(--pt-line\)\);/);
  assert.match(extractCssRuleBlock(css, ':root[data-theme="light"] .goal-companion {'), /border-color:\s*color-mix\(in srgb,\s*var\(--gc-accent\)\s*14%,\s*var\(--pt-line\)\);/);
  for (const nestedPrefix of [
    '.update-detail-box {',
    '.claude-ssh-context-box {',
    '.codex-probe-box {',
    '.pt-dossier-diff-box {'
  ]) {
    const blk = extractCssRuleBlock(css, nestedPrefix);
    assert.match(blk, /border:\s*1px solid color-mix\(in srgb,\s*var\(--pt-line\)\s*76%,\s*transparent\);/, `${nestedPrefix} 应柔化内层双框描边`);
  }
  assert.match(extractCssRuleBlock(css, '.pt-merge-route {'), /border:\s*1px solid color-mix\(in srgb,\s*var\(--pt-line\)\s*82%,\s*transparent\);/);
  assert.match(extractCssRuleBlock(css, '.pt-rebind-route {'), /border:\s*1px solid color-mix\(in srgb,\s*var\(--pt-line\)\s*82%,\s*transparent\);/);

  // 3. 全盘列表行扁平悬停化：8px 圆角 + 透明 idle 边 + 轻柔悬停 + 保留选中高亮
  for (const rowPrefix of [
    '.gc-track-row {',
    '.wt-card {',
    '.mem-topic-card {',
    '.ext-codex-card {',
    '.pt-ctask-modal-link-item {',
    '.pt-dossier-todo-item {'
  ]) {
    const blk = extractCssRuleBlock(css, rowPrefix);
    assert.match(blk, /border-radius:\s*var\(--pt-r-md\);/, `${rowPrefix} 应统一为 8px 圆角`);
    assert.match(blk, /border:\s*1px solid transparent;/, `${rowPrefix} 应采用透明 1px 细线`);
    assert.match(blk, /background:\s*transparent;/, `${rowPrefix} 闲置态应保持透明底`);
  }
  assert.match(extractCssRuleBlock(css, '.running-list > .qrow,\n.tasks-body .qrow {'), /border-color:\s*transparent;[^}]*background:\s*transparent;/);
  assert.match(extractCssRuleBlock(css, '.pt-ctask-arch-task-item {'), /border:\s*1px solid transparent;[^}]*border-radius:\s*var\(--pt-r-md\);/);
  assert.match(css, /\.pt-card\.pt-dossier-tl-item,\s*\n\.pt-dossier-tl-item\s*\{[^}]*border-radius:\s*var\(--pt-r-md\);[^}]*border:\s*1px solid transparent;[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/);
  assert.match(css, /\.pt-card\.pt-dossier-doc-item,\s*\n\.pt-dossier-doc-item\s*\{[^}]*border-radius:\s*var\(--pt-r-md\);[^}]*border:\s*1px solid transparent;[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/);
  assert.match(css, /\.qrow\.active-main\s*\{[^}]*box-shadow:/);

  // 4. 编号去框化与徽章柔底化
  for (const idPrefix of [
    '.gc-track-badge {',
    '.o2-tid {',
    '.tid-pill {',
    '.hdr-tid {',
    '.decision-id-badge {',
    '.mem-topic-id-pill {',
    '.ext-codex-sid-pill {',
    '.pt-ctask-id {'
  ]) {
    const blk = extractCssRuleBlock(css, idPrefix);
    assert.match(blk, /background:\s*transparent;/, `${idPrefix} 编号应去底色`);
    assert.match(blk, /border(?:-color)?:\s*(?:0|1px solid transparent|transparent);/, `${idPrefix} 编号应去硬描边`);
  }
  for (const pillPrefix of [
    '.goal-stat-chip {',
    '.gc-pill {',
    '.o2-wchip {',
    '.meta-pill {',
    '.lib-path-pill {',
    '.update-badge {',
    '.update-pill {',
    '.dec-thread-badge {',
    '.dec-auto-tag {',
    '.o2-dec-badge {',
    '.mem-size-pill {',
    '.mem-kw-pill {',
    '.o2-stall-badge {',
    '.o2-snooze-badge {',
    '.o2-engine-badge {',
    '.o2-ssh-pill {',
    '.o2-err-badge {',
    '.o2-sandbox-badge {',
    '.pt-subagent-pill {',
    '.ext-readonly-badge {',
    '.ext-archived-badge {',
    '.ext-missing-badge {',
    '.ext-codex-badge {',
    '.ext-origin-badge {',
    '.ext-codex-branch-pill {',
    '.pt-ctask-status {',
    '.pt-ctask-issue {',
    '.pt-ctask-cnt {',
    '.pt-ctask-thread-badge {',
    '.pt-ctask-doc-pill {',
    '.pt-ctask-label {',
    '.pt-ctask-label-chip {',
    '.pt-dossier-tl-status {'
  ]) {
    const blk = extractCssRuleBlock(css, pillPrefix);
    assert.match(blk, /border(?:-color)?:\s*(?:0|1px solid transparent|transparent);/, `${pillPrefix} 微胶囊应无硬描边`);
  }

  // 5. 交互控件对齐：8px 分段槽 + 6px 滑块 + 6px 按钮 + 8px 输入框（严守 #settings-tabs / .settings-body）
  for (const segTrayPrefix of [
    '.seg-group {',
    '.archived-subtabs {',
    '.archived-filter-bar {',
    '.ext-codex-view-seg,\n.ext-engine-filter-seg {',
    '.pt-ctask-view-seg {',
    '.pt-ctask-detail-tabs {',
    '.nav-tabs.pt-dossier-tabs {'
  ]) {
    const blk = extractCssRuleBlock(css, segTrayPrefix);
    assert.match(blk, /border-radius:\s*var\(--pt-r-md\);/, `${segTrayPrefix} 槽应为 8px 圆角`);
  }
  for (const segBtnPrefix of [
    '.seg-btn {',
    '.archived-subtab-btn {',
    '.arch-filter-btn {',
    '.ext-codex-view-seg .seg-btn,\n.ext-engine-filter-seg .seg-btn {',
    '.pt-ctask-view-btn {',
    'button.pt-ctask-detail-tab {',
    '.pt-dossier-tabs > .nav-tab {'
  ]) {
    const blk = extractCssRuleBlock(css, segBtnPrefix);
    assert.match(blk, /border-radius:\s*var\(--pt-r-sm\);/, `${segBtnPrefix} 滑块按钮应为 6px 圆角`);
  }
  assert.match(css, /\.pt-dossier-tabs > \.nav-tab::after\s*\{\s*display:\s*none;\s*\}/);
  assert.ok(html.includes('id="dossier-nav-tabs" class="nav-tabs pt-dossier-tabs"'));

  // 严守 #settings-tabs 与 .settings-body 既有单测契约
  const settingsTabsSticky = extractCssRuleBlock(css, '#settings-tabs {');
  assert.match(settingsTabsSticky, /border:\s*0;\s*border-radius:\s*0;\s*background:\s*transparent;/);
  const settingsTabsTray = extractCssRuleBlock(css, '#settings-tabs::after {');
  assert.match(settingsTabsTray, /border-radius:\s*var\(--pt-r-md\);\s*background:\s*color-mix\(in srgb,\s*var\(--pt-fg\) 10%,\s*var\(--pt-bg\)\);\s*border:\s*1px solid var\(--pt-line-strong\);/);
  const settingsBody = extractCssRuleBlock(css, '.settings-body {');
  assert.match(settingsBody, /padding:\s*0 var\(--pt-inline\) 32px;\s*scroll-padding-top:\s*56px;/);

  // 按钮与输入框圆角对齐
  assert.match(extractCssRuleBlock(css, '.btn-list-load-more {'), /border-radius:\s*var\(--pt-r-sm\);/);
  assert.match(extractCssRuleBlock(css, '.pt-ctask-new-btn {'), /border-radius:\s*var\(--pt-r-sm\);/);
  for (const inputPrefix of [
    '.dec-custom-input {',
    '.pt-ctask-labels-editor {',
    'input[type="text"].pt-arch-search-input,\n.pt-arch-search-input {',
    'input[type="text"].pt-arch-label-menu-input,\n.pt-arch-label-menu-input {',
    '.pt-dossier-todo-input {',
    'input[type="text"].pt-ctask-detail-arch-input {'
  ]) {
    const blk = extractCssRuleBlock(css, inputPrefix);
    assert.match(blk, /border-radius:\s*var\(--pt-r-md\);/, `${inputPrefix} 输入容器应统一为 8px 圆角`);
  }
});

test('tsk-068 四态主题对称（深/浅 × Tint ON/OFF）与 .gc-pill 轻量语义色契约', () => {
  const css = stripCssComments(readLf(THEME_CSS_PATH));

  const requiredSelectors = [
    ':root[data-status-tint="off"] .decisions-panel',
    ':root[data-theme="light"][data-status-tint="off"] .decisions-panel',
    ':root[data-status-tint="off"] .gc-track-row',
    ':root[data-theme="light"][data-status-tint="off"] .gc-track-row',
    ':root[data-status-tint="off"] .running-list > .qrow',
    ':root[data-theme="light"][data-status-tint="off"] .running-list > .qrow',
    ':root[data-status-tint="off"] .pt-ctask-arch-task-item',
    ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-arch-task-item',
    ':root[data-status-tint="off"] .decision-id-badge',
    ':root[data-theme="light"][data-status-tint="off"] .decision-id-badge',
    ':root[data-theme="light"][data-status-tint="off"] .o2-th .o2-tid',
    ':root[data-theme="light"][data-status-tint="off"] .o2-th .o2-wchip',
    ':root[data-theme="light"][data-status-tint="off"] .qrow .tid-pill',
    ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-card .pt-ctask-id',
    ':root[data-status-tint="off"] .o2-engine-badge.is-claude',
    ':root[data-theme="light"][data-status-tint="off"] .o2-engine-badge.is-claude'
  ];
  for (const sel of requiredSelectors) {
    assert.equal(css.includes(sel), true, `缺少四态对称规则: ${sel}`);
  }

  // .gc-pill.* 在 data-status-tint="off" 下绝不抹除轻量语义色
  assert.equal(/\[data-status-tint="off"\]\s+\.gc-pill\b/.test(css), false, '.gc-pill.* 应在 Tint OFF 下保留轻量语义色');

  // 验证四态特异度：off-mode 严格高于同条件 on-mode
  const gcTrackLightOn = maxSpecificityFor(css, (s) => /^:root\[data-theme="light"\](?!\[data-status-tint\])\s+\.gc-track-row:not\(\.is-selected\)/.test(s));
  const gcTrackLightOff = maxSpecificityFor(css, (s) => /^:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.gc-track-row/.test(s));
  assert.ok(gcTrackLightOff > gcTrackLightOn, `light off .gc-track-row (${gcTrackLightOff}) 须高于 light on (${gcTrackLightOn})`);

  const qrowInnerLightOn = maxSpecificityFor(css, (s) => /^:root\[data-theme="light"\](?!\[data-status-tint\])\s+\.running-list\s*>\s*\.qrow/.test(s));
  const qrowInnerLightOff = maxSpecificityFor(css, (s) => /^:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.running-list\s*>\s*\.qrow/.test(s));
  assert.ok(qrowInnerLightOff > qrowInnerLightOn, `light off inner .qrow (${qrowInnerLightOff}) 须高于 light on (${qrowInnerLightOn})`);

  const decPanelLightOn = maxSpecificityFor(css, (s) => s === ':root[data-theme="light"] .decisions-panel');
  const decPanelLightOff = maxSpecificityFor(css, (s) => s === ':root[data-theme="light"][data-status-tint="off"] .decisions-panel');
  assert.ok(decPanelLightOff > decPanelLightOn, `light off .decisions-panel (${decPanelLightOff}) 须高于 light on (${decPanelLightOn})`);
});

test('tsk-068 动效零退化、9 类受护卡红线与零中间点/layoutMode 守恒', () => {
  const cssRaw = readLf(THEME_CSS_PATH);
  const css = stripCssComments(cssRaw);
  const html = readLf(INDEX_HTML_PATH);
  const js = readLf(APP_JS_PATH);

  // 1. 精确 19 处非注释 infinite、0 transition: all、0 裸 --pt-surface
  const infMatches = css.match(/\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `theme.css 非注释 infinite 必须精确等于 19，当前为 ${infMatches.length}`);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(css), false, '禁止 transition: all');
  assert.equal(/--pt-surface\b(?!-)/.test(css), false, '禁止使用裸 --pt-surface 变量');

  // 2. 既有关键动画与门控 100% 完整保留
  for (const token of [
    '.gc-orb-ring',
    '.gc-px-eyes',
    '.gc-geo-core',
    '.gc-seg.is-active',
    '.gc-poke-burst',
    '.gc-enter-ready',
    '.gc-enter-alert',
    '.is-just-filled',
    '.is-boosted',
    '.animate-shimmer-text::after',
    '.pt-reveal-in',
    '.pt-slash-menu.is-entering',
    ':root.pt-anim-paused',
    ':root.pt-all-idle',
    ':root[data-motion="soft"]',
    ':root[data-motion="off"]',
    '@media (prefers-reduced-motion: reduce)'
  ]) {
    assert.equal(css.includes(token), true, `动画或降效门控选择器丢失: ${token}`);
  }
  assert.match(css, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);/);
  assert.match(css, /overflow-anchor:\s*none;/);

  // 3. 9 类受护卡片零 border-left* 与零横向 inset
  const nineCards = [
    'overview-live-card', 'running-card', 'tasks-card', 'qrow', 'o2-th',
    'pt-ctask-card', 'pt-ctask-arch-task-item', 'decision-card', 'ext-codex-card'
  ];
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = ruleRe.exec(css)) !== null) {
    const sels = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    const body = m[2];
    for (const sel of sels) {
      const lastSeg = sel.split(/[\s>+~]+/).pop() || '';
      if (nineCards.some((c) => new RegExp(`\\.${c}(?![A-Za-z0-9_-])`).test(lastSeg))) {
        assert.equal(/border-left/i.test(body), false, `受护卡片禁用 border-left*: ${sel}`);
        assert.equal(/box-shadow:[^;]*inset\s+[1-9]\d*(?:\.\d+)?px\s+0/i.test(body), false, `受护卡片禁用横向 inset: ${sel}`);
      }
    }
  }

  // 4. 禁止引入 data-layout-mode / apt.layoutMode 与 U+00B7
  for (const [label, src] of [['theme.css', cssRaw], ['index.html', html], ['app.js', js]]) {
    assert.equal(src.includes('\u00b7'), false, `${label} 严禁包含中圆点 U+00B7`);
    assert.equal(src.includes('data-layout-mode'), false, `${label} 严禁引入 data-layout-mode`);
    assert.equal(src.includes('apt.layoutMode'), false, `${label} 严禁引入 apt.layoutMode`);
  }
});

test('tsk-068 视觉精修：工作线程一体化容器与细间隔线、窄屏空间感及待决策卡片无缝融合', () => {
  const css = stripCssComments(readLf(THEME_CSS_PATH));

  // 1. 宽屏主从工作台一体化 10px 容器 + 全高左轨双段渐变底色 + 竖分隔线 + 左轨行间细间隔线
  const wide640Match = /@container\s+pt-threads\s*\(min-width:\s*640px\)\s*\{([\s\S]*?)\n\}/.exec(css);
  assert.ok(wide640Match, '缺少 @container pt-threads (min-width: 640px) 规则块');
  const wide640Css = wide640Match[1];
  const cssBeforeWide640 = css.slice(0, wide640Match.index);
  const wide840Match = /@container\s+pt-threads\s*\(min-width:\s*840px\)\s*\{([\s\S]*?)\n\}/.exec(css);
  assert.ok(wide840Match, '缺少 @container pt-threads (min-width: 840px) 规则块');
  const cssAfterWide = css.slice(wide840Match.index + wide840Match[0].length);
  assert.match(
    wide640Css,
    /\.pt-threads-master-detail\s*\{[^}]*--pt-master-col:\s*248px;[^}]*grid-template-columns:\s*var\(--pt-master-col\)\s+minmax\(0,\s*1fr\);[^}]*gap:\s*0;[^}]*border-radius:\s*var\(--pt-r-lg\);[^}]*border:\s*1px solid var\(--pt-line\);[^}]*background:\s*linear-gradient\(\s*to right,\s*color-mix\(in srgb,\s*var\(--pt-bg\)\s+34%,\s*var\(--pt-surface-1\)\)\s+0,\s*color-mix\(in srgb,\s*var\(--pt-bg\)\s+34%,\s*var\(--pt-surface-1\)\)\s+var\(--pt-master-col,\s*248px\),\s*var\(--pt-surface-1\)\s+var\(--pt-master-col,\s*248px\),\s*var\(--pt-surface-1\)\s+100%\s*\);/s,
  );
  assert.match(
    wide640Css,
    /:root\[data-theme="light"\]\s+\.pt-threads-master-detail\s*\{[^}]*background:\s*linear-gradient\(\s*to right,\s*color-mix\(in srgb,\s*#0f172a\s+1\.8%,\s*#ffffff\)\s+0,\s*color-mix\(in srgb,\s*#0f172a\s+1\.8%,\s*#ffffff\)\s+var\(--pt-master-col,\s*248px\),\s*#ffffff\s+var\(--pt-master-col,\s*248px\),\s*#ffffff\s+100%\s*\);[^}]*box-shadow:\s*0 1px 2px rgba\(15,\s*23,\s*42,\s*0\.04\);/s,
  );
  assert.match(
    wide640Css,
    /\.pt-threads-master\s*\{[^}]*position:\s*sticky;[^}]*top:\s*12px;[^}]*height:\s*min\(640px,\s*calc\(100vh - 96px\)\);[^}]*max-height:\s*min\(640px,\s*calc\(100vh - 96px\)\);[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;[^}]*scrollbar-gutter:\s*stable;[^}]*padding:\s*10px 8px;[^}]*border:\s*0;[^}]*border-right:\s*1px solid var\(--pt-line\);[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/s,
  );
  assert.match(
    wide640Css,
    /:root\[data-theme="light"\]\s+\.pt-threads-master\s*\{[^}]*background:\s*transparent;[^}]*border-right-color:\s*var\(--pt-line\);[^}]*box-shadow:\s*none;/s,
  );
  assert.match(wide640Css, /\.pt-threads-detail\s*\{[^}]*padding:\s*14px 18px;[^}]*border-left:\s*1px solid var\(--pt-line\);[^}]*margin-left:\s*-1px;/s);
  const baseMasterBlk = extractCssRuleBlock(css, '.pt-threads-master {');
  assert.match(baseMasterBlk, /background:\s*color-mix\(in srgb,\s*var\(--pt-bg\)\s+34%,\s*transparent\);/);
  assert.match(baseMasterBlk, /max-height:\s*260px;/);
  assert.doesNotMatch(baseMasterBlk, /\bheight:\s*min\(640px/);
  assert.match(
    extractCssRuleBlock(cssBeforeWide640, ':root[data-theme="light"] .pt-threads-master-detail {'),
    /background:\s*#ffffff;[^}]*box-shadow:\s*0 1px 2px rgba\(15,\s*23,\s*42,\s*0\.04\);/s,
  );
  assert.match(
    extractCssRuleBlock(cssBeforeWide640, ':root[data-theme="light"] .pt-threads-master {'),
    /background:\s*rgba\(15,\s*23,\s*42,\s*0\.018\);/,
  );
  assert.doesNotMatch(
    cssAfterWide,
    /:root\[data-theme="light"\]\s+\.pt-threads-master(?:-detail)?\s*\{/,
    '宽屏 @container 之后不应再出现会覆盖全高渐变的浅色底座规则',
  );
  assert.match(
    wide840Match[1],
    /\.pt-threads-master-detail\s*\{[^}]*--pt-master-col:\s*276px;[^}]*grid-template-columns:\s*var\(--pt-master-col\)\s+minmax\(0,\s*1fr\);[^}]*gap:\s*0;/s,
  );

  const masterItemBlk = extractCssRuleBlock(css, 'button.pt-ctask-master-item {');
  assert.match(masterItemBlk, /padding:\s*9px 10px;/);
  const masterItemDivBlk = extractCssRuleBlock(css, '.pt-ctask-master-list > button.pt-ctask-master-item + button.pt-ctask-master-item::before {');
  assert.match(masterItemDivBlk, /height:\s*1px;/);
  assert.match(masterItemDivBlk, /color-mix\(in srgb,\s*var\(--pt-line\)\s+74%,\s*transparent\)/);
  assert.match(extractCssRuleBlock(css, '.pt-threads-master > .pt-ctask-lane + button.pt-ctask-master-item::before {'), /color-mix\(in srgb,\s*var\(--pt-line\)\s+74%,\s*transparent\)/);
  assert.match(css, /\.pt-ctask-master-list > button\.pt-ctask-master-item\.is-selected \+ button\.pt-ctask-master-item::before[\s\S]*?opacity:\s*0;/);

  // 2. 右侧详情头部分隔留白、活跃/已归档列表行间细间隔线与窄屏方案 C 同步空间感及防挤压折行
  const detailHdrBlk = extractCssRuleBlock(css, '.pt-ctask-detail-hdr {');
  assert.match(detailHdrBlk, /padding:\s*0 0 12px;/);
  assert.match(detailHdrBlk, /margin-bottom:\s*12px;/);
  assert.match(detailHdrBlk, /border-bottom:\s*1px solid var\(--pt-line\);/);
  assert.match(extractCssRuleBlock(css, '.pt-ctask-detail-body > .pt-ctask-threads {'), /gap:\s*0;/);
  assert.match(css, /\.pt-ctask-detail-arch-list\s*\{\s*display:\s*flex;\s*flex-direction:\s*column;\s*gap:\s*0;/);
  assert.match(extractCssRuleBlock(css, '.o2-tht {'), /overflow:\s*hidden;/);
  const taskThreadBadgeBlk = extractCssRuleBlock(css, '.pt-ctask-thread-badge {');
  assert.match(taskThreadBadgeBlk, /border-radius:\s*var\(--pt-r-pill\);/);
  assert.match(taskThreadBadgeBlk, /background:\s*var\(--pt-accent-soft\);/);
  assert.match(extractCssRuleBlock(css, '.pt-ctask-thread-badge:hover:not(:disabled) {'), /border-color:\s*transparent;/);

  assert.match(extractCssRuleBlock(css, '#coord-tasks-groups.pt-ctask-groups.is-laned .pt-ctask-threads > .o2-th {'), /padding:\s*10px 8px;/);
  assert.match(
    extractCssRuleBlock(
      css,
      '#coord-tasks-detail-pane .pt-ctask-threads > .o2-th .o2-thh,\n#coord-tasks-groups.pt-ctask-groups.is-laned .pt-ctask-threads > .o2-th .o2-thh {',
    ),
    /flex-wrap:\s*wrap;\s*row-gap:\s*4px;/,
  );
  assert.match(
    extractCssRuleBlock(
      css,
      '#coord-tasks-detail-pane .pt-ctask-threads > .o2-th .o2-tht,\n#coord-tasks-groups.pt-ctask-groups.is-laned .pt-ctask-threads > .o2-th .o2-tht {',
    ),
    /flex:\s*1 1 180px;/,
  );
  assert.match(extractCssRuleBlock(css, '.o2-threads {'), /container-type:\s*inline-size;\s*container-name:\s*pt-threads;/);
  assert.match(css, /@container\s+pt-threads\s*\(max-width:\s*500px\)\s*\{[\s\S]*?\.o2-threads\s*>\s*\.o2-h\s*\{[^}]*flex-wrap:\s*wrap;[\s\S]*?\.o2-h-title\s*\{[^}]*flex:\s*1 1 100%;[\s\S]*?\.pt-ctask-hdr-right\s*\{[^}]*flex:\s*1 1 100%;[^}]*justify-content:\s*flex-start;/);

  const lanedCardBlk = extractCssRuleBlock(css, '.pt-ctask-groups.is-laned > .pt-ctask-card {');
  assert.match(lanedCardBlk, /padding:\s*10px 10px;[^}]*border-radius:\s*var\(--pt-r-md\);[^}]*border-color:\s*transparent;[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/s);
  const lanedCardDivBlk = extractCssRuleBlock(css, '.pt-ctask-groups.is-laned > .pt-ctask-card + .pt-ctask-card::before {');
  assert.match(lanedCardDivBlk, /height:\s*1px;/);
  assert.match(css, /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-ctask-groups\.is-laned\s*>\s*\.pt-ctask-card/);
  assert.match(css, /#coord-tasks-detail-pane \.pt-ctask-threads > \.o2-th \+ \.o2-th::before/);
  assert.match(css, /#coord-tasks-groups\.pt-ctask-groups\.is-laned \.pt-ctask-threads > \.o2-th \+ \.o2-th::before/);
  assert.match(css, /#coord-tasks-detail-pane \.pt-ctask-detail-arch-list > \.qrow \+ \.qrow::before/);
  assert.match(css, /#coord-tasks-groups\.pt-ctask-groups\.is-laned \.pt-ctask-arch-list > \.qrow \+ \.qrow::before/);

  // 3. 待决策卡片与外面板无缝融合（去框中框 + 多条间横细线 + 四态覆盖 + dec-NNN/按钮协调）
  const decListBlk = extractCssRuleBlock(css, '.decisions-list {');
  assert.match(decListBlk, /padding:\s*0;[^}]*gap:\s*0;/s);
  for (const fusedSel of [
    '.decisions-list > .decision-card,\n.decisions-list > .decision-card.is-auto {',
    ':root[data-theme="light"] .decisions-list > .decision-card,\n:root[data-theme="light"] .decisions-list > .decision-card.is-auto {',
    ':root[data-status-tint="off"] .decisions-list > .decision-card,\n:root[data-status-tint="off"] .decisions-list > .decision-card.is-auto,\n:root[data-theme="light"][data-status-tint="off"] .decisions-list > .decision-card,\n:root[data-theme="light"][data-status-tint="off"] .decisions-list > .decision-card.is-auto {',
  ]) {
    const blk = extractCssRuleBlock(css, fusedSel);
    assert.match(blk, /border:\s*0;/);
    assert.match(blk, /border-color:\s*transparent;/);
    assert.match(blk, /border-radius:\s*0;/);
    assert.match(blk, /background:\s*transparent;/);
    assert.match(blk, /box-shadow:\s*none;/);
  }
  assert.match(extractCssRuleBlock(css, '.decisions-list > .decision-card,\n.decisions-list > .decision-card.is-auto {'), /padding:\s*12px 14px;/);
  for (const sepSel of [
    '.decisions-list > .decision-card + .decision-card,\n.decisions-list > .decision-card + .decision-card.is-auto {',
    ':root[data-theme="light"] .decisions-list > .decision-card + .decision-card,\n:root[data-theme="light"] .decisions-list > .decision-card + .decision-card.is-auto {',
  ]) {
    const blk = extractCssRuleBlock(css, sepSel);
    assert.match(blk, /border-top:\s*1px solid color-mix\(in srgb,\s*var\(--pt-warn\)\s+14%,\s*var\(--pt-line\)\);/);
  }
  assert.match(
    extractCssRuleBlock(
      css,
      ':root[data-status-tint="off"] .decisions-list > .decision-card + .decision-card,\n:root[data-status-tint="off"] .decisions-list > .decision-card + .decision-card.is-auto,\n:root[data-theme="light"][data-status-tint="off"] .decisions-list > .decision-card + .decision-card,\n:root[data-theme="light"][data-status-tint="off"] .decisions-list > .decision-card + .decision-card.is-auto {',
    ),
    /border-top:\s*1px solid var\(--pt-line\);/,
  );
  for (const idPrefix of [
    '.decisions-list .decision-id-badge,\n:root[data-status-tint="off"] .decisions-list .decision-id-badge {',
    ':root[data-theme="light"] .decisions-list .decision-id-badge,\n:root[data-theme="light"][data-status-tint="off"] .decisions-list .decision-id-badge {',
    ':root[data-status-tint="off"] .decisions-list .decision-id-badge {',
    ':root[data-theme="light"][data-status-tint="off"] .decisions-list .decision-id-badge {',
  ]) {
    const blk = extractCssRuleBlock(css, idPrefix);
    assert.match(blk, /background:\s*transparent;/);
    assert.match(blk, /border-color:\s*transparent;/);
  }
  assert.match(extractCssRuleBlock(css, '.dec-btn {'), /height:\s*25px;\s*padding:\s*0 10px;/);
  const lightDangerBlk = extractCssRuleBlock(css, ':root[data-theme="light"] .dec-btn.dec-btn-danger {');
  assert.match(lightDangerBlk, /background:\s*color-mix\(in srgb,\s*var\(--pt-danger\)\s+10%,\s*#ffffff\);/);
  assert.match(lightDangerBlk, /border-color:\s*color-mix\(in srgb,\s*var\(--pt-danger\)\s+34%,\s*var\(--pt-line\)\);/);
  assert.match(lightDangerBlk, /color:\s*#b42318;/);
  assert.match(extractCssRuleBlock(css, ':root[data-theme="light"] .dec-btn.dec-btn-danger:hover:not(:disabled) {'), /color:\s*#912018;/);
  assert.match(extractCssRuleBlock(css, ':root[data-theme="light"] .dec-btn.dec-btn-custom {'), /color:\s*var\(--pt-sub\);/);
  assert.match(
    extractCssRuleBlock(
      css,
      ':root[data-theme="light"] input[type="text"].dec-custom-input,\n:root[data-theme="light"] .dec-custom-input {',
    ),
    /background:\s*#ffffff;/,
  );
  assert.match(css, /:root\[data-theme="light"\]\s+input\[type="text"\]\.dec-custom-input:focus/);
  assert.match(css, /:root\[data-status-tint="off"\]\s+\.decisions-hdr:hover:not\(:disabled\)/);
});

test('tsk-069: View D task dossier aligns tabs, neutralizes segmented slider, softens roadmap todos, and unifies Style 1 across 4 states', () => {
  const html = readLf(INDEX_HTML_PATH);
  const appJs = readLf(APP_JS_PATH);
  const css = readLf(THEME_CSS_PATH);
  const cssNoComments = stripCssComments(css);

  assert.equal(html.includes('\u00b7'), false);
  assert.equal(appJs.includes('\u00b7'), false);
  assert.equal(css.includes('\u00b7'), false);

  // 1. HTML wrapper & JS button marker contracts
  assert.match(
    html,
    /<div class="pt-dossier-bg-wrap">\s*<div id="dossier-bg-refresh-bar"[\s\S]*?<div class="pt-dossier-tabs-wrap">\s*<nav id="dossier-nav-tabs" class="nav-tabs pt-dossier-tabs"/,
  );
  assert.match(appJs, /class="row-act pt-dossier-todo-edit" data-action="dossier-todo-start-edit"/);
  assert.match(appJs, /class="row-act act-danger pt-dossier-todo-del" data-action="dossier-todo-delete"/);

  // 2. Width alignment (header, bg bar, segmented tabs, and scrolling body share --pt-col / --pt-inline + stable gutter)
  const dossierHdr = extractCssRuleBlock(cssNoComments, '.pt-dossier-hdr {');
  assert.match(dossierHdr, /padding:\s*0 var\(--pt-inline\);/);
  assert.match(dossierHdr, /overflow-y:\s*hidden;/);
  assert.match(dossierHdr, /scrollbar-gutter:\s*stable;/);

  const bgWrap = extractCssRuleBlock(cssNoComments, '.pt-dossier-bg-wrap {');
  assert.match(bgWrap, /padding:\s*8px var\(--pt-inline\) 2px;/);
  assert.match(bgWrap, /overflow-y:\s*hidden;/);
  assert.match(bgWrap, /scrollbar-gutter:\s*stable;/);

  const tabsWrap = extractCssRuleBlock(cssNoComments, '.pt-dossier-tabs-wrap {');
  assert.match(tabsWrap, /padding:\s*8px var\(--pt-inline\) 0;/);
  assert.match(tabsWrap, /overflow-y:\s*hidden;/);
  assert.match(tabsWrap, /scrollbar-gutter:\s*stable;/);

  const tabsTray = extractCssRuleBlock(cssNoComments, '.nav-tabs.pt-dossier-tabs {');
  assert.match(tabsTray, /max-width:\s*var\(--pt-col\);/);
  assert.match(tabsTray, /margin:\s*0 auto;/);
  assert.match(tabsTray, /border-radius:\s*var\(--pt-r-md\);/);
  assert.match(tabsTray, /border:\s*1px solid var\(--pt-line\);/);
  assert.match(tabsTray, /background:\s*var\(--pt-surface-2\);/);

  // 3. Neutral Style 1 segmented tab indicator (no blue active outline or accent ring)
  assert.match(
    extractCssRuleBlock(cssNoComments, '.pt-dossier-tabs > .nav-tab::after {'),
    /display:\s*none;/,
  );
  const tabActive = extractCssRuleBlock(
    cssNoComments,
    '.pt-dossier-tabs > .nav-tab.active,\n.pt-dossier-tabs > .nav-tab.active:hover:not(:disabled) {',
  );
  assert.match(tabActive, /background:\s*var\(--pt-bg\);/);
  assert.match(tabActive, /border-color:\s*var\(--pt-line\);/);
  assert.match(tabActive, /box-shadow:\s*var\(--pt-shadow-sm\);/);
  assert.equal(/--pt-accent/.test(tabActive), false);

  const tabFocus = extractCssRuleBlock(cssNoComments, '.pt-dossier-tabs > .nav-tab:focus-visible {');
  assert.match(tabFocus, /--pt-line-strong/);
  assert.equal(/--pt-accent/.test(tabFocus), false);

  const tabActiveLight = extractCssRuleBlock(
    cssNoComments,
    ':root[data-theme="light"] .pt-dossier-tabs > .nav-tab.active,\n:root[data-theme="light"] .pt-dossier-tabs > .nav-tab.active:hover:not(:disabled) {',
  );
  assert.match(tabActiveLight, /background:\s*#ffffff;/);
  assert.match(tabActiveLight, /border-color:\s*var\(--pt-line\);/);

  // 4. Header tid/status & roadmap divider hierarchy
  const hdrTid = extractCssRuleBlock(cssNoComments, '.pt-dossier-hdr .hdr-tid {');
  assert.match(hdrTid, /background:\s*transparent;/);
  assert.match(hdrTid, /border:\s*0;/);
  assert.match(
    extractCssRuleBlock(cssNoComments, '.pt-dossier-hdr .pt-ctask-status {'),
    /border:\s*1px solid transparent;/,
  );
  assert.match(
    extractCssRuleBlock(cssNoComments, '.pt-dossier-roadmap-box {'),
    /border-top:\s*1px solid var\(--pt-line\);/,
  );
  assert.match(
    extractCssRuleBlock(cssNoComments, '.pt-dossier-todos-body {'),
    /border-top:\s*1px solid var\(--pt-line\);/,
  );

  // 5. Todo sibling hairlines without #66 pseudo-element collision
  const rootTodoDivider = extractCssRuleBlock(
    cssNoComments,
    '.pt-dossier-todo-list > .pt-dossier-todo-item + .pt-dossier-todo-item[data-todo-depth="0"] {',
  );
  assert.match(rootTodoDivider, /border-top-color:/);
  assert.doesNotMatch(
    cssNoComments,
    /\.pt-dossier-todo-item(?:\[data-todo-depth[^\]]*\]|\+[^\{]*)::(?:before|after)/,
  );

  // 6. Calm ghost edit/del buttons, softened drag handles, pill advance button, distinct checkboxes, softened is-done code
  const ghostTodoActs = extractCssRuleBlock(
    cssNoComments,
    '.pt-dossier-todo-acts .pt-dossier-todo-edit,\n.pt-dossier-todo-acts .pt-dossier-todo-del {',
  );
  assert.match(ghostTodoActs, /background:\s*transparent;/);
  assert.match(ghostTodoActs, /border-color:\s*transparent;/);
  assert.match(ghostTodoActs, /opacity:/);

  const reorderRule = extractCssRuleBlock(cssNoComments, '.pt-dossier-todo-reorder {');
  assert.match(reorderRule, /opacity:\s*0\.[2-6]/);
  assert.match(
    extractCssRuleBlock(
      cssNoComments,
      '.pt-dossier-todo-item:hover .pt-dossier-todo-reorder,\n.pt-dossier-todo-item:focus-within .pt-dossier-todo-reorder,\n.pt-dossier-todo-item.is-dragging .pt-dossier-todo-reorder {',
    ),
    /opacity:\s*1;/,
  );

  const advBtn = extractCssRuleBlock(cssNoComments, '.pt-dossier-todo-acts .pt-dossier-todo-act-adv {');
  assert.match(advBtn, /border-radius:\s*var\(--pt-r-pill\);/);
  assert.match(advBtn, /border-color:\s*transparent;/);

  const todoChk = extractCssRuleBlock(cssNoComments, '.pt-dossier-todo-chk {');
  assert.match(todoChk, /appearance:\s*none;/);
  assert.match(todoChk, /border-radius:\s*(?:4px|var\(--pt-r-xs\));/);
  const selectPill = extractCssRuleBlock(cssNoComments, '.pt-dossier-todo-select-pill {');
  assert.match(selectPill, /border-radius:\s*var\(--pt-r-pill\);/);
  assert.match(selectPill, /border:\s*1\.25px dashed/);

  const doneCode = extractCssRuleBlock(cssNoComments, '.pt-dossier-todo-text.is-done code {');
  assert.match(doneCode, /background:\s*color-mix\(/);

  // Touch fallback (@media (hover: none)) keeps handles & actions accessible without hover
  const hoverNoneMatch = cssNoComments.match(/@media\s*\(hover:\s*none\)\s*\{[\s\S]*?\.pt-dossier-todo-acts\s+\.pt-dossier-todo-del[\s\S]*?\n\}/);
  assert.ok(hoverNoneMatch, '@media (hover: none) block must expose calm todo controls cleanly');

  // 7. Timeline & Docs 10px containers, hairline dividers, transparent hover rows
  const tlList = extractCssRuleBlock(cssNoComments, '.pt-dossier-tl-list {');
  assert.match(tlList, /border-radius:\s*var\(--pt-r-lg\);/);
  assert.match(tlList, /border:\s*1px solid var\(--pt-line\);/);
  assert.match(
    extractCssRuleBlock(cssNoComments, '.pt-dossier-tl-list > .pt-dossier-tl-item + .pt-dossier-tl-item::before {'),
    /height:\s*1px;/,
  );
  const docList = extractCssRuleBlock(cssNoComments, '.pt-dossier-doc-list {');
  assert.match(docList, /border-radius:\s*var\(--pt-r-lg\);/);
  assert.match(docList, /border:\s*1px solid var\(--pt-line\);/);
  assert.match(
    extractCssRuleBlock(cssNoComments, '.pt-dossier-doc-list > .pt-dossier-doc-item + .pt-dossier-doc-item::before {'),
    /height:\s*1px;/,
  );

  // 8. Light theme input specificity >= (0,4,1) & 4-state statusTint="off" parity
  const todoLightSpec = maxSpecificityFor(
    cssNoComments,
    (sel) => sel.includes('[data-theme="light"]') && sel.includes('input[type="text"].pt-dossier-todo-input'),
  );
  assert.ok(todoLightSpec >= 40, `Light todo input selector specificity (${todoLightSpec}) must be >= 40`);
  const docInputLightSpec = maxSpecificityFor(
    cssNoComments,
    (sel) => sel.includes('[data-theme="light"]') && sel.includes('.pt-dossier-attach-form input[type="text"]'),
  );
  assert.ok(docInputLightSpec >= 40, `Light doc attach input selector specificity (${docInputLightSpec}) must be >= 40`);

  for (const offPattern of [
    /:root\[data-status-tint="off"\]\s+\.pt-dossier-hdr\s+\.pt-ctask-status\.is-completed/,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-dossier-hdr\s+\.pt-ctask-status\.is-completed/,
    /:root\[data-status-tint="off"\]\s+\.pt-dossier-tl-list,/,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-dossier-doc-list\s*\{/,
    /:root\[data-status-tint="off"\]\s+\.pt-card\.pt-dossier-doc-item\.is-selected/,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-card\.pt-dossier-doc-item\.is-selected/,
  ]) {
    assert.match(cssNoComments, offPattern);
  }
});

test('thr-837: 宽屏弹性外边距 (--pt-col/--pt-inline)、设置页收敛、逐级加宽左导航轨与任务标题双行展示', () => {
  const cssRaw = readLf(THEME_CSS_PATH);
  const css = stripCssComments(cssRaw);

  // 1. 全局列宽放宽至 1440px 与弹性左右外边距 clamp(var(--pt-pad-x), 2.1%, 40px)
  const rootBlk = extractCssRuleBlock(css, ':root {');
  assert.match(rootBlk, /--pt-pad-x:\s*16px;/);
  assert.match(rootBlk, /--pt-col:\s*1440px;/);
  assert.match(
    rootBlk,
    /--pt-inline:\s*max\(clamp\(var\(--pt-pad-x\),\s*2\.1%,\s*40px\),\s*calc\(\(100% - var\(--pt-col\)\) \/ 2\)\);/,
  );

  // 2. 设置页 #settings-screen 局部收敛至 1040px 与弹性外边距，且不破坏 .settings-body 契约
  const settingsScreenBlk = extractCssRuleBlock(css, '#settings-screen {');
  assert.match(settingsScreenBlk, /--pt-col:\s*1040px;/);
  assert.match(
    settingsScreenBlk,
    /--pt-inline:\s*max\(clamp\(var\(--pt-pad-x\),\s*2\.1%,\s*40px\),\s*calc\(\(100% - var\(--pt-col\)\) \/ 2\)\);/,
  );
  const settingsBodyBlk = extractCssRuleBlock(css, '.settings-body {');
  assert.match(settingsBodyBlk, /padding:\s*0 var\(--pt-inline\) 32px;\s*scroll-padding-top:\s*56px;/);

  // 3. 宽屏左导航轨逐级加宽至 316px (980px)、356px (1180px) 与 380px (1400px)，且其后无浅色底座覆写
  const wide980Match = /@container\s+pt-threads\s*\(min-width:\s*980px\)\s*\{([\s\S]*?)\n\}/.exec(css);
  assert.ok(wide980Match, '缺少 @container pt-threads (min-width: 980px) 规则块');
  assert.match(wide980Match[1], /\.pt-threads-master-detail\s*\{[^}]*--pt-master-col:\s*316px;/s);

  const wide1180Match = /@container\s+pt-threads\s*\(min-width:\s*1180px\)\s*\{([\s\S]*?)\n\}/.exec(css);
  assert.ok(wide1180Match, '缺少 @container pt-threads (min-width: 1180px) 规则块');
  assert.match(wide1180Match[1], /\.pt-threads-master-detail\s*\{[^}]*--pt-master-col:\s*356px;/s);

  const wide1400Match = /@container\s+pt-threads\s*\(min-width:\s*1400px\)\s*\{([\s\S]*?)\n\}/.exec(css);
  assert.ok(wide1400Match, '缺少 @container pt-threads (min-width: 1400px) 规则块');
  assert.match(wide1400Match[1], /\.pt-threads-master-detail\s*\{[^}]*--pt-master-col:\s*380px;/s);

  assert.ok(wide1180Match.index > wide980Match.index, 'min-width: 1180px 应排在 min-width: 980px 之后');
  assert.ok(wide1400Match.index > wide1180Match.index, 'min-width: 1400px 应排在 min-width: 1180px 之后');
  const cssAfter1400 = css.slice(wide1400Match.index + wide1400Match[0].length);
  assert.doesNotMatch(
    cssAfter1400,
    /:root\[data-theme="light"\]\s+\.pt-threads-master(?:-detail)?\s*\{/,
    '宽屏 @container (1400px) 之后不应再出现会覆盖全高渐变的浅色底座规则',
  );

  // 4. 左导航轨任务标题双行优雅展示（保留 .pt-ctask-master-title 单行基础样式）
  const baseMasterTitleBlk = extractCssRuleBlock(css, '.pt-ctask-master-title {');
  assert.match(baseMasterTitleBlk, /white-space:\s*nowrap;/);
  assert.match(baseMasterTitleBlk, /text-overflow:\s*ellipsis;/);

  const clampedMasterTitleBlk = extractCssRuleBlock(css, 'button.pt-ctask-master-item > .pt-ctask-master-title {');
  assert.match(clampedMasterTitleBlk, /display:\s*-webkit-box;/);
  assert.match(clampedMasterTitleBlk, /-webkit-line-clamp:\s*2;/);
  assert.match(clampedMasterTitleBlk, /-webkit-box-orient:\s*vertical;/);
  assert.match(clampedMasterTitleBlk, /white-space:\s*normal;/);
  assert.match(clampedMasterTitleBlk, /overflow:\s*hidden;/);
  assert.match(clampedMasterTitleBlk, /text-overflow:\s*ellipsis;/);
  assert.match(clampedMasterTitleBlk, /line-height:\s*1\.35;/);
  assert.match(clampedMasterTitleBlk, /overflow-wrap:\s*anywhere;/);
});

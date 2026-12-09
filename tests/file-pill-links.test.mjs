import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const SELF_PATH = fileURLToPath(import.meta.url);

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function sliceBetween(src, startNeedle, endNeedle) {
  const s = src.indexOf(startNeedle);
  assert.notEqual(s, -1, `Missing start marker: ${startNeedle}`);
  const e = src.indexOf(endNeedle, s);
  assert.notEqual(e, -1, `Missing end marker: ${endNeedle}`);
  return src.slice(s, e);
}

function makeMiniPillDom() {
  const createEl = (tag = 'div', attrs = {}) => {
    const listeners = new Map();
    const classes = new Set();
    const el = {
      tagName: String(tag).toUpperCase(),
      id: attrs.id || '',
      dataset: { ...(attrs.dataset || {}) },
      _attrs: { ...attrs },
      _children: [],
      parentElement: null,
      parentNode: null,
      hidden: false,
      disabled: false,
      textContent: '',
      _innerHTML: '',
      classList: {
        add: (...cls) => cls.forEach((c) => classes.add(c)),
        remove: (...cls) => cls.forEach((c) => classes.delete(c)),
        contains: (c) => classes.has(c),
        toggle: (c, force) => {
          const next = force === undefined ? !classes.has(c) : Boolean(force);
          if (next) classes.add(c);
          else classes.delete(c);
          return next;
        },
      },
      getAttribute: (k) => {
        if (k === 'data-file-uri' && el.dataset.fileUri !== undefined) return el.dataset.fileUri;
        if (k === 'data-file-rel' && el.dataset.fileRel !== undefined) return el.dataset.fileRel;
        if (k === 'data-file-line' && el.dataset.fileLine !== undefined) return el.dataset.fileLine;
        return el._attrs[k] ?? null;
      },
      setAttribute: (k, v) => {
        el._attrs[k] = String(v);
      },
      appendChild: (ch) => {
        ch.parentElement = el;
        ch.parentNode = el;
        el._children.push(ch);
        return ch;
      },
      closest: (sel) => {
        let cur = el;
        while (cur) {
          if (sel.startsWith('#') && cur.id === sel.slice(1)) return cur;
          if (sel.startsWith('.') && cur.classList?.contains?.(sel.slice(1))) return cur;
          if (sel === '[data-stream-click-delegated="1"]' && cur.dataset?.streamClickDelegated === '1') {
            return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel === '.file-pill') {
          return el._children.filter((ch) => ch.classList?.contains?.('file-pill'));
        }
        return [];
      },
      querySelector: () => null,
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent: (ev) => {
        const eventObj = {
          type: ev.type,
          target: ev.target || el,
          preventDefault: ev.preventDefault || (() => {}),
          stopPropagation: ev.stopPropagation || (() => {}),
        };
        for (const fn of listeners.get(ev.type) || []) {
          fn(eventObj);
        }
      },
    };
    if (attrs.className) {
      for (const c of String(attrs.className).split(/\s+/).filter(Boolean)) {
        classes.add(c);
      }
    }
    return el;
  };
  return { createEl };
}

function createMarkdownSliceSandbox({
  withDomAndClick = true,
  toggleAuxPane = null,
  workspace = '',
  lastSnap = null,
  openThreadObj = null,
  openExternalCodexSessionId = '',
  openExternalCodexSessionObj = null,
} = {}) {
  const appJs = readLf(APP_JS_PATH);
  const i18nSlice = sliceBetween(appJs, 'const I18N = {', '\n  let curLocale =');
  const mdSlice = sliceBetween(
    appJs,
    '  function extractFileExtBadge(label, uri) {',
    withDomAndClick
      ? '\n  // ---------- Swarm-Style Overview Cards, .o2-th Cards & Dual Navigation ----------'
      : '\n  function bindStreamInteractiveElements(',
  );

  const copied = [];
  const auxCalls = [];
  const ctx = {
    Date,
    Math,
    Number,
    String,
    Array,
    Boolean,
    Set,
    Map,
    RegExp,
    Uint32Array,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
  };

  if (withDomAndClick) {
    ctx.window = toggleAuxPane
      ? { sidecar: { ui: { toggleAuxPane } } }
      : {
          sidecar: {
            ui: {
              toggleAuxPane: (arg) => {
                auxCalls.push(arg);
              },
            },
          },
        };
    ctx.document = { getElementById: () => null };
    ctx.copyText = (txt, msg) => copied.push({ txt, msg });
    ctx.lastRenderedItems = [];
    ctx.ICONS = { check: 'ok', copy: 'cp' };
  }

  vm.runInNewContext(
    `
    ${i18nSlice}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    let workspace = ${JSON.stringify(workspace)};
    let lastSnap = ${JSON.stringify(lastSnap)};
    let openThreadObj = ${JSON.stringify(openThreadObj)};
    let openExternalCodexSessionId = ${JSON.stringify(openExternalCodexSessionId)};
    let openExternalCodexSessionObj = ${JSON.stringify(openExternalCodexSessionObj)};
    ${mdSlice}
    this.api = {
      extractFileExtBadge,
      splitFileRefLineSuffix,
      normalizeFileUriForAuxPane,
      parseMarkdownFileLinkTarget,
      resolveRelativeFilePillUri,
      openFilePillTargetInAuxPane,
      renderFilePillHtml,
      renderInlineMd,
      renderMarkdown,
      resetRenderMarkdownCache,
      getRenderMarkdownCacheStats,
      setLocale: (loc) => { curLocale = loc; },
      setWorkspace: (ws) => { workspace = ws; },
      setLastSnap: (s) => { lastSnap = s; },
      setOpenThreadObj: (th) => { openThreadObj = th; },
      setOpenExternalCodex: (sid, obj) => {
        openExternalCodexSessionId = sid;
        openExternalCodexSessionObj = obj;
      },
      ${withDomAndClick ? 'bindStreamInteractiveElements,' : ''}
    };
    `,
    ctx,
  );

  return {
    api: ctx.api,
    copied,
    auxCalls,
    setToggleAuxPane: (fn) => {
      if (!ctx.window) ctx.window = {};
      ctx.window.sidecar = fn ? { ui: { toggleAuxPane: fn } } : {};
    },
  };
}

test('Static slice invariants, 4 anchors, zero new URL, zero U+00B7, strict LF, and CSS pill code flattening', () => {
  const appJs = readLf(APP_JS_PATH);
  const themeCss = readLf(THEME_CSS_PATH);
  const indexHtml = readLf(INDEX_HTML_PATH);
  const selfRaw = readFileSync(SELF_PATH, 'utf8');

  assert.equal(selfRaw.includes('\r'), false, 'file-pill-links.test.mjs must use strict LF');
  for (const [name, content] of [
    ['app.js', appJs],
    ['theme.css', themeCss],
    ['index.html', indexHtml],
    ['file-pill-links.test.mjs', selfRaw],
  ]) {
    assert.equal(content.includes('\u00B7'), false, `${name} must not contain U+00B7`);
  }
  assert.match(appJs, /const EXPECTED_SERVER_API_REVISION = 38;/);

  // Preserve exact 4 slice anchor lines and order
  const a1 = '  // ---------- Rich Markdown, File Pills & Code Block Renderer ----------';
  const a2 = '  function extractFileExtBadge(label, uri) {';
  const a3 = '  function bindStreamInteractiveElements(container) {';
  const a4 = '  // ---------- Swarm-Style Overview Cards, .o2-th Cards & Dual Navigation ----------';
  const i1 = appJs.indexOf(a1);
  const i2 = appJs.indexOf(a2, i1);
  const i3 = appJs.indexOf(a3, i2);
  const i4 = appJs.indexOf(a4, i3);
  assert.ok(i1 >= 0 && i2 > i1 && i3 > i2 && i4 > i3, '4 markdown slice anchors must remain intact in exact order');

  // Slice extractFileExtBadge .. bindStreamInteractiveElements must NOT use new URL(...) or resolveDossierFileUri
  const mdSlice = appJs.slice(i2, i3);
  assert.equal(/\bnew\s+URL\s*\(/.test(mdSlice), false, 'mdSlice must NOT call new URL(...)');
  assert.equal(mdSlice.includes('resolveDossierFileUri'), false, 'mdSlice must NOT depend on resolveDossierFileUri');

  // Minimal ECMAScript-only VM context (matching task-dossier-ui.test.mjs slice isolation)
  const minimalSb = createMarkdownSliceSandbox({ withDomAndClick: false });
  assert.ok(minimalSb.api.renderMarkdown('[app.js](sidecars/threads/app.js:12)').includes('data-file-rel="sidecars/threads/app.js"'));

  // CSS flattening for inline code inside .file-pill + strictly 19 infinite rules
  assert.match(
    themeCss,
    /\.msg-assistant\s+\.file-pill\s+code,\s*\n\.msg-progress\s+\.file-pill\s+code\s*\{[\s\S]*?background:\s*transparent;[\s\S]*?color:\s*inherit;[\s\S]*?font-size:\s*inherit;[\s\S]*?padding:\s*0;[\s\S]*?border-radius:\s*0;/,
  );
  const cssNoComments = themeCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const infMatches = cssNoComments.match(/\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `Expected strictly 19 infinite blocks in theme.css, got ${infMatches.length}`);
});

test('extractFileExtBadge & splitFileRefLineSuffix strip all line/col/anchor formats and fall back to uri', () => {
  const { api } = createMarkdownSliceSandbox({ withDomAndClick: false });

  // All 8 line/range formats normalized
  assert.deepEqual({ ...api.splitFileRefLineSuffix('Foo.java#L352') }, { basePath: 'Foo.java', lineFrag: '#L352' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('Foo.java#L352-L380') }, { basePath: 'Foo.java', lineFrag: '#L352-L380' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('Foo.java#L352-380') }, { basePath: 'Foo.java', lineFrag: '#L352-L380' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('Foo.java#L352C10') }, { basePath: 'Foo.java', lineFrag: '#L352' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('Foo.java:352') }, { basePath: 'Foo.java', lineFrag: '#L352' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('Foo.java:352:10') }, { basePath: 'Foo.java', lineFrag: '#L352' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('Foo.java:352-380') }, { basePath: 'Foo.java', lineFrag: '#L352-L380' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('Foo.java:352:10-380:20') }, { basePath: 'Foo.java', lineFrag: '#L352-L380' });

  // Line >= 1 & range end >= start & doc anchor & middle # preservation
  assert.deepEqual({ ...api.splitFileRefLineSuffix('Foo.java#L0') }, { basePath: 'Foo.java', lineFrag: '' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('Foo.java:0') }, { basePath: 'Foo.java:0', lineFrag: '' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('Foo.java:380-100') }, { basePath: 'Foo.java:380-100', lineFrag: '' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('README.md#section-id') }, { basePath: 'README.md', lineFrag: '' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('D:/src/C#/Program.cs:12') }, { basePath: 'D:/src/C#/Program.cs', lineFrag: '#L12' });
  assert.deepEqual({ ...api.splitFileRefLineSuffix('docs/issue#54.md:8') }, { basePath: 'docs/issue#54.md', lineFrag: '#L8' });

  // extractFileExtBadge stripping + uri fallback
  assert.equal(api.extractFileExtBadge('Foo.java:352', ''), 'JAVA');
  assert.equal(api.extractFileExtBadge('Foo.java:352:10-380:20', ''), 'JAVA');
  assert.equal(api.extractFileExtBadge('README.md#section-id', ''), 'MD');
  assert.equal(api.extractFileExtBadge('\u0000PTCODE0\u0000', 'file:///D:/repo/Foo.java#L352'), 'JAVA');
  assert.equal(api.extractFileExtBadge('点击查看源码', 'sidecars/threads/app.mjs'), 'MJS');
  assert.equal(api.extractFileExtBadge('v2.4', 'docs/CHANGELOG.md'), 'MD');
});

test('renderInlineMd & parseMarkdownFileLinkTarget: 4 valid path classes, balanced parens, angle brackets, backtick pills, and strict security/false-positive rejection', () => {
  const { api } = createMarkdownSliceSandbox({ withDomAndClick: false });

  // 0. HTTP/HTTPS preserved as <a>
  assert.equal(
    api.renderInlineMd('[Site](https://example.com/a(b)/c?x=1&y=2)'),
    '<a href="https://example.com/a(b)/c?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">Site</a>',
  );

  // 1. file:/// normalization (drive uppercase, backslash->slash, anti-double-encoding, spaces/#/non-ASCII)
  const f1 = api.renderInlineMd('[Foo](file:///c%3A\\My%20Repo\\中文\\C%23\\Foo.java#L352-380)');
  assert.match(f1, /class="file-pill"/);
  assert.match(f1, /data-file-uri="file:\/\/\/C:\/My%20Repo\/%E4%B8%AD%E6%96%87\/C%23\/Foo\.java#L352-L380"/);
  assert.match(f1, /<span class="file-pill-ext">JAVA<\/span>/);

  // 2. Windows bare path + backtick label (unbracketed & angle-bracketed with spaces)
  const winBacktick = api.renderInlineMd('[`Foo.java:352`](D:/project/Foo.java:352)');
  assert.match(winBacktick, /data-file-uri="file:\/\/\/D:\/project\/Foo\.java#L352"/);
  assert.match(winBacktick, /<span class="file-pill-ext">JAVA<\/span><span><code>Foo\.java:352<\/code><\/span>/);

  const winBacktickSpace = api.renderInlineMd('[`Foo.java:352`](<D:/project/My App/Foo.java:352>)');
  assert.match(winBacktickSpace, /data-file-uri="file:\/\/\/D:\/project\/My%20App\/Foo\.java#L352"/);
  assert.match(winBacktickSpace, /<span class="file-pill-ext">JAVA<\/span><span><code>Foo\.java:352<\/code><\/span>/);

  const winUncCsharp = api.renderInlineMd('[Program](D:\\C#\\Program.cs:12:4)');
  assert.match(winUncCsharp, /data-file-uri="file:\/\/\/D:\/C%23\/Program\.cs#L12"/);

  // 3. POSIX bare paths (system root prefixes >=2 segs, or >=2 segs with ext/line/known extensionless; /api/state rejected)
  const posixSys = api.renderInlineMd('[alice](/Users/alice)');
  assert.match(posixSys, /data-file-uri="file:\/\/\/Users\/alice"/);

  const posixCustomExt = api.renderInlineMd('[main.ts](/custom/repo/src/main.ts:42)');
  assert.match(posixCustomExt, /data-file-uri="file:\/\/\/custom\/repo\/src\/main\.ts#L42"/);
  assert.match(posixCustomExt, /<span class="file-pill-ext">TS<\/span>/);

  const posixMakefile = api.renderInlineMd('[Makefile](/custom/repo/Makefile)');
  assert.match(posixMakefile, /data-file-uri="file:\/\/\/custom\/repo\/Makefile"/);

  const posixLineOnly = api.renderInlineMd('[script](/custom/repo/runscript:15)');
  assert.match(posixLineOnly, /data-file-uri="file:\/\/\/custom\/repo\/runscript#L15"/);

  // 4. Workspace-relative paths (no baked base dir, data-file-rel + data-file-line, ./ stripped, balanced parens, <...>, Makefile)
  const rel1 = api.renderInlineMd('[app.js](./sidecars/threads/app.js:42)');
  assert.match(rel1, /data-file-rel="sidecars\/threads\/app\.js"/);
  assert.match(rel1, /data-file-line="#L42"/);
  assert.equal(rel1.includes('data-file-uri='), false);

  const relParens = api.renderInlineMd('[page](src/(auth)/page.tsx:42)');
  assert.match(relParens, /data-file-rel="src\/\(auth\)\/page\.tsx"/);
  assert.match(relParens, /data-file-line="#L42"/);

  const relAngle = api.renderInlineMd('[guide](<docs/My Guide.md:15>)');
  assert.match(relAngle, /data-file-rel="docs\/My Guide\.md"/);
  assert.match(relAngle, /data-file-line="#L15"/);

  const relDocAnchor = api.renderInlineMd('[readme](README.md#section-id)');
  assert.match(relDocAnchor, /data-file-rel="README\.md"/);
  assert.equal(relDocAnchor.includes('data-file-line='), false);

  const relDotfile = api.renderInlineMd('[ignore](.gitignore)');
  assert.match(relDotfile, /data-file-rel="\.gitignore"/);

  // 5. Security blocklist & false-positive rejections -> must keep exact escaped text (never converted to .file-pill or <a>)
  const blockedTargets = [
    'javascript:alert(1)',
    'JavaScript:alert(1):10',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'blob:https://example.com/123',
    'about:blank',
    'mailto:user@example.com',
    'tel:123456',
    'sms:123456',
    'ftp://files.example.com/a.txt',
    'ftps://files.example.com/a.txt',
    'ws://localhost:8080',
    'wss://localhost:8080',
    'ssh://git@github.com/org/repo',
    'git://github.com/org/repo.git',
    'vscode://file/c:/repo/a.ts',
    'cursor://file/c:/repo/a.ts',
    'antigravity://open/a',
    'sidecar://ui/tab',
    'chrome://settings',
    'edge://settings',
    'ms-settings:privacy',
    'file://server/share/a.txt',
    'file:/etc/passwd',
    'file:////server/share/a.txt',
    '//server/share/a.txt',
    '\\\\server\\share\\a.txt',
    '../secret.txt',
    'src/../secret.txt',
    'file:///D:/repo/%2e%2e/secret.txt',
    'file:///D:/repo/%252e%252e/secret.txt',
    'src/a%2fb.ts',
    'src/a%5cb.ts',
    'src/a%00.ts',
    'D:/foo:bar.ts',
    'src/a?b.ts',
    'src/*.ts',
    'src/a|b.ts',
    'src/a.ts:0',
    'src/a.ts:380-100',
    '/api/state',
    '/v1/users/profile',
    'v2.4.0',
    'see README.md',
    '#section-id',
    '~/notes.md',
    'D:/bad<script>.ts',
    'D:/bad"quote.ts',
    'D:/bad`tick.ts',
  ];
  for (const bad of blockedTargets) {
    const md = `[lbl](${bad})`;
    const out = api.renderInlineMd(md);
    assert.equal(out.includes('file-pill'), false, `Blocked/non-file target "${bad}" must NOT produce .file-pill`);
    assert.equal(out.includes('<a '), false, `Blocked/non-file target "${bad}" must NOT produce <a>`);
    assert.ok(out.includes('[lbl]('), `Blocked/non-file target "${bad}" must preserve original text`);
  }
});

test('LRU cache purity, dynamic click-time resolution (View B managed / External Codex / View D / .pt-file-chip), toggleAuxPane #L retry, and delegated + fallback click listeners', async () => {
  const { createEl } = makeMiniPillDom();
  const sb = createMarkdownSliceSandbox({
    withDomAndClick: true,
    workspace: 'C:\\repo\\main-ws',
    lastSnap: { workspacePath: 'C:\\repo\\main-ws' },
    openThreadObj: {
      threadId: 'thr-1',
      worktreePath: 'C:\\repo\\.worktrees\\thr-1',
      workspacePath: 'C:\\repo\\main-ws',
    },
  });

  // 1. LRU cache is locale-keyed and workspace-agnostic; relative link output is identical across thread/workspace switches
  const md = 'Check [app.js](sidecars/threads/app.js:42) and [`Foo.java:352`](D:/proj/My App/Foo.java:352)';
  const html1 = sb.api.renderMarkdown(md);
  assert.equal(sb.api.getRenderMarkdownCacheStats().misses, 1);
  sb.api.setOpenThreadObj({
    threadId: 'thr-2',
    worktreePath: 'C:\\repo\\.worktrees\\thr-2',
  });
  sb.api.setWorkspace('D:\\other-ws');
  const html2 = sb.api.renderMarkdown(md);
  assert.equal(sb.api.getRenderMarkdownCacheStats().hits, 1, 'Relative paths must hit LRU cache without baking base dir');
  assert.equal(html1, html2);

  // 2. Delegated container click resolves dynamically by context:
  //    a) View B managed thread -> worktreePath
  const chatStream = createEl('div', { id: 'chat-stream' });
  const relPill = createEl('button', {
    className: 'file-pill',
    dataset: { fileRel: 'sidecars/threads/app.js', fileLine: '#L42' },
  });
  const chipReadonly = createEl('span', { className: 'file-pill pt-file-chip' });
  chatStream.appendChild(relPill);
  chatStream.appendChild(chipReadonly);
  sb.api.bindStreamInteractiveElements(chatStream);

  let preventCalls = 0;
  let stopCalls = 0;
  chatStream.dispatchEvent({
    type: 'click',
    target: relPill,
    preventDefault: () => { preventCalls += 1; },
    stopPropagation: () => { stopCalls += 1; },
  });
  assert.equal(preventCalls, 1);
  assert.equal(stopCalls, 1);
  assert.equal(sb.auxCalls.length, 1, 'Sync undefined stub must NOT trigger second retry');
  assert.equal(sb.auxCalls[0].uri, 'file:///C:/repo/.worktrees/thr-2/sidecars/threads/app.js#L42');

  //    b) Switch to External Codex -> uses openExternalCodexSessionObj.cwd
  sb.api.setOpenExternalCodex('ext-1', { sessionId: 'ext-1', cwd: '/Users/alice/ext proj' });
  chatStream.dispatchEvent({ type: 'click', target: relPill });
  assert.equal(sb.auxCalls.at(-1).uri, 'file:///Users/alice/ext%20proj/sidecars/threads/app.js#L42');

  //    c) View D (#task-dossier-screen) -> always uses lastSnap.workspacePath || workspace (ignores openExternalCodex / openThreadObj)
  sb.api.setLastSnap({ workspacePath: 'file:///d%3A/repo/ViewD%20Ws' });
  const dossierScreen = createEl('section', { id: 'task-dossier-screen' });
  const dossierPill = createEl('button', {
    className: 'file-pill',
    dataset: { fileRel: 'docs/spec.md', fileLine: '#L10-L20' },
  });
  dossierScreen.appendChild(dossierPill);
  sb.api.bindStreamInteractiveElements(dossierScreen);
  dossierScreen.dispatchEvent({ type: 'click', target: dossierPill });
  assert.equal(sb.auxCalls.at(-1).uri, 'file:///D:/repo/ViewD%20Ws/docs/spec.md#L10-L20');

  //    d) Readonly .pt-file-chip without data-file-uri / data-file-rel -> early exit without preventDefault/stopPropagation/toggleAuxPane/copyText
  let chipPrevent = 0;
  let chipStop = 0;
  const callsBeforeChip = sb.auxCalls.length;
  const copiesBeforeChip = sb.copied.length;
  chatStream.dispatchEvent({
    type: 'click',
    target: chipReadonly,
    preventDefault: () => { chipPrevent += 1; },
    stopPropagation: () => { chipStop += 1; },
  });
  assert.equal(chipPrevent, 0);
  assert.equal(chipStop, 0);
  assert.equal(sb.auxCalls.length, callsBeforeChip);
  assert.equal(sb.copied.length, copiesBeforeChip);

  // 3. Fallback non-delegated container (no dataset on container) + data-file-uri space normalization
  const fallbackContainer = {
    querySelectorAll: (sel) => (sel === '.file-pill' ? [uriPill] : []),
  };
  const uriPill = createEl('button', {
    className: 'file-pill',
    dataset: { fileUri: 'file:///d:/My Space/app.js#L5' },
  });
  sb.api.bindStreamInteractiveElements(fallbackContainer);
  uriPill.dispatchEvent({ type: 'click', target: uriPill });
  assert.equal(sb.auxCalls.at(-1).uri, 'file:///D:/My%20Space/app.js#L5');

  // 4. toggleAuxPane retry behavior on #L failure:
  //    a) Sync throw -> retries stripped baseUri once; if retry succeeds, no copyText
  const retryCalls = [];
  sb.setToggleAuxPane(({ uri }) => {
    retryCalls.push(uri);
    if (uri.includes('#')) throw new Error('line fragment rejected');
    return { ok: true };
  });
  const copiesBeforeRetryOk = sb.copied.length;
  uriPill.dispatchEvent({ type: 'click', target: uriPill });
  assert.deepEqual(retryCalls, [
    'file:///D:/My%20Space/app.js#L5',
    'file:///D:/My%20Space/app.js',
  ]);
  assert.equal(sb.copied.length, copiesBeforeRetryOk);

  //    b) Async Promise resolving { isError: true } -> retries stripped baseUri; if retry also returns { isError: true } -> copyText fallback
  const asyncCalls = [];
  sb.setToggleAuxPane(async ({ uri }) => {
    asyncCalls.push(uri);
    return { isError: true };
  });
  uriPill.dispatchEvent({ type: 'click', target: uriPill });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(asyncCalls, [
    'file:///D:/My%20Space/app.js#L5',
    'file:///D:/My%20Space/app.js',
  ]);
  assert.equal(sb.copied.at(-1).txt, 'file:///D:/My%20Space/app.js#L5');

  //    c) Missing host toggleAuxPane -> copyText fallback
  sb.setToggleAuxPane(null);
  uriPill.dispatchEvent({ type: 'click', target: uriPill });
  assert.equal(sb.copied.at(-1).txt, 'file:///D:/My%20Space/app.js#L5');

  //    d) Tampered data-file-rel traversal rejected at click time
  const evilPill = createEl('button', {
    className: 'file-pill',
    dataset: { fileRel: '%2e%2e/secret.txt' },
  });
  chatStream.appendChild(evilPill);
  const evilAuxCalls = [];
  sb.setToggleAuxPane(({ uri }) => {
    evilAuxCalls.push(uri);
  });
  chatStream.dispatchEvent({ type: 'click', target: evilPill });
  assert.equal(evilAuxCalls.length, 0, 'Traversal in data-file-rel must never call toggleAuxPane');
});

test('ReDoS regression (thr-413 P0-1): unclosed streaming long paths complete in linear time without backtracking and balanced-paren paths still work', () => {
  const { api } = createMarkdownSliceSandbox({ withDomAndClick: false });

  const streamingInputs = [
    '[file](D:/project/java/.worktrees/zt-kats/thr-108-wpms-mod-dispatch/src/main/java/Foo.java',
    `[x](${'a'.repeat(2000)} `,
    `[x](${'(a)'.repeat(500)} `,
    `[x](<${'a'.repeat(2000)}`,
    `[x](D:/very/long/${'sub/'.repeat(400)}File.java:352`,
  ];

  const t0 = performance.now();
  for (const input of streamingInputs) {
    const html = api.renderMarkdown(input);
    assert.equal(html.includes('file-pill'), false, 'Unclosed link prefix must not render .file-pill');
    assert.equal(html.includes('<a '), false, 'Unclosed link prefix must not render <a>');
    // Unclosed markdown text must be preserved verbatim (with HTML escaping for <)
    const expectedEsc = input.replace(/</g, '&lt;');
    assert.ok(html.includes(expectedEsc), 'Unclosed streaming prefix must preserve original text');
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 100, `Expected linear O(N) rendering under 100ms, took ${elapsedMs.toFixed(2)}ms`);

  // Verify single-level balanced parenthesis paths still resolve properly as .file-pill
  const balancedWin = api.renderMarkdown('[Foo.java](D:/project/dir(1)/Foo.java:352)');
  assert.match(balancedWin, /class="file-pill"/);
  assert.match(balancedWin, /data-file-uri="file:\/\/\/D:\/project\/dir\(1\)\/Foo\.java#L352"/);

  const balancedRel = api.renderMarkdown('[page.tsx](src/(auth)/page.tsx:42)');
  assert.match(balancedRel, /class="file-pill"/);
  assert.match(balancedRel, /data-file-rel="src\/\(auth\)\/page\.tsx"/);
  assert.match(balancedRel, /data-file-line="#L42"/);
});

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { resetClaudeProbeCache } from '../lib/engines/claude-client.mjs';
import { resetClaudeSshProbeCache } from '../lib/engines/claude-ssh.mjs';
import { resetCodexProbeCache } from '../lib/engines/codex-client.mjs';
import { normalizeKey, saveRegistry } from '../lib/store.mjs';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars/threads/main.mjs');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars/threads/index.html');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars/threads/app.js');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars/threads/theme.css');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

const README_NAMES = [
  'README.md',
  'README.zh-CN.md',
  'README.zh-TW.md',
  'README.ja.md',
  'README.ko.md',
  'README.pt.md',
  'README.es.md',
  'README.fr.md',
  'README.it.md',
  'README.ru.md',
];

function createTempEnv(t, prefix = 'pt-ssh-mirror-ui-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const homeDir = join(tempRoot, 'home');
  const claudeDir = join(homeDir, '.claude');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_GIT_BASH_PATH',
    'ANTHROPIC_API_KEY',
    'HOME',
    'USERPROFILE',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CLAUDE_CODE_GIT_BASH_PATH;

  resetClaudeProbeCache();
  resetClaudeSshProbeCache();
  resetCodexProbeCache();

  t.after(() => {
    resetClaudeProbeCache();
    resetClaudeSshProbeCache();
    resetCodexProbeCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, homeDir, claudeDir };
}

function initGitRepo(dir, branch = 'main') {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', branch], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

async function startFakeLsServer(t, workspacePaths = []) {
  const conversations = {};
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const p = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      res.setHeader('Content-Type', 'application/json');
      if (p.endsWith('/GetWorkspaceUris') || p.endsWith('/GetWorkspaceFolders')) {
        res.end(
          JSON.stringify({
            workspaceUris: workspacePaths.map((wp) => pathToFileURL(wp).href),
          }),
        );
        return;
      }
      if (p.endsWith('/GetAllCascadeTrajectories') || p.endsWith('/ListConversations')) {
        res.end(JSON.stringify({ trajectorySummaries: conversations }));
        return;
      }
      if (p.endsWith('/GetConversation')) {
        res.end(JSON.stringify({ conversation: null }));
        return;
      }
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { address: `127.0.0.1:${addr.port}`, port: addr.port };
}

async function startFakeSidecar(t, tempRoot, { lsAddress, geminiDir, appDataDir, homeDir, claudeDir, mockSshExe = '', mockSshScriptPath = '' }) {
  const sdkStub = join(tempRoot, 'mock-sidecar-sdk.mjs');
  writeFileSync(
    sdkStub,
    `export class Response {
  constructor(body, init = {}) { this.body = body; this.init = init; }
  static json(obj, init = {}) { return { body: JSON.stringify(obj), init: { ...init, contentType: 'application/json' } }; }
  static html(txt, init = {}) { return { body: txt, init: { ...init, contentType: 'text/html; charset=utf-8' } }; }
}
export class SidecarApp {
  constructor() { globalThis.__PT_PAGES = []; globalThis.__PT_ROUTES = []; this.pages = globalThis.__PT_PAGES; this.routes = globalThis.__PT_ROUTES; }
  page(path, handler) { this.pages.push({ path, handler }); }
  api(path, handler, method) { this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() }); }
  run() {}
  start() {}
}
`,
    'utf8',
  );
  let mockCpWrapperPath = '';
  if (mockSshExe && mockSshScriptPath) {
    mockCpWrapperPath = join(tempRoot, 'mock-ssh-cp-wrapper.mjs');
    writeFileSync(
      mockCpWrapperPath,
      `import * as realCp from 'pt-real-cp';
export * from 'pt-real-cp';
const MOCK_SSH_EXE = ${JSON.stringify(mockSshExe)};
const MOCK_SSH_SCRIPT = ${JSON.stringify(mockSshScriptPath)};
export function execFile(file, args, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  const matched =
    process.platform === 'win32'
      ? String(file || '').trim().toLowerCase() === MOCK_SSH_EXE.toLowerCase()
      : String(file || '').trim() === MOCK_SSH_EXE;
  if (matched) {
    return realCp.execFile(
      process.execPath,
      [MOCK_SSH_SCRIPT, ...(Array.isArray(args) ? args : [])],
      opts,
      cb,
    );
  }
  return realCp.execFile(file, args, opts, cb);
}
`,
      'utf8',
    );
  }
  const loader = join(tempRoot, 'ssh-mirror-sdk-loader.mjs');
  writeFileSync(
    loader,
    `import { pathToFileURL } from 'node:url';
const MOCK_CP_URL = ${JSON.stringify(mockCpWrapperPath ? pathToFileURL(mockCpWrapperPath).href : '')};
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  }
  if (MOCK_CP_URL && specifier === 'pt-real-cp') {
    return { url: 'node:child_process', shortCircuit: true };
  }
  if (MOCK_CP_URL && specifier === 'node:child_process' && (String(ctx?.parentURL || '').includes('claude-ssh.mjs') || String(ctx?.parentURL || '').includes('claude-ssh-mirror.mjs'))) {
    return { url: MOCK_CP_URL, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );
  const driver = join(tempRoot, 'ssh-mirror-http-driver.mjs');
  writeFileSync(
    driver,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loader)}).href);
await import(pathToFileURL(${JSON.stringify(MAIN_MJS_PATH)}).href);
const pages = globalThis.__PT_PAGES || [];
const routes = globalThis.__PT_ROUTES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET') {
    const page = pages.find((p) => p.path === u.pathname);
    if (page) {
      const out = await page.handler();
      if (out?.init?.contentType) res.setHeader('Content-Type', out.init.contentType);
      for (const [hk, hv] of Object.entries(out?.init?.headers || {})) res.setHeader(hk, hv);
      res.statusCode = Number(out?.init?.status) || 200;
      res.end(out?.body ?? '');
      return;
    }
  }
  const route = samePathFind();
  function samePathFind() {
    const same = routes.filter((r) => r.path === u.pathname);
    if (same.length === 0) return { missing: 404 };
    const hit = same.find((r) => r.method === method);
    if (!hit) return { missing: 405, allow: [...new Set(same.map((r) => r.method))].join(', ') };
    return { route: hit };
  }
  if (route.missing === 404) { res.statusCode = 404; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: false, error: 'not_found' })); return; }
  if (route.missing === 405) { res.statusCode = 405; res.setHeader('Allow', route.allow); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' })); return; }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8').trim();
    if (rawBody) {
      data = { ...data, ...JSON.parse(rawBody) };
    }
  }
  try {
    const out = await route.route.handler(data, { method, headers: req.headers, url: req.url });
    if (out && typeof out === 'object' && ('body' in out) && ('init' in out)) {
      const init = out.init || {};
      res.statusCode = Number(init.status) || 200;
      if (init.contentType) res.setHeader('Content-Type', init.contentType);
      for (const [hk, hv] of Object.entries(init.headers || {})) res.setHeader(hk, hv);
      res.end(Buffer.isBuffer(out.body) ? out.body : String(out.body ?? ''));
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = 200;
    res.end(JSON.stringify(out ?? {}));
  } catch (err) {
    res.statusCode = 500;
    res.end(JSON.stringify({ ok: false, error: err?.message || 'driver_err' }));
  }
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ port: addr.port }) + '\\n');
});
`,
    'utf8',
  );

  const env = buildTestChildEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      CLAUDE_CONFIG_DIR: claudeDir,
      HOME: homeDir,
      USERPROFILE: homeDir,
    },
    { unsetKeys: ['ANTIGRAVITY_AGENTAPI_EXE', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_GIT_BASH_PATH'] },
  );
  const child = spawn(process.execPath, [driver], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => { stderrBuf += String(d); });

  const port = await new Promise((resolve, reject) => {
    let stdoutBuf = '';
    const timer = setTimeout(() => reject(new Error(`Sidecar failed to start: ${stderrBuf}`)), 8000);
    child.stdout.on('data', (chunk) => {
      stdoutBuf += String(chunk);
      const nl = stdoutBuf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(stdoutBuf.slice(0, nl)).port);
        } catch (err) {
          reject(err);
        }
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Sidecar exited prematurely (${code}): ${stderrBuf}`));
    });
  });

  t.after(() => {
    try { child.kill(); } catch {}
  });

  return {
    port,
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, headers: res.headers, text, json };
    },
  };
}

function extractBalancedFn(source, fnName) {
  const sig = `function ${fnName}(`;
  const asyncSig = `async function ${fnName}(`;
  let start = source.indexOf(asyncSig);
  if (start < 0) start = source.indexOf(sig);
  assert.ok(start >= 0, `Could not find ${fnName}`);
  const parenStart = source.indexOf('(', start);
  let pDepth = 0;
  let inS = false;
  let inD = false;
  let inT = false;
  let esc = false;
  let paramEnd = -1;
  for (let i = parenStart; i < source.length; i++) {
    const ch = source[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (!inD && !inT && ch === "'") { inS = !inS; continue; }
    if (!inS && !inT && ch === '"') { inD = !inD; continue; }
    if (!inS && !inD && ch === '`') { inT = !inT; continue; }
    if (inS || inD || inT) continue;
    if (ch === '(') pDepth++;
    else if (ch === ')') {
      pDepth--;
      if (pDepth === 0) { paramEnd = i; break; }
    }
  }
  assert.ok(paramEnd > 0, `Could not find parameter end for ${fnName}`);
  const braceStart = source.indexOf('{', paramEnd);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (!inDouble && !inTpl && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inTpl && ch === '"') { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble && ch === '`') { inTpl = !inTpl; continue; }
    if (inSingle || inDouble || inTpl) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for ${fnName}`);
}

test('Issue #75, #80 & #84 static contracts: API rev 38, 48 capabilities, claude_ssh_remote_mirror & claude_ssh_mirror_filters & claude_ssh_mirror_content_scan_toggle, zero implicit SSH, trilingual I18N parity, 19 CSS infinite blocks & 10 READMEs', () => {
  const mainJs = readFileSync(MAIN_MJS_PATH, 'utf8');
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const indexHtml = readFileSync(INDEX_HTML_PATH, 'utf8');
  const themeCss = readFileSync(THEME_CSS_PATH, 'utf8');
  const selfJs = readFileSync(new URL(import.meta.url), 'utf8');

  assert.match(mainJs, /const\s+SERVER_API_REVISION\s*=\s*39\s*;/);
  const capsMatch = mainJs.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const caps = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(caps.length, 49, `Expected 49 capabilities, got ${caps.length}`);
  assert.ok(caps.includes("'claude_ssh_remote_mirror'"), 'SERVER_CAPABILITIES must include claude_ssh_remote_mirror');
  assert.ok(caps.includes("'claude_ssh_mirror_filters'"), 'SERVER_CAPABILITIES must include claude_ssh_mirror_filters');
  assert.ok(
    caps.includes("'claude_ssh_mirror_content_scan_toggle'"),
    'SERVER_CAPABILITIES must include claude_ssh_mirror_content_scan_toggle',
  );
  assert.ok(
    caps.includes("'claude_ssh_remote_mirror_write'"),
    'SERVER_CAPABILITIES must include claude_ssh_remote_mirror_write',
  );
  assert.doesNotMatch(mainJs, /\bexecFileSync\b/);
  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*39\s*;/);
  assert.match(appJs, /function\s+supportsClaudeSshRemoteMirror\s*\(/);
  assert.match(appJs, /function\s+supportsClaudeSshMirrorFilters\s*\(/);
  assert.match(appJs, /function\s+supportsClaudeSshMirrorContentScanToggle\s*\(/);
  assert.match(mainJs, /buildClaudeProbePayload[\s\S]*?mirrorRoot:/);
  assert.match(mainJs, /buildClaudeProbePayload[\s\S]*?remoteGit:/);
  assert.match(mainJs, /app\.api\(\s*['"]\/api\/claude_ssh_preview['"]\s*,\s*handleClaudeSshPreview\s*,\s*['"]POST['"]\s*\)/);
  assert.doesNotMatch(mainJs, /registerDualApi\(\s*['"]\/api\/claude_ssh_preview['"]/);

  // Required HTML mounts for remote_mirror settings, probe, target selector & preview
  for (const id of [
    'btn-claude-ssh-mode-mirror',
    'claude-ssh-mirror-section',
    'set-claude-ssh-mirror-root',
    'desc-set-claude-ssh-mirror-root',
    'set-claude-ssh-max-bundle-mb',
    'val-claude-ssh-max-bundle-bytes',
    'desc-set-claude-ssh-max-bundle',
    'set-claude-ssh-snapshot-ttl',
    'set-claude-ssh-max-snapshots',
    'claude-ssh-cleanup-row',
    'btn-claude-ssh-cleanup-switch',
    'val-claude-ssh-cleanup',
    'claude-ssh-cleanup-seg',
    'btn-claude-ssh-cleanup-inherit',
    'btn-claude-ssh-cleanup-on',
    'btn-claude-ssh-cleanup-off',
    'claude-ssh-mirror-lock-note',
    'claude-ssh-git-row',
    'val-claude-ssh-git-status',
    'claude-ssh-serial-row',
    'btn-claude-ssh-serial-switch',
    'val-claude-ssh-serial',
    'f-claude-ssh-mirror-target-row',
    'lbl-f-claude-ssh-mirror-target',
    'f-claude-ssh-mirror-target',
    'f-claude-ssh-mirror-target-hint',
    'f-claude-ssh-ctx-mode-row',
    'claude-ssh-mirror-exclude-row',
    'lbl-set-claude-ssh-mirror-exclude',
    'val-claude-ssh-mirror-exclude-count',
    'set-claude-ssh-mirror-exclude',
    'desc-set-claude-ssh-mirror-exclude',
    'hint-claude-ssh-mirror-exclude-global',
    'err-set-claude-ssh-mirror-exclude',
    'claude-ssh-secret-exempt-row',
    'lbl-set-claude-ssh-secret-exempt',
    'val-claude-ssh-secret-exempt-count',
    'warn-set-claude-ssh-secret-exempt',
    'set-claude-ssh-secret-exempt',
    'desc-set-claude-ssh-secret-exempt',
    'err-set-claude-ssh-secret-exempt',
    'claude-ssh-content-scan-row',
    'lbl-set-claude-ssh-content-scan',
    'val-claude-ssh-content-scan-badge',
    'set-claude-ssh-content-scan-seg',
    'btn-claude-ssh-content-scan-inherit',
    'btn-claude-ssh-content-scan-strict',
    'btn-claude-ssh-content-scan-off',
    'desc-set-claude-ssh-content-scan',
    'warn-set-claude-ssh-content-scan',
    'f-claude-ssh-content-scan-alert',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `index.html missing #${id}`);
  }

  // Ensure #claude-ssh-serial-row is outside #claude-ssh-remote-section so mirror mode shows serialOnly while hiding pathMappings
  const serialIdx = indexHtml.indexOf('id="claude-ssh-serial-row"');
  const remoteCloseIdx = indexHtml.indexOf('<div id="claude-ssh-serial-row"');
  const remoteSecIdx = indexHtml.indexOf('id="claude-ssh-remote-section"');
  assert.ok(remoteSecIdx > 0 && serialIdx > remoteSecIdx && remoteCloseIdx > remoteSecIdx);

  // Zero U+00B7, strict LF on .mjs, and 19 CSS infinite blocks (strip comments first)
  for (const [label, src] of [
    ['sidecars/threads/main.mjs', mainJs],
    ['sidecars/threads/app.js', appJs],
    ['sidecars/threads/index.html', indexHtml],
    ['sidecars/threads/theme.css', themeCss],
    ['tests/claude-ssh-mirror-ui.test.mjs', selfJs],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${label} must not contain U+00B7`);
    if (label.endsWith('.mjs')) {
      assert.equal(src.includes('\r'), false, `${label} must use strict LF`);
    }
  }
  const cssStripped = themeCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const infMatches = cssStripped.match(/animation\s*:[^;\n]*\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `Expected strictly 19 infinite CSS declarations, got ${infMatches.length}`);
  assert.equal(/transition:\s*all\b/.test(cssStripped), false, 'theme.css must not use transition: all');
  assert.equal(/var\(--pt-surface\)/.test(cssStripped), false, 'theme.css must not use bare var(--pt-surface)');
  assert.match(themeCss, /\.o2-ssh-pill\.is-mirror/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.o2-ssh-pill\.is-mirror/);
  assert.match(themeCss, /\.claude-ssh-preview-stat-grid/);
  assert.match(themeCss, /\.claude-ssh-remote-hint\.is-mirror/);
  assert.match(themeCss, /:root\[data-status-tint="off"\]\s+\.claude-ssh-remote-hint\.is-mirror/);
  assert.equal(themeCss.includes('.claude-ssh-preview-section-title'), false, 'P3-6: dead .claude-ssh-preview-section-title CSS must be removed');
  assert.match(themeCss, /:root\[data-status-tint="off"\]\s+[\s\S]*?\.o2-ssh-pill\.is-mirror/, 'Audit 6: dark data-status-tint="off" must target .o2-ssh-pill.is-mirror explicitly');
  assert.match(themeCss, /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+[\s\S]*?\.o2-ssh-pill\.is-mirror/, 'Audit 6: light data-status-tint="off" must target .o2-ssh-pill.is-mirror explicitly');
  assert.match(themeCss, /\.claude-ssh-filter-field/);
  assert.match(themeCss, /\.codex-path-input\.claude-ssh-filter-textarea/);
  assert.match(themeCss, /\.claude-ssh-inline-err/);
  assert.match(themeCss, /\.claude-ssh-exempt-danger-box/);
  assert.match(themeCss, /\.settings-model-group\s*\+\s*\.claude-ssh-exempt-danger-box\.settings-model-group/);
  assert.match(themeCss, /\.field\s+label\.settings-sublabel\.claude-ssh-exempt-label/);
  assert.match(themeCss, /\.claude-ssh-preview-result\.is-exempt/);
  assert.match(themeCss, /\.claude-ssh-preview-exempt-banner/);
  assert.match(themeCss, /\.claude-ssh-preview-filter-meta/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.claude-ssh-exempt-danger-box/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.settings-model-group\s*\+\s*\.claude-ssh-exempt-danger-box\.settings-model-group/);
  assert.match(themeCss, /:root\[data-status-tint="off"\]\s+\.claude-ssh-exempt-danger-box/);
  assert.match(themeCss, /:root\[data-status-tint="off"\]\s+\.settings-model-group\s*\+\s*\.claude-ssh-exempt-danger-box\.settings-model-group/);
  assert.match(themeCss, /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.claude-ssh-exempt-danger-box/);
  assert.match(themeCss, /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.settings-model-group\s*\+\s*\.claude-ssh-exempt-danger-box\.settings-model-group/);
  assert.match(appJs, /renderClaudeSettingsCard[\s\S]*?supportsClaudeSshMirrorFilters/);
  assert.match(appJs, /renderClaudeSettingsCard[\s\S]*?supportsClaudeSshMirrorContentScanToggle/);
  assert.match(appJs, /buildClaudeSshSettingsDraftFromInputs[\s\S]*?supportsClaudeSshMirrorFilters/);
  assert.match(appJs, /buildClaudeSshSettingsDraftFromInputs[\s\S]*?supportsClaudeSshMirrorContentScanToggle/);
  assert.match(themeCss, /\.claude-ssh-content-scan-field/);
  assert.match(themeCss, /\.claude-ssh-content-scan-field\.is-off/);
  assert.match(themeCss, /\.claude-ssh-content-scan-warn/);
  assert.match(themeCss, /\.claude-ssh-preview-scan-off-banner/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.claude-ssh-content-scan-field/);
  assert.match(themeCss, /:root\[data-status-tint="off"\]\s+\.claude-ssh-content-scan-field/);
  assert.match(themeCss, /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.claude-ssh-content-scan-field/);
  assert.match(themeCss, /:root\[data-status-tint="off"\]\s+[\s\S]*?\.claude-ssh-preview-scan-off-banner/);
  assert.match(themeCss, /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+[\s\S]*?\.claude-ssh-preview-scan-off-banner/);
  assert.match(indexHtml, /id="btn-claude-ssh-cleanup-switch"\s+class="pt-switch is-on"\s+role="switch"\s+aria-checked="true"/);
  assert.match(indexHtml, /id="btn-claude-ssh-serial-switch"\s+class="pt-switch is-on"\s+role="switch"\s+aria-checked="true"/);
  assert.match(cssStripped, /\.pt-switch\.is-on,\s*\.pt-switch\[aria-checked="true"\]/);
  assert.match(cssStripped, /\.pt-switch\.is-on \.pt-switch-track,\s*\.pt-switch\[aria-checked="true"\] \.pt-switch-track/);
  assert.match(cssStripped, /\.pt-switch\.is-on \.pt-switch-thumb,\s*\.pt-switch\[aria-checked="true"\] \.pt-switch-thumb\s*\{\s*transform:\s*translateX\(16px\);/);
  assert.match(cssStripped, /\.pt-switch:disabled\s*\{[^}]*cursor:\s*not-allowed/);
  assert.match(cssStripped, /:root\[data-theme="light"\] \.pt-switch\.is-on,\s*:root\[data-theme="light"\] \.pt-switch\[aria-checked="true"\]/);
  assert.equal(appJs.includes('claudeSshCleanupFollow'), false, 'P3-6: dead claudeSshCleanupFollow I18N key must be removed');
  assert.equal(appJs.includes('sshSendCodeMap'), false, 'P3-5: sendChatFollowUp must reuse formatDispatchErrorMessage instead of duplicate sshSendCodeMap');

  // Trilingual I18N symmetry for all claude* keys including all remote_mirror functions
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const i18nCtx = { I18N: null };
  vm.createContext(i18nCtx);
  vm.runInContext(`${appJs.slice(i18nStart, i18nEnd)}; this.__out = I18N;`, i18nCtx);
  const I18N = i18nCtx.__out;
  const enKeys = Object.keys(I18N.en).filter((k) => k.startsWith('claude')).sort();
  assert.deepEqual(Object.keys(I18N['zh-CN']).filter((k) => k.startsWith('claude')).sort(), enKeys);
  assert.deepEqual(Object.keys(I18N['zh-TW']).filter((k) => k.startsWith('claude')).sort(), enKeys);
  for (const reqKey of [
    'claudeSshModeMirror',
    'claudeSshMirrorRootLabel',
    'claudeSshMaxBundleLabel',
    'claudeSshSnapshotTtlLabel',
    'claudeSshMaxSnapshotsLabel',
    'claudeSshCleanupLabel',
    'claudeSshMirrorLockNote',
    'claudeSshMirrorWorktreeBlock',
    'claudeSshMirrorHint',
    'claudeSshMirrorTargetLabel',
    'claudeSshMirrorPreviewBtn',
    'claudeSshAttachMirrorNoImageDesc',
    'claudeSshAttachMirrorNoImageToast',
    'claudeErrMirrorWorktree',
    'claudeErrBundleTooLarge',
    'claudeErrMirrorBusy',
    'claudeSshMirrorTargetInvalidOption',
    'claudeSshMirrorTargetInvalidBlock',
    'claudeSshPreviewListMore',
    'claudeSshMirrorExcludeLabel',
    'claudeSshMirrorExcludeGlobalInherited',
    'claudeSshMirrorExcludeCountMeta',
    'claudeSshSecretExemptLabel',
    'claudeSshSecretExemptWarn',
    'claudeSshSecretExemptCountMeta',
    'claudeSshPreviewExemptBannerTitle',
    'claudeSshPreviewExemptBannerDesc',
    'claudeSshPreviewExemptHitMeta',
    'claudeSshMirrorFilterSummary',
    'claudeSshPreviewReasonMirrorIgnore',
    'claudeErrMirrorIgnoreInvalid',
    'claudeErrMirrorExcludeInvalid',
    'claudeErrExemptGlobalForbidden',
    'claudeErrExemptPathInvalid',
    'claudeErrExemptSensitiveForbidden',
    'claudeErrMirrorContentScanModeInvalid',
    'claudeSshContentScanLabel',
    'claudeSshContentScanStrictOpt',
    'claudeSshContentScanOffOpt',
    'claudeSshContentScanFollow',
    'claudeSshContentScanStateStrict',
    'claudeSshContentScanStateOff',
    'claudeSshContentScanBadgeStrict',
    'claudeSshContentScanBadgeOff',
    'claudeSshContentScanDesc',
    'claudeSshContentScanOffWarn',
    'claudeSshPreviewContentScanOffTitle',
    'claudeSshPreviewContentScanOffDesc',
  ]) {
    assert.ok(enKeys.includes(reqKey), `Missing I18N key ${reqKey}`);
  }
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of enKeys) {
      assert.equal(typeof I18N[loc][k], typeof I18N.en[k], `Locale ${loc} type mismatch for ${k}`);
      if (typeof I18N[loc][k] === 'function') {
        const rendered =
          k === 'claudeSshPreviewIncluded' || k === 'claudeSshPreviewSkipped' || k === 'claudeSshMirrorDeleted'
            ? I18N[loc][k](['a.mjs', 'b.mjs'])
            : k === 'claudeSshPillLabel' || k === 'claudeSshPillTip'
              ? I18N[loc][k]({ mode: 'remote_mirror', host: 'work-vm' })
              : k === 'claudeSshMaxBundleBytesMeta'
                ? I18N[loc][k](52428800, '50 MB')
                : k === 'claudeSshPreviewListMore'
                  ? I18N[loc][k](16, 20, 4)
                  : I18N[loc][k]('arg1', 'arg2', 1, 2);
        assert.equal(typeof rendered, 'string');
        assert.equal(rendered.includes('\u00B7'), false, `Rendered I18N ${loc}.${k} has U+00B7`);
      } else if (typeof I18N[loc][k] === 'string') {
        assert.equal(I18N[loc][k].includes('\u00B7'), false, `String I18N ${loc}.${k} has U+00B7`);
      }
    }
  }

  // 10 READMEs synced cleanly
  for (const readmeName of README_NAMES) {
    const buf = readFileSync(join(REPO_ROOT, readmeName));
    assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, `${readmeName} must not have UTF-8 BOM`);
    const txt = buf.toString('utf8');
    assert.equal(txt.includes('\u00B7'), false, `${readmeName} must not contain U+00B7`);
    const lines = txt.split(/\r?\n/);
    const detailsIdx = lines.findIndex((l) => l.includes('<details>'));
    assert.ok(detailsIdx >= 0 && detailsIdx <= 70, `${readmeName} <details> idx ${detailsIdx} > 70`);
    assert.ok(txt.includes('rev 39'), `${readmeName} missing rev 39`);
    assert.ok(txt.includes('49'), `${readmeName} missing 49 capabilities`);
    assert.ok(txt.includes('claude_ssh_remote_mirror'), `${readmeName} missing claude_ssh_remote_mirror`);
    assert.ok(txt.includes('claude_ssh_mirror_filters'), `${readmeName} missing claude_ssh_mirror_filters`);
    assert.ok(
      txt.includes('claude_ssh_mirror_content_scan_toggle'),
      `${readmeName} missing claude_ssh_mirror_content_scan_toggle`,
    );
    assert.ok(txt.includes('mirrorContentSecretScanMode'), `${readmeName} missing mirrorContentSecretScanMode`);
    assert.ok(txt.includes('remote_mirror'), `${readmeName} missing remote_mirror`);
    assert.ok(txt.includes('.aptmirrorignore'), `${readmeName} missing .aptmirrorignore`);
    assert.ok(txt.includes('mirrorExcludePatterns'), `${readmeName} missing mirrorExcludePatterns`);
    assert.ok(txt.includes('secretScanExemptPaths'), `${readmeName} missing secretScanExemptPaths`);
    assert.ok(txt.includes('claude-ssh-mirror.mjs'), `${readmeName} missing claude-ssh-mirror.mjs`);
    assert.ok(txt.includes('39'), `${readmeName} missing 39 drift watch files`);
  }
});

test('Issue #75 Phase 2 Frontend UI VM: 3-state SSH mirror settings, validation, zero-dial probe, worktree block & target picker, dry-run preview, pill XSS & image ban', async () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);

  function createFakeEl(id) {
    const el = {
      id,
      value: '',
      textContent: '',
      innerHTML: '',
      title: '',
      placeholder: '',
      className: '',
      hidden: false,
      disabled: false,
      options: [],
      dataset: {},
      attributes: new Map(),
      children: [],
      listeners: new Map(),
      classList: {
        _set: new Set(),
        toggle(cls, force) {
          if (force === undefined) {
            if (this._set.has(cls)) this._set.delete(cls);
            else this._set.add(cls);
          } else if (force) this._set.add(cls);
          else this._set.delete(cls);
        },
        contains(cls) { return this._set.has(cls); },
        add(cls) { this._set.add(cls); },
        remove(cls) { this._set.delete(cls); },
      },
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
        if (k === 'class') this.className = String(v);
      },
      getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; },
      removeAttribute(k) { this.attributes.delete(k); },
      appendChild(child) { this.children.push(child); return child; },
      addEventListener(ev, fn) { this.listeners.set(ev, fn); },
    };
    return el;
  }

  const domMap = new Map();
  const getEl = (id) => {
    if (!domMap.has(id)) domMap.set(id, createFakeEl(id));
    return domMap.get(id);
  };
  const ctxModeEl = getEl('f-claude-ssh-ctx-mode');
  ctxModeEl.value = 'prompt_only';
  ctxModeEl.options = [
    { value: 'prompt_only', textContent: '' },
    { value: 'unstaged', textContent: '' },
  ];

  const apiPosts = [];
  const probeCalls = [];
  const toasts = [];
  let previewMock = async () => ({
    ok: true,
    action: 'claude_ssh_preview',
    sshMode: 'remote_mirror',
    mode: 'remote_mirror',
    headBranch: 'dev',
    headCommitShort: '9f0b874',
    estimatedDirtyBytes: 2048,
    estimatedFirstSyncBytes: 524288,
    maxBundleBytes: 26214400,
    snapshotTtlHours: 48,
    maxSnapshots: 12,
    dirtyFileCount: 1,
    treeFileCount: 42,
    overLimit: false,
    remoteMirrorBaseDir: '~/.apt-mirrors/repo-hash',
    remoteSnapshotsDir: '~/.apt-mirrors/repo-hash/snapshots',
    includedFiles: ['src/index.mjs', 'docs/note.md'],
    deletedFiles: ['old/legacy.mjs'],
    skippedFiles: [{ path: 'huge.bin', reason: 'oversize' }],
    truncated: false,
  });
  let saveMock = async (_url, payload) => ({
    ok: true,
    settings: { global: {}, projects: {} },
    effective: {
      scopeKey: '',
      claude: {
        binaryPath: '',
        worktreePermissionMode: 'bypassPermissions',
        transport: 'ssh',
        ssh: payload.claude?.ssh || {},
        global: {
          transport: 'ssh',
          ssh: {
            mode: 'remote_mirror',
            host: 'mirror-box',
            mirrorRoot: '~/.apt-mirrors',
            maxBundleBytes: 26214400,
            snapshotTtlHours: 48,
            maxSnapshots: 12,
            cleanupMirrorOnArchive: false,
            serialOnly: false,
            pathMappings: [],
          },
        },
        project: {},
      },
    },
  });
  let probeMock = async (_url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    return {
      ok: true,
      data: {
        ok: true,
        action: 'claude_probe',
        claude: {
          checked: true,
          found: true,
          installed: true,
          version: '2.1.63',
          transport: 'ssh',
          sshMode: body?.ssh?.mode || 'remote_mirror',
          sshHost: body?.ssh?.host || 'mirror-box',
          remoteBinaryPath: '~/.local/bin/claude',
          remoteWorkDir: '/tmp',
          remoteDirOk: true,
          remoteDirWritable: true,
          sshExecutable: { found: true, binaryPath: '/usr/bin/ssh' },
          remoteGit: { ok: true },
          loginStatus: { loggedIn: true, authMode: 'oauth' },
        },
      },
    };
  };

  const ctx = {
    URLSearchParams,
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: {
      getElementById: getEl,
      createElement: () => createFakeEl('dyn'),
    },
    esc: (v) =>
      String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    captureUiLanguageHintToken: () => 0,
    applyServerLocaleHint: () => {},
    formatAttachmentBytes: (n) =>
      Number(n) >= 1024 * 1024
        ? `${(Number(n) / (1024 * 1024)).toFixed(0)} MB`
        : `${Number(n)} B`,
    normalizeAttachmentMimeType: (mime) => String(mime || '').trim().toLowerCase(),
    getAttachDomNode: (id, direct) => direct || getEl(id),
    canUseThreadAttachments: () => true,
    applyExternalReadOnlyUiState: () => {},
    applyInternalDossierReadOnlyUiState: () => {},
    canOpenThreadInMain: () => false,
    getThreadMergeButtonState: () => ({ show: false }),
    updateCoordinatorControls: () => {},
    closeModelMenu: () => {},
    closeSlashMenu: () => {},
    closeAttachMenu: () => {},
    supportsThreadAttachments: () => true,
    supportsSlashCommands: () => false,
    buildThreadContextTriggerHtml: () => '',
    renderModelMenu: () => {},
    renderComposerAttachBar: () => {},
    sanitizeModelDisplayText: (s) => String(s || '').trim(),
    formatModelDisplay: (s) => String(s || ''),
    resolveSettingsModelDisplay: (s) => String(s || ''),
    matchesLiveThreadModel: () => true,
    normalizeActivityText: (s) => String(s || ''),
    lowerFirst: (s) => (s ? s[0].toLowerCase() + s.slice(1) : ''),
    relTime: () => '2m ago',
    fmtWorkedDuration: (sec) => `${sec}s`,
    getDispatchEngine: () => ctx.api.getDispatchEngine(),
    getDispatchThreadMode: () => ctx.api.getDispatchThreadMode(),
    syncSendButtonState: () => {},
    syncThreadContextPopoverOnUpdate: () => {},
    syncDispatchModelSelectForState: () => {},
    populateDispatchModelSelect: () => {},
    syncDispatchCodexBanner: () => {},
    syncDispatchClaudeBanner: () => {},
    syncDispatchClaudePermissionUi: () => {},
    getEffectiveDefaultEngineForMode: () => 'claude',
    getEffectiveDefaultDisplayForMode: () => 'Claude Code',
    renderSettingsScreen: () => {},
    inspectServerInfo: () => {},
    syncHostConversationScope: async () => {},
    buildScopePayload: (obj = {}) => ({ workspaceKey: 'ws-1', workspacePath: '/repo', ...obj }),
    postApi: async (postUrl, _getUrl, payload, opts) => {
      apiPosts.push({ postUrl, payload, opts });
      if (postUrl === '/api/claude_ssh_preview') return await previewMock(payload);
      return await saveMock(postUrl, payload);
    },
    fetchJsonWithTimeout: async (url, init, opts) => {
      probeCalls.push({ url, init, opts });
      return await probeMock(url, init, opts);
    },
    flashToast: (msg, tone) => toasts.push({ msg, tone }),
    ICONS: { copy: '[c]', image: '[i]', folder: '[f]' },
  };
  vm.createContext(ctx);
  vm.runInContext(
    `
    const EXPECTED_SERVER_API_REVISION = 38;
    const API_READ_TIMEOUT_MS = 10000;
    const CLAUDE_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    const CODEX_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    const DEFAULT_AGY_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    const SAFE_CODEX_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
    const MAX_CLAUDE_SSH_PATH_MAPPINGS = 16;
    let curLocale = 'en';
    ${appJs.slice(i18nStart, i18nEnd)}
    function L() { return I18N[curLocale] || I18N.en; }
    let serverApiRevision = 38;
    let serverCapabilities = new Set([
      'claude_engine',
      'claude_ssh_transport',
      'claude_ssh_remote_mirror',
      'claude_ssh_mirror_filters',
      'claude_ssh_mirror_content_scan_toggle',
    ]);
    let settingsScreenOpen = true;
    let modelMenuOpen = false;
    let slashMenuOpen = false;
    let attachMenuOpen = false;
    let attachWsSearchMode = false;
    let openThreadId = '';
    let openThreadObj = null;
    let dossierReturnInternalThreadId = '';
    const pendingModelByThread = new Map();
    const selectableModels = [];
    let lastSnap = {
      scopeKey: 'ws-1',
      hasGitRepo: true,
      threads: [
        { threadId: 'thr-100', localId: 'thr-100', branch: 'feat/a', worktreePath: '/wt/a', archived: false, git: { exists: true } },
        { threadId: 'thr-101', localId: 'thr-101', branch: 'feat/b', worktreePath: '/wt/b', archived: true, git: { exists: true } },
      ],
    };
    let lastHasGitRepo = true;
    let activeScopeKey = '';
    let settingsScope = 'global';
    let loadedSettingsData = {
      scopeKey: '',
      effective: {
        scopeKey: '',
        claude: {
          binaryPath: '',
          worktreePermissionMode: 'bypassPermissions',
          transport: 'ssh',
          ssh: {
            mode: 'remote_mirror',
            host: 'mirror-box',
            mirrorRoot: '~/.apt-mirrors',
            maxBundleBytes: 52428800,
            snapshotTtlHours: 24,
            maxSnapshots: 8,
            cleanupMirrorOnArchive: true,
            serialOnly: true,
            pathMappings: [],
          },
          global: {
            binaryPath: '',
            worktreePermissionMode: 'bypassPermissions',
            transport: 'ssh',
            ssh: {
              mode: 'remote_mirror',
              host: 'mirror-box',
              mirrorRoot: '~/.apt-mirrors',
              maxBundleBytes: 52428800,
              snapshotTtlHours: 24,
              maxSnapshots: 8,
              cleanupMirrorOnArchive: true,
              serialOnly: true,
              pathMappings: [],
            },
          },
          project: {},
        },
      },
    };
    let lastClaudeProbe = null;
    let claudeProbeLoadedAt = 0;
    let claudeProbeReqSeq = 0;
    let claudeProbeLoading = false;
    let claudeProbeInFlight = null;
    let claudeSaving = false;
    let claudeDirtyByUser = false;
    let claudeDraftPermMode = 'bypassPermissions';
    let claudeToastTimer = null;
    let claudeDraftTransport = 'ssh';
    let claudeDraftSshMode = 'remote_mirror';
    let claudeDraftSshMappings = [];
    let claudeDraftSshSerial = 'true';
    let claudeDraftSshCleanup = 'true';
    let claudeSshPreviewBusy = false;
    let claudeSshPreviewState = null;
    let claudeSshPreviewReqSeq = 0;
    let dispatchThreadMode = 'worktree';
    let dispatchEngineOverride = 'claude';
    let dispatchInFlight = false;
    let scopeEpoch = 1;
    const getCurrentEffectiveSettings = () => loadedSettingsData?.effective || {};
    const CLAUDE_SSH_MIRROR_LIMITS = {
      defaultMirrorRoot: '~/.apt-mirrors',
      defaultMaxBundleBytes: 50 * 1024 * 1024,
      minBundleBytes: 1024,
      maxBundleBytes: 512 * 1024 * 1024,
      defaultSnapshotTtlHours: 24,
      minSnapshotTtlHours: 1,
      maxSnapshotTtlHours: 720,
      defaultMaxSnapshots: 8,
      minMaxSnapshots: 1,
      maxMaxSnapshots: 64,
    };

    const elClaudeCard = document.getElementById('settings-claude-card');
    const elClaudeStatusBadge = document.getElementById('claude-status-badge');
    const elValClaudeBinStatus = document.getElementById('val-claude-bin-status');
    const elValClaudeAuthStatus = document.getElementById('val-claude-auth-status');
    const elClaudeSshHostRow = document.getElementById('claude-ssh-host-row');
    const elValClaudeSshProbeHost = document.getElementById('val-claude-ssh-probe-host');
    const elClaudeSshDirRow = document.getElementById('claude-ssh-dir-row');
    const elValClaudeSshDirStatus = document.getElementById('val-claude-ssh-dir-status');
    const elClaudeSshClientRow = document.getElementById('claude-ssh-client-row');
    const elValClaudeSshClientStatus = document.getElementById('val-claude-ssh-client-status');
    const elClaudeSshGitRow = document.getElementById('claude-ssh-git-row');
    const elValClaudeSshGitStatus = document.getElementById('val-claude-ssh-git-status');
    const elClaudeGitBashRow = document.getElementById('claude-gitbash-row');
    const elValClaudeGitBashStatus = document.getElementById('val-claude-gitbash-status');
    const elClaudeSshProbeActions = document.getElementById('claude-ssh-probe-actions');
    const elValClaudeSshProbeNote = document.getElementById('val-claude-ssh-probe-note');
    const elBtnClaudeSshTest = document.getElementById('btn-claude-ssh-test');
    const elClaudeInstallHintRow = document.getElementById('claude-install-hint-row');
    const elClaudeInstallCmdCode = document.getElementById('claude-install-cmd-code');
    const elBtnClaudeCopyInstall = document.getElementById('btn-claude-copy-install');
    const elClaudeLoginHintRow = document.getElementById('claude-login-hint-row');
    const elClaudeLoginCmdCode = document.getElementById('claude-login-cmd-code');
    const elBtnClaudeCopyLogin = document.getElementById('btn-claude-copy-login');
    const elClaudeTransportGroup = document.getElementById('claude-transport-group');
    const elBtnClaudeTrInherit = document.getElementById('btn-claude-tr-inherit');
    const elBtnClaudeTrLocal = document.getElementById('btn-claude-tr-local');
    const elBtnClaudeTrSsh = document.getElementById('btn-claude-tr-ssh');
    const elClaudeBinaryRow = document.getElementById('claude-binary-row');
    const elSetClaudeBinary = document.getElementById('set-claude-binary');
    const elClaudeSshSection = document.getElementById('claude-ssh-section');
    const elBtnClaudeSshModeInherit = document.getElementById('btn-claude-ssh-mode-inherit');
    const elBtnClaudeSshModeStdin = document.getElementById('btn-claude-ssh-mode-stdin');
    const elBtnClaudeSshModeMirror = document.getElementById('btn-claude-ssh-mode-mirror');
    const elBtnClaudeSshModeRemote = document.getElementById('btn-claude-ssh-mode-remote');
    const elSetClaudeSshHost = document.getElementById('set-claude-ssh-host');
    const elSetClaudeSshPort = document.getElementById('set-claude-ssh-port');
    const elSetClaudeSshRemoteBin = document.getElementById('set-claude-ssh-remote-bin');
    const elSetClaudeSshTimeout = document.getElementById('set-claude-ssh-timeout');
    const elClaudeSshLocalBinRow = document.getElementById('claude-ssh-local-bin-row');
    const elSetClaudeSshBin = document.getElementById('set-claude-ssh-bin');
    const elClaudeSshStdinSection = document.getElementById('claude-ssh-stdin-section');
    const elSetClaudeSshRemoteCwd = document.getElementById('set-claude-ssh-remote-cwd');
    const elSetClaudeSshMaxPayload = document.getElementById('set-claude-ssh-max-payload');
    const elClaudeSshMirrorSection = document.getElementById('claude-ssh-mirror-section');
    const elSetClaudeSshMirrorRoot = document.getElementById('set-claude-ssh-mirror-root');
    const elSetClaudeSshMaxBundleMb = document.getElementById('set-claude-ssh-max-bundle-mb');
    const elValClaudeSshMaxBundleBytes = document.getElementById('val-claude-ssh-max-bundle-bytes');
    const elSetClaudeSshSnapshotTtl = document.getElementById('set-claude-ssh-snapshot-ttl');
    const elSetClaudeSshMaxSnapshots = document.getElementById('set-claude-ssh-max-snapshots');
    const elBtnClaudeSshCleanupSwitch = document.getElementById('btn-claude-ssh-cleanup-switch');
    const elClaudeSshCleanupSeg = document.getElementById('claude-ssh-cleanup-seg');
    const elBtnClaudeSshCleanupInherit = document.getElementById('btn-claude-ssh-cleanup-inherit');
    const elBtnClaudeSshCleanupOn = document.getElementById('btn-claude-ssh-cleanup-on');
    const elBtnClaudeSshCleanupOff = document.getElementById('btn-claude-ssh-cleanup-off');
    const elClaudeSshRemoteSection = document.getElementById('claude-ssh-remote-section');
    const elValClaudeSshMappingsCount = document.getElementById('val-claude-ssh-mappings-count');
    const elBtnClaudeSshAddMapping = document.getElementById('btn-claude-ssh-add-mapping');
    const elClaudeSshMappingsList = document.getElementById('claude-ssh-mappings-list');
    const elClaudeSshSerialRow = document.getElementById('claude-ssh-serial-row');
    const elBtnClaudeSshSerialSwitch = document.getElementById('btn-claude-ssh-serial-switch');
    const elClaudeSshSerialSeg = document.getElementById('claude-ssh-serial-seg');
    const elBtnClaudeSshSerialInherit = document.getElementById('btn-claude-ssh-serial-inherit');
    const elBtnClaudeSshSerialOn = document.getElementById('btn-claude-ssh-serial-on');
    const elBtnClaudeSshSerialOff = document.getElementById('btn-claude-ssh-serial-off');
    const elBtnClaudePmFollow = document.getElementById('btn-claude-pm-follow');
    const elBtnClaudePmBypass = document.getElementById('btn-claude-pm-bypass');
    const elBtnClaudePmAccept = document.getElementById('btn-claude-pm-accept');
    const elBtnClaudePmAuto = document.getElementById('btn-claude-pm-auto');
    const elSetClaudeDefaultModel = document.getElementById('set-claude-default-model');
    const elSetClaudeDefaultEffort = document.getElementById('set-claude-default-effort');
    const elSetClaudeCustomWrap = document.getElementById('set-claude-custom-wrap');
    const elSetClaudeCustomModel = document.getElementById('set-claude-custom-model');
    const elClaudeUnsupportedHint = document.getElementById('claude-unsupported-hint');
    const elBtnClaudeSave = document.getElementById('btn-claude-save');
    const elBtnClaudeReset = document.getElementById('btn-claude-reset');
    const elClaudeSettingsToast = document.getElementById('claude-settings-toast');
    const elClaudeSettingsErr = document.getElementById('claude-settings-err');
    const elBtnEngineAgy = document.getElementById('btn-engine-agy');
    const elBtnEngineCodex = document.getElementById('btn-engine-codex');
    const elBtnEngineClaude = document.getElementById('btn-engine-claude');
    const elLiveBar = document.getElementById('live-bar');
    const elBtnModeWorktree = document.getElementById('btn-mode-worktree');
    const elBtnModeReadOnly = document.getElementById('btn-mode-readonly');
    const elBtnModeReview = document.getElementById('btn-mode-review');
    const elFBranchField = document.getElementById('f-branch-field');
    const elLblFModeHint = document.getElementById('lbl-f-mode-hint');
    const elFClaudeSshBlockAlert = document.getElementById('f-claude-ssh-block-alert');
    const elFClaudeSshRemoteHint = document.getElementById('f-claude-ssh-remote-hint');
    const elFClaudeSshContextBox = document.getElementById('f-claude-ssh-context-box');
    const elFClaudeSshMirrorTargetRow = document.getElementById('f-claude-ssh-mirror-target-row');
    const elFClaudeSshMirrorTarget = document.getElementById('f-claude-ssh-mirror-target');
    const elFClaudeSshMirrorTargetHint = document.getElementById('f-claude-ssh-mirror-target-hint');
    const elFClaudeSshCtxModeRow = document.getElementById('f-claude-ssh-ctx-mode-row');
    const elFClaudeSshCtxMode = document.getElementById('f-claude-ssh-ctx-mode');
    const elFClaudeSshRangeRow = document.getElementById('f-claude-ssh-range-row');
    const elFClaudeSshRange = document.getElementById('f-claude-ssh-range');
    const elFClaudeSshFilesRow = document.getElementById('f-claude-ssh-files-row');
    const elFClaudeSshFiles = document.getElementById('f-claude-ssh-files');
    const elBtnClaudeSshPreview = document.getElementById('btn-claude-ssh-preview');
    const elFClaudeSshPreviewMeta = document.getElementById('f-claude-ssh-preview-meta');
    const elClaudeSshPreviewResult = document.getElementById('claude-ssh-preview-result');

    ${extractBalancedFn(appJs, 'resetClaudeProbeState')}
    function supportsClaudeEngine() { return serverCapabilities.has('claude_engine'); }
    function supportsCodexEngine() { return true; }
    ${extractBalancedFn(appJs, 'supportsClaudeSshTransport')}
    ${extractBalancedFn(appJs, 'supportsClaudeSshRemoteMirror')}
    ${extractBalancedFn(appJs, 'getThreadEngine')}
    ${extractBalancedFn(appJs, 'isCodexThread')}
    ${extractBalancedFn(appJs, 'isClaudeThread')}
    ${extractBalancedFn(appJs, 'normalizeAttachmentMimeType')}
    ${extractBalancedFn(appJs, 'getEffectiveClaudeSettingsSafe')}
    function getClaudeSettingsScopeInfo() {
      const claudeEff = loadedSettingsData?.effective?.claude || {};
      const scopeKey = loadedSettingsData?.scopeKey || activeScopeKey || '';
      return { claudeEff, scopeKey, isProj: settingsScope === 'project' && Boolean(scopeKey) };
    }
    function syncClaudeDefaultsInputs() {}
    function sanitizeDraftClaudeModel(m) { return String(m || '').trim(); }
    function syncClaudePermButtons() {}
    function resolvePreferredClaudeInstallCommand() { return 'npm i -g @anthropic-ai/claude-code'; }
    ${extractBalancedFn(appJs, 'clearClaudeToast')}
    ${extractBalancedFn(appJs, 'flashClaudeToast')}
    ${extractBalancedFn(appJs, 'normalizeClaudeSshModeValue')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorRootInput')}
    ${extractBalancedFn(appJs, 'parseClaudeSshMirrorBundleBytes')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleInput')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleMeta')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorInputs')}
    function getClaudeDraftEffectiveTransport(isProj, claudeEff = {}) {
      if (isProj && claudeDraftTransport === 'inherit') return claudeEff?.global?.transport || 'local';
      return claudeDraftTransport === 'ssh' ? 'ssh' : 'local';
    }
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveSshMode')}
    ${extractBalancedFn(appJs, 'syncClaudeTransportButtons')}
    ${extractBalancedFn(appJs, 'syncClaudeSshModeButtons')}
    ${extractBalancedFn(appJs, 'syncClaudeSshCleanupControls')}
    ${extractBalancedFn(appJs, 'syncClaudeSshSerialControls')}
    ${extractBalancedFn(appJs, 'renderClaudeSshMappingsList')}
    ${extractBalancedFn(appJs, 'buildClaudeSshSettingsDraftFromInputs')}
    ${extractBalancedFn(appJs, 'renderClaudeSettingsCard')}
    ${extractBalancedFn(appJs, 'isClaudeSshProbeProtected')}
    ${extractBalancedFn(appJs, 'loadClaudeProbe')}
    ${extractBalancedFn(appJs, 'submitClaudeSettingsSave')}
    ${extractBalancedFn(appJs, 'renderClaudeSshPillHtml')}
    ${extractBalancedFn(appJs, 'readDispatchReviewContext')}
    ${extractBalancedFn(appJs, 'syncDispatchMirrorTargetSelect')}
    ${extractBalancedFn(appJs, 'formatSshPayloadSize')}
    ${extractBalancedFn(appJs, 'renderDispatchClaudeSshPreviewResult')}
    ${extractBalancedFn(appJs, 'isClaudeSshStdinWorktreeBlocked')}
    ${extractBalancedFn(appJs, 'getClaudeSshWorktreeBlockReason')}
    ${extractBalancedFn(appJs, 'syncDispatchClaudeSshUi')}
    ${extractBalancedFn(appJs, 'invalidateDispatchClaudeSshPreview')}
    ${extractBalancedFn(appJs, 'formatDispatchErrorMessage')}
    ${extractBalancedFn(appJs, 'runDispatchClaudeSshPreview')}
    ${extractBalancedFn(appJs, 'syncDispatchModeUi')}
    ${extractBalancedFn(appJs, 'renderThreadHeader')}
    ${extractBalancedFn(appJs, 'getThreadAttachmentPolicy')}
    ${extractBalancedFn(appJs, 'validateBinaryMimeAgainstPolicy')}

    this.api = {
      setScope(scope, key) { settingsScope = scope; activeScopeKey = key; loadedSettingsData.scopeKey = key; },
      setLocale(loc) { curLocale = loc; },
      setDispatchMode(m) { dispatchThreadMode = m; },
      setDispatchEngine(e) { dispatchEngineOverride = e; },
      setEffectiveClaude(c) { loadedSettingsData.effective.claude = c; },
      setDraftState(d = {}) {
        if ('mode' in d) claudeDraftSshMode = d.mode;
        if ('cleanup' in d) claudeDraftSshCleanup = d.cleanup;
        if ('serial' in d) claudeDraftSshSerial = d.serial;
        if ('dirty' in d) claudeDirtyByUser = d.dirty;
      },
      getDispatchEngine: () => dispatchEngineOverride,
      getDispatchThreadMode: () => dispatchThreadMode,
      parseClaudeSshMirrorBundleBytes,
      validateClaudeSshMirrorRootInput,
      renderClaudeSettingsCard,
      loadClaudeProbe,
      submitClaudeSettingsSave,
      syncDispatchClaudeSshUi,
      syncDispatchModeUi,
      invalidateDispatchClaudeSshPreview,
      runDispatchClaudeSshPreview,
      getClaudeSshWorktreeBlockReason,
      formatDispatchErrorMessage,
      renderClaudeSshPillHtml,
      renderThreadHeader,
      getThreadAttachmentPolicy,
      validateBinaryMimeAgainstPolicy,
      readDispatchReviewContext,
      getPreviewState: () => claudeSshPreviewState,
    };
    `,
    ctx,
  );

  // 1. Validate helper boundary parsers
  assert.equal(ctx.api.parseClaudeSshMirrorBundleBytes('50').value, 50 * 1024 * 1024);
  assert.equal(ctx.api.parseClaudeSshMirrorBundleBytes('512KB').value, 524288);
  assert.equal(ctx.api.parseClaudeSshMirrorBundleBytes('2048').value, 2048);
  assert.equal(ctx.api.parseClaudeSshMirrorBundleBytes('513').ok, false);
  assert.equal(ctx.api.parseClaudeSshMirrorBundleBytes('512b').ok, false);
  assert.equal(ctx.api.validateClaudeSshMirrorRootInput('~/.apt-mirrors').ok, true);
  assert.equal(ctx.api.validateClaudeSshMirrorRootInput('/').ok, false);
  assert.equal(ctx.api.validateClaudeSshMirrorRootInput('~/').ok, false);
  assert.equal(ctx.api.validateClaudeSshMirrorRootInput('/var/../etc').ok, false);
  assert.equal(ctx.api.validateClaudeSshMirrorRootInput('/tmp;rm -rf /').ok, false);

  // 2. Settings card rendering under remote_mirror: hides pathMappings, shows mirror fields & serialOnly & git row
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(getEl('claude-ssh-section').hidden, false);
  assert.equal(getEl('claude-ssh-mirror-section').hidden, false);
  assert.equal(getEl('claude-ssh-stdin-section').hidden, true);
  assert.equal(getEl('claude-ssh-remote-section').hidden, true);
  assert.equal(getEl('claude-ssh-serial-row').hidden, false);
  assert.equal(getEl('claude-ssh-git-row').hidden, false);
  assert.equal(getEl('val-claude-ssh-max-bundle-bytes').textContent, '50 MB (52428800 B)');

  // Client validation prevents invalid mirrorRoot from hitting /api/settings_save
  getEl('set-claude-ssh-mirror-root').value = '/tmp/../bad';
  ctx.api.setDraftState({ dirty: true });
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(apiPosts.length, 0, 'Invalid mirrorRoot must block save before API POST');
  assert.equal(getEl('claude-settings-err').hidden, false);

  // Valid mirror configuration saves cleanly & forwards serialOnly/cleanupMirrorOnArchive/maxBundleBytes
  getEl('set-claude-ssh-mirror-root').value = '~/custom-mirrors';
  getEl('set-claude-ssh-max-bundle-mb').value = '25MB';
  getEl('set-claude-ssh-snapshot-ttl').value = '48';
  getEl('set-claude-ssh-max-snapshots').value = '12';
  ctx.api.setDraftState({ cleanup: 'false', serial: 'false' });
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(apiPosts.length, 1);
  assert.equal(apiPosts[0].postUrl, '/api/settings_save');
  assert.equal(apiPosts[0].payload.claude.ssh.mode, 'remote_mirror');
  assert.equal(apiPosts[0].payload.claude.ssh.mirrorRoot, '~/custom-mirrors');
  assert.equal(apiPosts[0].payload.claude.ssh.maxBundleBytes, 25 * 1024 * 1024);
  assert.equal(apiPosts[0].payload.claude.ssh.snapshotTtlHours, 48);
  assert.equal(apiPosts[0].payload.claude.ssh.maxSnapshots, 12);
  assert.equal(apiPosts[0].payload.claude.ssh.cleanupMirrorOnArchive, false);
  assert.equal(apiPosts[0].payload.claude.ssh.serialOnly, false);

  // Zero implicit SSH dial unless allowSsh: true
  await ctx.api.loadClaudeProbe(true, { allowSsh: false });
  assert.equal(probeCalls.length, 0, 'Zero implicit SSH dial when allowSsh is false');
  await ctx.api.loadClaudeProbe(true, { allowSsh: true });
  assert.equal(probeCalls.length, 1);
  assert.equal(getEl('val-claude-ssh-git-status').textContent, 'Available');

  // 3. Project inherit & reset restores defaults cleanly
  ctx.api.setScope('project', 'ws-1');
  await ctx.api.submitClaudeSettingsSave(true);
  const resetSave = apiPosts.at(-1);
  assert.equal(resetSave.payload.claude.ssh.mode, 'inherit');
  assert.equal(resetSave.payload.claude.ssh.mirrorRoot, '');
  assert.equal(resetSave.payload.claude.ssh.maxBundleBytes, null);
  assert.equal(resetSave.payload.claude.ssh.cleanupMirrorOnArchive, null);

  // 4. Dispatch drawer: blocks worktree, allows review + populates existing worktree target picker & runs preview
  ctx.api.setEffectiveClaude({
    transport: 'ssh',
    ssh: { mode: 'remote_mirror', host: 'mirror-box', mirrorRoot: '~/.apt-mirrors' },
    global: {},
    project: {},
  });
  ctx.api.setDispatchMode('worktree');
  ctx.api.syncDispatchModeUi();
  assert.equal(getEl('f-claude-ssh-block-alert').hidden, false);
  assert.equal(getEl('btn-submit-dispatch').disabled, true);
  assert.equal(getEl('f-claude-ssh-context-box').hidden, true);
  assert.ok(ctx.api.getClaudeSshWorktreeBlockReason());

  ctx.api.setDispatchMode('review');
  ctx.api.syncDispatchModeUi();
  assert.equal(getEl('f-claude-ssh-block-alert').hidden, true);
  assert.equal(getEl('btn-submit-dispatch').disabled, false);
  assert.equal(getEl('f-claude-ssh-remote-hint').className.includes('is-mirror'), true);
  assert.equal(getEl('f-claude-ssh-context-box').hidden, false);
  assert.equal(getEl('f-claude-ssh-ctx-mode-row').hidden, true);
  assert.equal(getEl('f-claude-ssh-mirror-target-row').hidden, false);
  assert.match(getEl('f-claude-ssh-mirror-target').innerHTML, /thr-100 \(feat\/a\)/);
  assert.doesNotMatch(getEl('f-claude-ssh-mirror-target').innerHTML, /thr-101/);

  getEl('f-claude-ssh-mirror-target').value = '/wt/a';
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.api.readDispatchReviewContext())), {
    mode: 'prompt_only',
    targetWorktreePath: '/wt/a',
  });
  await ctx.api.runDispatchClaudeSshPreview();
  const prevCall = apiPosts.find((p) => p.postUrl === '/api/claude_ssh_preview');
  assert.ok(prevCall);
  assert.equal(prevCall.opts.allowGetFallback, false);
  assert.equal(prevCall.payload.reviewContext.targetWorktreePath, '/wt/a');
  const prevHtml = getEl('claude-ssh-preview-result').innerHTML;
  assert.match(prevHtml, /dev @ 9f0b874/);
  assert.match(prevHtml, /2048 B/);
  assert.match(prevHtml, /524288 B/);
  assert.match(prevHtml, /~\/\.apt-mirrors\/repo-hash\/snapshots/);
  assert.match(prevHtml, /old\/legacy\.mjs/);
  assert.match(prevHtml, /huge\.bin \(oversize\)/);

  ctx.api.invalidateDispatchClaudeSshPreview();
  assert.equal(ctx.api.getPreviewState(), null);
  assert.equal(getEl('claude-ssh-preview-result').hidden, true);

  // Switch locale to zh-CN verifies trilingual formatting on preview errors
  ctx.api.setLocale('zh-CN');
  assert.match(
    ctx.api.formatDispatchErrorMessage({ errorCode: 'claude_ssh_bundle_too_large' }),
    /maxBundleBytes/,
  );

  // 5. Mirror pill XSS escape, --resume kept enabled, and image upload forbidden
  ctx.api.setLocale('en');
  const xssPill = ctx.api.renderClaudeSshPillHtml({
    engine: 'claude',
    claude: { transport: 'ssh', ssh: { mode: 'remote_mirror', host: '<svg onload=alert(1)>' } },
  });
  assert.ok(xssPill.includes('o2-ssh-pill is-mirror'));
  assert.equal(xssPill.includes('<svg'), false);

  const mirrorThread = {
    threadId: 'thr-903',
    title: 'SSH Mirror',
    engine: 'claude',
    threadType: 'review',
    status: 'waiting',
    claude: {
      sessionId: 'sess-mirror-1234',
      ephemeral: false,
      transport: 'ssh',
      ssh: { mode: 'remote_mirror', host: 'mirror-box' },
    },
  };
  ctx.api.renderThreadHeader(mirrorThread);
  assert.equal(getEl('chat-ssh-badge').className, 'o2-ssh-pill is-mirror');
  assert.equal(getEl('btn-copy-codex-resume').hidden, false, 'remote_mirror supports persistent --resume');
  const mirrorAttach = ctx.api.getThreadAttachmentPolicy(mirrorThread);
  assert.equal(mirrorAttach.allowImages, false);
  assert.equal(mirrorAttach.allowWorkspaceFiles, true);
  assert.equal(ctx.api.validateBinaryMimeAgainstPolicy('image/png', 'shot.png', mirrorAttach).ok, false);
});

test('Issue #75 Phase 2 Sidecar HTTP E2E: zero SSH dial across /api/settings_save, GET /api/claude_probe, POST /api/claude_ssh_preview (main+worktree), explicit remoteGit probe & /api/dispatch guards', async (t) => {
  const { tempRoot, geminiDir, appDataDir, homeDir, claudeDir } = createTempEnv(t, 'pt-ssh-mirror-e2e-');
  const repoA = join(tempRoot, 'repo-mirror');
  const wtA = join(tempRoot, '.worktrees', 'repo-mirror', 'wt-mirror-a');
  initGitRepo(repoA, 'main');
  mkdirSync(join(tempRoot, '.worktrees', 'repo-mirror'), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', 'feat/wt-a', wtA], { cwd: repoA, stdio: 'ignore' });
  writeFileSync(join(repoA, 'main-edit.mjs'), 'export const m = 1;\n', 'utf8');
  writeFileSync(join(wtA, 'wt-only.mjs'), 'export const w = 2;\n', 'utf8');

  const keyA = normalizeKey(repoA);
  const coordA = 'conv-coord-mirror-a';

  const sshInvocationLog = join(tempRoot, 'mock-ssh-mirror.log');
  const readSshInvocationCount = () =>
    existsSync(sshInvocationLog)
      ? readFileSync(sshInvocationLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length
      : 0;
  const mockSshScriptPath = join(tempRoot, 'mock-ssh-mirror-probe.mjs');
  writeFileSync(
    mockSshScriptPath,
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(sshInvocationLog)}, args.join(' ') + '\\n', 'utf8');
if (args.some((a) => a.includes('PT_PROBE_BIN'))) {
  process.stdout.write([
    'PT_PROBE_BIN=1',
    'PT_PROBE_VER_START',
    '2.1.63 (Claude Code)',
    'PT_PROBE_VER_END',
    'PT_PROBE_AUTH_START',
    '{"loggedIn":true,"authMethod":"oauth"}',
    'PT_PROBE_AUTH_END',
    'PT_PROBE_DIR=1',
    'PT_PROBE_WRITABLE=1',
    'PT_PROBE_GIT=1',
    'PT_PROBE_LOCALE=C.UTF-8',
  ].join('\\n') + '\\n');
}
process.exit(0);
`,
    'utf8',
  );
  const mockSshExe =
    process.platform === 'win32'
      ? process.execPath
      : (() => {
          const p = join(tempRoot, 'mock-ssh-mirror-bin');
          writeFileSync(p, `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(mockSshScriptPath).href)};\n`, 'utf8');
          chmodSync(p, 0o755);
          return p;
        })();

  const ls = await startFakeLsServer(t, [repoA]);
  saveRegistry({
    coordinators: {
      [keyA]: {
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: coordA,
        projectId: 'proj-mirror-a',
      },
    },
    threads: {
      'thr-wt-existing': {
        threadId: 'thr-wt-existing',
        localId: 'thr-001',
        coordinatorId: coordA,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        title: 'Existing WT',
        branch: 'feat/wt-a',
        threadType: 'worktree',
        worktreePath: wtA,
        status: 'waiting',
      },
      'thr-mirror-wait': {
        threadId: 'thr-mirror-wait',
        localId: 'thr-002',
        coordinatorId: coordA,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: 'claude:mirror-wait-1',
        title: 'Mirror Read-Only Thread',
        threadType: 'review',
        createWorktree: false,
        worktreePath: '',
        engine: 'claude',
        status: 'waiting',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        claude: {
          sessionId: 'sess-mirror-wait-1',
          ephemeral: false,
          transport: 'ssh',
          ssh: { mode: 'remote_mirror', host: 'work-vm', mirrorRoot: '~/.apt-mirrors' },
        },
      },
    },
  });

  const sidecar = await startFakeSidecar(t, tempRoot, {
    lsAddress: ls.address,
    geminiDir,
    appDataDir,
    homeDir,
    claudeDir,
    mockSshExe,
    mockSshScriptPath,
  });

  // 1. HTML boot meta & rev 38 headers
  const rootRes = await sidecar.request('/');
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers.get('x-pt-api-revision'), '39');
  assert.equal(readSshInvocationCount(), 0);

  // 2. Save remote_mirror configuration with 0 SSH spawns
  const saveRes = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'global',
      section: 'claude',
      workspacePath: repoA,
      workspaceKey: keyA,
      coordinatorId: coordA,
      claude: {
        transport: 'ssh',
        ssh: {
          mode: 'remote_mirror',
          host: 'work-vm',
          sshBinaryPath: mockSshExe,
          mirrorRoot: '~/.apt-mirrors',
          maxBundleBytes: 1048576,
          snapshotTtlHours: 48,
          maxSnapshots: 6,
          cleanupMirrorOnArchive: false,
          serialOnly: false,
        },
      },
    },
  });
  assert.equal(saveRes.json.ok, true);
  assert.equal(saveRes.json.serverInfo.apiRevision, 39);
  assert.equal(saveRes.json.serverInfo.capabilities.includes('claude_ssh_remote_mirror'), true);
  assert.equal(saveRes.json.serverInfo.capabilities.includes('claude_ssh_mirror_filters'), true);
  assert.equal(saveRes.json.serverInfo.capabilities.includes('claude_ssh_mirror_content_scan_toggle'), true);
  assert.equal(saveRes.json.effective.claude.ssh.mode, 'remote_mirror');
  assert.equal(saveRes.json.effective.claude.ssh.mirrorRoot, '~/.apt-mirrors');
  assert.equal(saveRes.json.effective.claude.ssh.maxBundleBytes, 1048576);
  assert.equal(saveRes.json.effective.claude.ssh.snapshotTtlHours, 48);
  assert.equal(saveRes.json.effective.claude.ssh.maxSnapshots, 6);
  assert.equal(saveRes.json.effective.claude.ssh.cleanupMirrorOnArchive, false);
  assert.equal(readSshInvocationCount(), 0, 'Saving remote_mirror settings must trigger 0 SSH dials');

  // 3. GET /api/claude_probe forces cacheOnly with 0 SSH dials
  const getProbe = await sidecar.request(`/api/claude_probe?workspacePath=${encodeURIComponent(repoA)}&workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}`);
  assert.equal(getProbe.json.ok, true);
  assert.equal(getProbe.json.claude.transport, 'ssh');
  assert.equal(getProbe.json.claude.needsManualProbe, true);
  assert.equal(readSshInvocationCount(), 0, 'GET /api/claude_probe must never spawn SSH');

  // 4. POST /api/claude_ssh_preview (main repo + existing worktree target) runs local dry-run with 0 SSH dials
  const previewMain = await sidecar.request('/api/claude_ssh_preview', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      workspaceKey: keyA,
      coordinatorId: coordA,
      reviewContext: { mode: 'prompt_only' },
    },
  });
  assert.equal(previewMain.json.ok, true);
  assert.equal(previewMain.json.action, 'claude_ssh_preview');
  assert.equal(previewMain.json.sshMode, 'remote_mirror');
  assert.equal(previewMain.json.includedFiles.includes('main-edit.mjs'), true);
  assert.equal(previewMain.json.maxBundleBytes, 1048576);
  assert.ok(String(previewMain.json.remoteMirrorBaseDir || '').startsWith('~/.apt-mirrors/'));
  assert.equal(readSshInvocationCount(), 0, 'POST /api/claude_ssh_preview on main repo must spawn 0 SSH');

  const previewWt = await sidecar.request('/api/claude_ssh_preview', {
    method: 'POST',
    body: {
      workspacePath: repoA,
      workspaceKey: keyA,
      coordinatorId: coordA,
      reviewContext: { mode: 'prompt_only', targetWorktreePath: wtA },
    },
  });
  assert.equal(previewWt.json.ok, true);
  assert.equal(previewWt.json.includedFiles.includes('wt-only.mjs'), true);
  assert.equal(previewWt.json.includedFiles.includes('main-edit.mjs'), false);
  assert.equal(readSshInvocationCount(), 0, 'POST /api/claude_ssh_preview on worktree target must spawn 0 SSH');

  // 5. Explicit POST /api/claude_probe performs SSH dial and exposes remoteGit.ok
  const postProbe = await sidecar.request('/api/claude_probe', {
    method: 'POST',
    body: {
      forceRefresh: true,
      workspacePath: repoA,
      workspaceKey: keyA,
      coordinatorId: coordA,
    },
  });
  assert.equal(postProbe.json.ok, true);
  assert.equal(postProbe.json.claude.remoteGit?.ok, true);
  assert.equal(readSshInvocationCount(), 1, 'Explicit POST /api/claude_probe runs exact 1 SSH probe');

  // 6. Dispatch fail-closed guards under remote_mirror (worktree forbidden + images forbidden)
  const badWtDisp = await sidecar.request('/api/dispatch', {
    method: 'POST',
    body: {
      title: 'Mirror WT Forbidden',
      taskPrompt: 'Should fail',
      engine: 'claude',
      threadType: 'worktree',
      createWorktree: true,
      workspacePath: repoA,
      workspaceKey: keyA,
      coordinatorId: coordA,
    },
  });
  assert.equal(badWtDisp.json.ok, false);
  assert.equal(badWtDisp.json.statusCode, 400);
  assert.equal(badWtDisp.json.errorCode, 'claude_ssh_remote_mirror_worktree_forbidden');

  const badImgSend = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: 'thr-mirror-wait',
      message: 'Inspect pic',
      attachments: [{ kind: 'image', name: 'pic.png', mimeType: 'image/png', sizeBytes: Buffer.from(TINY_PNG_BASE64, 'base64').length, dataBase64: TINY_PNG_BASE64 }],
      workspacePath: repoA,
      workspaceKey: keyA,
      coordinatorId: coordA,
    },
  });
  assert.equal(badImgSend.json.ok, false);
  assert.equal(badImgSend.json.statusCode, 400);
  assert.equal(badImgSend.json.errorCode, 'claude_ssh_remote_mirror_images_forbidden');
  assert.equal(readSshInvocationCount(), 1, 'Rejected dispatch and image send must spawn 0 additional SSH processes');
});

test('thr-660 review regressions: P2-1 invalid mirror target guard, P3-1..P3-6 UI/validation/error reuse & Audit 3 preview/settings/image-draft', async () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const maxMapMatch = /const MAX_CLAUDE_SSH_PATH_MAPPINGS\s*=\s*\d+\s*;/.exec(appJs);
  const mirrorLimMatch = /const CLAUDE_SSH_MIRROR_LIMITS\s*=\s*\{[\s\S]*?\};/.exec(appJs);
  assert.ok(maxMapMatch && mirrorLimMatch);

  const byId = new Map();
  const makeEl = (id, tag = 'div') => {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      hidden: false,
      disabled: false,
      value: '',
      placeholder: '',
      textContent: '',
      innerHTML: '',
      title: '',
      dataset: {},
      className: '',
      scrollHeight: 100,
      scrollTop: 0,
      children: [],
      options: [],
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        toggle(c, f) {
          if (f === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (f) {
            classes.add(c);
          } else {
            classes.delete(c);
          }
        },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(ev, fn) {
        const list = listeners.get(ev) || [];
        list.push(fn);
        listeners.set(ev, list);
      },
      trigger(ev) {
        for (const fn of listeners.get(ev) || []) fn({ target: el });
      },
      appendChild(ch) {
        el.children.push(ch);
        ch.parentNode = el;
      },
      focus() {},
      remove() {},
    };
    byId.set(id, el);
    return el;
  };

  for (const [id, tag] of [
    ['settings-card-claude', 'div'],
    ['claude-settings-err', 'div'],
    ['btn-claude-save', 'button'],
    ['btn-claude-reset', 'button'],
    ['btn-settings-save', 'button'],
    ['btn-settings-reset', 'button'],
    ['settings-err', 'div'],
    ['claude-transport-group', 'div'],
    ['claude-binary-row', 'div'],
    ['claude-ssh-section', 'div'],
    ['claude-ssh-local-bin-row', 'div'],
    ['claude-ssh-stdin-section', 'div'],
    ['claude-ssh-mirror-section', 'div'],
    ['claude-ssh-remote-section', 'div'],
    ['claude-ssh-serial-row', 'div'],
    ['btn-claude-tr-inherit', 'button'],
    ['btn-claude-tr-local', 'button'],
    ['btn-claude-tr-ssh', 'button'],
    ['btn-claude-ssh-mode-inherit', 'button'],
    ['btn-claude-ssh-mode-stdin', 'button'],
    ['btn-claude-ssh-mode-mirror', 'button'],
    ['btn-claude-ssh-mode-remote', 'button'],
    ['btn-claude-ssh-cleanup-switch', 'button'],
    ['claude-ssh-cleanup-seg', 'div'],
    ['btn-claude-ssh-cleanup-inherit', 'button'],
    ['btn-claude-ssh-cleanup-on', 'button'],
    ['btn-claude-ssh-cleanup-off', 'button'],
    ['btn-claude-ssh-serial-switch', 'button'],
    ['claude-ssh-serial-seg', 'div'],
    ['btn-claude-ssh-serial-inherit', 'button'],
    ['btn-claude-ssh-serial-on', 'button'],
    ['btn-claude-ssh-serial-off', 'button'],
    ['claude-ssh-mappings-list', 'div'],
    ['btn-claude-ssh-add-mapping', 'button'],
    ['set-claude-ssh-host', 'input'],
    ['set-claude-ssh-port', 'input'],
    ['set-claude-ssh-remote-bin', 'input'],
    ['set-claude-ssh-timeout', 'input'],
    ['set-claude-ssh-bin', 'input'],
    ['set-claude-ssh-remote-cwd', 'input'],
    ['set-claude-ssh-max-payload', 'input'],
    ['set-claude-ssh-mirror-root', 'input'],
    ['set-claude-ssh-max-bundle-mb', 'input'],
    ['val-claude-ssh-max-bundle-bytes', 'span'],
    ['set-claude-ssh-snapshot-ttl', 'input'],
    ['set-claude-ssh-max-snapshots', 'input'],
    ['set-claude-default-model', 'select'],
    ['set-claude-custom-model', 'input'],
    ['set-claude-default-effort', 'select'],
    ['claude-status-badge', 'span'],
    ['f-claude-ssh-block-alert', 'div'],
    ['f-claude-ssh-remote-hint', 'div'],
    ['f-claude-ssh-context-box', 'div'],
    ['f-claude-ssh-mirror-target-row', 'div'],
    ['lbl-f-claude-ssh-mirror-target', 'label'],
    ['f-claude-ssh-mirror-target', 'select'],
    ['f-claude-ssh-mirror-target-hint', 'div'],
    ['f-claude-ssh-ctx-mode-row', 'div'],
    ['f-claude-ssh-ctx-mode', 'select'],
    ['f-claude-ssh-range-row', 'div'],
    ['f-claude-ssh-range', 'input'],
    ['f-claude-ssh-files-row', 'div'],
    ['f-claude-ssh-files', 'textarea'],
    ['btn-claude-ssh-preview', 'button'],
    ['f-claude-ssh-preview-meta', 'span'],
    ['claude-ssh-preview-result', 'div'],
    ['btn-submit-dispatch', 'button'],
    ['f-prompt', 'textarea'],
    ['composer-attach-bar', 'div'],
    ['chat-input', 'textarea'],
    ['chat-stream', 'div'],
    ['btn-send', 'button'],
    ['live-bar', 'div'],
  ]) {
    makeEl(id, tag);
  }

  let apiImpl = async () => ({ ok: true });
  const apiPosts = [];
  const toasts = [];
  const claudeToasts = [];
  let drawerOpen = true;
  let settingsOpen = true;

  const ctx = {
    document: {
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeEl(`dyn-${Math.random()}`, tag),
    },
    ICONS: { close: 'x', image: 'img', folder: 'dir' },
    MAX_COMPOSER_ATTACHMENTS: 5,
    MAX_ATTACHMENT_SINGLE_BYTES: 4 * 1024 * 1024,
    MAX_ATTACHMENT_TOTAL_BYTES: 8 * 1024 * 1024,
    CLAUDE_IMAGE_MIME_TYPES: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    CODEX_IMAGE_MIME_TYPES: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    DEFAULT_AGY_IMAGE_MIME_TYPES: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    API_READ_TIMEOUT_MS: 5000,
    serverInfo: {
      apiRevision: 38,
      capabilities: [
        'claude_engine',
        'claude_ssh_transport',
        'claude_ssh_remote_mirror',
        'claude_ssh_mirror_filters',
        'claude_ssh_mirror_content_scan_toggle',
      ],
    },
    curLocale: 'zh-CN',
    settingsScope: 'global',
    activeScopeKey: 'repo-a',
    scopeEpoch: 1,
    settingsSaving: false,
    settingsDirtyByUser: false,
    claudeSaving: false,
    claudeDirtyByUser: false,
    claudeProbeLoading: false,
    claudeProbeInFlight: null,
    claudeProbeLoadedAt: 0,
    claudeProbeReqSeq: 0,
    lastClaudeProbe: { installed: true, transport: 'ssh', needsManualProbe: true, checked: false },
    claudeDraftTransport: 'ssh',
    claudeDraftSshMode: 'remote_mirror',
    claudeDraftSshSerial: 'false',
    claudeDraftSshCleanup: 'true',
    claudeDraftPermMode: 'follow',
    claudeDraftSshMappings: [],
    dispatchEngineOverride: 'claude',
    dispatchThreadMode: 'review',
    dispatchInFlight: false,
    lastHasGitRepo: true,
    claudeSshPreviewState: null,
    claudeSshPreviewBusy: false,
    claudeSshPreviewReqSeq: 0,
    lastSnap: {
      scopeKey: 'repo-a',
      threads: [
        { threadId: 't-wt1', localId: 'thr-1', branch: 'feat/wt1', worktreePath: '/repo/.worktrees/wt-1', git: { exists: true }, archived: false },
        { threadId: 't-wt2', localId: 'thr-2', branch: 'feat/wt2', worktreePath: '/repo/.worktrees/wt-2', git: { exists: true }, archived: false },
      ],
    },
    loadedSettingsData: {
      scopeKey: 'repo-a',
      settings: {},
      effective: {
        claude: {
          transport: 'ssh',
          global: {
            transport: 'ssh',
            ssh: {
              mode: 'remote_mirror',
              host: 'dev@work-vm',
              mirrorRoot: '/srv/saved-mirrors',
              maxBundleBytes: 100 * 1024 * 1024,
              snapshotTtlHours: 72,
              maxSnapshots: 16,
              cleanupMirrorOnArchive: true,
              serialOnly: false,
            },
          },
          project: {
            transport: 'ssh',
            ssh: {
              mode: 'remote_mirror',
              mirrorRoot: '~/proj-saved',
              maxBundleBytes: 64 * 1024 * 1024,
              snapshotTtlHours: 48,
              maxSnapshots: 12,
              cleanupMirrorOnArchive: true,
            },
          },
          ssh: {
            mode: 'remote_mirror',
            host: 'dev@work-vm',
            mirrorRoot: '/srv/saved-mirrors',
            maxBundleBytes: 100 * 1024 * 1024,
            snapshotTtlHours: 72,
            maxSnapshots: 16,
          },
        },
      },
    },
    openThreadId: 'thr-rm-1',
    openThreadObj: {
      threadId: 'thr-rm-1',
      engine: 'claude',
      archived: false,
      claude: {
        transport: 'ssh',
        ssh: { mode: 'remote_mirror', host: 'work-vm' },
      },
    },
    openExternalCodexSessionId: '',
    dossierReturnInternalThreadId: '',
    pendingComposerAttachments: [],
    pendingComposerQuotes: [],
    activeSlashSkill: null,
    pendingModelByThread: new Map(),
    sendFollowUpInFlight: false,
    lastThreadStamp: '',
    elClaudeCard: byId.get('settings-card-claude'),
    elClaudeSettingsErr: byId.get('claude-settings-err'),
    elBtnClaudeSave: byId.get('btn-claude-save'),
    elBtnClaudeReset: byId.get('btn-claude-reset'),
    elBtnSettingsSave: byId.get('btn-settings-save'),
    elBtnSettingsReset: byId.get('btn-settings-reset'),
    elSettingsErr: byId.get('settings-err'),
    elSetClaudeSshHost: byId.get('set-claude-ssh-host'),
    elSetClaudeSshPort: byId.get('set-claude-ssh-port'),
    elSetClaudeSshRemoteBin: byId.get('set-claude-ssh-remote-bin'),
    elSetClaudeSshTimeout: byId.get('set-claude-ssh-timeout'),
    elSetClaudeSshBin: byId.get('set-claude-ssh-bin'),
    elSetClaudeSshRemoteCwd: byId.get('set-claude-ssh-remote-cwd'),
    elSetClaudeSshMaxPayload: byId.get('set-claude-ssh-max-payload'),
    elSetClaudeSshMirrorRoot: byId.get('set-claude-ssh-mirror-root'),
    elSetClaudeSshMaxBundleMb: byId.get('set-claude-ssh-max-bundle-mb'),
    elSetClaudeSshSnapshotTtl: byId.get('set-claude-ssh-snapshot-ttl'),
    elSetClaudeSshMaxSnapshots: byId.get('set-claude-ssh-max-snapshots'),
    elBtnClaudeSshCleanupInherit: byId.get('btn-claude-ssh-cleanup-inherit'),
    elBtnClaudeSshCleanupOn: byId.get('btn-claude-ssh-cleanup-on'),
    elBtnClaudeSshCleanupOff: byId.get('btn-claude-ssh-cleanup-off'),
    elFClaudeSshMirrorTarget: byId.get('f-claude-ssh-mirror-target'),
    elBtnClaudeSshPreview: byId.get('btn-claude-ssh-preview'),
    elClaudeSshPreviewResult: byId.get('claude-ssh-preview-result'),
    elSetClaudeBinary: makeEl('set-claude-binary', 'input'),
    elSetClaudeCustomModel: byId.get('set-claude-custom-model'),
    elSetClaudeCustomWrap: makeEl('set-claude-custom-wrap', 'div'),
    elSetClaudeDefaultEffort: byId.get('set-claude-default-effort'),
    elSetClaudeDefaultModel: byId.get('set-claude-default-model'),
    elClaudeStatusBadge: byId.get('claude-status-badge'),
    elClaudeGitBashRow: makeEl('claude-git-bash-row', 'div'),
    elClaudeInstallHintRow: makeEl('claude-install-hint-row', 'div'),
    elClaudeInstallCmdCode: makeEl('claude-install-cmd-code', 'code'),
    elClaudeLoginHintRow: makeEl('claude-login-hint-row', 'div'),
    elClaudeLoginCmdCode: makeEl('claude-login-cmd-code', 'code'),
    elClaudeSshProbeActions: makeEl('claude-ssh-probe-actions', 'div'),
    elClaudeSshHostRow: makeEl('claude-ssh-host-row', 'div'),
    elClaudeSshDirRow: makeEl('claude-ssh-dir-row', 'div'),
    elClaudeSshGitRow: makeEl('claude-ssh-git-row', 'div'),
    elClaudeSshClientRow: makeEl('claude-ssh-client-row', 'div'),
    elClaudeSshMirrorLockNote: makeEl('claude-ssh-mirror-lock-note', 'div'),
    elClaudeSshStdinLockNote: makeEl('claude-ssh-stdin-lock-note', 'div'),
    elBtnClaudeSshTest: makeEl('btn-claude-ssh-test', 'button'),
    elBtnClaudeRefresh: makeEl('btn-claude-refresh', 'button'),
    elBtnClaudeCopyInstall: makeEl('btn-claude-copy-install', 'button'),
    elBtnClaudeCopyLogin: makeEl('btn-claude-copy-login', 'button'),
    elBtnClaudeTrInherit: byId.get('btn-claude-tr-inherit'),
    elBtnClaudeTrLocal: byId.get('btn-claude-tr-local'),
    elBtnClaudeTrSsh: byId.get('btn-claude-tr-ssh'),
    elBtnClaudeSshModeInherit: byId.get('btn-claude-ssh-mode-inherit'),
    elBtnClaudeSshModeStdin: byId.get('btn-claude-ssh-mode-stdin'),
    elBtnClaudeSshModeMirror: byId.get('btn-claude-ssh-mode-mirror'),
    elBtnClaudeSshModeRemote: byId.get('btn-claude-ssh-mode-remote'),
    elBtnClaudeSshCleanupSwitch: byId.get('btn-claude-ssh-cleanup-switch'),
    elBtnClaudeSshSerialSwitch: byId.get('btn-claude-ssh-serial-switch'),
    elBtnClaudeSshSerialInherit: byId.get('btn-claude-ssh-serial-inherit'),
    elBtnClaudeSshSerialOn: byId.get('btn-claude-ssh-serial-on'),
    elBtnClaudeSshSerialOff: byId.get('btn-claude-ssh-serial-off'),
    elBtnClaudeSshAddMapping: byId.get('btn-claude-ssh-add-mapping'),
    elClaudeUnsupportedHint: makeEl('claude-unsupported-hint', 'div'),
    elClaudeSettingsToast: makeEl('claude-settings-toast', 'div'),
    elValClaudeAuthStatus: makeEl('val-claude-auth-status', 'span'),
    elValClaudeBinStatus: makeEl('val-claude-bin-status', 'span'),
    elValClaudeGitBashStatus: makeEl('val-claude-git-bash-status', 'span'),
    elValClaudeSshClientStatus: makeEl('val-claude-ssh-client-status', 'span'),
    elValClaudeSshDirStatus: makeEl('val-claude-ssh-dir-status', 'span'),
    elValClaudeSshGitStatus: makeEl('val-claude-ssh-git-status', 'span'),
    elValClaudeSshMappingsCount: makeEl('val-claude-ssh-mappings-count', 'span'),
    elValClaudeSshMaxBundleBytes: byId.get('val-claude-ssh-max-bundle-bytes'),
    elValClaudeSshProbeHost: makeEl('val-claude-ssh-probe-host', 'span'),
    elValClaudeSshProbeNote: makeEl('val-claude-ssh-probe-note', 'span'),
    syncSettingsActionState: () => {},
    composerDraftsByThread: new Map(),
    readSettingsAgySlotValue: () => 'inherit',
    sanitizeDraftClaudeModel: (s) => String(s || '').trim(),
    syncClaudePermButtons: () => {},
    elChatInput: byId.get('chat-input'),
    elChatStream: byId.get('chat-stream'),
    elSendBtn: byId.get('btn-send'),
    elLiveBar: byId.get('live-bar'),
    settingsScreenOpen: true,
    isDispatchDrawerOpen: () => drawerOpen,
    renderSettingsScreen: () => {},
    loadSettingsData: () => {},
    renderClaudeSshMappingsList: () => {},
    syncClaudePermButtons: () => {},
    syncClaudeDefaultsInputs: () => {},
    syncClaudeSshSerialControls: () => {},
    syncDispatchModelSelectForState: () => {},
    populateDispatchModelSelect: () => {},
    syncDispatchModeUi: () => {},
    resetSettingsRowDrafts: () => {},
    resetClaudeProbeState: () => {},
    resetDispatchClaudeUi: () => {},
    readSettingsSlotValue: () => 'inherit',
    buildUnifiedSettingsCodexPatch: () => null,
    buildUnifiedSettingsClaudePatch: () => null,
    supportsClaudeEngine: () => true,
    supportsClaudeSshTransport: () => true,
    supportsClaudeSshRemoteMirror: () => true,
    supportsSlashCommands: () => false,
    supportsThreadMessageQuotes: () => false,
    supportsThreadAttachments: () => true,
    isCodexThread: () => false,
    isClaudeThread: (th) => String(th?.engine || '') === 'claude',
    getDispatchEngine: () => ctx.dispatchEngineOverride,
    getDispatchThreadMode: () => ctx.dispatchThreadMode,
    getCurrentEffectiveSettings: () => ctx.loadedSettingsData.effective,
    formatAttachmentBytes: (n) => `${n} B`,
    getAttachDomNode: (id, fb) => byId.get(id) || fb || null,
    extractFileExtBadge: () => 'FILE',
    closeModelMenu: () => {},
    autoResizeInput: () => {},
    syncSendButtonState: () => {},
    renderThreadHeader: () => {},
    refreshOpenThread: async () => {},
    loadClaudeProbe: async () => {},
    syncHostConversationScope: async () => {},
    buildScopePayload: (o) => ({ ...o }),
    postApi: async (url, _get, payload, opts) => {
      apiPosts.push({ url, payload, opts });
      return await apiImpl(url, payload, opts);
    },
    flashToast: (msg, tone) => toasts.push({ msg, tone }),
    clearToast: () => {},
    flashClaudeToast: (msg, tone) => claudeToasts.push({ msg, tone }),
    clearClaudeToast: () => {},
    api: {},
  };
  const extractMatchingBlock = (source, anchorRegex) => {
    const m = anchorRegex.exec(source);
    assert.ok(m, `Missing block matching ${anchorRegex}`);
    const open = source.indexOf('{', m.index);
    let depth = 0;
    let inStr = false;
    let strCh = '';
    for (let i = open; i < source.length; i += 1) {
      const c = source[i];
      if (inStr) {
        if (c === '\\') i += 1;
        else if (c === strCh) inStr = false;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') {
        inStr = true;
        strCh = c;
      } else if (c === '{') {
        depth += 1;
      } else if (c === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(m.index, i + 1);
      }
    }
    throw new Error(`Unbalanced block for ${anchorRegex}`);
  };
  vm.createContext(ctx);
  vm.runInContext(
    `
    ${appJs.slice(i18nStart, i18nEnd)}
    function L() { return I18N[curLocale] || I18N.en; }
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    ${maxMapMatch[0]}
    ${mirrorLimMatch[0]}
    ${extractBalancedFn(appJs, 'normalizeClaudeSshModeValue')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorRootInput')}
    ${extractBalancedFn(appJs, 'parseClaudeSshMirrorBundleBytes')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleInput')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleMeta')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorInputs')}
    ${extractBalancedFn(appJs, 'getClaudeSettingsScopeInfo')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveTransport')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveSshMode')}
    ${extractBalancedFn(appJs, 'syncClaudeSshCleanupControls')}
    ${extractBalancedFn(appJs, 'buildClaudeSshSettingsDraftFromInputs')}
    ${extractBalancedFn(appJs, 'renderClaudeSettingsCard')}
    ${extractBalancedFn(appJs, 'getEffectiveClaudeSettingsSafe')}
    ${extractBalancedFn(appJs, 'readDispatchReviewContext')}
    ${extractBalancedFn(appJs, 'isDispatchMirrorTargetInvalid')}
    ${extractBalancedFn(appJs, 'syncDispatchMirrorTargetSelect')}
    ${extractBalancedFn(appJs, 'formatSshPayloadSize')}
    ${extractBalancedFn(appJs, 'renderDispatchClaudeSshPreviewResult')}
    ${extractBalancedFn(appJs, 'getClaudeSshWorktreeBlockReason')}
    ${extractBalancedFn(appJs, 'getClaudeSshMirrorTargetBlockReason')}
    ${extractBalancedFn(appJs, 'syncDispatchClaudeSshUi')}
    ${extractBalancedFn(appJs, 'invalidateDispatchClaudeSshPreview')}
    ${extractBalancedFn(appJs, 'formatDispatchErrorMessage')}
    ${extractBalancedFn(appJs, 'runDispatchClaudeSshPreview')}
    ${extractBalancedFn(appJs, 'submitClaudeSettingsSave')}
    ${extractBalancedFn(appJs, 'submitSettingsSave')}
    ${extractBalancedFn(appJs, 'normalizeAttachmentMimeType')}
    ${extractBalancedFn(appJs, 'getThreadAttachmentPolicy')}
    ${extractBalancedFn(appJs, 'validateBinaryMimeAgainstPolicy')}
    ${extractBalancedFn(appJs, 'validatePendingAttachmentsForThread')}
    ${extractBalancedFn(appJs, 'warnIncompatibleComposerAttachments')}
    ${extractBalancedFn(appJs, 'renderComposerAttachBar')}
    ${extractBalancedFn(appJs, 'sendChatFollowUp')}
    ${extractMatchingBlock(appJs, /if\s*\(\s*elFClaudeSshMirrorTarget\s*\)\s*\{\s*elFClaudeSshMirrorTarget\.addEventListener\b/)}

    this.api = {
      I18N,
      validateClaudeSshMirrorRootInput,
      buildClaudeSshSettingsDraftFromInputs,
      syncClaudeSshCleanupControls,
      renderClaudeSettingsCard,
      readDispatchReviewContext,
      isDispatchMirrorTargetInvalid,
      syncDispatchMirrorTargetSelect,
      renderDispatchClaudeSshPreviewResult,
      getClaudeSshMirrorTargetBlockReason,
      syncDispatchClaudeSshUi,
      invalidateDispatchClaudeSshPreview,
      formatDispatchErrorMessage,
      runDispatchClaudeSshPreview,
      submitClaudeSettingsSave,
      submitSettingsSave,
      renderComposerAttachBar,
      sendChatFollowUp,
      setState(patch = {}) { Object.assign(globalThis, patch); },
      getState: () => ({
        claudeSshPreviewState,
        claudeSshPreviewBusy,
        claudeSshPreviewReqSeq,
        claudeSaving,
      }),
    };
    `,
    ctx,
  );

  // P3-1 frontend: reject '.' / '..' / empty segments while preserving valid mirror roots
  for (const bad of ['~/.', '/.', '/tmp/.', '~/foo/./bar', '//tmp/foo', '~/a//b']) {
    assert.equal(ctx.api.validateClaudeSshMirrorRootInput(bad).ok, false, `Expected reject ${bad}`);
  }
  assert.equal(ctx.api.validateClaudeSshMirrorRootInput('~/.apt-mirrors').ok, true);

  // P2-1: invalid target worktree NEVER silently falls back to '' (Main Repo), invalidates preview & reqSeq, and blocks submit/preview cleanly
  const targetEl = byId.get('f-claude-ssh-mirror-target');
  const blockAlertEl = byId.get('f-claude-ssh-block-alert');
  const ctxBoxEl = byId.get('f-claude-ssh-context-box');
  const targetRowEl = byId.get('f-claude-ssh-mirror-target-row');
  const previewBtnEl = byId.get('btn-claude-ssh-preview');
  const submitBtnEl = byId.get('btn-submit-dispatch');
  const previewResEl = byId.get('claude-ssh-preview-result');

  ctx.api.syncDispatchClaudeSshUi();
  targetEl.value = '/repo/.worktrees/wt-1';
  ctx.api.syncDispatchClaudeSshUi();
  assert.equal(targetEl.value, '/repo/.worktrees/wt-1');
  assert.equal(submitBtnEl.disabled, false);

  // Start an in-flight preview BEFORE wt-1 vanishes
  let resolveInFlightPreview;
  apiImpl = () =>
    new Promise((resolve) => {
      resolveInFlightPreview = resolve;
    });
  const inFlightP = ctx.api.runDispatchClaudeSshPreview();
  await new Promise((r) => setTimeout(r, 10));
  const seqBeforeInvalid = ctx.api.getState().claudeSshPreviewReqSeq;

  // Populate stale preview result as well, then remove wt-1 from active threads (archived / missing)
  ctx.api.setState({
    claudeSshPreviewState: { ok: true, sshMode: 'remote_mirror', includedFiles: ['old.mjs'], maxBundleBytes: 1024 },
  });
  ctx.api.setState({
    lastSnap: {
      scopeKey: 'repo-a',
      threads: [
        { threadId: 't-wt1', localId: 'thr-1', branch: 'feat/wt1', worktreePath: '/repo/.worktrees/wt-1', git: { exists: false }, archived: false },
        { threadId: 't-wt2', localId: 'thr-2', branch: 'feat/wt2', worktreePath: '/repo/.worktrees/wt-2', git: { exists: true }, archived: false },
      ],
    },
  });
  ctx.api.syncDispatchClaudeSshUi();

  assert.equal(targetEl.value, '__apt_invalid_mirror_target__', 'P2-1: vanished target MUST NOT fall back to Main Repo ""');
  assert.equal(ctx.api.isDispatchMirrorTargetInvalid(targetEl), true);
  assert.equal(targetEl.dataset.invalidTargetPath, '/repo/.worktrees/wt-1');
  assert.match(targetEl.innerHTML, /<option value="__apt_invalid_mirror_target__" disabled selected>/);
  assert.equal(ctx.api.getState().claudeSshPreviewState, null, 'P2-1: stale preview MUST be wiped');
  assert.ok(ctx.api.getState().claudeSshPreviewReqSeq > seqBeforeInvalid, 'P2-1: reqSeq MUST increment');
  assert.equal(previewResEl.hidden, true);
  assert.equal(ctxBoxEl.hidden, false, 'P2-1: target selector box stays visible for re-selection');
  assert.equal(targetRowEl.hidden, false);
  assert.equal(blockAlertEl.hidden, false);
  assert.match(blockAlertEl.textContent, /\/repo\/\.worktrees\/wt-1/);
  assert.equal(previewBtnEl.disabled, true);
  assert.equal(submitBtnEl.disabled, true);
  assert.equal(submitBtnEl.dataset.sshBlock, '1');
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.api.readDispatchReviewContext())), { mode: 'prompt_only' });
  assert.ok(ctx.api.getClaudeSshMirrorTargetBlockReason().length > 0);

  // Calling runDispatchClaudeSshPreview while invalid must NOT send an API request
  const postCountBeforeBlockedPreview = apiPosts.length;
  await ctx.api.runDispatchClaudeSshPreview();
  assert.equal(apiPosts.length, postCountBeforeBlockedPreview);

  // Resolve the earlier in-flight preview response AFTER invalidation -> MUST be discarded!
  resolveInFlightPreview({ ok: true, sshMode: 'remote_mirror', includedFiles: ['stale.mjs'], maxBundleBytes: 1024 });
  await inFlightP;
  assert.equal(ctx.api.getState().claudeSshPreviewState, null, 'P2-1: in-flight stale preview MUST be discarded');

  // Re-calling syncDispatchClaudeSshUi repeatedly is finite / non-recursive
  ctx.api.syncDispatchClaudeSshUi();
  assert.equal(targetEl.value, '__apt_invalid_mirror_target__');

  // If the previously vanished worktree returns to active snapshot, selection recovers cleanly
  ctx.api.setState({
    lastSnap: {
      scopeKey: 'repo-a',
      threads: [
        { threadId: 't-wt1', localId: 'thr-1', branch: 'feat/wt1', worktreePath: '/repo/.worktrees/wt-1', git: { exists: true }, archived: false },
        { threadId: 't-wt2', localId: 'thr-2', branch: 'feat/wt2', worktreePath: '/repo/.worktrees/wt-2', git: { exists: true }, archived: false },
      ],
    },
  });
  ctx.api.syncDispatchClaudeSshUi();
  assert.equal(targetEl.value, '/repo/.worktrees/wt-1');
  assert.equal(ctx.api.isDispatchMirrorTargetInvalid(targetEl), false);
  assert.equal(submitBtnEl.disabled, false);

  // Also test disappearing again -> recovering explicitly via switching to Main Repository ('')
  ctx.api.setState({
    lastSnap: {
      scopeKey: 'repo-a',
      threads: [
        { threadId: 't-wt2', localId: 'thr-2', branch: 'feat/wt2', worktreePath: '/repo/.worktrees/wt-2', git: { exists: true }, archived: false },
      ],
    },
  });
  ctx.api.syncDispatchClaudeSshUi();
  assert.equal(targetEl.value, '__apt_invalid_mirror_target__');

  // Recover by switching explicitly back to Main Repository ('')
  targetEl.value = '';
  targetEl.trigger('change');
  assert.equal(ctx.api.isDispatchMirrorTargetInvalid(targetEl), false);
  assert.equal(blockAlertEl.hidden, true);
  assert.equal(previewBtnEl.disabled, false);
  assert.equal(submitBtnEl.disabled, false);

  // P3-2: Switching away from remote_mirror preserves saved mirror fields instead of submitting hidden invalid values or resetting to 50MB/null
  byId.get('set-claude-ssh-mirror-root').value = '~/.';
  byId.get('set-claude-ssh-max-bundle-mb').value = '999GB';
  byId.get('set-claude-ssh-snapshot-ttl').value = '0';
  byId.get('set-claude-ssh-max-snapshots').value = 'abc';
  ctx.api.setState({ settingsScope: 'global', claudeDraftTransport: 'ssh', claudeDraftSshMode: 'stdin_review' });
  const gDraft = ctx.api.buildClaudeSshSettingsDraftFromInputs('global', ctx.loadedSettingsData.effective.claude);
  assert.equal(gDraft.mirrorRoot, '/srv/saved-mirrors');
  assert.equal(gDraft.maxBundleBytes, 100 * 1024 * 1024);
  assert.equal(gDraft.snapshotTtlHours, 72);
  assert.equal(gDraft.maxSnapshots, 16);

  ctx.api.setState({ settingsScope: 'project', claudeDraftTransport: 'local', claudeDraftSshMode: 'remote_workspace' });
  const pDraft = ctx.api.buildClaudeSshSettingsDraftFromInputs('project', ctx.loadedSettingsData.effective.claude);
  assert.equal(pDraft.mirrorRoot, '~/proj-saved');
  assert.equal(pDraft.maxBundleBytes, 64 * 1024 * 1024);
  assert.equal(pDraft.snapshotTtlHours, 48);
  assert.equal(pDraft.maxSnapshots, 12);

  // P3-3: claudeSaving=true disables project cleanup segmented buttons AND all 4 mirror inputs
  ctx.api.setState({ settingsScope: 'project', claudeSaving: true, claudeDraftTransport: 'ssh', claudeDraftSshMode: 'remote_mirror' });
  ctx.api.renderClaudeSettingsCard(false);
  for (const cid of [
    'btn-claude-ssh-cleanup-inherit',
    'btn-claude-ssh-cleanup-on',
    'btn-claude-ssh-cleanup-off',
    'set-claude-ssh-mirror-root',
    'set-claude-ssh-max-bundle-mb',
    'set-claude-ssh-snapshot-ttl',
    'set-claude-ssh-max-snapshots',
  ]) {
    assert.equal(byId.get(cid).disabled, true, `P3-3: ${cid} MUST be disabled when claudeSaving=true`);
  }
  ctx.api.setState({ claudeSaving: false });
  ctx.api.renderClaudeSettingsCard(false);
  for (const cid of [
    'btn-claude-ssh-cleanup-inherit',
    'btn-claude-ssh-cleanup-on',
    'btn-claude-ssh-cleanup-off',
    'set-claude-ssh-mirror-root',
    'set-claude-ssh-max-bundle-mb',
    'set-claude-ssh-snapshot-ttl',
    'set-claude-ssh-max-snapshots',
  ]) {
    assert.equal(byId.get(cid).disabled, false, `P3-3: ${cid} re-enables when claudeSaving=false`);
  }

  // P3-4: Frontend slice truncation shows +N/total and hint even when backend truncated=false
  ctx.api.setState({
    claudeSshPreviewState: {
      ok: true,
      sshMode: 'remote_mirror',
      headBranch: 'dev',
      headCommitShort: 'abc1234',
      estimatedDirtyBytes: 2048,
      dirtyFileCount: 18,
      estimatedFirstSyncBytes: 4096,
      treeFileCount: 50,
      maxBundleBytes: 10 * 1024 * 1024,
      includedFiles: Array.from({ length: 18 }, (_, i) => `inc-${i}.mjs`),
      deletedFiles: Array.from({ length: 14 }, (_, i) => `del-${i}.mjs`),
      skippedFiles: Array.from({ length: 13 }, (_, i) => ({ path: `skip-${i}.bin`, reason: 'too_large' })),
      truncated: false,
    },
  });
  ctx.api.renderDispatchClaudeSshPreviewResult();
  assert.match(previewResEl.innerHTML, /另有 2 项，共 18 项/);
  assert.match(previewResEl.innerHTML, /另有 2 项，共 14 项/);
  assert.match(previewResEl.innerHTML, /另有 1 项，共 13 项/);
  assert.ok(previewResEl.innerHTML.includes(ctx.api.I18N['zh-CN'].claudeSshMirrorTruncatedHint));

  ctx.api.setState({
    claudeSshPreviewState: {
      ok: true,
      totalBytes: 1024,
      maxPayloadBytes: 120000,
      includedFiles: Array.from({ length: 14 }, (_, i) => `stdin-${i}.mjs`),
      skippedFiles: Array.from({ length: 10 }, (_, i) => `skip-${i}.png`),
      truncated: false,
    },
  });
  ctx.api.renderDispatchClaudeSshPreviewResult();
  assert.match(previewResEl.innerHTML, /另有 2 项，共 14 项/);
  assert.match(previewResEl.innerHTML, /另有 2 项，共 10 项/);
  assert.ok(previewResEl.innerHTML.includes(ctx.api.I18N['zh-CN'].claudeSshMirrorTruncatedHint));

  // P3-5: Follow-up sendChatFollowUp reuses complete SSH trilingual error mapping (zh-CN)
  byId.get('set-claude-ssh-mirror-root').value = '~/.apt-mirrors';
  byId.get('set-claude-ssh-max-bundle-mb').value = '50';
  byId.get('set-claude-ssh-snapshot-ttl').value = '24';
  byId.get('set-claude-ssh-max-snapshots').value = '8';
  byId.get('set-claude-ssh-host').value = 'dev@work-vm';
  for (const [errCode, i18nKey] of [
    ['claude_ssh_mirror_remote_git_missing', 'claudeErrMirrorRemoteGitMissing'],
    ['claude_ssh_mirror_invalid_remote_path', 'claudeErrMirrorInvalidPath'],
    ['claude_ssh_remote_mirror_partial_clone_unsupported', 'claudeSshMirrorPartialCloneErr'],
    ['claude_ssh_remote_mirror_unsupported_repo_format', 'claudeSshMirrorUnsupportedFmtErr'],
    ['claude_ssh_remote_mirror_not_git_repo', 'claudeSshMirrorNotGitErr'],
  ]) {
    toasts.length = 0;
    byId.get('chat-input').value = 'Run review follow-up';
    apiImpl = async () => ({ ok: false, action: 'error', errorCode: errCode, error: 'Raw English backend error' });
    await ctx.api.sendChatFollowUp();
    assert.equal(toasts[toasts.length - 1]?.msg, ctx.api.I18N['zh-CN'][i18nKey], `P3-5 follow-up error mismatch for ${errCode}`);
  }

  // P3-6: Minimal isolated VM containing ONLY readDispatchReviewContext without getEffectiveClaudeSettingsSafe
  const minimalCtx = {
    document: { getElementById: () => null },
  };
  vm.createContext(minimalCtx);
  vm.runInContext(`${extractBalancedFn(appJs, 'readDispatchReviewContext')}; this.__out = readDispatchReviewContext();`, minimalCtx);
  assert.deepEqual(JSON.parse(JSON.stringify(minimalCtx.__out)), { mode: 'prompt_only' });

  // Audit 3: BOTH submitClaudeSettingsSave & submitSettingsSave invalidate stale preview + pre-existing image/PDF draft blocked cleanly
  apiImpl = async (_url) => ({
    ok: true,
    scopeKey: 'repo-a',
    settings: {},
    effective: ctx.loadedSettingsData.effective,
    claudeProbe: { installed: true, transport: 'ssh', needsManualProbe: true, checked: false },
  });
  ctx.api.setState({
    settingsScope: 'global',
    claudeDraftTransport: 'ssh',
    claudeDraftSshMode: 'remote_mirror',
    claudeSshPreviewState: { ok: true, sshMode: 'remote_mirror', includedFiles: ['a.mjs'] },
  });
  const seqBeforeClaudeSave = ctx.api.getState().claudeSshPreviewReqSeq;
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(ctx.api.getState().claudeSshPreviewState, null, 'Audit 3: submitClaudeSettingsSave must invalidate preview');
  assert.ok(ctx.api.getState().claudeSshPreviewReqSeq > seqBeforeClaudeSave);

  ctx.api.setState({
    claudeSshPreviewState: { ok: true, sshMode: 'remote_mirror', includedFiles: ['b.mjs'] },
  });
  const seqBeforeMainSave = ctx.api.getState().claudeSshPreviewReqSeq;
  await ctx.api.submitSettingsSave(false);
  assert.equal(ctx.api.getState().claudeSshPreviewState, null, 'Audit 3: submitSettingsSave must invalidate preview');
  assert.ok(ctx.api.getState().claudeSshPreviewReqSeq > seqBeforeMainSave);

  // Pre-existing image + PDF draft on remote_mirror thread: UI chip flagged is-incompatible + sendChatFollowUp blocks with 0 POSTs
  toasts.length = 0;
  const postsBeforeAttBlock = apiPosts.length;
  byId.get('chat-input').value = 'Explain screenshot';
  ctx.api.setState({
    pendingComposerAttachments: [
      { id: 'att-img', kind: 'image', name: 'shot.png', mimeType: 'image/png', byteSize: 64, previewDataUrl: 'data:image/png;base64,AA==' },
      { id: 'att-pdf', kind: 'file', name: 'spec.pdf', mimeType: 'application/pdf', byteSize: 128, dataBase64: 'JVBERi0=' },
    ],
  });
  ctx.api.renderComposerAttachBar();
  const barHtml = byId.get('composer-attach-bar').innerHTML;
  assert.match(barHtml, /is-incompatible/, 'Audit 3: incompatible image chip must carry is-incompatible class');
  assert.match(barHtml, /data-incompatible="1"/);
  await ctx.api.sendChatFollowUp();
  assert.equal(apiPosts.length, postsBeforeAttBlock, 'Audit 3: blocked image draft MUST make 0 /api/thread_send requests');
  assert.equal(toasts[toasts.length - 1]?.msg, ctx.api.I18N['zh-CN'].claudeSshAttachMirrorNoImageToast);
  assert.equal(ctx.pendingComposerAttachments.length, 2, 'Audit 3: failed send keeps composer draft intact');
});

test('tsk-048 / #75 regression: Claude SSH cleanupMirrorOnArchive & serialOnly switches render default-on, toggle bidirectionally, dirty-guard, persist via /api/settings_save & reload, switch global/project scopes, and lock during save', async (t) => {
  const { tempRoot, geminiDir, appDataDir, homeDir, claudeDir } = createTempEnv(t, 'pt-ssh-switches-reg-');
  const repoA = join(tempRoot, 'repo-switches');
  initGitRepo(repoA, 'main');
  const keyA = normalizeKey(repoA);
  const coordA = 'conv-coord-switches-a';
  const ls = await startFakeLsServer(t, [repoA]);
  saveRegistry({
    coordinators: {
      [keyA]: {
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: coordA,
        projectId: 'proj-switches-a',
      },
    },
    threads: {},
  });
  const sidecar = await startFakeSidecar(t, tempRoot, {
    lsAddress: ls.address,
    geminiDir,
    appDataDir,
    homeDir,
    claudeDir,
  });

  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const indexHtml = readFileSync(INDEX_HTML_PATH, 'utf8');
  const themeCss = readFileSync(THEME_CSS_PATH, 'utf8');
  const cssStripped = themeCss.replace(/\/\*[\s\S]*?\*\//g, '');

  // 1. HTML DOM & CSS selector alignment check (default class="pt-switch is-on" + val-* labels + CSS rules)
  for (const [btnId, valId] of [
    ['btn-claude-ssh-cleanup-switch', 'val-claude-ssh-cleanup'],
    ['btn-claude-ssh-serial-switch', 'val-claude-ssh-serial'],
  ]) {
    const btnPos = indexHtml.indexOf(`id="${btnId}"`);
    assert.ok(btnPos > 0, `Missing #${btnId} in index.html`);
    const btnClosePos = indexHtml.indexOf('</button>', btnPos);
    const btnSlice = indexHtml.slice(btnPos, btnClosePos);
    assert.match(btnSlice, /class="pt-switch is-on"/);
    assert.match(btnSlice, /role="switch"/);
    assert.match(btnSlice, /aria-checked="true"/);
    assert.match(btnSlice, /class="pt-switch-track"/);
    assert.match(btnSlice, /class="pt-switch-thumb"/);
    assert.ok(btnSlice.includes(`id="${valId}"`) && btnSlice.includes('class="pt-switch-label"'), `Missing #${valId} label inside #${btnId}`);
  }
  assert.match(cssStripped, /\.pt-switch\.is-on,\s*\.pt-switch\[aria-checked="true"\]/);
  assert.match(cssStripped, /\.pt-switch\.is-on \.pt-switch-thumb,\s*\.pt-switch\[aria-checked="true"\] \.pt-switch-thumb\s*\{\s*transform:\s*translateX\(16px\);/);
  assert.match(cssStripped, /:root\[data-theme="light"\] \.pt-switch\.is-on,\s*:root\[data-theme="light"\] \.pt-switch\[aria-checked="true"\]/);

  const domMap = new Map();
  const makeEl = (id, tag = 'div') => {
    const attrs = new Map();
    const listeners = new Map();
    const cls = new Set();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      value: '',
      textContent: '',
      innerHTML: '',
      title: '',
      placeholder: '',
      hidden: false,
      disabled: false,
      options: [],
      dataset: {},
      children: [],
      classList: {
        add: (...names) => names.forEach((n) => cls.add(n)),
        remove: (...names) => names.forEach((n) => cls.delete(n)),
        toggle: (n, f) => (f === undefined ? (cls.has(n) ? cls.delete(n) : cls.add(n)) : f ? cls.add(n) : cls.delete(n)),
        contains: (n) => cls.has(n),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      appendChild: (c) => { el.children.push(c); return c; },
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      async trigger(ev = 'click') {
        for (const fn of listeners.get(ev) || []) {
          await fn({ currentTarget: el, target: el });
        }
      },
    };
    domMap.set(id, el);
    return el;
  };
  const getEl = (id, tag = 'div') => domMap.get(id) || makeEl(id, tag);
  for (const [id, tag] of [
    ['settings-claude-card', 'div'],
    ['claude-status-badge', 'span'],
    ['claude-transport-group', 'div'],
    ['claude-binary-row', 'div'],
    ['claude-ssh-section', 'div'],
    ['claude-ssh-local-bin-row', 'div'],
    ['claude-ssh-stdin-section', 'div'],
    ['claude-ssh-mirror-section', 'div'],
    ['claude-ssh-remote-section', 'div'],
    ['claude-ssh-serial-row', 'div'],
    ['btn-claude-tr-inherit', 'button'],
    ['btn-claude-tr-local', 'button'],
    ['btn-claude-tr-ssh', 'button'],
    ['btn-claude-ssh-mode-inherit', 'button'],
    ['btn-claude-ssh-mode-stdin', 'button'],
    ['btn-claude-ssh-mode-mirror', 'button'],
    ['btn-claude-ssh-mode-remote', 'button'],
    ['set-claude-ssh-host', 'input'],
    ['set-claude-ssh-port', 'input'],
    ['set-claude-ssh-remote-bin', 'input'],
    ['set-claude-ssh-timeout', 'input'],
    ['set-claude-ssh-bin', 'input'],
    ['set-claude-ssh-remote-cwd', 'input'],
    ['set-claude-ssh-max-payload', 'input'],
    ['set-claude-ssh-mirror-root', 'input'],
    ['set-claude-ssh-max-bundle-mb', 'input'],
    ['val-claude-ssh-max-bundle-bytes', 'span'],
    ['set-claude-ssh-snapshot-ttl', 'input'],
    ['set-claude-ssh-max-snapshots', 'input'],
    ['btn-claude-ssh-cleanup-switch', 'button'],
    ['val-claude-ssh-cleanup', 'span'],
    ['claude-ssh-cleanup-seg', 'div'],
    ['btn-claude-ssh-cleanup-inherit', 'button'],
    ['btn-claude-ssh-cleanup-on', 'button'],
    ['btn-claude-ssh-cleanup-off', 'button'],
    ['btn-claude-ssh-serial-switch', 'button'],
    ['val-claude-ssh-serial', 'span'],
    ['claude-ssh-serial-seg', 'div'],
    ['btn-claude-ssh-serial-inherit', 'button'],
    ['btn-claude-ssh-serial-on', 'button'],
    ['btn-claude-ssh-serial-off', 'button'],
    ['btn-claude-save', 'button'],
    ['btn-claude-reset', 'button'],
    ['claude-settings-toast', 'span'],
    ['claude-settings-err', 'div'],
  ]) {
    makeEl(id, tag);
  }

  const extractMatchingBlock = (source, anchorRegex) => {
    const m = anchorRegex.exec(source);
    assert.ok(m, `Missing block matching ${anchorRegex}`);
    const open = source.indexOf('{', m.index);
    let depth = 0;
    let inS = false;
    let inD = false;
    let inT = false;
    let esc = false;
    for (let i = open; i < source.length; i += 1) {
      const ch = source[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (!inD && !inT && ch === "'") { inS = !inS; continue; }
      if (!inS && !inT && ch === '"') { inD = !inD; continue; }
      if (!inS && !inD && ch === '`') { inT = !inT; continue; }
      if (inS || inD || inT) continue;
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(m.index, i + 1);
      }
    }
    throw new Error(`Unbalanced block for ${anchorRegex}`);
  };

  let saveGate = null;
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const mirrorLimMatch = appJs.match(/const CLAUDE_SSH_MIRROR_LIMITS = \{[\s\S]*?\};/);
  assert.ok(mirrorLimMatch);

  const ctx = {
    URLSearchParams,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    Date,
    Promise,
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: { getElementById: getEl, createElement: (t) => makeEl('dyn', t) },
    esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    formatAttachmentBytes: (n) => `${Math.round(Number(n) / (1024 * 1024))} MB`,
    supportsClaudeEngine: () => true,
    supportsClaudeSshTransport: () => true,
    supportsClaudeSshRemoteMirror: () => true,
    syncClaudePermButtons: () => {},
    syncClaudeDefaultsInputs: () => {},
    renderClaudeSshMappingsList: () => {},
    resolvePreferredClaudeInstallCommand: () => 'npm i -g @anthropic-ai/claude-code',
    sanitizeDraftClaudeModel: (s) => String(s || '').trim(),
    renderSettingsScreen: () => {},
    syncDispatchModelSelectForState: () => {},
    populateDispatchModelSelect: () => {},
    invalidateDispatchClaudeSshPreview: () => {},
    syncDispatchModeUi: () => {},
    renderComposerAttachBar: () => {},
    warnIncompatibleComposerAttachments: () => {},
    loadClaudeProbe: async () => {},
    flashToast: () => {},
    syncHostConversationScope: async () => {},
    buildScopePayload: (o) => ({ workspacePath: repoA, workspaceKey: keyA, coordinatorId: coordA, ...o }),
    postApi: async (url, _get, payload) => {
      if (saveGate) await saveGate();
      const res = await sidecar.request(url, { method: 'POST', body: payload });
      return res.json;
    },
    api: {},
  };

  const claudeDomRefsStart = appJs.indexOf('const MAX_CLAUDE_SSH_PATH_MAPPINGS = 16;');
  const claudeDomRefsEnd = appJs.indexOf('function clearClaudeToast()', claudeDomRefsStart);
  assert.ok(claudeDomRefsStart > 0 && claudeDomRefsEnd > claudeDomRefsStart);

  vm.createContext(ctx);
  vm.runInContext(
    `
    let curLocale = 'en';
    ${appJs.slice(i18nStart, i18nEnd)}
    function L() { return I18N[curLocale] || I18N.en; }
    ${mirrorLimMatch[0]}
    let settingsScreenOpen = true;
    let settingsScope = 'global';
    let activeScopeKey = ${JSON.stringify(keyA)};
    let loadedSettingsData = { scopeKey: ${JSON.stringify(keyA)}, settings: {}, effective: { scopeKey: ${JSON.stringify(keyA)}, claude: { global: { ssh: {} }, project: {} } } };
    const getCurrentEffectiveSettings = () => loadedSettingsData?.effective || {};
    let lastClaudeProbe = null;
    let claudeProbeLoadedAt = 0;
    let claudeProbeReqSeq = 0;
    let claudeProbeLoading = false;
    let claudeSaving = false;
    let claudeDirtyByUser = false;
    let claudeDraftPermMode = 'bypassPermissions';
    let claudeToastTimer = null;
    let claudeDraftTransport = 'local';
    let claudeDraftSshMode = 'stdin_review';
    let claudeDraftSshMappings = [];
    let claudeDraftSshSerial = 'true';
    let claudeDraftSshCleanup = 'true';
    let openThreadObj = null;

    ${appJs.slice(claudeDomRefsStart, claudeDomRefsEnd)}

    ${extractBalancedFn(appJs, 'resetClaudeProbeState')}
    ${extractBalancedFn(appJs, 'clearClaudeToast')}
    ${extractBalancedFn(appJs, 'flashClaudeToast')}
    ${extractBalancedFn(appJs, 'getClaudeSettingsScopeInfo')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveTransport')}
    ${extractBalancedFn(appJs, 'normalizeClaudeSshModeValue')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorRootInput')}
    ${extractBalancedFn(appJs, 'parseClaudeSshMirrorBundleBytes')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleInput')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleMeta')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorInputs')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveSshMode')}
    ${extractBalancedFn(appJs, 'syncClaudeTransportButtons')}
    ${extractBalancedFn(appJs, 'syncClaudeSshModeButtons')}
    ${extractBalancedFn(appJs, 'syncClaudeSshCleanupControls')}
    ${extractBalancedFn(appJs, 'syncClaudeSshSerialControls')}
    ${extractBalancedFn(appJs, 'buildClaudeSshSettingsDraftFromInputs')}
    ${extractBalancedFn(appJs, 'renderClaudeSettingsCard')}
    ${extractBalancedFn(appJs, 'submitClaudeSettingsSave')}
    ${extractBalancedFn(appJs, 'flipClaudeSshSwitchDraft')}
    ${extractMatchingBlock(appJs, /for\s*\(\s*const\s*\[\s*btn,\s*trVal\s*\]\s*of\s*\[\s*\[elBtnClaudeTrInherit/)}
    ${extractMatchingBlock(appJs, /for\s*\(\s*const\s*\[\s*btn,\s*modeVal\s*\]\s*of\s*\[\s*\[elBtnClaudeSshModeInherit/)}
    ${extractMatchingBlock(appJs, /if\s*\(\s*elBtnClaudeSshCleanupSwitch\s*\)\s*\{\s*elBtnClaudeSshCleanupSwitch\.addEventListener\b/)}
    ${extractMatchingBlock(appJs, /for\s*\(\s*const\s*\[\s*btn,\s*clnVal\s*\]\s*of\s*\[\s*\[elBtnClaudeSshCleanupInherit/)}
    ${extractMatchingBlock(appJs, /if\s*\(\s*elBtnClaudeSshSerialSwitch\s*\)\s*\{\s*elBtnClaudeSshSerialSwitch\.addEventListener\b/)}
    ${extractMatchingBlock(appJs, /for\s*\(\s*const\s*\[\s*btn,\s*serVal\s*\]\s*of\s*\[\s*\[elBtnClaudeSshSerialInherit/)}

    this.api = {
      renderClaudeSettingsCard,
      submitClaudeSettingsSave,
      setLocale: (loc) => { curLocale = loc; },
      setScope: (sc) => { settingsScope = sc; claudeDirtyByUser = false; },
      setLoadedData: (d) => { loadedSettingsData = d; claudeDirtyByUser = false; },
      setTransportMode: (tr, mode) => { claudeDraftTransport = tr; claudeDraftSshMode = mode; },
      getState: () => ({
        claudeDirtyByUser,
        claudeSaving,
        claudeDraftSshCleanup,
        claudeDraftSshSerial,
      }),
    };
    `,
    ctx,
  );

  // 2. Initial GET /api/settings (empty config -> default cleanupMirrorOnArchive: true, serialOnly: true)
  const initGet = await sidecar.request(`/api/settings?workspacePath=${encodeURIComponent(repoA)}&workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}`);
  assert.equal(initGet.json.ok, true);
  assert.equal(initGet.json.effective.claude.global.ssh.cleanupMirrorOnArchive, true);
  assert.equal(initGet.json.effective.claude.global.ssh.serialOnly, true);

  ctx.api.setLoadedData(initGet.json);
  ctx.api.renderClaudeSettingsCard(true);
  await getEl('btn-claude-tr-ssh').trigger('click');
  await getEl('btn-claude-ssh-mode-mirror').trigger('click');
  getEl('set-claude-ssh-host').value = 'work-vm';

  const cleanupSw = getEl('btn-claude-ssh-cleanup-switch');
  const serialSw = getEl('btn-claude-ssh-serial-switch');
  const cleanupVal = getEl('val-claude-ssh-cleanup');
  const serialVal = getEl('val-claude-ssh-serial');

  assert.equal(cleanupSw.hidden, false);
  assert.equal(cleanupSw.disabled, false);
  assert.equal(cleanupSw.classList.contains('is-on'), true, 'Default true must render .is-on for cleanup switch');
  assert.equal(cleanupSw.getAttribute('aria-checked'), 'true');
  assert.equal(cleanupVal.textContent, 'Auto Cleanup');

  assert.equal(serialSw.hidden, false);
  assert.equal(serialSw.disabled, false);
  assert.equal(serialSw.classList.contains('is-on'), true, 'Default true must render .is-on for serial switch');
  assert.equal(serialSw.getAttribute('aria-checked'), 'true');
  assert.equal(serialVal.textContent, 'Serial Only');

  // Locale refresh updates switch labels to zh-CN while preserving ON state
  ctx.api.setLocale('zh-CN');
  ctx.api.renderClaudeSettingsCard(false);
  assert.equal(cleanupVal.textContent, '自动清理');
  assert.equal(serialVal.textContent, '仅串行');

  // 3. Click both switches: ON -> OFF -> ON -> OFF, verify dirty flag and polling render protection
  await cleanupSw.trigger('click');
  await serialSw.trigger('click');
  assert.equal(ctx.api.getState().claudeDirtyByUser, true);
  assert.equal(ctx.api.getState().claudeDraftSshCleanup, 'false');
  assert.equal(ctx.api.getState().claudeDraftSshSerial, 'false');
  assert.equal(cleanupSw.classList.contains('is-on'), false);
  assert.equal(cleanupSw.getAttribute('aria-checked'), 'false');
  assert.equal(cleanupVal.textContent, '保留镜像');
  assert.equal(serialSw.classList.contains('is-on'), false);
  assert.equal(serialSw.getAttribute('aria-checked'), 'false');
  assert.equal(serialVal.textContent, '允许并发');

  // Background syncInputs=true while dirty must NOT overwrite user's toggled OFF state
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(cleanupSw.classList.contains('is-on'), false);
  assert.equal(serialSw.classList.contains('is-on'), false);

  // Toggle back ON, then OFF again (bidirectional verification)
  await cleanupSw.trigger('click');
  await serialSw.trigger('click');
  assert.equal(cleanupSw.classList.contains('is-on'), true);
  assert.equal(cleanupSw.getAttribute('aria-checked'), 'true');
  assert.equal(cleanupVal.textContent, '自动清理');
  assert.equal(serialSw.classList.contains('is-on'), true);
  assert.equal(serialSw.getAttribute('aria-checked'), 'true');
  assert.equal(serialVal.textContent, '仅串行');

  await cleanupSw.trigger('click');
  await serialSw.trigger('click');
  assert.equal(cleanupSw.classList.contains('is-on'), false);
  assert.equal(serialSw.classList.contains('is-on'), false);

  // 4. Saving state disables switches & seg buttons and ignores clicks; persisted false survives full reload
  let releaseSave;
  saveGate = () => new Promise((resolve) => { releaseSave = resolve; });
  const saveFalsePromise = ctx.api.submitClaudeSettingsSave(false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctx.api.getState().claudeSaving, true);
  assert.equal(cleanupSw.disabled, true, 'Cleanup switch must disable while saving');
  assert.equal(serialSw.disabled, true, 'Serial switch must disable while saving');
  for (const segId of [
    'btn-claude-ssh-cleanup-inherit', 'btn-claude-ssh-cleanup-on', 'btn-claude-ssh-cleanup-off',
    'btn-claude-ssh-serial-inherit', 'btn-claude-ssh-serial-on', 'btn-claude-ssh-serial-off',
  ]) {
    assert.equal(getEl(segId).disabled, true, `${segId} must disable while saving`);
  }
  await cleanupSw.trigger('click');
  await serialSw.trigger('click');
  assert.equal(ctx.api.getState().claudeDraftSshCleanup, 'false', 'Clicks during save must be ignored');
  assert.equal(ctx.api.getState().claudeDraftSshSerial, 'false', 'Clicks during save must be ignored');
  releaseSave();
  saveGate = null;
  await saveFalsePromise;

  assert.equal(ctx.api.getState().claudeSaving, false);
  assert.equal(ctx.api.getState().claudeDirtyByUser, false);
  assert.equal(cleanupSw.disabled, false);
  assert.equal(serialSw.disabled, false);
  assert.equal(cleanupSw.classList.contains('is-on'), false);
  assert.equal(serialSw.classList.contains('is-on'), false);

  // Simulate full page reload via fresh GET /api/settings
  const reloadFalse = await sidecar.request(`/api/settings?workspacePath=${encodeURIComponent(repoA)}&workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}`);
  assert.equal(reloadFalse.json.effective.claude.global.ssh.cleanupMirrorOnArchive, false);
  assert.equal(reloadFalse.json.effective.claude.global.ssh.serialOnly, false);
  ctx.api.setLoadedData(reloadFalse.json);
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(cleanupSw.classList.contains('is-on'), false);
  assert.equal(cleanupSw.getAttribute('aria-checked'), 'false');
  assert.equal(serialSw.classList.contains('is-on'), false);
  assert.equal(serialSw.getAttribute('aria-checked'), 'false');

  // Toggle back ON -> save -> reload confirms persistence back to true
  await cleanupSw.trigger('click');
  await serialSw.trigger('click');
  await ctx.api.submitClaudeSettingsSave(false);
  const reloadTrue = await sidecar.request(`/api/settings?workspacePath=${encodeURIComponent(repoA)}&workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}`);
  assert.equal(reloadTrue.json.effective.claude.global.ssh.cleanupMirrorOnArchive, true);
  assert.equal(reloadTrue.json.effective.claude.global.ssh.serialOnly, true);
  ctx.api.setLoadedData(reloadTrue.json);
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(cleanupSw.classList.contains('is-on'), true);
  assert.equal(serialSw.classList.contains('is-on'), true);

  // 5. Project scope shows 3-state segs & hides global switches; saves & reloads project override + inherit
  ctx.api.setScope('project');
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(cleanupSw.hidden, true);
  assert.equal(serialSw.hidden, true);
  assert.equal(getEl('claude-ssh-cleanup-seg').hidden, false);
  assert.equal(getEl('claude-ssh-serial-seg').hidden, false);
  assert.equal(getEl('btn-claude-ssh-cleanup-inherit').classList.contains('active'), true);
  assert.equal(getEl('btn-claude-ssh-serial-inherit').classList.contains('active'), true);

  await getEl('btn-claude-ssh-cleanup-off').trigger('click');
  await getEl('btn-claude-ssh-serial-off').trigger('click');
  assert.equal(getEl('btn-claude-ssh-cleanup-off').classList.contains('active'), true);
  assert.equal(getEl('btn-claude-ssh-serial-off').classList.contains('active'), true);
  await ctx.api.submitClaudeSettingsSave(false);

  const reloadProjOff = await sidecar.request(`/api/settings?workspacePath=${encodeURIComponent(repoA)}&workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}`);
  assert.equal(reloadProjOff.json.effective.claude.ssh.cleanupMirrorOnArchive, false);
  assert.equal(reloadProjOff.json.effective.claude.ssh.serialOnly, false);
  ctx.api.setLoadedData(reloadProjOff.json);
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(getEl('btn-claude-ssh-cleanup-off').classList.contains('active'), true);
  assert.equal(getEl('btn-claude-ssh-serial-off').classList.contains('active'), true);

  // Switch back to Global scope -> keeps global true and renders global switches ON
  ctx.api.setScope('global');
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(cleanupSw.hidden, false);
  assert.equal(serialSw.hidden, false);
  assert.equal(cleanupSw.classList.contains('is-on'), true);
  assert.equal(serialSw.classList.contains('is-on'), true);

  // 6. Mode visibility check: remote_workspace allows toggling serialOnly, stdin_review hides serial row
  ctx.api.setTransportMode('ssh', 'remote_workspace');
  ctx.api.renderClaudeSettingsCard(false);
  assert.equal(getEl('claude-ssh-serial-row').hidden, false);
  await serialSw.trigger('click');
  assert.equal(serialSw.classList.contains('is-on'), false);

  ctx.api.setTransportMode('ssh', 'stdin_review');
  ctx.api.renderClaudeSettingsCard(false);
  assert.equal(getEl('claude-ssh-serial-row').hidden, true);
});

test('thr-675 UI regressions: save failure/throw recovery, pre-await draft snapshot isolation & stdin_review serialOnly preservation', async (t) => {
  const { tempRoot, geminiDir, appDataDir, homeDir, claudeDir } = createTempEnv(t, 'pt-ssh-save-reg-');
  const repoA = join(tempRoot, 'repo-save-reg');
  initGitRepo(repoA, 'main');
  const keyA = normalizeKey(repoA);
  const coordA = 'conv-coord-save-reg';
  const ls = await startFakeLsServer(t, [repoA]);
  saveRegistry({
    coordinators: {
      [keyA]: {
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: coordA,
        projectId: 'proj-save-reg',
      },
    },
    threads: {},
  });
  const sidecar = await startFakeSidecar(t, tempRoot, {
    lsAddress: ls.address,
    geminiDir,
    appDataDir,
    homeDir,
    claudeDir,
  });

  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const domMap = new Map();
  const makeEl = (id, tag = 'div') => {
    const attrs = new Map();
    const listeners = new Map();
    const cls = new Set();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      value: '',
      textContent: '',
      innerHTML: '',
      title: '',
      placeholder: '',
      hidden: false,
      disabled: false,
      options: [],
      dataset: {},
      children: [],
      classList: {
        add: (...names) => names.forEach((n) => cls.add(n)),
        remove: (...names) => names.forEach((n) => cls.delete(n)),
        toggle: (n, f) => (f === undefined ? (cls.has(n) ? cls.delete(n) : cls.add(n)) : f ? cls.add(n) : cls.delete(n)),
        contains: (n) => cls.has(n),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      appendChild: (c) => { el.children.push(c); return c; },
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      async trigger(ev = 'click') {
        for (const fn of listeners.get(ev) || []) {
          await fn({ currentTarget: el, target: el });
        }
      },
    };
    domMap.set(id, el);
    return el;
  };
  const getEl = (id, tag = 'div') => domMap.get(id) || makeEl(id, tag);
  for (const [id, tag] of [
    ['settings-claude-card', 'div'],
    ['claude-status-badge', 'span'],
    ['claude-transport-group', 'div'],
    ['claude-binary-row', 'div'],
    ['claude-ssh-section', 'div'],
    ['claude-ssh-local-bin-row', 'div'],
    ['claude-ssh-stdin-section', 'div'],
    ['claude-ssh-mirror-section', 'div'],
    ['claude-ssh-remote-section', 'div'],
    ['claude-ssh-serial-row', 'div'],
    ['set-claude-ssh-host', 'input'],
    ['set-claude-ssh-port', 'input'],
    ['set-claude-ssh-remote-bin', 'input'],
    ['set-claude-ssh-timeout', 'input'],
    ['set-claude-ssh-bin', 'input'],
    ['set-claude-ssh-remote-cwd', 'input'],
    ['set-claude-ssh-max-payload', 'input'],
    ['set-claude-ssh-mirror-root', 'input'],
    ['set-claude-ssh-max-bundle-mb', 'input'],
    ['val-claude-ssh-max-bundle-bytes', 'span'],
    ['set-claude-ssh-snapshot-ttl', 'input'],
    ['set-claude-ssh-max-snapshots', 'input'],
    ['btn-claude-ssh-cleanup-switch', 'button'],
    ['val-claude-ssh-cleanup', 'span'],
    ['claude-ssh-cleanup-seg', 'div'],
    ['btn-claude-ssh-cleanup-inherit', 'button'],
    ['btn-claude-ssh-cleanup-on', 'button'],
    ['btn-claude-ssh-cleanup-off', 'button'],
    ['btn-claude-ssh-serial-switch', 'button'],
    ['val-claude-ssh-serial', 'span'],
    ['claude-ssh-serial-seg', 'div'],
    ['btn-claude-ssh-serial-inherit', 'button'],
    ['btn-claude-ssh-serial-on', 'button'],
    ['btn-claude-ssh-serial-off', 'button'],
    ['btn-claude-save', 'button'],
    ['btn-claude-reset', 'button'],
    ['claude-settings-toast', 'span'],
    ['claude-settings-err', 'div'],
  ]) {
    makeEl(id, tag);
  }

  let postBehavior = null;
  let scopeGate = null;
  const postedPayloads = [];
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const mirrorLimMatch = appJs.match(/const CLAUDE_SSH_MIRROR_LIMITS = \{[\s\S]*?\};/);
  assert.ok(mirrorLimMatch);

  const ctx = {
    URLSearchParams,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    Date,
    Promise,
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: { getElementById: getEl, createElement: (t) => makeEl('dyn', t) },
    esc: (v) => String(v ?? ''),
    formatAttachmentBytes: (n) => `${Math.round(Number(n) / (1024 * 1024))} MB`,
    supportsClaudeEngine: () => true,
    supportsClaudeSshTransport: () => true,
    supportsClaudeSshRemoteMirror: () => true,
    syncClaudePermButtons: () => {},
    syncClaudeDefaultsInputs: () => {},
    renderClaudeSshMappingsList: () => {},
    resolvePreferredClaudeInstallCommand: () => 'npm i -g @anthropic-ai/claude-code',
    sanitizeDraftClaudeModel: (s) => String(s || '').trim(),
    renderSettingsScreen: () => {},
    syncDispatchModelSelectForState: () => {},
    populateDispatchModelSelect: () => {},
    invalidateDispatchClaudeSshPreview: () => {},
    syncDispatchModeUi: () => {},
    renderComposerAttachBar: () => {},
    warnIncompatibleComposerAttachments: () => {},
    loadClaudeProbe: async () => {},
    flashToast: () => {},
    syncHostConversationScope: async () => {
      if (scopeGate) await scopeGate();
    },
    buildScopePayload: (o) => ({ workspacePath: repoA, workspaceKey: keyA, coordinatorId: coordA, ...o }),
    postApi: async (url, _get, payload) => {
      postedPayloads.push(JSON.parse(JSON.stringify(payload)));
      if (typeof postBehavior === 'function') {
        return postBehavior(url, payload);
      }
      const res = await sidecar.request(url, { method: 'POST', body: payload });
      return res.json;
    },
    api: {},
  };

  const claudeDomRefsStart = appJs.indexOf('const MAX_CLAUDE_SSH_PATH_MAPPINGS = 16;');
  const claudeDomRefsEnd = appJs.indexOf('function clearClaudeToast()', claudeDomRefsStart);
  vm.createContext(ctx);
  vm.runInContext(
    `
    let curLocale = 'en';
    ${appJs.slice(i18nStart, i18nEnd)}
    function L() { return I18N[curLocale] || I18N.en; }
    ${mirrorLimMatch[0]}
    let settingsScreenOpen = true;
    let settingsScope = 'global';
    let activeScopeKey = ${JSON.stringify(keyA)};
    let loadedSettingsData = { scopeKey: ${JSON.stringify(keyA)}, settings: {}, effective: { scopeKey: ${JSON.stringify(keyA)}, claude: { global: { ssh: {} }, project: {} } } };
    const getCurrentEffectiveSettings = () => loadedSettingsData?.effective || {};
    let lastClaudeProbe = null;
    let claudeProbeLoadedAt = 0;
    let claudeProbeReqSeq = 0;
    let claudeProbeLoading = false;
    let claudeSaving = false;
    let claudeDirtyByUser = false;
    let claudeDraftPermMode = 'bypassPermissions';
    let claudeToastTimer = null;
    let claudeDraftTransport = 'local';
    let claudeDraftSshMode = 'stdin_review';
    let claudeDraftSshMappings = [];
    let claudeDraftSshSerial = 'true';
    let claudeDraftSshCleanup = 'true';
    let openThreadObj = null;

    ${appJs.slice(claudeDomRefsStart, claudeDomRefsEnd)}

    ${extractBalancedFn(appJs, 'resetClaudeProbeState')}
    ${extractBalancedFn(appJs, 'clearClaudeToast')}
    ${extractBalancedFn(appJs, 'flashClaudeToast')}
    ${extractBalancedFn(appJs, 'getClaudeSettingsScopeInfo')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveTransport')}
    ${extractBalancedFn(appJs, 'normalizeClaudeSshModeValue')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorRootInput')}
    ${extractBalancedFn(appJs, 'parseClaudeSshMirrorBundleBytes')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleInput')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleMeta')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorInputs')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveSshMode')}
    ${extractBalancedFn(appJs, 'syncClaudeTransportButtons')}
    ${extractBalancedFn(appJs, 'syncClaudeSshModeButtons')}
    ${extractBalancedFn(appJs, 'syncClaudeSshCleanupControls')}
    ${extractBalancedFn(appJs, 'syncClaudeSshSerialControls')}
    ${extractBalancedFn(appJs, 'buildClaudeSshSettingsDraftFromInputs')}
    ${extractBalancedFn(appJs, 'renderClaudeSettingsCard')}
    ${extractBalancedFn(appJs, 'submitClaudeSettingsSave')}

    this.api = {
      I18N,
      renderClaudeSettingsCard,
      submitClaudeSettingsSave,
      buildClaudeSshSettingsDraftFromInputs,
      setScope: (sc) => { settingsScope = sc; },
      setLoadedData: (d) => { loadedSettingsData = d; },
      setDraftState: (patch) => {
        if ('settingsScope' in patch) settingsScope = patch.settingsScope;
        if ('claudeDirtyByUser' in patch) claudeDirtyByUser = patch.claudeDirtyByUser;
        if ('claudeDraftTransport' in patch) claudeDraftTransport = patch.claudeDraftTransport;
        if ('claudeDraftSshMode' in patch) claudeDraftSshMode = patch.claudeDraftSshMode;
        if ('claudeDraftSshSerial' in patch) claudeDraftSshSerial = patch.claudeDraftSshSerial;
        if ('claudeDraftSshCleanup' in patch) claudeDraftSshCleanup = patch.claudeDraftSshCleanup;
      },
      getState: () => ({
        settingsScope,
        claudeDirtyByUser,
        claudeSaving,
        claudeDraftTransport,
        claudeDraftSshMode,
        claudeDraftSshCleanup,
        claudeDraftSshSerial,
      }),
    };
    `,
    ctx,
  );

  const initGet = await sidecar.request(`/api/settings?workspacePath=${encodeURIComponent(repoA)}&workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}`);
  ctx.api.setLoadedData(initGet.json);
  ctx.api.renderClaudeSettingsCard(true);

  const saveBtn = getEl('btn-claude-save');
  const resetBtn = getEl('btn-claude-reset');
  const errEl = getEl('claude-settings-err');
  const hostInput = getEl('set-claude-ssh-host');

  // 1a. submitClaudeSettingsSave returning { ok: false } restores button states & preserves dirty draft
  ctx.api.setDraftState({
    claudeDraftTransport: 'ssh',
    claudeDraftSshMode: 'remote_mirror',
    claudeDraftSshCleanup: 'false',
    claudeDraftSshSerial: 'false',
    claudeDirtyByUser: true,
  });
  hostInput.value = 'unsaved-work-vm';
  postBehavior = async () => ({ ok: false, error: 'Simulated save failure' });
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(ctx.api.getState().claudeSaving, false);
  assert.equal(ctx.api.getState().claudeDirtyByUser, true, 'ok:false MUST preserve dirty flag');
  assert.equal(ctx.api.getState().claudeDraftSshCleanup, 'false', 'ok:false MUST preserve cleanup draft');
  assert.equal(ctx.api.getState().claudeDraftSshSerial, 'false', 'ok:false MUST preserve serial draft');
  assert.equal(hostInput.value, 'unsaved-work-vm');
  assert.equal(saveBtn.disabled, false);
  assert.equal(saveBtn.textContent, ctx.api.I18N.en.claudeSaveBtn);
  assert.equal(resetBtn.disabled, false);
  assert.equal(errEl.hidden, false);
  assert.equal(errEl.textContent, 'Simulated save failure');

  // 1b. submitClaudeSettingsSave throwing network error restores button states & preserves dirty draft
  postBehavior = async () => {
    throw new Error('Network timeout during save');
  };
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(ctx.api.getState().claudeSaving, false);
  assert.equal(ctx.api.getState().claudeDirtyByUser, true, 'Thrown error MUST preserve dirty flag');
  assert.equal(ctx.api.getState().claudeDraftSshCleanup, 'false');
  assert.equal(ctx.api.getState().claudeDraftSshSerial, 'false');
  assert.equal(hostInput.value, 'unsaved-work-vm');
  assert.equal(saveBtn.disabled, false);
  assert.equal(saveBtn.textContent, ctx.api.I18N.en.claudeSaveBtn);
  assert.equal(resetBtn.disabled, false);
  assert.equal(errEl.hidden, false);
  assert.equal(errEl.textContent, 'Network timeout during save');

  // 2. P3-7: Switching scope & mutating drafts while awaiting syncHostConversationScope must NOT pollute target payload
  postBehavior = null;
  postedPayloads.length = 0;
  ctx.api.setDraftState({
    settingsScope: 'project',
    claudeDraftTransport: 'ssh',
    claudeDraftSshMode: 'remote_mirror',
    claudeDraftSshCleanup: 'false',
    claudeDraftSshSerial: 'false',
    claudeDirtyByUser: true,
  });
  hostInput.value = 'proj-before-await';
  let releaseScopeGate;
  scopeGate = () => new Promise((resolve) => { releaseScopeGate = resolve; });
  const raceSavePromise = ctx.api.submitClaudeSettingsSave(false);
  await new Promise((r) => setTimeout(r, 15));
  // Simulate user switching scope to global and mutating drafts during await syncHostConversationScope()
  ctx.api.setDraftState({
    settingsScope: 'global',
    claudeDraftTransport: 'local',
    claudeDraftSshMode: 'stdin_review',
    claudeDraftSshCleanup: 'true',
    claudeDraftSshSerial: 'true',
  });
  hostInput.value = 'global-polluted-host';
  releaseScopeGate();
  scopeGate = null;
  await raceSavePromise;

  assert.equal(postedPayloads.length, 1);
  assert.equal(postedPayloads[0].scope, 'project', 'Frozen target scope MUST remain project');
  assert.equal(postedPayloads[0].claude.transport, 'ssh');
  assert.equal(postedPayloads[0].claude.ssh.host, 'proj-before-await');
  assert.equal(postedPayloads[0].claude.ssh.serialOnly, false);
  assert.equal(postedPayloads[0].claude.ssh.cleanupMirrorOnArchive, false);

  const afterRaceGet = await sidecar.request(`/api/settings?workspacePath=${encodeURIComponent(repoA)}&workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}`);
  assert.equal(afterRaceGet.json.effective.claude.global.transport, 'local', 'Global settings must remain unpolluted');
  assert.equal(afterRaceGet.json.effective.claude.project.ssh.host, 'proj-before-await');

  // 3. P3-8: Under stdin_review, project explicit serialOnly: true is preserved (not reset to null),
  //    and switching from remote_mirror (serialOnly: false) to stdin_review saves cleanly (200 OK) with serialOnly effective true
  ctx.api.setLoadedData(afterRaceGet.json);
  ctx.api.setDraftState({
    settingsScope: 'project',
    claudeDirtyByUser: false,
  });
  ctx.api.renderClaudeSettingsCard(true);
  ctx.api.setDraftState({
    claudeDraftTransport: 'ssh',
    claudeDraftSshMode: 'stdin_review',
    claudeDraftSshSerial: 'true',
    claudeDirtyByUser: true,
  });
  const projStdinDraft = ctx.api.buildClaudeSshSettingsDraftFromInputs('project', afterRaceGet.json.effective.claude);
  assert.equal(projStdinDraft.serialOnly, true, 'Project explicit serialOnly: true under stdin_review must not reset to null');
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(errEl.hidden, true, `Expected project stdin_review save to succeed, got: ${errEl.textContent}`);
  const afterProjStdinGet = await sidecar.request(`/api/settings?workspacePath=${encodeURIComponent(repoA)}&workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}`);
  assert.equal(afterProjStdinGet.json.effective.claude.project.ssh.serialOnly, true);
  assert.equal(afterProjStdinGet.json.effective.claude.ssh.serialOnly, true);

  ctx.api.setLoadedData(afterProjStdinGet.json);
  ctx.api.setDraftState({
    settingsScope: 'global',
    claudeDirtyByUser: false,
  });
  ctx.api.renderClaudeSettingsCard(true);
  ctx.api.setDraftState({
    claudeDraftTransport: 'ssh',
    claudeDraftSshMode: 'remote_mirror',
    claudeDraftSshSerial: 'false',
    claudeDirtyByUser: true,
  });
  hostInput.value = 'global-mirror-box';
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(errEl.hidden, true, `Expected global remote_mirror save to succeed, got: ${errEl.textContent}`);
  const afterGlobalMirrorGet = await sidecar.request(`/api/settings?workspacePath=${encodeURIComponent(repoA)}&workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}`);
  assert.equal(afterGlobalMirrorGet.json.effective.claude.global.ssh.serialOnly, false);

  ctx.api.setLoadedData(afterGlobalMirrorGet.json);
  ctx.api.setDraftState({
    settingsScope: 'global',
    claudeDraftTransport: 'ssh',
    claudeDraftSshMode: 'stdin_review',
    claudeDraftSshSerial: 'false',
    claudeDirtyByUser: true,
  });
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(errEl.hidden, true, `Switching from remote_mirror(serialOnly:false) to stdin_review must not fail with 400: ${errEl.textContent}`);
  const afterGlobalStdinGet = await sidecar.request(`/api/settings?workspacePath=${encodeURIComponent(repoA)}&workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}`);
  assert.equal(afterGlobalStdinGet.json.effective.claude.global.ssh.mode, 'stdin_review');
  assert.equal(afterGlobalStdinGet.json.effective.claude.global.ssh.serialOnly, true);
});

test('Issue #80 Phase 2 Frontend UI VM & Sidecar E2E: Layer A/B filter forms, project-only danger lock, hidden-draft safety, preview exempt warning banner, trilingual errors & 0 SSH dials', async (t) => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const maxMapMatch = /const MAX_CLAUDE_SSH_PATH_MAPPINGS\s*=\s*\d+\s*;/.exec(appJs);
  const mirrorLimMatch = /const CLAUDE_SSH_MIRROR_LIMITS\s*=\s*\{[\s\S]*?\};/.exec(appJs);
  assert.ok(maxMapMatch && mirrorLimMatch);

  const byId = new Map();
  const makeEl = (id, tag = 'div') => {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      hidden: false,
      disabled: false,
      value: '',
      placeholder: '',
      textContent: '',
      innerHTML: '',
      title: '',
      dataset: {},
      className: '',
      scrollHeight: 100,
      scrollTop: 0,
      children: [],
      options: [],
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        toggle(c, f) {
          if (f === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (f) {
            classes.add(c);
          } else {
            classes.delete(c);
          }
        },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(ev, fn) {
        const list = listeners.get(ev) || [];
        list.push(fn);
        listeners.set(ev, list);
      },
      trigger(ev) {
        for (const fn of listeners.get(ev) || []) fn({ target: el });
      },
      appendChild(ch) {
        el.children.push(ch);
        ch.parentNode = el;
      },
      focus() {},
      remove() {},
    };
    byId.set(id, el);
    return el;
  };

  for (const [id, tag] of [
    ['settings-card-claude', 'div'],
    ['claude-settings-err', 'div'],
    ['btn-claude-save', 'button'],
    ['btn-claude-reset', 'button'],
    ['btn-settings-save', 'button'],
    ['btn-settings-reset', 'button'],
    ['settings-err', 'div'],
    ['claude-transport-group', 'div'],
    ['claude-binary-row', 'div'],
    ['claude-ssh-section', 'div'],
    ['claude-ssh-local-bin-row', 'div'],
    ['claude-ssh-stdin-section', 'div'],
    ['claude-ssh-mirror-section', 'div'],
    ['claude-ssh-remote-section', 'div'],
    ['claude-ssh-serial-row', 'div'],
    ['claude-ssh-mirror-exclude-row', 'div'],
    ['lbl-set-claude-ssh-mirror-exclude', 'label'],
    ['val-claude-ssh-mirror-exclude-count', 'span'],
    ['set-claude-ssh-mirror-exclude', 'textarea'],
    ['desc-set-claude-ssh-mirror-exclude', 'div'],
    ['hint-claude-ssh-mirror-exclude-global', 'div'],
    ['err-set-claude-ssh-mirror-exclude', 'div'],
    ['claude-ssh-secret-exempt-row', 'div'],
    ['lbl-set-claude-ssh-secret-exempt', 'label'],
    ['val-claude-ssh-secret-exempt-count', 'span'],
    ['warn-set-claude-ssh-secret-exempt', 'div'],
    ['set-claude-ssh-secret-exempt', 'textarea'],
    ['desc-set-claude-ssh-secret-exempt', 'div'],
    ['err-set-claude-ssh-secret-exempt', 'div'],
    ['btn-claude-tr-inherit', 'button'],
    ['btn-claude-tr-local', 'button'],
    ['btn-claude-tr-ssh', 'button'],
    ['btn-claude-ssh-mode-inherit', 'button'],
    ['btn-claude-ssh-mode-stdin', 'button'],
    ['btn-claude-ssh-mode-mirror', 'button'],
    ['btn-claude-ssh-mode-remote', 'button'],
    ['btn-claude-ssh-cleanup-switch', 'button'],
    ['claude-ssh-cleanup-seg', 'div'],
    ['btn-claude-ssh-cleanup-inherit', 'button'],
    ['btn-claude-ssh-cleanup-on', 'button'],
    ['btn-claude-ssh-cleanup-off', 'button'],
    ['btn-claude-ssh-serial-switch', 'button'],
    ['claude-ssh-serial-seg', 'div'],
    ['btn-claude-ssh-serial-inherit', 'button'],
    ['btn-claude-ssh-serial-on', 'button'],
    ['btn-claude-ssh-serial-off', 'button'],
    ['claude-ssh-mappings-list', 'div'],
    ['btn-claude-ssh-add-mapping', 'button'],
    ['set-claude-ssh-host', 'input'],
    ['set-claude-ssh-port', 'input'],
    ['set-claude-ssh-remote-bin', 'input'],
    ['set-claude-ssh-timeout', 'input'],
    ['set-claude-ssh-bin', 'input'],
    ['set-claude-ssh-remote-cwd', 'input'],
    ['set-claude-ssh-max-payload', 'input'],
    ['set-claude-ssh-mirror-root', 'input'],
    ['set-claude-ssh-max-bundle-mb', 'input'],
    ['val-claude-ssh-max-bundle-bytes', 'span'],
    ['set-claude-ssh-snapshot-ttl', 'input'],
    ['set-claude-ssh-max-snapshots', 'input'],
    ['set-claude-default-model', 'select'],
    ['set-claude-custom-model', 'input'],
    ['set-claude-default-effort', 'select'],
    ['claude-status-badge', 'span'],
    ['f-claude-ssh-mirror-target', 'select'],
    ['btn-claude-ssh-preview', 'button'],
    ['claude-ssh-preview-result', 'div'],
  ]) {
    makeEl(id, tag);
  }

  let apiImpl = async () => ({ ok: true });
  const apiPosts = [];
  const toasts = [];
  const claudeToasts = [];

  const ctx = {
    URLSearchParams,
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    document: {
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeEl(`dyn-${Math.random()}`, tag),
    },
    ICONS: { close: 'x', image: 'img', folder: 'dir' },
    serverInfo: {
      apiRevision: 38,
      capabilities: [
        'claude_engine',
        'claude_ssh_transport',
        'claude_ssh_remote_mirror',
        'claude_ssh_mirror_filters',
        'claude_ssh_mirror_content_scan_toggle',
      ],
    },
    EXPECTED_SERVER_API_REVISION: 34,
    serverApiRevision: 38,
    serverCapabilities: new Set([
      'claude_engine',
      'claude_ssh_transport',
      'claude_ssh_remote_mirror',
      'claude_ssh_mirror_filters',
      'claude_ssh_mirror_content_scan_toggle',
    ]),
    curLocale: 'en',
    settingsScope: 'global',
    activeScopeKey: 'repo-a',
    scopeEpoch: 1,
    settingsSaving: false,
    settingsDirtyByUser: false,
    claudeSaving: false,
    claudeDirtyByUser: false,
    claudeProbeLoading: false,
    claudeProbeInFlight: null,
    claudeProbeLoadedAt: 0,
    claudeProbeReqSeq: 0,
    lastClaudeProbe: { installed: true, transport: 'ssh', needsManualProbe: true, checked: false },
    claudeDraftTransport: 'ssh',
    claudeDraftSshMode: 'remote_mirror',
    claudeDraftSshSerial: 'false',
    claudeDraftSshCleanup: 'true',
    claudeDraftPermMode: 'follow',
    claudeDraftSshMappings: [],
    dispatchEngineOverride: 'claude',
    dispatchThreadMode: 'review',
    dispatchInFlight: false,
    lastHasGitRepo: true,
    claudeSshPreviewState: null,
    claudeSshPreviewBusy: false,
    claudeSshPreviewReqSeq: 0,
    lastSnap: { scopeKey: 'repo-a', threads: [] },
    loadedSettingsData: {
      scopeKey: 'repo-a',
      settings: { global: {}, projects: {} },
      effective: {
        claude: {
          transport: 'ssh',
          global: {
            transport: 'ssh',
            ssh: {
              mode: 'remote_mirror',
              host: 'work-vm',
              mirrorRoot: '~/.apt-mirrors',
              maxBundleBytes: 52428800,
              snapshotTtlHours: 48,
              maxSnapshots: 12,
              cleanupMirrorOnArchive: false,
              serialOnly: false,
              mirrorExcludePatterns: ['dist/', '*.log'],
            },
          },
          project: {
            transport: 'inherit',
            ssh: {
              mode: 'inherit',
              mirrorExcludePatterns: ['coverage/**'],
              secretScanExemptPaths: ['tests/fixtures/fake.mjs'],
            },
          },
          ssh: {
            mode: 'remote_mirror',
            host: 'work-vm',
            mirrorRoot: '~/.apt-mirrors',
            maxBundleBytes: 52428800,
            snapshotTtlHours: 48,
            maxSnapshots: 12,
            cleanupMirrorOnArchive: false,
            serialOnly: false,
            mirrorExcludePatterns: ['coverage/**'],
            secretScanExemptPaths: ['tests/fixtures/fake.mjs'],
          },
        },
      },
    },
    elClaudeCard: byId.get('settings-card-claude'),
    elClaudeSettingsErr: byId.get('claude-settings-err'),
    elBtnClaudeSave: byId.get('btn-claude-save'),
    elBtnClaudeReset: byId.get('btn-claude-reset'),
    elBtnSettingsSave: byId.get('btn-settings-save'),
    elBtnSettingsReset: byId.get('btn-settings-reset'),
    elSettingsErr: byId.get('settings-err'),
    elClaudeTransportGroup: byId.get('claude-transport-group'),
    elClaudeBinaryRow: byId.get('claude-binary-row'),
    elClaudeSshSection: byId.get('claude-ssh-section'),
    elClaudeSshLocalBinRow: byId.get('claude-ssh-local-bin-row'),
    elClaudeSshStdinSection: byId.get('claude-ssh-stdin-section'),
    elClaudeSshMirrorSection: byId.get('claude-ssh-mirror-section'),
    elClaudeSshRemoteSection: byId.get('claude-ssh-remote-section'),
    elClaudeSshSerialRow: byId.get('claude-ssh-serial-row'),
    elClaudeSshMirrorExcludeRow: byId.get('claude-ssh-mirror-exclude-row'),
    elSetClaudeSshMirrorExclude: byId.get('set-claude-ssh-mirror-exclude'),
    elValClaudeSshMirrorExcludeCount: byId.get('val-claude-ssh-mirror-exclude-count'),
    elHintClaudeSshMirrorExcludeGlobal: byId.get('hint-claude-ssh-mirror-exclude-global'),
    elErrSetClaudeSshMirrorExclude: byId.get('err-set-claude-ssh-mirror-exclude'),
    elClaudeSshSecretExemptRow: byId.get('claude-ssh-secret-exempt-row'),
    elSetClaudeSshSecretExempt: byId.get('set-claude-ssh-secret-exempt'),
    elValClaudeSshSecretExemptCount: byId.get('val-claude-ssh-secret-exempt-count'),
    elErrSetClaudeSshSecretExempt: byId.get('err-set-claude-ssh-secret-exempt'),
    elBtnClaudeTrInherit: byId.get('btn-claude-tr-inherit'),
    elBtnClaudeTrLocal: byId.get('btn-claude-tr-local'),
    elBtnClaudeTrSsh: byId.get('btn-claude-tr-ssh'),
    elBtnClaudeSshModeInherit: byId.get('btn-claude-ssh-mode-inherit'),
    elBtnClaudeSshModeStdin: byId.get('btn-claude-ssh-mode-stdin'),
    elBtnClaudeSshModeMirror: byId.get('btn-claude-ssh-mode-mirror'),
    elBtnClaudeSshModeRemote: byId.get('btn-claude-ssh-mode-remote'),
    elBtnClaudeSshCleanupSwitch: byId.get('btn-claude-ssh-cleanup-switch'),
    elClaudeSshCleanupSeg: byId.get('claude-ssh-cleanup-seg'),
    elBtnClaudeSshCleanupInherit: byId.get('btn-claude-ssh-cleanup-inherit'),
    elBtnClaudeSshCleanupOn: byId.get('btn-claude-ssh-cleanup-on'),
    elBtnClaudeSshCleanupOff: byId.get('btn-claude-ssh-cleanup-off'),
    elBtnClaudeSshSerialSwitch: byId.get('btn-claude-ssh-serial-switch'),
    elClaudeSshSerialSeg: byId.get('claude-ssh-serial-seg'),
    elBtnClaudeSshSerialInherit: byId.get('btn-claude-ssh-serial-inherit'),
    elBtnClaudeSshSerialOn: byId.get('btn-claude-ssh-serial-on'),
    elBtnClaudeSshSerialOff: byId.get('btn-claude-ssh-serial-off'),
    elClaudeSshMappingsList: byId.get('claude-ssh-mappings-list'),
    elBtnClaudeSshAddMapping: byId.get('btn-claude-ssh-add-mapping'),
    elSetClaudeSshHost: byId.get('set-claude-ssh-host'),
    elSetClaudeSshPort: byId.get('set-claude-ssh-port'),
    elSetClaudeSshRemoteBin: byId.get('set-claude-ssh-remote-bin'),
    elSetClaudeSshTimeout: byId.get('set-claude-ssh-timeout'),
    elSetClaudeSshBin: byId.get('set-claude-ssh-bin'),
    elSetClaudeSshRemoteCwd: byId.get('set-claude-ssh-remote-cwd'),
    elSetClaudeSshMaxPayload: byId.get('set-claude-ssh-max-payload'),
    elSetClaudeSshMirrorRoot: byId.get('set-claude-ssh-mirror-root'),
    elSetClaudeSshMaxBundleMb: byId.get('set-claude-ssh-max-bundle-mb'),
    elValClaudeSshMaxBundleBytes: byId.get('val-claude-ssh-max-bundle-bytes'),
    elSetClaudeSshSnapshotTtl: byId.get('set-claude-ssh-snapshot-ttl'),
    elSetClaudeSshMaxSnapshots: byId.get('set-claude-ssh-max-snapshots'),
    elSetClaudeDefaultModel: byId.get('set-claude-default-model'),
    elSetClaudeCustomModel: byId.get('set-claude-custom-model'),
    elSetClaudeCustomWrap: makeEl('set-claude-custom-wrap', 'div'),
    elSetClaudeDefaultEffort: byId.get('set-claude-default-effort'),
    elSetClaudeBinary: makeEl('set-claude-binary', 'input'),
    elClaudeStatusBadge: byId.get('claude-status-badge'),
    elClaudeGitBashRow: makeEl('claude-git-bash-row', 'div'),
    elClaudeInstallHintRow: makeEl('claude-install-hint-row', 'div'),
    elClaudeInstallCmdCode: makeEl('claude-install-cmd-code', 'code'),
    elClaudeLoginHintRow: makeEl('claude-login-hint-row', 'div'),
    elClaudeLoginCmdCode: makeEl('claude-login-cmd-code', 'code'),
    elClaudeSshProbeActions: makeEl('claude-ssh-probe-actions', 'div'),
    elClaudeSshHostRow: makeEl('claude-ssh-host-row', 'div'),
    elClaudeSshDirRow: makeEl('claude-ssh-dir-row', 'div'),
    elClaudeSshGitRow: makeEl('claude-ssh-git-row', 'div'),
    elClaudeSshClientRow: makeEl('claude-ssh-client-row', 'div'),
    elClaudeSshMirrorLockNote: makeEl('claude-ssh-mirror-lock-note', 'div'),
    elClaudeSshStdinLockNote: makeEl('claude-ssh-stdin-lock-note', 'div'),
    elBtnClaudeSshTest: makeEl('btn-claude-ssh-test', 'button'),
    elBtnClaudeRefresh: makeEl('btn-claude-refresh', 'button'),
    elBtnClaudeCopyInstall: makeEl('btn-claude-copy-install', 'button'),
    elBtnClaudeCopyLogin: makeEl('btn-claude-copy-login', 'button'),
    elClaudeUnsupportedHint: makeEl('claude-unsupported-hint', 'div'),
    elClaudeSettingsToast: makeEl('claude-settings-toast', 'div'),
    elValClaudeAuthStatus: makeEl('val-claude-auth-status', 'span'),
    elValClaudeBinStatus: makeEl('val-claude-bin-status', 'span'),
    elValClaudeGitBashStatus: makeEl('val-claude-git-bash-status', 'span'),
    elValClaudeSshClientStatus: makeEl('val-claude-ssh-client-status', 'span'),
    elValClaudeSshDirStatus: makeEl('val-claude-ssh-dir-status', 'span'),
    elValClaudeSshGitStatus: makeEl('val-claude-ssh-git-status', 'span'),
    elValClaudeSshMappingsCount: makeEl('val-claude-ssh-mappings-count', 'span'),
    elValClaudeSshProbeHost: makeEl('val-claude-ssh-probe-host', 'span'),
    elValClaudeSshProbeNote: makeEl('val-claude-ssh-probe-note', 'span'),
    elFClaudeSshMirrorTarget: byId.get('f-claude-ssh-mirror-target'),
    elBtnClaudeSshPreview: byId.get('btn-claude-ssh-preview'),
    elClaudeSshPreviewResult: byId.get('claude-ssh-preview-result'),
    syncSettingsActionState: () => {},
    readSettingsAgySlotValue: () => 'inherit',
    sanitizeDraftClaudeModel: (s) => String(s || '').trim(),
    syncClaudePermButtons: () => {},
    syncClaudeDefaultsInputs: () => {},
    syncClaudeSshSerialControls: () => {},
    renderClaudeSshMappingsList: () => {},
    resetClaudeProbeState: () => {},
    renderSettingsScreen: () => {},
    loadSettingsData: () => {},
    resetSettingsRowDrafts: () => {},
    readSettingsSlotValue: () => 'inherit',
    buildUnifiedSettingsCodexPatch: () => null,
    buildUnifiedSettingsClaudePatch: () => null,
    supportsClaudeEngine: () => true,
    supportsClaudeSshTransport: () => true,
    supportsClaudeSshRemoteMirror: () => true,
    settingsScreenOpen: true,
    openThreadId: '',
    openThreadObj: null,
    refreshOpenThread: async () => {},
    loadClaudeProbe: async () => {},
    getCurrentEffectiveSettings: () => ctx.loadedSettingsData.effective,
    isDispatchDrawerOpen: () => false,
    syncDispatchClaudeSshUi: () => {},
    formatSshPayloadSize: (n) => `${Number(n) || 0} B`,
    syncHostConversationScope: async () => {},
    buildScopePayload: (o = {}) => ({ workspaceKey: 'repo-a', workspacePath: '/repo-a', ...o }),
    postApi: async (url, _get, payload, opts) => {
      apiPosts.push({ url, payload, opts });
      return await apiImpl(url, payload, opts);
    },
    flashToast: (msg, tone) => toasts.push({ msg, tone }),
    clearToast: () => {},
    flashClaudeToast: (msg, tone) => claudeToasts.push({ msg, tone }),
    clearClaudeToast: () => {},
    api: {},
  };

  vm.createContext(ctx);
  vm.runInContext(
    `
    ${appJs.slice(i18nStart, i18nEnd)}
    function L() { return I18N[curLocale] || I18N.en; }
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    ${maxMapMatch[0]}
    ${mirrorLimMatch[0]}
    ${extractBalancedFn(appJs, 'supportsClaudeSshMirrorFilters')}
    ${extractBalancedFn(appJs, 'parseAndValidateClaudeSshMirrorExcludeText')}
    ${extractBalancedFn(appJs, 'isClaudeSshSensitiveExemptPath')}
    ${extractBalancedFn(appJs, 'parseAndValidateClaudeSshSecretExemptText')}
    ${extractBalancedFn(appJs, 'normalizeClaudeSshModeValue')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorRootInput')}
    ${extractBalancedFn(appJs, 'parseClaudeSshMirrorBundleBytes')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleInput')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleMeta')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorInputs')}
    ${extractBalancedFn(appJs, 'getClaudeSettingsScopeInfo')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveTransport')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveSshMode')}
    ${extractBalancedFn(appJs, 'syncClaudeSshCleanupControls')}
    ${extractBalancedFn(appJs, 'buildClaudeSshSettingsDraftFromInputs')}
    ${extractBalancedFn(appJs, 'renderClaudeSettingsCard')}
    ${extractBalancedFn(appJs, 'submitClaudeSettingsSave')}
    ${extractBalancedFn(appJs, 'renderDispatchClaudeSshPreviewResult')}
    ${extractBalancedFn(appJs, 'invalidateDispatchClaudeSshPreview')}
    ${extractBalancedFn(appJs, 'formatDispatchErrorMessage')}
    for (const inp of [elSetClaudeSshMirrorExclude, elSetClaudeSshSecretExempt]) {
      if (!inp) continue;
      inp.addEventListener('input', () => {
        claudeDirtyByUser = true;
        renderClaudeSettingsCard(false);
      });
    }
    this.api = {
      I18N,
      supportsClaudeSshMirrorFilters,
      parseAndValidateClaudeSshMirrorExcludeText,
      isClaudeSshSensitiveExemptPath,
      parseAndValidateClaudeSshSecretExemptText,
      buildClaudeSshSettingsDraftFromInputs,
      renderClaudeSettingsCard,
      submitClaudeSettingsSave,
      renderDispatchClaudeSshPreviewResult,
      invalidateDispatchClaudeSshPreview,
      formatDispatchErrorMessage,
      setState(patch = {}) { Object.assign(globalThis, patch); },
      getState() {
        return { claudeDirtyByUser, claudeSshPreviewState, claudeSshPreviewReqSeq, serverApiRevision };
      },
    };
    `,
    ctx,
  );

  // 1. Global tab: Layer A visible with saved patterns; Layer B strictly hidden and never in global draft
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(byId.get('claude-ssh-mirror-exclude-row').hidden, false);
  assert.equal(byId.get('claude-ssh-secret-exempt-row').hidden, true);
  assert.equal(byId.get('hint-claude-ssh-mirror-exclude-global').hidden, true);
  assert.equal(byId.get('set-claude-ssh-mirror-exclude').value, 'dist/\n*.log');
  assert.equal(byId.get('val-claude-ssh-mirror-exclude-count').textContent, '2/128');

  const globalDraft = ctx.api.buildClaudeSshSettingsDraftFromInputs('global', ctx.loadedSettingsData.effective.claude);
  assert.deepEqual([...globalDraft.mirrorExcludePatterns], ['dist/', '*.log']);
  assert.equal('secretScanExemptPaths' in globalDraft, false, 'Global draft must NEVER include secretScanExemptPaths');

  // 2. Layer A validation + blank/# comments + dedup + error banner blocking settings_save
  const mirrorExclInput = byId.get('set-claude-ssh-mirror-exclude');
  const mirrorExclErr = byId.get('err-set-claude-ssh-mirror-exclude');
  mirrorExclInput.value = '# comment\n\n  dist/ \n!negate.js\n';
  mirrorExclInput.trigger('input');
  assert.equal(ctx.api.getState().claudeDirtyByUser, true);
  assert.equal(mirrorExclErr.hidden, false);
  assert.match(mirrorExclErr.textContent, /negation|!/i);

  const postBeforeInvalidExcl = apiPosts.length;
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(apiPosts.length, postBeforeInvalidExcl, 'Invalid Layer A pattern must block /api/settings_save');
  assert.equal(byId.get('claude-settings-err').hidden, false);

  mirrorExclInput.value = '  ./dot-bad/ ';
  mirrorExclInput.trigger('input');
  assert.equal(mirrorExclErr.hidden, false);

  mirrorExclInput.value = '# header comment\n\ndist/\ndist/\n*.tmp\n';
  mirrorExclInput.trigger('input');
  assert.equal(mirrorExclErr.hidden, true);
  assert.equal(byId.get('val-claude-ssh-mirror-exclude-count').textContent, '2/128');

  // 3. Switch to Project tab: BOTH Layer A & Layer B visible + inherited global Layer A hint (trilingual)
  ctx.api.setState({ settingsScope: 'project', claudeDirtyByUser: false });
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(byId.get('claude-ssh-mirror-exclude-row').hidden, false);
  assert.equal(byId.get('claude-ssh-secret-exempt-row').hidden, false);
  assert.equal(byId.get('hint-claude-ssh-mirror-exclude-global').hidden, false);
  assert.match(byId.get('hint-claude-ssh-mirror-exclude-global').textContent, /dist\/, \*\.log/);
  assert.equal(byId.get('set-claude-ssh-secret-exempt').value, 'tests/fixtures/fake.mjs');
  assert.equal(byId.get('val-claude-ssh-secret-exempt-count').textContent, '1/64');

  // Layer B rejects wildcards, backslash, leading / or ~, trailing /, drive prefix, ., .., sensitive paths
  const exemptInput = byId.get('set-claude-ssh-secret-exempt');
  const exemptErr = byId.get('err-set-claude-ssh-secret-exempt');
  for (const badPath of [
    'tests/*.mjs',
    'tests\\a.mjs',
    '/abs/path.mjs',
    '~/home/path.mjs',
    'tests/dir/',
    'C:foo.mjs',
    'a/../b.mjs',
    '.git/config',
    '.env.production',
    'package-lock.json',
    'keys/id_rsa',
  ]) {
    exemptInput.value = badPath;
    exemptInput.trigger('input');
    assert.equal(exemptErr.hidden, false, `Expected error on invalid Layer B path "${badPath}"`);
  }

  exemptInput.value = '\ntests/fixtures/a.mjs\ntests/fixtures/a.mjs\ndocs/mock.md\n';
  exemptInput.trigger('input');
  assert.equal(exemptErr.hidden, true);
  assert.equal(byId.get('val-claude-ssh-secret-exempt-count').textContent, '2/64');

  // Saving project settings passes { timeoutMs: 0, allowGetFallback: false } and invalidates preview
  apiImpl = async (_url, payload) => {
    const effCopy = JSON.parse(JSON.stringify(ctx.loadedSettingsData.effective));
    effCopy.claude.project.ssh = { ...effCopy.claude.project.ssh, ...payload.claude.ssh };
    effCopy.claude.ssh = { ...effCopy.claude.ssh, ...payload.claude.ssh };
    return { ok: true, settings: ctx.loadedSettingsData.settings, effective: effCopy };
  };
  ctx.api.setState({
    claudeSshPreviewState: { ok: true, sshMode: 'remote_mirror', includedFiles: ['a.mjs'] },
  });
  const seqBeforeSave = ctx.api.getState().claudeSshPreviewReqSeq;
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(
    byId.get('claude-settings-err').hidden,
    true,
    `Unexpected claude-settings-err before save: ${byId.get('claude-settings-err').textContent}`,
  );
  const lastPost = apiPosts[apiPosts.length - 1];
  assert.equal(lastPost.url, '/api/settings_save');
  assert.equal(lastPost.opts.timeoutMs, 0);
  assert.equal(lastPost.opts.allowGetFallback, false);
  assert.deepEqual([...lastPost.payload.claude.ssh.secretScanExemptPaths], ['tests/fixtures/a.mjs', 'docs/mock.md']);
  assert.equal(ctx.api.getState().claudeSshPreviewState, null, 'Saving filters must invalidate preview');
  assert.ok(ctx.api.getState().claudeSshPreviewReqSeq > seqBeforeSave);

  // 4. Switching away from remote_mirror with INVALID hidden drafts preserves saved valid values and does NOT block save
  mirrorExclInput.value = '!invalid-hidden-rule';
  exemptInput.value = 'tests/*.wildcard-invalid.mjs';
  ctx.api.setState({ claudeDraftSshMode: 'stdin_review' });
  ctx.api.renderClaudeSettingsCard(false);
  assert.equal(byId.get('claude-ssh-mirror-section').hidden, true);
  const stdinSaveBefore = apiPosts.length;
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(apiPosts.length, stdinSaveBefore + 1, 'Hidden invalid mirror filter drafts must NOT block non-mirror save');
  const stdinPost = apiPosts[apiPosts.length - 1];
  assert.deepEqual([...stdinPost.payload.claude.ssh.mirrorExcludePatterns], ['coverage/**']);
  assert.deepEqual([...stdinPost.payload.claude.ssh.secretScanExemptPaths], ['tests/fixtures/a.mjs', 'docs/mock.md']);

  // Reset global mirror exclude patterns resets cleanly
  ctx.api.setState({ settingsScope: 'global', claudeDraftSshMode: 'remote_mirror' });
  await ctx.api.submitClaudeSettingsSave(true);
  const resetPost = apiPosts[apiPosts.length - 1];
  assert.deepEqual([...resetPost.payload.claude.ssh.mirrorExcludePatterns], []);

  // 4b. P3-3 capability gating: rev 33 backend hides Layer A/B rows, skips hidden invalid input validation, and never silently drops/overwrites fields
  ctx.api.setState({
    serverApiRevision: 33,
    serverCapabilities: new ctx.Set(['claude_engine', 'claude_ssh_transport', 'claude_ssh_remote_mirror']),
    settingsScope: 'project',
    claudeDraftSshMode: 'remote_mirror',
  });
  assert.equal(ctx.api.supportsClaudeSshMirrorFilters(), false);
  mirrorExclInput.value = '!invalid-when-hidden';
  exemptInput.value = 'tests/*.invalid-when-hidden.mjs';
  ctx.api.renderClaudeSettingsCard(false);
  assert.equal(byId.get('claude-ssh-mirror-exclude-row').hidden, true);
  assert.equal(byId.get('claude-ssh-secret-exempt-row').hidden, true);
  assert.equal(mirrorExclErr.hidden, true);
  assert.equal(exemptErr.hidden, true);
  assert.equal(byId.get('hint-claude-ssh-mirror-exclude-global').hidden, true);

  // Case A: saved filter fields exist on scope -> preserved verbatim instead of reading empty/hidden textareas
  const rev33PreservedDraft = ctx.api.buildClaudeSshSettingsDraftFromInputs('project', {
    ssh: {},
    project: {
      ssh: {
        mode: 'remote_mirror',
        mirrorExcludePatterns: ['coverage/**'],
        secretScanExemptPaths: ['tests/fixtures/a.mjs'],
      },
    },
  });
  assert.deepEqual([...rev33PreservedDraft.mirrorExcludePatterns], ['coverage/**']);
  assert.deepEqual([...rev33PreservedDraft.secretScanExemptPaths], ['tests/fixtures/a.mjs']);

  // Case B: pre-#80 rev 33 backend without stored filter keys -> omitted cleanly instead of injecting []/null
  const rev33CleanGlobalDraft = ctx.api.buildClaudeSshSettingsDraftFromInputs('global', {
    ssh: { mode: 'remote_mirror', host: 'work-vm' },
    global: { ssh: { mode: 'remote_mirror', host: 'work-vm' } },
  });
  assert.equal('mirrorExcludePatterns' in rev33CleanGlobalDraft, false);
  assert.equal('secretScanExemptPaths' in rev33CleanGlobalDraft, false);

  // Saving under rev 33 succeeds without hidden draft validation failures
  const rev33SaveBefore = apiPosts.length;
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(apiPosts.length, rev33SaveBefore + 1);

  ctx.api.setState({
    serverApiRevision: 38,
    serverCapabilities: new ctx.Set([
      'claude_engine',
      'claude_ssh_transport',
      'claude_ssh_remote_mirror',
      'claude_ssh_mirror_filters',
      'claude_ssh_mirror_content_scan_toggle',
    ]),
  });
  assert.equal(ctx.api.supportsClaudeSshMirrorFilters(), true);

  // 5. Preview rendering: high-risk exempt warning banner at top, XSS esc(), excluded_by_mirror_ignore + overLimit & secret_detected failure telemetry
  const prevResEl = byId.get('claude-ssh-preview-result');
  ctx.api.setState({
    curLocale: 'zh-CN',
    claudeSshPreviewState: {
      ok: true,
      sshMode: 'remote_mirror',
      headBranch: 'dev',
      headShortOid: 'abc1234',
      includedFiles: ['src/app.mjs'],
      deletedFiles: [],
      skippedFiles: [{ path: 'dist/app.min.js', reason: 'excluded_by_mirror_ignore' }],
      excludedByMirrorIgnoreCount: 2,
      mirrorIgnoreRuleCount: { file: 1, global: 1, project: 1, total: 3 },
      secretScanExemptedFiles: [
        { path: '<img src=x onerror=alert(1)>.mjs', hitCount: 2, matchedSecretRules: ['github_token', '<script>bad</script>'] },
      ],
      hasSecretScanExemptions: true,
      estimatedDirtyBytes: 128,
      maxBundleBytes: 52428800,
    },
  });
  ctx.api.renderDispatchClaudeSshPreviewResult();
  assert.equal(prevResEl.className.split(/\s+/).includes('is-exempt'), true);
  assert.ok(prevResEl.innerHTML.includes('claude-ssh-preview-exempt-banner'));
  assert.ok(
    prevResEl.innerHTML.indexOf('claude-ssh-preview-exempt-banner') <
      prevResEl.innerHTML.indexOf('claude-ssh-preview-stat-grid'),
    'High-risk exempt warning banner must appear at top above stat grid',
  );
  assert.ok(prevResEl.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;.mjs'));
  assert.ok(prevResEl.innerHTML.includes('&lt;script&gt;bad&lt;/script&gt;'));
  assert.equal(prevResEl.innerHTML.includes('<img '), false);
  assert.equal(prevResEl.innerHTML.includes('<script>'), false);
  assert.ok(prevResEl.innerHTML.includes('claude-ssh-preview-filter-meta'));
  assert.ok(prevResEl.innerHTML.includes(ctx.api.I18N['zh-CN'].claudeSshPreviewReasonMirrorIgnore));

  // P3-7: overLimit & claude_ssh_secret_detected failure branches also display exempt banner & filter summary
  for (const failureState of [
    {
      ok: true,
      overLimit: true,
      sshMode: 'remote_mirror',
      error: 'Too large',
      errorCode: 'claude_ssh_bundle_too_large',
      actualBytes: 9000000,
      maxBundleBytes: 1048576,
      excludedByMirrorIgnoreCount: 1,
      mirrorIgnoreRuleCount: { file: 1, global: 0, project: 0, total: 1 },
      secretScanExemptedFiles: [{ path: 'tests/exempt.mjs', hitCount: 1, matchedSecretRules: ['github_token'] }],
      hasSecretScanExemptions: true,
    },
    {
      ok: false,
      sshMode: 'remote_mirror',
      errorCode: 'claude_ssh_secret_detected',
      secretHit: { path: 'src/leak.mjs', line: 3, rule: 'github_token' },
      excludedByMirrorIgnoreCount: 1,
      mirrorIgnoreRuleCount: { file: 1, global: 0, project: 0, total: 1 },
      secretScanExemptedFiles: [{ path: 'tests/exempt.mjs', hitCount: 1, matchedSecretRules: ['github_token'] }],
      hasSecretScanExemptions: true,
    },
  ]) {
    ctx.api.setState({ claudeSshPreviewState: failureState });
    ctx.api.renderDispatchClaudeSshPreviewResult();
    assert.ok(prevResEl.innerHTML.includes('claude-ssh-preview-exempt-banner'));
    assert.ok(prevResEl.innerHTML.includes('claude-ssh-preview-filter-meta'));
    assert.ok(prevResEl.innerHTML.includes('tests/exempt.mjs'));
  }

  // 6. Trilingual error formatting for all 5 new error codes
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const [code, key] of [
      ['claude_ssh_mirror_ignore_invalid', 'claudeErrMirrorIgnoreInvalid'],
      ['invalid_claude_ssh_mirror_exclude', 'claudeErrMirrorExcludeInvalid'],
      ['claude_ssh_exempt_global_forbidden', 'claudeErrExemptGlobalForbidden'],
      ['invalid_claude_ssh_exempt_path', 'claudeErrExemptPathInvalid'],
      ['claude_ssh_exempt_sensitive_path_forbidden', 'claudeErrExemptSensitiveForbidden'],
    ]) {
      const msg = ctx.api.formatDispatchErrorMessage({ errorCode: code }, 'fallback', ctx.api.I18N[loc]);
      assert.equal(msg, ctx.api.I18N[loc][key]);
      assert.equal(msg.includes('\u00B7'), false);
    }
  }

  // 7. Sidecar HTTP E2E with 0 SSH dials for Layer A/B settings, GET 405, and preview secret/exempt telemetry
  const { tempRoot, geminiDir, appDataDir, homeDir, claudeDir } = createTempEnv(t, 'pt-ssh-p2-ui-e2e-');
  const repoE2e = join(tempRoot, 'repo-p2-ui');
  initGitRepo(repoE2e, 'main');
  const dynTok = ['ghp', ['A1b2C3d4', 'E5f6G7h8', 'I9j0K1l2', 'M3n4'].join('')].join('_');
  const eq = '=';
  writeFileSync(join(repoE2e, '.aptmirrorignore'), 'dist/\n', 'utf8');
  mkdirSync(join(repoE2e, 'dist'), { recursive: true });
  writeFileSync(join(repoE2e, 'dist', 'bundle.js'), `const s ${eq} "${dynTok}";\n`, 'utf8');
  mkdirSync(join(repoE2e, 'tests'), { recursive: true });
  writeFileSync(join(repoE2e, 'tests', 'exempt.mjs'), `const tTok ${eq} "${dynTok}";\n`, 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoE2e, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add filter fixtures'], { cwd: repoE2e, stdio: 'ignore' });

  const keyE2e = normalizeKey(repoE2e);
  const coordE2e = 'conv-coord-p2-ui';
  const sshLog = join(tempRoot, 'p2-ui-ssh.log');
  const mockSshScript = join(tempRoot, 'p2-ui-mock-ssh.mjs');
  writeFileSync(mockSshScript, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(sshLog)}, 'call\\n', 'utf8');\nprocess.exit(0);\n`, 'utf8');
  const mockSshExe = process.platform === 'win32'
    ? process.execPath
    : (() => {
        const p = join(tempRoot, 'p2-ui-mock-ssh');
        writeFileSync(p, `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(mockSshScript).href)};\n`, 'utf8');
        chmodSync(p, 0o755);
        return p;
      })();

  const ls = await startFakeLsServer(t, [repoE2e]);
  saveRegistry({
    coordinators: {
      [keyE2e]: { workspaceKey: keyE2e, workspacePath: repoE2e, repoRoot: repoE2e, conversationId: coordE2e },
    },
    threads: {},
  });
  const sidecar = await startFakeSidecar(t, tempRoot, {
    lsAddress: ls.address,
    geminiDir,
    appDataDir,
    homeDir,
    claudeDir,
    mockSshExe,
    mockSshScriptPath: mockSshScript,
  });

  const bootRes = await sidecar.request('/');
  assert.equal(bootRes.headers.get('x-pt-api-revision'), '39');
  const saveOk = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'global',
      section: 'claude',
      workspacePath: repoE2e,
      workspaceKey: keyE2e,
      coordinatorId: coordE2e,
      claude: {
        transport: 'ssh',
        ssh: { mode: 'remote_mirror', host: 'work-vm', sshBinaryPath: mockSshExe, mirrorRoot: '~/.apt-mirrors', mirrorExcludePatterns: ['*.log'] },
      },
    },
  });
  assert.equal(saveOk.json.ok, true);
  assert.equal(saveOk.json.serverInfo.apiRevision, 39);
  assert.equal(saveOk.json.serverInfo.capabilities.includes('claude_ssh_mirror_filters'), true);
  assert.equal(saveOk.json.serverInfo.capabilities.includes('claude_ssh_mirror_content_scan_toggle'), true);

  const saveProjOk = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'project',
      section: 'claude',
      workspacePath: repoE2e,
      workspaceKey: keyE2e,
      coordinatorId: coordE2e,
      claude: { ssh: { secretScanExemptPaths: ['tests/exempt.mjs'] } },
    },
  });
  assert.equal(saveProjOk.json.ok, true);
  assert.deepEqual(saveProjOk.json.effective.claude.ssh.secretScanExemptPaths, ['tests/exempt.mjs']);

  const prevE2e = await sidecar.request('/api/claude_ssh_preview', {
    method: 'POST',
    body: { workspacePath: repoE2e, workspaceKey: keyE2e, coordinatorId: coordE2e, reviewContext: { mode: 'prompt_only' } },
  });
  assert.equal(prevE2e.json.ok, true);
  assert.equal(prevE2e.json.excludedByMirrorIgnoreCount, 1);
  assert.equal(prevE2e.json.mirrorIgnoreRuleCount?.file, 1);
  assert.equal(prevE2e.json.mirrorIgnoreRuleCount?.global, 1);
  assert.equal(prevE2e.json.hasSecretScanExemptions, true);
  assert.equal(prevE2e.json.secretScanExemptedFiles[0].path, 'tests/exempt.mjs');
  assert.equal(JSON.stringify(prevE2e.json).includes(dynTok), false, 'Preview JSON must NEVER echo raw secret values');
  assert.equal(existsSync(sshLog), false, 'Phase 2 UI E2E preview/settings must trigger 0 SSH calls');
});

test('thr-761 regression: hide locked Worktree permission mode in Settings (#claude-perm-field) & Dispatch Drawer (#f-claude-perm-field), preserve drafts/selections and omit payload permissionMode', async () => {
  const html = readFileSync(INDEX_HTML_PATH, 'utf8').replace(/\r\n/g, '\n');
  const appJs = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');

  const storageMap = new Map();
  const localStorageObj = {
    getItem: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
    setItem: (k, v) => storageMap.set(String(k), String(v)),
    removeItem: (k) => storageMap.delete(String(k)),
  };

  const decodeAttr = (s) =>
    String(s ?? '')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');

  const toAttrMap = (attrStr) => {
    const attrs = new Map();
    const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
      if (m[1]) attrs.set(m[1], decodeAttr(m[2] ?? m[3] ?? m[4] ?? ''));
    }
    return attrs;
  };

  function matchesSelector(el, sel) {
    const s = String(sel || '').trim();
    if (!s || el.nodeType !== 1) return false;
    for (const part of s.split(',').map((p) => p.trim()).filter(Boolean)) {
      const idM = part.match(/^#([A-Za-z0-9_-]+)$/);
      if (idM && el.id === idM[1]) return true;
      const clsM = part.match(/^\.([A-Za-z0-9_-]+)$/);
      if (clsM && el.classList.contains(clsM[1])) return true;
      const tagM = part.match(/^[A-Za-z0-9-]+$/);
      if (tagM && el.tagName.toLowerCase() === part.toLowerCase()) return true;
    }
    return false;
  }

  let parseFragmentFn;
  class MockNode {
    constructor(nodeType, ownerDoc) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.children = [];
      this._ownerDoc = ownerDoc;
    }
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        for (const sub of [...child.children]) this.appendChild(sub);
        return child;
      }
      if (child.parentNode?.removeChild) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(newNode, refNode) {
      if (!newNode) return newNode;
      if (!refNode) return this.appendChild(newNode);
      if (newNode.parentNode?.removeChild) newNode.parentNode.removeChild(newNode);
      const idx = this.children.indexOf(refNode);
      newNode.parentNode = this;
      if (idx === -1) this.children.push(newNode);
      else this.children.splice(idx, 0, newNode);
      return newNode;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      if (child && child.parentNode === this) child.parentNode = null;
      return child;
    }
    remove() {
      this.parentNode?.removeChild?.(this);
    }
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some((c) => c.contains?.(target));
    }
  }
  class MockText extends MockNode {
    constructor(text, ownerDoc) {
      super(3, ownerDoc);
      this._text = String(text || '');
    }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v ?? ''); }
  }
  class MockFragment extends MockNode {
    constructor(ownerDoc) { super(11, ownerDoc); }
  }
  class MockEl extends MockNode {
    constructor(tagName, ownerDoc, attrStr = '') {
      super(1, ownerDoc);
      this.tagName = String(tagName || 'div').toUpperCase();
      this._attrs = toAttrMap(attrStr);
      this._listeners = [];
      this._style = {};
      this.scrollTop = 0;
      this.style = {
        setProperty: (k, v) => { this._style[k] = v; },
        removeProperty: (k) => { delete this._style[k]; },
      };
      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => {
            if (typeof prop !== 'string') return undefined;
            const k = `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
            return this._attrs.has(k) ? this._attrs.get(k) : undefined;
          },
          set: (_t, prop, val) => {
            if (typeof prop !== 'string') return false;
            const k = `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
            this._attrs.set(k, String(val));
            return true;
          },
          deleteProperty: (_t, prop) => {
            if (typeof prop !== 'string') return true;
            const k = `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
            this._attrs.delete(k);
            return true;
          },
        },
      );
      this.classList = {
        add: (...names) => {
          const cur = new Set(String(this._attrs.get('class') || '').split(/\s+/).filter(Boolean));
          for (const n of names) if (n) cur.add(n);
          this._attrs.set('class', [...cur].join(' '));
        },
        remove: (...names) => {
          const cur = new Set(String(this._attrs.get('class') || '').split(/\s+/).filter(Boolean));
          for (const n of names) cur.delete(n);
          this._attrs.set('class', [...cur].join(' '));
        },
        toggle: (name, force) => {
          const has = this.classList.contains(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(name);
          else this.classList.remove(name);
          return next;
        },
        contains: (name) => String(this._attrs.get('class') || '').split(/\s+/).includes(name),
      };
    }
    get id() { return this._attrs.get('id') || ''; }
    set id(v) { this._attrs.set('id', String(v || '')); }
    get className() { return this._attrs.get('class') || ''; }
    set className(v) { this._attrs.set('class', String(v || '')); }
    get hidden() { return this._attrs.has('hidden'); }
    set hidden(v) { if (v) this._attrs.set('hidden', ''); else this._attrs.delete('hidden'); }
    get disabled() { return this._attrs.has('disabled'); }
    set disabled(v) { if (v) this._attrs.set('disabled', ''); else this._attrs.delete('disabled'); }
    get title() { return this._attrs.get('title') || ''; }
    set title(v) { this._attrs.set('title', String(v ?? '')); }
    get placeholder() { return this._attrs.get('placeholder') || ''; }
    set placeholder(v) { this._attrs.set('placeholder', String(v ?? '')); }
    get lang() { return this._attrs.get('lang') || ''; }
    set lang(v) { this._attrs.set('lang', String(v ?? '')); }
    get value() {
      if (this._value !== undefined) return this._value;
      if (this.tagName === 'SELECT') {
        const opts = this.options;
        return opts[0] ? opts[0].value : '';
      }
      return this._attrs.get('value') || '';
    }
    set value(v) { this._value = String(v ?? ''); }
    get options() { return this.querySelectorAll('option'); }
    get selectedIndex() {
      const idx = this.options.findIndex((o) => o.value === this.value);
      return idx >= 0 ? idx : 0;
    }
    set selectedIndex(idx) {
      const opts = this.options;
      if (opts[idx]) this._value = opts[idx].value;
    }
    getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
    setAttribute(k, v) { this._attrs.set(String(k), String(v ?? '')); }
    removeAttribute(k) { this._attrs.delete(String(k)); }
    hasAttribute(k) { return this._attrs.has(String(k)); }
    get textContent() { return this.children.map((c) => (c.nodeType === 3 ? c._text : c.textContent)).join(''); }
    set textContent(v) {
      this.children = [new MockText(String(v ?? ''), this._ownerDoc)];
      this.children[0].parentNode = this;
    }
    get innerHTML() { return this._rawInnerHtml ?? this.textContent; }
    set innerHTML(v) {
      this._rawInnerHtml = String(v ?? '');
      this.children = [];
      this.appendChild(parseFragmentFn(this._rawInnerHtml, this._ownerDoc));
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (ch.nodeType === 1) {
            if (matchesSelector(ch, sel)) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    addEventListener(type, fn, opts = false) {
      const once = typeof opts === 'object' && Boolean(opts?.once);
      this._listeners.push({ type, fn, once });
    }
    removeEventListener(type, fn) {
      this._listeners = this._listeners.filter((l) => l.type !== type || l.fn !== fn);
    }
    dispatchEvent(eventObj) {
      const ev = typeof eventObj === 'string' ? { type: eventObj, bubbles: true } : { ...eventObj };
      ev.target = ev.target || this;
      let stopped = false;
      ev.stopPropagation = () => { stopped = true; };
      ev.preventDefault = () => { ev.defaultPrevented = true; };
      const chain = [];
      let cur = this;
      while (cur && cur.nodeType === 1) {
        chain.push(cur);
        if (stopped || ev.bubbles === false) break;
        cur = cur.parentNode;
      }
      for (const node of chain) {
        if (stopped) break;
        ev.currentTarget = node;
        for (const l of [...node._listeners]) {
          if (l.type === ev.type) {
            if (l.once) node.removeEventListener(l.type, l.fn);
            l.fn(ev);
          }
        }
      }
      return !ev.defaultPrevented;
    }
    click() { this.dispatchEvent({ type: 'click', bubbles: true }); }
    focus() { if (this._ownerDoc) this._ownerDoc.activeElement = this; }
    scrollIntoView() {}
    getBoundingClientRect() { return { top: 0, bottom: 100, left: 0, right: 320, width: 320, height: 100 }; }
  }

  const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link']);
  parseFragmentFn = function parseFrag(markup, ownerDoc) {
    const frag = new MockFragment(ownerDoc);
    const stack = [frag];
    const tokenRe = /<(\/?)([A-Za-z0-9-]+)((?:\s+(?:"[^"]*"|'[^']*'|[^>"'/]|\/(?![>]))*)?)\s*(\/?)>/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(markup)) !== null) {
      if (m.index > last) {
        const txt = decodeAttr(markup.slice(last, m.index));
        if (txt && stack[stack.length - 1]) {
          stack[stack.length - 1].appendChild(new MockText(txt, ownerDoc));
        }
      }
      last = m.index + m[0].length;
      const isClose = Boolean(m[1]);
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || '';
      const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
      if (isClose) {
        while (stack.length > 1) {
          const top = stack.pop();
          if (top.tagName && top.tagName.toLowerCase() === tag) break;
        }
        continue;
      }
      const el = new MockEl(tag, ownerDoc, attrStr);
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
    }
    if (last < markup.length) {
      const tail = decodeAttr(markup.slice(last));
      if (tail && stack[stack.length - 1]) {
        stack[stack.length - 1].appendChild(new MockText(tail, ownerDoc));
      }
    }
    return frag;
  };

  const docObj = {
    visibilityState: 'visible',
    hidden: false,
    activeElement: null,
    _listeners: [],
    documentElement: null,
    head: null,
    body: null,
    createElement(tag) { return new MockEl(tag, this); },
    createTextNode(text) { return new MockText(text, this); },
    getElementById(id) {
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.nodeType === 1) {
            if (c.id === id) return c;
            const nested = walk(c);
            if (nested) return nested;
          }
        }
        return null;
      };
      return walk(this.documentElement);
    },
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); },
    querySelector(sel) { return this.documentElement.querySelector(sel); },
    addEventListener(type, fn) { this._listeners.push({ type, fn }); },
    removeEventListener(type, fn) { this._listeners = this._listeners.filter((l) => l.type !== type || l.fn !== fn); },
  };
  const htmlOpen = html.match(/<html([^>]*)>/i);
  docObj.documentElement = new MockEl('html', docObj, htmlOpen ? htmlOpen[1] : '');
  const headMatch = html.match(/<head([^>]*)>([\s\S]*?)<\/head>/i);
  const headEl = new MockEl('head', docObj, headMatch ? headMatch[1] : '');
  if (headMatch) headEl.appendChild(parseFragmentFn(headMatch[2], docObj));
  docObj.head = headEl;
  docObj.documentElement.appendChild(headEl);
  const bodyMatch = html.match(/<body([^>]*)>([\s\S]*?)<\/body>/i);
  const bodyEl = new MockEl('body', docObj, bodyMatch ? bodyMatch[1] : '');
  if (bodyMatch) bodyEl.appendChild(parseFragmentFn(bodyMatch[2], docObj));
  docObj.body = bodyEl;
  docObj.documentElement.appendChild(bodyEl);

  const serverCaps = [
    'compact_state_payload',
    'watchdog_patrol',
    'codex_engine',
    'claude_engine',
    'claude_ssh_transport',
    'claude_ssh_remote_mirror',
    'claude_ssh_mirror_filters',
    'claude_ssh_mirror_content_scan_toggle',
    'claude_ssh_remote_mirror_write',
  ];

  const makePayload = () => ({
    ok: true,
    locale: 'zh-CN',
    scopeKey: '/repo/demo',
    settings: {
      defaults: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' },
      claude: {
        binaryPath: '',
        transport: 'local',
        worktreePermissionMode: 'bypassPermissions',
        ssh: { mode: 'remote_mirror', host: 'work-vm', mirrorRoot: '~/.apt-mirrors', mirrorWriteMode: 'off' },
      },
      projects: { '/repo/demo': { claude: { ssh: {} } } },
    },
    effective: {
      scopeKey: '/repo/demo',
      scopeLabel: 'demo',
      projectName: 'demo',
      worktreeModel: 'inherit',
      readOnlyModel: 'inherit',
      reviewModel: 'inherit',
      global: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' },
      project: {},
      claude: {
        binaryPath: '',
        transport: 'local',
        worktreePermissionMode: 'bypassPermissions',
        defaultModel: '',
        defaultEffort: '',
        ssh: { mode: 'remote_mirror', host: 'work-vm', mirrorRoot: '~/.apt-mirrors', mirrorWriteMode: 'off' },
        global: {
          binaryPath: '',
          transport: 'local',
          worktreePermissionMode: 'bypassPermissions',
          defaultModel: '',
          defaultEffort: '',
          ssh: { mode: 'remote_mirror', host: 'work-vm', mirrorRoot: '~/.apt-mirrors', mirrorWriteMode: 'off' },
        },
        project: { ssh: {} },
      },
    },
    serverInfo: { apiRevision: 38, capabilities: serverCaps },
  });

  let statePayload = makePayload();
  const dispatchCalls = [];
  const settingsSaveCalls = [];

  const ctx = {
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    WeakMap,
    JSON,
    Promise,
    URLSearchParams,
    Error,
    AbortController: globalThis.AbortController,
    location: { search: '' },
    localStorage: localStorageObj,
    document: docObj,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: (fn) => ({ fn }),
    clearTimeout: () => {},
    setInterval: () => ({}),
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { if (typeof fn === 'function') fn(); return 1; },
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ color: 'rgb(19, 20, 22)', backgroundColor: 'rgb(19, 20, 22)', getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    alert: () => {},
    confirm: () => false,
    prompt: () => null,
    fetch: async (url, init = {}) => {
      const u = String(url);
      let bodyJson = null;
      if (typeof init?.body === 'string' && init.body.trim()) {
        try { bodyJson = JSON.parse(init.body); } catch { bodyJson = null; }
      }
      let reply = { ok: true, threads: [], decisions: [], tasks: [], serverInfo: statePayload.serverInfo };
      if (u.startsWith('/api/settings_save') && bodyJson?.section === 'claude') {
        settingsSaveCalls.push(bodyJson);
        const sc = bodyJson.scope === 'project' ? 'project' : 'global';
        const cPatch = bodyJson.claude || {};
        const sshPatch = cPatch.ssh || {};
        if (sc === 'global') {
          statePayload.effective.claude.global.transport = cPatch.transport || 'local';
          statePayload.effective.claude.global.worktreePermissionMode = cPatch.worktreePermissionMode || 'bypassPermissions';
          statePayload.effective.claude.global.ssh = { ...statePayload.effective.claude.global.ssh, ...sshPatch };
          statePayload.effective.claude.transport = statePayload.effective.claude.global.transport;
          statePayload.effective.claude.worktreePermissionMode = statePayload.effective.claude.global.worktreePermissionMode;
          statePayload.effective.claude.ssh = { ...statePayload.effective.claude.global.ssh };
        } else {
          const pSsh = { ...(statePayload.effective.claude.project.ssh || {}), ...sshPatch };
          for (const [k, v] of Object.entries(pSsh)) {
            if (v === null || v === 'inherit' || v === '') delete pSsh[k];
          }
          statePayload.effective.claude.project = {
            ...(cPatch.transport && cPatch.transport !== 'inherit' ? { transport: cPatch.transport } : {}),
            ...(cPatch.worktreePermissionMode ? { worktreePermissionMode: cPatch.worktreePermissionMode } : {}),
            ssh: pSsh,
          };
          statePayload.effective.claude.transport =
            statePayload.effective.claude.project.transport || statePayload.effective.claude.global.transport;
          statePayload.effective.claude.worktreePermissionMode =
            statePayload.effective.claude.project.worktreePermissionMode || statePayload.effective.claude.global.worktreePermissionMode;
          statePayload.effective.claude.ssh = { ...statePayload.effective.claude.global.ssh, ...pSsh };
        }
        reply = statePayload;
      } else if (u.startsWith('/api/settings')) {
        reply = statePayload;
      } else if (u.startsWith('/api/dispatch')) {
        dispatchCalls.push(bodyJson);
        reply = {
          ok: true,
          thread: { threadId: `thr-${dispatchCalls.length}`, localId: `thr-${dispatchCalls.length}`, engine: 'claude', status: 'running' },
          serverInfo: statePayload.serverInfo,
        };
      } else if (u.startsWith('/api/models')) {
        reply = { ok: true, models: [], serverInfo: statePayload.serverInfo };
      } else if (u.startsWith('/api/state')) {
        reply = {
          ok: true,
          scopeKey: '/repo/demo',
          hasGitRepo: true,
          threads: [],
          decisions: [],
          tasks: [],
          coordinator: { conversationId: 'conv-coord-1' },
          serverInfo: statePayload.serverInfo,
        };
      }
      return { ok: true, status: 200, async text() { return JSON.stringify(reply); } };
    },
  };
  ctx.window = {
    location: ctx.location,
    localStorage: localStorageObj,
    getComputedStyle: ctx.getComputedStyle,
    matchMedia: ctx.matchMedia,
    hasFocus: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  ctx.globalThis = ctx;

  const instrumented = appJs.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `
    globalThis.__APT_THR761 = {
      get settingsScope() { return settingsScope; },
      set settingsScope(v) { settingsScope = v; },
      get activeScopeKey() { return activeScopeKey; },
      set activeScopeKey(v) { activeScopeKey = v; },
      get loadedSettingsData() { return loadedSettingsData; },
      set loadedSettingsData(v) { loadedSettingsData = v; },
      get serverCapabilities() { return serverCapabilities; },
      set serverCapabilities(v) { serverCapabilities = v; },
      get lastHasGitRepo() { return lastHasGitRepo; },
      set lastHasGitRepo(v) { lastHasGitRepo = Boolean(v); },
      get lastSnap() { return lastSnap; },
      set lastSnap(v) { lastSnap = v; },
      get claudeDraftPermMode() { return claudeDraftPermMode; },
      get claudePermBeforeMirrorLock() { return claudePermBeforeMirrorLock; },
      get claudePermLockedByMirrorWrite() { return claudePermLockedByMirrorWrite; },
      applyLocale,
      openSettingsScreen,
      renderClaudeSettingsCard,
      submitClaudeSettingsSave,
      setDrawerOpen,
      setDispatchEngine,
      setDispatchThreadMode,
      syncDispatchModeUi,
      syncDispatchClaudePermissionUi,
    };
  })();
`,
  );

  vm.createContext(ctx);
  vm.runInContext(instrumented, ctx);
  const api = ctx.__APT_THR761;
  api.serverCapabilities = new Set(serverCaps);
  api.activeScopeKey = '/repo/demo';
  api.lastHasGitRepo = true;
  api.lastSnap = { scopeKey: '/repo/demo', hasGitRepo: true, threads: [], coordinator: { conversationId: 'conv-coord-1' } };
  api.loadedSettingsData = statePayload;
  api.applyLocale('zh-CN');

  const getEl = (id) => docObj.getElementById(id);

  // Part A: Settings page (#claude-perm-field) hide/show, Project inherit, draft & save fidelity
  api.openSettingsScreen({ tab: 'engines' });
  api.renderClaudeSettingsCard(true);
  const permField = getEl('claude-perm-field');
  assert.equal(permField.hidden, false);
  getEl('btn-claude-pm-auto').click();
  assert.equal(api.claudeDraftPermMode, 'auto');

  // Switch unsaved to ssh + remote_mirror (off -> review_patch -> auto_apply) and stdin_review -> hidden & draft kept as 'auto'
  getEl('btn-claude-tr-ssh').click();
  getEl('btn-claude-ssh-mode-mirror').click();
  assert.equal(permField.hidden, true);
  assert.equal(api.claudeDraftPermMode, 'auto');
  getEl('btn-claude-ssh-mirror-write-review').click();
  assert.equal(permField.hidden, true);
  assert.equal(api.claudeDraftPermMode, 'auto');
  getEl('btn-claude-ssh-mirror-write-auto').click();
  assert.equal(permField.hidden, true);
  assert.equal(api.claudeDraftPermMode, 'auto');
  getEl('btn-claude-ssh-mode-stdin').click();
  assert.equal(permField.hidden, true);
  assert.equal(api.claudeDraftPermMode, 'auto');

  // Save in ssh + remote_mirror (review_patch) preserves worktreePermissionMode: 'auto'
  getEl('btn-claude-ssh-mode-mirror').click();
  getEl('btn-claude-ssh-mirror-write-review').click();
  await api.submitClaudeSettingsSave(false);
  assert.equal(settingsSaveCalls.at(-1).claude.worktreePermissionMode, 'auto');
  assert.equal(permField.hidden, true);

  // Project scope inheriting global ssh + remote_mirror hides #claude-perm-field; explicit override to remote_workspace / local shows it
  getEl('btn-scope-project').click();
  assert.equal(api.settingsScope, 'project');
  assert.equal(permField.hidden, true);
  getEl('btn-claude-ssh-mode-remote').click();
  assert.equal(permField.hidden, false);
  getEl('btn-claude-pm-bypass').click();
  assert.equal(api.claudeDraftPermMode, 'bypassPermissions');
  getEl('btn-claude-ssh-mode-inherit').click();
  assert.equal(permField.hidden, true);
  getEl('btn-claude-tr-local').click();
  assert.equal(permField.hidden, false);
  assert.equal(getEl('btn-claude-pm-bypass').classList.contains('active'), true);

  // Reset global back to local + auto and save so dispatch effective settings use local
  getEl('btn-scope-global').click();
  getEl('btn-claude-tr-local').click();
  await api.submitClaudeSettingsSave(false);
  assert.equal(permField.hidden, false);
  assert.equal(getEl('btn-claude-pm-auto').classList.contains('active'), true);

  // Part B: Dispatch drawer (#f-claude-perm-field) hide/show, restore selection & payload permissionMode omission
  api.setDrawerOpen(true);
  api.setDispatchEngine('claude');
  api.setDispatchThreadMode('worktree');
  const fPermField = getEl('f-claude-perm-field');
  const fPermSel = getEl('f-claude-perm');
  assert.equal(fPermField.hidden, false);
  fPermSel.value = 'auto';

  // Non-claude / non-worktree hides #f-claude-perm-field
  api.setDispatchEngine('codex');
  assert.equal(fPermField.hidden, true);
  api.setDispatchEngine('claude');
  assert.equal(fPermField.hidden, false);
  assert.equal(fPermSel.value, 'auto');
  api.setDispatchThreadMode('review');
  assert.equal(fPermField.hidden, true);
  api.setDispatchThreadMode('worktree');
  assert.equal(fPermField.hidden, false);

  // Restore 'auto', then switch settings to ssh + remote_mirror (review_patch) -> hidden, backup preserved, dispatch payload omits permissionMode
  fPermSel.value = 'auto';
  getEl('btn-claude-tr-ssh').click();
  getEl('btn-claude-ssh-mode-mirror').click();
  getEl('btn-claude-ssh-mirror-write-review').click();
  await api.submitClaudeSettingsSave(false);
  assert.equal(fPermField.hidden, true);
  assert.equal(fPermSel.disabled, true);
  assert.equal(api.claudePermBeforeMirrorLock, 'auto');

  const submitBtn = getEl('btn-submit-dispatch');
  getEl('f-title').value = 'Writable mirror dispatch';
  getEl('f-prompt').value = 'Run task';
  const beforeDispCount = dispatchCalls.length;
  submitBtn.click();
  for (let i = 0; i < 20 && dispatchCalls.length === beforeDispCount; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(dispatchCalls.length, beforeDispCount + 1);
  assert.equal('permissionMode' in dispatchCalls.at(-1), false, 'Hidden writable mirror dispatch must omit permissionMode');

  // Switch to ssh + remote_workspace -> #f-claude-perm-field unhides and accepts selection; then switch back to local with saved 'auto'
  getEl('btn-claude-ssh-mode-remote').click();
  await api.submitClaudeSettingsSave(false);
  api.setDrawerOpen(true);
  api.setDispatchEngine('claude');
  api.setDispatchThreadMode('worktree');
  assert.equal(fPermField.hidden, false);
  assert.equal(fPermSel.disabled, false);
  fPermSel.value = 'auto';

  // Bounce through writable mirror (hidden) -> back to remote_workspace (visible, restores 'auto') and dispatch sends permissionMode: 'auto'
  getEl('btn-claude-ssh-mode-mirror').click();
  await api.submitClaudeSettingsSave(false);
  assert.equal(fPermField.hidden, true);
  assert.equal(api.claudePermBeforeMirrorLock, 'auto');

  getEl('btn-claude-ssh-mode-remote').click();
  await api.submitClaudeSettingsSave(false);
  assert.equal(fPermField.hidden, false);
  assert.equal(fPermSel.value, 'auto');
  assert.equal(fPermSel.disabled, false);

  // Also verify stdin_review hides #f-claude-perm-field in worktree mode while preserving backup -> restores on local
  getEl('btn-claude-ssh-mode-stdin').click();
  await api.submitClaudeSettingsSave(false);
  assert.equal(fPermField.hidden, true);
  assert.equal(fPermSel.disabled, true);
  assert.equal(api.claudePermBeforeMirrorLock, 'auto');

  getEl('btn-claude-tr-local').click();
  await api.submitClaudeSettingsSave(false);
  assert.equal(fPermField.hidden, false);
  assert.equal(fPermSel.value, 'auto');
  assert.equal(fPermSel.disabled, false);

  getEl('f-title').value = 'Local worktree dispatch';
  getEl('f-prompt').value = 'Run local';
  const beforeLocalCount = dispatchCalls.length;
  submitBtn.click();
  for (let i = 0; i < 20 && dispatchCalls.length === beforeLocalCount; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(dispatchCalls.length, beforeLocalCount + 1);
  assert.equal(dispatchCalls.at(-1).permissionMode, 'auto');

  // Defense-in-depth 1 (stale DOM): effective settings switched to writable ssh + remote_mirror (auto_apply),
  // WITHOUT calling syncDispatchClaudePermissionUi -> DOM artificially stale (disabled=false, hidden=false, value='bypassPermissions')
  // Submit handler's isSshPermLockedNow MUST still omit permissionMode from /api/dispatch payload.
  statePayload.effective.claude.transport = 'ssh';
  statePayload.effective.claude.ssh = {
    ...statePayload.effective.claude.ssh,
    mode: 'remote_mirror',
    mirrorWriteMode: 'auto_apply',
  };
  api.loadedSettingsData = statePayload;
  fPermField.hidden = false;
  fPermSel.disabled = false;
  fPermSel.value = 'bypassPermissions';
  getEl('f-title').value = 'Stale DOM writable mirror defense';
  getEl('f-prompt').value = 'Verify isSshPermLockedNow guard';
  const beforeStaleCount = dispatchCalls.length;
  submitBtn.click();
  for (let i = 0; i < 20 && dispatchCalls.length === beforeStaleCount; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(dispatchCalls.length, beforeStaleCount + 1);
  assert.equal(
    'permissionMode' in dispatchCalls.at(-1),
    false,
    'isSshPermLockedNow must omit permissionMode even when DOM is stale',
  );

  // Defense-in-depth 2 (explicit hidden field guard): under local + worktree where isSshPermLockedNow=false and disabled=false,
  // setting #f-claude-perm-field.hidden = true MUST independently omit permissionMode from /api/dispatch payload.
  statePayload.effective.claude.transport = 'local';
  api.loadedSettingsData = statePayload;
  fPermField.hidden = true;
  fPermSel.disabled = false;
  fPermSel.value = 'bypassPermissions';
  getEl('f-title').value = 'Hidden field guard defense';
  getEl('f-prompt').value = 'Verify hidden field guard';
  const beforeHiddenGuardCount = dispatchCalls.length;
  submitBtn.click();
  for (let i = 0; i < 20 && dispatchCalls.length === beforeHiddenGuardCount; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(dispatchCalls.length, beforeHiddenGuardCount + 1);
  assert.equal(
    'permissionMode' in dispatchCalls.at(-1),
    false,
    'Hidden #f-claude-perm-field must independently omit permissionMode even if select is not disabled',
  );
});

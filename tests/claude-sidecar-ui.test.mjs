import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import {
  probeClaudeEnvironment,
  probeWindowsGitBash,
  resetClaudeProbeCache,
} from '../lib/engines/claude-client.mjs';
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

function createTempEnv(t, prefix = 'pt-claude-ui-') {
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
  resetCodexProbeCache();

  t.after(() => {
    resetClaudeProbeCache();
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

function createFakeClaudeCli(tempRoot, { captureDir, loggedIn = true } = {}) {
  const binDir = join(tempRoot, 'claude-bin');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(captureDir, { recursive: true });
  const scriptPath = join(binDir, 'claude-cli.mjs');
  const scriptSrc = `
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('2.1.63 (Claude Code)\\n');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  if (${loggedIn ? 'true' : 'false'}) {
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth' }) + '\\n');
    process.exit(0);
  }
  process.stderr.write('Not logged in\\n');
  process.exit(1);
}
const rawStdin = readFileSync(0, 'utf8');
const turnIdx = args.includes('--resume') ? 2 : 1;
writeFileSync(join(${JSON.stringify(captureDir)}, 'turn-' + turnIdx + '.json'), JSON.stringify({ args, rawStdin }), 'utf8');
const sid = 'claude-sess-test-001';
const out = [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-4-6' }),
  JSON.stringify({
    type: 'assistant',
    message: {
      id: 'msg-' + turnIdx,
      model: 'claude-sonnet-4-6',
      content: [
        { type: 'thinking', thinking: 'Inspecting files for turn ' + turnIdx },
        { type: 'text', text: 'Claude turn ' + turnIdx + ' completed cleanly.' }
      ],
      usage: { input_tokens: 140, cache_creation_input_tokens: 320, cache_read_input_tokens: 480, output_tokens: 60 }
    }
  }),
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    session_id: sid,
    total_cost_usd: 0.0145,
    usage: { input_tokens: 140, cache_creation_input_tokens: 320, cache_read_input_tokens: 480, output_tokens: 60 },
    result: 'Claude turn ' + turnIdx + ' completed cleanly.'
  })
].join('\\n') + '\\n';
process.stdout.write(out);
process.exit(0);
`;
  writeFileSync(scriptPath, scriptSrc, 'utf8');
  let binPath;
  if (process.platform === 'win32') {
    binPath = join(binDir, 'claude.cmd');
    writeFileSync(binPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
  } else {
    binPath = join(binDir, 'claude');
    writeFileSync(binPath, `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(scriptPath).href)};\n`, 'utf8');
    chmodSync(binPath, 0o755);
  }
  const fakeBashPath = join(binDir, 'bash.exe');
  writeFileSync(fakeBashPath, 'fake-git-bash\n', 'utf8');
  return { binDir, binPath, fakeBashPath };
}

async function startFakeLsServer(t, workspacePaths = []) {
  const conversations = {};
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      const p = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      res.setHeader('Content-Type', 'application/json');
      if (p.endsWith('/GetWorkspaceUris') || p.endsWith('/GetWorkspaceFolders')) {
        const uris = workspacePaths.map((w) => pathToFileURL(w).href);
        res.end(JSON.stringify({ workspaceUris: uris }));
        return;
      }
      if (p.endsWith('/GetConversation')) {
        const cid = body.conversationId || body.id || '';
        const conv = conversations[cid];
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (p.endsWith('/ReadProject')) {
        res.end(JSON.stringify({ project: { id: body.projectId || 'proj-1', name: 'Claude Repo' } }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolveFn, rejectFn) => {
    server.on('error', rejectFn);
    server.listen(0, '127.0.0.1', resolveFn);
  });
  t.after(() => {
    try {
      server.closeAllConnections?.();
      server.close();
    } catch {
      // Ignore close error
    }
  });
  const addr = server.address();
  return {
    address: `127.0.0.1:${addr.port}`,
    setConversation(id, conv) {
      conversations[id] = conv;
    },
  };
}

async function startClaudeSidecarHttpServer(t, { tempRoot, geminiDir, appDataDir, lsAddress, extraEnv = {} }) {
  const sdkStub = join(tempRoot, 'claude-sdk-http-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response {
  constructor(body, init = {}) {
    this.body = body;
    this.init = init;
  }
}
export class SidecarApp {
  constructor() {
    this.pages = [];
    this.routes = [];
    globalThis.__PT_PAGES = this.pages;
    globalThis.__PT_ROUTES = this.routes;
  }
  page(path, handler) { this.pages.push({ path, handler }); }
  api(path, handler, method) { this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() }); }
  run() {}
  start() {}
}
`,
    'utf8',
  );
  const loader = join(tempRoot, 'claude-sdk-loader.mjs');
  writeFileSync(
    loader,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );
  const driver = join(tempRoot, 'claude-sidecar-http-driver.mjs');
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
      res.end(String(out?.body ?? ''));
      return;
    }
  }
  const samePath = routes.filter((r) => r.path === u.pathname);
  if (samePath.length === 0) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 404, error: 'Not Found' }));
    return;
  }
  const route = samePath.find((r) => r.method === method);
  if (!route) {
    res.statusCode = 405;
    res.setHeader('Allow', [...new Set(samePath.map((r) => r.method))].join(', '));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 405, error: 'Method Not Allowed' }));
    return;
  }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) {
      data = { ...data, ...JSON.parse(raw) };
    }
  }
  const out = await route.handler(data);
  if (out && typeof out === 'object' && ('body' in out) && ('init' in out)) {
    const init = out.init || {};
    res.statusCode = Number(init.status) || 200;
    if (init.contentType) res.setHeader('Content-Type', init.contentType);
    for (const [hk, hv] of Object.entries(init.headers || {})) res.setHeader(hk, hv);
    res.end(Buffer.isBuffer(out.body) ? out.body : String(out.body ?? ''));
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(out));
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write('READY ' + server.address().port + '\\n');
});
const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.stdin.resume();
process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
    'utf8',
  );

  const child = spawn(process.execPath, [driver], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'test-claude-sidecar-csrf',
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
        ...extraEnv,
      },
      { tempRoot },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      child.stdin.end();
      child.kill();
    } catch {
      // Ignore cleanup errors
    }
  });

  const port = await new Promise((resolveFn, rejectFn) => {
    let outBuf = '';
    let errBuf = '';
    const timer = setTimeout(() => {
      rejectFn(new Error(`Sidecar server startup timeout: stdout=${outBuf} stderr=${errBuf}`));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      outBuf += c;
      const m = outBuf.match(/READY\s+(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveFn(Number(m[1]));
      }
    });
    child.stderr.on('data', (c) => {
      errBuf += c;
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    async request(path, { method = 'GET', body } = {}) {
      const opts = { method, headers: {} };
      if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
      const res = await fetch(`${baseUrl}${path}`, opts);
      const buf = Buffer.from(await res.arrayBuffer());
      const ct = String(res.headers.get('content-type') || '');
      let json = null;
      if (ct.includes('json')) {
        json = JSON.parse(buf.toString('utf8'));
      }
      return { status: res.status, headers: res.headers, text: buf.toString('utf8'), buffer: buf, json };
    },
  };
}

function extractBalancedFn(source, fnName) {
  let start = source.indexOf(`async function ${fnName}(`);
  if (start === -1) start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `Expected function ${fnName} in app.js`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = bodyStart; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (!escaped && ch === "'") inSingle = false;
      escaped = !escaped && ch === '\\';
      continue;
    }
    if (inDouble) {
      if (!escaped && ch === '"') inDouble = false;
      escaped = !escaped && ch === '\\';
      continue;
    }
    if (inTemplate) {
      if (!escaped && ch === '`') inTemplate = false;
      escaped = !escaped && ch === '\\';
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      escaped = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      escaped = false;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      escaped = false;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function body for ${fnName}`);
}

function makeFakeElement(id = '', tag = 'div') {
  const classes = new Set();
  const listeners = new Map();
  const attrs = {};
  const dataset = {};
  const children = [];
  let _innerHTML = '';
  let _value = '';
  let _selectedIndex = 0;
  const el = {
    id,
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    checked: false,
    title: '',
    placeholder: '',
    textContent: '',
    style: {},
    dataset,
    options: children,
    children,
    scrollTop: 0,
    scrollHeight: 100,
    isConnected: true,
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (n, force) => {
        const next = force === undefined ? !classes.has(n) : Boolean(force);
        if (next) classes.add(n);
        else classes.delete(n);
        return next;
      },
      contains: (n) => classes.has(n),
    },
    get className() {
      return [...classes].join(' ');
    },
    set className(v) {
      classes.clear();
      String(v || '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach((n) => classes.add(n));
    },
    setAttribute: (k, v) => {
      attrs[k] = String(v);
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        dataset[camel] = String(v);
      }
    },
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    removeAttribute: (k) => {
      delete attrs[k];
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        delete dataset[camel];
      }
    },
    appendChild: (c) => {
      c.parentNode = el;
      children.push(c);
      if (children.length === 1 && !_value && c.value !== undefined) _value = c.value;
      return c;
    },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    querySelectorAll: (sel) => {
      const m = sel.match(/^button\[data-([a-z0-9-]+)\]$/i);
      if (!m) return [];
      return children.filter((c) => c.dataset?.permMode !== undefined);
    },
    trigger: async (ev, evObj = {}) => {
      for (const fn of listeners.get(ev) || []) {
        await fn({ target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...evObj });
      }
    },
    focus: () => {},
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(html) {
      _innerHTML = String(html || '');
      if (_innerHTML === '') {
        children.length = 0;
        _selectedIndex = 0;
      } else {
        const optMatches = [..._innerHTML.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)];
        if (optMatches.length > 0) {
          children.length = 0;
          optMatches.forEach((m, idx) => {
            const attrStr = m[1] || '';
            const valM = attrStr.match(/value="([^"]*)"/i);
            const dis = /\bdisabled\b/i.test(attrStr);
            const selected = /\bselected\b/i.test(attrStr);
            const val = valM ? valM[1] : '';
            const opt = {
              value: val,
              disabled: dis,
              selected,
              textContent: m[2].replace(/<[^>]+>/g, ''),
              dataset: {},
            };
            children.push(opt);
            if (selected) _selectedIndex = idx;
          });
          if (_selectedIndex < children.length && !_value) {
            _value = children[_selectedIndex].value;
          }
        }
      }
    },
    get value() {
      return _value;
    },
    set value(v) {
      _value = String(v ?? '');
      const idx = children.findIndex((c) => String(c.value) === _value);
      if (idx >= 0) _selectedIndex = idx;
    },
    get selectedIndex() {
      return _selectedIndex;
    },
    set selectedIndex(idx) {
      _selectedIndex = Math.max(0, Number(idx) || 0);
      if (children[_selectedIndex]) _value = String(children[_selectedIndex].value ?? '');
    },
    get options() {
      return children;
    },
  };
  return el;
}

test('Issue #71 Phase 2 static & hygiene contracts: rev 28, 38 capabilities, claude_engine, HTML/CSS/I18N parity & security', () => {
  const mainJs = readFileSync(MAIN_MJS_PATH, 'utf8');
  const indexHtml = readFileSync(INDEX_HTML_PATH, 'utf8');
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const themeCss = readFileSync(THEME_CSS_PATH, 'utf8');
  const selfRaw = readFileSync(new URL(import.meta.url), 'utf8');

  for (const [label, content] of [
    ['sidecars/threads/main.mjs', mainJs],
    ['sidecars/threads/index.html', indexHtml],
    ['sidecars/threads/app.js', appJs],
    ['sidecars/threads/theme.css', themeCss],
    ['tests/claude-sidecar-ui.test.mjs', selfRaw],
  ]) {
    assert.equal(content.includes('\u00b7'), false, `${label} must not contain U+00B7`);
    if (label.endsWith('.mjs')) {
      assert.equal(content.includes('\r'), false, `${label} must use strict LF`);
    }
  }

  assert.doesNotMatch(mainJs, /\bexecFileSync\b/, 'main.mjs must keep zero execFileSync');
  assert.match(mainJs, /const\s+SERVER_API_REVISION\s*=\s*28\s*;/);
  const capsMatch = mainJs.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const caps = [...capsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.equal(caps.length, 38, `Expected 38 capabilities, got ${caps.length}`);
  assert.equal(caps.includes('claude_engine'), true);
  assert.match(mainJs, /registerDualApi\(\s*['"]\/api\/claude_probe['"]\s*,\s*handleClaudeProbe\s*\)/);
  assert.match(mainJs, /err\.code\s*=\s*['"]invalid_request['"];\s*[\s\S]*?err\.statusCode\s*=\s*400;/);
  const probeCalls = [...mainJs.matchAll(/probeClaudeEnvironment\s*\(\s*\{[\s\S]*?\}\s*\)/g)];
  assert.equal(probeCalls.length, 3, `Expected 3 probeClaudeEnvironment calls in main.mjs, got ${probeCalls.length}`);
  for (const call of probeCalls) {
    assert.match(call[0], /skipSystemPathLookup:\s*true/, 'All Sidecar probeClaudeEnvironment calls must set skipSystemPathLookup: true');
  }
  assert.match(mainJs, /handleThreadSend[\s\S]*?rawSendPermissionMode[\s\S]*?invalid_request[\s\S]*?statusCode\s*=\s*400/);

  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*28\s*;/);
  assert.doesNotMatch(appJs, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);
  assert.match(appJs, /function\s+supportsClaudeEngine\s*\([\s\S]*?serverCapabilities\.has\(['"]claude_engine['"]\)/);
  assert.match(
    appJs,
    /postApi\(\s*['"]\/api\/settings_save['"],\s*['"]\/api\/settings_save_get['"],\s*payload,\s*\{\s*timeoutMs:\s*0,\s*allowGetFallback:\s*false,\s*expectServerInfo:\s*true\s*\}/,
  );

  for (const id of [
    'btn-engine-claude',
    'f-claude-banner',
    'f-claude-custom-wrap',
    'f-claude-custom-model',
    'f-claude-perm-field',
    'f-claude-perm',
    'f-claude-perm-hint',
    'settings-claude-card',
    'set-claude-binary',
    'set-claude-perm-seg',
    'set-claude-default-model',
    'set-claude-custom-wrap',
    'set-claude-custom-model',
    'set-claude-default-effort',
    'btn-claude-save',
    'btn-claude-reset',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Missing DOM ID #${id} in index.html`);
  }

  for (const cssMarker of [
    '.o2-engine-badge.is-claude',
    '.o2-sandbox-badge.is-claude-bypass',
    '.pt-subagent-pill',
    '.claude-custom-model-wrap',
    '.claude-perm-seg',
    '@media (max-width: 360px)',
    '.pt-ctx-claude-meta',
    '.pt-ctx-cost-pill',
    ':root[data-theme="light"]',
    ':root[data-status-tint="off"]',
  ]) {
    assert.ok(themeCss.includes(cssMarker), `Missing CSS rule/token ${cssMarker} in theme.css`);
  }
  const infiniteMatches = themeCss.match(/animation:[^;]*\binfinite\b/g) || [];
  assert.equal(infiniteMatches.length, 19, `Expected 19 infinite animations in theme.css, got ${infiniteMatches.length}`);
  assert.equal(/transition\s*:\s*all\b/.test(themeCss), false, 'theme.css must not use transition: all');

  // Verify trilingual I18N symmetry for Claude keys
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const i18nObj = vm.runInNewContext(`${appJs.slice(i18nStart, i18nEnd)}; I18N;`, {
    String,
    Number,
    Array,
    Object,
  });
  const enKeys = Object.keys(i18nObj.en);
  for (const loc of ['zh-CN', 'zh-TW']) {
    const locKeys = new Set(Object.keys(i18nObj[loc]));
    for (const k of enKeys) {
      assert.equal(locKeys.has(k), true, `Locale ${loc} missing I18N key ${k}`);
    }
    for (const k of locKeys) {
      assert.equal(Object.prototype.hasOwnProperty.call(i18nObj.en, k), true, `Extra I18N key ${k} in ${loc}`);
    }
  }
});

test('Issue #71 Phase 2 Sidecar HTTP E2E: /api/claude_probe, /api/settings(_save), /api/dispatch fail-closed 400 & Worktree run, /api/thread_send + /api/thread_media', async (t) => {
  const { tempRoot, geminiDir, appDataDir, homeDir, claudeDir } = createTempEnv(t, 'pt-claude-http-');
  const repoDir = join(tempRoot, 'repo-claude');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);
  const coordId = 'conv-coord-claude-e2e';

  // Seed non-sensitive ~/.claude/settings.json model catalog & fake Claude CLI
  writeFileSync(
    join(claudeDir, 'settings.json'),
    JSON.stringify({ model: 'claude-sonnet-4-6', availableModels: ['claude-sonnet-4-6', 'claude-opus-4-6'] }),
    'utf8',
  );
  const captureDir = join(tempRoot, 'claude-captures');
  const cli = createFakeClaudeCli(tempRoot, { captureDir, loggedIn: true });

  const ls = await startFakeLsServer(t, [repoDir]);
  saveRegistry({
    coordinators: { [key]: coordId },
    projects: { [key]: { workspacePath: repoDir, repoRoot: repoDir, coordinatorId: coordId, projectId: 'proj-1' } },
    threads: {},
    tasks: {},
    decisions: {},
  });

  const sidecar = await startClaudeSidecarHttpServer(t, {
    tempRoot,
    geminiDir,
    appDataDir,
    lsAddress: ls.address,
    extraEnv: {
      HOME: homeDir,
      USERPROFILE: homeDir,
      CLAUDE_CONFIG_DIR: claudeDir,
      CLAUDE_CODE_GIT_BASH_PATH: cli.fakeBashPath,
      PATH: `${cli.binDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH || ''}`,
    },
  });

  // 1. HTML boot meta & headers reflect rev 28
  const rootRes = await sidecar.request('/');
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers.get('x-pt-api-revision'), '28');
  const metaMatch = rootRes.text.match(/<meta\s+name="pt-client-boot"\s+content="([^"]+)">/i);
  assert.ok(metaMatch);
  const bootMeta = JSON.parse(metaMatch[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  assert.equal(bootMeta.apiRevision, 28);

  // 2. GET & POST /api/claude_probe
  const getProbe = await sidecar.request('/api/claude_probe');
  assert.equal(getProbe.json.ok, true);
  assert.equal(getProbe.json.action, 'claude_probe');
  assert.equal(getProbe.json.serverInfo.apiRevision, 28);
  assert.equal(getProbe.json.serverInfo.capabilities.length, 38);
  assert.equal(getProbe.json.serverInfo.capabilities.includes('claude_engine'), true);
  assert.equal(getProbe.json.claude.found, true);
  assert.equal(getProbe.json.claude.version, '2.1.63');
  assert.equal(getProbe.json.claude.loginStatus.loggedIn, true);
  assert.equal(getProbe.json.claude.models.some((m) => m.slug === 'claude-sonnet-4-6'), true);
  assert.equal(getProbe.json.claude.models.some((m) => m.slug === 'sonnet'), true);
  assert.equal(getProbe.json.claude.modelsSource, 'settings+builtin');
  assert.equal(Boolean(getProbe.json.claude.installCommands), true);
  assert.equal(getProbe.json.claude.loginCommand, 'claude auth login');
  if (process.platform === 'win32') {
    assert.equal(getProbe.json.claude.gitBash.available, true);
  }
  const probeRawStr = JSON.stringify(getProbe.json);
  assert.equal(probeRawStr.includes('sk-ant-'), false, 'claude_probe must never expose credentials');

  const postProbe = await sidecar.request('/api/claude_probe', {
    method: 'POST',
    body: { forceRefresh: true },
  });
  assert.equal(postProbe.json.ok, true);
  assert.equal(postProbe.json.action, 'claude_probe');
  assert.equal(postProbe.json.claude.found, true);

  // 3. /api/settings & /api/settings_save (claude + defaultEngines global/project)
  const saveGlobalClaude = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'global',
      section: 'claude',
      workspace: repoDir,
      workspaceKey: key,
      coordinatorId: coordId,
      claude: {
        binaryPath: cli.binPath,
        defaultModel: 'claude-sonnet-4-6',
        defaultEffort: 'high',
        worktreePermissionMode: 'bypassPermissions',
      },
    },
  });
  assert.equal(saveGlobalClaude.json.ok, true);
  assert.equal(saveGlobalClaude.json.serverInfo.apiRevision, 28);
  assert.equal(saveGlobalClaude.json.effective.claude.defaultModel, 'claude-sonnet-4-6');
  assert.equal(saveGlobalClaude.json.effective.claude.defaultEffort, 'high');
  assert.equal(saveGlobalClaude.json.effective.claude.worktreePermissionMode, 'bypassPermissions');

  const saveProjModels = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'project',
      section: 'models',
      workspace: repoDir,
      workspaceKey: key,
      coordinatorId: coordId,
      defaultEngines: { worktree: 'claude', readonly: 'codex', review: 'antigravity' },
      claude: {
        modeModels: {
          worktree: { model: 'claude-opus-4-6', effort: 'xhigh' },
        },
      },
    },
  });
  assert.equal(saveProjModels.json.ok, true);
  assert.equal(saveProjModels.json.effective.defaultEngines.worktree, 'claude');
  assert.equal(saveProjModels.json.effective.claude.modeModels.worktree.model, 'claude-opus-4-6');
  assert.equal(saveProjModels.json.effective.claude.modeModels.worktree.effort, 'xhigh');

  const getSettings = await sidecar.request(
    `/api/settings?workspace=${encodeURIComponent(repoDir)}&workspaceKey=${encodeURIComponent(key)}&coordinatorId=${encodeURIComponent(coordId)}`,
  );
  assert.equal(getSettings.json.ok, true);
  assert.equal(getSettings.json.settings.claude.binaryPath, cli.binPath);
  assert.equal(getSettings.json.effective.defaultEngines.worktree, 'claude');
  assert.equal(getSettings.json.claudeProbe?.found, true);

  // P2-1: /api/settings_save Fail-Closed HTTP 400 checks for malformed JSON, invalid permissionMode, effort, model slug, & defaultEngines
  for (const badSaveBody of [
    { scope: 'global', section: 'claude', claude: '{broken-json' },
    { scope: 'global', section: 'claude', claude: null },
    { scope: 'project', section: 'models', workspace: repoDir, workspaceKey: key, coordinatorId: coordId, defaultEngines: '{broken-json' },
    { scope: 'global', section: 'models', defaultEngines: null },
    { scope: 'global', section: 'claude', claude: { worktreePermissionMode: 'godMode' } },
    { scope: 'global', section: 'claude', claude: { worktreePermissionMode: 'dontAsk' } },
    { scope: 'global', section: 'claude', claude: { worktreePermissionMode: '' } },
    { scope: 'global', section: 'claude', claude: { worktreePermissionMode: 'inherit' } },
    { scope: 'global', section: 'claude', claude: { worktreePermissionMode: null } },
    { scope: 'project', section: 'claude', workspace: repoDir, workspaceKey: key, coordinatorId: coordId, claude: { worktreePermissionMode: 'dontAsk' } },
    { scope: 'global', section: 'claude', claude: { defaultEffort: 'minimal' } },
    { scope: 'global', section: 'claude', claude: { defaultEffort: 'ultra' } },
    { scope: 'project', section: 'models', workspace: repoDir, workspaceKey: key, coordinatorId: coordId, claude: { modeModels: { worktree: { model: 'sonnet', effort: 'minimal' } } } },
    { scope: 'global', section: 'claude', claude: { defaultModel: 'MODEL_PLACEHOLDER_M26' } },
    { scope: 'global', section: 'claude', claude: { defaultModel: 'bad slug!' } },
    { scope: 'global', section: 'models', defaultEngines: { worktree: 'bogus_engine' } },
    { scope: 'global', section: 'models', defaultEngines: { worktree: '' } },
    { scope: 'global', section: 'models', defaultEngines: { unknownMode: 'claude' } },
    { scope: 'project', section: 'models', workspace: repoDir, workspaceKey: key, coordinatorId: coordId, defaultEngines: { review: 'bogus_engine' } },
    { scope: 'global', section: 'models', codex: { defaultEngines: { worktree: 'bogus_engine' } } },
  ]) {
    const rej = await sidecar.request('/api/settings_save', {
      method: 'POST',
      body: {
        workspace: repoDir,
        workspaceKey: key,
        coordinatorId: coordId,
        ...badSaveBody,
      },
    });
    assert.equal(rej.json.ok, false, `Expected HTTP 400 failure for ${JSON.stringify(badSaveBody)}`);
    assert.equal(rej.json.statusCode, 400);
    assert.equal(rej.json.errorCode, 'invalid_request');
  }
  const settingsAfterBad = await sidecar.request(
    `/api/settings?workspace=${encodeURIComponent(repoDir)}&workspaceKey=${encodeURIComponent(key)}&coordinatorId=${encodeURIComponent(coordId)}`,
  );
  assert.equal(settingsAfterBad.json.settings.claude.worktreePermissionMode, 'bypassPermissions');
  assert.equal(settingsAfterBad.json.settings.claude.defaultModel, 'claude-sonnet-4-6');
  assert.equal(settingsAfterBad.json.settings.claude.defaultEffort, 'high');
  assert.equal(settingsAfterBad.json.effective.defaultEngines.worktree, 'claude');
  assert.equal(settingsAfterBad.json.effective.claude.modeModels.worktree.model, 'claude-opus-4-6');
  assert.equal(settingsAfterBad.json.effective.claude.modeModels.worktree.effort, 'xhigh');

  // Verify project scope valid permissionMode 'inherit' & empty inheritance succeed cleanly
  const projInheritOk = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'project',
      section: 'claude',
      workspace: repoDir,
      workspaceKey: key,
      coordinatorId: coordId,
      claude: { worktreePermissionMode: 'inherit' },
    },
  });
  assert.equal(projInheritOk.json.ok, true);
  assert.equal(projInheritOk.json.effective.claude.worktreePermissionMode, 'bypassPermissions');

  // 4. Fail-Closed HTTP 400 validation on invalid / out-of-bounds permissionMode in /api/dispatch
  for (const badPayload of [
    { permissionMode: 'godMode', engine: 'claude', threadType: 'worktree', createWorktree: true },
    { permissionMode: 'bypassPermissions', engine: 'claude', threadType: 'readonly', createWorktree: false },
    { permissionMode: 'acceptEdits', engine: 'claude', threadType: 'review', createWorktree: false },
    { permissionMode: 'acceptEdits', engine: 'codex', threadType: 'worktree', createWorktree: true },
  ]) {
    const rej = await sidecar.request('/api/dispatch', {
      method: 'POST',
      body: {
        workspace: repoDir,
        workspaceKey: key,
        coordinatorId: coordId,
        title: 'Bad permissionMode',
        taskPrompt: 'Should fail closed',
        ...badPayload,
      },
    });
    assert.equal(rej.json.ok, false);
    assert.equal(rej.json.statusCode, 400);
    assert.equal(rej.json.errorCode, 'invalid_request');
  }

  // 5. Valid Claude Worktree dispatch -> runs turn 1 & creates claude-runs media directory
  const dispOk = await sidecar.request('/api/dispatch', {
    method: 'POST',
    body: {
      workspace: repoDir,
      workspaceKey: key,
      coordinatorId: coordId,
      title: 'Claude Worktree Feature',
      taskPrompt: 'Implement test task cleanly',
      threadType: 'worktree',
      createWorktree: true,
      engine: 'claude',
      model: 'claude-sonnet-4-6',
      effort: 'xhigh',
      permissionMode: 'acceptEdits',
    },
  });
  assert.equal(dispOk.json.ok, true);
  assert.equal(dispOk.json.serverInfo.apiRevision, 28);
  assert.equal(dispOk.json.thread.engine, 'claude');
  assert.equal(dispOk.json.thread.conversationId.startsWith('claude:'), true);
  const tid = dispOk.json.thread.threadId;

  // Poll /api/thread_messages until turn 1 finishes
  let turn1Msgs = null;
  for (let i = 0; i < 40; i++) {
    const r = await sidecar.request(
      `/api/thread_messages?threadId=${encodeURIComponent(tid)}&workspace=${encodeURIComponent(repoDir)}&workspaceKey=${encodeURIComponent(key)}&coordinatorId=${encodeURIComponent(coordId)}`,
    );
    if (r.json?.thread?.claude?.sessionId === 'claude-sess-test-001' && r.json?.thread?.bucket !== 'working') {
      turn1Msgs = r.json;
      break;
    }
    await new Promise((rWait) => setTimeout(rWait, 120));
  }
  assert.ok(turn1Msgs, 'Claude dispatch turn 1 must finish cleanly');
  const turn1Cap = JSON.parse(readFileSync(join(captureDir, 'turn-1.json'), 'utf8'));
  assert.equal(turn1Cap.args.includes('--permission-mode'), true);
  assert.equal(turn1Cap.args.includes('acceptEdits'), true);
  assert.equal(turn1Cap.args.includes('xhigh'), true);

  // 6. Follow-up /api/thread_send with effort + PNG image attachment + /api/thread_media verification
  const badPdfSend = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: tid,
      workspacePath: repoDir,
      workspaceKey: key,
      coordinatorId: coordId,
      message: 'Check PDF',
      attachments: [{ kind: 'file', name: 'bad.pdf', mimeType: 'application/pdf', sizeBytes: 12, dataBase64: Buffer.from('%PDF-1.4').toString('base64') }],
    },
  });
  assert.equal(badPdfSend.json.ok, false);
  assert.equal(badPdfSend.json.statusCode, 400);

  const sendPng = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: tid,
      workspacePath: repoDir,
      workspaceKey: key,
      coordinatorId: coordId,
      message: 'Inspect screenshot',
      effort: 'max',
      attachments: [{ kind: 'image', name: 'shot.png', mimeType: 'image/png', sizeBytes: Buffer.from(TINY_PNG_BASE64, 'base64').length, dataBase64: TINY_PNG_BASE64 }],
    },
  });
  assert.equal(sendPng.json.ok, true);
  assert.equal(sendPng.json.serverInfo.apiRevision, 28);

  let turn2Msgs = null;
  for (let i = 0; i < 40; i++) {
    const r = await sidecar.request(
      `/api/thread_messages?threadId=${encodeURIComponent(tid)}&workspace=${encodeURIComponent(repoDir)}&workspaceKey=${encodeURIComponent(key)}&coordinatorId=${encodeURIComponent(coordId)}`,
    );
    if (existsSync(join(captureDir, 'turn-2.json')) && r.json?.thread?.bucket !== 'working') {
      turn2Msgs = r.json;
      break;
    }
    await new Promise((rWait) => setTimeout(rWait, 120));
  }
  assert.ok(turn2Msgs, 'Claude follow-up turn 2 must complete');
  const turn2Cap = JSON.parse(readFileSync(join(captureDir, 'turn-2.json'), 'utf8'));
  assert.equal(turn2Cap.args.includes('--resume'), true);
  assert.equal(turn2Cap.args.includes('--input-format'), true);
  assert.equal(turn2Cap.args.includes('max'), true);

  const mediaDir = join(appDataDir, 'apt', 'claude-runs', tid, 'attachments');
  assert.equal(existsSync(mediaDir), true, 'Claude turn image must be stored under claude-runs/attachments');
  const storedName = readdirSync(mediaDir).find((f) => f.endsWith('.png'));
  assert.ok(storedName, 'Stored PNG media filename expected');

  const mediaOk = await sidecar.request(
    `/api/thread_media?threadId=${encodeURIComponent(tid)}&name=${encodeURIComponent(storedName)}&workspace=${encodeURIComponent(repoDir)}&workspaceKey=${encodeURIComponent(key)}&coordinatorId=${encodeURIComponent(coordId)}`,
  );
  assert.equal(mediaOk.status, 200);
  assert.equal(mediaOk.headers.get('content-type'), 'image/png');
  assert.equal(mediaOk.headers.get('x-content-type-options'), 'nosniff');

  // P3-4: /api/thread_send rejects explicit non-empty permissionMode with 400 invalid_request
  const badSendPerm = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: tid,
      workspacePath: repoDir,
      workspaceKey: key,
      coordinatorId: coordId,
      message: 'Should reject permissionMode',
      permissionMode: 'bypassPermissions',
    },
  });
  assert.equal(badSendPerm.json.ok, false);
  assert.equal(badSendPerm.json.statusCode, 400);
  assert.equal(badSendPerm.json.errorCode, 'invalid_request');

  // P2-2: skipSystemPathLookup: true never calls sync execFileSync and still discovers Git Bash across env/PATH/standard Windows paths
  resetClaudeProbeCache();
  let syncLookupCalled = 0;
  const noSyncFn = () => {
    syncLookupCalled += 1;
    throw new Error('Sync where.exe / which must not be called');
  };
  const nonBlockingProbe = await probeClaudeEnvironment({
    configuredPath: cli.binPath,
    env: {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CLAUDE_CONFIG_DIR: claudeDir,
      CLAUDE_CODE_GIT_BASH_PATH: cli.fakeBashPath,
    },
    homeDir,
    claudeConfigDir: claudeDir,
    skipSystemPathLookup: true,
    disableCache: true,
    execFileSyncFn: noSyncFn,
  });
  assert.equal(syncLookupCalled, 0);
  assert.equal(nonBlockingProbe.installed, true);

  const pfMockRoot = join(tempRoot, 'pf-mock');
  const usrBashPath = join(pfMockRoot, 'Git', 'usr', 'bin', 'bash.exe');
  mkdirSync(dirname(usrBashPath), { recursive: true });
  writeFileSync(usrBashPath, 'usr-bash', 'utf8');
  const gbUsr = probeWindowsGitBash({
    platform: 'win32',
    env: { ProgramFiles: pfMockRoot, 'ProgramFiles(x86)': '', LOCALAPPDATA: '', PATH: '' },
    skipSystemPathLookup: true,
    execFileSyncFn: noSyncFn,
  });
  assert.equal(gbUsr.available, true);
  assert.equal(gbUsr.path, usrBashPath);

  const localMockRoot = join(tempRoot, 'local-mock');
  const localBashPath = join(localMockRoot, 'Programs', 'Git', 'bin', 'bash.exe');
  mkdirSync(dirname(localBashPath), { recursive: true });
  writeFileSync(localBashPath, 'local-bash', 'utf8');
  const gbLocal = probeWindowsGitBash({
    platform: 'win32',
    env: { ProgramFiles: '', 'ProgramFiles(x86)': '', LOCALAPPDATA: localMockRoot, PATH: '' },
    skipSystemPathLookup: true,
    execFileSyncFn: noSyncFn,
  });
  assert.equal(gbLocal.available, true);
  assert.equal(gbLocal.path, localBashPath);
  assert.equal(syncLookupCalled, 0);

  const mediaTrav = await sidecar.request(
    `/api/thread_media?threadId=${encodeURIComponent(tid)}&name=${encodeURIComponent('../events.jsonl')}&workspace=${encodeURIComponent(repoDir)}&workspaceKey=${encodeURIComponent(key)}&coordinatorId=${encodeURIComponent(coordId)}`,
  );
  assert.equal(mediaTrav.status >= 400, true, 'Path traversal in /api/thread_media must fail closed');
});

test('Issue #71 Phase 2 Frontend UI VM: 3-engine switcher/isolation, banner/perm, badges, resume/subagent/attachments/context/settings card', async () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const elements = new Map();
  const getEl = (id, tag = 'div') => {
    if (!elements.has(id)) elements.set(id, makeFakeElement(id, tag));
    return elements.get(id);
  };
  for (const id of [
    'f-engine-seg', 'btn-engine-agy', 'btn-engine-codex', 'btn-engine-claude',
    'f-claude-banner', 'f-claude-banner-text', 'btn-f-claude-copy-install', 'btn-f-claude-copy-login', 'btn-f-claude-settings',
    'f-codex-banner', 'f-codex-banner-text', 'btn-f-codex-install', 'btn-f-codex-copy-login', 'btn-f-codex-settings',
    'f-model', 'f-tier', 'f-claude-custom-wrap', 'f-claude-custom-model',
    'f-claude-perm-field', 'f-claude-perm', 'f-claude-perm-hint',
    'btn-mode-worktree', 'btn-mode-readonly', 'btn-mode-review', 'f-branch-field', 'lbl-f-mode-hint', 'lbl-f-model-hint',
    'chat-tid', 'chat-title', 'chat-title-text', 'chat-meta', 'chat-status-dot', 'chat-engine-badge', 'chat-sandbox-badge',
    'btn-copy-codex-resume', 'btn-popout-thread', 'btn-archive-cur', 'btn-clean-wt-cur',
    'composer-meta', 'composer-model-banner', 'composer-model-banner-text', 'btn-comp-model', 'pt-model-menu',
    'chat-input', 'btn-send', 'chat-stream', 'live-bar', 'dossier-pane-timeline', 'dossier-bg-refresh-bar',
    'set-worktree-engine', 'set-worktree-model', 'set-worktree-tier', 'lbl-set-worktree-hint',
    'set-readonly-engine', 'set-readonly-model', 'set-readonly-tier', 'lbl-set-readonly-hint',
    'set-review-engine', 'set-review-model', 'set-review-tier', 'lbl-set-review-hint',
    'settings-claude-card', 'claude-status-badge', 'val-claude-bin-status', 'val-claude-auth-status',
    'claude-gitbash-row', 'val-claude-gitbash-status', 'claude-install-hint-row', 'claude-install-cmd-code',
    'btn-claude-copy-install', 'claude-login-hint-row', 'claude-login-cmd-code', 'btn-claude-copy-login',
    'claude-unsupported-hint', 'set-claude-binary', 'set-claude-perm-seg', 'set-claude-default-model',
    'set-claude-custom-wrap', 'set-claude-custom-model', 'set-claude-default-effort', 'claude-settings-err',
    'claude-settings-toast', 'btn-claude-pm-follow', 'btn-claude-pm-bypass', 'btn-claude-pm-accept', 'btn-claude-pm-auto',
    'btn-claude-save', 'btn-claude-reset',
  ]) {
    getEl(id, id.endsWith('seg') ? 'div' : id.startsWith('set-') || id.startsWith('f-') ? 'select' : 'div');
  }
  const permSeg = getEl('set-claude-perm-seg');
  for (const mode of ['follow', 'bypassPermissions', 'acceptEdits', 'auto']) {
    const b = makeFakeElement(`btn-claude-perm-${mode}`, 'button');
    b.dataset.permMode = mode;
    permSeg.appendChild(b);
  }

  let fakeNow = 1_700_000_000_000;
  const FakeDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [fakeNow])); }
    static now() { return fakeNow; }
  };
  const copiedTexts = [];
  const toasts = [];
  const apiCalls = [];
  let nextProbeFetch = async () => ({
    data: {
      ok: true,
      claude: {
        found: true,
        installed: true,
        version: '2.1.63',
        binaryPath: '/usr/local/bin/claude',
        loginStatus: { loggedIn: true, authMode: 'oauth' },
        gitBash: { required: false, available: true },
        models: [
          { slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' },
          { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
        ],
        installCommands: { macosLinux: 'curl -fsSL https://claude.ai/install.sh | bash', winPowershell: 'irm https://claude.ai/install.ps1 | iex' },
        loginCommand: 'claude auth login',
      },
      locale: 'en',
      serverInfo: { apiRevision: 28, capabilities: ['claude_engine', 'codex_engine'] },
    },
  });
  let nextPostRes = async (url, payload) => ({
    ok: true,
    settings: { claude: payload.claude || {}, defaultEngines: payload.defaultEngines || {} },
    effective: {
      scopeKey: '',
      worktreeModel: 'inherit',
      readOnlyModel: 'inherit',
      reviewModel: 'inherit',
      defaultEngines: payload.defaultEngines || { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
      codex: {},
      claude: payload.claude || { worktreePermissionMode: 'bypassPermissions', modeModels: {} },
    },
    claudeProbe: { found: true, installed: true, loginStatus: { loggedIn: true } },
    serverInfo: { apiRevision: 28, capabilities: ['claude_engine', 'codex_engine'] },
  });

  const resumeBindStart = appJs.indexOf("const btnCopyCodexResume = document.getElementById('btn-copy-codex-resume');");
  const resumeBindEnd = appJs.indexOf("document.getElementById('btn-archive-cur')", resumeBindStart);
  assert.notEqual(resumeBindStart, -1);
  assert.notEqual(resumeBindEnd, -1);

  const ctx = {
    Date: FakeDate, Math, JSON, Set, Map, Array, Promise, String, Number, Boolean, Object, Error, RegExp, URLSearchParams, parseInt,
    setTimeout, clearTimeout,
    document: { documentElement: { lang: 'en', dataset: {} }, getElementById: (id) => getEl(id), createElement: (t) => makeFakeElement('dyn', t) },
    window: { innerWidth: 960, innerHeight: 720 },
    ICONS: { check: 'ok', popout: 'po', chevronRight: '>', folder: 'fd', chevronDown: 'v', plus: '+', copy: 'cp' },
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    relTime: () => '2m ago',
    fmtWorkedDuration: (sec) => `${sec}s`,
    lowerFirst: (s) => (s ? s[0].toLowerCase() + s.slice(1) : ''),
    renderFilePillHtml: (lbl, uri) => `<a class="file-pill" href="${uri}">${lbl}</a>`,
    normalizeActivityText: (s) => String(s || ''),
    renderInlineMd: (s) => String(s || ''),
    renderSegmentedMbar: () => '',
    renderThreadUsageRow: () => '',
    cleanGoalSnippet: (th) => th.title || 'Goal',
    computeInlineSubtitle: () => 'Idle',
    isThreadCardOpen: () => true,
    getActiveMainWorkerConvId: () => '',
    renderDossierTriggerSourcePillHtml: () => '<span class="src-pill">Manual</span>',
    getActiveDossierBgRefresh: () => ctx._bgRefresh || null,
    resolveDossierTimelineThreadMeta: (x) => x,
    renderTaskDossierSkeletonHtml: () => '',
    formatModelDisplay: (s) => (s === 'claude-sonnet-4-6' ? 'Claude Sonnet 4.6' : String(s || '')),
    sanitizeModelDisplayText: (s) => String(s || '').trim(),
    isSameModelVariant: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    buildModelFamilyGroups: (models = []) =>
      models.map((m) => ({
        key: m.familyName || m.label,
        label: m.familyName || m.label,
        hasTiers: false,
        defaultValue: m.id,
        tiers: [{ value: m.id, id: m.id, modelId: m.modelId, label: m.label, rawLabel: m.label, isDefault: Boolean(m.isDefault) }],
      })),
    getSettingsInheritOptionLabel: () => 'Inherit',
    computeModelSubmenuLayout: () => ({ left: 0, top: 0, width: 152, placement: 'right' }),
    isOverflowing: () => false,
    updateCoordinatorControls: () => {},
    syncSendButtonState: () => {},
    supportsThreadCancel: () => true,
    closeModelMenu: () => {},
    populateSettingsCodexModelPair: () => {},
    populateSettingsModelPair: (elM, elT, groups, target) => {
      elM.innerHTML = '<option value="MODEL_PLACEHOLDER_M26">Gemini 3 Pro (High)</option>';
      elM.value = target || 'MODEL_PLACEHOLDER_M26';
      elM.dataset.renderedEngine = 'antigravity';
      return groups || [];
    },
    setSettingsGroupsForKind: () => {},
    syncSettingsRowHint: () => {},
    syncSettingsActionState: () => {},
    getGlobalAgyLabelForMode: () => 'Inherit',
    buildSettingsSlotGroups: () => [],
    resolveCleanSettingsDraftCodexPair: (draft, fallback) => ({ ...fallback }),
    resolveCleanSettingsDraftAgyTarget: (draft, scope, saved) => draft?.agyModel ?? saved ?? 'inherit',
    getSavedSettingForScope: () => 'inherit',
    resolveSettingsOptionValue: (v) => v,
    getSettingsGroupsForKind: () => [],
    readSettingsSlotValue: () => 'inherit',
    renderTraceToolInnerHtml: (e) => `<span class="tool-inner">${e.rawTarget || ''}</span>`,
    isFiniteNum: (v) => Number.isFinite(Number(v)) && v !== null && v !== '',
    resolveCtxTone: () => 'ok',
    formatCtxTokenCount: (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)),
    formatCtxPercentText: (p) => `${Number(p).toFixed(1)}%`,
    formatCtxSpeedText: (s) => `${Math.round(s)} tok/s`,
    formatCtxLatencyText: (ms) => (ms ? `${ms}ms` : ''),
    resolveCtxBreakdownMeta: (g) => ({ label: g.label || 'Msgs', color: '#3b82f6' }),
    copyText: (txt, lbl) => copiedTexts.push({ txt, lbl }),
    flashToast: (msg, tone, dur) => toasts.push({ msg, tone, dur }),
    applyLocale: () => {},
    inspectServerInfo: () => {},
    syncHostConversationScope: async () => {},
    renderSettingsScreen: () => {},
    buildScopePayload: (extra = {}) => ({ workspacePath: 'C:/repo', coordinatorId: 'coord-1', ...extra }),
    postApi: async (postUrl, getUrl, payload, opts) => {
      apiCalls.push({ postUrl, getUrl, payload, opts });
      return nextPostRes(postUrl, payload, opts);
    },
    fetchJsonWithTimeout: async (url, fetchOpts, opts) => {
      apiCalls.push({ getUrl: url, fetchOpts, opts });
      return nextProbeFetch(url, fetchOpts, opts);
    },
    API_READ_TIMEOUT_MS: 8000,
    _bgRefresh: null,
  };

  vm.runInNewContext(
    `
    const SAFE_CODEX_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
    const BARE_CODEX_EFFORT_RE = /^(?:minimal|low|medium|high|xhigh|max|ultra)$/i;
    const CLAUDE_BUILTIN_MODELS_FALLBACK = [
      { slug: 'sonnet', displayName: 'Claude Sonnet (sonnet)' },
      { slug: 'opus', displayName: 'Claude Opus (opus)' },
      { slug: 'haiku', displayName: 'Claude Haiku (haiku)' },
    ];
    const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
    const CLAUDE_WORKTREE_PERM_MODES = ['bypassPermissions', 'acceptEdits', 'auto'];
    const CLAUDE_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    const CODEX_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    const DEFAULT_AGY_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/heic', 'image/heif'];
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    let serverCapabilities = new Set(['claude_engine', 'codex_engine']);
    let lastSnap = { watchdog: {}, codexProbe: null, claudeProbe: null };
    let lastHasGitRepo = true;
    let dispatchThreadMode = 'worktree';
    let dispatchEngineOverride = '';
    let dispatchModelSelectDirty = false;
    let lastDispatchModelSelectKey = '';
    let loadedSettingsData = { effective: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit', codex: {}, claude: { worktreePermissionMode: 'bypassPermissions' } }, settings: {} };
    let lastCodexProbe = null;
    let lastClaudeProbe = null;
    let claudeProbeLoadedAt = 0;
    let claudeProbeInFlight = null;
    let claudeProbeReqSeq = 0;
    let claudeProbeLoading = false;
    let claudeDirtyByUser = false;
    let claudeSaving = false;
    let claudeDraftPermMode = 'bypassPermissions';
    let claudeToastTimer = null;
    let claudeToastResetTimer = null;
    let openThreadId = '';
    let openThreadObj = null;
    let openDossierTaskKey = 'tsk-001';
    let lastDossierBgBarSig = '';
    let dossierActionBusy = false;
    let dossierLoading = false;
    let dossierData = { timeline: [] };
    let modelMenuOpen = false;
    let modelMenuFamilyKey = '';
    let pendingModelMenuCtx = null;
    let settingsScope = 'global';
    let settingsScreenOpen = false;
    let settingsDirtyByUser = false;
    let activeScopeKey = '';
    const settingsRowDrafts = { global: {}, project: {} };
    const pendingModelByThread = new Map();
    const openSubDetailIds = new Set();
    let selectableModels = [{ id: 'MODEL_PLACEHOLDER_M26', modelEnum: 'MODEL_PLACEHOLDER_M26', modelId: 'MODEL_PLACEHOLDER_M26', label: 'Gemini 3 Pro (High)', familyName: 'Gemini 3 Pro', isDefault: true }];
    let selectableModelsLoading = false;
    const elFEngineSeg = document.getElementById('f-engine-seg');
    const elBtnEngineAgy = document.getElementById('btn-engine-agy');
    const elBtnEngineCodex = document.getElementById('btn-engine-codex');
    const elBtnEngineClaude = document.getElementById('btn-engine-claude');
    const elFClaudeBanner = document.getElementById('f-claude-banner');
    const elFClaudeBannerText = document.getElementById('f-claude-banner-text');
    const elBtnFClaudeCopyInstall = document.getElementById('btn-f-claude-copy-install');
    const elBtnFClaudeCopyLogin = document.getElementById('btn-f-claude-copy-login');
    const elBtnFClaudeSettings = document.getElementById('btn-f-claude-settings');
    const elFCodexBanner = document.getElementById('f-codex-banner');
    const elFCodexBannerText = document.getElementById('f-codex-banner-text');
    const elBtnFCodexInstall = document.getElementById('btn-f-codex-install');
    const elBtnFCodexCopyLogin = document.getElementById('btn-f-codex-copy-login');
    const elBtnFCodexSettings = document.getElementById('btn-f-codex-settings');
    const elFModel = document.getElementById('f-model');
    const elFTier = document.getElementById('f-tier');
    const elFClaudeCustomWrap = document.getElementById('f-claude-custom-wrap');
    const elFClaudeCustomModel = document.getElementById('f-claude-custom-model');
    const elFClaudePermField = document.getElementById('f-claude-perm-field');
    const elFClaudePerm = document.getElementById('f-claude-perm');
    const elFClaudePermHint = document.getElementById('f-claude-perm-hint');
    const elBtnModeWorktree = document.getElementById('btn-mode-worktree');
    const elBtnModeReadOnly = document.getElementById('btn-mode-readonly');
    const elBtnModeReview = document.getElementById('btn-mode-review');
    const elFBranchField = document.getElementById('f-branch-field');
    const elLblFModeHint = document.getElementById('lbl-f-mode-hint');
    const elModelMenu = document.getElementById('pt-model-menu');
    const elModelMenuBtn = document.getElementById('btn-comp-model');
    const elLiveBar = document.getElementById('live-bar');
    const elClaudeCard = document.getElementById('settings-claude-card');
    const elClaudeStatusBadge = document.getElementById('claude-status-badge');
    const elValClaudeBinStatus = document.getElementById('val-claude-bin-status');
    const elValClaudeAuthStatus = document.getElementById('val-claude-auth-status');
    const elClaudeGitBashRow = document.getElementById('claude-gitbash-row');
    const elValClaudeGitBashStatus = document.getElementById('val-claude-gitbash-status');
    const elClaudeInstallHintRow = document.getElementById('claude-install-hint-row');
    const elClaudeInstallCmdCode = document.getElementById('claude-install-cmd-code');
    const elBtnClaudeCopyInstall = document.getElementById('btn-claude-copy-install');
    const elClaudeLoginHintRow = document.getElementById('claude-login-hint-row');
    const elClaudeLoginCmdCode = document.getElementById('claude-login-cmd-code');
    const elBtnClaudeCopyLogin = document.getElementById('btn-claude-copy-login');
    const elClaudeUnsupportedHint = document.getElementById('claude-unsupported-hint');
    const elSetClaudeBinary = document.getElementById('set-claude-binary');
    const elSetClaudePermSeg = document.getElementById('set-claude-perm-seg');
    const elSetClaudeDefaultModel = document.getElementById('set-claude-default-model');
    const elSetClaudeCustomWrap = document.getElementById('set-claude-custom-wrap');
    const elSetClaudeCustomModel = document.getElementById('set-claude-custom-model');
    const elSetClaudeDefaultEffort = document.getElementById('set-claude-default-effort');
    const elClaudeSettingsErr = document.getElementById('claude-settings-err');
    const elClaudeSettingsToast = document.getElementById('claude-settings-toast');
    const elBtnClaudePmFollow = document.getElementById('btn-claude-pm-follow');
    const elBtnClaudePmBypass = document.getElementById('btn-claude-pm-bypass');
    const elBtnClaudePmAccept = document.getElementById('btn-claude-pm-accept');
    const elBtnClaudePmAuto = document.getElementById('btn-claude-pm-auto');
    const elBtnClaudeSave = document.getElementById('btn-claude-save');
    const elBtnClaudeReset = document.getElementById('btn-claude-reset');
    const getCurrentEffectiveSettings = () => loadedSettingsData?.effective || {};

    ${extractBalancedFn(appJs, 'supportsCodexEngine')}
    ${extractBalancedFn(appJs, 'supportsClaudeEngine')}
    ${extractBalancedFn(appJs, 'getThreadEngine')}
    ${extractBalancedFn(appJs, 'isCodexThread')}
    ${extractBalancedFn(appJs, 'isClaudeThread')}
    ${extractBalancedFn(appJs, 'isCliEngineThread')}
    ${extractBalancedFn(appJs, 'isThreadAbnormalExit')}
    ${extractBalancedFn(appJs, 'getThreadAbnormalError')}
    ${extractBalancedFn(appJs, 'canOpenThreadInMain')}
    ${extractBalancedFn(appJs, 'setSelectRenderedEngine')}
    ${extractBalancedFn(appJs, 'getSelectRenderedEngine')}
    ${extractBalancedFn(appJs, 'isBareCodexEffortToken')}
    ${extractBalancedFn(appJs, 'normalizeSettingsModeKind')}
    ${extractBalancedFn(appJs, 'settingsModeToCodexKey')}
    ${extractBalancedFn(appJs, 'getDispatchThreadMode')}
    ${extractBalancedFn(appJs, 'sanitizeDraftCodexModel')}
    ${extractBalancedFn(appJs, 'sanitizeDraftClaudeModel')}
    ${extractBalancedFn(appJs, 'resolveEffectiveCodexModePair')}
    ${extractBalancedFn(appJs, 'resolveEffectiveClaudeModePair')}
    ${extractBalancedFn(appJs, 'getCodexCatalogModelsList')}
    ${extractBalancedFn(appJs, 'getClaudeCatalogModelsList')}
    ${extractBalancedFn(appJs, 'formatCodexEffortDisplay')}
    ${extractBalancedFn(appJs, 'formatCodexModelWithEffortLabel')}
    ${extractBalancedFn(appJs, 'formatCodexAutoDisplayForMode')}
    ${extractBalancedFn(appJs, 'formatClaudeModelWithEffortLabel')}
    ${extractBalancedFn(appJs, 'formatClaudeAutoDisplayForMode')}
    ${extractBalancedFn(appJs, 'resolvePreferredClaudeInstallCommand')}
    ${extractBalancedFn(appJs, 'getEffectiveDefaultEngineForMode')}
    ${extractBalancedFn(appJs, 'getEffectiveDefaultDisplayForMode')}
    ${extractBalancedFn(appJs, 'getDispatchEngine')}
    ${extractBalancedFn(appJs, 'syncDispatchClaudeBanner')}
    ${extractBalancedFn(appJs, 'syncDispatchClaudeCustomModelVisibility')}
    ${extractBalancedFn(appJs, 'syncDispatchClaudePermissionUi')}
    ${extractBalancedFn(appJs, 'syncDispatchCodexBanner')}
    ${extractBalancedFn(appJs, 'syncDispatchModeUi')}
    ${extractBalancedFn(appJs, 'syncDispatchCodexEffortSelect')}
    ${extractBalancedFn(appJs, 'syncDispatchClaudeEffortSelect')}
    ${extractBalancedFn(appJs, 'setDispatchThreadMode')}
    ${extractBalancedFn(appJs, 'setDispatchEngine')}
    ${extractBalancedFn(appJs, 'readDispatchModelValue')}
    ${extractBalancedFn(appJs, 'readDispatchReasoningEffortValue')}
    ${extractBalancedFn(appJs, 'populateDispatchModelSelect')}
    ${appJs.slice(appJs.indexOf('const SETTINGS_ROW_META ='), appJs.indexOf('function getSettingsRowMeta('))}
    ${extractBalancedFn(appJs, 'getSettingsRowMeta')}
    ${extractBalancedFn(appJs, 'getSettingsRowDom')}
    ${extractBalancedFn(appJs, 'getSettingsRowDraft')}
    ${extractBalancedFn(appJs, 'getGlobalCodexEngine')}
    ${extractBalancedFn(appJs, 'getSavedCodexEngineForScope')}
    ${extractBalancedFn(appJs, 'getSavedCodexModePair')}
    ${extractBalancedFn(appJs, 'getSavedClaudeModePair')}
    ${extractBalancedFn(appJs, 'readSettingsEngineValue')}
    ${extractBalancedFn(appJs, 'readCleanSettingsAgyDraftOrSaved')}
    ${extractBalancedFn(appJs, 'getEffectiveDraftEngineForRow')}
    ${extractBalancedFn(appJs, 'readSettingsAgySlotValue')}
    ${extractBalancedFn(appJs, 'readSettingsClaudePair')}
    ${extractBalancedFn(appJs, 'readSettingsCodexPair')}
    ${extractBalancedFn(appJs, 'buildUnifiedSettingsClaudePatch')}
    ${extractBalancedFn(appJs, 'populateSettingsEngineSelect')}
    ${extractBalancedFn(appJs, 'populateSettingsClaudeEffortSelect')}
    ${extractBalancedFn(appJs, 'populateSettingsClaudeModelPair')}
    ${extractBalancedFn(appJs, 'captureSettingsRowDomIntoDraft')}
    ${extractBalancedFn(appJs, 'resolveCleanSettingsDraftClaudePair')}
    ${extractBalancedFn(appJs, 'onSettingsRowEngineChange')}
    ${extractBalancedFn(appJs, 'getClaudeComposerCatalog')}
    ${extractBalancedFn(appJs, 'renderSwarmRow')}
    ${extractBalancedFn(appJs, 'renderO2ThreadCard')}
    ${extractBalancedFn(appJs, 'renderTaskDossierBgBar')}
    ${extractBalancedFn(appJs, 'renderTaskDossierTimelinePane')}
    ${extractBalancedFn(appJs, 'renderThreadHeader')}
    ${extractBalancedFn(appJs, 'renderTraceEntriesHtml')}
    ${extractBalancedFn(appJs, 'normalizeAttachmentMimeType')}
    ${extractBalancedFn(appJs, 'findCatalogModelEntryForAttachments')}
    ${extractBalancedFn(appJs, 'getThreadAttachmentPolicy')}
    ${extractBalancedFn(appJs, 'buildThreadContextPopoverHtml')}
    ${extractBalancedFn(appJs, 'clearClaudeToast')}
    ${extractBalancedFn(appJs, 'flashClaudeToast')}
    ${extractBalancedFn(appJs, 'syncClaudePermButtons')}
    ${extractBalancedFn(appJs, 'syncClaudeDefaultsInputs')}
    ${extractBalancedFn(appJs, 'renderClaudeSettingsCard')}
    ${extractBalancedFn(appJs, 'loadClaudeProbe')}
    ${extractBalancedFn(appJs, 'submitClaudeSettingsSave')}
    ${appJs.slice(resumeBindStart, resumeBindEnd)}

    this.api = {
      setCaps: (c) => { serverCapabilities = new Set(c); },
      setLocale: (loc) => { curLocale = loc; },
      I18N,
      setClaudeProbe: (p) => { lastClaudeProbe = p; },
      setDossierTimeline: (items) => { dossierData = { timeline: items }; },
      setOpenThread: (th) => { openThreadObj = th; openThreadId = th?.threadId || ''; },
      setClaudeDirty: (v) => { claudeDirtyByUser = Boolean(v); },
      setSettingsScope: (s, k) => { settingsScope = s; if (loadedSettingsData) loadedSettingsData.scopeKey = k; },
      supportsClaudeEngine,
      isClaudeThread,
      canOpenThreadInMain,
      setDispatchEngine,
      setDispatchThreadMode,
      populateDispatchModelSelect,
      syncDispatchClaudeEffortSelect,
      readDispatchReasoningEffortValue,
      populateSettingsClaudeEffortSelect,
      syncDispatchClaudeCustomModelVisibility,
      readDispatchModelValue,
      populateSettingsEngineSelect,
      populateSettingsClaudeModelPair,
      onSettingsRowEngineChange,
      readSettingsClaudePair,
      buildUnifiedSettingsClaudePatch,
      getClaudeComposerCatalog,
      renderSwarmRow,
      renderO2ThreadCard,
      renderTaskDossierBgBar,
      renderTaskDossierTimelinePane,
      renderThreadHeader,
      renderTraceEntriesHtml,
      getThreadAttachmentPolicy,
      buildThreadContextPopoverHtml,
      renderClaudeSettingsCard,
      loadClaudeProbe,
      submitClaudeSettingsSave,
      setDraftPermMode: (m) => { claudeDraftPermMode = m; },
    };
    `,
    ctx,
  );

  // 1. Capability gating + 3-engine dispatch drawer + custom model + permissionMode + #f-claude-banner
  ctx.api.setCaps(['codex_engine']);
  assert.equal(ctx.api.supportsClaudeEngine(), false);
  ctx.api.setDispatchEngine('claude');
  assert.equal(getEl('btn-engine-claude').hidden, true);
  ctx.api.setCaps(['codex_engine', 'claude_engine']);
  assert.equal(ctx.api.supportsClaudeEngine(), true);

  ctx.api.setClaudeProbe({ found: false, loginStatus: { loggedIn: false }, installCommands: { macosLinux: 'curl -fsSL https://claude.ai/install.sh | bash' }, loginCommand: 'claude auth login' });
  ctx.api.setDispatchEngine('claude');
  assert.equal(getEl('btn-engine-claude').hidden, false);
  assert.equal(getEl('f-claude-banner').hidden, false);
  assert.equal(getEl('btn-f-claude-copy-install').hidden, false);
  assert.equal(getEl('btn-f-claude-settings').textContent, 'Claude Code Settings');
  assert.notEqual(getEl('btn-f-claude-settings').textContent, ctx.api.I18N.en.codexSettingsBtn);
  assert.equal(getEl('f-claude-perm-field').hidden, false);
  assert.equal(getEl('f-claude-perm').disabled, false);

  for (const [loc, expectedBtn] of [
    ['zh-CN', 'Claude Code 设置'],
    ['zh-TW', 'Claude Code 設定'],
    ['en', 'Claude Code Settings'],
  ]) {
    ctx.api.setLocale(loc);
    ctx.api.populateDispatchModelSelect();
    assert.equal(getEl('btn-f-claude-settings').textContent, expectedBtn);
    assert.notEqual(getEl('btn-f-claude-settings').textContent, ctx.api.I18N[loc].codexSettingsBtn);
  }

  // P3-6: Claude effort selectors strictly align with CLAUDE_EFFORT_SET (reject minimal & ultra)
  ctx.api.syncDispatchClaudeEffortSelect('claude-sonnet-4-6', 'minimal');
  assert.equal(getEl('f-tier').options.some((o) => o.value === 'minimal' || o.value === 'ultra'), false);
  assert.equal(getEl('f-tier').value, '');
  getEl('f-tier').innerHTML = '<option value="minimal">Minimal</option><option value="ultra">Ultra</option><option value="xhigh">XHigh</option>';
  getEl('f-tier').value = 'minimal';
  assert.equal(ctx.api.readDispatchReasoningEffortValue(), '');
  getEl('f-tier').value = 'ultra';
  assert.equal(ctx.api.readDispatchReasoningEffortValue(), '');
  getEl('f-tier').value = 'xhigh';
  assert.equal(ctx.api.readDispatchReasoningEffortValue(), 'xhigh');

  const tmpEffortSel = makeFakeElement('tmp-claude-effort', 'select');
  ctx.api.populateSettingsClaudeEffortSelect(tmpEffortSel, 'worktree', 'global', 'ultra');
  assert.equal(tmpEffortSel.options.some((o) => o.value === 'minimal' || o.value === 'ultra'), false);
  assert.equal(tmpEffortSel.value, '');

  ctx.api.setDispatchThreadMode('readonly');
  assert.equal(getEl('f-claude-perm').disabled, true, 'readonly mode must lock Claude permissionMode selector');
  ctx.api.setDispatchThreadMode('worktree');

  ctx.api.setClaudeProbe({ found: true, version: '2.1.63', gitBash: { required: true, available: false }, loginStatus: { loggedIn: true }, loginCommand: 'claude auth login' });
  ctx.api.populateDispatchModelSelect();
  assert.equal(getEl('f-claude-banner').hidden, false, 'Missing Windows Git Bash must warn in drawer banner');

  ctx.api.setClaudeProbe({
    found: true,
    version: '2.1.63',
    gitBash: { required: false, available: true },
    loginStatus: { loggedIn: true },
    models: [{ slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' }],
  });
  ctx.api.populateDispatchModelSelect();
  assert.equal(getEl('f-claude-banner').hidden, true);
  assert.equal(getEl('f-model').options.some((o) => o.value === '__custom__'), true);
  assert.equal(getEl('f-tier').options.some((o) => o.value === 'max'), true);
  getEl('f-model').value = '__custom__';
  ctx.api.syncDispatchClaudeCustomModelVisibility(true);
  assert.equal(getEl('f-claude-custom-wrap').hidden, false);
  getEl('f-claude-custom-model').value = 'claude-opus-4-6[1m]';
  assert.equal(ctx.api.readDispatchModelValue(), 'claude-opus-4-6[1m]');

  // 2. Settings 3-engine dataset.renderedEngine isolation
  const elWtEngine = getEl('set-worktree-engine', 'select');
  const elWtModel = getEl('set-worktree-model', 'select');
  const elWtTier = getEl('set-worktree-tier', 'select');
  ctx.api.populateSettingsEngineSelect(elWtEngine, 'worktree', 'global', 'antigravity');
  elWtModel.innerHTML = '<option value="MODEL_PLACEHOLDER_M26">Gemini 3 Pro (High)</option>';
  elWtModel.value = 'MODEL_PLACEHOLDER_M26';
  elWtModel.dataset.renderedEngine = 'antigravity';
  elWtEngine.value = 'claude';
  ctx.api.onSettingsRowEngineChange('worktree');
  assert.equal(elWtModel.dataset.renderedEngine, 'claude');
  elWtModel.value = 'claude-sonnet-4-6';
  elWtTier.value = 'xhigh';
  elWtEngine.value = 'antigravity';
  ctx.api.onSettingsRowEngineChange('worktree');
  const patch = ctx.api.buildUnifiedSettingsClaudePatch('global');
  assert.equal(patch.modeModels.worktree.model, 'claude-sonnet-4-6');
  assert.equal(patch.modeModels.worktree.effort, 'xhigh');

  // 3. Claude badges across Swarm / O2 card / Dossier Timeline & BgBar / View B Header + Resume + Subagent
  const claudeTh = {
    threadId: 'pt-claude-1',
    localId: 'thr-009',
    conversationId: 'claude:thr-009',
    engine: 'claude',
    title: 'Claude refactor',
    bucket: 'idle',
    threadType: 'worktree',
    createWorktree: true,
    claude: { sessionId: 'claude-sess-xyz-1234', permissionMode: 'bypassPermissions', ephemeral: false },
  };
  assert.equal(ctx.api.isClaudeThread(claudeTh), true);
  assert.equal(ctx.api.canOpenThreadInMain(claudeTh), false);
  assert.match(ctx.api.renderSwarmRow(claudeTh), /o2-engine-badge is-claude/);
  assert.match(ctx.api.renderO2ThreadCard(claudeTh), /o2-engine-badge is-claude/);
  ctx._bgRefresh = { status: 'running', threadId: 'pt-claude-1', localId: 'thr-009', engine: 'claude', triggerSource: 'manual' };
  ctx.api.renderTaskDossierBgBar();
  assert.match(getEl('dossier-bg-refresh-bar').innerHTML, /o2-engine-badge is-claude/);
  ctx.api.setDossierTimeline([claudeTh]);
  ctx.api.renderTaskDossierTimelinePane();
  assert.match(getEl('dossier-pane-timeline').innerHTML, /o2-engine-badge is-claude/);

  ctx.api.setOpenThread(claudeTh);
  ctx.api.renderThreadHeader(claudeTh);
  assert.equal(getEl('chat-engine-badge').className, 'o2-engine-badge is-claude');
  assert.equal(getEl('chat-sandbox-badge').classList.contains('is-claude-bypass'), true);
  assert.equal(getEl('btn-copy-codex-resume').disabled, false);
  await getEl('btn-copy-codex-resume').trigger('click');
  assert.equal(copiedTexts.at(-1).txt, 'claude --resume claude-sess-xyz-1234');

  const ephemeralTh = { ...claudeTh, claude: { sessionId: 'claude-sess-xyz-1234', ephemeral: true, permissionMode: 'dontAsk' } };
  ctx.api.setOpenThread(ephemeralTh);
  ctx.api.renderThreadHeader(ephemeralTh);
  assert.equal(getEl('btn-copy-codex-resume').disabled, true, 'Ephemeral session must disable resume button');
  assert.ok(
    ctx.api
      .getClaudeComposerCatalog(claudeTh)
      .some((m) => m.modelId === 'claude-sonnet-4-6' && m.reasoningEffort === 'xhigh' && m.isClaude),
  );

  const subTrace = ctx.api.renderTraceEntriesHtml({
    id: 'tr-sub',
    entries: [{ kind: 'tool', category: 'tool', rawTarget: 'Read src/a.mjs', subagent: true }],
  });
  assert.match(subTrace, /pt-subagent-pill/);

  // 4. Attachments policy & Context popover Claude cacheWrite/costUsd
  const claudePolicy = ctx.api.getThreadAttachmentPolicy(claudeTh);
  assert.equal(claudePolicy.isClaude, true);
  assert.equal(claudePolicy.allowPdf, false);
  assert.deepEqual([...claudePolicy.allowedImageMimes], ['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

  const ctxHtml = ctx.api.buildThreadContextPopoverHtml(
    {
      modelName: 'Claude Sonnet 4.6',
      context: { usedTokens: 5000, maxTokens: 200000, percent: 2.5 },
      totals: { inputTokens: 1200, cacheReadTokens: 3000, cacheWriteTokens: 800, outputTokens: 400, costUsd: 0.042 },
      breakdown: { supported: false, groups: [] },
      speed: { supported: false },
    },
    claudeTh,
  );
  assert.match(ctxHtml, /pt-ctx-claude-meta/);
  assert.match(ctxHtml, /pt-ctx-cost-pill/);
  assert.match(ctxHtml, /\$0\.04/);

  // 5. #settings-claude-card probe caching + render + save contract
  await ctx.api.loadClaudeProbe(false);
  fakeNow += 5000;
  await ctx.api.loadClaudeProbe(false);
  assert.equal(apiCalls.filter((c) => c.getUrl?.startsWith('/api/claude_probe')).length, 1, 'Healthy probe must use 60s cache');

  ctx.api.setClaudeProbe({
    found: true,
    version: '2.1.63',
    binaryPath: '/usr/local/bin/claude',
    gitBash: { required: false, available: true },
    loginStatus: { loggedIn: true, authMode: 'oauth' },
    models: [{ slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' }],
  });
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(getEl('claude-status-badge').textContent, 'Ready');

  ctx.api.setDraftPermMode('acceptEdits');
  await ctx.api.submitClaudeSettingsSave(false);
  const saveCall = apiCalls.find((c) => c.postUrl === '/api/settings_save');
  assert.ok(saveCall);
  assert.equal(saveCall.payload.section, 'claude');
  assert.equal(saveCall.payload.claude.worktreePermissionMode, 'acceptEdits');
  assert.equal(saveCall.opts.timeoutMs, 0);
  assert.equal(saveCall.opts.allowGetFallback, false);
  assert.equal(saveCall.opts.expectServerInfo, true);
});

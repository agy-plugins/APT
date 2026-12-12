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
  CLAUDE_BUILTIN_MODELS,
  probeClaudeEnvironment,
  probeWindowsGitBash,
  resetClaudeProbeCache,
} from '../lib/engines/claude-client.mjs';
import { resetCodexProbeCache } from '../lib/engines/codex-client.mjs';
import { normalizeKey, saveRegistry } from '../lib/store.mjs';
import { claimInFlightLockInDb, openStoreDb } from '../lib/db.mjs';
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

async function startClaudeSidecarHttpServer(
  t,
  { tempRoot, geminiDir, appDataDir, lsAddress, extraEnv = {}, mockSshExe = '', mockSshScriptPath = '' },
) {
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
  if (typeof opts === 'function') {
    cb = opts;
    opts = {};
  }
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
  const loader = join(tempRoot, 'claude-sdk-loader.mjs');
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
  if (MOCK_CP_URL && specifier === 'node:child_process' && String(ctx?.parentURL || '').includes('claude-ssh.mjs')) {
    return { url: MOCK_CP_URL, shortCircuit: true };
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

function extractBalancedBracedBlock(source, sliceStart, bodyStart, label) {
  assert.notEqual(bodyStart, -1, `Expected opening brace for ${label}`);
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
      if (depth === 0) return source.slice(sliceStart, i + 1);
    }
  }
  throw new Error(`Unclosed block for ${label}`);
}

function extractBalancedFn(source, fnName) {
  let start = source.indexOf(`async function ${fnName}(`);
  if (start === -1) start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `Expected function ${fnName} in app.js`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  return extractBalancedBracedBlock(source, start, bodyStart, fnName);
}

function extractBalancedIfBlock(source, matcher, label = String(matcher)) {
  let start = -1;
  if (matcher instanceof RegExp) {
    const m = matcher.exec(source);
    if (m) start = m.index;
  } else {
    start = source.indexOf(matcher);
  }
  assert.notEqual(start, -1, `Expected block ${label} in app.js`);
  const bodyStart = source.indexOf('{', start);
  return extractBalancedBracedBlock(source, start, bodyStart, label);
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

test('Issue #71 Phase 2 static & hygiene contracts: rev 38, 48 capabilities, claude_engine, HTML/CSS/I18N parity & security', () => {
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
  assert.match(mainJs, /const\s+SERVER_API_REVISION\s*=\s*41\s*;/);
  const capsMatch = mainJs.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const caps = [...capsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.equal(caps.length, 51, `Expected 51 capabilities, got ${caps.length}`);
  assert.equal(caps.includes('claude_engine'), true);
  assert.match(mainJs, /app\.api\(\s*['"]\/api\/claude_probe['"]\s*,\s*\(data\)\s*=>\s*handleClaudeProbe/);
  assert.match(mainJs, /err\.code\s*=\s*['"]invalid_request['"];\s*[\s\S]*?err\.statusCode\s*=\s*400;/);
  const probeCalls = [...mainJs.matchAll(/probeClaudeEnvironment\s*\(\s*\{[\s\S]*?\}\s*\)/g)];
  assert.equal(probeCalls.length, 3, `Expected 3 probeClaudeEnvironment calls in main.mjs, got ${probeCalls.length}`);
  for (const call of probeCalls) {
    assert.match(call[0], /skipSystemPathLookup:\s*true/, 'All Sidecar probeClaudeEnvironment calls must set skipSystemPathLookup: true');
  }
  assert.match(mainJs, /handleThreadSend[\s\S]*?rawSendPermissionMode[\s\S]*?invalid_request[\s\S]*?statusCode\s*=\s*400/);

  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*41\s*;/);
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

  // 1. HTML boot meta & headers reflect rev 30
  const rootRes = await sidecar.request('/');
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers.get('x-pt-api-revision'), '41');
  const metaMatch = rootRes.text.match(/<meta\s+name="pt-client-boot"\s+content="([^"]+)">/i);
  assert.ok(metaMatch);
  const bootMeta = JSON.parse(metaMatch[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  assert.equal(bootMeta.apiRevision, 41);

  // 2. GET & POST /api/claude_probe
  const getProbe = await sidecar.request('/api/claude_probe');
  assert.equal(getProbe.json.ok, true);
  assert.equal(getProbe.json.action, 'claude_probe');
  assert.equal(getProbe.json.serverInfo.apiRevision, 41);
  assert.equal(getProbe.json.serverInfo.capabilities.length, 51);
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
  assert.equal(saveGlobalClaude.json.serverInfo.apiRevision, 41);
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
  assert.equal(dispOk.json.serverInfo.apiRevision, 41);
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
  assert.equal(sendPng.json.serverInfo.apiRevision, 41);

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
  assert.equal(getEl('f-claude-perm-field').hidden, true, 'readonly mode must hide Claude permissionMode block');
  assert.equal(getEl('f-claude-perm').disabled, true, 'readonly mode must lock Claude permissionMode selector');
  ctx.api.setDispatchThreadMode('worktree');
  assert.equal(getEl('f-claude-perm-field').hidden, false);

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

test('Issue #72 Phase 2 static contracts: rev 38, 48 capabilities, claude_ssh_transport, zero implicit SSH, trilingual SSH I18N, 19 CSS infinite blocks & 10 READMEs', () => {
  const mainJs = readFileSync(MAIN_MJS_PATH, 'utf8');
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const indexHtml = readFileSync(INDEX_HTML_PATH, 'utf8');
  const themeCss = readFileSync(THEME_CSS_PATH, 'utf8');
  const storeJs = readFileSync(join(REPO_ROOT, 'lib/store.mjs'), 'utf8');
  const packerJs = readFileSync(join(REPO_ROOT, 'lib/engines/claude-ssh-packer.mjs'), 'utf8');
  const selfJs = readFileSync(new URL(import.meta.url), 'utf8');

  assert.match(mainJs, /const\s+SERVER_API_REVISION\s*=\s*41\s*;/);
  const capsMatch = mainJs.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const caps = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(caps.length, 51, `Expected 51 capabilities, got ${caps.length}`);
  assert.ok(caps.includes("'claude_ssh_transport'"), 'SERVER_CAPABILITIES must include claude_ssh_transport');
  assert.doesNotMatch(mainJs, /\bexecFileSync\b/);
  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*41\s*;/);
  assert.match(appJs, /function\s+supportsClaudeSshTransport\s*\(/);

  // Exact 3 probeClaudeEnvironment call sites with skipSystemPathLookup: true & cacheOnly SSH gating
  const probeCalls = mainJs.match(/probeClaudeEnvironment\s*\(\s*\{[\s\S]*?\}\s*\)/g) || [];
  assert.equal(probeCalls.length, 3, `Expected 3 probeClaudeEnvironment call sites, got ${probeCalls.length}`);
  for (const callSrc of probeCalls) {
    assert.match(callSrc, /skipSystemPathLookup:\s*true/);
  }
  assert.match(mainJs, /handleSettings[\s\S]*?cacheOnly:\s*isSshTransport/);
  assert.match(mainJs, /handleSaveSettings[\s\S]*?pickProbeScopeFields\(data\)/);
  assert.match(mainJs, /handleSaveSettings[\s\S]*?cacheOnly:\s*isSshTransport/);
  assert.match(mainJs, /app\.api\(\s*['"]\/api\/claude_ssh_preview['"]\s*,\s*handleClaudeSshPreview\s*,\s*['"]POST['"]\s*\)/);
  assert.doesNotMatch(mainJs, /registerDualApi\(\s*['"]\/api\/claude_ssh_preview['"]/);
  assert.match(mainJs, /handleClaudeProbe[\s\S]*?method\s*===\s*['"]GET['"]\s*&&\s*hasDraftParams[\s\S]*?405/);
  assert.match(mainJs, /handleClaudeProbe[\s\S]*?cacheOnly\s*=\s*method\s*===\s*['"]GET['"]\s*&&\s*isSshTransport\s*\?\s*true/);
  assert.match(appJs, /function\s+isClaudeSshProbeProtected\s*\(/);
  assert.match(appJs, /resetScopeOnConversationChange[\s\S]*?claudeProbeLoading\s*=\s*false/);
  assert.match(appJs, /loadClaudeProbe[\s\S]*?finally\s*\{\s*if\s*\(\s*seq\s*===\s*claudeProbeReqSeq\s*\)/);
  assert.match(appJs, /elBtnSettingsRefreshModels[\s\S]*?!isSshProtectedNow[\s\S]*?loadClaudeProbe\(true,\s*\{\s*allowSsh:\s*false\s*\}\)/);
  assert.match(appJs, /elBtnClaudeSshTest[\s\S]*?loadClaudeProbe\(true,\s*\{\s*allowSsh:\s*true\s*\}\)/);
  assert.match(appJs, /elBtnClaudeRefresh[\s\S]*?isClaudeSshProbeProtected\(\)[\s\S]*?loadClaudeProbe\(false,\s*\{\s*allowSsh:\s*false\s*\}\)/);
  assert.match(themeCss, /@media\s*\(max-width:\s*400px\)\s*\{[\s\S]*?\.claude-ssh-grid,\s*\r?\n\s*\.claude-ssh-mapping-row\s*\{\s*\r?\n\s*grid-template-columns:\s*1fr;/);

  // Zero U+00B7, strict LF on .mjs, and 19 CSS infinite rules
  for (const [label, src] of [
    ['sidecars/threads/main.mjs', mainJs],
    ['sidecars/threads/app.js', appJs],
    ['sidecars/threads/index.html', indexHtml],
    ['sidecars/threads/theme.css', themeCss],
    ['lib/store.mjs', storeJs],
    ['lib/engines/claude-ssh-packer.mjs', packerJs],
    ['tests/claude-sidecar-ui.test.mjs', selfJs],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${label} must not contain U+00B7`);
    if (label.endsWith('.mjs')) {
      assert.equal(src.includes('\r'), false, `${label} must use strict LF`);
    }
  }
  const infMatches = themeCss.match(/animation\s*:[^;\n]*\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `Expected strictly 19 infinite CSS declarations, got ${infMatches.length}`);
  assert.equal(/transition:\s*all\b/.test(themeCss), false, 'theme.css must not use transition: all');
  assert.equal(/var\(--pt-surface\)/.test(themeCss), false, 'theme.css must not use bare var(--pt-surface)');
  assert.match(themeCss, /\.o2-ssh-pill/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.o2-ssh-pill/);
  assert.match(themeCss, /:root\[data-status-tint="off"\]\s+\.o2-ssh-pill/);

  // Required HTML mounts for SSH UI
  for (const id of [
    'claude-transport-group', 'set-claude-transport-seg', 'btn-claude-tr-inherit', 'btn-claude-tr-local', 'btn-claude-tr-ssh',
    'claude-ssh-section', 'set-claude-ssh-mode-seg', 'btn-claude-ssh-mode-inherit', 'btn-claude-ssh-mode-stdin', 'btn-claude-ssh-mode-remote',
    'set-claude-ssh-host', 'set-claude-ssh-port', 'set-claude-ssh-remote-bin', 'set-claude-ssh-timeout',
    'claude-ssh-local-bin-row', 'set-claude-ssh-bin', 'claude-ssh-stdin-section', 'set-claude-ssh-remote-cwd', 'set-claude-ssh-max-payload',
    'claude-ssh-stdin-lock-note', 'claude-ssh-remote-section', 'btn-claude-ssh-add-mapping', 'claude-ssh-mappings-list',
    'btn-claude-ssh-serial-switch', 'claude-ssh-serial-seg', 'btn-claude-ssh-test', 'claude-ssh-probe-actions',
    'f-claude-ssh-block-alert', 'f-claude-ssh-remote-hint', 'f-claude-ssh-context-box',
    'f-claude-ssh-ctx-mode', 'f-claude-ssh-range-row', 'f-claude-ssh-files-row', 'btn-claude-ssh-preview', 'claude-ssh-preview-result',
    'chat-ssh-badge',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `index.html missing #${id}`);
  }

  // Trilingual I18N symmetry for all claude* keys (en, zh-CN, zh-TW)
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const i18nCtx = { I18N: null };
  vm.createContext(i18nCtx);
  vm.runInContext(`${appJs.slice(i18nStart, i18nEnd)}; this.__out = I18N;`, i18nCtx);
  const I18N = i18nCtx.__out;
  const enKeys = Object.keys(I18N.en).filter((k) => k.startsWith('claude')).sort();
  assert.deepEqual(Object.keys(I18N['zh-CN']).filter((k) => k.startsWith('claude')).sort(), enKeys);
  assert.deepEqual(Object.keys(I18N['zh-TW']).filter((k) => k.startsWith('claude')).sort(), enKeys);
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of enKeys) {
      assert.equal(typeof I18N[loc][k], typeof I18N.en[k], `Locale ${loc} mismatch for ${k}`);
      if (typeof I18N[loc][k] === 'function') {
        const rendered =
          k === 'claudeSshPreviewIncluded' || k === 'claudeSshPreviewSkipped'
            ? I18N[loc][k](['a.mjs', 'b.mjs'])
            : k === 'claudeSshPillLabel' || k === 'claudeSshPillTip'
              ? I18N[loc][k]({ host: 'work-vm', mode: 'stdin_review' })
              : k === 'claudeSshClientFound'
                ? I18N[loc][k]('/usr/bin/ssh')
                : I18N[loc][k]('sample', '2 KB', 3, 1);
        assert.ok(rendered && typeof rendered === 'string', `${loc}.${k} returned non-string`);
        assert.equal(rendered.includes('undefined'), false, `${loc}.${k} returned undefined`);
        assert.equal(rendered.includes('\u00B7'), false, `${loc}.${k} contained U+00B7`);
      } else if (I18N[loc][k] && typeof I18N[loc][k] === 'object') {
        const serialized = JSON.stringify(I18N[loc][k]);
        assert.equal(serialized.includes('\u00B7'), false, `${loc}.${k} contained U+00B7`);
        assert.equal(serialized.includes('undefined'), false, `${loc}.${k} contained undefined`);
      } else {
        assert.equal(typeof I18N[loc][k], 'string', `${loc}.${k} expected string`);
        assert.equal(I18N[loc][k].includes('\u00B7'), false, `${loc}.${k} contained U+00B7`);
      }
    }
  }

  // 10 READMEs synced to rev 38, 48 capabilities, 37 drift files, and SSH modules
  for (const readmeName of [
    'README.md', 'README.zh-CN.md', 'README.zh-TW.md', 'README.ja.md', 'README.ko.md',
    'README.pt.md', 'README.es.md', 'README.fr.md', 'README.it.md', 'README.ru.md',
  ]) {
    const raw = readFileSync(join(REPO_ROOT, readmeName));
    assert.equal(raw.subarray(0, 3).equals(Buffer.from([0xEF, 0xBB, 0xBF])), false, `${readmeName} must not have BOM`);
    const txt = raw.toString('utf8');
    assert.equal(txt.includes('\u00B7'), false, `${readmeName} must not contain U+00B7`);
    assert.ok(txt.includes('rev 41'), `${readmeName} missing rev 40`);
    assert.equal(txt.includes('rev 28'), false, `${readmeName} still has rev 28`);
    assert.ok(txt.includes('40'), `${readmeName} missing 40`);
    assert.ok(txt.includes('claude_ssh_transport'), `${readmeName} missing claude_ssh_transport`);
    assert.ok(txt.includes('claude-ssh.mjs') && txt.includes('claude-ssh-packer.mjs'), `${readmeName} missing SSH modules`);
    assert.ok(txt.includes('reviewContext'), `${readmeName} must document stdin_review follow-up reviewContext re-packing`);
    for (const staleTerm of ['per-thread `serialOnly`', 'per-thread serialOnly', '线程级 `serialOnly`', '執行緒級 `serialOnly`', 'スレッド単位 `serialOnly`', '스레드별 `serialOnly`', 'por thread `serialOnly`', 'verrou `serialOnly` 409 par thread', 'на поток']) {
      assert.equal(txt.includes(staleTerm), false, `${readmeName} still contains stale per-thread wording: ${staleTerm}`);
    }
  }
});

test('Issue #72 Phase 2 Sidecar HTTP E2E: zero implicit SSH probe, scoped /api/claude_probe, /api/claude_ssh_preview & /api/dispatch 400/409', async (t) => {
  const { tempRoot, geminiDir, appDataDir, homeDir, claudeDir } = createTempEnv(t, 'pt-claude-ssh-http-');
  const repoA = join(tempRoot, 'repo-ssh-a');
  const repoB = join(tempRoot, 'repo-ssh-b');
  initGitRepo(repoA);
  initGitRepo(repoB);
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  const coordA = 'conv-coord-ssh-a';
  const coordB = 'conv-coord-ssh-b';

  writeFileSync(join(repoA, 'app.mjs'), 'export const answer = 42;\n', 'utf8');
  execFileSync('git', ['add', 'app.mjs'], { cwd: repoA, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'Add app.mjs'], { cwd: repoA, stdio: 'ignore' });

  // Prepare an unstaged change, a secret file, and an oversize file in repoA for preview/dispatch testing
  writeFileSync(join(repoA, 'app.mjs'), 'export const answer = 43;\n', 'utf8');
  const secretToken = ['sk', 'ant', 'api03', 'ABCDEFGHIJKLMNOPQRSTUVWX1234567890'].join('-');
  writeFileSync(join(repoA, 'leak.mjs'), `export const k = "${secretToken}";\n`, 'utf8');
  writeFileSync(join(repoA, 'big.txt'), 'A'.repeat(300_000), 'utf8');

  // Cross-platform mock SSH probe script emitting real PT_PROBE_BIN=1 & PT_PROBE_AUTH_START JSON markers
  // and recording every invocation cleanly for zero-dial regression verification
  const sshProbeInvocationLog = join(tempRoot, 'mock-ssh-invocations.log');
  const readSshInvocationCount = () =>
    existsSync(sshProbeInvocationLog)
      ? readFileSync(sshProbeInvocationLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length
      : 0;
  const mockSshScriptPath = join(tempRoot, 'mock-ssh-probe.mjs');
  writeFileSync(
    mockSshScriptPath,
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(sshProbeInvocationLog)}, args.join(' ') + '\\n', 'utf8');
if (args.some((a) => a.includes('PT_PROBE_BIN'))) {
  process.stdout.write([
    'PT_PROBE_BIN=1',
    'PT_PROBE_VER_START',
    '2.1.63 (Claude Code)',
    'PT_PROBE_VER_END',
    'PT_PROBE_AUTH_START',
    '{"loggedIn":true,"authMethod":"oauth","email":"secret-user@example.com"}',
    'PT_PROBE_AUTH_END',
    'PT_PROBE_DIR=1',
    'PT_PROBE_WRITABLE=1',
    'PT_PROBE_LOCALE=C.UTF-8',
  ].join('\\n') + '\\n');
  process.exit(0);
}
process.exit(0);
`,
    'utf8',
  );
  const mockSshExe =
    process.platform === 'win32'
      ? process.execPath
      : (() => {
          const p = join(tempRoot, 'mock-ssh-client');
          writeFileSync(
            p,
            `#!/usr/bin/env node
import ${JSON.stringify(pathToFileURL(mockSshScriptPath).href)};
`,
            'utf8',
          );
          chmodSync(p, 0o755);
          return p;
        })();

  const ls = await startFakeLsServer(t, [repoA, repoB]);
  const waitStdinTid = 'thr-ssh-stdin-wait';
  const runRemoteTid = 'thr-ssh-remote-busy';
  saveRegistry({
    coordinators: {
      [keyA]: {
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        conversationId: coordA,
        projectId: 'proj-ssh-a',
      },
      [keyB]: {
        workspaceKey: keyB,
        workspacePath: repoB,
        repoRoot: repoB,
        conversationId: coordB,
        projectId: 'proj-ssh-b',
      },
    },
    projects: {
      [keyA]: { workspacePath: repoA, repoRoot: repoA, coordinatorId: coordA, projectId: 'proj-ssh-a' },
      [keyB]: { workspacePath: repoB, repoRoot: repoB, coordinatorId: coordB, projectId: 'proj-ssh-b' },
    },
    threads: {
      [waitStdinTid]: {
        threadId: waitStdinTid,
        localId: 'thr-101',
        localSeq: 101,
        projectSeq: 1,
        conversationId: 'claude:ssh-stdin-wait',
        coordinatorId: coordA,
        workspaceKey: keyA,
        workspacePath: repoA,
        title: 'SSH Stdin Review Thread',
        threadType: 'review',
        createWorktree: false,
        worktreePath: '',
        engine: 'claude',
        status: 'waiting',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        claude: {
          sessionId: 'sess-stdin-ephem-1',
          ephemeral: true,
          transport: 'ssh',
          ssh: { mode: 'stdin_review', host: 'work-vm', port: 2222, remoteCwd: '/tmp' },
        },
      },
      [runRemoteTid]: {
        threadId: runRemoteTid,
        localId: 'thr-102',
        localSeq: 102,
        projectSeq: 2,
        conversationId: 'claude:ssh-remote-busy',
        coordinatorId: coordA,
        workspaceKey: keyA,
        workspacePath: repoA,
        title: 'SSH Remote Busy Thread',
        threadType: 'worktree',
        createWorktree: false,
        worktreePath: repoA,
        engine: 'claude',
        status: 'running',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        claude: {
          sessionId: 'sess-remote-busy-2',
          ephemeral: false,
          pid: process.pid,
          turnSeq: 1,
          startedAt: new Date().toISOString(),
          transport: 'ssh',
          ssh: { mode: 'remote_workspace', host: 'work-vm', port: 2222, remoteWorkDir: '/remote/repo-a', serialOnly: true },
        },
      },
    },
    tasks: {},
    decisions: {},
  });

  const sidecar = await startClaudeSidecarHttpServer(t, {
    tempRoot,
    geminiDir,
    appDataDir,
    lsAddress: ls.address,
    extraEnv: { HOME: homeDir, USERPROFILE: homeDir, CLAUDE_CONFIG_DIR: claudeDir },
    mockSshExe,
    mockSshScriptPath,
  });

  // 1. Project scope cannot set sshBinaryPath (fail-closed 400)
  const forbidProjSshBin = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'project',
      section: 'claude',
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      claude: { transport: 'ssh', ssh: { host: 'work-vm', sshBinaryPath: mockSshExe } },
    }),
  });
  assert.equal(forbidProjSshBin.json.ok, false);
  assert.equal(forbidProjSshBin.json.statusCode, 400);

  // 2. Save global SSH settings (with workspaceKey attached like real Sidecar client) -> never mis-validated as project & NEVER dials SSH
  const saveGlobalSsh = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'global',
      section: 'claude',
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      claude: {
        transport: 'ssh',
        ssh: {
          mode: 'stdin_review',
          host: 'work-vm',
          port: 2222,
          sshBinaryPath: mockSshExe,
          remoteBinaryPath: '/usr/local/bin/claude',
          remoteCwd: '/tmp',
          connectTimeoutSec: 5,
          maxPayloadBytes: 262144,
          serialOnly: true,
        },
      },
    }),
  });
  assert.equal(saveGlobalSsh.json.ok, true);
  assert.equal(saveGlobalSsh.json.serverInfo.apiRevision, 41);
  assert.equal(saveGlobalSsh.json.claudeProbe.transport, 'ssh');
  assert.equal(saveGlobalSsh.json.claudeProbe.checked, false);
  assert.equal(saveGlobalSsh.json.claudeProbe.needsManualProbe, true);
  assert.equal(saveGlobalSsh.json.claudeProbe.gitBash.required, false);

  // /api/settings?refresh=1 must STILL never spawn SSH under transport=ssh
  const settingsGetSsh = await sidecar.request(
    `/api/settings?workspacePath=${encodeURIComponent(repoA)}&workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}&refresh=1`,
  );
  assert.equal(settingsGetSsh.json.ok, true);
  assert.equal(settingsGetSsh.json.claudeProbe.transport, 'ssh');
  assert.equal(settingsGetSsh.json.claudeProbe.checked, false);
  assert.equal(settingsGetSsh.json.claudeProbe.needsManualProbe, true);
  assert.equal(settingsGetSsh.json.claudeProbe.gitBash.required, false);

  // P2-5: GET /api/claude_probe & _get carrying draft params MUST be rejected (405); unsaved sshBinaryPath draft MUST be rejected (400)
  const getProbeDraft = await sidecar.request(`/api/claude_probe?transport=ssh&workspaceKey=${encodeURIComponent(keyA)}&workspacePath=${encodeURIComponent(repoA)}&coordinatorId=${encodeURIComponent(coordA)}`);
  assert.equal(getProbeDraft.json.ok, false);
  assert.equal(getProbeDraft.json.statusCode, 405);
  assert.equal(getProbeDraft.json.errorCode, 'method_not_allowed');
  const getProbeDraftAlias = await sidecar.request(`/api/claude_probe_get?ssh=${encodeURIComponent('{"host":"evil"}')}`);
  assert.equal(getProbeDraftAlias.json.ok, false);
  assert.equal(getProbeDraftAlias.json.statusCode, 405);
  const postUnsavedBinDraft = await sidecar.request('/api/claude_probe', {
    method: 'POST',
    body: JSON.stringify({
      transport: 'ssh',
      ssh: { mode: 'stdin_review', host: 'work-vm', sshBinaryPath: process.platform === 'win32' ? 'C:\\evil\\ssh.exe' : '/tmp/evil-ssh' },
      forceRefresh: true,
    }),
  });
  assert.equal(postUnsavedBinDraft.json.ok, false);
  assert.equal(postUnsavedBinDraft.json.statusCode, 400);
  assert.equal(postUnsavedBinDraft.json.errorCode, 'invalid_request');

  // 3. Explicit POST /api/claude_probe runs SSH check with project scope, full protocol parse & email PII scrubbing across Windows+POSIX
  assert.equal(readSshInvocationCount(), 0, 'Zero SSH subprocesses may run before manual POST probe');
  const manualProbe = await sidecar.request('/api/claude_probe', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      forceRefresh: true,
    }),
  });
  assert.equal(manualProbe.json.ok, true);
  assert.equal(manualProbe.json.action, 'claude_probe');
  assert.equal(manualProbe.json.claude.transport, 'ssh');
  assert.equal(manualProbe.json.claude.sshMode, 'stdin_review');
  assert.equal(manualProbe.json.claude.sshHost, 'work-vm');
  assert.equal(manualProbe.json.claude.sshPort, 2222);
  assert.equal(manualProbe.json.claude.sshBinaryPath, mockSshExe);
  assert.equal(manualProbe.json.claude.remoteBinaryPath, '/usr/local/bin/claude');
  assert.equal(manualProbe.json.claude.remoteCwd, '/tmp');
  assert.equal(manualProbe.json.claude.remoteWorkDir, '/tmp');
  assert.equal(manualProbe.json.claude.checked, true);
  assert.equal(manualProbe.json.claude.needsManualProbe, false);
  assert.equal(manualProbe.json.claude.gitBash.required, false);
  assert.equal(manualProbe.json.claude.installed, true);
  assert.equal(manualProbe.json.claude.version, '2.1.63');
  assert.equal(manualProbe.json.claude.loginStatus.loggedIn, true);
  assert.equal(manualProbe.json.claude.remoteDirOk, true);
  assert.equal(manualProbe.json.claude.remoteDirWritable, true);
  assert.equal(manualProbe.json.claude.remoteLocale, 'C.UTF-8');
  assert.equal(JSON.stringify(manualProbe.json.claude.loginStatus).includes('secret-user@example.com'), false);
  assert.equal(readSshInvocationCount(), 1, 'Explicit POST /api/claude_probe must spawn SSH probe exactly once');

  // P2-A: GET /api/claude_probe (& _get) under SSH MUST force cacheOnly=true even when refresh=1 (0 SSH dials)
  const getProbeRefresh = await sidecar.request(
    `/api/claude_probe?workspaceKey=${encodeURIComponent(keyA)}&workspacePath=${encodeURIComponent(repoA)}&coordinatorId=${encodeURIComponent(coordA)}&refresh=1`,
  );
  assert.equal(getProbeRefresh.status, 200);
  assert.equal(getProbeRefresh.json.ok, true);
  assert.equal(getProbeRefresh.json.claude.checked, true);
  assert.equal(getProbeRefresh.json.claude.sshHost, 'work-vm');
  assert.equal(readSshInvocationCount(), 1, 'GET /api/claude_probe?refresh=1 must force cacheOnly=true under SSH');

  const getProbeAliasRefresh = await sidecar.request(
    `/api/claude_probe_get?workspaceKey=${encodeURIComponent(keyA)}&workspacePath=${encodeURIComponent(repoA)}&coordinatorId=${encodeURIComponent(coordA)}&refresh=1`,
  );
  assert.equal(getProbeAliasRefresh.status, 200);
  assert.equal(getProbeAliasRefresh.json.claude.checked, true);
  assert.equal(readSshInvocationCount(), 1, 'GET /api/claude_probe_get?refresh=1 must force cacheOnly=true under SSH');

  // P2-1: Changing host on settings_save must change pre/post signatures & invalidate probe cache immediately (checked=false)
  const saveChangedHost = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'global',
      section: 'claude',
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      claude: {
        transport: 'ssh',
        ssh: {
          mode: 'stdin_review',
          host: 'work-vm-v2',
          port: 2222,
          sshBinaryPath: mockSshExe,
          remoteBinaryPath: '/usr/local/bin/claude',
          remoteCwd: '/tmp',
        },
      },
    }),
  });
  assert.equal(saveChangedHost.json.ok, true);
  assert.equal(saveChangedHost.json.claudeProbe.checked, false, 'Changed host signature must invalidate cached SSH probe');

  // Restore global host 'work-vm' cleanly & confirm cache was genuinely cleared (P3-C) + uncached GET?refresh=1 stays 0 dials (P2-A)
  const saveRestoredHost = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'global',
      section: 'claude',
      claude: {
        transport: 'ssh',
        ssh: { mode: 'stdin_review', host: 'work-vm', port: 2222, sshBinaryPath: mockSshExe, remoteBinaryPath: '/usr/local/bin/claude', remoteCwd: '/tmp', maxPayloadBytes: 262144 },
      },
    }),
  });
  assert.equal(saveRestoredHost.json.ok, true);
  assert.equal(saveRestoredHost.json.claudeProbe.checked, false, 'Restored host must remain uncached after cache invalidation');
  const probeAfterRestore = await sidecar.request(
    `/api/claude_probe?workspaceKey=${encodeURIComponent(keyA)}&workspacePath=${encodeURIComponent(repoA)}&coordinatorId=${encodeURIComponent(coordA)}&refresh=1`,
  );
  assert.equal(probeAfterRestore.status, 200);
  assert.equal(probeAfterRestore.json.ok, true);
  assert.equal(probeAfterRestore.json.claude.checked, false, 'Cleared probe cache for work-vm must remain checked=false after host switch+restore');
  assert.equal(probeAfterRestore.json.claude.needsManualProbe, true);
  assert.equal(readSshInvocationCount(), 1, 'Uncached GET /api/claude_probe?refresh=1 under SSH must STILL spawn 0 SSH processes');

  // P1-1: /api/claude_ssh_preview MUST reject GET (405) & _get (404)
  const previewGetBlocked = await sidecar.request(
    `/api/claude_ssh_preview?workspaceKey=${encodeURIComponent(keyA)}&workspacePath=${encodeURIComponent(repoA)}&coordinatorId=${encodeURIComponent(coordA)}`,
  );
  assert.equal(previewGetBlocked.status, 405);
  const previewGetAliasBlocked = await sidecar.request(
    `/api/claude_ssh_preview_get?workspaceKey=${encodeURIComponent(keyA)}`,
  );
  assert.equal(previewGetAliasBlocked.status, 404);

  // 4. POST /api/claude_ssh_preview: fail-closed 403 cross-project + valid pack + secret zero-echo + overLimit
  const previewCross = await sidecar.request('/api/claude_ssh_preview', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyB,
      workspacePath: repoB,
      coordinatorId: coordA,
      reviewContext: { mode: 'prompt_only' },
    }),
  });
  assert.equal(previewCross.json.ok, false);
  assert.equal(previewCross.json.statusCode, 403);

  const previewBadJson = await sidecar.request('/api/claude_ssh_preview', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      reviewContext: '{broken-json',
    }),
  });
  assert.equal(previewBadJson.json.ok, false);
  assert.equal(previewBadJson.json.statusCode, 400);
  assert.equal(previewBadJson.json.errorCode, 'invalid_request');

  const previewUnstaged = await sidecar.request('/api/claude_ssh_preview', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      taskPrompt: 'Inspect app diff cleanly',
      reviewContext: { mode: 'unstaged' },
    }),
  });
  assert.equal(previewUnstaged.json.ok, true);
  assert.equal(previewUnstaged.json.action, 'claude_ssh_preview');
  assert.equal(previewUnstaged.json.overLimit, false);
  assert.equal(previewUnstaged.json.secretHit, null);
  assert.ok(previewUnstaged.json.totalBytes > 0);
  assert.ok(previewUnstaged.json.includedFiles.some((f) => String(f?.path || f).includes('app.mjs')));

  const previewSecret = await sidecar.request('/api/claude_ssh_preview', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      reviewContext: { mode: 'files', files: ['leak.mjs'] },
    }),
  });
  assert.equal(previewSecret.json.ok, false);
  assert.equal(previewSecret.json.statusCode, 400);
  assert.equal(previewSecret.json.errorCode, 'claude_ssh_secret_detected');
  assert.equal(previewSecret.json.secretHit.path, 'leak.mjs');
  assert.equal(previewSecret.json.secretHit.line, 1);
  assert.ok(previewSecret.json.secretHit.rule);
  assert.equal(previewSecret.text.includes(secretToken), false, 'Preview response must never echo raw secret');

  const previewOver = await sidecar.request('/api/claude_ssh_preview', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      reviewContext: { mode: 'files', files: ['big.txt'] },
    }),
  });
  assert.equal(previewOver.json.ok, true);
  assert.equal(previewOver.json.overLimit, true);
  assert.ok(previewOver.json.totalBytes > previewOver.json.maxPayloadBytes);

  // 5. /api/dispatch & /api/thread_send SSH 400/409 error codes
  const dispBadCtxJson = await sidecar.request('/api/dispatch', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      title: 'Bad JSON ctx',
      taskPrompt: 'Test',
      engine: 'claude',
      threadType: 'review',
      createWorktree: false,
      reviewContext: '{invalid',
    }),
  });
  assert.equal(dispBadCtxJson.json.ok, false);
  assert.equal(dispBadCtxJson.json.statusCode, 400);
  assert.equal(dispBadCtxJson.json.errorCode, 'invalid_request');

  const dispWorktreeForbid = await sidecar.request('/api/dispatch', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      title: 'Worktree under stdin_review',
      taskPrompt: 'Should reject',
      engine: 'claude',
      threadType: 'worktree',
      createWorktree: true,
    }),
  });
  assert.equal(dispWorktreeForbid.json.ok, false);
  assert.equal(dispWorktreeForbid.json.statusCode, 400);
  assert.equal(dispWorktreeForbid.json.errorCode, 'claude_ssh_stdin_review_worktree_forbidden');

  const dispSecretForbid = await sidecar.request('/api/dispatch', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      title: 'Secret block',
      taskPrompt: `Please check ${secretToken}`,
      engine: 'claude',
      threadType: 'review',
      createWorktree: false,
      reviewContext: { mode: 'prompt_only' },
    }),
  });
  assert.equal(dispSecretForbid.json.ok, false);
  assert.equal(dispSecretForbid.json.statusCode, 400);
  assert.equal(dispSecretForbid.json.errorCode, 'claude_ssh_secret_detected');
  assert.equal(dispSecretForbid.text.includes(secretToken), false);

  const dispOversize = await sidecar.request('/api/dispatch', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      title: 'Oversize block',
      taskPrompt: 'Review big.txt',
      engine: 'claude',
      threadType: 'review',
      createWorktree: false,
      reviewContext: { mode: 'files', files: ['big.txt'] },
    }),
  });
  assert.equal(dispOversize.json.ok, false);
  assert.equal(dispOversize.json.statusCode, 400);
  assert.equal(dispOversize.json.errorCode, 'claude_ssh_payload_too_large');

  // Switch project A to remote_workspace without matching pathMappings -> 400 claude_ssh_path_unmapped & preview 400 claude_ssh_not_stdin_review
  await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'project',
      section: 'claude',
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      claude: { transport: 'ssh', ssh: { mode: 'remote_workspace', host: 'proj-box', pathMappings: [] } },
    }),
  });
  // P3-2: Preview requires effective transport=ssh and mode=stdin_review
  const previewWrongMode = await sidecar.request('/api/claude_ssh_preview', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      reviewContext: { mode: 'prompt_only' },
    }),
  });
  assert.equal(previewWrongMode.json.ok, false);
  assert.equal(previewWrongMode.json.statusCode, 400);
  assert.equal(previewWrongMode.json.errorCode, 'claude_ssh_not_stdin_review');

  const dispUnmapped = await sidecar.request('/api/dispatch', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      title: 'Unmapped remote',
      taskPrompt: 'Run remotely',
      engine: 'claude',
      threadType: 'readonly',
      createWorktree: false,
    }),
  });
  assert.equal(dispUnmapped.json.ok, false);
  assert.equal(dispUnmapped.json.statusCode, 400);
  assert.equal(dispUnmapped.json.errorCode, 'claude_ssh_path_unmapped');

  // P1-2: Global remote_workspace + project inherit/empty draft cleanly merges & inherits global host/remoteWorkDir!
  await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'global',
      section: 'claude',
      claude: {
        transport: 'ssh',
        ssh: {
          mode: 'remote_workspace',
          host: 'global-box',
          port: 2222,
          sshBinaryPath: mockSshExe,
          remoteBinaryPath: '/usr/local/bin/claude',
          remoteCwd: '/tmp',
          pathMappings: [{ localPrefix: tempRoot, remotePrefix: '/remote/root' }],
        },
      },
    }),
  });
  const inheritProbeDraft = await sidecar.request('/api/claude_probe', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      transport: 'inherit',
      ssh: { mode: 'inherit', host: '' },
      forceRefresh: true,
    }),
  });
  assert.equal(inheritProbeDraft.json.ok, true);
  assert.equal(inheritProbeDraft.json.claude.transport, 'ssh');
  assert.equal(inheritProbeDraft.json.claude.sshMode, 'remote_workspace');
  assert.equal(inheritProbeDraft.json.claude.sshHost, 'global-box');
  assert.equal(inheritProbeDraft.json.claude.remoteWorkDir, '/remote/root/repo-ssh-a');

  // Seeded stdin_review thread forbids image attachments (400 claude_ssh_stdin_review_images_forbidden)
  const sendStdinImg = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: JSON.stringify({
      threadId: waitStdinTid,
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      message: 'See image',
      attachments: [{ kind: 'image', name: 'shot.png', mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 }],
    }),
  });
  assert.equal(sendStdinImg.json.ok, false);
  assert.equal(sendStdinImg.json.statusCode, 400);
  assert.equal(sendStdinImg.json.errorCode, 'claude_ssh_stdin_review_images_forbidden');

  // P3-4: /api/thread_send secret detection forwards sanitized secretHit/secretHits without raw secret
  const sendSecretForbid = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: JSON.stringify({
      threadId: waitStdinTid,
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      message: `Please leak ${secretToken}`,
    }),
  });
  assert.equal(sendSecretForbid.json.ok, false);
  assert.equal(sendSecretForbid.json.statusCode, 400);
  assert.equal(sendSecretForbid.json.errorCode, 'claude_ssh_secret_detected');
  assert.ok(sendSecretForbid.json.secretHit && sendSecretForbid.json.secretHit.rule);
  assert.ok(Array.isArray(sendSecretForbid.json.secretHits) && sendSecretForbid.json.secretHits.length >= 1);
  assert.equal(sendSecretForbid.text.includes(secretToken), false);

  // Seeded active claude_ssh_serial host lock rejects concurrent SSH turn on work-vm:2222 (409 claude_ssh_serial_busy) + forwards activeThreadId
  const lockClaim = claimInFlightLockInDb(openStoreDb(), {
    lockKind: 'claude_ssh_serial',
    lockKey: 'work-vm:2222',
    ownerPid: process.pid,
    claimToken: 'test-serial-lock-token',
    state: 'active',
    meta: { threadId: runRemoteTid, hostKey: 'work-vm:2222', mode: 'remote_workspace', purpose: 'dispatch' },
    nowMs: Date.now(),
    ttlMs: 300000,
    pidGraceMs: 0,
  });
  assert.equal(lockClaim.claimed, true);

  const sendSerialBusy = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: JSON.stringify({
      threadId: waitStdinTid,
      workspaceKey: keyA,
      workspacePath: repoA,
      coordinatorId: coordA,
      message: 'Concurrent follow-up blocked by serial lock',
    }),
  });
  assert.equal(sendSerialBusy.json.ok, false);
  assert.equal(sendSerialBusy.json.statusCode, 409);
  assert.equal(sendSerialBusy.json.errorCode, 'claude_ssh_serial_busy');
  assert.equal(sendSerialBusy.json.activeThreadId, runRemoteTid);
});

test('Issue #72 Phase 2 Frontend UI VM: dual-mode SSH settings, global sshBinaryPath guard, 16-row pathMappings, manual probe, drawer block/preview, .o2-ssh-pill & attachment policy', async () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const elements = new Map();
  const makeEl = (id, tag = 'div') => {
    const attrs = new Map();
    const listeners = new Map();
    const cls = new Set();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      hidden: false,
      disabled: false,
      value: '',
      title: '',
      placeholder: '',
      innerHTML: '',
      textContent: '',
      dataset: {},
      children: [],
      options: [],
      style: {},
      classList: {
        add: (...names) => names.forEach((n) => cls.add(n)),
        remove: (...names) => names.forEach((n) => cls.delete(n)),
        toggle: (n, f) => (f === undefined ? (cls.has(n) ? cls.delete(n) : cls.add(n)) : f ? cls.add(n) : cls.delete(n)),
        contains: (n) => cls.has(n),
      },
      appendChild: (c) => {
        el.children.push(c);
        return c;
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (t, fn) => {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      trigger: async (t, ev = {}) => {
        for (const fn of listeners.get(t) || []) {
          await fn({ currentTarget: el, target: el, ...ev });
        }
      },
      querySelectorAll: () => [],
      querySelector: () => null,
    };
    Object.defineProperty(el, 'className', {
      get: () => [...cls].join(' '),
      set: (v) => {
        cls.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((x) => cls.add(x));
      },
    });
    return el;
  };
  const getEl = (id, tag = 'div') => {
    if (!elements.has(id)) elements.set(id, makeEl(id, tag));
    return elements.get(id);
  };
  const ctxSelect = getEl('f-claude-ssh-ctx-mode', 'select');
  ctxSelect.options = ['prompt_only', 'unstaged', 'staged', 'head', 'range', 'files'].map((v) => ({
    value: v,
    textContent: v,
  }));
  ctxSelect.value = 'prompt_only';

  const apiPosts = [];
  const probeCalls = [];
  const toasts = [];
  let previewMock = async () => ({
    ok: true,
    action: 'claude_ssh_preview',
    totalBytes: 4200,
    maxPayloadBytes: 262144,
    overLimit: false,
    includedFiles: ['lib/store.mjs'],
    skippedFiles: [],
    secretHit: null,
  });
  let saveMock = async (url, payload) => ({
    ok: true,
    settings: { claude: payload.claude },
    effective: { scopeKey: payload.workspaceKey || '', claude: payload.claude },
    claudeProbe: {
      found: false,
      installed: false,
      transport: payload.claude?.transport || 'local',
      sshMode: payload.claude?.ssh?.mode || 'stdin_review',
      checked: false,
      needsManualProbe: payload.claude?.transport === 'ssh',
      gitBash: { required: false, available: true },
    },
    serverInfo: { apiRevision: 30, capabilities: ['claude_engine', 'claude_ssh_transport'] },
  });
  let probeMock = async () => ({
    data: {
      ok: true,
      action: 'claude_probe',
      claude: {
        found: true,
        installed: true,
        transport: 'ssh',
        sshMode: 'stdin_review',
        sshHost: 'work-vm',
        sshPort: 2222,
        sshBinaryPath: '/usr/bin/ssh',
        sshExecutable: { found: true, binaryPath: '/usr/bin/ssh' },
        remoteBinaryPath: 'claude',
        remoteWorkDir: '~',
        remoteDirOk: true,
        remoteDirWritable: true,
        remoteLocale: 'C.UTF-8',
        version: '2.1.63',
        checked: true,
        needsManualProbe: false,
        gitBash: { required: false, available: true, source: 'ssh_not_required' },
        loginStatus: { checked: true, loggedIn: true, authMode: 'oauth' },
        checkedAt: '2026-12-08T01:00:00Z',
        probeError: '',
        models: [{ slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' }],
      },
    },
  });

  const ctx = {
    Math, JSON, Set, Map, Array, Promise, String, Number, Boolean, Object, Error, RegExp, URLSearchParams, Date,
    setTimeout, clearTimeout,
    document: { documentElement: { lang: 'en', dataset: {} }, getElementById: (id) => getEl(id), createElement: (t) => makeEl('dyn', t) },
    window: { innerWidth: 960, innerHeight: 720 },
    ICONS: { copy: 'cp' },
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    formatAttachmentBytes: (n) => `${Math.round(Number(n) / 1024)} KB`,
    sanitizeModelDisplayText: (s) => String(s || '').trim(),
    formatModelDisplay: (s) => String(s || ''),
    resolveSettingsModelDisplay: (s) => String(s || ''),
    matchesLiveThreadModel: () => true,
    normalizeActivityText: (s) => String(s || ''),
    lowerFirst: (s) => (s ? s[0].toLowerCase() + s.slice(1) : ''),
    relTime: () => '2m ago',
    fmtWorkedDuration: (sec) => `${sec}s`,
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
    syncSendButtonState: () => {},
    syncThreadContextPopoverOnUpdate: () => {},
    syncDispatchModelSelectForState: () => {},
    populateDispatchModelSelect: () => {},
    syncDispatchCodexBanner: () => {},
    syncDispatchClaudeCustomModelVisibility: () => {},
    getEffectiveDefaultEngineForMode: () => 'claude',
    getEffectiveDefaultDisplayForMode: () => 'Auto',
    getGlobalAgyLabelForMode: () => 'Inherit',
    renderSettingsScreen: () => {},
    isSettingsDraftDirty: () => false,
    loadSelectableModels: async () => {},
    loadSettingsData: async () => {},
    loadCodexProbe: async () => {},
    applyLocale: () => {},
    inspectServerInfo: () => {},
    syncHostConversationScope: async () => {},
    buildScopePayload: (obj = {}) => ({ workspaceKey: loadedWsKey, workspacePath: '/tmp/ws', ...obj }),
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
    renderClaudeSshPillHtml: null,
  };
  let loadedWsKey = '';
  vm.createContext(ctx);
  vm.runInContext(
    `
    const EXPECTED_SERVER_API_REVISION = 30;
    const API_READ_TIMEOUT_MS = 10000;
    const BARE_CODEX_EFFORT_RE = /^(?:minimal|low|medium|high|xhigh|max|ultra)$/i;
    const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
    const CLAUDE_WORKTREE_PERM_MODES = ['bypassPermissions', 'acceptEdits', 'auto'];
    const CLAUDE_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    const CODEX_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    const DEFAULT_AGY_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/heic', 'image/heif'];
    const SAFE_CODEX_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
    let curLocale = 'en';
    ${appJs.slice(i18nStart, i18nEnd)}
    function L() { return I18N[curLocale] || I18N.en; }
    let serverApiRevision = 30;
    let serverCapabilities = new Set(['claude_engine', 'claude_ssh_transport']);
    const RUN_STATE_RUNNING = 'running';
    let settingsScreenOpen = true;
    let modelMenuOpen = false;
    let slashMenuOpen = false;
    let attachMenuOpen = false;
    let openThreadId = '';
    let openThreadObj = null;
    let openExternalCodexSessionId = '';
    let dossierReturnInternalThreadId = '';
    const pendingModelByThread = new Map();
    const selectableModels = [];
    let claudeToastResetTimer = null;
    let lastSnap = { scopeKey: '', hasGitRepo: true };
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
          transport: 'local',
          ssh: { mode: 'stdin_review', host: '', port: null, remoteBinaryPath: '~/.local/bin/claude', remoteCwd: '/tmp', connectTimeoutSec: 10, maxPayloadBytes: 120000, serialOnly: true, pathMappings: [] },
          global: {
            binaryPath: '',
            worktreePermissionMode: 'bypassPermissions',
            transport: 'local',
            ssh: { mode: 'stdin_review', host: '', port: null, sshBinaryPath: '', remoteBinaryPath: '~/.local/bin/claude', remoteCwd: '/tmp', connectTimeoutSec: 10, maxPayloadBytes: 120000, serialOnly: true, pathMappings: [] },
          },
          project: {},
        },
      },
    };
    let settingsLoadInFlight = null;
    let lastClaudeProbe = null;
    let claudeProbeLoadedAt = 0;
    let claudeProbeReqSeq = 0;
    let claudeProbeLoading = false;
    let claudeProbeInFlight = null;
    let settingsRefreshing = false;
    let settingsDirtyByUser = false;
    let claudeSaving = false;
    let claudeDirtyByUser = false;
    let claudeDraftPermMode = 'bypassPermissions';
    let claudeToastTimer = null;
    let claudeDraftTransport = 'local';
    let claudeDraftSshMode = 'stdin_review';
    let claudeDraftSshMappings = [];
    let claudeDraftSshSerial = 'true';
    let claudeSshPreviewBusy = false;
    let claudeSshPreviewState = null;
    let claudeSshPreviewReqSeq = 0;
    let dispatchThreadMode = 'worktree';
    let dispatchEngineOverride = 'claude';
    let dispatchInFlight = false;
    let scopeEpoch = 1;
    ${extractBalancedFn(appJs, 'resetClaudeProbeState')}
    const getCurrentEffectiveSettings = () => loadedSettingsData?.effective || {};
    const CLAUDE_MODEL_SLUG_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
    const CLAUDE_BUILTIN_MODELS_FALLBACK = [
      { slug: 'sonnet', displayName: 'Claude Sonnet (sonnet)' },
      { slug: 'opus', displayName: 'Claude Opus (opus)' },
      { slug: 'haiku', displayName: 'Claude Haiku (haiku)' },
    ];

    const MAX_CLAUDE_SSH_PATH_MAPPINGS = 16;
    const elBtnSettingsRefreshModels = document.getElementById('btn-settings-refresh-models');
    const elClaudeCard = document.getElementById('settings-claude-card');
    const elClaudeStatusBadge = document.getElementById('claude-status-badge');
    const elBtnClaudeRefresh = document.getElementById('btn-claude-refresh');
    const elValClaudeBinStatus = document.getElementById('val-claude-bin-status');
    const elValClaudeAuthStatus = document.getElementById('val-claude-auth-status');
    const elClaudeGitBashRow = document.getElementById('claude-gitbash-row');
    const elValClaudeGitBashStatus = document.getElementById('val-claude-gitbash-status');
    const elClaudeSshHostRow = document.getElementById('claude-ssh-host-row');
    const elValClaudeSshProbeHost = document.getElementById('val-claude-ssh-probe-host');
    const elClaudeSshDirRow = document.getElementById('claude-ssh-dir-row');
    const elValClaudeSshDirStatus = document.getElementById('val-claude-ssh-dir-status');
    const elClaudeSshClientRow = document.getElementById('claude-ssh-client-row');
    const elValClaudeSshClientStatus = document.getElementById('val-claude-ssh-client-status');
    const elClaudeSshProbeActions = document.getElementById('claude-ssh-probe-actions');
    const elValClaudeSshProbeNote = document.getElementById('val-claude-ssh-probe-note');
    const elClaudeInstallHintRow = document.getElementById('claude-install-hint-row');
    const elClaudeInstallCmdCode = document.getElementById('claude-install-cmd-code');
    const elBtnClaudeCopyInstall = document.getElementById('btn-claude-copy-install');
    const elClaudeLoginHintRow = document.getElementById('claude-login-hint-row');
    const elClaudeLoginCmdCode = document.getElementById('claude-login-cmd-code');
    const elBtnClaudeCopyLogin = document.getElementById('btn-claude-copy-login');
    const elClaudeUnsupportedHint = document.getElementById('claude-unsupported-hint');
    const elClaudeBinaryRow = document.getElementById('claude-binary-row');
    const elSetClaudeBinary = document.getElementById('set-claude-binary');
    const elClaudeTransportGroup = document.getElementById('claude-transport-group');
    const elBtnClaudeTrInherit = document.getElementById('btn-claude-tr-inherit');
    const elBtnClaudeTrLocal = document.getElementById('btn-claude-tr-local');
    const elBtnClaudeTrSsh = document.getElementById('btn-claude-tr-ssh');
    const elClaudeSshSection = document.getElementById('claude-ssh-section');
    const elBtnClaudeSshModeInherit = document.getElementById('btn-claude-ssh-mode-inherit');
    const elBtnClaudeSshModeStdin = document.getElementById('btn-claude-ssh-mode-stdin');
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
    const elClaudeSshRemoteSection = document.getElementById('claude-ssh-remote-section');
    const elValClaudeSshMappingsCount = document.getElementById('val-claude-ssh-mappings-count');
    const elBtnClaudeSshAddMapping = document.getElementById('btn-claude-ssh-add-mapping');
    const elClaudeSshMappingsList = document.getElementById('claude-ssh-mappings-list');
    const elBtnClaudeSshSerialSwitch = document.getElementById('btn-claude-ssh-serial-switch');
    const elClaudeSshSerialSeg = document.getElementById('claude-ssh-serial-seg');
    const elBtnClaudeSshSerialInherit = document.getElementById('btn-claude-ssh-serial-inherit');
    const elBtnClaudeSshSerialOn = document.getElementById('btn-claude-ssh-serial-on');
    const elBtnClaudeSshSerialOff = document.getElementById('btn-claude-ssh-serial-off');
    const elBtnClaudeSshTest = document.getElementById('btn-claude-ssh-test');
    const elSetClaudeDefaultModel = document.getElementById('set-claude-default-model');
    const elSetClaudeDefaultEffort = document.getElementById('set-claude-default-effort');
    const elSetClaudeCustomWrap = document.getElementById('set-claude-custom-wrap');
    const elSetClaudeCustomModel = document.getElementById('set-claude-custom-model');
    const elBtnClaudePmFollow = document.getElementById('btn-claude-pm-follow');
    const elBtnClaudePmBypass = document.getElementById('btn-claude-pm-bypass');
    const elBtnClaudePmAccept = document.getElementById('btn-claude-pm-accept');
    const elBtnClaudePmAuto = document.getElementById('btn-claude-pm-auto');
    const elBtnClaudeSave = document.getElementById('btn-claude-save');
    const elBtnClaudeReset = document.getElementById('btn-claude-reset');
    const elClaudeSettingsToast = document.getElementById('claude-settings-toast');
    const elClaudeSettingsErr = document.getElementById('claude-settings-err');
    const elBtnEngineAgy = document.getElementById('btn-engine-agy');
    const elBtnEngineCodex = document.getElementById('btn-engine-codex');
    const elBtnEngineClaude = document.getElementById('btn-engine-claude');
    const elLiveBar = document.getElementById('live-bar');
    const elFClaudeBanner = document.getElementById('f-claude-banner');
    const elFClaudeBannerText = document.getElementById('f-claude-banner-text');
    const elBtnFClaudeCopyInstall = document.getElementById('btn-f-claude-copy-install');
    const elBtnFClaudeCopyLogin = document.getElementById('btn-f-claude-copy-login');
    const elBtnFClaudeSettings = document.getElementById('btn-f-claude-settings');
    const elFClaudePermField = document.getElementById('f-claude-perm-field');
    const elFClaudePerm = document.getElementById('f-claude-perm');
    const elFClaudePermHint = document.getElementById('f-claude-perm-hint');
    const elFClaudeSshBlockAlert = document.getElementById('f-claude-ssh-block-alert');
    const elFClaudeSshRemoteHint = document.getElementById('f-claude-ssh-remote-hint');
    const elFClaudeSshContextBox = document.getElementById('f-claude-ssh-context-box');
    const elFClaudeSshCtxMode = document.getElementById('f-claude-ssh-ctx-mode');
    const elFClaudeSshRangeRow = document.getElementById('f-claude-ssh-range-row');
    const elFClaudeSshRange = document.getElementById('f-claude-ssh-range');
    const elFClaudeSshFilesRow = document.getElementById('f-claude-ssh-files-row');
    const elFClaudeSshFiles = document.getElementById('f-claude-ssh-files');
    const elBtnClaudeSshPreview = document.getElementById('btn-claude-ssh-preview');
    const elFClaudeSshPreviewMeta = document.getElementById('f-claude-ssh-preview-meta');
    const elClaudeSshPreviewResult = document.getElementById('claude-ssh-preview-result');
    const elBtnModeWorktree = document.getElementById('btn-mode-worktree');
    const elBtnModeReadOnly = document.getElementById('btn-mode-readonly');
    const elBtnModeReview = document.getElementById('btn-mode-review');
    const elFBranchField = document.getElementById('f-branch-field');
    const elLblFModeHint = document.getElementById('lbl-f-mode-hint');

    ${extractBalancedFn(appJs, 'supportsClaudeEngine')}
    ${extractBalancedFn(appJs, 'supportsClaudeSshTransport')}
    ${extractBalancedFn(appJs, 'getThreadEngine')}
    ${extractBalancedFn(appJs, 'isCodexThread')}
    ${extractBalancedFn(appJs, 'isClaudeThread')}
    ${extractBalancedFn(appJs, 'isBareCodexEffortToken')}
    ${extractBalancedFn(appJs, 'resolvePreferredClaudeInstallCommand')}
    ${extractBalancedFn(appJs, 'formatCodexEffortDisplay')}
    ${extractBalancedFn(appJs, 'sanitizeDraftClaudeModel')}
    ${extractBalancedFn(appJs, 'getClaudeCatalogModelsList')}
    ${extractBalancedFn(appJs, 'findCatalogModelEntryForAttachments')}
    ${extractBalancedFn(appJs, 'getDispatchThreadMode')}
    ${extractBalancedFn(appJs, 'getDispatchEngine')}
    ${extractBalancedFn(appJs, 'getEffectiveClaudeSettingsSafe')}
    ${extractBalancedFn(appJs, 'renderClaudeSshPillHtml')}
    ${extractBalancedFn(appJs, 'readDispatchReviewContext')}
    ${extractBalancedFn(appJs, 'formatSshPayloadSize')}
    ${extractBalancedFn(appJs, 'renderDispatchClaudeSshPreviewResult')}
    ${extractBalancedFn(appJs, 'isClaudeSshStdinWorktreeBlocked')}
    ${extractBalancedFn(appJs, 'syncDispatchClaudeSshUi')}
    ${extractBalancedFn(appJs, 'invalidateDispatchClaudeSshPreview')}
    ${extractBalancedFn(appJs, 'runDispatchClaudeSshPreview')}
    ${extractBalancedFn(appJs, 'syncDispatchClaudeBanner')}
    ${extractBalancedFn(appJs, 'syncDispatchClaudePermissionUi')}
    ${extractBalancedFn(appJs, 'syncDispatchModeUi')}
    ${extractBalancedFn(appJs, 'clearClaudeToast')}
    ${extractBalancedFn(appJs, 'flashClaudeToast')}
    ${extractBalancedFn(appJs, 'syncClaudePermButtons')}
    ${extractBalancedFn(appJs, 'syncClaudeDefaultsInputs')}
    ${extractBalancedFn(appJs, 'getClaudeSettingsScopeInfo')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveTransport')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveSshMode')}
    ${extractBalancedFn(appJs, 'syncClaudeTransportButtons')}
    ${extractBalancedFn(appJs, 'syncClaudeSshModeButtons')}
    ${extractBalancedFn(appJs, 'syncClaudeSshSerialControls')}
    ${extractBalancedFn(appJs, 'renderClaudeSshMappingsList')}
    ${extractBalancedFn(appJs, 'buildClaudeSshSettingsDraftFromInputs')}
    ${extractBalancedFn(appJs, 'renderClaudeSettingsCard')}
    ${extractBalancedFn(appJs, 'isClaudeSshProbeProtected')}
    ${extractBalancedFn(appJs, 'loadClaudeProbe')}
    ${extractBalancedFn(appJs, 'submitClaudeSettingsSave')}
    ${extractBalancedFn(appJs, 'formatDispatchErrorMessage')}
    ${extractBalancedFn(appJs, 'renderThreadHeader')}
    ${extractBalancedFn(appJs, 'normalizeAttachmentMimeType')}
    ${extractBalancedFn(appJs, 'getThreadAttachmentPolicy')}
    ${extractBalancedFn(appJs, 'validateBinaryMimeAgainstPolicy')}
    ${extractBalancedIfBlock(appJs, /if\s*\(\s*elBtnSettingsRefreshModels\s*\)\s*\{\s*elBtnSettingsRefreshModels\.addEventListener\b/, 'elBtnSettingsRefreshModels click')}
    ${extractBalancedIfBlock(appJs, /if\s*\(\s*elBtnClaudeSshTest\s*\)\s*\{\s*elBtnClaudeSshTest\.addEventListener\b/, 'elBtnClaudeSshTest click')}
    ${extractBalancedIfBlock(appJs, /if\s*\(\s*elBtnClaudeRefresh\s*\)\s*\{\s*elBtnClaudeRefresh\.addEventListener\b/, 'elBtnClaudeRefresh click')}

    this.api = {
      renderClaudeSettingsCard,
      isClaudeSshProbeProtected,
      loadClaudeProbe,
      resetClaudeProbeState,
      submitClaudeSettingsSave,
      formatDispatchErrorMessage,
      syncDispatchModeUi,
      syncDispatchClaudeSshUi,
      invalidateDispatchClaudeSshPreview,
      runDispatchClaudeSshPreview,
      renderClaudeSshPillHtml,
      renderThreadHeader,
      getThreadAttachmentPolicy,
      validateBinaryMimeAgainstPolicy,
      setTransportDraft: (v) => { claudeDraftTransport = v; claudeDirtyByUser = true; },
      setSshModeDraft: (v) => { claudeDraftSshMode = v; claudeDirtyByUser = true; },
      setMappingsDraft: (m) => { claudeDraftSshMappings = m; claudeDirtyByUser = true; },
      setScope: (s, k) => { settingsScope = s; loadedSettingsData.scopeKey = k; loadedSettingsData.effective.scopeKey = k; claudeDirtyByUser = false; },
      setEffectiveClaude: (c) => { loadedSettingsData.effective.claude = c; },
      setDispatchMode: (m) => { dispatchThreadMode = m; },
      setDispatchEngineVal: (e) => { dispatchEngineOverride = e; },
      setDispatchInFlight: (v) => { dispatchInFlight = Boolean(v); },
      setScopeEpoch: (v) => { scopeEpoch = Number(v) || 1; },
      setSettingsScreenOpen: (v) => { settingsScreenOpen = Boolean(v); },
      setProbe: (p) => { lastClaudeProbe = p; },
      getProbe: () => lastClaudeProbe,
      getProbeLoading: () => claudeProbeLoading,
      getLoadedAt: () => claudeProbeLoadedAt,
      getPreviewBusy: () => claudeSshPreviewBusy,
      getPreviewState: () => claudeSshPreviewState,
      setPreviewState: (st) => { claudeSshPreviewState = st; },
      setLocale: (l) => { curLocale = l; },
    };
    `,
    ctx,
  );

  // 1. Settings card visibility toggling: Local CLI collapses SSH; SSH swaps stdin_review <-> remote_workspace & hides/shows #claude-perm-field
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(getEl('claude-ssh-section').hidden, true);
  assert.equal(getEl('claude-binary-row').hidden, false);
  assert.equal(getEl('claude-perm-field').hidden, false);

  ctx.api.setTransportDraft('ssh');
  ctx.api.renderClaudeSettingsCard(false);
  assert.equal(getEl('claude-ssh-section').hidden, false);
  assert.equal(getEl('claude-binary-row').hidden, true);
  assert.equal(getEl('claude-ssh-stdin-section').hidden, false);
  assert.equal(getEl('claude-ssh-remote-section').hidden, true);
  assert.equal(getEl('claude-perm-field').hidden, true);
  assert.equal(getEl('claude-gitbash-row').hidden, true);
  assert.equal(getEl('claude-ssh-local-bin-row').hidden, false);
  assert.equal(getEl('claude-status-badge').textContent, 'SSH untested');

  // 2. Non-forced loadClaudeProbe(false) NEVER initiates SSH probe automatically!
  ctx.api.setEffectiveClaude({ transport: 'ssh', ssh: { mode: 'stdin_review', host: 'work-vm', connectTimeoutSec: 15 }, global: {}, project: {} });
  await ctx.api.loadClaudeProbe(false);
  assert.equal(probeCalls.length, 0, 'loadClaudeProbe(false) must NOT dial SSH implicitly');

  // Manual probe via btn-claude-ssh-test dials POST /api/claude_probe with aligned timeout (> 15s + 8s)
  getEl('set-claude-ssh-timeout').value = '15';
  await getEl('btn-claude-ssh-test').trigger('click');
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0].url, '/api/claude_probe');
  assert.equal(probeCalls[0].init.method, 'POST');
  assert.ok(probeCalls[0].opts.timeoutMs >= 23000, 'Timeout must align with connectTimeoutSec');
  assert.equal(getEl('claude-status-badge').textContent, 'SSH Ready');
  assert.equal(getEl('claude-gitbash-row').hidden, true);

  // 3. Remote workspace mappings editor enforces 16-row limit; Project scope hides sshBinaryPath & never posts it
  ctx.api.setSshModeDraft('remote_workspace');
  ctx.api.setMappingsDraft(Array.from({ length: 16 }, (_, i) => ({ localPrefix: `/l/${i}`, remotePrefix: `/r/${i}` })));
  ctx.api.renderClaudeSettingsCard(false);
  assert.equal(getEl('claude-ssh-remote-section').hidden, false);
  assert.equal(getEl('claude-perm-field').hidden, false);
  assert.equal(getEl('val-claude-ssh-mappings-count').textContent, '16/16');
  assert.equal(getEl('btn-claude-ssh-add-mapping').disabled, true);

  loadedWsKey = 'ws-proj-ssh';
  ctx.api.setScope('project', 'ws-proj-ssh');
  ctx.api.setEffectiveClaude({
    transport: 'ssh',
    ssh: { mode: 'remote_workspace', host: 'proj-box', serialOnly: true, pathMappings: [] },
    global: { transport: 'ssh', ssh: { mode: 'stdin_review', host: 'g-box', sshBinaryPath: '/usr/bin/ssh' } },
    project: { transport: 'ssh', ssh: { mode: 'remote_workspace', host: 'proj-box' } },
  });
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(getEl('claude-ssh-local-bin-row').hidden, true, 'Global sshBinaryPath row must stay hidden in Project scope');
  assert.equal(getEl('set-claude-ssh-bin').disabled, true);
  await ctx.api.submitClaudeSettingsSave(false);
  const projSave = apiPosts.find((c) => c.postUrl === '/api/settings_save');
  assert.ok(projSave);
  assert.equal('sshBinaryPath' in (projSave.payload.claude.ssh || {}), false, 'Project save must never send sshBinaryPath');
  assert.equal(projSave.opts.timeoutMs, 0);
  assert.equal(projSave.opts.allowGetFallback, false);

  // 4. Dispatch drawer: stdin_review blocks Worktree & disables submit; review shows context picker + preview
  ctx.api.setEffectiveClaude({
    transport: 'ssh',
    ssh: { mode: 'stdin_review', host: 'work-vm', maxPayloadBytes: 262144 },
    global: {},
    project: {},
  });
  ctx.api.setDispatchMode('worktree');
  ctx.api.syncDispatchModeUi();
  assert.equal(getEl('f-claude-ssh-block-alert').hidden, false);
  assert.equal(getEl('btn-submit-dispatch').disabled, true);
  assert.equal(getEl('f-claude-ssh-context-box').hidden, true);
  assert.equal(getEl('f-claude-perm-field').hidden, true);

  ctx.api.setDispatchMode('review');
  ctx.api.syncDispatchModeUi();
  assert.equal(getEl('f-claude-ssh-block-alert').hidden, true);
  assert.equal(getEl('btn-submit-dispatch').disabled, false);
  assert.equal(getEl('f-claude-ssh-context-box').hidden, false);
  assert.equal(getEl('f-claude-perm-field').hidden, true);

  getEl('f-claude-ssh-ctx-mode').value = 'range';
  ctx.api.syncDispatchClaudeSshUi();
  assert.equal(getEl('f-claude-ssh-range-row').hidden, false);
  assert.equal(getEl('f-claude-ssh-files-row').hidden, true);

  getEl('f-claude-ssh-ctx-mode').value = 'files';
  getEl('f-claude-ssh-files').value = 'lib/store.mjs\nsidecars/threads/app.js';
  ctx.api.syncDispatchClaudeSshUi();
  assert.equal(getEl('f-claude-ssh-files-row').hidden, false);
  await ctx.api.runDispatchClaudeSshPreview();
  const prevCall = apiPosts.find((c) => c.postUrl === '/api/claude_ssh_preview');
  assert.ok(prevCall);
  assert.equal(prevCall.opts.allowGetFallback, false);
  assert.deepEqual(JSON.parse(JSON.stringify(prevCall.payload.reviewContext)), { mode: 'files', files: ['lib/store.mjs', 'sidecars/threads/app.js'] });
  assert.equal(getEl('claude-ssh-preview-result').hidden, false);
  assert.match(getEl('claude-ssh-preview-result').innerHTML, /lib\/store\.mjs/);

  // 5. Thread pill XSS escape, resume visibility, and stdin_review image upload ban
  const xssHost = '<img src=x onerror=alert(1)>';
  const pillHtml = ctx.api.renderClaudeSshPillHtml({
    engine: 'claude',
    claude: { transport: 'ssh', ssh: { mode: 'stdin_review', host: xssHost } },
  });
  assert.equal(pillHtml.includes('<img'), false, 'XSS host must be HTML-escaped');
  assert.equal(pillHtml.includes('\u00B7'), false, 'SSH pill must never use middot');
  assert.ok(pillHtml.includes('o2-ssh-pill is-stdin'));

  const stdinTh = {
    threadId: 'thr-901',
    title: 'SSH Stdin',
    engine: 'claude',
    threadType: 'review',
    status: 'waiting',
    claude: { sessionId: 'sess-valid-1234', ephemeral: false, transport: 'ssh', ssh: { mode: 'stdin_review', host: 'work-vm' } },
  };
  ctx.api.renderThreadHeader(stdinTh);
  assert.equal(getEl('chat-ssh-badge').hidden, false);
  assert.equal(getEl('chat-ssh-badge').textContent, 'SSH: work-vm');
  assert.equal(getEl('btn-copy-codex-resume').hidden, true, 'stdin_review must hide Copy claude --resume');
  assert.equal(getEl('btn-copy-codex-resume').disabled, true);

  const remoteTh = {
    threadId: 'thr-902',
    title: 'SSH Remote',
    engine: 'claude',
    threadType: 'worktree',
    worktreePath: '/repo/wt',
    status: 'waiting',
    claude: { sessionId: 'sess-remote-1234', ephemeral: false, transport: 'ssh', ssh: { mode: 'remote_workspace', host: 'work-vm' } },
  };
  ctx.api.renderThreadHeader(remoteTh);
  assert.equal(getEl('btn-copy-codex-resume').hidden, false, 'remote_workspace non-ephemeral keeps Copy claude --resume');
  assert.equal(getEl('btn-copy-codex-resume').disabled, false);

  const stdinAttachPolicy = ctx.api.getThreadAttachmentPolicy(stdinTh);
  assert.equal(stdinAttachPolicy.allowImages, false);
  assert.equal(stdinAttachPolicy.allowWorkspaceFiles, true);
  assert.deepEqual([...stdinAttachPolicy.acceptList], []);
  const rejectImg = ctx.api.validateBinaryMimeAgainstPolicy('image/png', 'shot.png', stdinAttachPolicy);
  assert.equal(rejectImg.ok, false);
  const remoteAttachPolicy = ctx.api.getThreadAttachmentPolicy(remoteTh);
  assert.equal(remoteAttachPolicy.allowImages, true);

  // 6. Phase 2.1 regressions: P1-3 scope isolation, P2-2/P2-3 preview invalidation, P2-4 dispatchInFlight guard, P3-1 localized secretHit & P3-7 live draft host
  // P3-7: Editing #set-claude-ssh-host overrides prior probe.sshHost in header readout
  ctx.api.setScope('global', '');
  ctx.api.setEffectiveClaude({ transport: 'ssh', ssh: { mode: 'stdin_review', host: 'old-vm' }, global: {}, project: {} });
  ctx.api.renderClaudeSettingsCard(true);
  ctx.api.setProbe({ checked: true, found: true, installed: true, transport: 'ssh', sshMode: 'stdin_review', sshHost: 'old-vm', loginStatus: { loggedIn: true } });
  getEl('set-claude-ssh-host').value = 'new-draft-vm';
  ctx.api.setTransportDraft('ssh');
  ctx.api.renderClaudeSettingsCard(false);
  assert.match(getEl('val-claude-ssh-probe-host').textContent, /new-draft-vm/, 'Dirty host draft must take precedence over stale probe sshHost');

  // P1-3: resetClaudeProbeState clears lastClaudeProbe & stale late probe response from old scopeEpoch is discarded
  ctx.api.resetClaudeProbeState();
  assert.equal(ctx.api.getProbe(), null);
  const defaultProbeMock = probeMock;
  let resolveLateProbe;
  probeMock = async () => new Promise((r) => { resolveLateProbe = r; });
  const lateProbePromise = ctx.api.loadClaudeProbe(true, { allowSsh: true });
  ctx.api.setScopeEpoch(2);
  ctx.api.resetClaudeProbeState();
  resolveLateProbe({
    data: { ok: true, claude: { found: true, installed: true, transport: 'ssh', sshHost: 'stale-vm', checked: true, loginStatus: { loggedIn: true } } },
  });
  await lateProbePromise;
  assert.equal(ctx.api.getProbe(), null, 'Stale probe response after scopeEpoch change must be discarded');

  // P3-A: Same-board conversation switch increments scopeEpoch WITHOUT bumping claudeProbeReqSeq;
  // in-flight response finishing later must still drop stale state AND unlock claudeProbeLoading + btn-claude-ssh-test
  ctx.api.setSettingsScreenOpen(true);
  ctx.api.setEffectiveClaude({ transport: 'ssh', ssh: { mode: 'stdin_review', host: 'work-vm' }, global: {}, project: {} });
  ctx.api.setTransportDraft('ssh');
  let resolveSameBoardProbe;
  let notifySameBoardEntered;
  const sameBoardEntered = new Promise((r) => { notifySameBoardEntered = r; });
  probeMock = async () => {
    notifySameBoardEntered();
    return new Promise((r) => { resolveSameBoardProbe = r; });
  };
  const sameBoardProbePromise = ctx.api.loadClaudeProbe(true, { allowSsh: true });
  await sameBoardEntered;
  assert.equal(ctx.api.getProbeLoading(), true);
  assert.equal(getEl('btn-claude-ssh-test').disabled, true);
  ctx.api.setScopeEpoch(3);
  resolveSameBoardProbe({
    data: { ok: true, claude: { found: true, installed: true, transport: 'ssh', sshHost: 'stale-same-board-vm', checked: true, loginStatus: { loggedIn: true } } },
  });
  await sameBoardProbePromise;
  assert.equal(ctx.api.getProbe(), null, 'Stale same-board response must be discarded');
  assert.equal(ctx.api.getProbeLoading(), false, 'P3-A: claudeProbeLoading must clear when seq === claudeProbeReqSeq even across scopeEpoch change');
  assert.equal(getEl('btn-claude-ssh-test').disabled, false, 'P3-A: btn-claude-ssh-test must not remain stuck disabled');
  probeMock = defaultProbeMock;

  // P2-A Asymmetric Defense-in-Depth (Frontend VM):
  // (a) Saved=local + Draft=ssh: loadClaudeProbe(true) without allowSsh, refresh-models, and local refresh MUST make 0 calls;
  //     only explicit btn-claude-ssh-test initiates POST /api/claude_probe
  ctx.api.resetClaudeProbeState();
  ctx.api.setSettingsScreenOpen(true);
  ctx.api.setEffectiveClaude({ transport: 'local', ssh: { mode: 'stdin_review', host: 'draft-vm' }, global: { transport: 'local' }, project: {} });
  ctx.api.setTransportDraft('ssh');
  assert.equal(ctx.api.isClaudeSshProbeProtected(), true);
  const callsBeforeAsymA = probeCalls.length;
  await ctx.api.loadClaudeProbe(true);
  await getEl('btn-settings-refresh-models').trigger('click');
  await getEl('btn-claude-refresh').trigger('click');
  assert.equal(probeCalls.length, callsBeforeAsymA, 'Saved=local + Draft=ssh must make 0 implicit/refresh probe calls');
  await getEl('btn-claude-ssh-test').trigger('click');
  assert.equal(probeCalls.length, callsBeforeAsymA + 1, 'Explicit btn-claude-ssh-test must dial POST /api/claude_probe');
  assert.equal(probeCalls[probeCalls.length - 1].init.method, 'POST');

  // (b) Saved=ssh + Draft=local: refresh-models and local refresh MUST make 0 POST/SSH dials;
  //     only switching back to SSH draft and clicking btn-claude-ssh-test fires POST /api/claude_probe
  ctx.api.resetClaudeProbeState();
  ctx.api.setEffectiveClaude({ transport: 'ssh', ssh: { mode: 'stdin_review', host: 'saved-vm' }, global: { transport: 'ssh' }, project: {} });
  ctx.api.setTransportDraft('local');
  assert.equal(ctx.api.isClaudeSshProbeProtected(), true);
  const callsBeforeAsymB = probeCalls.length;
  await ctx.api.loadClaudeProbe(true);
  await getEl('btn-settings-refresh-models').trigger('click');
  await getEl('btn-claude-refresh').trigger('click');
  assert.equal(probeCalls.length, callsBeforeAsymB, 'Saved=ssh + Draft=local must make 0 probe calls on refresh buttons');
  ctx.api.setTransportDraft('ssh');
  await getEl('btn-claude-ssh-test').trigger('click');
  assert.equal(probeCalls.length, callsBeforeAsymB + 1, 'Explicit btn-claude-ssh-test must dial POST /api/claude_probe');
  assert.equal(probeCalls[probeCalls.length - 1].init.method, 'POST');

  // P2-2 & P2-3: invalidateDispatchClaudeSshPreview unlocks claudeSshPreviewBusy & drops stale preview response
  ctx.api.setEffectiveClaude({ transport: 'ssh', ssh: { mode: 'stdin_review', host: 'work-vm' }, global: {}, project: {} });
  ctx.api.setDispatchEngineVal('claude');
  ctx.api.setDispatchMode('review');
  let resolveLatePrev;
  let notifyPreviewEntered;
  const previewEntered = new Promise((r) => { notifyPreviewEntered = r; });
  previewMock = async () => {
    notifyPreviewEntered();
    return new Promise((r) => { resolveLatePrev = r; });
  };
  const latePrevPromise = ctx.api.runDispatchClaudeSshPreview();
  await previewEntered;
  assert.equal(typeof resolveLatePrev, 'function');
  assert.equal(ctx.api.getPreviewBusy(), true);
  assert.equal(getEl('btn-claude-ssh-preview').disabled, true);
  ctx.api.invalidateDispatchClaudeSshPreview({ render: true });
  assert.equal(ctx.api.getPreviewBusy(), false, 'invalidateDispatchClaudeSshPreview must immediately release busy lock');
  assert.equal(getEl('btn-claude-ssh-preview').disabled, false);
  resolveLatePrev({ ok: true, totalBytes: 99, maxPayloadBytes: 262144, includedFiles: ['stale.mjs'], skippedFiles: [] });
  await latePrevPromise;
  assert.equal(ctx.api.getPreviewState(), null, 'Stale preview response after invalidation must never overwrite state');

  // P2-4: dispatchInFlight prevents syncDispatchClaudeSshUi from re-enabling submitBtnEl prematurely
  ctx.api.setDispatchMode('worktree');
  ctx.api.syncDispatchModeUi();
  assert.equal(getEl('btn-submit-dispatch').disabled, true);
  ctx.api.setDispatchInFlight(true);
  ctx.api.setDispatchMode('review');
  ctx.api.syncDispatchModeUi();
  assert.equal(getEl('btn-submit-dispatch').disabled, true, 'syncDispatchClaudeSshUi must never re-enable submit while dispatchInFlight=true');
  ctx.api.setDispatchInFlight(false);
  ctx.api.syncDispatchModeUi();
  assert.equal(getEl('btn-submit-dispatch').disabled, false);

  // P3-1 / P3-B: Real extracted formatDispatchErrorMessage maps codes & formats secretHit cleanly
  ctx.api.setLocale('zh-CN');
  const locSecretMsg = ctx.api.formatDispatchErrorMessage({
    ok: false,
    errorCode: 'claude_ssh_secret_detected',
    secretHit: { rule: 'anthropic-key', path: 'leak.mjs', line: 1 },
    error: 'Raw English error',
  });
  assert.match(locSecretMsg, /anthropic-key.*leak\.mjs:1/);
  const locStdinMsg = ctx.api.formatDispatchErrorMessage({
    ok: false,
    errorCode: 'claude_ssh_stdin_review_worktree_forbidden',
    error: 'Raw English error',
  });
  assert.notEqual(locStdinMsg, 'Raw English error');
});

test('Issue #85: CLAUDE_BUILTIN_MODELS_FALLBACK in app.js stays synced with backend opus[1m]/sonnet[1m] and renders in all model selectors', () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const fallbackMatch = appJs.match(/const\s+CLAUDE_BUILTIN_MODELS_FALLBACK\s*=\s*\[[\s\S]*?\];/);
  assert.ok(fallbackMatch, 'app.js must define CLAUDE_BUILTIN_MODELS_FALLBACK');

  const elements = new Map();
  const getEl = (id, tagName = 'div') => {
    if (!elements.has(id)) elements.set(id, makeFakeElement(id, tagName));
    return elements.get(id);
  };

  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  assert.notEqual(i18nStart, -1);
  assert.notEqual(i18nEnd, -1);

  const ctx = {
    Math,
    JSON,
    Set,
    Map,
    Array,
    String,
    Number,
    Boolean,
    Object,
    RegExp,
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    sanitizeModelDisplayText: (s) => String(s || '').trim(),
    isBareCodexEffortToken: () => false,
    formatCodexEffortDisplay: (e) => (e ? e[0].toUpperCase() + e.slice(1) : ''),
    settingsModeToCodexKey: (m) => (m === 'readonly' ? 'readOnly' : m || 'worktree'),
    supportsClaudeEngine: () => true,
    getCurrentEffectiveSettings: () => ({
      defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
      claude: { worktreePermissionMode: 'bypassPermissions', modeModels: {} },
    }),
    getEffectiveDefaultEngineForMode: () => 'claude',
    getDispatchThreadMode: () => 'worktree',
    getDispatchEngine: () => 'claude',
    syncDispatchModeUi: () => {},
    syncDispatchClaudeBanner: () => {},
    syncDispatchClaudeCustomModelVisibility: () => {},
    syncDispatchClaudeEffortSelect: () => {},
    getSelectRenderedEngine: (el) => el?.dataset?.renderedEngine || '',
    setSelectRenderedEngine: (el, eng) => {
      if (el?.dataset) el.dataset.renderedEngine = eng;
    },
    getEl,
  };

  vm.runInNewContext(
    `
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    ${fallbackMatch[0]}
    const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
    let lastClaudeProbe = null;
    let lastHasGitRepo = true;
    let dispatchModelSelectDirty = false;
    let lastDispatchModelSelectKey = '';
    let dispatchModelGroups = [];
    let settingsScope = 'global';
    let activeScopeKey = '';
    let loadedSettingsData = { effective: { claude: { global: { defaultModel: '' } } } };
    const elFModel = getEl('f-model', 'select');
    const elFTier = getEl('f-tier', 'select');
    const elSetClaudeDefaultModel = getEl('set-claude-default-model', 'select');
    const elSetClaudeCustomWrap = getEl('set-claude-custom-wrap');
    const elSetClaudeCustomModel = getEl('set-claude-custom-model', 'input');
    const elSetClaudeDefaultEffort = getEl('set-claude-default-effort', 'select');

    ${extractBalancedFn(appJs, 'sanitizeDraftClaudeModel')}
    ${extractBalancedFn(appJs, 'resolveEffectiveClaudeModePair')}
    ${extractBalancedFn(appJs, 'getClaudeCatalogModelsList')}
    ${extractBalancedFn(appJs, 'formatClaudeModelWithEffortLabel')}
    ${extractBalancedFn(appJs, 'formatClaudeAutoDisplayForMode')}
    ${extractBalancedFn(appJs, 'populateDispatchModelSelect')}
    ${extractBalancedFn(appJs, 'syncClaudeDefaultsInputs')}
    ${extractBalancedFn(appJs, 'getClaudeComposerCatalog')}

    this.api = {
      fallbackModels: CLAUDE_BUILTIN_MODELS_FALLBACK,
      setProbe: (p) => { lastClaudeProbe = p; },
      getClaudeCatalogModelsList,
      populateDispatchModelSelect,
      syncClaudeDefaultsInputs,
      getClaudeComposerCatalog,
    };
    `,
    ctx,
  );

  // Fallback array strictly matches backend CLAUDE_BUILTIN_MODELS slugs & displayNames
  assert.deepEqual(
    JSON.parse(JSON.stringify(ctx.api.fallbackModels)).map((m) => ({
      slug: m.slug,
      displayName: m.displayName,
    })),
    CLAUDE_BUILTIN_MODELS.map((m) => ({ slug: m.slug, displayName: m.displayName })),
  );

  // Without probe (fallback mode): dispatch drawer, settings card default selector, and composer catalog all include 1M models
  ctx.api.populateDispatchModelSelect();
  const dispatchSlugs = getEl('f-model').options.map((o) => o.value);
  assert.ok(dispatchSlugs.includes('opus[1m]'));
  assert.ok(dispatchSlugs.includes('sonnet[1m]'));

  ctx.api.syncClaudeDefaultsInputs('opus[1m]', 'high');
  const settingsSlugs = getEl('set-claude-default-model').options.map((o) => o.value);
  assert.ok(settingsSlugs.includes('opus[1m]'));
  assert.ok(settingsSlugs.includes('sonnet[1m]'));
  assert.equal(getEl('set-claude-default-model').value, 'opus[1m]');

  const composerIds = ctx.api.getClaudeComposerCatalog().map((m) => m.id);
  assert.ok(composerIds.includes('claude:opus[1m]@high'));
  assert.ok(composerIds.includes('claude:sonnet[1m]@high'));

  // With backend probe catalog: options stay consistent and present
  ctx.api.setProbe({ found: true, installed: true, models: CLAUDE_BUILTIN_MODELS });
  ctx.api.populateDispatchModelSelect();
  const probedSlugs = getEl('f-model').options.map((o) => o.value);
  assert.ok(probedSlugs.includes('opus[1m]'));
  assert.ok(probedSlugs.includes('sonnet[1m]'));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openStoreDb, closeStoreDb, upsertCoordinator } from '../lib/db.mjs';
import { normalizeKey } from '../lib/store.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';
import {
  DIAGNOSTICS_MAX_BODY_BYTES,
  DIAGNOSTICS_MAX_FILES,
  DIAGNOSTICS_MAX_INPUT_EVENTS,
  DIAGNOSTICS_MAX_PRETTY_FILE_BYTES,
  DIAGNOSTICS_MAX_STORED_EVENTS,
  DIAGNOSTICS_REPORT_FILENAME_RE,
  ensureSafeClientDiagnosticsDir,
  getClientDiagnosticsDir,
  normalizeAndScrubDiagnosticsPayload,
  rotateClientDiagnosticsFiles,
  sanitizeRouteTemplate,
  saveClientDiagnosticsReport,
  scrubDiagnosticString,
  SENSITIVE_META_KEYS,
} from '../lib/remote/client-diagnostics.mjs';
import { createRemoteGateway, SlidingWindowRateLimiter } from '../lib/remote/gateway.mjs';
import { createRemoteAuthStore } from '../lib/remote/auth.mjs';
import { isSensitiveSegment } from '../lib/remote/file-stream.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(THIS_DIR, '..');

function makeTempEnv(t, prefix = 'apt-diag-', { withDb = true } = {}) {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const stateDir = join(tempRoot, 'apt-state');
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const workspaceDir = join(tempRoot, 'repo-a');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const prevStateEnv = process.env.ANTIGRAVITY_THREADS_STATE_DIR;
  const prevGeminiEnv = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppDataEnv = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_THREADS_STATE_DIR = stateDir;
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;

  const db = withDb ? openStoreDb(stateDir) : null;
  const stopFns = [];
  t.after(async () => {
    for (const fn of stopFns.reverse()) {
      try {
        await fn();
      } catch {
        // Ignore teardown errors
      }
    }
    if (withDb) {
      try {
        closeStoreDb();
      } catch {
        // Ignore DB close errors
      }
    }
    if (prevStateEnv === undefined) delete process.env.ANTIGRAVITY_THREADS_STATE_DIR;
    else process.env.ANTIGRAVITY_THREADS_STATE_DIR = prevStateEnv;
    if (prevGeminiEnv === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGeminiEnv;
    if (prevAppDataEnv === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppDataEnv;
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  return {
    tempRoot,
    stateDir,
    geminiDir,
    appDataDir,
    workspaceDir,
    db,
    registerStop(fn) {
      stopFns.push(fn);
    },
  };
}

function httpRawRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolveReq, rejectReq) => {
    const bodyBuf =
      body === null || body === undefined
        ? null
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const reqHeaders = { Host: `127.0.0.1:${port}`, ...headers };
    if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(bodyBuf.length);
    }
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolveReq({ status: res.statusCode, headers: res.headers, body: buf, text, json });
        });
      },
    );
    req.on('error', rejectReq);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function sendChunkedHttpRequest({ port, method = 'POST', path, headers = {}, chunks = [] }) {
  return new Promise((resolveReq, rejectReq) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const headerLines = [
        `${method} ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Transfer-Encoding: chunked',
        'Connection: close',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      socket.write(headerLines.join('\r\n'));
      for (const ch of chunks) {
        const buf = Buffer.isBuffer(ch) ? ch : Buffer.from(String(ch), 'utf8');
        if (buf.length === 0) continue;
        socket.write(`${buf.length.toString(16)}\r\n`);
        socket.write(buf);
        socket.write('\r\n');
      }
      socket.write('0\r\n\r\n');
    });

    const respChunks = [];
    socket.on('data', (d) => respChunks.push(d));
    socket.on('error', (err) => {
      // Allow clean read if headers+body already arrived before server closed socket
      if (respChunks.length > 0) {
        socket.emit('end');
        return;
      }
      rejectReq(err);
    });
    socket.on('end', () => {
      const raw = Buffer.concat(respChunks).toString('utf8');
      const sepIdx = raw.indexOf('\r\n\r\n');
      const head = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
      const bodyStr = sepIdx >= 0 ? raw.slice(sepIdx + 4) : '';
      const statusMatch = head.match(/^HTTP\/\S+\s+(\d+)/);
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      const cleanBody = /transfer-encoding:\s*chunked/i.test(head)
        ? bodyStr.replace(/^[0-9a-f]+\r\n/gim, '').replace(/\r\n0\r\n\r\n?$/m, '').trim()
        : bodyStr.trim();
      let json = null;
      try {
        json = JSON.parse(cleanBody);
      } catch {
        json = null;
      }
      resolveReq({ status, head, text: cleanBody, json });
    });
  });
}

function makeValidPayload(overrides = {}) {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-15T00:10:22.123Z',
    trigger: 'manual',
    client: {
      platform: 'ios',
      appVersion: '2.2.0',
      buildNumber: '220',
      osVersion: '26.5',
      deviceModelFamily: 'iPhone',
      locale: 'zh-Hans',
      isDebug: false,
      bundleId: 'com.apt.remote',
    },
    hostSummary: {
      hostHash: 'h_a1b2c3d4e5f6',
      originScheme: 'https',
      isLoopbackOrigin: false,
      role: 'control',
      connectionStatus: 'connected',
      lsOnline: true,
      apiRevision: 47,
      consecutiveFailures: 0,
      inCooldown: false,
      inUnreachableBackoff: false,
      lastLatencyMs: 18,
      lastErrorCode: '',
      projectCount: 2,
      activeThreadCount: 3,
    },
    ringStats: {
      capacityEvents: 300,
      capacityBytes: 131072,
      bufferedEvents: 2,
      bufferedBytes: 512,
      totalRecorded: 15,
      evictedByCount: 0,
      evictedByBytes: 0,
      clientScrubbedCount: 1,
    },
    events: [
      {
        seq: 1,
        ts: '2026-12-15T00:10:20.000Z',
        level: 'warn',
        category: 'network',
        event: 'http.timeout',
        routeTemplate: '/_r/api/v1/coordinator/messages',
        method: 'GET',
        httpStatus: 504,
        durationMs: 10000,
        errorCode: 'timeout',
        hostHash: 'h_a1b2c3d4e5f6',
        meta: { attempt: 2, retryable: true },
      },
    ],
    ...overrides,
  };
}

function tryCreateSymlink(target, linkPath, type = 'dir') {
  try {
    symlinkSync(target, linkPath, process.platform === 'win32' && type === 'dir' ? 'junction' : type);
    return true;
  } catch {
    return false;
  }
}

test('1. Static hygiene: rev 45, 55 capabilities (remote_access_client_diagnostics), 55 drift files, zero static imports, LF & zero U+00B7', () => {
  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs'), 'utf8');
  const appSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');
  const diagSrc = readFileSync(join(REPO_ROOT, 'lib', 'remote', 'client-diagnostics.mjs'), 'utf8');
  const gatewaySrc = readFileSync(join(REPO_ROOT, 'lib', 'remote', 'gateway.mjs'), 'utf8');
  const apiV1Src = readFileSync(join(REPO_ROOT, 'lib', 'remote', 'api-v1.mjs'), 'utf8');
  const fileStreamSrc = readFileSync(join(REPO_ROOT, 'lib', 'remote', 'file-stream.mjs'), 'utf8');
  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  assert.match(mainSrc, /const\s+SERVER_API_REVISION\s*=\s*47\s*;/);
  assert.match(appSrc, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*47\s*;/);
  assert.doesNotMatch(
    mainSrc,
    /^\s*import\s+[^;]*lib\/remote\//m,
    'sidecars/threads/main.mjs must have zero top-level static imports of lib/remote/*',
  );

  const capsMatch = mainSrc.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const capItems = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(capItems.length, 58);
  assert.ok(capItems.includes("'remote_access_client_diagnostics'"));
  assert.ok(capItems.includes("'update_dismiss_and_fallback'"));
  assert.equal(capItems[capItems.length - 1], "'controlled_sidecar_restart'");

  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 63);
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.includes('lib/remote/client-diagnostics.mjs'), true);
  assert.equal(isSensitiveSegment('apt-remote'), true);
  assert.equal(SENSITIVE_META_KEYS.size, 29);

  for (const [label, src] of [
    ['lib/remote/client-diagnostics.mjs', diagSrc],
    ['lib/remote/gateway.mjs', gatewaySrc],
    ['lib/remote/api-v1.mjs', apiV1Src],
    ['lib/remote/file-stream.mjs', fileStreamSrc],
    ['tests/remote-client-diagnostics.test.mjs', selfSrc],
  ]) {
    assert.equal(src.includes('\r\n'), false, `${label} must use strict LF`);
    assert.equal(/[\u00b7\u25c6]/.test(src), false, `${label} must not contain U+00B7 or U+25C6`);
  }
});

test('2. Schema whitelist reconstruction, anti-prototype-pollution, 301..1000 trimming, meta rules & all 29 sensitive meta keys', () => {
  // Invalid payloads -> exact 400 error codes
  assert.equal(normalizeAndScrubDiagnosticsPayload(null).error.body.code, 'invalid_diagnostics_schema');
  assert.equal(normalizeAndScrubDiagnosticsPayload([]).error.body.code, 'invalid_diagnostics_schema');
  assert.equal(normalizeAndScrubDiagnosticsPayload({}).error.body.code, 'invalid_diagnostics_schema');

  const badVer = normalizeAndScrubDiagnosticsPayload(makeValidPayload({ schemaVersion: 2 }));
  assert.equal(badVer.ok, false);
  assert.equal(badVer.error.statusCode, 400);
  assert.equal(badVer.error.body.code, 'unsupported_schema_version');
  assert.deepEqual(badVer.error.body.supportedVersions, [1]);

  const strVer = normalizeAndScrubDiagnosticsPayload(makeValidPayload({ schemaVersion: '1' }));
  assert.equal(strVer.error.body.code, 'unsupported_schema_version');

  for (const badGenAt of ['', 'not-a-date', '2026-12-15', '2026-12-15T00:10:22.12345678901234567890Z']) {
    const r = normalizeAndScrubDiagnosticsPayload(makeValidPayload({ generatedAt: badGenAt }));
    assert.equal(r.ok, false);
    assert.equal(r.error.body.code, 'invalid_diagnostics_schema');
  }

  assert.equal(normalizeAndScrubDiagnosticsPayload(makeValidPayload({ client: null })).error.body.code, 'invalid_diagnostics_schema');
  assert.equal(normalizeAndScrubDiagnosticsPayload(makeValidPayload({ hostSummary: 'bad' })).error.body.code, 'invalid_diagnostics_schema');
  assert.equal(normalizeAndScrubDiagnosticsPayload(makeValidPayload({ ringStats: [] })).error.body.code, 'invalid_diagnostics_schema');
  assert.equal(normalizeAndScrubDiagnosticsPayload(makeValidPayload({ events: 'nope' })).error.body.code, 'invalid_diagnostics_schema');
  assert.equal(normalizeAndScrubDiagnosticsPayload(makeValidPayload({ events: ['not-obj'] })).error.body.code, 'invalid_diagnostics_schema');

  // > 1000 events rejected 400
  const over1000 = Array.from({ length: DIAGNOSTICS_MAX_INPUT_EVENTS + 1 }, (_, idx) => ({
    seq: idx,
    level: 'info',
    category: 'network',
    event: 'ping',
  }));
  const rOver1000 = normalizeAndScrubDiagnosticsPayload(makeValidPayload({ events: over1000 }));
  assert.equal(rOver1000.ok, false);
  assert.equal(rOver1000.error.statusCode, 400);
  assert.equal(rOver1000.error.body.code, 'invalid_diagnostics_schema');

  // 350 events keeps latest tail 300 and sets droppedEvents = 50
  const events350 = Array.from({ length: 350 }, (_, idx) => ({
    seq: idx,
    level: 'info',
    category: 'polling',
    event: 'poll_tick',
  }));
  const rTrim = normalizeAndScrubDiagnosticsPayload(makeValidPayload({ events: events350 }));
  assert.equal(rTrim.ok, true);
  assert.equal(rTrim.payload.events.length, DIAGNOSTICS_MAX_STORED_EVENTS);
  assert.equal(rTrim.droppedEvents, 50);
  assert.equal(rTrim.payload.events[0].seq, 50);
  assert.equal(rTrim.payload.events[299].seq, 349);

  // Prototype pollution via JSON.parse + unknown fields + meta key cap + all 29 sensitive meta keys
  const pollutedJson = JSON.parse(
    JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-12-15T00:10:22Z',
      trigger: 'weird_trigger',
      unknownTopKey: 'drop-me',
      __proto__: { pollutedTop: true },
      constructor: { bad: 1 },
      prototype: { bad: 2 },
      client: {
        platform: 'watchos',
        appVersion: '2.2.0',
        deviceName: 'Alice iPhone',
        __proto__: { pollutedClient: true },
      },
      hostSummary: {
        hostHash: 'not-a-hash',
        originScheme: 'ftp',
        role: 'admin',
        extraSummary: 123,
      },
      ringStats: {
        capacityEvents: 300,
        badStat: -5,
      },
      events: [
        {
          seq: 10,
          level: 'fatal',
          category: 'quantum',
          event: 'ev_1',
          unknownEvKey: 'drop',
          __proto__: { pollutedEv: true },
          meta: {
            __proto__: 'evil',
            constructor: 'evil',
            prototype: 'evil',
            'bad key!': 'drop',
            Token: 'sec1',
            PAIRTOKEN: 'sec2',
            shortCode: 'sec3',
            authorization: 'sec4',
            cookie: 'sec5',
            setCookie: 'sec6',
            csrf: 'sec7',
            csrfToken: 'sec8',
            password: 'sec9',
            passwd: 'sec10',
            secret: 'sec11',
            apiKey: 'sec12',
            message: 'sec13',
            text: 'sec14',
            prompt: 'sec15',
            body: 'sec16',
            content: 'sec17',
            attachment: 'sec18',
            dataUrl: 'sec19',
            base64: 'sec20',
            fileName: 'sec21',
            filePath: 'sec22',
            path: 'sec23',
            uri: 'sec24',
            url: 'sec25',
            email: 'sec26',
            origin: 'sec27',
            host: 'sec28',
            ip: 'sec29',
            nested: { a: 1 },
            arr: [1, 2],
            nilVal: null,
            nanVal: NaN,
            infVal: Infinity,
            k1: 'v1',
            k2: 2,
            k3: true,
            k4: false,
            k5: 'v5',
            k6: 'v6',
            k7: 'v7',
            k8: 'v8',
            k9: 'dropped_ninth',
            k10: 'dropped_tenth',
          },
        },
      ],
    }),
  );

  const clean = normalizeAndScrubDiagnosticsPayload(pollutedJson);
  assert.equal(clean.ok, true);
  assert.equal(({}).pollutedTop, undefined);
  assert.equal(({}).pollutedClient, undefined);
  assert.equal(({}).pollutedEv, undefined);
  assert.equal(clean.payload.trigger, 'manual');
  assert.equal(clean.payload.client.platform, 'unknown');
  assert.equal('deviceName' in clean.payload.client, false);
  assert.equal('unknownTopKey' in clean.payload, false);
  assert.equal(clean.payload.hostSummary.originScheme, 'unknown');
  assert.equal(clean.payload.hostSummary.role, 'unknown');
  assert.equal('hostHash' in clean.payload.hostSummary, false);
  assert.equal('badStat' in clean.payload.ringStats, false);

  const ev0 = clean.payload.events[0];
  assert.equal(ev0.level, 'info');
  assert.equal(ev0.category, 'other');
  assert.equal('unknownEvKey' in ev0, false);
  assert.deepEqual(Object.keys(ev0.meta), ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8']);
  assert.equal(clean.scrubbedCount, 29, 'All 29 sensitive meta keys must be dropped and counted without consuming 8-key quota');
  assert.ok(clean.droppedUnknownFields >= 15);
});

test('3. All 12 linear O(n) redaction rules, routeTemplate sanitization, non-blob preservation on identifiers, and ReDoS guard', () => {
  const samples = [
    ['aptr_abcdefghijklmnopqrstuvwxyz', '[REDACTED_TOKEN]'],
    ['Bearer eyJhbGciOiJIUzI1NiJ9_abc', '[REDACTED_AUTH]'],
    ['Basic dXNlcjpwYXNzMTIz', '[REDACTED_AUTH]'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig_abcdef123', '[REDACTED_JWT]'],
    ['__Host-apt_remote_sid=secret_session_999', '[REDACTED_COOKIE]'],
    ['apt_remote_sid=secret_session_888', '[REDACTED_COOKIE]'],
    ['Set-Cookie: session12345; HttpOnly', '[REDACTED_COOKIE]; HttpOnly'],
    ['Cookie: abcdef1234', '[REDACTED_COOKIE]'],
    ['X-APT-Remote-CSRF: csrf_secret_999', '[REDACTED_COOKIE]'],
    ['csrf_token=csrf_secret_888', '[REDACTED_COOKIE]'],
    ['/pair?token=secret123&shortCode=ABCD1234&workspacePath=C:/x&scopeKey=ws1', '/pair?token=[REDACTED]&shortCode=[REDACTED]&workspacePath=[REDACTED]&scopeKey=[REDACTED]'],
    ['sk-1234567890abcdef123456', '[REDACTED_SECRET]'],
    ['ghp_1234567890abcdef1234', '[REDACTED_SECRET]'],
    ['github_pat_1234567890abcdef12345678', '[REDACTED_SECRET]'],
    ['xoxb-1234567890-abcdef123456', '[REDACTED_SECRET]'],
    ['AIzaSyDaB12345678901234567890123', '[REDACTED_SECRET]'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----', '[REDACTED_KEY]'],
    ['contact dev.ops+1@example.co.uk now', 'contact [REDACTED_EMAIL] now'],
    ['win C:\\Users\\alice\\repo', 'win [REDACTED_PATH]\\repo'],
    ['mac /Users/bob/Desktop/a.txt', 'mac [REDACTED_PATH]/Desktop/a.txt'],
    ['linux /home/carol/proj', 'linux [REDACTED_PATH]/proj'],
    ['ios /private/var/mobile/Containers/Data/Application/1234', 'ios [REDACTED_PATH]'],
    ['url https://my.tailnet.ts.net/secret/path', 'url [REDACTED_URL]'],
    ['blob QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5YWJjZGVm', 'blob [REDACTED_BLOB]'],
    ['\x1b[31merr\x1b[0m\tline\n\u00b7dot', 'err line -dot'],
  ];

  for (const [input, expected] of samples) {
    const out = scrubDiagnosticString(input, { allowFreeTextRules: true, maxLen: 256 });
    assert.equal(out.value, expected, `Failed redaction for sample: ${input}`);
  }

  // Non-free-text event/errorCode >= 48 chars must NOT be turned into [REDACTED_BLOB]
  const longIdent = 'coordinator_task_dossier_background_refresh_failed';
  const identRes = normalizeAndScrubDiagnosticsPayload(
    makeValidPayload({
      events: [
        {
          seq: 1,
          level: 'error',
          category: 'network',
          event: longIdent,
          errorCode: longIdent,
          meta: {
            longText: 'hello world '.repeat(20),
            blobText: 'x'.repeat(180),
          },
        },
      ],
    }),
  );
  assert.equal(identRes.ok, true);
  assert.equal(identRes.payload.events[0].event, longIdent);
  assert.equal(identRes.payload.events[0].errorCode, longIdent);
  assert.equal(identRes.payload.events[0].meta.longText.length, 128);
  assert.equal(identRes.payload.events[0].meta.blobText, '[REDACTED_BLOB]');
  assert.equal(identRes.truncatedCount, 1);
  assert.equal(identRes.scrubbedCount, 1);

  // routeTemplate normalization
  const rt1 = sanitizeRouteTemplate(
    'https://evil.host.ts.net/_r/api/v1/tasks/tsk-090/threads/thr-1100/decisions/dec-428/conv/12345678-1234-4234-8234-1234567890ab/hex/0123456789abcdef0123?token=aptr_12345678#hash',
  );
  assert.equal(rt1.value, '/_r/api/v1/tasks/:id/threads/:id/decisions/:id/conv/:id/hex/:id');
  assert.ok(rt1.scrubbedCount >= 1);

  const rtNoSlash = sanitizeRouteTemplate('_r/api/v1/summary\u00b7v1');
  assert.equal(rtNoSlash.value, '/_r/api/v1/summary-v1');

  const rtLong = sanitizeRouteTemplate(`/${'segment/'.repeat(20)}end`);
  assert.equal(rtLong.value.length, 96);
  assert.equal(rtLong.truncatedCount, 1);

  // Adversarial O(n) ReDoS timing benchmark (< 200ms on ~180KB adversarial payload)
  const adversarialStr = `${'a.'.repeat(25000)}${'-----BEGIN '.repeat(2000)}${'Bearer '.repeat(2000)}`.slice(0, 150_000);
  const t0 = performance.now();
  const advRes = normalizeAndScrubDiagnosticsPayload(
    makeValidPayload({
      events: [{ seq: 1, level: 'info', category: 'other', event: 'stress', meta: { textLike: adversarialStr } }],
    }),
  );
  const elapsedMs = performance.now() - t0;
  assert.equal(advRes.ok, true);
  assert.equal(advRes.payload.events[0].meta.textLike.length, 128);
  assert.ok(elapsedMs < 200, `Expected linear O(n) scrubbing < 200ms, took ${elapsedMs.toFixed(1)}ms`);
});

test('4. Gateway pre-body guards: 405 methods, 400 query, 401 auth, Cookie Origin/CSRF, readonly whitelist, LS-offline, audit.jsonl & file-stream apt-remote block', async (t) => {
  const env = makeTempEnv(t, 'apt-diag-gw-');
  const coordConv = 'coord-diag-1';
  const scopeKey = normalizeKey(env.workspaceDir);
  upsertCoordinator(env.db, scopeKey, {
    key: scopeKey,
    workspacePath: env.workspaceDir,
    repoRoot: env.workspaceDir,
    projectName: 'DiagRepo',
    conversationId: coordConv,
    hostName: 'DiagHost',
  });

  // Plant a sensitive file inside workspaceDir/apt-remote to verify file-stream blocks it
  mkdirSync(join(env.workspaceDir, 'apt-remote', 'client-logs'), { recursive: true });
  writeFileSync(join(env.workspaceDir, 'apt-remote', 'client-logs', 'diag_20261215T000000Z_abcdef012345.json'), '{"secret":1}\n');

  let probeLsCalls = 0;
  const gateway = createRemoteGateway({
    stateDir: env.stateDir,
    getStateDb: () => env.db,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      probeLsOnline: async () => {
        probeLsCalls += 1;
        throw new Error('LS must never be probed by diagnostics');
      },
    },
  });
  const addr = await gateway.start();
  env.registerStop(() => gateway.stop());

  const pairCtrl = gateway.authStore.createPairingSession({ hostName: 'DiagHost', origin: addr.origin, apiRev: 45, role: 'control' });
  const ctrlBearer = gateway.authStore.redeemPairing({ pairToken: pairCtrl.pairToken, deviceName: 'iPhone Ctrl', platform: 'ios' });

  const pairRo = gateway.authStore.createPairingSession({ hostName: 'DiagHost', origin: addr.origin, apiRev: 45, role: 'readonly' });
  const roBearer = gateway.authStore.redeemPairing({ pairToken: pairRo.pairToken, deviceName: 'iPad RO', platform: 'ios' });

  const pairWebRo = gateway.authStore.createPairingSession({ hostName: 'DiagHost', origin: addr.origin, apiRev: 45, role: 'readonly' });
  const webRoCookie = gateway.authStore.redeemPairing({ pairToken: pairWebRo.pairToken, deviceName: 'Web RO', platform: 'web' });

  const ctrlHeaders = {
    Authorization: `Bearer ${ctrlBearer.token}`,
    'X-APT-Remote-Client': 'ios',
    'Content-Type': 'application/json',
  };
  const roHeaders = {
    Authorization: `Bearer ${roBearer.token}`,
    'X-APT-Remote-Client': 'ios',
    'Content-Type': 'application/json',
  };

  // Unauthenticated 401 + revoked_token + expired_token
  const rUnauth = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: { 'Content-Type': 'application/json' },
    body: makeValidPayload(),
  });
  assert.equal(rUnauth.status, 401);
  assert.equal(rUnauth.json.errorCode, 'missing_credentials');

  const pairRevoked = gateway.authStore.createPairingSession({ hostName: 'DiagHost', origin: addr.origin, apiRev: 45, role: 'control' });
  const revokedBearer = gateway.authStore.redeemPairing({ pairToken: pairRevoked.pairToken, deviceName: 'RevokedDev', platform: 'ios' });
  gateway.authStore.revokeDevice(revokedBearer.device.id);
  const rRevoked = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: { Authorization: `Bearer ${revokedBearer.token}`, 'X-APT-Remote-Client': 'ios', 'Content-Type': 'application/json' },
    body: makeValidPayload(),
  });
  assert.equal(rRevoked.status, 401);
  assert.equal(rRevoked.json.errorCode, 'invalid_bearer_token');

  let expClockMs = 1_765_756_800_000;
  const expAuthStore = createRemoteAuthStore({
    stateDir: makeTempEnv(t, 'apt-diag-exp-', { withDb: false }).stateDir,
    deviceTokenTtlMs: 1000,
    nowFn: () => expClockMs,
  });
  const gwExp = createRemoteGateway({
    stateDir: makeTempEnv(t, 'apt-diag-expgw-', { withDb: false }).stateDir,
    authStore: expAuthStore,
    getStateDb: () => env.db,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
  });
  const addrExp = await gwExp.start();
  env.registerStop(() => gwExp.stop());
  const pairExp = expAuthStore.createPairingSession({ hostName: 'ExpHost', origin: addrExp.origin, apiRev: 45, role: 'control' });
  const expBearer = expAuthStore.redeemPairing({ pairToken: pairExp.pairToken, deviceName: 'ExpDev', platform: 'ios' });
  expClockMs += 2000;
  const rExpired = await httpRawRequest({
    port: addrExp.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: { Authorization: `Bearer ${expBearer.token}`, 'X-APT-Remote-Client': 'ios', 'Content-Type': 'application/json' },
    body: makeValidPayload(),
  });
  assert.equal(rExpired.status, 401);
  assert.equal(rExpired.json.errorCode, 'invalid_bearer_token');

  // Query override forbidden 400
  const rQuery = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs?foo=1',
    headers: ctrlHeaders,
    body: makeValidPayload(),
  });
  assert.equal(rQuery.status, 400);
  assert.equal(rQuery.json.errorCode, 'query_override_forbidden');

  // Method early-check 405 + Allow: POST (for both control & readonly)
  for (const m of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']) {
    for (const hdrs of [ctrlHeaders, roHeaders]) {
      const r405 = await httpRawRequest({
        port: addr.port,
        method: m,
        path: '/_r/api/v1/diagnostics/client-logs',
        headers: hdrs,
      });
      assert.equal(r405.status, 405, `Expected 405 for ${m}`);
      assert.equal(r405.headers.allow, 'POST');
      if (m !== 'HEAD') {
        assert.equal(r405.json?.code, 'method_not_allowed');
      }
    }
  }

  // Unsupported media type 415
  const r415 = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: { Authorization: `Bearer ${ctrlBearer.token}`, 'Content-Type': 'text/plain' },
    body: 'hello',
  });
  assert.equal(r415.status, 415);
  assert.equal(r415.json.errorCode, 'unsupported_media_type');

  // Invalid JSON / non-object JSON 400
  const rBadJson = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: ctrlHeaders,
    body: '{broken-json',
  });
  assert.equal(rBadJson.status, 400);
  assert.equal(rBadJson.json.errorCode, 'invalid_json');

  const rArrJson = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: ctrlHeaders,
    body: '[1,2,3]',
  });
  assert.equal(rArrJson.status, 400);
  assert.equal(rArrJson.json.errorCode, 'invalid_json_object');

  // Cookie mode: missing/wrong Origin -> 403, missing/wrong CSRF -> 403, valid -> 201
  const cookieHeader = `apt_remote_sid=${webRoCookie.token}`;
  const rBadOrigin = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: { Cookie: cookieHeader, 'X-APT-Remote-Client': 'web', 'Content-Type': 'application/json' },
    body: makeValidPayload(),
  });
  assert.equal(rBadOrigin.status, 403);
  assert.equal(rBadOrigin.json.errorCode, 'forbidden_origin');

  const rBadCsrf = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: {
      Cookie: cookieHeader,
      Origin: addr.origin,
      'X-APT-Remote-Client': 'web',
      'X-APT-Remote-CSRF': 'wrong',
      'Content-Type': 'application/json',
    },
    body: makeValidPayload(),
  });
  assert.equal(rBadCsrf.status, 403);
  assert.equal(rBadCsrf.json.errorCode, 'forbidden_csrf');

  const rGoodCookie = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: {
      Cookie: cookieHeader,
      Origin: addr.origin,
      'X-APT-Remote-Client': 'web',
      'X-APT-Remote-CSRF': webRoCookie.csrfToken,
      'Content-Type': 'application/json',
    },
    body: makeValidPayload({ trigger: 'offline_export' }),
  });
  assert.equal(rGoodCookie.status, 201);
  assert.equal(rGoodCookie.json.ok, true);
  assert.match(rGoodCookie.json.fileName, DIAGNOSTICS_REPORT_FILENAME_RE);

  // Readonly bearer allowed on diagnostics, still strictly blocked (403) on other writes!
  const rRoDiag = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: roHeaders,
    body: makeValidPayload({
      // Client attempts to spoof server-authoritative fields
      deviceId: 'spoofed-device-id',
      role: 'control',
      authMode: 'cookie',
      clientIp: '8.8.8.8',
      events: [
        {
          seq: 1,
          level: 'info',
          category: 'auth',
          event: 'token_check',
          meta: {
            token: 'aptr_should_be_dropped',
            detail: 'secret aptr_1234567890ab leaked by Alice a@b.com',
          },
        },
      ],
    }),
  });
  assert.equal(rRoDiag.status, 201);
  assert.equal(rRoDiag.json.schemaVersion, 1);
  assert.equal(rRoDiag.json.storedEvents, 1);
  assert.ok(rRoDiag.json.scrubbedCount >= 3);
  assert.equal(rRoDiag.json.droppedUnknownFields, 4);
  assert.equal(JSON.stringify(rRoDiag.json).includes(env.stateDir), false, 'Response must never leak host path');

  const rRoOtherWrite = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: roHeaders,
    body: { coordinatorId: coordConv, text: 'hi' },
  });
  assert.equal(rRoOtherWrite.status, 403);
  assert.equal(rRoOtherWrite.json.errorCode, 'forbidden_readonly');

  // LS was NEVER probed
  assert.equal(probeLsCalls, 0);

  // Verify persisted envelope & 0o600 / 0o700 permissions & zero clientIp
  const diagDir = getClientDiagnosticsDir(env.stateDir);
  const diskFile = join(diagDir, rRoDiag.json.fileName);
  const saved = JSON.parse(readFileSync(diskFile, 'utf8'));
  assert.equal(saved.reportId, rRoDiag.json.reportId);
  assert.equal(saved.apiRevision, 47);
  assert.equal(saved.serverMeta.deviceId, roBearer.device.id);
  assert.equal(saved.serverMeta.role, 'readonly');
  assert.equal(saved.serverMeta.authMode, 'bearer');
  assert.equal(saved.serverMeta.clientHeader, 'ios');
  assert.equal('clientIp' in saved.serverMeta, false);
  assert.equal(saved.payload.events[0].meta.detail, 'secret [REDACTED_TOKEN] leaked by Alice [REDACTED_EMAIL]');
  if (process.platform !== 'win32') {
    assert.equal(statSync(diagDir).mode & 0o777, 0o700);
    assert.equal(statSync(diskFile).mode & 0o777, 0o600);
  }

  // Verify audit.jsonl links targetId = reportId without log body content
  const auditText = readFileSync(join(env.stateDir, 'apt-remote', 'audit.jsonl'), 'utf8');
  const auditRecords = auditText.trim().split('\n').map((l) => JSON.parse(l));
  const diagAudit = auditRecords.find((r) => r.targetId === rRoDiag.json.reportId);
  assert.ok(diagAudit, 'audit.jsonl must contain diagnostics record with targetId === reportId');
  assert.equal(diagAudit.action, 'diagnostics/client-logs');
  assert.equal(diagAudit.status, 201);
  assert.equal(auditText.includes('leaked by Alice'), false);

  // Verify file-stream defense-in-depth blocks access to apt-remote
  const rList = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/list?scopeKey=${encodeURIComponent(scopeKey)}&path=apt-remote`,
    headers: { Authorization: `Bearer ${ctrlBearer.token}` },
  });
  assert.equal(rList.status, 403);
  assert.equal(rList.json.errorCode, 'forbidden_sensitive_file');

  const rStream = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(scopeKey)}&path=${encodeURIComponent('apt-remote/client-logs/diag_20261215T000000Z_abcdef012345.json')}`,
    headers: { Authorization: `Bearer ${ctrlBearer.token}` },
  });
  assert.equal(rStream.status, 403);
  assert.equal(rStream.json.errorCode, 'forbidden_sensitive_file');
});

test('5. Two-tier diagnostics rate limiter: control 3/min 12/h, readonly 1/min 4/h, global 10/min 40/h, read-only peek prevents quota burn, pre-body 429', async (t) => {
  const env = makeTempEnv(t, 'apt-diag-rl-');
  let nowMs = 1_765_756_800_000; // deterministic clock
  const gateway = createRemoteGateway({
    stateDir: env.stateDir,
    getStateDb: () => env.db,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    nowFn: () => nowMs,
    apiRateLimitMax: 500,
    diagnosticsRateLimits: {
      controlPerMin: 3,
      controlPerHour: 12,
      readonlyPerMin: 1,
      readonlyPerHour: 4,
      globalPerMin: 10,
      globalPerHour: 40,
      minuteWindowMs: 60_000,
      hourWindowMs: 3_600_000,
    },
  });
  const addr = await gateway.start();
  env.registerStop(() => gateway.stop());

  const makeDeviceHeaders = (role, name) => {
    const pair = gateway.authStore.createPairingSession({ hostName: 'RLHost', origin: addr.origin, apiRev: 45, role });
    const redeemed = gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: name, platform: 'ios' });
    return {
      Authorization: `Bearer ${redeemed.token}`,
      'X-APT-Remote-Client': 'ios',
      'Content-Type': 'application/json',
    };
  };

  const ctrlA = makeDeviceHeaders('control', 'CtrlA');
  const ctrlB = makeDeviceHeaders('control', 'CtrlB');
  const ctrlC = makeDeviceHeaders('control', 'CtrlC');
  const ctrlD = makeDeviceHeaders('control', 'CtrlD');
  const ctrlE = makeDeviceHeaders('control', 'CtrlE');
  const roA = makeDeviceHeaders('readonly', 'RoA');

  // Readonly: 1/min, 4/h
  assert.equal((await httpRawRequest({ port: addr.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: roA, body: makeValidPayload() })).status, 201);
  const roMinBlock = await httpRawRequest({ port: addr.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: roA, body: makeValidPayload() });
  assert.equal(roMinBlock.status, 429);
  assert.equal(roMinBlock.json.code, 'diagnostics_rate_limited');
  assert.ok(Number(roMinBlock.headers['retry-after']) >= 1);
  assert.ok(Number(roMinBlock.json.retryAfterSec) >= 1);

  // Advance 61s -> roA gets 3 more minutes (total 4 in hour), 5th in same hour rejected by 4/h
  for (let i = 0; i < 3; i++) {
    nowMs += 61_000;
    assert.equal((await httpRawRequest({ port: addr.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: roA, body: makeValidPayload() })).status, 201);
  }
  nowMs += 61_000;
  const roHourBlock = await httpRawRequest({ port: addr.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: roA, body: makeValidPayload() });
  assert.equal(roHourBlock.status, 429);
  assert.equal(roHourBlock.json.code, 'diagnostics_rate_limited');

  // Jump +2 hours to clear all windows for clean global-peek test
  nowMs += 2 * 3_600_000;

  // Fill globalPerMin (10) using ctrlB(3) + ctrlC(3) + ctrlD(3) + ctrlE(1) = 10 requests within 10s
  for (const h of [ctrlB, ctrlB, ctrlB, ctrlC, ctrlC, ctrlC, ctrlD, ctrlD, ctrlD, ctrlE]) {
    const r = await httpRawRequest({ port: addr.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: h, body: makeValidPayload() });
    assert.equal(r.status, 201);
  }

  // ctrlA attempts while global minute window is full -> rejected 429 BEFORE recording in ctrlA minute window!
  // Also send invalid media type + oversized payload to prove 429 runs BEFORE body/content-type check!
  const blockedByGlobal = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: { ...ctrlA, 'Content-Type': 'text/plain' },
    body: 'x'.repeat(210 * 1024),
  });
  assert.equal(blockedByGlobal.status, 429);
  assert.equal(blockedByGlobal.json.code, 'diagnostics_rate_limited');

  // Advance 61s -> global minute window clears; ctrlA MUST still have its FULL 3/min quota (not 2/min!)
  nowMs += 61_000;
  for (let i = 0; i < 3; i++) {
    const ok = await httpRawRequest({ port: addr.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: ctrlA, body: makeValidPayload() });
    assert.equal(ok.status, 201, `ctrlA call #${i + 1} must succeed because earlier global rejection must not burn ctrlA minute quota`);
  }
  const ctrlAMin4th = await httpRawRequest({ port: addr.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: ctrlA, body: makeValidPayload() });
  assert.equal(ctrlAMin4th.status, 429);

  // Also test control 12/h limit on ctrlA (currently 3 used in this hour -> 9 more across 3*61s batches -> 13th is 429)
  for (let b = 0; b < 3; b++) {
    nowMs += 61_000;
    for (let j = 0; j < 3; j++) {
      assert.equal((await httpRawRequest({ port: addr.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: ctrlA, body: makeValidPayload() })).status, 201);
    }
  }
  nowMs += 61_000;
  const ctrlAHour13th = await httpRawRequest({ port: addr.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: ctrlA, body: makeValidPayload() });
  assert.equal(ctrlAHour13th.status, 429);
  assert.equal(ctrlAHour13th.json.code, 'diagnostics_rate_limited');

  // Verify device hour-window rejection does NOT burn device minute-window quota when minute window overlaps hour expiry
  let customNowMs = 1_765_800_000_000;
  const gwHourPeek = createRemoteGateway({
    stateDir: makeTempEnv(t, 'apt-diag-hrpeek-', { withDb: false }).stateDir,
    getStateDb: () => env.db,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    nowFn: () => customNowMs,
    diagnosticsRateLimits: {
      controlPerMin: 2,
      controlPerHour: 2,
      globalPerMin: 20,
      globalPerHour: 20,
      minuteWindowMs: 2_000,
      hourWindowMs: 10_000,
    },
  });
  const addrHp = await gwHourPeek.start();
  env.registerStop(() => gwHourPeek.stop());
  const pHp = gwHourPeek.authStore.createPairingSession({ hostName: 'HP', origin: addrHp.origin, apiRev: 45, role: 'control' });
  const aHp = gwHourPeek.authStore.redeemPairing({ pairToken: pHp.pairToken, deviceName: 'HPDev', platform: 'ios' });
  const hHp = { Authorization: `Bearer ${aHp.token}`, 'X-APT-Remote-Client': 'ios', 'Content-Type': 'application/json' };
  // Use 2/2 hour quota at t=0
  assert.equal((await httpRawRequest({ port: addrHp.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: hHp, body: makeValidPayload() })).status, 201);
  assert.equal((await httpRawRequest({ port: addrHp.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: hHp, body: makeValidPayload() })).status, 201);
  // Advance 9s: minute window (2s) is clear, hour window (10s) still full -> rejected 429 at t=9s!
  customNowMs += 9_000;
  assert.equal((await httpRawRequest({ port: addrHp.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: hHp, body: makeValidPayload() })).status, 429);
  // Advance 1.5s to t=10.5s: hour window clears, and t=9s rejection did NOT record in minute window (2s), so FULL 2 requests succeed!
  customNowMs += 1_500;
  assert.equal((await httpRawRequest({ port: addrHp.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: hHp, body: makeValidPayload() })).status, 201);
  assert.equal((await httpRawRequest({ port: addrHp.port, method: 'POST', path: '/_r/api/v1/diagnostics/client-logs', headers: hHp, body: makeValidPayload() })).status, 201);
});

test('6. Compact body limit 192KB (413 maxBytes: 196608, incl. chunked) and pretty->compact >224KB JSON fallback', async (t) => {
  const env = makeTempEnv(t, 'apt-diag-size-');
  const gateway = createRemoteGateway({
    stateDir: env.stateDir,
    getStateDb: () => env.db,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    diagnosticsRateLimits: {
      controlPerMin: 20,
      controlPerHour: 50,
      globalPerMin: 50,
      globalPerHour: 100,
    },
  });
  const addr = await gateway.start();
  env.registerStop(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({ hostName: 'SizeHost', origin: addr.origin, apiRev: 45, role: 'control' });
  const auth = gateway.authStore.redeemPairing({ pairToken: pair.pairToken, deviceName: 'iOS Size', platform: 'ios' });
  const headers = {
    Authorization: `Bearer ${auth.token}`,
    'X-APT-Remote-Client': 'ios',
    'Content-Type': 'application/json',
  };

  // A. Content-Length > 196,608 B -> 413 payload_too_large + maxBytes: 196608
  const bigBuf = Buffer.from(JSON.stringify(makeValidPayload({
    events: [{ seq: 1, level: 'info', category: 'other', event: 'big', meta: { p: 'a'.repeat(DIAGNOSTICS_MAX_BODY_BYTES) } }],
  })), 'utf8');
  assert.ok(bigBuf.length > DIAGNOSTICS_MAX_BODY_BYTES);
  const r413Cl = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers,
    body: bigBuf,
  });
  assert.equal(r413Cl.status, 413);
  assert.equal(r413Cl.json.code, 'payload_too_large');
  assert.equal(r413Cl.json.maxBytes, 196608);

  // B. Chunked transfer > 196,608 B (no Content-Length) -> 413 payload_too_large + maxBytes: 196608
  const r413Chunked = await sendChunkedHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/diagnostics/client-logs',
    headers,
    chunks: ['{"schemaVersion":1,"pad":"', 'b'.repeat(70_000), 'c'.repeat(70_000), 'd'.repeat(70_000), '"}'],
  });
  assert.equal(r413Chunked.status, 413);
  assert.equal(r413Chunked.json?.code, 'payload_too_large');
  assert.equal(r413Chunked.json?.maxBytes, 196608);

  // C. Compact payload <= 192 KB whose pretty-printed JSON exceeds 224 KB automatically falls back to compact JSON on disk
  const compactEvents = Array.from({ length: 240 }, (_, i) => ({
    seq: i,
    ts: '2026-12-15T00:10:22.123Z',
    level: 'info',
    category: 'network',
    event: 'chunk_test',
    routeTemplate: '/_r/api/v1/coordinator/messages',
    method: 'GET',
    httpStatus: 200,
    durationMs: 12,
    hostHash: 'h_a1b2c3d4e5f6',
    meta: {
      k1: 'value_alpha_12345678901234567890',
      k2: 'value_beta_12345678901234567890',
      k3: 'value_gamma_12345678901234567890',
      k4: 'value_delta_12345678901234567890',
      k5: i,
      k6: true,
    },
  }));
  const compactBody = JSON.stringify(makeValidPayload({ events: compactEvents }));
  const compactBytes = Buffer.byteLength(compactBody, 'utf8');
  assert.ok(compactBytes < DIAGNOSTICS_MAX_BODY_BYTES, `Expected compact body < 192KB, got ${compactBytes}`);

  const rPrettyFallback = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers,
    body: compactBody,
  });
  assert.equal(rPrettyFallback.status, 201);
  assert.ok(rPrettyFallback.json.storedBytes <= DIAGNOSTICS_MAX_PRETTY_FILE_BYTES);
  const savedRaw = readFileSync(join(getClientDiagnosticsDir(env.stateDir), rPrettyFallback.json.fileName), 'utf8');
  assert.equal(savedRaw.includes('\n  "schemaVersion"'), false, 'File exceeding 224KB pretty budget must fall back to compact single-line JSON');
});

test('7. Storage security guards: FORBIDDEN_HOST_STATE_DIR_IN_TEST, symlink rejection (500 diagnostics_storage_unsafe), write error (500 diagnostics_write_failed), zero path leaks', (t) => {
  // A. FORBIDDEN_HOST_STATE_DIR_IN_TEST when APT_FORBID_DEFAULT_HOST_STATE_DIR=1 and env points to default host state
  const prevForbid = process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR;
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
  delete process.env.ANTIGRAVITY_GEMINI_DIR;
  delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    assert.throws(
      () => getClientDiagnosticsDir(),
      (err) => err?.code === 'FORBIDDEN_HOST_STATE_DIR_IN_TEST',
    );
  } finally {
    if (prevForbid === undefined) delete process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR;
    else process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = prevForbid;
    if (prevGemini !== undefined) process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevAppData !== undefined) process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
  }

  // B. Symlink client-logs dir -> 500 diagnostics_storage_unsafe with zero path leakage
  const env = makeTempEnv(t, 'apt-diag-unsafe-', { withDb: false });
  const remoteDir = join(env.stateDir, 'apt-remote');
  const decoyDir = join(env.tempRoot, 'decoy-logs');
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(decoyDir, { recursive: true });
  const logsLink = join(remoteDir, 'client-logs');
  const linked = tryCreateSymlink(decoyDir, logsLink, 'dir');
  if (linked) {
    const resUnsafe = saveClientDiagnosticsReport({
      rawPayload: makeValidPayload(),
      auth: { authenticated: true, authMode: 'bearer', device: { id: 'dev-1', name: 'D', role: 'control' } },
      stateDir: env.stateDir,
    });
    assert.equal(resUnsafe.statusCode, 500);
    assert.equal(resUnsafe.body.code, 'diagnostics_storage_unsafe');
    assert.equal(resUnsafe.body.error.includes(env.tempRoot), false, 'Error message must not leak filesystem path');
    assert.throws(() => ensureSafeClientDiagnosticsDir(env.stateDir), /security verification/i);
  }

  // C. Non-directory file blocking client-logs -> 500 diagnostics_storage_unsafe
  const envFile = makeTempEnv(t, 'apt-diag-fileblock-', { withDb: false });
  mkdirSync(join(envFile.stateDir, 'apt-remote'), { recursive: true });
  writeFileSync(join(envFile.stateDir, 'apt-remote', 'client-logs'), 'not a directory');
  const resFileBlock = saveClientDiagnosticsReport({
    rawPayload: makeValidPayload(),
    auth: { authenticated: true, authMode: 'bearer', device: { id: 'dev-1', name: 'D', role: 'control' } },
    stateDir: envFile.stateDir,
  });
  assert.equal(resFileBlock.statusCode, 500);
  assert.equal(resFileBlock.body.code, 'diagnostics_storage_unsafe');
  assert.equal(resFileBlock.body.error.includes(envFile.stateDir), false);

  // D. Simulated disk write failure -> 500 diagnostics_write_failed with zero path leakage
  const envWriteFail = makeTempEnv(t, 'apt-diag-enospc-', { withDb: false });
  const resWriteFail = saveClientDiagnosticsReport({
    rawPayload: makeValidPayload(),
    auth: { authenticated: true, authMode: 'bearer', device: { id: 'dev-1', name: 'D', role: 'control' } },
    stateDir: envWriteFail.stateDir,
    fsHooks: {
      openSync: () => {
        const err = new Error(`ENOSPC writing ${envWriteFail.stateDir}`);
        err.code = 'ENOSPC';
        throw err;
      },
    },
  });
  assert.equal(resWriteFail.statusCode, 500);
  assert.equal(resWriteFail.body.code, 'diagnostics_write_failed');
  assert.equal(resWriteFail.body.error.includes(envWriteFail.stateDir), false);
});

test('8. 4-step post-write rotation: >7d expiry, >30 files count cap, >8MB byte cap, >5m residual .tmp-* cleanup, symlink immunity', (t) => {
  const env = makeTempEnv(t, 'apt-diag-rot-', { withDb: false });
  const baseNowMs = 1_765_756_800_000;
  let clockMs = baseNowMs;

  // Step A: Write 35 reports rapidly -> count capped at DIAGNOSTICS_MAX_FILES (30), newest always preserved
  let lastSaved = null;
  for (let i = 0; i < DIAGNOSTICS_MAX_FILES + 5; i++) {
    clockMs += 1000;
    lastSaved = saveClientDiagnosticsReport({
      rawPayload: makeValidPayload(),
      auth: { authenticated: true, authMode: 'bearer', device: { id: 'dev-rot', name: 'Rot', role: 'control' } },
      stateDir: env.stateDir,
      nowFn: () => clockMs,
    });
    assert.equal(lastSaved.statusCode, 201);
  }
  const diagDir = getClientDiagnosticsDir(env.stateDir);
  const filesAfter35 = readdirSync(diagDir).filter((f) => DIAGNOSTICS_REPORT_FILENAME_RE.test(f));
  assert.equal(filesAfter35.length, DIAGNOSTICS_MAX_FILES);
  assert.equal(filesAfter35.includes(lastSaved.body.fileName), true, 'Newly written report must never be rotated out');

  // Step B: Direct rotation verification for >7d age, >8MB total bytes (simulated with custom byte cap + real 8MB default test), >5m tmp cleanup & symlink immunity
  const rotDir = join(env.tempRoot, 'rot-unit');
  mkdirSync(rotDir, { recursive: true });
  const nowRef = Date.now();
  const makeReport = (stamp, hex, bytes, ageMs) => {
    const name = `diag_${stamp}_${hex}.json`;
    const p = join(rotDir, name);
    writeFileSync(p, 'x'.repeat(bytes));
    const mtime = new Date(nowRef - ageMs);
    utimesSync(p, mtime, mtime);
    return name;
  };

  // (1) Expired > 7 days
  const expired8d = makeReport('20261201T000000Z', '000000000001', 100, 8 * 24 * 60 * 60 * 1000);
  // (2) Within 7 days, older -> evicted when byte limit exceeded
  const older2d = makeReport('20261212T000000Z', '000000000002', 4 * 1024 * 1024, 2 * 24 * 60 * 60 * 1000);
  const newer1d = makeReport('20261213T000000Z', '000000000003', 4 * 1024 * 1024, 1 * 24 * 60 * 60 * 1000);
  // (3) Fresh protected file pushing total > 8 MB -> causes older2d to be evicted, newer1d + protected remain <= 8 MB!
  const freshProtected = makeReport('20261215T000000Z', '000000000004', 1 * 1024 * 1024, 0);

  // (4) Stale tmp (> 5 min) vs fresh tmp (< 5 min) vs symlink tmp & symlink report
  const staleTmp = join(rotDir, 'diag_20261214T000000Z_aaaaaaaaaaaa.json.tmp-123-abcdef');
  writeFileSync(staleTmp, 'partial');
  const staleMtime = new Date(nowRef - 10 * 60 * 1000);
  utimesSync(staleTmp, staleMtime, staleMtime);

  const freshTmp = join(rotDir, 'diag_20261215T000000Z_bbbbbbbbbbbb.json.tmp-123-123456');
  writeFileSync(freshTmp, 'writing');

  const outsideTarget = join(env.tempRoot, 'outside-secret.txt');
  writeFileSync(outsideTarget, 'keep-me');
  const symReport = join(rotDir, 'diag_20200101T000000Z_cccccccccccc.json');
  const symTmp = join(rotDir, 'diag_20200101T000000Z_dddddddddddd.json.tmp-1-deadbeef');
  const symReportCreated = tryCreateSymlink(outsideTarget, symReport, 'file');
  const symTmpCreated = tryCreateSymlink(outsideTarget, symTmp, 'file');

  const rotatedCount = rotateClientDiagnosticsFiles(rotDir, {
    protectedFileName: freshProtected,
    nowMs: nowRef,
  });
  assert.equal(rotatedCount, 2, 'Should delete expired8d (age > 7d) and older2d (total > 8MB)');

  const left = new Set(readdirSync(rotDir));
  assert.equal(left.has(expired8d), false);
  assert.equal(left.has(older2d), false);
  assert.equal(left.has(newer1d), true);
  assert.equal(left.has(freshProtected), true);
  assert.equal(left.has('diag_20261214T000000Z_aaaaaaaaaaaa.json.tmp-123-abcdef'), false, 'Stale >5m .tmp-* must be cleaned');
  assert.equal(left.has('diag_20261215T000000Z_bbbbbbbbbbbb.json.tmp-123-123456'), true, 'Fresh <5m .tmp-* must be preserved');
  if (symReportCreated) {
    assert.equal(Boolean(lstatSync(symReport)), true, 'Symlink report must not be deleted/followed by rotation');
  }
  if (symTmpCreated) {
    assert.equal(Boolean(lstatSync(symTmp)), true, 'Symlink .tmp-* must not be deleted by rotation');
  }
  assert.equal(readFileSync(outsideTarget, 'utf8'), 'keep-me');
});

test('9. R1 security & scrubbing fixes: route authority/underscore IDs, non-meta URL scrubbing, regex hardening, audit scalar guard & sanitized 500', async (t) => {
  // [P1-1] sanitizeRouteTemplate strips protocol-relative, multi-slash & UNC authorities + underscore inline IDs
  const routeCases = [
    {
      input: '//secret.ts.net/api/tasks/tsk-123',
      mustNotContain: ['secret.ts.net', 'tsk-123'],
      expected: '/api/tasks/:id',
    },
    {
      input: 'https:///secret.ts.net/api/tasks/thr-456',
      mustNotContain: ['secret.ts.net', 'thr-456'],
      expected: '/api/tasks/:id',
    },
    {
      input: 'https:\\\\secret.ts.net\\api\\tasks\\dec-789',
      mustNotContain: ['secret.ts.net', '\\', 'dec-789'],
      expected: '/api/tasks/:id',
    },
    {
      input: '\\\\corp-fs\\share\\sub\\file',
      mustNotContain: ['corp-fs', '\\'],
      expected: '/share/sub/file',
    },
    {
      input: 'file:///Users/alice/repo/src',
      mustNotContain: ['Users', 'alice'],
    },
    {
      input: '/_r/api/v1/devices/dev_0123456789abcdef/pairs/pair_550e8400-e29b-41d4-a716-446655440000/nodes/node_thr-1100/tasks/task_tsk-090/decisions/ref_dec-428',
      mustNotContain: ['0123456789abcdef', '550e8400', 'thr-1100', 'tsk-090', 'dec-428'],
      expected: '/_r/api/v1/devices/dev_:id/pairs/pair_:id/nodes/node_:id/tasks/task_:id/decisions/ref_:id',
    },
  ];
  for (const rc of routeCases) {
    const res = sanitizeRouteTemplate(rc.input);
    for (const forbidden of rc.mustNotContain) {
      assert.equal(res.value.includes(forbidden), false, `Route "${res.value}" leaked "${forbidden}"`);
    }
    if (rc.expected !== undefined) {
      assert.equal(res.value, rc.expected);
    }
  }

  // [P2-1] Regex hardening: PKCS#8 PRIVATE KEY, trailing =/== Base64, trailing - tokens, Windows c:/users/...
  const pkcs8 = scrubDiagnosticString(
    '-----BEGIN PRIVATE KEY----- MIIEvAIBADANBgkqhkiG9w0BAQEF',
    { allowFreeTextRules: true, maxLen: 128 },
  );
  assert.equal(pkcs8.value.includes('BEGIN PRIVATE KEY'), false);
  assert.equal(pkcs8.value.includes('[REDACTED_KEY]'), true);

  const b64Pad1 = scrubDiagnosticString(`hdr ${'A'.repeat(50)}= end`, { allowFreeTextRules: true, maxLen: 128 });
  assert.equal(b64Pad1.value, 'hdr [REDACTED_BLOB] end');

  const b64Pad2 = scrubDiagnosticString(`hdr ${'B'.repeat(50)}== end`, { allowFreeTextRules: true, maxLen: 128 });
  assert.equal(b64Pad2.value, 'hdr [REDACTED_BLOB] end');

  const blobEqPayload = scrubDiagnosticString(`payload=${'A'.repeat(50)}==`, { allowFreeTextRules: true, maxLen: 128 });
  assert.equal(blobEqPayload.value, 'payload=[REDACTED_BLOB]');

  const blobEqHash = scrubDiagnosticString(`hash=${'a1b2c3d4'.repeat(8)}`, { allowFreeTextRules: true, maxLen: 128 });
  assert.equal(blobEqHash.value, 'hash=[REDACTED_BLOB]');

  const blobEqChunk = scrubDiagnosticString(`/upload?chunk=${'B'.repeat(50)}=`, { allowFreeTextRules: true, maxLen: 128 });
  assert.equal(blobEqChunk.value, '/upload?chunk=[REDACTED_BLOB]');

  const blobEqTriple = scrubDiagnosticString(`hdr ${'D'.repeat(50)}=== end`, { allowFreeTextRules: true, maxLen: 128 });
  assert.equal(blobEqTriple.value, 'hdr [REDACTED_BLOB]= end');

  const dashToken = scrubDiagnosticString('bearer=aptr_abcDEF0123_- next', { allowFreeTextRules: true, maxLen: 128 });
  assert.equal(dashToken.value, 'bearer=[REDACTED_TOKEN] next');

  const dashProvider = scrubDiagnosticString('key=sk-proj-1234567890abcdef_- next', { allowFreeTextRules: true, maxLen: 128 });
  assert.equal(dashProvider.value, 'key=[REDACTED_SECRET] next');

  const winForwardPath = scrubDiagnosticString('open c:/users/alice/Documents/notes.txt failed', {
    allowFreeTextRules: true,
    maxLen: 128,
  });
  assert.equal(winForwardPath.value.includes('alice'), false);
  assert.equal(winForwardPath.value, 'open [REDACTED_PATH]/Documents/notes.txt failed');

  const winLowerBackslash = scrubDiagnosticString('open C:\\users\\Bob\\Desktop\\notes.txt failed', {
    allowFreeTextRules: true,
    maxLen: 128,
  });
  assert.equal(winLowerBackslash.value.includes('Bob'), false);
  assert.equal(winLowerBackslash.value, 'open [REDACTED_PATH]\\Desktop\\notes.txt failed');

  // [P1-2] Non-meta strings enforce URL_RE while preserving valid long underscore event identifiers;
  // malformed event converges strictly to 'unknown' (never '_' concatenation).
  const longValidEvent = 'coordinator_task_dossier_background_refresh_failed';
  assert.equal(longValidEvent.length, 50);
  const nonMetaScrubRes = normalizeAndScrubDiagnosticsPayload(
    makeValidPayload({
      client: {
        platform: 'ios',
        appVersion: '1.0+https://build.corp.internal/123',
        buildNumber: '220',
        osVersion: '26.5',
        deviceModelFamily: 'iPhone@https://device.ts.net/foo',
        locale: 'zh-Hans',
        isDebug: false,
        bundleId: 'com.apt.remote',
      },
      hostSummary: {
        hostHash: 'h_a1b2c3d4e5f6',
        originScheme: 'https',
        isLoopbackOrigin: false,
        role: 'control',
        connectionStatus: 'https://100.64.0.1:8443/fail',
        lsOnline: false,
        apiRevision: 47,
        consecutiveFailures: 1,
        inCooldown: false,
        inUnreachableBackoff: false,
        lastLatencyMs: 0,
        lastErrorCode: 'https://secret.example.com/v1/err',
        projectCount: 1,
        activeThreadCount: 1,
      },
      events: [
        {
          seq: 1,
          level: 'error',
          category: 'network',
          event: longValidEvent,
          errorCode: 'ERR https://secret.ts.net/connect',
        },
        {
          seq: 2,
          level: 'warn',
          category: 'sync',
          event: 'bad$event name/with/slashes!https://leak.ts.net/a',
          errorCode: 'ok',
        },
      ],
    }),
  );
  assert.equal(nonMetaScrubRes.ok, true);
  assert.equal(nonMetaScrubRes.payload.client.appVersion.includes('build.corp.internal'), false);
  assert.equal(nonMetaScrubRes.payload.client.deviceModelFamily.includes('device.ts.net'), false);
  assert.equal(nonMetaScrubRes.payload.hostSummary.connectionStatus.includes('100.64.0.1'), false);
  assert.equal(nonMetaScrubRes.payload.hostSummary.lastErrorCode.includes('secret.example.com'), false);
  assert.equal(nonMetaScrubRes.payload.events[0].event, longValidEvent);
  assert.equal(nonMetaScrubRes.payload.events[0].errorCode.includes('secret.ts.net'), false);
  assert.equal(nonMetaScrubRes.payload.events[0].errorCode.includes('[REDACTED_URL]'), true);
  assert.equal(nonMetaScrubRes.payload.events[1].event, 'unknown');
  assert.ok(nonMetaScrubRes.droppedUnknownFields >= 1);
  assert.ok(nonMetaScrubRes.scrubbedCount >= 5);

  // [P1-3] Gateway audit scalar guard (toString/valueOf objects must yield 400 + audit.jsonl, never 500)
  // AND top-level 500 error must never leak internal err.message
  const env = makeTempEnv(t, 'apt-diag-p13-');
  const gateway = createRemoteGateway({
    stateDir: env.stateDir,
    getStateDb: () => env.db,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
  });
  const addr = await gateway.start();
  env.registerStop(() => gateway.stop());

  const pairCtrl = gateway.authStore.createPairingSession({
    hostName: 'GuardHost',
    origin: addr.origin,
    apiRev: 45,
    role: 'control',
  });
  const ctrlBearer = gateway.authStore.redeemPairing({
    pairToken: pairCtrl.pairToken,
    deviceName: 'iPhone Guard',
    platform: 'ios',
  });
  const ctrlHeaders = {
    Authorization: `Bearer ${ctrlBearer.token}`,
    'X-APT-Remote-Client': 'ios',
    'Content-Type': 'application/json',
  };
  const pairRo = gateway.authStore.createPairingSession({
    hostName: 'GuardHost',
    origin: addr.origin,
    apiRev: 45,
    role: 'readonly',
  });
  const roBearer = gateway.authStore.redeemPairing({
    pairToken: pairRo.pairToken,
    deviceName: 'iPad Guard RO',
    platform: 'ios',
  });

  const rObjCoordDiag = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: ctrlHeaders,
    body: JSON.stringify({
      schemaVersion: 1,
      coordinatorId: { toString: 1, valueOf: 1 },
      threadId: { toString: 1 },
    }),
  });
  assert.equal(rObjCoordDiag.status, 400);
  assert.equal(rObjCoordDiag.json.code, 'invalid_diagnostics_schema');

  const rObjAuditProbe = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/unknown-audit-probe',
    headers: ctrlHeaders,
    body: JSON.stringify({
      coordinatorId: { toString: 1, valueOf: 1 },
      scopeKey: { toString: 1, valueOf: 1 },
      decisionId: { toString: 1, valueOf: 1 },
      threadId: { toString: 1, valueOf: 1 },
      taskId: { toString: 1, valueOf: 1 },
    }),
  });
  assert.equal(rObjAuditProbe.status, 404);

  const auditPath = join(env.stateDir, 'apt-remote', 'audit.jsonl');
  const auditLines = readFileSync(auditPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const diagFailAudit = auditLines.find((r) => r.action === 'diagnostics/client-logs' && r.status === 400);
  const probeFailAudit = auditLines.find((r) => r.action === 'unknown-audit-probe' && r.status === 404);
  assert.ok(diagFailAudit, 'Malformed diagnostics body with {toString:1} must still write audit.jsonl');
  assert.equal(diagFailAudit.targetId, '');
  assert.ok(probeFailAudit, 'Non-diagnostics route with {toString:1} body fields must extract scalar audit safely and write audit.jsonl');
  assert.equal(probeFailAudit.targetId, '');

  // Top-level 500 sanitized error message (fault injection via apiV1Deps.saveClientDiagnosticsReport throwing)
  const env500 = makeTempEnv(t, 'apt-diag-500-', { withDb: false });
  const gw500 = createRemoteGateway({
    stateDir: env500.stateDir,
    getStateDb: () => null,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      saveClientDiagnosticsReport: () => {
        throw new Error('SECRET_INTERNAL_TRACE_C:\\Users\\Alice\\vault.key');
      },
    },
  });
  const addr500 = await gw500.start();
  env500.registerStop(() => gw500.stop());
  const pair500 = gw500.authStore.createPairingSession({
    hostName: 'Err500Host',
    origin: addr500.origin,
    apiRev: 45,
    role: 'control',
  });
  const bearer500 = gw500.authStore.redeemPairing({
    pairToken: pair500.pairToken,
    deviceName: 'iPhone 500',
    platform: 'ios',
  });
  const r500 = await httpRawRequest({
    port: addr500.port,
    method: 'POST',
    path: '/_r/api/v1/diagnostics/client-logs',
    headers: {
      Authorization: `Bearer ${bearer500.token}`,
      'X-APT-Remote-Client': 'ios',
      'Content-Type': 'application/json',
    },
    body: makeValidPayload(),
  });
  assert.equal(r500.status, 500);
  assert.equal(r500.json.error, 'Internal remote gateway error.');
  assert.equal(r500.text.includes('SECRET_INTERNAL_TRACE'), false);
  assert.equal(r500.text.includes('Alice'), false);
});

test('10. R1 performance, anti-DoS & disk I/O fixes: 190KB pre-cap, >8 meta short-circuit, anchored tmp cap & dead-key rate limiter reclamation', () => {
  // [P1-1] 190 KB single fields in scrubDiagnosticString / sanitizeRouteTemplate / meta pre-cap fast path
  const hugeBlob = 'a'.repeat(190 * 1024);
  const tBlob0 = performance.now();
  const hugeBlobRes = scrubDiagnosticString(hugeBlob, { allowFreeTextRules: true, maxLen: 128 });
  const tBlobMs = performance.now() - tBlob0;
  assert.equal(hugeBlobRes.value, '[REDACTED_BLOB]');
  assert.equal(hugeBlobRes.truncatedCount, 1);
  assert.equal(hugeBlobRes.scrubbedCount, 1);
  assert.ok(tBlobMs < 50, `190KB blob scrub exceeded 50ms: ${tBlobMs.toFixed(1)}ms`);

  const hugeWords = 'hello world '.repeat(16_000);
  const tScrub0 = performance.now();
  const hugeScrub = scrubDiagnosticString(hugeWords, { allowFreeTextRules: true, maxLen: 128 });
  const tScrubMs = performance.now() - tScrub0;
  assert.equal(hugeScrub.value.length, 128);
  assert.equal(hugeScrub.truncatedCount, 1);
  assert.ok(tScrubMs < 50, `190KB string scrub exceeded 50ms: ${tScrubMs.toFixed(1)}ms`);

  const hugeRoute = 'a/'.repeat(95_000);
  const tRoute0 = performance.now();
  const hugeRouteRes = sanitizeRouteTemplate(hugeRoute);
  const tRouteMs = performance.now() - tRoute0;
  assert.ok(hugeRouteRes.value.length <= 96);
  assert.equal(hugeRouteRes.truncatedCount, 1);
  assert.ok(tRouteMs < 50, `190KB route scrub exceeded 50ms: ${tRouteMs.toFixed(1)}ms`);

  const overflowingMeta = {};
  for (let i = 0; i < 8; i++) {
    overflowingMeta[`keep_${i}`] = `v_${i}`;
  }
  for (let i = 0; i < 200; i++) {
    overflowingMeta[`extra_${i}`] = 'Bearer sk-test-1234567890abcdef '.repeat(25);
  }
  const tMeta0 = performance.now();
  const metaPayloadRes = normalizeAndScrubDiagnosticsPayload(
    makeValidPayload({
      events: [
        {
          seq: 1,
          level: 'info',
          category: 'network',
          event: 'meta_overflow_perf',
          meta: overflowingMeta,
        },
      ],
    }),
  );
  const tMetaMs = performance.now() - tMeta0;
  assert.equal(metaPayloadRes.ok, true);
  assert.equal(Object.keys(metaPayloadRes.payload.events[0].meta).length, 8);
  assert.equal(metaPayloadRes.droppedUnknownFields, 200);
  assert.equal(metaPayloadRes.scrubbedCount, 0, 'Skipped keys after MAX_META_KEYS must short-circuit before regex scrub');
  assert.ok(tMetaMs < 50, `208-key meta short-circuit exceeded 50ms: ${tMetaMs.toFixed(1)}ms`);

  // [P1-2] & [P2-2] Unrelated files untouched (0 lstat namespace leakage) + anchored diag_*.json.tmp-* cap (<= 64)
  const tempRoot = mkdtempSync(join(tmpdir(), 'apt-diag-rot-io-'));
  try {
    const stateDir = join(tempRoot, 'state');
    mkdirSync(stateDir, { recursive: true });
    const dirInfo1 = ensureSafeClientDiagnosticsDir(stateDir);
    const dirInfo2 = ensureSafeClientDiagnosticsDir(stateDir);
    assert.deepEqual(dirInfo1, dirInfo2);
    const realLogsDir = dirInfo1.realLogsDir;

    const unrelated = ['note.txt', 'other.tmp-123', 'README.md', 'diag_not_a_tmp.json.bak'];
    for (const name of unrelated) {
      writeFileSync(join(realLogsDir, name), 'keep-unrelated', 'utf8');
      utimesSync(join(realLogsDir, name), new Date(0), new Date(0));
    }

    const nowMs = Date.UTC(2026, 11, 15, 1, 0, 0);
    const staleDate = new Date(nowMs - 10 * 60 * 1000);
    for (let i = 0; i < 70; i++) {
      const hex = i.toString(16).padStart(12, '0');
      const tmpName = `diag_20261201T000000Z_${hex}.json.tmp-${i}-deadbeef`;
      const fullTmp = join(realLogsDir, tmpName);
      writeFileSync(fullTmp, 'stale-tmp', 'utf8');
      utimesSync(fullTmp, staleDate, staleDate);
    }

    const rotatedFirst = rotateClientDiagnosticsFiles(realLogsDir, { nowMs });
    assert.equal(rotatedFirst, 0, 'Report rotation counter excludes auxiliary .tmp-* cleanup');

    const afterFirst = readdirSync(realLogsDir);
    for (const name of unrelated) {
      assert.equal(afterFirst.includes(name), true, `Unrelated file ${name} must never be deleted`);
      assert.equal(readFileSync(join(realLogsDir, name), 'utf8'), 'keep-unrelated');
    }
    const remainingTmps = afterFirst.filter((n) => n.startsWith('diag_') && n.includes('.tmp-'));
    assert.equal(remainingTmps.length, 6, 'Stale .tmp-* cleanup must cap at 64 entries per rotation pass (70 - 64 = 6 left)');

    const rotatedSecond = rotateClientDiagnosticsFiles(realLogsDir, { nowMs });
    assert.equal(rotatedSecond, 0);
    const afterSecond = readdirSync(realLogsDir);
    assert.equal(afterSecond.filter((n) => n.startsWith('diag_') && n.includes('.tmp-')).length, 0);
    for (const name of unrelated) {
      assert.equal(afterSecond.includes(name), true);
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  }

  // [P2-1] SlidingWindowRateLimiter reclaims expired dead keys before FIFO-evicting active keys
  const limiter = new SlidingWindowRateLimiter({ windowMs: 5000, maxEntries: 64 });
  limiter.record('live-hot', 1000);
  for (let i = 0; i < 63; i++) {
    limiter.record(`dead-${i}`, 1000);
  }
  limiter.record('live-hot', 4000); // Active timestamp [4000] survives at 6500 (cutoff=1500)
  limiter.record('new-active', 6500); // Triggers dead-key reclamation instead of evicting Map head 'live-hot'

  const livePeek = limiter.peek('live-hot', 1, 6500);
  assert.equal(livePeek.allowed, false, 'Active key live-hot must not be evicted while expired dead keys exist');
  const liveAfter = limiter.check('live-hot', 1, 6500);
  assert.equal(liveAfter.allowed, false, 'Active key live-hot must retain its hit count');
  const deadAfter = limiter.peek('dead-0', 1, 6500);
  assert.equal(deadAfter.allowed, true);
  assert.equal(limiter.check('new-active', 1, 6500).allowed, false);
});

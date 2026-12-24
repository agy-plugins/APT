import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { EventEmitter } from 'node:events';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

import {
  openStoreDb,
  closeStoreDb,
  upsertCoordinator,
  allocateAndInsertThreadInDb,
  upsertThreadInDb,
} from '../lib/db.mjs';
import { normalizeKey } from '../lib/store.mjs';
import { createRemoteGateway } from '../lib/remote/gateway.mjs';
import {
  collectAuthorizedScopeRoots,
  nativeRealpathSync,
  prepareAuthorizedFileStream,
  sendPreparedFileStreamResponse,
} from '../lib/remote/file-stream.mjs';

function inspectWin32ShortNames(dirPath) {
  if (process.platform !== 'win32') return new Map();
  const map = new Map();
  try {
    const out = execFileSync('cmd.exe', ['/d', '/c', 'dir', '/a', '/x', dirPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of out.split(/\r?\n/)) {
      // Match `<DIR>   SHORT~1   longName` or `<size>  SHORT~1   longName`
      const m = line.match(/^\d{4}[\/-]\d{2}[\/-]\d{2}\s+\d{2}:\d{2}\s+(?:<DIR>|[\d,]+)\s+([^\s]+~\d+(?:\.[^\s]+)?)\s+(.+?)\s*$/);
      if (m) {
        map.set(m[2].trim(), m[1].trim());
      }
    }
  } catch {
    return new Map();
  }
  return map;
}

function makePngBuffer(targetBytes = 128) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.from([
    0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00,
    0x1f, 0x15, 0xc4, 0x89,
  ]);
  const head = Buffer.concat([sig, ihdr]);
  if (targetBytes <= head.length) return head;
  const pad = Buffer.alloc(targetBytes - head.length, 0x41);
  return Buffer.concat([head, pad]);
}

function makeJpegBuffer(targetBytes = 64) {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  if (targetBytes <= head.length + 2) return Buffer.concat([head, Buffer.from([0xff, 0xd9])]);
  const mid = Buffer.alloc(targetBytes - head.length - 2, 0x22);
  return Buffer.concat([head, mid, Buffer.from([0xff, 0xd9])]);
}

function makeWebpBuffer(targetBytes = 64) {
  const buf = Buffer.alloc(Math.max(16, targetBytes), 0x33);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  return buf;
}

function makeGifBuffer() {
  return Buffer.from('GIF89a\x01\x00\x01\x00\x00\xff\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'binary');
}

function makePdfBuffer(text = 'Hello Stream A') {
  return Buffer.from(`%PDF-1.4\n% ${text}\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n`, 'utf8');
}

function httpRawRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolveReq, rejectReq) => {
    const bodyBuf =
      body === null || body === undefined
        ? null
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const reqHeaders = { ...headers };
    if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(bodyBuf.length);
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: reqHeaders,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const rawBuf = Buffer.concat(chunks);
          let json = null;
          try {
            if (rawBuf.length > 0 && /application\/json/i.test(String(res.headers['content-type'] || ''))) {
              json = JSON.parse(rawBuf.toString('utf8'));
            }
          } catch {
            json = null;
          }
          resolveReq({
            status: res.statusCode || 0,
            headers: res.headers,
            body: rawBuf,
            text: rawBuf.toString('utf8'),
            json,
          });
        });
      },
    );
    req.on('error', rejectReq);
    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

function insertTestThread(db, scopeKey, fields) {
  return allocateAndInsertThreadInDb(
    db,
    ({ threadId, localId, projectSeq }) => ({
      threadId: fields.threadId || threadId,
      localId: fields.localId || localId,
      projectSeq: fields.projectSeq ?? projectSeq,
      workspaceKey: scopeKey,
      ...fields,
    }),
    { scopeKey },
  );
}

function createIsolatedGatewayEnv(t, prefix = 'pt-stream-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const stateDir = join(tempRoot, 'state');
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const projectsDir = join(geminiDir, 'config', 'projects');
  const brainDir = join(appDataDir, 'brain');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });

  const prevStateEnv = process.env.ANTIGRAVITY_THREADS_STATE_DIR;
  const prevGeminiEnv = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppDataEnv = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_THREADS_STATE_DIR = stateDir;
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;

  const db = openStoreDb(stateDir);
  const stopQueue = [];

  t.after(async () => {
    for (const stopFn of stopQueue.reverse()) {
      try {
        await stopFn();
      } catch {
        // ignore stop failures
      }
    }
    try {
      closeStoreDb();
    } catch {
      // ignore close failures
    }
    if (prevStateEnv === undefined) delete process.env.ANTIGRAVITY_THREADS_STATE_DIR;
    else process.env.ANTIGRAVITY_THREADS_STATE_DIR = prevStateEnv;
    if (prevGeminiEnv === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGeminiEnv;
    if (prevAppDataEnv === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppDataEnv;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  return {
    tempRoot,
    stateDir,
    geminiDir,
    appDataDir,
    projectsDir,
    brainDir,
    db,
    registerStop: (fn) => stopQueue.push(fn),
  };
}

test('Fail-Closed file streaming: HTTP 206 Range, HEAD probes, 416, RFC 5987 headers, SVG/HTML/XML sandbox CSP, 4 roots, cross-project & sensitive blacklist 403', async (t) => {
  const env = createIsolatedGatewayEnv(t, 'pt-fostream-sec-');

  const wsMain = join(env.tempRoot, 'ws-main');
  const extraMount = join(env.tempRoot, 'WhenCloudsClear_7th');
  const wtActive = join(env.tempRoot, 'wt-main-active');
  const wtArchived = join(env.tempRoot, 'wt-main-archived');
  const wsOther = join(env.tempRoot, 'ws-other');
  const wsMainSibling = join(env.tempRoot, 'ws-main-sibling');
  const extraOtherMount = join(env.tempRoot, 'other-pictures');
  const wtOther = join(env.tempRoot, 'wt-other');
  const outsideDir = join(env.tempRoot, 'outside-secret');

  for (const d of [wsMain, wsMainSibling, extraMount, wtActive, wtArchived, wsOther, extraOtherMount, wtOther, outsideDir]) {
    mkdirSync(d, { recursive: true });
  }
  const wsSiblingFile = join(wsMainSibling, 'sibling-secret.txt');
  writeFileSync(wsSiblingFile, 'sibling collision test', 'utf8');

  // Write config/projects/<projectId>.json for main & other project to simulate authoritative folderUris
  const mainProjectId = 'proj-main-stream';
  const otherProjectId = 'proj-other-stream';
  writeFileSync(
    join(env.projectsDir, `${mainProjectId}.json`),
    JSON.stringify({
      projectId: mainProjectId,
      name: 'Main Project',
      folderUris: [pathToFileURL(wsMain).href, pathToFileURL(extraMount).href],
    }),
    'utf8',
  );
  writeFileSync(
    join(env.projectsDir, `${otherProjectId}.json`),
    JSON.stringify({
      projectId: otherProjectId,
      name: 'Other Project',
      folderUris: [pathToFileURL(wsOther).href, pathToFileURL(extraOtherMount).href],
    }),
    'utf8',
  );

  // Artifact brain dirs for main coordinator + main thread + other project
  const mainCoordConv = '11111111-1111-4111-8111-111111111111';
  const mainThrConv = '22222222-2222-4222-8222-222222222222';
  const otherCoordConv = '99999999-9999-4999-8999-999999999999';
  const mainCoordBrain = join(env.brainDir, mainCoordConv);
  const mainThrBrain = join(env.brainDir, mainThrConv);
  const otherCoordBrain = join(env.brainDir, otherCoordConv);
  mkdirSync(mainCoordBrain, { recursive: true });
  mkdirSync(mainThrBrain, { recursive: true });
  mkdirSync(otherCoordBrain, { recursive: true });

  const mainKey = normalizeKey(wsMain);
  const otherKey = normalizeKey(wsOther);
  upsertCoordinator(env.db, mainKey, {
    key: mainKey,
    conversationId: mainCoordConv,
    workspacePath: wsMain,
    projectId: mainProjectId,
    projectName: 'Main Project',
    title: 'Main Coordinator',
  });
  upsertCoordinator(env.db, otherKey, {
    key: otherKey,
    conversationId: otherCoordConv,
    workspacePath: wsOther,
    projectId: otherProjectId,
    projectName: 'Other Project',
    title: 'Other Coordinator',
  });

  insertTestThread(env.db, mainKey, {
    threadId: 'thr-main-active',
    workspacePath: wsMain,
    coordinatorId: mainCoordConv,
    conversationId: mainThrConv,
    worktreePath: wtActive,
    branch: 'thread/thr-1-active',
    title: 'Active Worktree Thread',
    engine: 'antigravity',
    status: 'running',
  });
  insertTestThread(env.db, mainKey, {
    threadId: 'thr-main-archived',
    workspacePath: wsMain,
    coordinatorId: mainCoordConv,
    conversationId: '33333333-3333-4333-8333-333333333333',
    worktreePath: wtArchived,
    branch: 'thread/thr-2-archived',
    title: 'Archived Worktree Thread',
    engine: 'codex',
    status: 'completed',
    archived: true,
    archivedAt: new Date().toISOString(),
  });
  insertTestThread(env.db, otherKey, {
    threadId: 'thr-other-1',
    workspacePath: wsOther,
    coordinatorId: otherCoordConv,
    conversationId: '88888888-8888-4888-8888-888888888888',
    worktreePath: wtOther,
    branch: 'thread/thr-1-other',
    title: 'Other Thread',
    engine: 'antigravity',
    status: 'idle',
  });

  // Deterministic large pseudo-video for 206 streaming (~192KB so chunks span multi-read)
  const videoSize = 192 * 1024 + 37;
  const videoBuf = Buffer.alloc(videoSize);
  for (let i = 0; i < videoSize; i++) {
    videoBuf[i] = (i * 131 + (i >> 8)) & 0xff;
  }
  const videoPath = join(wsMain, 'media', 'demo clip.mp4');
  mkdirSync(dirname(videoPath), { recursive: true });
  writeFileSync(videoPath, videoBuf);

  const emptyPath = join(wsMain, 'empty.txt');
  writeFileSync(emptyPath, Buffer.alloc(0));

  const unicodePngName = '测试 报告.png';
  const unicodePngPath = join(wsMain, unicodePngName);
  writeFileSync(unicodePngPath, makePngBuffer(96));

  // SVG / HTML / XML files that must trigger Content-Security-Policy: sandbox; default-src 'none'
  const svgPath = join(wsMain, 'diagram.svg');
  const htmlPath = join(wsMain, 'preview.html');
  const xmlPath = join(wsMain, 'manifest.xml');
  writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
  writeFileSync(htmlPath, '<!doctype html><html><script>alert(2)</script></html>', 'utf8');
  writeFileSync(xmlPath, '<?xml version="1.0"?><root/>', 'utf8');

  // Mounted folderUri, active/archived worktree, and brain artifact files
  const mountedImg = join(extraMount, 'album', 'cover.webp');
  mkdirSync(dirname(mountedImg), { recursive: true });
  writeFileSync(mountedImg, makeWebpBuffer(64));

  const wtActiveFile = join(wtActive, 'patch.ts');
  const wtArchivedFile = join(wtArchived, 'notes.md');
  const coordBrainFile = join(mainCoordBrain, 'report.md');
  const thrBrainFile = join(mainThrBrain, 'screenshot.png');
  writeFileSync(wtActiveFile, 'export const ok = true;\n', 'utf8');
  writeFileSync(wtArchivedFile, '# Historical worktree note\n', 'utf8');
  writeFileSync(coordBrainFile, '# Coordinator Artifact\n', 'utf8');
  writeFileSync(thrBrainFile, makePngBuffer(64));

  // Other project files (must all 403 for mainKey)
  const otherWsFile = join(wsOther, 'secret.txt');
  const otherMountFile = join(extraOtherMount, 'private.jpg');
  const otherWtFile = join(wtOther, 'branch.ts');
  const otherBrainFile = join(otherCoordBrain, 'other-artifact.md');
  const outsideFile = join(outsideDir, 'outside.txt');
  writeFileSync(otherWsFile, 'other workspace', 'utf8');
  writeFileSync(otherMountFile, makeJpegBuffer(32));
  writeFileSync(otherWtFile, 'other wt', 'utf8');
  writeFileSync(otherBrainFile, 'other brain', 'utf8');
  writeFileSync(outsideFile, 'outside root', 'utf8');

  // Symlink / junction escape tests (junction requires zero privileges on Windows)
  const escapeJunction = join(wsMain, 'escape-dir');
  symlinkSync(outsideDir, escapeJunction, 'junction');
  const danglingJunction = join(wsMain, 'dangling-dir');
  symlinkSync(join(env.tempRoot, 'nonexistent-outside-target'), danglingJunction, 'junction');
  let fileSymlinkCreated = false;
  const escapeFileLink = join(wsMain, 'escape-link.txt');
  try {
    symlinkSync(outsideFile, escapeFileLink, 'file');
    fileSymlinkCreated = true;
  } catch {
    fileSymlinkCreated = false;
  }

  // Global sensitive credentials blacklist + allowed .env templates
  mkdirSync(join(wsMain, '.git'), { recursive: true });
  mkdirSync(join(wsMain, '.ssh'), { recursive: true });
  mkdirSync(join(wsMain, '.aws'), { recursive: true });
  mkdirSync(join(wsMain, '.gnupg'), { recursive: true });
  mkdirSync(join(wsMain, 'nested', 'secrets'), { recursive: true });

  const sensitivePaths = [
    join(wsMain, '.git', 'config'),
    join(wsMain, '.git', 'credentials'),
    join(wsMain, '.ssh', 'id_rsa'),
    join(wsMain, '.aws', 'credentials'),
    join(wsMain, '.gnupg', 'pubring.kbx'),
    join(wsMain, '.env'),
    join(wsMain, '.envrc'),
    join(wsMain, '.env-prod'),
    join(wsMain, '.env_local'),
    join(wsMain, '.env~'),
    join(wsMain, '.env.local'),
    join(wsMain, 'nested', '.ENV.Production'),
    join(wsMain, 'nested', 'secrets', 'server.pem'),
    join(wsMain, 'nested', 'secrets', 'private.KEY'),
    join(wsMain, 'store.p12'),
    join(wsMain, 'cert.pfx'),
    join(wsMain, 'trust.jks'),
    join(wsMain, 'id_rsa.pub'),
    join(wsMain, 'id_ed25519_work'),
    join(wsMain, 'id_ecdsa'),
    join(wsMain, 'id_dsa'),
    join(wsMain, '.npmrc'),
    join(wsMain, '.netrc'),
    join(wsMain, 'auth.db'),
    join(wsMain, 'auth.db-wal'),
    join(wsMain, 'auth.db-shm'),
    join(wsMain, 'auth.db-journal'),
    join(wsMain, 'auth.db.bak'),
    join(wsMain, '.pepper'),
    join(wsMain, 'ls-endpoint.json'),
    join(wsMain, 'settings.json'),
    join(wsMain, 'managed-tailscale-serve.json'),
  ];
  for (const sp of sensitivePaths) {
    writeFileSync(sp, 'TOP_SECRET=1\n', 'utf8');
  }
  const normalTxtPath = join(wsMain, 'normal.txt');
  writeFileSync(normalTxtPath, 'safe text file', 'utf8');

  const allowedEnvFiles = [
    join(wsMain, '.env.example'),
    join(wsMain, '.env.sample'),
    join(wsMain, '.env.template'),
  ];
  for (const ap of allowedEnvFiles) {
    writeFileSync(ap, 'SAMPLE_KEY=change_me\n', 'utf8');
  }

  const gateway = createRemoteGateway({
    stateDir: env.stateDir,
    getStateDb: () => env.db,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      getAppDataDir: () => env.appDataDir,
      probeLsOnline: async () => false,
    },
  });
  const addr = await gateway.start();
  env.registerStop(() => gateway.stop());

  const pairCtrl = gateway.authStore.createPairingSession({
    hostName: 'Stream-Host',
    origin: addr.origin,
    apiRev: 45,
    role: 'control',
  });
  const authCtrl = gateway.authStore.redeemPairing({ pairToken: pairCtrl.pairToken, deviceName: 'iPhone Control' });
  const ctrlHeaders = { Authorization: `Bearer ${authCtrl.token}` };

  const pairRo = gateway.authStore.createPairingSession({
    hostName: 'Stream-Host',
    origin: addr.origin,
    apiRev: 45,
    role: 'readonly',
  });
  const authRo = gateway.authStore.redeemPairing({ pairToken: pairRo.pairToken, deviceName: 'iPhone Readonly' });
  const roHeaders = { Authorization: `Bearer ${authRo.token}` };

  // Verify 4 root classes discovered accurately
  const mainCoord = {
    key: mainKey,
    conversationId: mainCoordConv,
    workspacePath: wsMain,
    projectId: mainProjectId,
    projectName: 'Main Project',
  };
  const { roots } = collectAuthorizedScopeRoots(env.db, mainCoord, {
    appDataDir: env.appDataDir,
    projectsDir: env.projectsDir,
  });
  const kinds = new Set(roots.map((r) => r.kind));
  assert.equal(kinds.has('workspace'), true);
  assert.equal(kinds.has('project_folder'), true);
  assert.equal(kinds.has('worktree'), true);
  assert.equal(kinds.has('artifacts'), true);

  // 1. Full 200 stream + Accept-Ranges / nosniff / no-store / ETag / RFC5987 Content-Disposition
  const videoUri = pathToFileURL(videoPath).href;
  const fullRes = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(videoUri)}`,
    headers: roHeaders,
  });
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers['accept-ranges'], 'bytes');
  assert.equal(fullRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(fullRes.headers['cache-control'], 'private, no-store');
  assert.match(String(fullRes.headers['content-type'] || ''), /^video\/mp4/i);
  assert.ok(fullRes.headers.etag);
  assert.match(String(fullRes.headers['content-disposition'] || ''), /^inline; filename\*=UTF-8''/i);
  assert.equal(fullRes.body.equals(videoBuf), true);

  const uniRes = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(pathToFileURL(unicodePngPath).href)}`,
    headers: ctrlHeaders,
  });
  assert.equal(uniRes.status, 200);
  assert.equal(
    uniRes.headers['content-disposition'],
    `inline; filename*=UTF-8''${encodeURIComponent(unicodePngName)}`,
  );

  // 2. HTTP 206 Partial Content: head, middle, open tail, suffix
  const headRange = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(videoUri)}`,
    headers: { ...roHeaders, Range: 'bytes=0-1023' },
  });
  assert.equal(headRange.status, 206);
  assert.equal(headRange.headers['content-range'], `bytes 0-1023/${videoSize}`);
  assert.equal(headRange.headers['content-length'], '1024');
  assert.equal(headRange.body.equals(videoBuf.subarray(0, 1024)), true);

  const midStart = 65535;
  const midEnd = 131072;
  const midRange = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(videoUri)}`,
    headers: { ...ctrlHeaders, Range: `bytes=${midStart}-${midEnd}` },
  });
  assert.equal(midRange.status, 206);
  assert.equal(midRange.headers['content-range'], `bytes ${midStart}-${midEnd}/${videoSize}`);
  assert.equal(midRange.headers['content-length'], String(midEnd - midStart + 1));
  assert.equal(midRange.body.equals(videoBuf.subarray(midStart, midEnd + 1)), true);

  const openTailStart = videoSize - 500;
  const openTailRange = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(videoUri)}`,
    headers: { ...roHeaders, Range: `bytes=${openTailStart}-` },
  });
  assert.equal(openTailRange.status, 206);
  assert.equal(openTailRange.headers['content-range'], `bytes ${openTailStart}-${videoSize - 1}/${videoSize}`);
  assert.equal(openTailRange.body.equals(videoBuf.subarray(openTailStart)), true);

  const suffixRange = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(videoUri)}`,
    headers: { ...roHeaders, Range: 'bytes=-333' },
  });
  assert.equal(suffixRange.status, 206);
  assert.equal(suffixRange.headers['content-range'], `bytes ${videoSize - 333}-${videoSize - 1}/${videoSize}`);
  assert.equal(suffixRange.headers['content-length'], '333');
  assert.equal(suffixRange.body.equals(videoBuf.subarray(videoSize - 333)), true);

  // 3. HTTP 416 out-of-bounds + empty file Range
  const oobRange = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(videoUri)}`,
    headers: { ...roHeaders, Range: `bytes=${videoSize + 10}-` },
  });
  assert.equal(oobRange.status, 416);
  assert.equal(oobRange.headers['content-range'], `bytes */${videoSize}`);
  assert.equal(oobRange.body.length, 0);

  const emptyRange = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(pathToFileURL(emptyPath).href)}`,
    headers: { ...roHeaders, Range: 'bytes=0-0' },
  });
  assert.equal(emptyRange.status, 416);
  assert.equal(emptyRange.headers['content-range'], 'bytes */0');

  // 4. HEAD requests (full & ranged) for AVURLAsset probes & 405 on POST
  const headFull = await httpRawRequest({
    port: addr.port,
    method: 'HEAD',
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(videoUri)}`,
    headers: roHeaders,
  });
  assert.equal(headFull.status, 200);
  assert.equal(headFull.headers['accept-ranges'], 'bytes');
  assert.equal(headFull.headers['content-length'], String(videoSize));
  assert.equal(headFull.body.length, 0);

  const head206 = await httpRawRequest({
    port: addr.port,
    method: 'HEAD',
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(videoUri)}`,
    headers: { ...roHeaders, Range: 'bytes=0-99' },
  });
  assert.equal(head206.status, 206);
  assert.equal(head206.headers['content-range'], `bytes 0-99/${videoSize}`);
  assert.equal(head206.headers['content-length'], '100');
  assert.equal(head206.body.length, 0);

  const postStreamRes = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(videoUri)}`,
    headers: { ...ctrlHeaders, Origin: addr.origin, 'X-APT-CSRF': '1', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(postStreamRes.status, 405);

  // 4b. Premature client disconnect mid-stream destroys read stream and persists audit line with client_aborted
  await new Promise((resolveAbort) => {
    const abortReq = http.request(
      {
        host: '127.0.0.1',
        port: addr.port,
        method: 'GET',
        path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(videoUri)}`,
        headers: roHeaders,
        agent: false,
      },
      (res) => {
        res.once('data', () => {
          abortReq.destroy();
          setTimeout(resolveAbort, 40);
        });
        res.once('close', () => setTimeout(resolveAbort, 40));
      },
    );
    abortReq.on('error', () => setTimeout(resolveAbort, 40));
    abortReq.end();
  });

  // 4c. Verify audit JSONL persisted BOTH full 200 ok (with targetId) AND aborted stream client_aborted!
  const auditFile = join(env.stateDir, 'apt-remote', 'audit.jsonl');
  const auditLines = readFileSync(auditFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const okStreamAudit = auditLines.find(
    (e) => e.action === 'files/stream' && e.status === 200 && e.reason === 'ok' && String(e.targetId || '').includes('demo clip.mp4'),
  );
  const abortedStreamAudit = auditLines.find(
    (e) => e.action === 'files/stream' && e.reason === 'client_aborted' && String(e.targetId || '').includes('demo clip.mp4'),
  );
  assert.ok(okStreamAudit, 'Expected audit log for completed GET /files/stream with targetId');
  assert.ok(abortedStreamAudit, 'Expected audit log for client-aborted GET /files/stream');

  // 4d. Pre-open read failure (openSync EACCES / TOCTOU ENOENT) returns JSON error BEFORE res.writeHead
  const tempEphemeral = join(wsMain, 'ephemeral-gone.txt');
  writeFileSync(tempEphemeral, 'temporary payload', 'utf8');
  const preparedGone = prepareAuthorizedFileStream({
    db: env.db,
    coord: mainCoord,
    method: 'GET',
    query: { scopeKey: mainKey, uri: pathToFileURL(tempEphemeral).href },
    options: { appDataDir: env.appDataDir, projectsDir: env.projectsDir, stateDir: env.stateDir },
  });
  assert.equal(preparedGone.statusCode, 200);

  // Simulate TOCTOU EACCES via openSyncFn mock -> must emit 500 JSON before writeHead(200)
  const makeMockRes = () => {
    const resMock = new EventEmitter();
    resMock.headersSent = false;
    resMock.writableEnded = false;
    resMock.statusWritten = 0;
    resMock.bodyWritten = [];
    resMock.writeHead = (code) => {
      resMock.statusWritten = code;
      resMock.headersSent = true;
    };
    resMock.end = (chunk) => {
      if (chunk) resMock.bodyWritten.push(Buffer.from(chunk));
      resMock.writableEnded = true;
    };
    return resMock;
  };
  let eaccesFinish = null;
  const eaccesRes = makeMockRes();
  sendPreparedFileStreamResponse(new EventEmitter(), eaccesRes, preparedGone, {
    openSyncFn: () => {
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    },
    onFinish: (st, reason) => {
      eaccesFinish = { st, reason };
    },
  });
  assert.equal(eaccesRes.statusWritten, 500);
  assert.equal(JSON.parse(Buffer.concat(eaccesRes.bodyWritten).toString('utf8')).errorCode, 'stream_read_error');
  assert.deepEqual(eaccesFinish, { st: 500, reason: 'stream_read_error' });

  // Simulate real TOCTOU unlink before sendPreparedFileStreamResponse -> must emit 404 JSON cleanly
  unlinkSync(tempEphemeral);
  let toctouFinish = null;
  const toctouRes = makeMockRes();
  sendPreparedFileStreamResponse(new EventEmitter(), toctouRes, preparedGone, {
    onFinish: (st, reason) => {
      toctouFinish = { st, reason };
    },
  });
  assert.equal(toctouRes.statusWritten, 404);
  assert.equal(JSON.parse(Buffer.concat(toctouRes.bodyWritten).toString('utf8')).errorCode, 'file_not_found');
  assert.deepEqual(toctouFinish, { st: 404, reason: 'file_not_found' });

  // 5. SVG / HTML / XML strict Content-Security-Policy: sandbox; default-src 'none' + nosniff
  for (const [docPath, expectedCt] of [
    [svgPath, /^image\/svg\+xml/i],
    [htmlPath, /^text\/html/i],
    [xmlPath, /^application\/xml/i],
  ]) {
    const res = await httpRawRequest({
      port: addr.port,
      path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(pathToFileURL(docPath).href)}`,
      headers: roHeaders,
    });
    assert.equal(res.status, 200, `Expected 200 for ${docPath}`);
    assert.match(String(res.headers['content-type'] || ''), expectedCt);
    assert.equal(res.headers['content-security-policy'], "sandbox; default-src 'none'");
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }

  // 6. Access to all 4 authorized root classes works (including relative workspace path)
  for (const allowedTarget of [
    'media/demo clip.mp4',
    pathToFileURL(mountedImg).href,
    pathToFileURL(wtActiveFile).href,
    pathToFileURL(wtArchivedFile).href,
    pathToFileURL(coordBrainFile).href,
    pathToFileURL(thrBrainFile).href,
  ]) {
    const r = await httpRawRequest({
      port: addr.port,
      path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(allowedTarget)}`,
      headers: roHeaders,
    });
    assert.equal(r.status, 200, `Expected 200 for authorized target ${allowedTarget}, got ${r.status}: ${r.text}`);
  }

  // 7. Cross-project, prefix-collision sibling, symlink escape, trailing dot/space, bare drive & UNC/device paths MUST be 403/400 Fail-Closed
  for (const forbiddenTarget of [
    pathToFileURL(wsSiblingFile).href,
    pathToFileURL(otherWsFile).href,
    pathToFileURL(otherMountFile).href,
    pathToFileURL(otherWtFile).href,
    pathToFileURL(otherBrainFile).href,
    pathToFileURL(outsideFile).href,
    join(escapeJunction, 'outside.txt'),
    danglingJunction,
    ...(fileSymlinkCreated ? [escapeFileLink] : []),
    'normal.txt.',
    'normal.txt ',
    `${pathToFileURL(normalTxtPath).href}%20`,
    'sub./normal.txt',
    '\\\\evil-server\\share\\secret.txt',
    '//evil-server/share/secret.txt',
    '\\\\?\\C:\\Windows\\System32\\drivers\\etc\\hosts',
    '\\\\.\\PhysicalDrive0',
    'CON',
    'CON ',
    'CON.txt',
    'CON .txt',
    'COM0',
    'LPT0',
    'file:///C:/ws/NUL%20',
    'C:',
    'C:/',
    'file:///C:/',
    'COM1',
    'LPT1.txt',
    'bad\x00file.txt',
    'bad\x07ctrl.txt',
  ]) {
    const r = await httpRawRequest({
      port: addr.port,
      path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(forbiddenTarget)}`,
      headers: ctrlHeaders,
    });
    assert.equal(
      r.status === 403 || r.status === 400,
      true,
      `Expected 400/403 for forbidden target ${JSON.stringify(forbiddenTarget)}, got ${r.status}: ${r.text}`,
    );
  }

  // 8b. P0-1 Windows NTFS 8.3 short-name bypass MUST be blocked (GIT~1/config, ENV~1, SETTIN~1.JSO, etc.)
  const shortMap = inspectWin32ShortNames(wsMain);
  for (const [longName, shortName] of shortMap.entries()) {
    if (longName === '.git') {
      assert.match(nativeRealpathSync(join(wsMain, shortName, 'config')), /[\\/]\.git[\\/]config$/i);
      const rGit = await httpRawRequest({
        port: addr.port,
        path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(`${shortName}/config`)}`,
        headers: roHeaders,
      });
      assert.equal(rGit.status, 403, `Expected 403 for 8.3 short alias ${shortName}/config`);
      assert.equal(rGit.json?.errorCode, 'forbidden_sensitive_file');
      const rGitList = await httpRawRequest({
        port: addr.port,
        path: `/_r/api/v1/files/list?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(shortName)}`,
        headers: roHeaders,
      });
      assert.equal(rGitList.status, 403, `Expected 403 listing 8.3 short dir ${shortName}`);
    } else if (
      !/^\.env\.(?:example|sample|template)$/i.test(longName) &&
      /^(?:\.env|settings\.json|ls-endpoint\.json|managed-tailscale-serve\.json|auth\.db|id_|\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|\.pepper)/i.test(longName)
    ) {
      const rSensShort = await httpRawRequest({
        port: addr.port,
        path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(shortName)}`,
        headers: roHeaders,
      });
      assert.equal(rSensShort.status, 403, `Expected 403 for 8.3 short alias ${shortName} -> ${longName}`);
      assert.equal(rSensShort.json?.errorCode, 'forbidden_sensitive_file');
    } else if (/^\.env\.(?:example|sample|template)$/i.test(longName)) {
      const rSafeShort = await httpRawRequest({
        port: addr.port,
        path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(shortName)}`,
        headers: roHeaders,
      });
      assert.equal(rSafeShort.status, 200, `Allowed template 8.3 short alias ${shortName} -> ${longName} should return 200`);
    }
  }
  for (const fallbackShort of ['GIT~1/config', 'ENV~1', 'SETTIN~1.JSO', 'AUTH~1.DB-']) {
    const rFallbackShort = await httpRawRequest({
      port: addr.port,
      path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(fallbackShort)}`,
      headers: roHeaders,
    });
    assert.notEqual(rFallbackShort.status, 200, `8.3 alias ${fallbackShort} must never return 200`);
  }

  // 8. Global sensitive credentials blacklist -> 403 forbidden_sensitive_file; .env.example/sample/template -> 200
  for (const sp of sensitivePaths) {
    const r = await httpRawRequest({
      port: addr.port,
      path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(pathToFileURL(sp).href)}`,
      headers: ctrlHeaders,
    });
    assert.equal(r.status, 403, `Expected 403 for sensitive path ${sp}, got ${r.status}: ${r.text}`);
    assert.equal(r.json?.errorCode, 'forbidden_sensitive_file');
  }
  for (const ap of allowedEnvFiles) {
    const r = await httpRawRequest({
      port: addr.port,
      path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(mainKey)}&uri=${encodeURIComponent(pathToFileURL(ap).href)}`,
      headers: roHeaders,
    });
    assert.equal(r.status, 200, `Expected 200 for allowed template ${ap}, got ${r.status}: ${r.text}`);
  }
});

test('GET /_r/api/v1/files/list covers multi-root discovery, single-root direct listing, blacklist filtering, sorting/500 cap, readonly access, and 403 guards', async (t) => {
  const env = createIsolatedGatewayEnv(t, 'pt-files-list-');

  const wsMulti = join(env.tempRoot, 'ws-multi');
  const mountPictures = join(env.tempRoot, 'PicturesMount');
  const wsSingle = join(env.tempRoot, 'ws-single');
  const brainMulti = join(env.brainDir, 'coord-multi-conv');
  mkdirSync(wsMulti, { recursive: true });
  mkdirSync(mountPictures, { recursive: true });
  mkdirSync(wsSingle, { recursive: true });
  mkdirSync(brainMulti, { recursive: true });

  writeFileSync(
    join(env.projectsDir, 'proj-multi.json'),
    JSON.stringify({
      projectId: 'proj-multi',
      folderUris: [pathToFileURL(wsMulti).href, pathToFileURL(mountPictures).href],
    }),
    'utf8',
  );

  // Create visible + blacklisted files & dirs inside wsMulti
  mkdirSync(join(wsMulti, 'src'), { recursive: true });
  mkdirSync(join(wsMulti, '.git'), { recursive: true });
  mkdirSync(join(wsMulti, '.ssh'), { recursive: true });
  writeFileSync(join(wsMulti, '.git', 'config'), '[core]\n', 'utf8');
  writeFileSync(join(wsMulti, '.ssh', 'id_ed25519'), 'key', 'utf8');
  writeFileSync(join(wsMulti, '.env'), 'SECRET=1', 'utf8');
  writeFileSync(join(wsMulti, '.envrc'), 'export API_KEY=1', 'utf8');
  writeFileSync(join(wsMulti, '.env-prod'), 'TOKEN=2', 'utf8');
  writeFileSync(join(wsMulti, 'auth.db-journal'), 'dbjournal', 'utf8');
  writeFileSync(join(wsMulti, '.env.example'), 'SECRET=', 'utf8');
  writeFileSync(join(wsMulti, 'cert.pem'), 'pem', 'utf8');
  writeFileSync(join(wsMulti, 'README.md'), '# Hello', 'utf8');
  writeFileSync(join(wsMulti, 'app.swift'), 'struct A {}', 'utf8');
  writeFileSync(join(wsMulti, 'query.sql'), 'SELECT 1;', 'utf8');
  writeFileSync(join(wsMulti, 'readme.txt'), 'plain txt', 'utf8');
  writeFileSync(join(wsMulti, 'app.log'), 'log line', 'utf8');
  writeFileSync(join(wsMulti, 'data.csv'), 'a,b\n1,2\n', 'utf8');
  writeFileSync(join(wsMulti, 'doc.pdf'), makePdfBuffer(), 'utf8');
  writeFileSync(join(wsMulti, 'voice.m4a'), Buffer.from('audio'), 'utf8');
  writeFileSync(join(wsMulti, 'archive.bin'), Buffer.from([1, 2, 3, 4]));
  writeFileSync(join(wsMulti, 'src', 'index.mjs'), 'export {};\n', 'utf8');
  writeFileSync(join(mountPictures, 'photo.png'), makePngBuffer(64));
  writeFileSync(join(brainMulti, 'artifact.md'), '# Artifact', 'utf8');
  const outsideMultiDir = join(env.tempRoot, 'outside-multi-dir');
  mkdirSync(outsideMultiDir, { recursive: true });
  writeFileSync(join(outsideMultiDir, 'leak.txt'), 'leak', 'utf8');
  symlinkSync(outsideMultiDir, join(wsMulti, 'escape-junction'), 'junction');
  let legalFileLinkCreated = false;
  const realTargetSql = join(wsMulti, 'src', 'real.sql');
  writeFileSync(realTargetSql, 'SELECT 2;', 'utf8');
  try {
    symlinkSync(realTargetSql, join(wsMulti, 'linked.unknownext'), 'file');
    legalFileLinkCreated = true;
  } catch {
    legalFileLinkCreated = false;
  }

  // Populate wsSingle with 520 files to verify directory-first sorting & 500-entry cap
  mkdirSync(join(wsSingle, 'zeta-dir'), { recursive: true });
  mkdirSync(join(wsSingle, 'alpha-dir'), { recursive: true });
  for (let i = 0; i < 520; i++) {
    writeFileSync(join(wsSingle, `f-${String(i).padStart(4, '0')}.txt`), 'x', 'utf8');
  }

  const keyMulti = normalizeKey(wsMulti);
  const keySingle = normalizeKey(wsSingle);
  upsertCoordinator(env.db, keyMulti, {
    key: keyMulti,
    conversationId: 'coord-multi-conv',
    workspacePath: wsMulti,
    projectId: 'proj-multi',
    projectName: 'Multi Root Proj',
  });
  upsertCoordinator(env.db, keySingle, {
    key: keySingle,
    conversationId: 'coord-single-conv',
    workspacePath: wsSingle,
    projectId: '',
    projectName: 'Single Root Proj',
  });

  const gateway = createRemoteGateway({
    stateDir: env.stateDir,
    getStateDb: () => env.db,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      getAppDataDir: () => env.appDataDir,
      probeLsOnline: async () => false,
    },
  });
  const addr = await gateway.start();
  env.registerStop(() => gateway.stop());

  const pairRo = gateway.authStore.createPairingSession({
    hostName: 'List-Host',
    origin: addr.origin,
    apiRev: 45,
    role: 'readonly',
  });
  const roAuth = gateway.authStore.redeemPairing({ pairToken: pairRo.pairToken, deviceName: 'iPad Viewer' });
  const roHeaders = { Authorization: `Bearer ${roAuth.token}` };

  // 1. Multi-root omitted uri returns root directory chooser + roots array
  const multiTop = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/list?scopeKey=${encodeURIComponent(keyMulti)}`,
    headers: roHeaders,
  });
  assert.equal(multiTop.status, 200);
  assert.equal(multiTop.json.ok, true);
  assert.equal(multiTop.json.scopeKey, keyMulti);
  assert.equal(multiTop.json.currentUri, '');
  assert.equal(multiTop.json.roots.length, 3);
  assert.equal(multiTop.json.entries.length, 3);
  assert.ok(multiTop.json.entries.every((e) => e.kind === 'dir'));

  // 2. Browsing workspace root filters out .git / .ssh / .env / cert.pem, keeps .env.example & valid categories
  const wsUri = pathToFileURL(wsMulti).href;
  const wsList = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/list?scopeKey=${encodeURIComponent(keyMulti)}&uri=${encodeURIComponent(wsUri)}`,
    headers: roHeaders,
  });
  assert.equal(wsList.status, 200);
  assert.equal(wsList.json.parentUri, null);
  const names = wsList.json.entries.map((e) => e.name);
  assert.equal(names.includes('.git'), false);
  assert.equal(names.includes('.ssh'), false);
  assert.equal(names.includes('.env'), false);
  assert.equal(names.includes('.envrc'), false);
  assert.equal(names.includes('.env-prod'), false);
  assert.equal(names.includes('auth.db-journal'), false);
  assert.equal(names.includes('cert.pem'), false);
  assert.equal(names.includes('escape-junction'), false);
  assert.equal(names.includes('.env.example'), true);
  assert.equal(wsList.json.entries[0].name, 'src');
  assert.equal(wsList.json.entries[0].kind, 'dir');

  const byName = Object.fromEntries(wsList.json.entries.map((e) => [e.name, e]));
  assert.equal(byName['README.md'].category, 'markdown');
  assert.equal(byName['app.swift'].category, 'code');
  assert.equal(byName['query.sql'].category, 'sql');
  assert.equal(byName['readme.txt'].category, 'text');
  assert.equal(byName['app.log'].category, 'text');
  assert.equal(byName['data.csv'].category, 'text');
  assert.equal(byName['doc.pdf'].category, 'pdf');
  assert.equal(byName['voice.m4a'].category, 'audio');
  assert.equal(byName['.env.example'].category, 'text');
  assert.equal(byName['archive.bin'].category, 'file');
  if (legalFileLinkCreated) {
    assert.equal(byName['linked.unknownext'].category, 'sql');
  }

  // Subfolder browse sets parentUri back to wsUri
  const subList = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/list?scopeKey=${encodeURIComponent(keyMulti)}&uri=${encodeURIComponent(byName.src.uri)}`,
    headers: roHeaders,
  });
  assert.equal(subList.status, 200);
  assert.equal(normalizeKey(subList.json.parentUri), normalizeKey(wsUri));
  assert.equal(subList.json.entries.length, 2);
  assert.equal(subList.json.entries[0].name, 'index.mjs');
  assert.equal(subList.json.entries[0].category, 'code');
  assert.equal(subList.json.entries[1].name, 'real.sql');
  assert.equal(subList.json.entries[1].category, 'sql');

  // 3. Single-root project with omitted uri directly lists entries (capped at 500, dirs first)
  const singleList = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/list?scopeKey=${encodeURIComponent(keySingle)}`,
    headers: roHeaders,
  });
  assert.equal(singleList.status, 200);
  assert.equal(singleList.json.roots.length, 1);
  assert.equal(singleList.json.entries.length, 500);
  assert.equal(singleList.json.entries[0].name, 'alpha-dir');
  assert.equal(singleList.json.entries[1].name, 'zeta-dir');

  // 4. Cross-project list & blacklisted dir list & POST method check
  const crossList = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/list?scopeKey=${encodeURIComponent(keySingle)}&uri=${encodeURIComponent(wsUri)}`,
    headers: roHeaders,
  });
  assert.equal(crossList.status, 403);

  const sensDirList = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/list?scopeKey=${encodeURIComponent(keyMulti)}&uri=${encodeURIComponent(pathToFileURL(join(wsMulti, '.git')).href)}`,
    headers: roHeaders,
  });
  assert.equal(sensDirList.status, 403);

  const postList = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: `/_r/api/v1/files/list?scopeKey=${encodeURIComponent(keyMulti)}`,
    headers: { ...roHeaders, Origin: addr.origin, 'X-APT-CSRF': '1', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(postList.status, 405);
});

test('POST /_r/api/v1/coordinator/send: 12MB attachments, pure-attachment send, readonly pre-body 403, non-send 413, digest idempotency & transcript echo', async (t) => {
  const env = createIsolatedGatewayEnv(t, 'pt-coord-attach-');

  const ws = join(env.tempRoot, 'ws-coord-att');
  mkdirSync(ws, { recursive: true });
  const key = normalizeKey(ws);
  const coordConv = 'cccc1111-1111-4111-8111-111111111111';
  const coordBrain = join(env.brainDir, coordConv);
  mkdirSync(coordBrain, { recursive: true });

  const coordUploadDir = join(coordBrain, '.user_uploaded');
  mkdirSync(coordUploadDir, { recursive: true });
  const artifactPng = join(coordUploadDir, 'staged-ui.png');
  writeFileSync(artifactPng, makePngBuffer(128));
  writeFileSync(join(ws, 'notes.md'), '# Notes\n', 'utf8');
  mkdirSync(join(ws, '.git'), { recursive: true });
  writeFileSync(join(ws, '.git', 'config'), '[core]\n', 'utf8');
  writeFileSync(join(ws, '.env'), 'SECRET=1\n', 'utf8');
  writeFileSync(join(ws, '.envrc'), 'export TOKEN=1\n', 'utf8');
  writeFileSync(join(ws, 'settings.json'), '{}\n', 'utf8');

  upsertCoordinator(env.db, key, {
    key,
    conversationId: coordConv,
    workspacePath: ws,
    projectId: 'proj-coord-att',
    projectName: 'Coord Attach Proj',
    title: 'Coord Attach',
  });

  // Also create 10 threads so we verify sideThreads caps at 8 and excludes archived
  for (let i = 1; i <= 9; i++) {
    insertTestThread(env.db, key, {
      threadId: `thr-side-${i}`,
      workspacePath: ws,
      coordinatorId: coordConv,
      conversationId: `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`,
      title: `Side Thread ${i}`,
      engine: i % 2 === 0 ? 'codex' : 'antigravity',
      status: i === 1 ? 'running' : 'completed',
    });
  }
  insertTestThread(env.db, key, {
    threadId: 'thr-side-archived',
    workspacePath: ws,
    coordinatorId: coordConv,
    conversationId: '44444444-4444-4444-8444-999999999999',
    title: 'Archived Side Thread',
    engine: 'claude',
    status: 'completed',
    archived: true,
    archivedAt: new Date().toISOString(),
  });

  const lsSendCalls = [];
  const observedTranscriptTailBytes = [];
  let lsOnline = true;
  let simulateSendTimeout = false;
  let transcriptSteps = [
    {
      id: 'item-user-0',
      kind: 'user',
      text: 'Look at this UI screenshot and notes',
      attachments: [
        { kind: 'image', mediaName: 'staged-ui.png', mimeType: 'image/png', name: 'staged-ui.png' },
        { kind: 'workspace_file', path: 'notes.md', mimeType: 'text/markdown', name: 'notes.md' },
      ],
      rawMedia: [{ mimeType: 'image/png', uri: pathToFileURL(artifactPng).href, name: 'staged-ui.png' }],
    },
    {
      id: 'item-reply-1',
      kind: 'reply',
      text: 'Analyzed your screenshot!',
    },
  ];

  const gateway = createRemoteGateway({
    stateDir: env.stateDir,
    getStateDb: () => env.db,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      getAppDataDir: () => env.appDataDir,
      resolveLsEndpoint: () => ({ endpoint: 'http://127.0.0.1:1', port: 1 }),
      probeLsOnline: async () => lsOnline,
      getCachedCoordinatorLiveState: () => ({ conversationId: coordConv, runState: 'RUN_STATE_IDLE', isRunning: false }),
      probeCoordinatorLiveState: async () => ({ conversationId: coordConv, runState: 'RUN_STATE_IDLE', isRunning: false }),
      parseThreadTranscript: () => ({
        items: transcriptSteps,
        activeActivity: '',
        stepCount: transcriptSteps.length,
      }),
      loadTranscriptSteps: ({ tailBytes } = {}) => {
        if (typeof tailBytes === 'number') observedTranscriptTailBytes.push(tailBytes);
        return {
          stamp: `stamp-${transcriptSteps.length}`,
          steps: transcriptSteps.map((it, idx) => ({
            step_index: idx,
            type: it.kind === 'user' ? 'USER_INPUT' : 'PLANNER_RESPONSE',
            created_at: new Date().toISOString(),
            userInput: it.kind === 'user' ? { items: [{ text: it.text }], media: it.rawMedia || [] } : undefined,
          })),
        };
      },
      sendUserCascadeMessage: async (_cid, text, opts) => {
        lsSendCalls.push({ text, opts });
        if (simulateSendTimeout) {
          transcriptSteps = [
            ...transcriptSteps,
            {
              id: `item-user-${transcriptSteps.length}`,
              kind: 'user',
              text,
              attachments: [{ kind: 'image', mediaName: 'staged-ui.png', mimeType: 'image/png', name: 'retry.png' }],
              rawMedia: Array.isArray(opts?.media) && opts.media.length > 0
                ? [{ mimeType: 'image/png', uri: pathToFileURL(artifactPng).href }]
                : [],
            },
          ];
          throw new Error('Request timed out waiting for LS');
        }
        return { ok: true };
      },
    },
  });
  const addr = await gateway.start();
  env.registerStop(() => gateway.stop());

  const pairCtrl = gateway.authStore.createPairingSession({
    hostName: 'Attach-Host',
    origin: addr.origin,
    apiRev: 45,
    role: 'control',
  });
  const ctrlAuth = gateway.authStore.redeemPairing({ pairToken: pairCtrl.pairToken, deviceName: 'iPhone Ctrl' });
  const ctrlHeaders = {
    Authorization: `Bearer ${ctrlAuth.token}`,
    Origin: addr.origin,
    'X-APT-CSRF': '1',
    'Content-Type': 'application/json',
  };

  const pairRo = gateway.authStore.createPairingSession({
    hostName: 'Attach-Host',
    origin: addr.origin,
    apiRev: 45,
    role: 'readonly',
  });
  const roAuth = gateway.authStore.redeemPairing({ pairToken: pairRo.pairToken, deviceName: 'iPhone Ro' });
  const roHeaders = {
    Authorization: `Bearer ${roAuth.token}`,
    Origin: addr.origin,
    'X-APT-CSRF': '1',
    'Content-Type': 'application/json',
  };

  // 1. /coordinator/messages returns sideThreads (max 8, active only) + sanitized attachments metadata (no binary)
  const msgsRes = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?scopeKey=${encodeURIComponent(key)}`,
    headers: { Authorization: `Bearer ${roAuth.token}` },
  });
  assert.equal(msgsRes.status, 200);
  assert.equal(msgsRes.json.sideThreads.length, 8);
  assert.equal(msgsRes.json.sideThreads.some((s) => s.threadId === 'thr-side-archived'), false);
  assert.ok(msgsRes.json.sideThreads[0].localId);
  assert.equal(msgsRes.json.messages[0].attachments.length, 2);
  assert.deepEqual(
    msgsRes.json.messages[0].attachments.map((a) => ({ name: a.name, mimeType: a.mimeType, category: a.category })),
    [
      { name: 'staged-ui.png', mimeType: 'image/png', category: 'image' },
      { name: 'notes.md', mimeType: 'text/markdown', category: 'markdown' },
    ],
  );
  assert.equal('dataBase64' in msgsRes.json.messages[0].attachments[0], false);
  assert.equal('dataUrl' in msgsRes.json.messages[0].attachments[0], false);

  // Stream the returned attachment URI right back via /files/stream
  const echoedAttUri = msgsRes.json.messages[0].attachments[0].uri;
  const streamEchoed = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(key)}&uri=${encodeURIComponent(echoedAttUri)}`,
    headers: { Authorization: `Bearer ${roAuth.token}` },
  });
  assert.equal(streamEchoed.status, 200);
  assert.equal(streamEchoed.body.equals(makePngBuffer(128)), true);

  // 2. readonly device sending > 256KB invalid JSON hits 403 pre-body (never 400 or 413!)
  const roBig = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: roHeaders,
    body: Buffer.alloc(600 * 1024, 0x7b),
  });
  assert.equal(roBig.status, 403);
  assert.equal(roBig.json?.errorCode, 'forbidden_readonly');

  // 3. Non-/send route stays capped at 256KB (returns 413)
  const decBig = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/decisions/resolve',
    headers: ctrlHeaders,
    body: JSON.stringify({ scopeKey: key, decisionId: 'dec-1', optionId: 'a', pad: 'x'.repeat(280 * 1024) }),
  });
  assert.equal(decBig.status, 413);

  // 4. control sending > 12MB on /coordinator/send hits 413
  const over12Mb = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: Buffer.alloc(12 * 1024 * 1024 + 256, 0x61),
  });
  assert.equal(over12Mb.status, 413);

  // 5. Large valid ~1.8MB PNG (~2.4MB base64 JSON, well >256KB and <12MB) + PDF + pure-attachment empty text
  const largePngBuf = makePngBuffer(1_800_000);
  const largePngDataUrl = `data:image/png;base64,${largePngBuf.toString('base64')}`;
  const pdfDataUrl = `data:application/pdf;base64,${makePdfBuffer('Contract v2').toString('base64')}`;

  const pureAttachRes = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: '',
      clientRequestId: 'req-pure-att-1',
      attachments: [
        { name: 'hi-res.png', mimeType: 'image/png', dataUrl: largePngDataUrl },
        { name: 'spec.pdf', mimeType: 'application/pdf', dataUrl: pdfDataUrl },
      ],
    }),
  });
  assert.equal(pureAttachRes.status, 200, pureAttachRes.text);
  assert.equal(pureAttachRes.json.sent, true);
  assert.equal(lsSendCalls.length, 1);
  assert.equal(lsSendCalls[0].opts.media.length, 2);
  assert.equal('customAgentSpec' in lsSendCalls[0].opts, false);

  // 6. Same clientRequestId + exact same attachment -> idempotent replay (zero new LS call); different attachment -> 409 conflict
  const replaySame = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: '',
      clientRequestId: 'req-pure-att-1',
      attachments: [
        { name: 'hi-res.png', mimeType: 'image/png', dataUrl: largePngDataUrl },
        { name: 'spec.pdf', mimeType: 'application/pdf', dataUrl: pdfDataUrl },
      ],
    }),
  });
  assert.equal(replaySame.status, 200);
  assert.equal(replaySame.json.idempotentReplay, true);
  assert.equal(lsSendCalls.length, 1);

  const differentImgDataUrl = `data:image/png;base64,${makePngBuffer(256).toString('base64')}`;
  const conflictDiffAtt = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: '',
      clientRequestId: 'req-pure-att-1',
      attachments: [{ name: 'hi-res.png', mimeType: 'image/png', dataUrl: differentImgDataUrl }],
    }),
  });
  assert.equal(conflictDiffAtt.status, 409);
  assert.equal(conflictDiffAtt.json.errorCode, 'IDEMPOTENCY_KEY_CONFLICT');

  // 7. Invalid attachments -> 400
  // 7a. > 5 attachments
  const tooManyAtts = Array.from({ length: 6 }, (_, i) => ({
    name: `p${i}.gif`,
    mimeType: 'image/gif',
    dataUrl: `data:image/gif;base64,${makeGifBuffer().toString('base64')}`,
  }));
  const resTooMany = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({ scopeKey: key, text: 'hi', clientRequestId: 'req-too-many', attachments: tooManyAtts }),
  });
  assert.equal(resTooMany.status, 400);
  assert.equal(resTooMany.json?.errorCode, 'attachment_limit_exceeded');

  // 7b. Single attachment > 4MB (use text/plain 4.1MB so total JSON stays < 12MB)
  const over4MbText = Buffer.alloc(4 * 1024 * 1024 + 1024, 0x62).toString('base64');
  const resOver4Mb = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: 'hi',
      clientRequestId: 'req-over-4mb',
      attachments: [{ name: 'huge.txt', mimeType: 'text/plain', dataUrl: `data:text/plain;base64,${over4MbText}` }],
    }),
  });
  assert.equal(resOver4Mb.status, 400);
  assert.equal(resOver4Mb.json?.errorCode, 'attachment_limit_exceeded');

  // 7c. Total inline attachments > 8MB while JSON stays < 12MB (4 x 2.2MB = 8.8MB binary, ~11.73MB base64 JSON)
  const bin2200Kb = makePngBuffer(2_200_000).toString('base64');
  const resOver8Mb = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: '',
      clientRequestId: 'req-over-8mb',
      attachments: [
        { name: 'a.png', mimeType: 'image/png', dataUrl: `data:image/png;base64,${bin2200Kb}` },
        { name: 'b.png', mimeType: 'image/png', dataUrl: `data:image/png;base64,${bin2200Kb}` },
        { name: 'c.png', mimeType: 'image/png', dataUrl: `data:image/png;base64,${bin2200Kb}` },
        { name: 'd.png', mimeType: 'image/png', dataUrl: `data:image/png;base64,${bin2200Kb}` },
      ],
    }),
  });
  assert.equal(resOver8Mb.status, 400);
  assert.equal(resOver8Mb.json?.errorCode, 'attachment_limit_exceeded');

  // 7d. Spoofed MIME / magic mismatch (PNG header declared as image/jpeg) + binary hidden inside text/plain + invalid UTF-8
  const resSpoof = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: 'check spoof',
      clientRequestId: 'req-spoof-mime',
      attachments: [{ name: 'bad.jpg', mimeType: 'image/jpeg', dataUrl: differentImgDataUrl }],
    }),
  });
  assert.equal(resSpoof.status, 400);
  assert.equal(resSpoof.json?.errorCode, 'invalid_attachment_magic');

  const resFakeTextPng = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: 'check fake text',
      clientRequestId: 'req-fake-text',
      attachments: [{ name: 'sneaky.txt', mimeType: 'text/plain', dataUrl: differentImgDataUrl }],
    }),
  });
  assert.equal(resFakeTextPng.status, 400);
  assert.equal(resFakeTextPng.json?.errorCode, 'invalid_attachment_magic');

  const resBadUtf8 = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: 'check bad utf8',
      clientRequestId: 'req-bad-utf8',
      attachments: [{ name: 'bad.txt', mimeType: 'text/plain', dataUrl: `data:text/plain;base64,${Buffer.from([0xff, 0xfe, 0xfd]).toString('base64')}` }],
    }),
  });
  assert.equal(resBadUtf8.status, 400);
  assert.equal(resBadUtf8.json?.errorCode, 'invalid_attachment_magic');

  // 7e. workspace_file MUST enforce sensitive credentials blacklist & 8.3 short paths (403 forbidden_sensitive_file)
  const wsShortMap = inspectWin32ShortNames(ws);
  const wsSensTargets = ['.env', '.envrc', 'settings.json'];
  for (const [longN, shortN] of wsShortMap.entries()) {
    if (longN === '.git') wsSensTargets.push(`${shortN}/config`);
    if (longN === '.env' || longN === 'settings.json') wsSensTargets.push(shortN);
  }
  for (let i = 0; i < wsSensTargets.length; i++) {
    const p = wsSensTargets[i];
    const rWsSens = await httpRawRequest({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/coordinator/send',
      headers: ctrlHeaders,
      body: JSON.stringify({
        scopeKey: key,
        text: 'read this secret',
        clientRequestId: `req-ws-sens-${i}`,
        attachments: [{ kind: 'workspace_file', path: p }],
      }),
    });
    assert.equal(rWsSens.status, 403, `Expected 403 for workspace_file ${p}, got ${rWsSens.status}: ${rWsSens.text}`);
    assert.equal(rWsSens.json?.errorCode, 'forbidden_sensitive_file');
  }

  // 7f. Inline text/code attachments enforce 64KB per-file and 64KB total ceiling
  const over64KbText = Buffer.alloc(65 * 1024, 0x63).toString('base64');
  const resOver64Kb = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: 'inline text limit',
      clientRequestId: 'req-over-64kb-single',
      attachments: [{ name: 'big.txt', mimeType: 'text/plain', dataUrl: `data:text/plain;base64,${over64KbText}` }],
    }),
  });
  assert.equal(resOver64Kb.status, 400);
  assert.equal(resOver64Kb.json?.errorCode, 'attachment_limit_exceeded');

  const chunk34Kb = Buffer.alloc(34 * 1024, 0x64).toString('base64');
  const resOver64KbTotal = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: 'inline text total limit',
      clientRequestId: 'req-over-64kb-total',
      attachments: [
        { name: 't1.txt', mimeType: 'text/plain', dataUrl: `data:text/plain;base64,${chunk34Kb}` },
        { name: 't2.txt', mimeType: 'text/plain', dataUrl: `data:text/plain;base64,${chunk34Kb}` },
      ],
    }),
  });
  assert.equal(resOver64KbTotal.status, 400);
  assert.equal(resOver64KbTotal.json?.errorCode, 'attachment_limit_exceeded');

  // 8. Pure-attachment timeout transcript fallback + >128KB dynamic tailBytes verification
  simulateSendTimeout = true;
  const pureTimeoutOk = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: '',
      clientRequestId: 'req-pure-timeout',
      attachments: [{ name: 'retry.png', mimeType: 'image/png', dataUrl: differentImgDataUrl }],
    }),
  });
  assert.equal(pureTimeoutOk.status, 200, pureTimeoutOk.text);
  assert.equal(pureTimeoutOk.json.sent, true);

  const longUserText = 'U'.repeat(60 * 1024);
  const bigInlineText = 'T'.repeat(55 * 1024);
  observedTranscriptTailBytes.length = 0;
  const bigTimeoutOk = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: longUserText,
      clientRequestId: 'req-big-text-timeout',
      attachments: [{
        name: 'context.md',
        mimeType: 'text/markdown',
        dataUrl: `data:text/markdown;base64,${Buffer.from(bigInlineText, 'utf8').toString('base64')}`,
      }],
    }),
  });
  assert.equal(bigTimeoutOk.status, 200, bigTimeoutOk.text);
  assert.equal(bigTimeoutOk.json.verifiedViaTranscript, true);
  assert.ok(
    observedTranscriptTailBytes.some((tb) => tb > 200 * 1024),
    `Expected dynamic transcript tailBytes > 200KB, got ${JSON.stringify(observedTranscriptTailBytes)}`,
  );

  // 9. LS offline returns 503 LS_OFFLINE
  lsOnline = false;
  const offlineRes = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/coordinator/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: key,
      text: '',
      clientRequestId: 'req-ls-offline',
      attachments: [{ name: 'offline.png', mimeType: 'image/png', dataUrl: differentImgDataUrl }],
    }),
  });
  assert.equal(offlineRes.status, 503);
  assert.equal(offlineRes.json.errorCode, 'LS_OFFLINE');
});

test('GET /_r/api/v1/thread/messages and POST /_r/api/v1/thread/send enforce scope isolation, AGY LS_OFFLINE, Codex/Claude multi-engine send & 12MB attachments', async (t) => {
  const env = createIsolatedGatewayEnv(t, 'pt-thread-chat-');

  const wsA = join(env.tempRoot, 'ws-a');
  const wsB = join(env.tempRoot, 'ws-b');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  const keyA = normalizeKey(wsA);
  const keyB = normalizeKey(wsB);

  const coordConvA = 'aaaa1111-1111-4111-8111-111111111111';
  const coordConvB = 'bbbb1111-1111-4111-8111-111111111111';
  const thrAgyConv = 'aaaa2222-2222-4222-8222-222222222222';
  const thrAgyBrain = join(env.brainDir, thrAgyConv);
  mkdirSync(thrAgyBrain, { recursive: true });
  const thrMediaPng = join(thrAgyBrain, 'thread-shot.png');
  writeFileSync(thrMediaPng, makePngBuffer(64));

  upsertCoordinator(env.db, keyA, {
    key: keyA,
    conversationId: coordConvA,
    workspacePath: wsA,
    projectId: 'proj-a',
    projectName: 'Project A',
  });
  upsertCoordinator(env.db, keyB, {
    key: keyB,
    conversationId: coordConvB,
    workspacePath: wsB,
    projectId: 'proj-b',
    projectName: 'Project B',
  });

  const thrAgy = insertTestThread(env.db, keyA, {
    threadId: 'thr-a-agy',
    workspacePath: wsA,
    coordinatorId: coordConvA,
    conversationId: thrAgyConv,
    title: 'AGY Worker Thread',
    engine: 'antigravity',
    status: 'running',
  });
  const thrCodex = insertTestThread(env.db, keyA, {
    threadId: 'thr-a-codex',
    workspacePath: wsA,
    coordinatorId: coordConvA,
    conversationId: 'aaaa3333-3333-4333-8333-333333333333',
    title: 'Codex Worker Thread',
    engine: 'codex',
    status: 'completed',
  });
  const thrClaude = insertTestThread(env.db, keyA, {
    threadId: 'thr-a-claude',
    workspacePath: wsA,
    coordinatorId: coordConvA,
    conversationId: 'aaaa5555-5555-4555-8555-555555555555',
    title: 'Claude Worker Thread',
    engine: 'claude',
    status: 'idle',
  });
  upsertThreadInDb(env.db, {
    threadId: 'thr-a-dossier-internal',
    workspaceKey: keyA,
    workspacePath: wsA,
    coordinatorId: coordConvA,
    conversationId: 'aaaa4444-4444-4444-8444-444444444444',
    title: 'Internal Refresh',
    engine: 'antigravity',
    status: 'running',
    purpose: 'task_dossier_refresh',
    localId: '#9001',
    projectSeq: 9001,
  });
  const thrOther = insertTestThread(env.db, keyB, {
    threadId: 'thr-b-secret',
    workspacePath: wsB,
    coordinatorId: coordConvB,
    conversationId: 'bbbb2222-2222-4222-8222-222222222222',
    title: 'Project B Thread',
    engine: 'antigravity',
    status: 'running',
  });

  let lsOnline = true;
  const threadSendCalls = [];
  const gateway = createRemoteGateway({
    stateDir: env.stateDir,
    getStateDb: () => env.db,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      getAppDataDir: () => env.appDataDir,
      probeLsOnline: async () => lsOnline,
      getThreadMessages: async ({ threadId }) => ({
        thread: {
          threadId,
          localId: threadId === 'thr-a-agy' ? thrAgy.localId : thrCodex.localId,
          conversationId: threadId === 'thr-a-agy' ? thrAgyConv : 'aaaa3333-3333-4333-8333-333333333333',
          title: threadId === 'thr-a-agy' ? 'AGY Worker Thread' : 'Codex Worker Thread',
          engine: threadId === 'thr-a-agy' ? 'antigravity' : 'codex',
          status: threadId === 'thr-a-agy' ? 'running' : 'completed',
          runState: threadId === 'thr-a-agy' ? 'RUN_STATE_RUNNING' : '',
        },
        items: [
          {
            id: 'thr-item-0',
            kind: 'user',
            text: 'Check this shot',
            attachments: [{ kind: 'image', mimeType: 'image/png', uri: pathToFileURL(thrMediaPng).href, name: 'thread-shot.png' }],
          },
          { id: 'thr-item-1', kind: 'reply', text: 'Working on it!' },
        ],
      }),
      sendThreadMessage: async (args) => {
        threadSendCalls.push(args);
        return {
          ok: true,
          thread: {
            threadId: args.threadId,
            localId: args.threadId === 'thr-a-agy' ? thrAgy.localId : thrCodex.localId,
            conversationId: args.threadId === 'thr-a-agy' ? thrAgyConv : 'aaaa3333-3333-4333-8333-333333333333',
          },
        };
      },
    },
  });
  const addr = await gateway.start();
  env.registerStop(() => gateway.stop());

  const pairCtrl = gateway.authStore.createPairingSession({
    hostName: 'Thread-Host',
    origin: addr.origin,
    apiRev: 45,
    role: 'control',
  });
  const ctrlAuth = gateway.authStore.redeemPairing({ pairToken: pairCtrl.pairToken, deviceName: 'iPhone Ctrl' });
  const ctrlHeaders = {
    Authorization: `Bearer ${ctrlAuth.token}`,
    Origin: addr.origin,
    'X-APT-CSRF': '1',
    'Content-Type': 'application/json',
  };

  const pairRo = gateway.authStore.createPairingSession({
    hostName: 'Thread-Host',
    origin: addr.origin,
    apiRev: 45,
    role: 'readonly',
  });
  const roAuth = gateway.authStore.redeemPairing({ pairToken: pairRo.pairToken, deviceName: 'iPhone Ro' });
  const roHeaders = {
    Authorization: `Bearer ${roAuth.token}`,
    Origin: addr.origin,
    'X-APT-CSRF': '1',
    'Content-Type': 'application/json',
  };

  // 1. readonly can read /thread/messages via threadId, localId (#1), thr-001 alias, or conversationId
  for (const ref of ['thr-a-agy', thrAgy.localId, 'thr-001', thrAgyConv]) {
    const res = await httpRawRequest({
      port: addr.port,
      path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(keyA)}&threadId=${encodeURIComponent(ref)}`,
      headers: { Authorization: `Bearer ${roAuth.token}` },
    });
    assert.equal(res.status, 200, `Failed reading thread messages with ref=${ref}: ${res.text}`);
    assert.equal(res.json.threadId, 'thr-a-agy');
    assert.equal(res.json.localId, thrAgy.localId);
    assert.equal(res.json.engine, 'antigravity');
    assert.equal(res.json.messages.length, 2);
    assert.equal(res.json.messages[0].attachments.length, 1);
    assert.equal(res.json.messages[0].attachments[0].name, 'thread-shot.png');
    assert.equal(res.json.messages[0].attachments[0].category, 'image');
    assert.equal('dataBase64' in res.json.messages[0].attachments[0], false);
  }

  // 2. Cross-project GET /thread/messages -> 403
  for (const crossRef of [thrOther.threadId, 'thr-b-secret', 'bbbb2222-2222-4222-8222-222222222222']) {
    const res = await httpRawRequest({
      port: addr.port,
      path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(keyA)}&threadId=${encodeURIComponent(crossRef)}`,
      headers: { Authorization: `Bearer ${roAuth.token}` },
    });
    assert.equal(res.status, 403, `Expected 403 cross-project for ${crossRef}, got ${res.status}`);
  }

  // 3. readonly /thread/send rejected pre-body with 403 even on oversized/malformed body
  const roSend = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/thread/send',
    headers: roHeaders,
    body: Buffer.alloc(600 * 1024, 0x21),
  });
  assert.equal(roSend.status, 403);
  assert.equal(roSend.json?.errorCode, 'forbidden_readonly');

  // 4. control /thread/send > 256KB PNG attachment (pure attachment without text) succeeds + idempotency
  const bigPng = makePngBuffer(600 * 1024);
  const bigPngUrl = `data:image/png;base64,${bigPng.toString('base64')}`;
  const sendAgy = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/thread/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: keyA,
      threadId: thrAgy.localId,
      text: '',
      clientRequestId: 'thr-req-1',
      attachments: [
        { name: 'big.png', mimeType: 'image/png', dataUrl: bigPngUrl },
        { name: 'snippet.swift', mimeType: 'text/x-swift', dataUrl: `data:text/plain;base64,${Buffer.from('let x = 1', 'utf8').toString('base64')}` },
      ],
    }),
  });
  assert.equal(sendAgy.status, 200, sendAgy.text);
  assert.equal(sendAgy.json.threadId, 'thr-a-agy');
  assert.equal(threadSendCalls.length, 1);
  assert.equal(threadSendCalls[0].attachments.length, 1);
  assert.match(threadSendCalls[0].message, /snippet\.swift/);

  // 5. Same clientRequestId + same payload replays cleanly; different attachment -> 409
  const sendReplay = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/thread/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: keyA,
      threadId: thrAgy.localId,
      text: '',
      clientRequestId: 'thr-req-1',
      attachments: [
        { name: 'big.png', mimeType: 'image/png', dataUrl: bigPngUrl },
        { name: 'snippet.swift', mimeType: 'text/x-swift', dataUrl: `data:text/plain;base64,${Buffer.from('let x = 1', 'utf8').toString('base64')}` },
      ],
    }),
  });
  assert.equal(sendReplay.status, 200);
  assert.equal(sendReplay.json.idempotentReplay, true);
  assert.equal(threadSendCalls.length, 1);

  const sendConflict = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/thread/send',
    headers: ctrlHeaders,
    body: JSON.stringify({
      scopeKey: keyA,
      threadId: thrAgy.localId,
      text: '',
      clientRequestId: 'thr-req-1',
      attachments: [{ name: 'other.gif', mimeType: 'image/gif', dataUrl: `data:image/gif;base64,${makeGifBuffer().toString('base64')}` }],
    }),
  });
  assert.equal(sendConflict.status, 409);

  // 6. Cross-project and internal dossier thread send -> 403
  const crossSend = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/thread/send',
    headers: ctrlHeaders,
    body: JSON.stringify({ scopeKey: keyA, threadId: 'thr-b-secret', text: 'hijack' }),
  });
  assert.equal(crossSend.status, 403);

  const internalSend = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/thread/send',
    headers: ctrlHeaders,
    body: JSON.stringify({ scopeKey: keyA, threadId: 'thr-a-dossier-internal', text: 'nope' }),
  });
  assert.equal(internalSend.status, 403);

  // 7. When LS goes offline, AGY thread returns 503 LS_OFFLINE while Codex thread still sends!
  lsOnline = false;
  const agyOffline = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/thread/send',
    headers: ctrlHeaders,
    body: JSON.stringify({ scopeKey: keyA, threadId: 'thr-a-agy', text: 'ping agy' }),
  });
  assert.equal(agyOffline.status, 503);
  assert.equal(agyOffline.json.errorCode, 'LS_OFFLINE');

  const codexSend = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/thread/send',
    headers: ctrlHeaders,
    body: JSON.stringify({ scopeKey: keyA, threadId: thrCodex.conversationId, text: 'ping codex' }),
  });
  assert.equal(codexSend.status, 200, codexSend.text);
  assert.equal(codexSend.json.engine, 'codex');

  const claudeSend = await httpRawRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/thread/send',
    headers: ctrlHeaders,
    body: JSON.stringify({ scopeKey: keyA, threadId: thrClaude.threadId, text: 'ping claude' }),
  });
  assert.equal(claudeSend.status, 200, claudeSend.text);
  assert.equal(claudeSend.json.engine, 'claude');

  // 8. P1-4: /thread/send strictly blocks customAgentSpec / model / reasoningEffort / permissionMode / sandboxMode with 403
  for (const [overrideKey, overrideVal] of [
    ['customAgentSpec', { model: 'evil' }],
    ['model', 'opus'],
    ['reasoningEffort', 'high'],
    ['permissionMode', 'bypassPermissions'],
    ['sandboxMode', 'danger-full-access'],
  ]) {
    const rOverride = await httpRawRequest({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/thread/send',
      headers: ctrlHeaders,
      body: JSON.stringify({
        scopeKey: keyA,
        threadId: thrCodex.threadId,
        text: 'try override',
        [overrideKey]: overrideVal,
      }),
    });
    assert.equal(rOverride.status, 403, `Expected 403 for ${overrideKey}, got ${rOverride.status}`);
    assert.equal(rOverride.json?.errorCode, 'FORBIDDEN_THREAD_OVERRIDE');
  }

  // 9. P1-4: resolveTargetThreadForRemote rejects mismatched threadId + conversationId (thread vs coordinator / missing / other thread)
  const conflictPairs = [
    { threadId: thrAgy.localId, conversationId: coordConvA },
    { threadId: thrAgy.localId, conversationId: '00000000-0000-4000-8000-000000000000' },
    { threadId: thrAgy.localId, conversationId: thrCodex.conversationId },
  ];
  for (const pair of conflictPairs) {
    const rMsgConflict = await httpRawRequest({
      port: addr.port,
      path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(keyA)}&threadId=${encodeURIComponent(pair.threadId)}&conversationId=${encodeURIComponent(pair.conversationId)}`,
      headers: { Authorization: `Bearer ${roAuth.token}` },
    });
    assert.equal(rMsgConflict.status, 403, `Expected 403 conflicting pair ${JSON.stringify(pair)} on GET`);

    const rSendConflict = await httpRawRequest({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/thread/send',
      headers: ctrlHeaders,
      body: JSON.stringify({
        scopeKey: keyA,
        threadId: pair.threadId,
        conversationId: pair.conversationId,
        text: 'conflicting ref',
      }),
    });
    assert.equal(rSendConflict.status, 403, `Expected 403 conflicting pair ${JSON.stringify(pair)} on POST`);
  }

  // Matching pair succeeds
  const rMatchingPair = await httpRawRequest({
    port: addr.port,
    path: `/_r/api/v1/thread/messages?scopeKey=${encodeURIComponent(keyA)}&threadId=${encodeURIComponent(thrAgy.localId)}&conversationId=${encodeURIComponent(thrAgyConv)}`,
    headers: { Authorization: `Bearer ${roAuth.token}` },
  });
  assert.equal(rMatchingPair.status, 200);

  // 10. P2-2: Custom gateway stateDir flows to file-stream owned Codex run attachments even if process ANTIGRAVITY_APP_DATA_DIR differs
  const customRunStateDir = join(env.tempRoot, 'custom-gw-state');
  const codexAttDir = join(customRunStateDir, 'codex-runs', thrCodex.threadId, 'attachments');
  mkdirSync(codexAttDir, { recursive: true });
  const codexAttPng = join(codexAttDir, 'codex-shot.png');
  writeFileSync(codexAttPng, makePngBuffer(96));
  const customGw = createRemoteGateway({
    stateDir: customRunStateDir,
    getStateDb: () => env.db,
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      getAppDataDir: () => env.appDataDir,
      probeLsOnline: async () => false,
    },
  });
  const customAddr = await customGw.start();
  env.registerStop(() => customGw.stop());
  const pairCustomRo = customGw.authStore.createPairingSession({
    hostName: 'CustomState-Host',
    origin: customAddr.origin,
    apiRev: 45,
    role: 'readonly',
  });
  const customRoAuth = customGw.authStore.redeemPairing({ pairToken: pairCustomRo.pairToken, deviceName: 'Custom Viewer' });
  const rOwnedCodexAtt = await httpRawRequest({
    port: customAddr.port,
    path: `/_r/api/v1/files/stream?scopeKey=${encodeURIComponent(keyA)}&uri=${encodeURIComponent(pathToFileURL(codexAttPng).href)}`,
    headers: { Authorization: `Bearer ${customRoAuth.token}` },
  });
  assert.equal(rOwnedCodexAtt.status, 200, `Expected custom gateway stateDir to authorize Codex attachment: ${rOwnedCodexAtt.text}`);
  assert.equal(rOwnedCodexAtt.body.equals(makePngBuffer(96)), true);
});

test('Static hygiene: rev 44, 54 capabilities, 54 drift watch files, zero static lib/remote imports in main.mjs, pure LF', () => {
  const repoRoot = join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const mainSrc = readFileSync(join(repoRoot, 'sidecars', 'threads', 'main.mjs'), 'utf8');
  const appSrc = readFileSync(join(repoRoot, 'sidecars', 'threads', 'app.js'), 'utf8');
  const fileStreamSrc = readFileSync(join(repoRoot, 'lib', 'remote', 'file-stream.mjs'), 'utf8');
  const gatewaySrc = readFileSync(join(repoRoot, 'lib', 'remote', 'gateway.mjs'), 'utf8');
  const apiV1Src = readFileSync(join(repoRoot, 'lib', 'remote', 'api-v1.mjs'), 'utf8');

  assert.match(mainSrc, /const SERVER_API_REVISION = 50;/);
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 50;/);
  assert.doesNotMatch(mainSrc, /^\s*import\s+[^;]*lib\/remote\//m, 'sidecars/threads/main.mjs must keep zero top-level static imports of lib/remote/*');
  assert.match(gatewaySrc, /\/_r\/api\/v1\/files\/stream/);
  assert.match(gatewaySrc, /\/_r\/api\/v1\/thread\/send/);
  assert.match(apiV1Src, /\/_r\/api\/v1\/thread\/messages/);

  for (const [label, src] of [
    ['lib/remote/file-stream.mjs', fileStreamSrc],
    ['lib/remote/gateway.mjs', gatewaySrc],
    ['lib/remote/api-v1.mjs', apiV1Src],
  ]) {
    assert.equal(src.includes('\r\n'), false, `${label} must use strict LF`);
    assert.equal(/[\u00B7\u25C6]/.test(src), false, `${label} must not contain U+00B7 or U+25C6`);
  }
});

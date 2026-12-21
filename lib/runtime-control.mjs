import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  assertPinnedPath,
  atomicWriteJson,
  defaultIsProcessAlive,
  readRegularJsonSync,
} from './atomic-fs.mjs';

const DESCRIPTOR_PREFIX = 'sidecar-';
const DESCRIPTOR_SUFFIX = '.json';
const DEFAULT_STOP_SOFT_TIMEOUT_MS = 4_000;
const DEFAULT_EXIT_WAIT_MS = 2_500;
const DEFAULT_HEALTH_TIMEOUT_MS = 25_000;
const DEFAULT_HEALTH_POLL_MS = 250;

function sleepAsync(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(1, Number(ms) || 1));
  });
}

export function normalizePluginRootPath(pluginRoot) {
  if (typeof pluginRoot !== 'string' || !pluginRoot.trim()) return '';
  let resolved;
  try {
    resolved = fs.realpathSync(pluginRoot);
  } catch {
    resolved = path.resolve(pluginRoot);
  }
  const normalized = path.resolve(resolved).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function constantTimeTokenEquals(headerValue, expectedToken) {
  if (typeof headerValue !== 'string' || typeof expectedToken !== 'string' || !expectedToken) {
    return false;
  }
  const match = headerValue.match(/^\s*Bearer\s+(\S+)\s*$/i);
  if (!match) return false;
  const supplied = match[1];
  const digestSupplied = crypto.createHash('sha256').update(supplied, 'utf8').digest();
  const digestExpected = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  if (digestSupplied.length !== digestExpected.length) return false;
  return crypto.timingSafeEqual(digestSupplied, digestExpected) && supplied.length === expectedToken.length;
}

function sendJson(res, statusCode, payload) {
  if (res.headersSent || res.writableEnded) return Promise.resolve();
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    'Cache-Control': 'no-store',
  });
  return new Promise((resolve) => {
    res.end(body, () => resolve());
  });
}

function tryUnlinkSafe(filePath) {
  if (!filePath) return false;
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function listSidecarDescriptors(runtimeDir, options = {}) {
  const isProcessAlive =
    typeof options.isProcessAlive === 'function' ? options.isProcessAlive : defaultIsProcessAlive;
  const pruneDead = options.pruneDead !== false;
  const absDir = path.resolve(runtimeDir);
  if (!fs.existsSync(absDir)) return [];

  let entries;
  try {
    const dirStat = fs.lstatSync(absDir, { bigint: true });
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results = [];
  for (const entry of entries) {
    if (!entry.name.startsWith(DESCRIPTOR_PREFIX) || !entry.name.endsWith(DESCRIPTOR_SUFFIX)) {
      continue;
    }
    const fullPath = path.join(absDir, entry.name);
    let readResult;
    try {
      readResult = readRegularJsonSync(fullPath, { maxBytes: 64 * 1024 });
    } catch {
      if (pruneDead) {
        try {
          const st = fs.lstatSync(fullPath);
          if (!st.isSymbolicLink() && Date.now() - st.mtimeMs > 5000) {
            tryUnlinkSafe(fullPath);
          }
        } catch {
          // ignore cleanup failures
        }
      }
      continue;
    }
    const data = readResult?.data;
    if (!data || typeof data !== 'object' || !Number.isInteger(Number(data.pid))) {
      continue;
    }
    const pid = Number(data.pid);
    if (!isProcessAlive(pid)) {
      if (pruneDead) tryUnlinkSafe(fullPath);
      continue;
    }
    results.push({
      ...data,
      pid,
      port: Number(data.port),
      pluginRootNorm: normalizePluginRootPath(data.pluginRootNorm || data.pluginRoot || ''),
      descriptorPath: fullPath,
    });
  }
  return results;
}

/**
 * Start a loopback-only runtime control plane bound to 127.0.0.1:0 with a
 * 48-hex Bearer token and atomic descriptor persistence.
 */
export async function serveSidecarControl(options = {}) {
  const {
    runtimeDir,
    version = '0.0.0',
    apiRevision = 0,
    bootToken = crypto.randomUUID(),
    startedFingerprint = null,
    pluginRoot = '',
    onStop = null,
    onAfterStop = null,
    checkHealth = null,
    stopSoftTimeoutMs = DEFAULT_STOP_SOFT_TIMEOUT_MS,
    isProcessAlive = defaultIsProcessAlive,
    token = crypto.randomBytes(24).toString('hex'),
    unref = false,
    logger = null,
  } = options;

  if (!runtimeDir || typeof runtimeDir !== 'string') {
    throw new Error('serveSidecarControl requires runtimeDir');
  }

  const absRuntimeDir = path.resolve(runtimeDir);
  const runtimeParentDir = path.dirname(absRuntimeDir);
  const pluginRootNorm = normalizePluginRootPath(options.pluginRootNorm || pluginRoot);
  if (fs.existsSync(absRuntimeDir)) {
    assertPinnedPath(absRuntimeDir, runtimeParentDir, { allowMissing: false, requireDirectory: true });
  } else {
    let existingAncestor = runtimeParentDir;
    while (existingAncestor && !fs.existsSync(existingAncestor)) {
      const next = path.dirname(existingAncestor);
      if (next === existingAncestor) break;
      existingAncestor = next;
    }
    assertPinnedPath(absRuntimeDir, existingAncestor, { allowMissing: true });
    fs.mkdirSync(absRuntimeDir, { recursive: true });
    assertPinnedPath(absRuntimeDir, runtimeParentDir, { requireDirectory: true });
  }
  listSidecarDescriptors(absRuntimeDir, { isProcessAlive, pruneDead: true });

  const sockets = new Set();
  let descriptorPath = '';
  let closed = false;
  let stopPromise = null;

  const closeServerAndSockets = async () => {
    if (closed) return;
    closed = true;
    tryUnlinkSafe(descriptorPath);
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore socket teardown errors
      }
    }
    sockets.clear();
    await new Promise((resolve) => {
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore on older runtimes
      }
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  };

  const executeStop = async () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      let timedOut = false;
      if (typeof onStop === 'function') {
        let timeoutHandle = null;
        const softTimeout = new Promise((resolve) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            logger?.warn?.(`[runtime-control] /stop onStop soft timeout after ${stopSoftTimeoutMs}ms`);
            resolve();
          }, Math.max(50, Number(stopSoftTimeoutMs) || DEFAULT_STOP_SOFT_TIMEOUT_MS));
          timeoutHandle.unref?.();
        });
        try {
          await Promise.race([Promise.resolve(onStop({ bootToken })), softTimeout]);
        } catch (err) {
          logger?.warn?.(`[runtime-control] /stop onStop failed: ${err?.message || err}`);
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
        }
      }
      return { timedOut };
    })();
    return stopPromise;
  };

  const server = http.createServer(async (req, res) => {
    if (!constantTimeTokenEquals(req.headers.authorization, token)) {
      await sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }

    let pathname = '/';
    try {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = parsed.pathname;
    } catch {
      await sendJson(res, 400, { ok: false, error: 'bad_request' });
      return;
    }

    const method = String(req.method || 'GET').toUpperCase();

    if (pathname === '/health') {
      if (method !== 'GET') {
        await sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
      }
      let extraHealth = { dbReady: true, healthy: true };
      if (typeof checkHealth === 'function') {
        try {
          const custom = await checkHealth();
          if (custom && typeof custom === 'object') {
            extraHealth = {
              dbReady: custom.dbReady !== false,
              healthy: custom.healthy !== false,
            };
          }
        } catch {
          extraHealth = { dbReady: false, healthy: false };
        }
      }
      await sendJson(res, 200, {
        ok: true,
        id: 'apt',
        pid: process.pid,
        version,
        apiRevision,
        bootToken,
        startedFingerprint,
        pluginRootNorm,
        dbReady: Boolean(extraHealth.dbReady),
        healthy: Boolean(extraHealth.healthy),
      });
      return;
    }

    if (pathname === '/stop') {
      if (method !== 'POST') {
        await sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
      }
      const stopResult = await executeStop();
      await sendJson(res, 200, {});
      tryUnlinkSafe(descriptorPath);
      await closeServerAndSockets();
      if (typeof onAfterStop === 'function') {
        try {
          await onAfterStop({ ...stopResult, bootToken, descriptorPath });
        } catch (err) {
          logger?.warn?.(`[runtime-control] onAfterStop error: ${err?.message || err}`);
        }
      }
      return;
    }

    await sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
  if (unref) {
    server.unref?.();
  }

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? Number(addr.port) : 0;
  const descriptorId = `${process.pid}-${crypto.randomUUID()}`;
  descriptorPath = path.join(absRuntimeDir, `${DESCRIPTOR_PREFIX}${descriptorId}${DESCRIPTOR_SUFFIX}`);

  try {
    await atomicWriteJson(
      descriptorPath,
      {
        id: 'apt',
        pid: process.pid,
        host: '127.0.0.1',
        port,
        token,
        version,
        apiRevision,
        bootToken,
        startedFingerprint,
        pluginRootNorm,
        createdAt: new Date().toISOString(),
      },
      { mode: 0o600, baseDir: absRuntimeDir }
    );
  } catch (err) {
    await closeServerAndSockets();
    throw err;
  }

  return {
    host: '127.0.0.1',
    port,
    token,
    bootToken,
    startedFingerprint,
    pluginRootNorm,
    descriptorPath,
    unlinkDescriptorSync: () => tryUnlinkSafe(descriptorPath),
    close: closeServerAndSockets,
  };
}

async function defaultHttpJsonRequest({ method = 'GET', port, pathName, token, timeoutMs = 3000 }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathName,
        method,
        agent: false,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          Connection: 'close',
        },
        timeout: Math.max(100, Number(timeoutMs) || 3000),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text.trim() ? JSON.parse(text) : {};
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text });
        });
      }
    );
    req.on('timeout', () => {
      if (settled) return;
      settled = true;
      req.destroy(new Error('runtime_control_http_timeout'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.end();
  });
}

/**
 * Send POST /stop to matching live sidecar control servers and wait up to 2500ms
 * for their PIDs to exit.
 */
export async function stopSidecarRuntimes(runtimeDir, options = {}) {
  const {
    pluginRootNorm = '',
    excludeBootTokens = [],
    waitExitMs = DEFAULT_EXIT_WAIT_MS,
    pollIntervalMs = 50,
    isProcessAlive = defaultIsProcessAlive,
    httpRequest = defaultHttpJsonRequest,
    now = () => Date.now(),
  } = options;

  const targetNorm = pluginRootNorm ? normalizePluginRootPath(pluginRootNorm) : '';
  const excludeSet = new Set(Array.isArray(excludeBootTokens) ? excludeBootTokens : []);
  const descriptors = listSidecarDescriptors(runtimeDir, { isProcessAlive, pruneDead: true });

  const targets = descriptors.filter((desc) => {
    if (excludeSet.has(desc.bootToken)) return false;
    if (targetNorm && desc.pluginRootNorm !== targetNorm) return false;
    return true;
  });

  const results = [];
  for (const desc of targets) {
    let stopStatus = 0;
    let stopError = null;
    try {
      const resp = await httpRequest({
        method: 'POST',
        port: desc.port,
        pathName: '/stop',
        token: desc.token,
        timeoutMs: 5_000,
      });
      stopStatus = resp.status;
    } catch (err) {
      stopError = err?.message || String(err);
    }

    const deadline = now() + Math.max(50, Number(waitExitMs) || DEFAULT_EXIT_WAIT_MS);
    let exitConfirmed = !isProcessAlive(desc.pid);
    while (!exitConfirmed && now() < deadline) {
      await sleepAsync(pollIntervalMs);
      exitConfirmed = !isProcessAlive(desc.pid);
    }

    if (exitConfirmed) {
      tryUnlinkSafe(desc.descriptorPath);
    }

    results.push({
      pid: desc.pid,
      port: desc.port,
      bootToken: desc.bootToken,
      stopStatus,
      exitConfirmed,
      error: stopError,
    });
  }

  return {
    attempted: targets.length,
    allExited: results.every((item) => item.exitConfirmed),
    results,
  };
}

/**
 * Poll runtime descriptors every 250ms up to 25s until a healthy, dbReady
 * sidecar for expectedVersion & pluginRootNorm with a fresh bootToken responds.
 */
export async function waitForSidecarHealth(runtimeDir, options = {}) {
  const {
    expectedVersion = '',
    pluginRootNorm = '',
    excludeBootTokens = [],
    expectedFingerprint = '',
    timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_HEALTH_POLL_MS,
    isProcessAlive = defaultIsProcessAlive,
    httpRequest = defaultHttpJsonRequest,
    now = () => Date.now(),
  } = options;

  const targetNorm = pluginRootNorm ? normalizePluginRootPath(pluginRootNorm) : '';
  const excludeSet = new Set(Array.isArray(excludeBootTokens) ? excludeBootTokens.filter(Boolean) : []);
  const deadline = now() + Math.max(50, Number(timeoutMs) || DEFAULT_HEALTH_TIMEOUT_MS);

  let lastProbeError = null;
  let lastHealth = null;

  while (now() <= deadline) {
    const descriptors = listSidecarDescriptors(runtimeDir, { isProcessAlive, pruneDead: true });
    const candidates = descriptors.filter((desc) => {
      if (desc.bootToken && excludeSet.has(desc.bootToken)) return false;
      if (targetNorm && desc.pluginRootNorm !== targetNorm) return false;
      return Number.isInteger(desc.port) && desc.port > 0 && typeof desc.token === 'string' && desc.token.length > 0;
    });

    for (const desc of candidates) {
      try {
        const resp = await httpRequest({
          method: 'GET',
          port: desc.port,
          pathName: '/health',
          token: desc.token,
          timeoutMs: 2_000,
        });
        const health = resp?.json;
        lastHealth = health || null;
        if (resp?.status !== 200 || !health || health.ok !== true || health.id !== 'apt') {
          continue;
        }
        if (!health.healthy || !health.dbReady) {
          continue;
        }
        if (!health.bootToken || excludeSet.has(health.bootToken)) {
          continue;
        }
        if (expectedVersion && health.version !== expectedVersion) {
          continue;
        }
        if (targetNorm && normalizePluginRootPath(health.pluginRootNorm || '') !== targetNorm) {
          continue;
        }
        if (expectedFingerprint && health.startedFingerprint !== expectedFingerprint) {
          continue;
        }
        return {
          ok: true,
          health,
          descriptor: desc,
          port: desc.port,
        };
      } catch (err) {
        lastProbeError = err?.message || String(err);
      }
    }

    if (now() >= deadline) break;
    await sleepAsync(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
  }

  return {
    ok: false,
    reason: 'health_timeout',
    lastProbeError,
    lastHealth,
  };
}

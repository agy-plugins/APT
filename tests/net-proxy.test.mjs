import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import {
  createUpdaterFetcher,
  httpsRequestThroughProxy,
  maskProxyUrl,
  normalizeProxyUrl,
  parseMacScutilProxyOutput,
  parseNetshWinhttpOutput,
  parseWindowsInternetSettingsOutput,
  parseWslResolvConfNameserver,
  readEnvProxyUrl,
  readSystemProxyCandidates,
  resetSystemProxyCache,
  shouldBypassProxy,
} from '../lib/net-proxy.mjs';

function startLocalTargetServer(t) {
  const requests = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/slow-body') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('partial-body-chunk');
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (req.url === '/ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, via: 'target', path: req.url }));
        return;
      }
      if (req.url === '/redirect-cross') {
        // Redirect to a second local loopback alias (`localhost` vs `127.0.0.1`) so origin differs
        res.writeHead(302, {
          Location: `http://localhost:${server.address().port}/landed`,
        });
        res.end();
        return;
      }
      if (req.url === '/redirect-bounce') {
        res.writeHead(302, {
          Location: `http://localhost:${server.address().port}/redirect-back`,
        });
        res.end();
        return;
      }
      if (req.url === '/redirect-back') {
        res.writeHead(302, {
          Location: `http://127.0.0.1:${server.address().port}/landed`,
        });
        res.end();
        return;
      }
      if (req.url === '/landed') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            hadAuth: Boolean(req.headers.authorization),
            hadCookie: Boolean(req.headers.cookie),
            hadProxyAuth: Boolean(req.headers['proxy-authorization']),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => {
        server.closeAllConnections?.();
        server.close();
      });
      resolvePromise({ server, port: server.address().port, requests });
    });
  });
}

function startHttpConnectProxy(t, { expectedAuth = '' } = {}) {
  const connectLog = [];
  const sockets = new Set();
  const track = (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  };
  const server = http.createServer((req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, clientSocket, head) => {
    track(clientSocket);
    connectLog.push({
      url: req.url,
      proxyAuthorization: req.headers['proxy-authorization'] || '',
    });
    if (expectedAuth && req.headers['proxy-authorization'] !== expectedAuth) {
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const [host, portStr] = String(req.url || '').split(':');
    const upstream = net.connect(Number(portStr) || 80, host || '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    track(upstream);
    upstream.on('error', () => {
      try {
        clientSocket.destroy();
      } catch {}
    });
    clientSocket.on('error', () => {
      try {
        upstream.destroy();
      } catch {}
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => {
        for (const s of sockets) {
          try {
            s.destroy();
          } catch {}
        }
        server.closeAllConnections?.();
        server.close();
      });
      resolvePromise({ server, port: server.address().port, connectLog });
    });
  });
}

function startSocks5Proxy(t, { username = '', password = '' } = {}) {
  const requests = [];
  const needAuth = Boolean(username || password);
  const sockets = new Set();
  const track = (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  };
  const server = net.createServer((client) => {
    track(client);
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    let upstream = null;

    const cleanup = () => {
      try {
        client.destroy();
      } catch {}
      try {
        upstream?.destroy();
      } catch {}
    };

    client.on('error', cleanup);
    client.on('data', (chunk) => {
      if (stage === 'tunnel') return;
      buf = Buffer.concat([buf, chunk]);

      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        const methods = [...buf.subarray(2, 2 + nMethods)];
        buf = buf.subarray(2 + nMethods);
        if (needAuth && methods.includes(0x02)) {
          client.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
        } else if (!needAuth && methods.includes(0x00)) {
          client.write(Buffer.from([0x05, 0x00]));
          stage = 'connect';
        } else {
          client.write(Buffer.from([0x05, 0xff]));
          cleanup();
          return;
        }
      }

      if (stage === 'auth') {
        if (buf.length < 2) return;
        const uLen = buf[1];
        if (buf.length < 2 + uLen + 1) return;
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        const u = buf.subarray(2, 2 + uLen).toString('utf8');
        const p = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        buf = buf.subarray(3 + uLen + pLen);
        if (u !== username || p !== password) {
          client.write(Buffer.from([0x01, 0x01]));
          cleanup();
          return;
        }
        client.write(Buffer.from([0x01, 0x00]));
        stage = 'connect';
      }

      if (stage === 'connect') {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let offset = 4;
        let destHost = '';
        if (atyp === 0x01) {
          if (buf.length < offset + 4 + 2) return;
          destHost = `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
          offset += 4;
        } else if (atyp === 0x03) {
          if (buf.length < offset + 1) return;
          const dLen = buf[offset];
          offset += 1;
          if (buf.length < offset + dLen + 2) return;
          destHost = buf.subarray(offset, offset + dLen).toString('utf8');
          offset += dLen;
        } else if (atyp === 0x04) {
          if (buf.length < offset + 16 + 2) return;
          const words = [];
          for (let i = 0; i < 16; i += 2) {
            words.push(buf.readUInt16BE(offset + i).toString(16));
          }
          destHost = words.join(':');
          offset += 16;
        } else {
          cleanup();
          return;
        }
        const destPort = buf.readUInt16BE(offset);
        offset += 2;
        const leftover = buf.subarray(offset);
        buf = Buffer.alloc(0);
        stage = 'tunnel';
        requests.push({ atyp, destHost, destPort });

        upstream = net.connect(destPort, destHost === 'localhost' ? '127.0.0.1' : destHost, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (leftover.length > 0) upstream.write(leftover);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        track(upstream);
        upstream.on('error', cleanup);
      }
    });
  });

  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => {
        for (const s of sockets) {
          try {
            s.destroy();
          } catch {}
        }
        server.closeAllConnections?.();
        server.close();
      });
      resolvePromise({ server, port: server.address().port, requests });
    });
  });
}

test('normalizeProxyUrl & maskProxyUrl validate protocols, ports, length, control/meta chars, and mask credentials', () => {
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7890/'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('https://proxy.example.com:8443'), 'https://proxy.example.com:8443');
  assert.equal(normalizeProxyUrl('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(normalizeProxyUrl('socks5h://user:sec@127.0.0.1:1081/'), 'socks5h://user:sec@127.0.0.1:1081');
  assert.equal(normalizeProxyUrl('http://[::1]:8080'), 'http://[::1]:8080');

  for (const bad of [
    '',
    'ftp://proxy.local:21',
    'file:///etc/passwd',
    'http://proxy.local:8080/extra-path',
    'http://proxy.local:8080?q=1',
    'http://proxy.local:8080#frag',
    'http://proxy.local:0',
    'http://proxy.local:65536',
    'http://proxy.local:8080;whoami',
    'http://proxy.local:8080`id`',
    "http://proxy.local:8080'quote",
    'http://proxy.local:8080\r\ninject',
    'http://proxy with space:8080',
    `http://${'a'.repeat(260)}.com:8080`,
  ]) {
    assert.equal(normalizeProxyUrl(bad), '', `Must reject invalid proxy URL: ${JSON.stringify(bad)}`);
  }

  const masked = maskProxyUrl('http://alice:TopSecretPass99@proxy.corp:8080');
  assert.equal(masked.includes('TopSecretPass99'), false);
  assert.equal(masked.includes('alice'), false);
  assert.match(masked, /proxy\.corp:8080/);
  assert.equal(maskProxyUrl('http://alice:secret@bad host:80').includes('secret'), false);

  // R1 P1-1: malformed credentials with @, /, space, missing scheme (with underscore or scheme-like prefix)
  for (const [raw, mustStart, forbiddenTokens] of [
    ['http://alice:p@ss@word@proxy.corp:8080', 'http://***@proxy.corp:8080', ['alice', 'p@ss', 'word']],
    ['http://alice:pass/word@proxy.corp:8080/path?q=1', 'http://***@proxy.corp:8080', ['alice', 'pass', 'word', '/path']],
    ['http://alice:secret pass@bad host:80/extra', 'http://***@bad', ['alice', 'secret', 'pass', 'extra']],
    ['user_name:SecretPass@127.0.0.1:8080/path?q=1#h', '***@127.0.0.1:8080', ['user_name', 'SecretPass', '/path', '#h']],
    ['admin:SuperSecret@127.0.0.1:8080/api?x=1', '***@127.0.0.1:8080', ['admin', 'SuperSecret', '/api']],
  ]) {
    const resMask = maskProxyUrl(raw);
    assert.equal(resMask, mustStart, `Masked result mismatch for ${raw}: got ${resMask}`);
    for (const tok of forbiddenTokens) {
      assert.equal(resMask.includes(tok), false, `Masked result leaked ${tok} for ${raw}: ${resMask}`);
    }
  }
});

test('shouldBypassProxy enforces hard non-overridable loopback bypass and full NO_PROXY grammar', () => {
  // Unconditional loopback rules even when NO_PROXY is empty
  for (const loopbackUrl of [
    'http://localhost:3000/api',
    'https://sub.localhost/test',
    'https://127.0.0.1:8443/v1',
    'https://127.42.9.8/v1',
    'http://[::1]:9000/check',
    'http://[::ffff:127.0.0.1]:9000/check',
    'https://[::ffff:7f00:1]/check',
  ]) {
    assert.equal(shouldBypassProxy(loopbackUrl, ''), true, `Loopback must always bypass: ${loopbackUrl}`);
    assert.equal(shouldBypassProxy(loopbackUrl, 'example.com'), true);
  }

  // NO_PROXY grammar
  assert.equal(shouldBypassProxy('https://api.github.com/repos/a/b', '*'), true);
  assert.equal(shouldBypassProxy('https://api.github.com/repos/a/b', 'api.github.com'), true);
  assert.equal(shouldBypassProxy('https://notapi.github.com/repos/a/b', 'api.github.com'), false);
  assert.equal(shouldBypassProxy('https://foo.corp.internal:8443/x', '*.corp.internal'), true);
  assert.equal(shouldBypassProxy('https://corp.internal/x', '.corp.internal'), true);
  assert.equal(shouldBypassProxy('https://sub.corp.internal/x', '.corp.internal'), true);
  assert.equal(shouldBypassProxy('https://svc.local:8443/x', 'svc.local:8443'), true);
  assert.equal(shouldBypassProxy('https://svc.local:9443/x', 'svc.local:8443'), false);
  assert.equal(shouldBypassProxy('http://10.20.30.40/metrics', '10.0.0.0/8'), true);
  assert.equal(shouldBypassProxy('http://11.20.30.40/metrics', '10.0.0.0/8'), false);
});

test('readEnvProxyUrl indexes only fixed keys via direct property access without enumerating env keys or mutating env', () => {
  const backing = {
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    HTTP_PROXY: 'http://127.0.0.1:7891',
    ALL_PROXY: 'socks5://127.0.0.1:1080',
    SECRET_API_KEY: 'should-never-touch',
  };
  let enumerated = false;
  const envProxy = new Proxy(backing, {
    ownKeys() {
      enumerated = true;
      throw new Error('Enumerating env keys is forbidden');
    },
    getOwnPropertyDescriptor(target, prop) {
      enumerated = true;
      return Object.getOwnPropertyDescriptor(target, prop);
    },
  });

  assert.equal(readEnvProxyUrl(envProxy, 'https:'), 'http://127.0.0.1:7890');
  assert.equal(readEnvProxyUrl(envProxy, 'http:'), 'http://127.0.0.1:7891');
  assert.equal(enumerated, false, 'readEnvProxyUrl must never call ownKeys / Object.keys / Object.entries');

  const onlyAll = { ALL_PROXY: 'socks5h://127.0.0.1:1081/' };
  assert.equal(readEnvProxyUrl(onlyAll, 'https:'), 'socks5h://127.0.0.1:1081');
  assert.deepEqual(onlyAll, { ALL_PROXY: 'socks5h://127.0.0.1:1081/' });
});

test('OS system proxy parsers and readSystemProxyCandidates handle cache, NODE_TEST_CONTEXT zero-spawn, windowsHide & WSL rewrite', async () => {
  // Windows registry output
  const winOut = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    http=127.0.0.1:8888;https=127.0.0.1:8889',
    '    ProxyOverride    REG_SZ    <local>;*.corp.lan',
  ].join('\r\n');
  const winCands = parseWindowsInternetSettingsOutput(winOut, 'https:');
  assert.equal(winCands.length, 2);
  assert.equal(winCands[0].url, 'http://127.0.0.1:8889');
  assert.equal(winCands[1].url, 'http://127.0.0.1:8888');
  assert.match(winCands[0].bypass, /\*\.corp\.lan/);

  assert.deepEqual(
    parseWindowsInternetSettingsOutput('    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    127.0.0.1:8888', 'https:'),
    [],
  );

  // WinHTTP netsh
  const netshOut = [
    'Current WinHTTP proxy settings:',
    '    Proxy Server(s) :  https=127.0.0.1:9999;http=127.0.0.1:9998',
    '    Bypass List     :  localhost;10.*',
  ].join('\n');
  const netshCands = parseNetshWinhttpOutput(netshOut, 'https:');
  assert.equal(netshCands[0]?.url, 'http://127.0.0.1:9999');
  assert.deepEqual(parseNetshWinhttpOutput('Direct access (no proxy server).'), []);

  // macOS scutil
  const scutilOut = [
    '<dictionary> {',
    '  HTTPSEnable : 1',
    '  HTTPSProxy : proxy.mac.local',
    '  HTTPSPort : 8443',
    '  SOCKSEnable : 1',
    '  SOCKSProxy : 127.0.0.1',
    '  SOCKSPort : 1080',
    '  ExceptionsList : <array> {',
    '    0 : *.local',
    '    1 : 169.254/16',
    '  }',
    '}',
  ].join('\n');
  const macCands = parseMacScutilProxyOutput(scutilOut, 'https:');
  assert.equal(macCands[0]?.url, 'http://proxy.mac.local:8443');
  assert.equal(macCands[1]?.url, 'socks5://127.0.0.1:1080');
  assert.match(macCands[0]?.bypass || '', /\*\.local/);

  // WSL resolv.conf
  assert.equal(parseWslResolvConfNameserver('# comment\nnameserver 172.27.32.1\n'), '172.27.32.1');

  // NODE_TEST_CONTEXT without execFileImpl -> 0 spawns
  resetSystemProxyCache();
  assert.deepEqual(await readSystemProxyCandidates({ platform: 'win32' }), []);

  // Windows probe fallback (reg -> netsh), windowsHide: true & 30s cache + resetSystemProxyCache
  let execCalls = 0;
  let now = 100_000;
  const execWin = async (cmd, args, opts) => {
    execCalls += 1;
    assert.equal(opts.windowsHide, true);
    if (cmd === 'reg.exe') return { stdout: 'ProxyEnable REG_DWORD 0x0', stderr: '' };
    if (cmd === 'netsh') return { stdout: netshOut, stderr: '' };
    throw new Error(`Unexpected command ${cmd}`);
  };
  const firstWin = await readSystemProxyCandidates({
    platform: 'win32',
    execFileImpl: execWin,
    nowFn: () => now,
  });
  assert.equal(firstWin[0]?.url, 'http://127.0.0.1:9999');
  assert.equal(execCalls, 2);

  // Within 30s TTL -> hits cache (0 extra execCalls)
  const cachedWin = await readSystemProxyCandidates({
    platform: 'win32',
    execFileImpl: execWin,
    nowFn: () => now + 10_000,
  });
  assert.equal(cachedWin[0]?.url, 'http://127.0.0.1:9999');
  assert.equal(execCalls, 2);

  resetSystemProxyCache();
  await readSystemProxyCandidates({
    platform: 'win32',
    execFileImpl: execWin,
    nowFn: () => now + 10_000,
  });
  assert.equal(execCalls, 4);

  // WSL probe rewrites 127.0.0.1 -> Windows host IP
  resetSystemProxyCache();
  const wslCands = await readSystemProxyCandidates({
    platform: 'linux',
    env: { WSL_DISTRO_NAME: 'Ubuntu' },
    execFileImpl: async (cmd, _args, opts) => {
      assert.equal(cmd, 'reg.exe');
      assert.equal(opts.windowsHide, true);
      return { stdout: winOut, stderr: '' };
    },
    readFileImpl: async (p) => {
      if (p === '/etc/resolv.conf') return 'nameserver 172.24.160.1\n';
      return '';
    },
  });
  assert.equal(wslCands[0]?.url, 'http://172.24.160.1:8889');
});

test('httpsRequestThroughProxy tunnels HTTP CONNECT & SOCKS5h, validates Proxy-Auth, handles redirects and strips cross-origin credentials', async (t) => {
  const target = await startLocalTargetServer(t);
  const expectedProxyAuth = `Basic ${Buffer.from('alice:s3cr3t').toString('base64')}`;
  const connectProxy = await startHttpConnectProxy(t, { expectedAuth: expectedProxyAuth });
  const socksProxy = await startSocks5Proxy(t, { username: 'bob', password: 'pw1' });

  // 1. HTTP CONNECT with auth
  const resConnect = await httpsRequestThroughProxy(`http://127.0.0.1:${target.port}/ok`, {
    proxyUrl: `http://alice:s3cr3t@127.0.0.1:${connectProxy.port}`,
    timeoutMs: 5000,
  });
  assert.equal(resConnect.status, 200);
  const jsonConnect = await resConnect.json();
  assert.equal(jsonConnect.ok, true);
  assert.equal(connectProxy.connectLog[0].proxyAuthorization, expectedProxyAuth);

  // 2. SOCKS5h with username/password auth
  const resSocks = await httpsRequestThroughProxy(`http://127.0.0.1:${target.port}/ok`, {
    proxyUrl: `socks5h://bob:pw1@127.0.0.1:${socksProxy.port}`,
    timeoutMs: 5000,
  });
  assert.equal(resSocks.status, 200);
  assert.equal((await resSocks.json()).via, 'target');
  assert.equal(socksProxy.requests.length, 1);

  // 3. redirect: 'manual' preserves 302 Location
  const resManual = await httpsRequestThroughProxy(`http://127.0.0.1:${target.port}/redirect-cross`, {
    proxyUrl: `http://alice:s3cr3t@127.0.0.1:${connectProxy.port}`,
    redirect: 'manual',
    timeoutMs: 5000,
  });
  assert.equal(resManual.status, 302);
  assert.match(resManual.headers.get('location') || '', /\/landed$/);

  // 4. redirect: 'error' throws with noFallback = true
  await assert.rejects(
    () =>
      httpsRequestThroughProxy(`http://127.0.0.1:${target.port}/redirect-cross`, {
        proxyUrl: `http://alice:s3cr3t@127.0.0.1:${connectProxy.port}`,
        redirect: 'error',
        timeoutMs: 5000,
      }),
    (err) => err?.noFallback === true && err?.code === 'REDIRECT_ERROR',
  );

  // 5. Cross-origin redirect strips Authorization, Cookie, Proxy-Authorization
  const resFollow = await httpsRequestThroughProxy(`http://127.0.0.1:${target.port}/redirect-cross`, {
    proxyUrl: `http://alice:s3cr3t@127.0.0.1:${connectProxy.port}`,
    redirect: 'follow',
    headers: {
      Authorization: 'Bearer top-secret-token',
      Cookie: 'sid=abc',
      'Proxy-Authorization': 'Basic fake',
      'X-Custom-Safe': 'yes',
    },
    timeoutMs: 5000,
  });
  assert.equal(resFollow.status, 200);
  const landedJson = await resFollow.json();
  assert.equal(landedJson.hadAuth, false);
  assert.equal(landedJson.hadCookie, false);
  assert.equal(landedJson.hadProxyAuth, false);

  // 6. Sticky A -> B -> A cross-origin bounce still keeps sensitive headers stripped on return to origin A
  const resBounce = await httpsRequestThroughProxy(`http://127.0.0.1:${target.port}/redirect-bounce`, {
    proxyUrl: `http://alice:s3cr3t@127.0.0.1:${connectProxy.port}`,
    redirect: 'follow',
    headers: {
      Authorization: 'Bearer top-secret-token',
      Cookie: 'sid=abc',
      'Proxy-Authorization': 'Basic fake',
      'X-Custom-Safe': 'yes',
    },
    timeoutMs: 5000,
  });
  assert.equal(resBounce.status, 200);
  const bounceJson = await resBounce.json();
  assert.equal(bounceJson.hadAuth, false);
  assert.equal(bounceJson.hadCookie, false);
  assert.equal(bounceJson.hadProxyAuth, false);

  // 7. Response body streaming enforces remaining deadline timeout and aborts cleanly
  const slowRes = await httpsRequestThroughProxy(`http://127.0.0.1:${target.port}/slow-body`, {
    proxyUrl: `http://alice:s3cr3t@127.0.0.1:${connectProxy.port}`,
    timeoutMs: 180,
  });
  assert.equal(slowRes.status, 200);
  await assert.rejects(
    () => slowRes.text(),
    (err) => err?.name === 'AbortError' || err?.code === 'ETIMEDOUT' || /timed?\s*out|abort/i.test(err?.message || ''),
  );
});

test('createUpdaterFetcher preserves explicit fetchImpl, hard-bypasses loopback, reserves >=50% fallback budget, and respects noFallback', async () => {
  // 1. Explicit fetchImpl passthrough
  const sentinelFetch = async () => ({ ok: true, status: 200 });
  assert.equal(createUpdaterFetcher({ fetchImpl: sentinelFetch }), sentinelFetch);

  // 2. Loopback target immediately goes direct without touching proxy or system probe
  let fallbackCalls = 0;
  let sysProbeCalls = 0;
  const loopbackFetcher = createUpdaterFetcher({
    env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
    readSystemProxyImpl: async () => {
      sysProbeCalls += 1;
      return [];
    },
    proxyRequestImpl: async () => {
      throw new Error('Proxy must not be called for loopback');
    },
    fallbackFetch: async () => {
      fallbackCalls += 1;
      return { ok: true, status: 200 };
    },
  });
  await loopbackFetcher('http://127.0.0.1:8080/health');
  assert.equal(fallbackCalls, 1);
  assert.equal(sysProbeCalls, 0);

  // 3. System probe hangs -> times out within <= 50% budget -> direct fallback succeeds
  let sawProxyTransport = false;
  let fallbackAfterProbeCount = 0;
  const t0 = Date.now();
  const hangProbeFetcher = createUpdaterFetcher({
    env: {},
    totalTimeoutMs: 400,
    systemProxyTimeoutMs: 5000,
    readSystemProxyImpl: () => new Promise(() => {}),
    proxyRequestImpl: async () => {
      sawProxyTransport = true;
      return { ok: true, status: 200 };
    },
    fallbackFetch: async () => {
      fallbackAfterProbeCount += 1;
      return { ok: true, status: 200, elapsedMs: Date.now() - t0 };
    },
  });
  const resAfterHang = await hangProbeFetcher('https://api.github.com/repos/agy-plugins/APT/releases');
  assert.equal(resAfterHang.ok, true);
  assert.equal(sawProxyTransport, false);
  assert.equal(fallbackAfterProbeCount, 1);
  assert.ok(Date.now() - t0 < 1500);

  // 4. Proxy fails normally -> falls back to direct; err.noFallback = true -> rejects immediately without fallback
  let directOnNormalFail = 0;
  const failProxyFetcher = createUpdaterFetcher({
    env: { HTTPS_PROXY: 'http://proxy.internal:8080' },
    proxyRequestImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
    fallbackFetch: async () => {
      directOnNormalFail += 1;
      return { ok: true, status: 200 };
    },
  });
  assert.equal((await failProxyFetcher('https://api.github.com/a')).ok, true);
  assert.equal(directOnNormalFail, 1);

  let directOnNoFallback = 0;
  const noFallbackFetcher = createUpdaterFetcher({
    env: { HTTPS_PROXY: 'http://proxy.internal:8080' },
    proxyRequestImpl: async () => {
      const err = new Error('Protocol downgrade blocked');
      err.noFallback = true;
      err.code = 'PROTOCOL_DOWNGRADE_BLOCKED';
      throw err;
    },
    fallbackFetch: async () => {
      directOnNoFallback += 1;
      return { ok: true, status: 200 };
    },
  });
  await assert.rejects(
    () => noFallbackFetcher('https://api.github.com/a'),
    (err) => err?.noFallback === true && err?.code === 'PROTOCOL_DOWNGRADE_BLOCKED',
  );
  assert.equal(directOnNoFallback, 0);
});

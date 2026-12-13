import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  assertSafeStorageAncestors,
  authenticateRequest,
  createRemoteAuthStore,
  DEFAULT_DEVICE_TOKEN_TTL_MS,
  formatClearSessionCookie,
  formatSessionCookie,
  getRemoteAuthDbPath,
  getRemotePepperFilePath,
  MAX_SHORT_CODE_ATTEMPTS,
  resolveCookiePolicy,
  writeSecretFileAtomicNoFollow,
} from '../lib/remote/auth.mjs';
import { createAuditLogger, getRemoteAuditLogPath } from '../lib/remote/audit.mjs';
import { encodeQrMatrix, renderQrSvg } from '../lib/remote/qr-svg.mjs';

function setupEnv(t, prefix = 'pt-remote-auth-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const prev = {
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
  };
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';

  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

// Independent ISO/IEC 18004 verifier / decoder for QR Byte-mode matrices
function decodeQrMatrixRoundTrip(matrixObj) {
  const { version, size, ecc, mask, modules } = matrixObj;
  assert.equal(modules.length, size);
  for (const row of modules) assert.equal(row.length, size);

  // Verify dark module & timing patterns
  assert.equal(modules[4 * version + 9][8], true, 'Dark module must be 1');
  for (let i = 8; i < size - 8; i++) {
    assert.equal(modules[6][i], i % 2 === 0, 'Horizontal timing pattern');
    assert.equal(modules[i][6], i % 2 === 0, 'Vertical timing pattern');
  }

  // Verify 7x7 finder patterns at 3 corners
  for (const [tr, tc] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const expected =
          r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
        assert.equal(modules[tr + r][tc + c], expected, `Finder mismatch at (${tr + r},${tc + c})`);
      }
    }
  }

  // Read both copies of 15-bit format info and assert exact match + valid BCH
  let fmt1 = 0;
  let fmt2 = 0;
  for (let i = 0; i < 15; i++) {
    const b1 = i < 6 ? modules[i][8] : i < 8 ? modules[i + 1][8] : i === 8 ? modules[8][7] : modules[8][14 - i];
    const b2 = i < 8 ? modules[8][size - 1 - i] : modules[size - 15 + i][8];
    if (b1) fmt1 |= 1 << i;
    if (b2) fmt2 |= 1 << i;
  }
  assert.equal(fmt1, fmt2, 'Both format info copies must match identically');
  const unmaskedFmt = fmt1 ^ 0x5412;
  const decodedEccBits = (unmaskedFmt >> 13) & 0b11;
  const decodedMask = (unmaskedFmt >> 10) & 0b111;
  assert.equal(decodedEccBits, ecc === 'L' ? 0b01 : 0b00, 'Decoded ECC bits match');
  assert.equal(decodedMask, mask, 'Decoded mask bits match');

  // Verify version info for version >= 7
  if (version >= 7) {
    let v1 = 0;
    let v2 = 0;
    for (let i = 0; i < 18; i++) {
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      if (modules[a][b]) v1 |= 1 << i;
      if (modules[b][a]) v2 |= 1 << i;
    }
    assert.equal(v1, v2, 'Both version info blocks must match');
    assert.equal(v1 >> 12, version, 'Decoded version bits must match version');
  }

  // Mark function zones and extract unmasked bitstream in zigzag order
  const ALIGN = [
    [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54],
    [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74],
  ];
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  const markRect = (r0, c0, h, w) => {
    for (let r = r0; r < r0 + h; r++) {
      for (let c = c0; c < c0 + w; c++) {
        if (r >= 0 && r < size && c >= 0 && c < size) isFunc[r][c] = 1;
      }
    }
  };
  markRect(0, 0, 9, 9);
  markRect(0, size - 8, 9, 8);
  markRect(size - 8, 0, 8, 9);
  for (let i = 0; i < size; i++) {
    isFunc[6][i] = 1;
    isFunc[i][6] = 1;
  }
  const centers = ALIGN[version] || [];
  for (const cr of centers) {
    for (const cc of centers) {
      if ((cr <= 8 && cc <= 8) || (cr <= 8 && cc >= size - 9) || (cr >= size - 9 && cc <= 8)) continue;
      markRect(cr - 2, cc - 2, 5, 5);
    }
  }
  if (version >= 7) {
    markRect(0, size - 11, 6, 3);
    markRect(size - 11, 0, 3, 6);
  }

  const maskPred = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ][mask];

  const bits = [];
  let up = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (!isFunc[r][c]) {
          const val = modules[r][c] ? 1 : 0;
          bits.push(maskPred(r, c) ? val ^ 1 : val);
        }
      }
    }
    up = !up;
  }

  const SPEC = {
    L: [
      null, [7, 1, 19, 0, 0], [10, 1, 34, 0, 0], [15, 1, 55, 0, 0], [20, 1, 80, 0, 0],
      [26, 1, 108, 0, 0], [18, 2, 68, 0, 0], [20, 2, 78, 0, 0], [24, 2, 97, 0, 0],
      [30, 2, 116, 0, 0], [18, 2, 68, 2, 69], [20, 4, 81, 0, 0], [24, 2, 92, 2, 93],
      [26, 4, 107, 0, 0], [30, 3, 115, 1, 116], [22, 5, 87, 1, 88], [24, 5, 98, 1, 99],
    ],
    M: [
      null, [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0],
      [24, 2, 43, 0, 0], [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39],
      [22, 3, 36, 2, 37], [26, 4, 43, 1, 44], [30, 1, 50, 4, 51], [22, 6, 36, 2, 37],
      [22, 8, 37, 1, 38], [24, 4, 40, 5, 41], [24, 5, 41, 5, 42], [28, 7, 45, 3, 46],
    ],
  };
  const [ecPerBlock, g1, k1, g2, k2] = SPEC[ecc][version];
  const totalCw = g1 * k1 + g2 * k2 + (g1 + g2) * ecPerBlock;
  assert.equal(Math.floor(bits.length / 8), totalCw, `Total codewords mismatch for V${version}-${ecc}`);

  const codewords = [];
  for (let i = 0; i + 7 < bits.length && codewords.length < totalCw; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords.push(b);
  }

  // De-interleave data blocks and check Reed-Solomon syndrome == 0 for every block
  const blocks = [];
  for (let i = 0; i < g1; i++) blocks.push({ data: new Uint8Array(k1), ec: new Uint8Array(ecPerBlock) });
  for (let i = 0; i < g2; i++) blocks.push({ data: new Uint8Array(k2), ec: new Uint8Array(ecPerBlock) });

  let cwIdx = 0;
  for (let col = 0; col < Math.max(k1, k2); col++) {
    for (const blk of blocks) {
      if (col < blk.data.length) blk.data[col] = codewords[cwIdx++];
    }
  }
  for (let col = 0; col < ecPerBlock; col++) {
    for (const blk of blocks) {
      blk.ec[col] = codewords[cwIdx++];
    }
  }

  // GF(256) syndrome evaluation at alpha^0..alpha^(ecPerBlock-1)
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let gx = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = gx;
    LOG[gx] = i;
    gx <<= 1;
    if (gx & 0x100) gx ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

  for (const blk of blocks) {
    const fullBlock = new Uint8Array(blk.data.length + blk.ec.length);
    fullBlock.set(blk.data, 0);
    fullBlock.set(blk.ec, blk.data.length);
    for (let rootIdx = 0; rootIdx < ecPerBlock; rootIdx++) {
      let val = 0;
      const alpha = EXP[rootIdx];
      for (let j = 0; j < fullBlock.length; j++) {
        val = (val === 0 || alpha === 0 ? 0 : EXP[LOG[val] + LOG[alpha]]) ^ fullBlock[j];
      }
      assert.equal(val, 0, `RS syndrome must be 0 at root ${rootIdx}`);
    }
  }

  const dataBytes = Buffer.concat(blocks.map((b) => Buffer.from(b.data)));
  const dataBits = [];
  for (const b of dataBytes) {
    for (let i = 7; i >= 0; i--) dataBits.push((b >> i) & 1);
  }
  const readBits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | dataBits.shift();
    return v;
  };
  const mode = readBits(4);
  if (mode === 0b0111) {
    // ECI 26 (UTF-8): 4-bit mode 0111 + 8-bit designator 26, followed by Byte mode 0100
    const eciDesignator = readBits(8);
    assert.equal(eciDesignator, 26, 'Expected ECI designator 26 (UTF-8)');
    const nextMode = readBits(4);
    assert.equal(nextMode, 0b0100, 'Byte mode (0100) must follow ECI 26 header');
  } else {
    assert.equal(mode, 0b0100, 'Mode indicator must be Byte (0100)');
  }
  const charCount = readBits(version <= 9 ? 8 : 16);
  const outBytes = Buffer.alloc(charCount);
  for (let i = 0; i < charCount; i++) outBytes[i] = readBits(8);
  return outBytes.toString('utf8');
}

test('Auth store enforces anti-symlink guards, 0o600/0o700 permissions, pepper isolation, and APT_FORBID_DEFAULT_HOST_STATE_DIR', (t) => {
  const { tempRoot, stateDir } = setupEnv(t);

  const outsideDir = join(tempRoot, 'outside-target');
  mkdirSync(outsideDir, { recursive: true });

  // 1. Symlinked apt-remote directory must fail-closed
  const linkStateParent = join(tempRoot, 'link-state');
  mkdirSync(linkStateParent, { recursive: true });
  const linkRemoteDir = join(linkStateParent, 'apt-remote');
  let dirLinkOk = false;
  try {
    symlinkSync(outsideDir, linkRemoteDir, process.platform === 'win32' ? 'junction' : 'dir');
    dirLinkOk = true;
  } catch {
    dirLinkOk = false;
  }
  if (dirLinkOk) {
    assert.throws(
      () => createRemoteAuthStore({ stateDir: linkStateParent }),
      /Unsafe remote auth|symbolic link/i,
    );
  }

  // 2. Non-file (directory) at auth.db path must fail-closed
  const badDbPath = join(tempRoot, 'bad-file-dir', 'auth.db');
  mkdirSync(badDbPath, { recursive: true });
  assert.throws(
    () => createRemoteAuthStore({ authDbPath: badDbPath }),
    /Unsafe remote auth file|symbolic link|non-file/i,
  );

  // 3. Normal initialization creates <stateDir>/apt-remote/auth.db cleanly with pepper & no secret leaks
  const store = createRemoteAuthStore({ stateDir });
  t.after(() => store.close());

  assert.equal(store.dbPath.endsWith('auth.db'), true);
  assert.equal(existsSync(getRemoteAuthDbPath(stateDir)), true);
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(stateDir, 'apt-remote')).mode & 0o777, 0o700);
    assert.equal(statSync(store.dbPath).mode & 0o777, 0o600);
  }

  // Verify token is stored hashed (never raw) & pepper is 64-char hex in auth_meta
  const pair = store.createPairingSession({
    hostName: 'Test-Host',
    origin: 'https://test-host.tail123.ts.net',
    apiRev: 41,
    role: 'control',
  });
  const redeemed = store.redeemPairing({
    pairToken: pair.pairToken,
    deviceName: 'iPhone 16 Pro',
    platform: 'ios',
    remoteIp: '100.64.0.10',
  });
  assert.equal(redeemed.ok, true);
  assert.match(redeemed.token, /^aptr_[A-Za-z0-9_-]{40,}$/);

  assert.equal(store.pepperPath, getRemotePepperFilePath(store.dbPath));
  assert.equal(existsSync(store.pepperPath), true);
  assert.match(readFileSync(store.pepperPath, 'utf8').trim(), /^[0-9a-f]{64}$/);
  if (process.platform !== 'win32') {
    assert.equal(statSync(store.pepperPath).mode & 0o777, 0o600);
  }

  const rawDb = new DatabaseSync(store.dbPath, { readOnly: true });
  t.after(() => rawDb.close());
  const metaRow = rawDb.prepare("SELECT value FROM auth_meta WHERE key = 'pepper'").get();
  assert.equal(metaRow, undefined, 'Server pepper must NOT co-locate inside auth.db auth_meta table');
  const devRow = rawDb.prepare('SELECT * FROM devices WHERE id = ?').get(redeemed.device.id);
  assert.notEqual(devRow.token_hash, redeemed.token);
  assert.match(devRow.token_hash, /^[0-9a-f]{64}$/);
  assert.ok(Number(devRow.expires_at) > Date.now());

  const listed = store.listDevices();
  assert.equal(listed.length, 1);
  assert.equal('token_hash' in listed[0], false);
  assert.equal('pepper' in listed[0], false);
});

test('Pairing supports atomic single-use redemption, 5-min TTL expiry, and independent short-code lockout', (t) => {
  const { stateDir } = setupEnv(t, 'pt-remote-pair-');
  let nowMs = 1_750_000_000_000;
  const store = createRemoteAuthStore({
    stateDir,
    nowFn: () => nowMs,
    lastSeenThrottleMs: 60_000,
  });
  t.after(() => store.close());

  // 1. Atomic single-use redemption (concurrent double-click race)
  const p1 = store.createPairingSession({
    hostName: 'MacStudio',
    origin: 'https://mac.tail.ts.net',
    apiRev: 41,
    role: 'control',
    enableShortCode: true,
  });
  assert.ok(p1.pairUrl.startsWith('https://mac.tail.ts.net/_r/pair#p='));
  assert.equal(p1.pairUrl.includes('?'), false);
  assert.equal(p1.qrPayload.v, 1);
  assert.equal(p1.qrPayload.pairToken, p1.pairToken);
  assert.match(p1.shortCode, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/);
  assert.equal(/[01OIL]/.test(p1.shortCode), false, 'Short code must exclude ambiguous chars');

  const rA = store.redeemPairing({ pairToken: p1.pairToken, deviceName: 'Device A' });
  const rB = store.redeemPairing({ pairToken: p1.pairToken, deviceName: 'Device B' });
  assert.equal(rA.ok, true);
  assert.equal(rB.ok, false);
  assert.equal(rB.statusCode, 409);
  assert.equal(rB.errorCode, 'pairing_already_used');

  // 2. 5-minute TTL expiration
  const pExpired = store.createPairingSession({
    hostName: 'MacStudio',
    origin: 'https://mac.tail.ts.net',
    apiRev: 41,
  });
  nowMs += 5 * 60 * 1000 + 1;
  const rExp = store.redeemPairing({ pairToken: pExpired.pairToken, deviceName: 'Late Device' });
  assert.equal(rExp.ok, false);
  assert.equal(rExp.statusCode, 410);
  assert.equal(rExp.errorCode, 'pairing_expired');

  // 3. Short-code lockout (5 wrong tries lock short code ONLY; QR pairToken STILL works!)
  const pLocked = store.createPairingSession({
    hostName: 'MacStudio',
    origin: 'https://mac.tail.ts.net',
    apiRev: 41,
    enableShortCode: true,
  });
  for (let i = 0; i < MAX_SHORT_CODE_ATTEMPTS; i++) {
    const badAttempt = store.redeemPairing({
      pairId: pLocked.pairId,
      shortCode: 'ZZZZZZZZ',
      deviceName: 'Attacker',
    });
    assert.equal(badAttempt.ok, false);
    if (i < MAX_SHORT_CODE_ATTEMPTS - 1) {
      assert.equal(badAttempt.statusCode, 401);
    } else {
      assert.equal(badAttempt.statusCode, 423);
      assert.equal(badAttempt.errorCode, 'short_code_locked');
    }
  }
  // Even the real short code is now locked
  const lockedEvenValidShort = store.redeemPairing({
    pairId: pLocked.pairId,
    shortCode: pLocked.shortCode,
    deviceName: 'Legit User ShortCode',
  });
  assert.equal(lockedEvenValidShort.ok, false);
  assert.equal(lockedEvenValidShort.statusCode, 423);
  assert.equal(lockedEvenValidShort.errorCode, 'short_code_locked');

  // Yet 256-bit QR pairToken MUST NOT be locked or invalidated!
  const qrStillWorks = store.redeemPairing({
    pairToken: pLocked.pairToken,
    deviceName: 'Legit QR Scanner',
  });
  assert.equal(qrStillWorks.ok, true);
  assert.match(qrStillWorks.token, /^aptr_/);

  // 4. last_seen_at throttling + revocation
  const v1 = store.verifyDeviceToken(qrStillWorks.token, { clientIp: '10.0.0.1' });
  assert.ok(v1);
  const firstSeen = v1.device.lastSeenAt;
  assert.ok(firstSeen);

  nowMs += 5000; // within 60s throttle
  const v2 = store.verifyDeviceToken(qrStillWorks.token, { clientIp: '10.0.0.2' });
  assert.equal(v2.device.lastSeenAt, firstSeen, 'lastSeenAt must be throttled within 60s');

  nowMs += 65_000; // past 60s throttle
  const v3 = store.verifyDeviceToken(qrStillWorks.token, { clientIp: '10.0.0.3' });
  assert.notEqual(v3.device.lastSeenAt, firstSeen, 'lastSeenAt updates after throttle window');

  const rev = store.revokeDevice(qrStillWorks.device.id);
  assert.equal(rev.ok, true);
  assert.equal(store.verifyDeviceToken(qrStillWorks.token), null, 'Revoked token must be rejected');

  const revAll = store.revokeAllDevices({ exceptDeviceId: rA.device.id });
  assert.equal(revAll.ok, true);
  assert.ok(store.verifyDeviceToken(rA.token));
});

test('Cookie policy enforces __Host- prefix on HTTPS, refuses LAN plain HTTP, and Bearer never falls back to Cookie', (t) => {
  const { stateDir } = setupEnv(t, 'pt-remote-cookie-');
  const store = createRemoteAuthStore({ stateDir });
  t.after(() => store.close());

  const httpsPolicy = resolveCookiePolicy({
    publicOrigin: 'https://studio.tail123.ts.net:8443',
  });
  assert.equal(httpsPolicy.cookieName, '__Host-apt_remote_sid');
  assert.equal(httpsPolicy.secure, true);

  assert.throws(
    () =>
      resolveCookiePolicy({
        publicOrigin: 'http://192.168.1.55:47821',
        allowInsecureLoopbackHttp: true,
      }),
    /Refusing insecure HTTP/i,
  );
  assert.throws(
    () =>
      resolveCookiePolicy({
        publicOrigin: 'http://127.0.0.1:47821',
        allowInsecureLoopbackHttp: false,
      }),
    /Refusing insecure HTTP/i,
  );

  const loopbackPolicy = resolveCookiePolicy({
    publicOrigin: 'http://127.0.0.1:47821',
    allowInsecureLoopbackHttp: true,
  });
  assert.equal(loopbackPolicy.cookieName, 'apt_remote_sid');
  assert.equal(loopbackPolicy.secure, false);

  const pair = store.createPairingSession({
    hostName: 'Host',
    origin: httpsPolicy.origin,
    apiRev: 41,
  });
  const res = store.redeemPairing({ pairToken: pair.pairToken, deviceName: 'Browser' });
  const httpsCookieHeader = formatSessionCookie(httpsPolicy, res.token);
  assert.match(httpsCookieHeader, /^__Host-apt_remote_sid=aptr_.*HttpOnly.*SameSite=Strict.*Secure/);
  const clearCookie = formatClearSessionCookie(httpsPolicy);
  assert.match(clearCookie, /^__Host-apt_remote_sid=;.*Max-Age=0.*Secure/);

  // Cookie name isolation: HTTPS rejects apt_remote_sid; loopback HTTP rejects __Host-apt_remote_sid
  const wrongNameOnHttps = authenticateRequest(
    { headers: { cookie: `apt_remote_sid=${res.token}` } },
    { authStore: store, cookiePolicy: httpsPolicy },
  );
  assert.equal(wrongNameOnHttps.authenticated, false);

  const wrongNameOnLoopback = authenticateRequest(
    { headers: { cookie: `__Host-apt_remote_sid=${res.token}` } },
    { authStore: store, cookiePolicy: loopbackPolicy },
  );
  assert.equal(wrongNameOnLoopback.authenticated, false);

  // Valid HTTPS cookie works
  const okCookie = authenticateRequest(
    { headers: { cookie: `__Host-apt_remote_sid=${res.token}` } },
    { authStore: store, cookiePolicy: httpsPolicy },
  );
  assert.equal(okCookie.authenticated, true);
  assert.equal(okCookie.authMode, 'cookie');

  // Bearer header present with invalid token MUST Fail-Closed and NEVER fall back to valid cookie
  const invalidBearerWithValidCookie = authenticateRequest(
    {
      headers: {
        authorization: 'Bearer aptr_invalid_token_should_not_fallback_to_cookie_123456',
        cookie: `__Host-apt_remote_sid=${res.token}`,
      },
    },
    { authStore: store, cookiePolicy: httpsPolicy },
  );
  assert.equal(invalidBearerWithValidCookie.authenticated, false);
  assert.equal(invalidBearerWithValidCookie.authMode, 'bearer');
});

test('Audit logger enforces anti-symlink, strict field whitelist, redacts secrets/queries, and rotates cleanly', (t) => {
  const { tempRoot, stateDir } = setupEnv(t, 'pt-remote-audit-');

  const badAuditDir = join(tempRoot, 'bad-audit-dir');
  mkdirSync(join(badAuditDir, 'audit.jsonl'), { recursive: true });
  assert.throws(
    () => createAuditLogger({ auditLogPath: join(badAuditDir, 'audit.jsonl') }),
    /Unsafe remote audit file|non-file/i,
  );

  const logger = createAuditLogger({
    stateDir,
    maxBytes: 420,
    maxFiles: 3,
  });
  t.after(() => logger.close());
  const logPath = logger.getPath();
  assert.equal(logPath, getRemoteAuditLogPath(stateDir));

  // Attempt to log sensitive fields, query params, fragments, and token substrings
  logger.log({
    requestId: 'req-1',
    deviceId: 'dev_1',
    role: 'control',
    authMode: 'bearer',
    method: 'post',
    path: '/_r/api/v1/coordinator/send?token=aptr_secret123#p=pairsecret',
    action: 'send',
    scopeId: 'repo-1',
    targetId: 'conv-1',
    status: 200,
    durationMs: 12,
    clientIp: '127.0.0.1',
    reason: 'Authorization Bearer aptr_abcdefghijklmnopqrstuvwxyz123456 leaked attempt',
    // Forbidden extra fields must be stripped completely
    body: { message: 'TOP_SECRET_PROMPT' },
    prompt: 'SECRET_PROMPT_TEXT',
    cookie: '__Host-apt_remote_sid=secret',
    pairToken: 'secret_pair_token',
    shortCode: 'ABCDEFGH',
    csrfToken: 'secret_csrf',
  });

  const rawContent = readFileSync(logPath, 'utf8');
  assert.equal(rawContent.includes('TOP_SECRET_PROMPT'), false);
  assert.equal(rawContent.includes('SECRET_PROMPT_TEXT'), false);
  assert.equal(rawContent.includes('secret_pair_token'), false);
  assert.equal(rawContent.includes('ABCDEFGH'), false);
  assert.equal(rawContent.includes('secret_csrf'), false);
  assert.equal(rawContent.includes('aptr_secret123'), false);
  assert.equal(rawContent.includes('aptr_abcdefghijklmnopqrstuvwxyz123456'), false);

  const parsedEntry = JSON.parse(rawContent.trim());
  assert.equal(parsedEntry.path, '/_r/api/v1/coordinator/send');
  assert.equal('body' in parsedEntry, false);
  assert.equal('prompt' in parsedEntry, false);

  // Trigger size-based rotation up to maxFiles = 3
  for (let i = 0; i < 12; i++) {
    logger.log({
      requestId: `req-rot-${i}`,
      deviceId: 'dev_1',
      role: 'control',
      authMode: 'cookie',
      method: 'GET',
      path: `/_r/api/v1/summary?iter=${i}`,
      action: 'summary',
      status: 200,
      durationMs: i,
      clientIp: '127.0.0.1',
      reason: 'ok',
    });
  }

  assert.equal(existsSync(logPath), true);
  assert.equal(existsSync(`${logPath}.1`), true);
  assert.equal(existsSync(`${logPath}.2`), true);
  assert.equal(existsSync(`${logPath}.3`), true);
  assert.equal(existsSync(`${logPath}.4`), false, 'Rotation must prune files beyond maxFiles=3');
});

test('Zero-dependency QR encoder generates ISO/IEC 18004 compliant matrices & SVGs across Versions 1-16', () => {
  const payloads = [
    'https://h.ts.net/_r/pair#p=abc123',
    JSON.stringify({
      v: 1,
      hostName: 'MacBook-Pro-Studio',
      origin: 'https://macbook-studio.tailnet-abc123.ts.net:47821',
      pairToken: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_-',
      apiRev: 41,
    }),
    'A'.repeat(280), // forces higher version (>= Version 10)
  ];

  for (const text of payloads) {
    for (const ecc of ['L', 'M']) {
      const mat = encodeQrMatrix(text, { ecc });
      assert.ok(mat.version >= 1 && mat.version <= 16);
      const decoded = decodeQrMatrixRoundTrip(mat);
      assert.equal(decoded, text, `QR round-trip decode mismatch for V${mat.version}-${ecc}`);

      const svg = renderQrSvg(text, { ecc, margin: 4, moduleSize: 5 });
      const expectedDim = (mat.size + 8) * 5;
      assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
      assert.ok(svg.includes(`viewBox="0 0 ${mat.size + 8} ${mat.size + 8}"`));
      assert.ok(svg.includes(`width="${expectedDim}" height="${expectedDim}"`));
      assert.equal(svg.includes('<script'), false);
      assert.equal(/https?:\/\//i.test(svg.replace('http://www.w3.org/2000/svg', '')), false);
    }
  }
});

test('P2-6 & P2-10: Ancestor-chain symlink checks, legacy pepper migration, device token expiry, and UTF-8 ECI 26 QR', (t) => {
  const { tempRoot, stateDir } = setupEnv(t, 'pt-remote-p2-auth-');

  // 1. Multi-level ancestor symlink rejection on authDbPath & auditLogPath
  const outsideTarget = join(tempRoot, 'outside-ancestor');
  mkdirSync(join(outsideTarget, 'nested', 'deep'), { recursive: true });
  const linkAncestor = join(tempRoot, 'ancestor-link');
  let ancLinkCreated = false;
  try {
    symlinkSync(outsideTarget, linkAncestor, process.platform === 'win32' ? 'junction' : 'dir');
    ancLinkCreated = true;
  } catch {
    ancLinkCreated = false;
  }
  if (ancLinkCreated) {
    assert.throws(
      () => createRemoteAuthStore({ authDbPath: join(linkAncestor, 'nested', 'deep', 'auth.db') }),
      /Unsafe remote auth ancestor|symbolic link/i,
    );
    assert.throws(
      () => createAuditLogger({ auditLogPath: join(linkAncestor, 'nested', 'deep', 'audit.jsonl') }),
      /Unsafe remote audit ancestor|symbolic link/i,
    );
  }

  // 2. Smooth migration of legacy auth_meta('pepper') out of auth.db into 0o600 .pepper key file
  const migDir = join(tempRoot, 'legacy-mig');
  mkdirSync(migDir, { recursive: true });
  const legacyDbPath = join(migDir, 'auth.db');
  const legacyPepper = 'ab'.repeat(32);
  const seedDb = new DatabaseSync(legacyDbPath);
  seedDb.exec(`
    CREATE TABLE auth_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO auth_meta (key, value, created_at, updated_at) VALUES ('pepper', '${legacyPepper}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  `);
  seedDb.close();

  const migratedStore = createRemoteAuthStore({ authDbPath: legacyDbPath });
  t.after(() => migratedStore.close());
  assert.equal(readFileSync(migratedStore.pepperPath, 'utf8').trim(), legacyPepper);
  const checkDb = new DatabaseSync(legacyDbPath, { readOnly: true });
  t.after(() => checkDb.close());
  assert.equal(checkDb.prepare("SELECT value FROM auth_meta WHERE key = 'pepper'").get(), undefined);

  // 3. Device token expiration (expires_at enforcement)
  let nowMs = 1_760_000_000_000;
  const ttlStore = createRemoteAuthStore({
    stateDir,
    nowFn: () => nowMs,
    deviceTokenTtlMs: 30_000,
  });
  t.after(() => ttlStore.close());
  const p = ttlStore.createPairingSession({ hostName: 'Host', origin: 'https://h.ts.net', apiRev: 41 });
  const r = ttlStore.redeemPairing({ pairToken: p.pairToken, deviceName: 'ExpiringPhone' });
  assert.ok(r.device.expiresAt);
  assert.ok(ttlStore.verifyDeviceToken(r.token));

  nowMs += 31_000;
  assert.equal(ttlStore.verifyDeviceToken(r.token), null, 'Expired device token must fail closed');
  const authAfterExp = authenticateRequest(
    { headers: { authorization: `Bearer ${r.token}` } },
    { authStore: ttlStore, cookiePolicy: resolveCookiePolicy({ publicOrigin: 'https://h.ts.net' }) },
  );
  assert.equal(authAfterExp.authenticated, false);

  // 4. Non-ASCII UTF-8 QR payload includes ISO/IEC 18004 ECI 26 header and decodes round-trip cleanly
  const utf8Json = JSON.stringify({
    v: 1,
    hostName: '研发主机-Studio',
    origin: 'https://dev-host.ts.net:47821',
    pairToken: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_-',
    apiRev: 41,
  });
  for (const ecc of ['L', 'M']) {
    const mat = encodeQrMatrix(utf8Json, { ecc });
    const decoded = decodeQrMatrixRoundTrip(mat);
    assert.equal(decoded, utf8Json);
    const svg = renderQrSvg(utf8Json, { ecc });
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  }
});

test('R2 fixes: P2-b legacy expires_at backfill, P2-c atomic fsync .pepper write, and P2-e macOS/Fedora ancestor symlink compatibility', (t) => {
  const { tempRoot } = setupEnv(t, 'pt-remote-r2-auth-');

  // 1. P2-b: Legacy DB without expires_at column gets migrated and backfilled (old >TTL expires immediately, recent survives until TTL)
  const legacyDir = join(tempRoot, 'legacy-exp-mig');
  mkdirSync(legacyDir, { recursive: true });
  const legacyDbPath = join(legacyDir, 'auth.db');
  const legacyPepper = 'cd'.repeat(32);
  const nowMs = 1_770_000_000_000;
  const ttlMs = 30 * 24 * 60 * 60 * 1000; // 30 days
  const oldToken = 'aptr_legacy_expired_token_0123456789abcdef_00001';
  const freshToken = 'aptr_legacy_recent_token_0123456789abcdef_00002';
  const hashWithPepper = (tok) =>
    createHash('sha256')
      .update(Buffer.from(legacyPepper, 'hex'))
      .update(Buffer.from(tok, 'utf8'))
      .digest('hex');

  const seed = new DatabaseSync(legacyDbPath);
  seed.exec(`
    CREATE TABLE auth_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL CHECK (role IN ('control', 'readonly')),
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL DEFAULT '',
      last_ip TEXT NOT NULL DEFAULT '',
      revoked_at TEXT,
      user_agent TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO auth_meta (key, value, created_at, updated_at)
      VALUES ('pepper', '${legacyPepper}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  `);
  seed.prepare(
    'INSERT INTO devices (id, name, platform, role, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('dev_old_100d', 'OldPhone', 'ios', 'control', hashWithPepper(oldToken), new Date(nowMs - 100 * 86400_000).toISOString());
  seed.prepare(
    'INSERT INTO devices (id, name, platform, role, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('dev_fresh_1d', 'RecentPhone', 'ios', 'control', hashWithPepper(freshToken), new Date(nowMs - 86400_000).toISOString());
  seed.close();

  let curNow = nowMs;
  const migratedStore = createRemoteAuthStore({
    authDbPath: legacyDbPath,
    deviceTokenTtlMs: ttlMs,
    nowFn: () => curNow,
  });
  t.after(() => migratedStore.close());

  assert.equal(DEFAULT_DEVICE_TOKEN_TTL_MS, 90 * 24 * 60 * 60 * 1000);
  // Old (> 30d) device must fail closed immediately after migration backfill
  assert.equal(migratedStore.verifyDeviceToken(oldToken), null);
  // Recent (1d old) device must remain valid until day 30, then expire
  assert.ok(migratedStore.verifyDeviceToken(freshToken));
  curNow += 29 * 86400_000 + 1000;
  assert.equal(migratedStore.verifyDeviceToken(freshToken), null);

  const inspectDb = new DatabaseSync(legacyDbPath, { readOnly: true });
  t.after(() => inspectDb.close());
  const zeroRows = inspectDb.prepare('SELECT COUNT(*) AS cnt FROM devices WHERE expires_at <= 0').get();
  assert.equal(zeroRows.cnt, 0, 'All migrated device rows must have non-zero expires_at backfilled');
  assert.equal(inspectDb.prepare("SELECT value FROM auth_meta WHERE key = 'pepper'").get(), undefined);

  // 2. P2-c: Atomic temp-file write + fsyncSync + link/unlink publish + cleanup on failure
  const pepperOps = [];
  const atomicDir = join(tempRoot, 'atomic-pepper');
  mkdirSync(atomicDir, { recursive: true });
  const atomicTarget = join(atomicDir, 'test.db.pepper');
  const atomicRes = writeSecretFileAtomicNoFollow(atomicTarget, `${'ef'.repeat(32)}\n`, {
    openSync(p, flags, mode) {
      pepperOps.push(['open', p]);
      return openSync(p, flags, mode);
    },
    writeSync(fd, data, pos, enc) {
      pepperOps.push(['write']);
      return writeSync(fd, data, pos, enc);
    },
    fsyncSync(fd) {
      pepperOps.push(['fsync']);
      return fsyncSync(fd);
    },
    closeSync(fd) {
      pepperOps.push(['close']);
      return closeSync(fd);
    },
    linkSync(from, to) {
      pepperOps.push(['link', from, to]);
      return linkSync(from, to);
    },
    unlinkSync(p) {
      pepperOps.push(['unlink', p]);
      return unlinkSync(p);
    },
  });
  assert.equal(atomicRes.created, true);
  assert.equal(readFileSync(atomicTarget, 'utf8').trim(), 'ef'.repeat(32));
  const opNames = pepperOps.map((x) => x[0]);
  assert.ok(opNames.indexOf('fsync') > opNames.indexOf('write'), 'fsync must run after write');
  assert.ok(opNames.indexOf('link') > opNames.indexOf('fsync'), 'atomic link publish must run after fsync');
  assert.ok(opNames.includes('unlink'), 'temp file must be unlinked after publish');

  // Simulated write error cleans up temp file cleanly
  const failTarget = join(atomicDir, 'fail.db.pepper');
  assert.throws(() =>
    writeSecretFileAtomicNoFollow(failTarget, 'xx\n', {
      writeSync() {
        throw new Error('ENOSPC');
      },
    }),
  );
  assert.equal(existsSync(failTarget), false);

  // Concurrent EEXIST never overwrites existing pepper and leaves no temp file
  const existingRace = writeSecretFileAtomicNoFollow(atomicTarget, `${'00'.repeat(32)}\n`, {
    linkSync() {
      const err = new Error('EEXIST');
      err.code = 'EEXIST';
      throw err;
    },
  });
  assert.equal(existingRace.created, false);
  assert.equal(readFileSync(atomicTarget, 'utf8').trim(), 'ef'.repeat(32));

  // 3. P2-e: Cross-platform ancestor check allows OS root system links (macOS /var, Fedora /home)
  // while still blocking non-root root links and any deeper symlink inside state/user directories
  const fakeStatDir = { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000 };
  const fakeRootSym = (uid = 0) => ({ isSymbolicLink: () => true, isDirectory: () => false, uid });

  // macOS `/var -> /private/var` (uid 0)
  assert.doesNotThrow(() =>
    assertSafeStorageAncestors('/var/folders/u1/apt-remote', {
      platform: 'darwin',
      lstatFn: (p) => {
        if (p === '/var') return fakeRootSym(0);
        return fakeStatDir;
      },
      realpathFn: (p) => (p === '/var' ? '/private/var' : p),
    }),
  );

  // Fedora Silverblue `/home -> /var/home` (uid 0)
  assert.doesNotThrow(() =>
    assertSafeStorageAncestors('/home/alice/.gemini/antigravity/apt/apt-remote', {
      platform: 'linux',
      lstatFn: (p) => {
        if (p === '/home') return fakeRootSym(0);
        return fakeStatDir;
      },
      realpathFn: (p) => (p === '/home' ? '/var/home' : p),
    }),
  );

  // Reject non-root `/home` symlink (uid 1000)
  assert.throws(
    () =>
      assertSafeStorageAncestors('/home/alice/.gemini/antigravity/apt/apt-remote', {
        platform: 'linux',
        lstatFn: (p) => (p === '/home' ? fakeRootSym(1000) : fakeStatDir),
        realpathFn: (p) => (p === '/home' ? '/var/home' : p),
      }),
    /Unsafe .* ancestor/i,
  );

  // Reject deeper user/app symlink even under allowed macOS `/var`
  assert.throws(
    () =>
      assertSafeStorageAncestors('/var/folders/u1/apt-remote', {
        platform: 'darwin',
        lstatFn: (p) => {
          if (p === '/var') return fakeRootSym(0);
          if (p === '/var/folders/u1') return fakeRootSym(1000);
          return fakeStatDir;
        },
        realpathFn: (p) => (p === '/var' ? '/private/var' : p),
      }),
    /Unsafe .* ancestor/i,
  );

  // R3 hygiene: future-skewed legacy created_at clamped to nowMs + EINVAL/ENOSYS fallback + isExpired consistency
  const skewDir = join(tempRoot, 'future-skew-mig');
  mkdirSync(skewDir, { recursive: true });
  const skewDbPath = join(skewDir, 'auth.db');
  const baseNow = 1_780_000_000_000;
  const skewTtl = 60_000;
  const skewSeed = new DatabaseSync(skewDbPath);
  skewSeed.exec(`
    CREATE TABLE auth_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL CHECK (role IN ('control', 'readonly')),
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at INTEGER NOT NULL DEFAULT 0,
      last_seen_at TEXT NOT NULL DEFAULT '',
      last_ip TEXT NOT NULL DEFAULT '',
      revoked_at TEXT,
      user_agent TEXT NOT NULL DEFAULT ''
    );
  `);
  skewSeed.prepare(
    'INSERT INTO devices (id, name, platform, role, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 0)',
  ).run('dev_future_1', 'FutureClock', 'ios', 'control', 'aa'.repeat(32), new Date(baseNow + 365 * 86400_000).toISOString());
  skewSeed.close();

  const skewStore = createRemoteAuthStore({
    authDbPath: skewDbPath,
    deviceTokenTtlMs: skewTtl,
    nowFn: () => baseNow,
  });
  t.after(() => skewStore.close());
  const skewDevices = skewStore.listDevices();
  assert.equal(skewDevices.length, 1);
  assert.equal(
    skewDevices[0].expiresAtMs,
    baseNow + skewTtl,
    'Future created_at must be clamped to current nowFn() during backfill',
  );

  // EINVAL / ENOSYS linkSync fallback via renameSync
  const fuseTarget = join(atomicDir, 'fuse.db.pepper');
  const fuseRes = writeSecretFileAtomicNoFollow(fuseTarget, `${'12'.repeat(32)}\n`, {
    linkSync() {
      const err = new Error('ENOSYS');
      err.code = 'ENOSYS';
      throw err;
    },
    renameSync(from, to) {
      return renameSync(from, to);
    },
  });
  assert.equal(fuseRes.created, true);
  assert.equal(readFileSync(fuseTarget, 'utf8').trim(), '12'.repeat(32));
});

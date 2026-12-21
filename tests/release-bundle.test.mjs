import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  APT_BUNDLE_ITEMS,
  BUNDLE_FORMAT_VERSION,
  CORE_REQUIRED_FILES,
  MAX_BUNDLE_COMPRESSED_BYTES,
  MAX_BUNDLE_FILE_BYTES,
  MAX_BUNDLE_FILES,
  buildReleaseBundle,
  collectWhitelistFiles,
  decodeReleaseBundle,
  safePackagePath,
  sha256Hex,
  validateAptManifestsConsistency,
  validateBundleEntriesLayout,
  verifyWrittenBundle,
  writeReleaseBundle,
} from '../lib/release-bundle.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function writeMinimalPluginFixture(dir, { version = '3.1.0', omitDrift = false } = {}) {
  const driftTargets = omitDrift ? CORE_REQUIRED_FILES : DEFAULT_DRIFT_WATCH_FILES;
  const created = new Set();

  const writeRel = (rel, content) => {
    const abs = join(dir, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    created.add(rel);
  };

  writeRel(
    'plugin.json',
    JSON.stringify({ name: 'apt', version, displayName: 'APT', description: 'test' }, null, 2) + '\n',
  );
  writeRel(
    'sidecars/threads/package.json',
    JSON.stringify({ name: 'apt-panel', version, type: 'module', private: true }, null, 2) + '\n',
  );
  writeRel(
    'sidecars/threads/sidecar.json',
    JSON.stringify({ command: 'node', args: ['main.mjs'], display_name: 'APT' }, null, 2) + '\n',
  );
  writeRel(
    'mcp/server.mjs',
    `const SERVER_INFO = {\n  name: 'apt-coordinator',\n  version: '${version}',\n};\n`,
  );
  writeRel('hooks.json', '{"hooks":{}}\n');
  writeRel('mcp_config.json', '{"mcpServers":{}}\n');
  writeRel('LICENSE', 'MIT\n');
  writeRel('README.md', '# APT\n');
  writeRel('README.zh-CN.md', '# APT\n');
  writeRel('assets/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  writeRel('rules/AGENTS.md', '# Rules\n');
  writeRel('skills/coord/SKILL.md', '# Skill\n');
  writeRel('scripts/hook-handler.mjs', 'export default {};\n');
  writeRel('scripts/run-hook.cmd', '@echo off\n');
  writeRel('scripts/run-hook.sh', '#!/bin/sh\nexit 0\n');
  writeRel('sidecars/threads/index.html', '<!doctype html><html></html>\n');
  writeRel('sidecars/threads/theme.css', ':root {}\n');
  writeRel('sidecars/threads/app.js', '// app\n');
  writeRel('sidecars/threads/main.mjs', 'export const ok = true;\n');

  for (const rel of driftTargets) {
    if (created.has(rel)) continue;
    if (rel.endsWith('.json')) {
      writeRel(rel, '{}\n');
    } else if (rel.endsWith('.md')) {
      writeRel(rel, '# doc\n');
    } else {
      writeRel(rel, 'export const stub = true;\n');
    }
  }
}

test('collectWhitelistFiles enforces explicit APT whitelist and strict exclusion list on live repo', () => {
  const files = collectWhitelistFiles(REPO_ROOT);
  assert.ok(files.length > 0 && files.length <= MAX_BUNDLE_FILES);
  assert.ok(Array.isArray(APT_BUNDLE_ITEMS.rootFiles));

  for (const req of [
    'plugin.json',
    'hooks.json',
    'mcp_config.json',
    'LICENSE',
    'README.md',
    'README.zh-CN.md',
    'assets/logo.svg',
    'mcp/server.mjs',
    'rules/AGENTS.md',
    'skills/coord/SKILL.md',
    'scripts/hook-handler.mjs',
    'scripts/run-hook.cmd',
    'scripts/run-hook.sh',
    'sidecars/threads/main.mjs',
    'sidecars/threads/app.js',
    'sidecars/threads/index.html',
    'sidecars/threads/theme.css',
    'sidecars/threads/package.json',
    'sidecars/threads/sidecar.json',
    'lib/net-proxy.mjs',
    'lib/release-bundle.mjs',
    'lib/updater.mjs',
    ...DEFAULT_DRIFT_WATCH_FILES,
  ]) {
    assert.ok(files.includes(req), `Whitelist bundle must include ${req}`);
  }

  for (const forbiddenPrefix of [
    '.git/',
    '.github/',
    '.agents/',
    '.worktrees/',
    '.idea/',
    'ios/',
    'tests/',
    'packages/',
    'dist/',
    'node_modules/',
    'docs/',
    'assets/workflow-',
    'scripts/build-release-bundle.mjs',
    'README.ja.md',
    'README.ko.md',
    'README.es.md',
    'README.fr.md',
    'README.de.md',
    'README.pt.md',
    'README.ru.md',
    'README.it.md',
  ]) {
    const leaked = files.filter((p) => p === forbiddenPrefix || p.startsWith(forbiddenPrefix));
    assert.deepEqual(leaked, [], `Forbidden path leaked into bundle: ${leaked.join(', ')}`);
  }
  assert.equal(files.some((p) => p.split('/').some((seg) => seg.startsWith('.'))), false);
});

test('safePackagePath and validateBundleEntriesLayout block traversal, reserved names, NFC case & prefix collisions', () => {
  assert.equal(safePackagePath('lib/updater.mjs'), 'lib/updater.mjs');
  for (const bad of [
    '',
    '../evil.txt',
    'lib/../secret.mjs',
    'lib\\updater.mjs',
    'C:foo.txt',
    '/etc/passwd',
    '.git/config',
    'lib/.hidden.mjs',
    'lib/file ',
    'lib/dir./a.txt',
    'lib/file.',
    'lib/bad\x01.txt',
    'lib/CON.mjs',
    'lib/NUL',
    'COM1.txt',
    'LPT3.mjs',
  ]) {
    assert.throws(
      () => safePackagePath(bad),
      (err) => err?.code === 'INVALID_BUNDLE_PATH',
      `Expected INVALID_BUNDLE_PATH for ${JSON.stringify(bad)}`,
    );
  }

  assert.throws(
    () => validateBundleEntriesLayout(['lib/Foo.mjs', 'lib/foo.mjs']),
    (err) => err?.code === 'BUNDLE_PATH_COLLISION',
  );
  assert.throws(
    () => validateBundleEntriesLayout(['lib/item', 'lib/item/sub.mjs']),
    (err) => err?.code === 'BUNDLE_PATH_COLLISION',
  );
});

test('validateAptManifestsConsistency checks 3-way APT manifest parity and drift/core required files', () => {
  const dir = makeTestTempDir('apt-rb-manifest-');
  try {
    writeMinimalPluginFixture(dir, { version: '3.2.0' });
    const files = collectWhitelistFiles(dir);
    const map = new Map(files.map((rel) => [rel, readFileSync(join(dir, ...rel.split('/')))]));

    const okMeta = validateAptManifestsConsistency(map, {
      expectedVersion: 'v3.2.0',
      requireAllDriftFiles: true,
    });
    assert.equal(okMeta.version, '3.2.0');

    // Mismatch sidecars/threads/package.json version
    const badPkgMap = new Map(map);
    badPkgMap.set(
      'sidecars/threads/package.json',
      Buffer.from(JSON.stringify({ name: 'apt-panel', version: '3.1.9', type: 'module' })),
    );
    assert.throws(
      () => validateAptManifestsConsistency(badPkgMap),
      (err) => err?.code === 'VERSION_MISMATCH',
    );

    // Mismatch mcp/server.mjs SERVER_INFO.version
    const badMcpMap = new Map(map);
    badMcpMap.set('mcp/server.mjs', Buffer.from("const SERVER_INFO = { name: 'apt-coordinator', version: '3.0.0' };\n"));
    assert.throws(
      () => validateAptManifestsConsistency(badMcpMap),
      (err) => err?.code === 'VERSION_MISMATCH',
    );

    // Missing drift file fails requireAllDriftFiles: true but passes CORE_REQUIRED_FILES
    const missingDriftMap = new Map(map);
    missingDriftMap.delete('lib/model-format.mjs');
    assert.throws(
      () => validateAptManifestsConsistency(missingDriftMap, { requireAllDriftFiles: true }),
      (err) => err?.code === 'MISSING_CORE_FILE',
    );
    assert.equal(validateAptManifestsConsistency(missingDriftMap, { requireAllDriftFiles: false }).version, '3.2.0');
  } finally {
    removeTestTempDir(dir);
  }
});

test('buildReleaseBundle, decodeReleaseBundle, writeReleaseBundle & verifyWrittenBundle complete 3-stage verification and reject tampering/limits', (t) => {
  const workDir = makeTestTempDir('apt-rb-roundtrip-');
  t.after(() => removeTestTempDir(workDir));

  const outDir = join(workDir, 'dist');
  const targetDir = join(workDir, 'target');

  const built = buildReleaseBundle({
    rootDir: REPO_ROOT,
    outDir,
    writeFiles: true,
    includeZip: true,
  });

  assert.equal(built.ok, true);
  assert.equal(built.format, BUNDLE_FORMAT_VERSION);
  assert.ok(built.fileCount >= DEFAULT_DRIFT_WATCH_FILES.length);
  assert.ok(built.compressedBytes > 0 && built.compressedBytes <= MAX_BUNDLE_COMPRESSED_BYTES);

  const gzBuf = readFileSync(built.bundlePath);
  const shaLine = readFileSync(built.checksumPath, 'utf8').trim();
  const [shaFromFile, namedFile] = shaLine.split(/\s+/);
  assert.equal(shaFromFile, built.bundleSha256);
  assert.equal(namedFile, built.bundleFileName);

  // ZIP sanity: local file header + End of Central Directory signatures
  const zipBuf = readFileSync(built.zipPath);
  assert.equal(zipBuf.subarray(0, 4).toString('binary'), 'PK\x03\x04');
  assert.ok(zipBuf.includes(Buffer.from('PK\x05\x06')));

  // R1 P1-3: Default decodeReleaseBundle requires valid 64-hex expectedSha256; allowUnverifiedSha256 overrides
  assert.throws(
    () => decodeReleaseBundle(gzBuf),
    (err) => err?.code === 'BUNDLE_SHA256_REQUIRED',
  );
  assert.throws(
    () => decodeReleaseBundle(gzBuf, { expectedSha256: '   ' }),
    (err) => err?.code === 'BUNDLE_SHA256_REQUIRED',
  );
  const unverifiedDecoded = decodeReleaseBundle(gzBuf, { allowUnverifiedSha256: true });
  assert.equal(unverifiedDecoded.entries.length, built.fileCount);

  // Stage 2 decode + SHA-256 + version + all drift files check
  const decoded = decodeReleaseBundle(gzBuf, {
    expectedSha256: shaFromFile,
    expectedVersion: built.version,
    requireAllDriftFiles: true,
  });
  assert.equal(decoded.entries.length, built.fileCount);

  // Reject Stage 1 tampered compressed bundle
  const tamperedGz = Buffer.from(gzBuf);
  tamperedGz[tamperedGz.length - 1] ^= 0xff;
  assert.throws(
    () => decodeReleaseBundle(tamperedGz, { expectedSha256: shaFromFile }),
    (err) => err?.code === 'BUNDLE_SHA256_MISMATCH',
  );

  // Reject Stage 2 entry SHA-256 mismatch (same byte length preserves size check) and size mismatch
  const parsedInner = JSON.parse(gunzipSync(gzBuf).toString('utf8'));
  const targetEntry = parsedInner.files.find((f) => f.path === 'LICENSE');
  const origRaw = Buffer.from(targetEntry.contentBase64, 'base64');
  const flipped = Buffer.from(origRaw);
  flipped[0] ^= 0x01;
  targetEntry.contentBase64 = flipped.toString('base64');
  const reZippedBadSha = gzipSync(Buffer.from(JSON.stringify(parsedInner), 'utf8'));
  assert.throws(
    () =>
      decodeReleaseBundle(reZippedBadSha, {
        expectedSha256: sha256Hex(reZippedBadSha),
      }),
    (err) => err?.code === 'FILE_SHA256_MISMATCH',
  );
  targetEntry.contentBase64 = Buffer.from('TAMPERED\n').toString('base64');
  const reZippedBadSize = gzipSync(Buffer.from(JSON.stringify(parsedInner), 'utf8'));
  assert.throws(
    () =>
      decodeReleaseBundle(reZippedBadSize, {
        expectedSha256: sha256Hex(reZippedBadSize),
      }),
    (err) => err?.code === 'BUNDLE_SIZE_MISMATCH',
  );

  // R1 P1-3: malformed/whitespace/non-canonical Base64, missing/invalid size, mismatched top-level totalFiles/totalBytes
  for (const badB64 of ['ABCD ', 'AB=C', '===', `${Buffer.from('LICENSE').toString('base64')}==`, 'TElDRU5TRF==']) {
    const mutated = JSON.parse(gunzipSync(gzBuf).toString('utf8'));
    mutated.files.find((f) => f.path === 'LICENSE').contentBase64 = badB64;
    const gzMut = gzipSync(Buffer.from(JSON.stringify(mutated), 'utf8'));
    assert.throws(
      () => decodeReleaseBundle(gzMut, { expectedSha256: sha256Hex(gzMut) }),
      (err) => err?.code === 'INVALID_BUNDLE_ENTRY',
    );
  }
  for (const badSize of [undefined, -1, 1.5, '123']) {
    const mutated = JSON.parse(gunzipSync(gzBuf).toString('utf8'));
    mutated.files.find((f) => f.path === 'LICENSE').size = badSize;
    const gzMut = gzipSync(Buffer.from(JSON.stringify(mutated), 'utf8'));
    assert.throws(
      () => decodeReleaseBundle(gzMut, { expectedSha256: sha256Hex(gzMut) }),
      (err) => err?.code === 'INVALID_BUNDLE_ENTRY',
    );
  }
  {
    const mutated = JSON.parse(gunzipSync(gzBuf).toString('utf8'));
    mutated.totalFiles += 1;
    const gzMut = gzipSync(Buffer.from(JSON.stringify(mutated), 'utf8'));
    assert.throws(
      () => decodeReleaseBundle(gzMut, { expectedSha256: sha256Hex(gzMut) }),
      (err) => err?.code === 'INVALID_BUNDLE_MANIFEST',
    );
  }
  {
    const mutated = JSON.parse(gunzipSync(gzBuf).toString('utf8'));
    mutated.totalBytes += 10;
    const gzMut = gzipSync(Buffer.from(JSON.stringify(mutated), 'utf8'));
    assert.throws(
      () => decodeReleaseBundle(gzMut, { expectedSha256: sha256Hex(gzMut) }),
      (err) => err?.code === 'BUNDLE_SIZE_MISMATCH',
    );
  }

  // Decompression bomb > 48MB limit test
  const bombPayload = Buffer.alloc(49 * 1024 * 1024, 0x41);
  const bombGz = gzipSync(bombPayload);
  assert.throws(
    () => decodeReleaseBundle(bombGz, { expectedSha256: sha256Hex(bombGz) }),
    (err) => err?.code === 'BUNDLE_LIMIT_EXCEEDED',
  );

  // Stage 3 write & verify
  const written = writeReleaseBundle(decoded, targetDir);
  assert.equal(written.ok, true);
  assert.equal(written.fileCount, decoded.entries.length);

  const verified = verifyWrittenBundle(decoded, targetDir);
  assert.equal(verified.ok, true);
  assert.equal(verified.verifiedFiles, decoded.entries.length);

  // Post-write disk tamper detection (both size tamper and same-size content tamper)
  const origLicense = readFileSync(join(targetDir, 'LICENSE'), 'utf8');
  writeFileSync(join(targetDir, 'LICENSE'), `X${origLicense.slice(1)}`, 'utf8');
  assert.throws(
    () => verifyWrittenBundle(decoded, targetDir),
    (err) => err?.code === 'VERIFY_WRITTEN_SHA256_MISMATCH',
  );
  writeFileSync(join(targetDir, 'LICENSE'), 'MODIFIED ON DISK\n', 'utf8');
  assert.throws(
    () => verifyWrittenBundle(decoded, targetDir),
    (err) => err?.code === 'VERIFY_WRITTEN_SIZE_MISMATCH',
  );
});

test('buildReleaseBundle rejects symlinks and enforces file count / byte caps, and CLI builds cleanly', (t) => {
  const workDir = makeTestTempDir('apt-rb-limits-');
  t.after(() => removeTestTempDir(workDir));

  // 1. Over > 500 files limit
  const manyDir = join(workDir, 'many');
  writeMinimalPluginFixture(manyDir, { version: '3.1.0' });
  for (let i = 0; i < MAX_BUNDLE_FILES + 10; i += 1) {
    const f = join(manyDir, 'lib', `extra-${i}.mjs`);
    writeFileSync(f, 'export const n = 1;\n', 'utf8');
  }
  assert.throws(
    () => buildReleaseBundle({ rootDir: manyDir }),
    (err) => err?.code === 'BUNDLE_LIMIT_EXCEEDED',
  );

  // 2. Single file > 8MB limit
  const bigFileDir = join(workDir, 'bigfile');
  writeMinimalPluginFixture(bigFileDir, { version: '3.1.0' });
  writeFileSync(join(bigFileDir, 'lib', 'oversized.mjs'), Buffer.alloc(MAX_BUNDLE_FILE_BYTES + 1, 0x20));
  assert.throws(
    () => buildReleaseBundle({ rootDir: bigFileDir }),
    (err) => err?.code === 'BUNDLE_LIMIT_EXCEEDED',
  );

  // 3. Symlink / junction rejection inside fixture tree (using junction on Windows, dir symlink on POSIX)
  const symDir = join(workDir, 'symlink-tree');
  const outsideDir = join(workDir, 'outside-secret');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.mjs'), 'export const s = 1;\n', 'utf8');
  writeMinimalPluginFixture(symDir, { version: '3.1.0' });
  const linkPath = join(symDir, 'lib', 'link-escape');
  symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
  assert.throws(
    () => collectWhitelistFiles(symDir),
    (err) => err?.code === 'BUNDLE_SYMLINK_FORBIDDEN',
  );

  // 4. Target symlink defense in writeReleaseBundle & verifyWrittenBundle (intermediate parent dir symlink/junction)
  const safeBuild = buildReleaseBundle({ rootDir: REPO_ROOT });
  const decoded = decodeReleaseBundle(safeBuild.gzBuffer, { expectedSha256: safeBuild.bundleSha256 });
  const symTarget = join(workDir, 'target-with-symlink');
  mkdirSync(symTarget, { recursive: true });
  symlinkSync(outsideDir, join(symTarget, 'lib'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(
    () => writeReleaseBundle(decoded, symTarget),
    (err) => err?.code === 'BUNDLE_SYMLINK_FORBIDDEN',
  );
  // Also write cleanly first, then swap an exactFile's intermediate parent (`rules`) with a junction -> verifyWrittenBundle rejects!
  const verifyTarget = join(workDir, 'verify-sym-parent');
  writeReleaseBundle(decoded, verifyTarget);
  const rulesEscapeDir = join(workDir, 'rules-escape');
  mkdirSync(rulesEscapeDir, { recursive: true });
  writeFileSync(join(rulesEscapeDir, 'AGENTS.md'), readFileSync(join(verifyTarget, 'rules', 'AGENTS.md')));
  rmSync(join(verifyTarget, 'rules'), { recursive: true, force: true });
  symlinkSync(rulesEscapeDir, join(verifyTarget, 'rules'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(
    () => verifyWrittenBundle(decoded, verifyTarget),
    (err) => err?.code === 'BUNDLE_SYMLINK_FORBIDDEN',
  );

  // Also test collectWhitelistFiles rejects intermediate parent dir symlink in exactFiles (`rules`) & rootFiles (`scripts`)
  const exactSymFixture = join(workDir, 'exact-sym-fixture');
  writeMinimalPluginFixture(exactSymFixture, { version: '3.1.0' });
  rmSync(join(exactSymFixture, 'rules'), { recursive: true, force: true });
  symlinkSync(rulesEscapeDir, join(exactSymFixture, 'rules'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(
    () => collectWhitelistFiles(exactSymFixture),
    (err) => err?.code === 'BUNDLE_SYMLINK_FORBIDDEN',
  );

  const scriptEscapeDir = join(workDir, 'scripts-escape');
  mkdirSync(scriptEscapeDir, { recursive: true });
  writeFileSync(join(scriptEscapeDir, 'hook-handler.mjs'), '// escape\n', 'utf8');
  writeFileSync(join(scriptEscapeDir, 'run-hook.cmd'), '@echo off\n', 'utf8');
  writeFileSync(join(scriptEscapeDir, 'run-hook.sh'), '#!/bin/sh\n', 'utf8');
  const scriptSymFixture = join(workDir, 'script-sym-fixture');
  writeMinimalPluginFixture(scriptSymFixture, { version: '3.1.0' });
  rmSync(join(scriptSymFixture, 'scripts'), { recursive: true, force: true });
  symlinkSync(scriptEscapeDir, join(scriptSymFixture, 'scripts'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(
    () => collectWhitelistFiles(scriptSymFixture),
    (err) => err?.code === 'BUNDLE_SYMLINK_FORBIDDEN',
  );

  // R2 P2-1: intermediate parent dir symlink/junction on recursiveDir (`sidecars` -> `sidecars/threads`) is rejected
  const sidecarsEscapeDir = join(workDir, 'sidecars-escape');
  mkdirSync(join(sidecarsEscapeDir, 'threads'), { recursive: true });
  writeFileSync(join(sidecarsEscapeDir, 'threads', 'package.json'), JSON.stringify({ name: 'apt-panel', version: '3.1.0', type: 'module' }) + '\n', 'utf8');
  writeFileSync(join(sidecarsEscapeDir, 'threads', 'sidecar.json'), JSON.stringify({ version: '3.1.0' }) + '\n', 'utf8');
  writeFileSync(join(sidecarsEscapeDir, 'threads', 'app.js'), '// app\n', 'utf8');
  const sidecarSymFixture = join(workDir, 'sidecars-sym-fixture');
  writeMinimalPluginFixture(sidecarSymFixture, { version: '3.1.0' });
  rmSync(join(sidecarSymFixture, 'sidecars'), { recursive: true, force: true });
  symlinkSync(sidecarsEscapeDir, join(sidecarSymFixture, 'sidecars'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(
    () => collectWhitelistFiles(sidecarSymFixture),
    (err) => err?.code === 'BUNDLE_SYMLINK_FORBIDDEN',
  );

  // R2 P1-1: release-bundle.yml places `--clobber` before `--` in `gh release upload` & enforces strict index LF
  const workflowSrc = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'release-bundle.yml'), 'utf8');
  let checkedGitIndex = false;
  try {
    const eolOut = execFileSync(
      'git',
      ['ls-files', '--eol', '--', '.github/workflows/release-bundle.yml'],
      { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
    ).trim();
    if (eolOut) {
      assert.match(eolOut, /\bi\/lf\b/, `Expected Git index i/lf for release-bundle.yml: ${eolOut}`);
      const indexContent = execFileSync(
        'git',
        ['show', ':0:.github/workflows/release-bundle.yml'],
        { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
      );
      assert.equal(indexContent.includes('\r'), false, 'Git index for release-bundle.yml must use strict LF');
      checkedGitIndex = true;
    }
  } catch (err) {
    if (err?.name === 'AssertionError' || err?.code === 'ERR_ASSERTION') throw err;
  }
  if (!checkedGitIndex) {
    assert.equal(workflowSrc.includes('\r'), false, 'release-bundle.yml must use strict LF');
  }
  const uploadLine = workflowSrc
    .split(/\r?\n/)
    .find((line) => line.includes('gh release upload'));
  assert.ok(uploadLine, 'Must contain gh release upload command');
  const clobberIdx = uploadLine.indexOf('--clobber');
  const doubleDashIdx = uploadLine.indexOf(' -- ');
  assert.ok(clobberIdx !== -1 && doubleDashIdx !== -1 && clobberIdx < doubleDashIdx, `Expected --clobber before -- in: ${uploadLine}`);

  // 5. CLI invocation outputs valid JSON and artifact files into temp outDir
  const cliOut = join(workDir, 'cli-dist');
  const stdout = execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'build-release-bundle.mjs'), cliOut], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv({}, { tempRoot: workDir }),
    encoding: 'utf8',
    windowsHide: true,
  });
  const cliSummary = JSON.parse(stdout);
  assert.equal(cliSummary.ok, true);
  assert.ok(statSync(cliSummary.bundlePath).size === cliSummary.compressedBytes);
  assert.ok(statSync(cliSummary.checksumPath).size > 0);
  unlinkSync(cliSummary.bundlePath);
  unlinkSync(cliSummary.checksumPath);
});

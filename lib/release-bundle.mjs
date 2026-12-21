import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

let cachedDefaultDriftWatchFiles = null;
function getDefaultDriftWatchFiles() {
  if (cachedDefaultDriftWatchFiles) return cachedDefaultDriftWatchFiles;
  const req = createRequire(import.meta.url);
  const mod = req('./version-drift.mjs');
  if (!Array.isArray(mod?.DEFAULT_DRIFT_WATCH_FILES)) {
    throw makeBundleError('Unable to load DEFAULT_DRIFT_WATCH_FILES', 'INVALID_BUNDLE_MANIFEST');
  }
  cachedDefaultDriftWatchFiles = mod.DEFAULT_DRIFT_WATCH_FILES;
  return cachedDefaultDriftWatchFiles;
}

export const BUNDLE_FORMAT_VERSION = 'apt-release-bundle-v1';
export const MAX_BUNDLE_FILES = 500;
export const MAX_BUNDLE_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_BUNDLE_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_BUNDLE_COMPRESSED_BYTES = 16 * 1024 * 1024;
export const MAX_BUNDLE_GUNZIP_OUTPUT_BYTES = 48 * 1024 * 1024;

const STRICT_SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
const STRICT_BASE64_CHARS_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

export const APT_BUNDLE_ITEMS = Object.freeze({
  rootFiles: Object.freeze([
    'plugin.json',
    'hooks.json',
    'mcp_config.json',
    'LICENSE',
    'README.md',
    'README.zh-CN.md',
  ]),
  exactFiles: Object.freeze([
    'assets/logo.svg',
    'mcp/server.mjs',
    'rules/AGENTS.md',
    'skills/coord/SKILL.md',
  ]),
  recursiveDirs: Object.freeze(['lib', 'sidecars/threads']),
  scriptsRuntimeAllowlist: Object.freeze([
    'scripts/hook-handler.mjs',
    'scripts/run-hook.cmd',
    'scripts/run-hook.sh',
    'scripts/update-worker.mjs',
    'scripts/run-update-worker.cmd',
  ]),
});

export const CORE_REQUIRED_FILES = Object.freeze([
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'sidecars/threads/main.mjs',
  'sidecars/threads/app.js',
  'sidecars/threads/index.html',
  'sidecars/threads/theme.css',
  'sidecars/threads/package.json',
  'sidecars/threads/sidecar.json',
  'mcp/server.mjs',
  'lib/updater.mjs',
  'lib/version-drift.mjs',
  'lib/net-proxy.mjs',
  'lib/release-bundle.mjs',
  'scripts/hook-handler.mjs',
  'scripts/run-hook.cmd',
  'scripts/run-hook.sh',
]);

const SKIP_DIR_ENTRY_NAMES = new Set(['.data', '.agents', 'node_modules', '.DS_Store', 'Thumbs.db']);

function makeBundleError(message, code = 'RELEASE_BUNDLE_ERROR') {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function stripLeadingV(v) {
  return String(v || '').trim().replace(/^v/i, '');
}

/**
 * Validate and normalize a bundle-relative POSIX path.
 * Rejects traversal, backslashes, colons, leading slashes, hidden segments,
 * trailing spaces/dots, control characters, and Windows reserved device names.
 */
export function safePackagePath(rawRelPath) {
  if (typeof rawRelPath !== 'string' || !rawRelPath) {
    throw makeBundleError('Bundle path must be a non-empty string.', 'INVALID_BUNDLE_PATH');
  }
  if (/[\x00-\x1f\x7f]/.test(rawRelPath)) {
    throw makeBundleError(`Bundle path contains control characters: ${rawRelPath}`, 'INVALID_BUNDLE_PATH');
  }
  if (rawRelPath.includes('\\') || rawRelPath.includes(':') || rawRelPath.startsWith('/')) {
    throw makeBundleError(`Unsafe bundle path syntax: ${rawRelPath}`, 'INVALID_BUNDLE_PATH');
  }

  const normalized = rawRelPath.normalize('NFC');
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw makeBundleError(`Invalid bundle path segment in "${rawRelPath}"`, 'INVALID_BUNDLE_PATH');
    }
    if (seg.startsWith('.')) {
      throw makeBundleError(`Hidden segment forbidden in bundle path: "${rawRelPath}"`, 'INVALID_BUNDLE_PATH');
    }
    if (/[ .]$/.test(seg)) {
      throw makeBundleError(`Trailing space or dot forbidden in bundle path: "${rawRelPath}"`, 'INVALID_BUNDLE_PATH');
    }
    const baseName = seg.split('.')[0].toUpperCase();
    if (WINDOWS_RESERVED_NAMES.has(baseName)) {
      throw makeBundleError(`Windows reserved device name forbidden in bundle path: "${rawRelPath}"`, 'INVALID_BUNDLE_PATH');
    }
  }
  return normalized;
}

/**
 * Validate that bundle paths have no NFC case-insensitive duplicates or file/dir prefix collisions.
 */
export function validateBundleEntriesLayout(paths) {
  const seenFoldedFiles = new Set();
  const fileSet = new Set();
  const dirSet = new Set();

  for (const rawPath of paths) {
    const safePath = safePackagePath(rawPath);
    const folded = safePath.toLowerCase();
    if (seenFoldedFiles.has(folded)) {
      throw makeBundleError(`Case/NFC duplicate path collision in bundle: ${safePath}`, 'BUNDLE_PATH_COLLISION');
    }
    seenFoldedFiles.add(folded);
    fileSet.add(folded);

    const parts = folded.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      dirSet.add(parts.slice(0, i).join('/'));
    }
  }

  for (const f of fileSet) {
    if (dirSet.has(f)) {
      throw makeBundleError(`File/directory prefix collision in bundle: ${f}`, 'BUNDLE_PATH_COLLISION');
    }
  }
}

function assertNoSymlinkPathComponents(rootDir, relPosixPath, { expectDirectory = false } = {}) {
  const rootLst = lstatSync(rootDir);
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    throw makeBundleError(`Root directory must be a real non-symlink directory: ${rootDir}`, 'BUNDLE_SYMLINK_FORBIDDEN');
  }
  const realRoot = realpathSync(rootDir);
  const segs = relPosixPath.split('/');
  let cur = rootDir;
  for (let i = 0; i < segs.length; i += 1) {
    cur = join(cur, segs[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw makeBundleError(`Missing bundle file or directory: ${relPosixPath}`, 'MISSING_BUNDLE_FILE');
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw makeBundleError(`Symlink forbidden in bundle input: ${relPosixPath}`, 'BUNDLE_SYMLINK_FORBIDDEN');
    }
    const isLast = i === segs.length - 1;
    if (isLast) {
      if (expectDirectory ? !st.isDirectory() : !st.isFile()) {
        throw makeBundleError(
          `Expected regular ${expectDirectory ? 'directory' : 'file'} in bundle input: ${relPosixPath}`,
          'INVALID_BUNDLE_INPUT',
        );
      }
    } else if (!st.isDirectory()) {
      throw makeBundleError(`Expected regular directory in bundle path: ${relPosixPath}`, 'INVALID_BUNDLE_INPUT');
    }
  }
  const realTarget = realpathSync(cur);
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const prefix = normRoot.endsWith('\\') || normRoot.endsWith('/') ? normRoot : `${normRoot}${process.platform === 'win32' ? '\\' : '/'}`;
  if (!normTarget.startsWith(prefix)) {
    throw makeBundleError(`Path escapes plugin root after realpath: ${relPosixPath}`, 'BUNDLE_PATH_ESCAPE');
  }
}

function collectDirFiles(rootDir, relDir, outPaths) {
  const absDir = join(rootDir, ...relDir.split('/'));
  if (!existsSync(absDir)) {
    throw makeBundleError(`Required bundle directory missing: ${relDir}`, 'MISSING_BUNDLE_FILE');
  }
  const dirLst = lstatSync(absDir);
  if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    throw makeBundleError(`Bundle directory must not be a symlink: ${relDir}`, 'BUNDLE_SYMLINK_FORBIDDEN');
  }
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const ent of entries) {
    const name = ent.name;
    if (SKIP_DIR_ENTRY_NAMES.has(name) || name.startsWith('.')) {
      continue;
    }
    if (/\.db(?:-wal|-shm)?$/i.test(name) || /\.log$/i.test(name)) {
      continue;
    }
    const relChild = `${relDir}/${name}`;
    const absChild = join(absDir, name);
    const st = lstatSync(absChild);
    if (st.isSymbolicLink()) {
      throw makeBundleError(`Symlink forbidden inside bundle directory: ${relChild}`, 'BUNDLE_SYMLINK_FORBIDDEN');
    }
    if (st.isDirectory()) {
      collectDirFiles(rootDir, relChild, outPaths);
    } else if (st.isFile()) {
      outPaths.push(safePackagePath(relChild));
    }
  }
}

/**
 * Collect the exact whitelisted relative paths for an APT release bundle.
 */
export function collectWhitelistFiles(rootDir) {
  const resolvedRoot = resolve(rootDir);
  const collected = [];

  for (const rel of APT_BUNDLE_ITEMS.rootFiles) {
    const safeRel = safePackagePath(rel);
    assertNoSymlinkPathComponents(resolvedRoot, safeRel);
    collected.push(safeRel);
  }

  for (const rel of APT_BUNDLE_ITEMS.exactFiles) {
    const safeRel = safePackagePath(rel);
    assertNoSymlinkPathComponents(resolvedRoot, safeRel);
    collected.push(safeRel);
  }

  for (const relDir of APT_BUNDLE_ITEMS.recursiveDirs) {
    const safeDir = safePackagePath(relDir);
    assertNoSymlinkPathComponents(resolvedRoot, safeDir, { expectDirectory: true });
    collectDirFiles(resolvedRoot, safeDir, collected);
  }

  for (const rel of APT_BUNDLE_ITEMS.scriptsRuntimeAllowlist) {
    const safeRel = safePackagePath(rel);
    assertNoSymlinkPathComponents(resolvedRoot, safeRel);
    collected.push(safeRel);
  }

  validateBundleEntriesLayout(collected);
  return [...new Set(collected)].sort();
}

function parseJsonBuffer(buf, label) {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw makeBundleError(`Invalid JSON in ${label}: ${err?.message || 'parse failed'}`, 'INVALID_BUNDLE_MANIFEST');
  }
}

/**
 * Verify APT three-way manifest consistency and required file coverage.
 */
export function validateAptManifestsConsistency(
  fileBufferMap,
  { expectedVersion = '', requireAllDriftFiles = false } = {},
) {
  const pluginBuf = fileBufferMap.get('plugin.json');
  const panelPkgBuf = fileBufferMap.get('sidecars/threads/package.json');
  const sidecarBuf = fileBufferMap.get('sidecars/threads/sidecar.json');
  const mcpBuf = fileBufferMap.get('mcp/server.mjs');

  if (!pluginBuf) throw makeBundleError('Bundle missing plugin.json', 'MISSING_CORE_FILE');
  if (!panelPkgBuf) throw makeBundleError('Bundle missing sidecars/threads/package.json', 'MISSING_CORE_FILE');
  if (!sidecarBuf) throw makeBundleError('Bundle missing sidecars/threads/sidecar.json', 'MISSING_CORE_FILE');
  if (!mcpBuf) throw makeBundleError('Bundle missing mcp/server.mjs', 'MISSING_CORE_FILE');

  const pluginJson = parseJsonBuffer(pluginBuf, 'plugin.json');
  if (String(pluginJson?.name || '').trim() !== 'apt') {
    throw makeBundleError(`plugin.json name must be "apt", got ${JSON.stringify(pluginJson?.name)}`, 'INVALID_BUNDLE_MANIFEST');
  }
  const version = String(pluginJson?.version || '').trim();
  if (!STRICT_SEMVER_RE.test(version)) {
    throw makeBundleError(`plugin.json version must be strict SemVer, got "${version}"`, 'INVALID_BUNDLE_MANIFEST');
  }
  if (expectedVersion && stripLeadingV(expectedVersion) !== version) {
    throw makeBundleError(
      `Bundle version "${version}" does not match expected version "${stripLeadingV(expectedVersion)}"`,
      'VERSION_MISMATCH',
    );
  }

  const panelPkg = parseJsonBuffer(panelPkgBuf, 'sidecars/threads/package.json');
  if (String(panelPkg?.name || '').trim() !== 'apt-panel') {
    throw makeBundleError(`sidecars/threads/package.json name must be "apt-panel", got ${JSON.stringify(panelPkg?.name)}`, 'INVALID_BUNDLE_MANIFEST');
  }
  if (String(panelPkg?.type || '').trim() !== 'module') {
    throw makeBundleError('sidecars/threads/package.json type must be "module"', 'INVALID_BUNDLE_MANIFEST');
  }
  if (panelPkg?.dependencies && Object.keys(panelPkg.dependencies).length > 0) {
    throw makeBundleError('sidecars/threads/package.json must have zero runtime dependencies', 'INVALID_BUNDLE_MANIFEST');
  }
  if (String(panelPkg?.version || '').trim() !== version) {
    throw makeBundleError(
      `sidecars/threads/package.json version "${panelPkg?.version}" does not match plugin.json "${version}"`,
      'VERSION_MISMATCH',
    );
  }

  const sidecarJson = parseJsonBuffer(sidecarBuf, 'sidecars/threads/sidecar.json');
  if (
    String(sidecarJson?.command || '').trim() !== 'node' ||
    !Array.isArray(sidecarJson?.args) ||
    !sidecarJson.args.includes('main.mjs')
  ) {
    throw makeBundleError('sidecars/threads/sidecar.json has invalid command/args configuration', 'INVALID_BUNDLE_MANIFEST');
  }
  if (sidecarJson.version !== undefined && String(sidecarJson.version).trim() !== version) {
    throw makeBundleError(
      `sidecars/threads/sidecar.json version "${sidecarJson.version}" does not match plugin.json "${version}"`,
      'VERSION_MISMATCH',
    );
  }

  const mcpText = mcpBuf.toString('utf8');
  const mcpVerMatch = mcpText.match(/const\s+SERVER_INFO\s*=\s*\{[\s\S]*?\bversion\s*:\s*['"]([^'"]+)['"]/);
  if (!mcpVerMatch || mcpVerMatch[1] !== version) {
    throw makeBundleError(
      `mcp/server.mjs SERVER_INFO.version (${mcpVerMatch?.[1] || 'missing'}) does not match plugin.json "${version}"`,
      'VERSION_MISMATCH',
    );
  }

  const requiredSet = requireAllDriftFiles ? getDefaultDriftWatchFiles() : CORE_REQUIRED_FILES;
  for (const reqRel of requiredSet) {
    if (!fileBufferMap.has(reqRel)) {
      throw makeBundleError(`Bundle missing required file: ${reqRel}`, 'MISSING_CORE_FILE');
    }
  }

  return {
    name: 'apt',
    version,
    panelName: 'apt-panel',
    sidecarDisplayName: String(sidecarJson?.display_name || 'APT'),
  };
}

// ---------- Zero-dependency Stored ZIP builder ----------
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createStoredZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.path, 'utf8');
    const dataBuf = entry.buffer;
    const crc = crc32(dataBuf);
    const size = dataBuf.length;

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4); // version needed
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHdr.writeUInt16LE(0, 8); // method: store
    localHdr.writeUInt16LE(0, 10); // mod time
    localHdr.writeUInt16LE(0x5421, 12); // mod date
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(size, 18);
    localHdr.writeUInt32LE(size, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28); // extra len

    localParts.push(localHdr, nameBuf, dataBuf);

    const extAttr = entry.mode === '0755' ? (0o100755 << 16) >>> 0 : (0o100644 << 16) >>> 0;
    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(0x0314, 4); // version made by (UNIX)
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0x0800, 8);
    centralHdr.writeUInt16LE(0, 10);
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0x5421, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(size, 20);
    centralHdr.writeUInt32LE(size, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(extAttr, 38);
    centralHdr.writeUInt32LE(offset, 42);

    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + size;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function writeFileAtomicBin(targetPath, buffer, mode = undefined) {
  const parent = dirname(targetPath);
  mkdirSync(parent, { recursive: true });
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = `${targetPath}.${nonce}.tmp`;
  writeFileSync(tmpPath, buffer, {
    flag: 'wx',
    ...(mode !== undefined ? { mode } : {}),
  });
  try {
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

/**
 * Build a verified `.bundle.gz` + `.sha256` (and optional `.zip`) release artifact.
 */
export function buildReleaseBundle({
  rootDir,
  outDir = '',
  writeFiles = false,
  expectedVersion = '',
  includeZip = false,
} = {}) {
  const resolvedRoot = resolve(String(rootDir || ''));
  if (!resolvedRoot || !existsSync(resolvedRoot)) {
    throw makeBundleError(`Plugin root does not exist: ${resolvedRoot}`, 'INVALID_PLUGIN_ROOT');
  }

  const relPaths = collectWhitelistFiles(resolvedRoot);
  if (relPaths.length === 0 || relPaths.length > MAX_BUNDLE_FILES) {
    throw makeBundleError(
      `Bundle file count (${relPaths.length}) outside allowed range 1..${MAX_BUNDLE_FILES}`,
      'BUNDLE_LIMIT_EXCEEDED',
    );
  }

  const fileBufferMap = new Map();
  const fileRecords = [];
  let totalBytes = 0;

  for (const rel of relPaths) {
    assertNoSymlinkPathComponents(resolvedRoot, rel);
    const absPath = join(resolvedRoot, ...rel.split('/'));
    const st = lstatSync(absPath);
    if (st.size > MAX_BUNDLE_FILE_BYTES) {
      throw makeBundleError(`File exceeds 8 MB single-file limit: ${rel} (${st.size} B)`, 'BUNDLE_LIMIT_EXCEEDED');
    }
    const buf = readFileSync(absPath);
    if (buf.length > MAX_BUNDLE_FILE_BYTES) {
      throw makeBundleError(`File exceeds 8 MB single-file limit: ${rel}`, 'BUNDLE_LIMIT_EXCEEDED');
    }
    totalBytes += buf.length;
    if (totalBytes > MAX_BUNDLE_UNCOMPRESSED_BYTES) {
      throw makeBundleError(`Bundle uncompressed size exceeds 32 MB limit`, 'BUNDLE_LIMIT_EXCEEDED');
    }
    const isExec = rel.endsWith('.sh') || (process.platform !== 'win32' && Boolean(st.mode & 0o111));
    fileBufferMap.set(rel, buf);
    fileRecords.push({
      path: rel,
      size: buf.length,
      sha256: sha256Hex(buf),
      mode: isExec ? '0755' : '0644',
      buffer: buf,
    });
  }

  const manifestMeta = validateAptManifestsConsistency(fileBufferMap, {
    expectedVersion,
    requireAllDriftFiles: true,
  });

  const payloadObj = {
    format: BUNDLE_FORMAT_VERSION,
    name: manifestMeta.name,
    version: manifestMeta.version,
    createdAt: new Date().toISOString(),
    totalFiles: fileRecords.length,
    totalBytes,
    files: fileRecords.map((r) => ({
      path: r.path,
      size: r.size,
      sha256: r.sha256,
      mode: r.mode,
      contentBase64: r.buffer.toString('base64'),
    })),
  };

  const rawJsonBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const gzBuffer = gzipSync(rawJsonBuf, { level: 9 });
  if (gzBuffer.length > MAX_BUNDLE_COMPRESSED_BYTES) {
    throw makeBundleError(
      `Compressed bundle exceeds 16 MB limit (${gzBuffer.length} B)`,
      'BUNDLE_LIMIT_EXCEEDED',
    );
  }

  const bundleSha256 = sha256Hex(gzBuffer);
  const bundleFileName = `apt-v${manifestMeta.version}.bundle.gz`;
  const checksumFileName = `${bundleFileName}.sha256`;
  const checksumText = `${bundleSha256}  ${bundleFileName}\n`;

  let zipBuffer = null;
  let zipSha256 = '';
  let zipFileName = '';
  let zipChecksumText = '';
  if (includeZip) {
    zipFileName = `apt-v${manifestMeta.version}.zip`;
    zipBuffer = createStoredZipBuffer(fileRecords);
    zipSha256 = sha256Hex(zipBuffer);
    zipChecksumText = `${zipSha256}  ${zipFileName}\n`;
  }

  let bundlePath = '';
  let checksumPath = '';
  let zipPath = '';
  let zipChecksumPath = '';
  if (writeFiles && outDir) {
    const resolvedOut = resolve(outDir);
    mkdirSync(resolvedOut, { recursive: true });
    bundlePath = join(resolvedOut, bundleFileName);
    checksumPath = join(resolvedOut, checksumFileName);
    writeFileAtomicBin(bundlePath, gzBuffer);
    writeFileAtomicBin(checksumPath, Buffer.from(checksumText, 'utf8'));
    if (includeZip && zipBuffer) {
      zipPath = join(resolvedOut, zipFileName);
      zipChecksumPath = join(resolvedOut, `${zipFileName}.sha256`);
      writeFileAtomicBin(zipPath, zipBuffer);
      writeFileAtomicBin(zipChecksumPath, Buffer.from(zipChecksumText, 'utf8'));
    }
  }

  return {
    ok: true,
    format: BUNDLE_FORMAT_VERSION,
    version: manifestMeta.version,
    bundleFileName,
    checksumFileName,
    bundlePath,
    checksumPath,
    bundleSha256,
    checksumText,
    fileCount: fileRecords.length,
    totalBytes,
    compressedBytes: gzBuffer.length,
    gzBuffer,
    manifest: manifestMeta,
    files: fileRecords.map((r) => ({ path: r.path, size: r.size, sha256: r.sha256, mode: r.mode })),
    ...(includeZip
      ? {
          zipFileName,
          zipPath,
          zipChecksumPath,
          zipSha256,
          zipBytes: zipBuffer?.length || 0,
        }
      : {}),
  };
}

/**
 * Stage 2 verification: check whole-bundle SHA-256 before gunzipping (48 MB cap),
 * validate JSON v1 schema, path safety, limits, per-file SHA-256, and APT manifest consistency.
 */
export function decodeReleaseBundle(
  gzBuffer,
  {
    expectedSha256 = '',
    allowUnverifiedSha256 = false,
    expectedVersion = '',
    requireAllDriftFiles = false,
  } = {},
) {
  if (!Buffer.isBuffer(gzBuffer) || gzBuffer.length === 0) {
    throw makeBundleError('Bundle buffer is empty or invalid.', 'INVALID_BUNDLE_BUFFER');
  }
  if (gzBuffer.length > MAX_BUNDLE_COMPRESSED_BYTES) {
    throw makeBundleError(
      `Compressed bundle exceeds 16 MB limit (${gzBuffer.length} B)`,
      'BUNDLE_LIMIT_EXCEEDED',
    );
  }

  const actualBundleSha256 = sha256Hex(gzBuffer);
  const cleanExpected = String(expectedSha256 || '').trim().toLowerCase();
  if (!cleanExpected) {
    if (!allowUnverifiedSha256) {
      throw makeBundleError(
        'expectedSha256 is required to decode release bundle.',
        'BUNDLE_SHA256_REQUIRED',
      );
    }
  } else if (!SHA256_HEX_RE.test(cleanExpected) || actualBundleSha256 !== cleanExpected) {
    throw makeBundleError(
      `Bundle SHA-256 mismatch: expected ${cleanExpected}, got ${actualBundleSha256}`,
      'BUNDLE_SHA256_MISMATCH',
    );
  }

  let rawJsonBuf;
  try {
    rawJsonBuf = gunzipSync(gzBuffer, { maxOutputLength: MAX_BUNDLE_GUNZIP_OUTPUT_BYTES });
  } catch (err) {
    const msg = String(err?.message || 'corrupt archive');
    const isLimit =
      err?.code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger than|output length/i.test(msg);
    throw makeBundleError(
      `Failed to gunzip release bundle: ${msg}`,
      isLimit ? 'BUNDLE_LIMIT_EXCEEDED' : 'BUNDLE_GUNZIP_FAILED',
    );
  }

  let payload;
  try {
    payload = JSON.parse(rawJsonBuf.toString('utf8'));
  } catch (err) {
    throw makeBundleError(`Invalid bundle JSON payload: ${err?.message || 'parse failed'}`, 'INVALID_BUNDLE_JSON');
  }

  if (!payload || typeof payload !== 'object' || payload.format !== BUNDLE_FORMAT_VERSION) {
    throw makeBundleError(`Unsupported bundle format: ${JSON.stringify(payload?.format)}`, 'UNSUPPORTED_BUNDLE_FORMAT');
  }
  if (String(payload.name || '').trim() !== 'apt') {
    throw makeBundleError(`Unexpected bundle package name: ${JSON.stringify(payload.name)}`, 'INVALID_BUNDLE_MANIFEST');
  }
  const declaredVersion = String(payload.version || '').trim();
  if (!STRICT_SEMVER_RE.test(declaredVersion)) {
    throw makeBundleError(`Invalid bundle version: ${declaredVersion}`, 'INVALID_BUNDLE_MANIFEST');
  }

  if (!Array.isArray(payload.files) || payload.files.length === 0 || payload.files.length > MAX_BUNDLE_FILES) {
    throw makeBundleError(
      `Bundle file count (${Array.isArray(payload.files) ? payload.files.length : 0}) outside 1..${MAX_BUNDLE_FILES}`,
      'BUNDLE_LIMIT_EXCEEDED',
    );
  }

  const entries = [];
  const fileBufferMap = new Map();
  let totalBytes = 0;

  for (const rawEntry of payload.files) {
    if (!rawEntry || typeof rawEntry !== 'object') {
      throw makeBundleError('Malformed file entry in bundle.', 'INVALID_BUNDLE_ENTRY');
    }
    const safePath = safePackagePath(rawEntry.path);
    if (
      typeof rawEntry.contentBase64 !== 'string' ||
      rawEntry.contentBase64.length % 4 !== 0 ||
      !STRICT_BASE64_CHARS_RE.test(rawEntry.contentBase64)
    ) {
      throw makeBundleError(`Invalid base64 content for ${safePath}`, 'INVALID_BUNDLE_ENTRY');
    }
    if (!Number.isInteger(rawEntry.size) || rawEntry.size < 0) {
      throw makeBundleError(`Invalid file size metadata for ${safePath}`, 'INVALID_BUNDLE_ENTRY');
    }
    const expectedEntrySha = String(rawEntry.sha256 || '').trim().toLowerCase();
    if (!SHA256_HEX_RE.test(expectedEntrySha)) {
      throw makeBundleError(`Invalid SHA-256 for ${safePath}`, 'INVALID_BUNDLE_ENTRY');
    }

    const buf = Buffer.from(rawEntry.contentBase64, 'base64');
    if (buf.toString('base64') !== rawEntry.contentBase64) {
      throw makeBundleError(`Non-canonical base64 payload for ${safePath}`, 'INVALID_BUNDLE_ENTRY');
    }
    if (buf.length > MAX_BUNDLE_FILE_BYTES) {
      throw makeBundleError(`Decoded file exceeds 8 MB limit: ${safePath}`, 'BUNDLE_LIMIT_EXCEEDED');
    }
    if (buf.length !== rawEntry.size) {
      throw makeBundleError(`File size mismatch for ${safePath}`, 'BUNDLE_SIZE_MISMATCH');
    }
    totalBytes += buf.length;
    if (totalBytes > MAX_BUNDLE_UNCOMPRESSED_BYTES) {
      throw makeBundleError('Decoded bundle exceeds 32 MB total limit', 'BUNDLE_LIMIT_EXCEEDED');
    }

    const actualSha = sha256Hex(buf);
    if (actualSha !== expectedEntrySha) {
      throw makeBundleError(
        `File SHA-256 mismatch for ${safePath}: expected ${expectedEntrySha}, got ${actualSha}`,
        'FILE_SHA256_MISMATCH',
      );
    }

    const mode = rawEntry.mode === '0755' ? '0755' : '0644';
    fileBufferMap.set(safePath, buf);
    entries.push({
      path: safePath,
      size: buf.length,
      sha256: actualSha,
      mode,
      buffer: buf,
    });
  }

  if (!Number.isInteger(payload.totalFiles) || payload.totalFiles !== entries.length) {
    throw makeBundleError(
      `Bundle totalFiles mismatch: declared ${payload.totalFiles}, decoded ${entries.length}`,
      'INVALID_BUNDLE_MANIFEST',
    );
  }
  if (!Number.isInteger(payload.totalBytes) || payload.totalBytes !== totalBytes) {
    throw makeBundleError(
      `Bundle totalBytes mismatch: declared ${payload.totalBytes}, decoded ${totalBytes}`,
      'BUNDLE_SIZE_MISMATCH',
    );
  }

  validateBundleEntriesLayout(entries.map((e) => e.path));
  const manifestMeta = validateAptManifestsConsistency(fileBufferMap, {
    expectedVersion: expectedVersion || declaredVersion,
    requireAllDriftFiles,
  });

  return {
    ok: true,
    format: BUNDLE_FORMAT_VERSION,
    version: manifestMeta.version,
    bundleSha256: actualBundleSha256,
    fileCount: entries.length,
    totalBytes,
    manifest: manifestMeta,
    entries,
  };
}

function assertSafeTargetDirNoSymlink(targetDir) {
  const resolvedTarget = resolve(targetDir);
  if (existsSync(resolvedTarget)) {
    const st = lstatSync(resolvedTarget);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw makeBundleError(`Target directory must be a real non-symlink directory: ${resolvedTarget}`, 'BUNDLE_SYMLINK_FORBIDDEN');
    }
  } else {
    mkdirSync(resolvedTarget, { recursive: true });
  }
  return realpathSync(resolvedTarget);
}

/**
 * Safely materialize decoded bundle entries into `targetDir` (rejecting symlinks).
 */
export function writeReleaseBundle(decodedOrEntries, targetDir) {
  const entries = Array.isArray(decodedOrEntries)
    ? decodedOrEntries
    : Array.isArray(decodedOrEntries?.entries)
      ? decodedOrEntries.entries
      : [];
  if (entries.length === 0) {
    throw makeBundleError('No bundle entries to write.', 'INVALID_BUNDLE_ENTRY');
  }

  validateBundleEntriesLayout(entries.map((e) => e.path));
  const realTarget = assertSafeTargetDirNoSymlink(targetDir);

  for (const entry of entries) {
    const safePath = safePackagePath(entry.path);
    const segs = safePath.split('/');
    let cur = realTarget;
    for (let i = 0; i < segs.length - 1; i += 1) {
      cur = join(cur, segs[i]);
      if (existsSync(cur)) {
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw makeBundleError(`Unsafe non-directory or symlink parent in target: ${safePath}`, 'BUNDLE_SYMLINK_FORBIDDEN');
        }
      } else {
        mkdirSync(cur, { recursive: true });
      }
    }

    const filePath = join(cur, segs[segs.length - 1]);
    if (existsSync(filePath)) {
      const existing = lstatSync(filePath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw makeBundleError(`Refusing to overwrite symlink/non-file in target: ${safePath}`, 'BUNDLE_SYMLINK_FORBIDDEN');
      }
    }
    const modeNum = entry.mode === '0755' ? 0o755 : 0o644;
    writeFileAtomicBin(filePath, entry.buffer, modeNum);
  }

  return { ok: true, targetDir: realTarget, fileCount: entries.length };
}

/**
 * Stage 3 verification: re-read every materialized file from `targetDir` and re-verify SHA-256 & byte size.
 */
export function verifyWrittenBundle(decodedOrEntries, targetDir) {
  const entries = Array.isArray(decodedOrEntries)
    ? decodedOrEntries
    : Array.isArray(decodedOrEntries?.entries)
      ? decodedOrEntries.entries
      : [];
  if (entries.length === 0) {
    throw makeBundleError('No bundle entries to verify on disk.', 'INVALID_BUNDLE_ENTRY');
  }
  validateBundleEntriesLayout(entries.map((e) => e.path));
  const realTarget = assertSafeTargetDirNoSymlink(targetDir);
  const normRoot = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const prefix = normRoot.endsWith('\\') || normRoot.endsWith('/') ? normRoot : `${normRoot}${process.platform === 'win32' ? '\\' : '/'}`;

  for (const entry of entries) {
    const safePath = safePackagePath(entry.path);
    assertNoSymlinkPathComponents(realTarget, safePath);
    const absPath = join(realTarget, ...safePath.split('/'));
    if (!existsSync(absPath)) {
      throw makeBundleError(`Written bundle file missing on disk: ${safePath}`, 'VERIFY_WRITTEN_MISSING');
    }
    const st = lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw makeBundleError(`Written bundle file is symlink or non-file: ${safePath}`, 'BUNDLE_SYMLINK_FORBIDDEN');
    }
    const realFile = realpathSync(absPath);
    const normFile = process.platform === 'win32' ? realFile.toLowerCase() : realFile;
    if (!normFile.startsWith(prefix)) {
      throw makeBundleError(`Written file escaped target directory: ${safePath}`, 'BUNDLE_PATH_ESCAPE');
    }
    const diskBuf = readFileSync(absPath);
    if (diskBuf.length !== entry.size) {
      throw makeBundleError(
        `On-disk size mismatch for ${safePath}: expected ${entry.size}, got ${diskBuf.length}`,
        'VERIFY_WRITTEN_SIZE_MISMATCH',
      );
    }
    const diskSha = sha256Hex(diskBuf);
    if (diskSha !== entry.sha256) {
      throw makeBundleError(
        `On-disk SHA-256 mismatch for ${safePath}: expected ${entry.sha256}, got ${diskSha}`,
        'VERIFY_WRITTEN_SHA256_MISMATCH',
      );
    }
  }

  return { ok: true, targetDir: realTarget, verifiedFiles: entries.length };
}

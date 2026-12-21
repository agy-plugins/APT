import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReleaseBundle } from '../lib/release-bundle.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(THIS_DIR, '..');

function main() {
  const args = process.argv.slice(2);
  let outDirArg = '';
  let includeZip = false;

  for (const arg of args) {
    if (arg === '--zip') {
      includeZip = true;
    } else if (!arg.startsWith('-') && !outDirArg) {
      outDirArg = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const outDir = resolve(process.cwd(), outDirArg || 'dist');
  const res = buildReleaseBundle({
    rootDir: PLUGIN_ROOT,
    outDir,
    writeFiles: true,
    includeZip,
  });

  const summary = {
    ok: res.ok,
    format: res.format,
    version: res.version,
    bundleFileName: res.bundleFileName,
    checksumFileName: res.checksumFileName,
    bundlePath: res.bundlePath,
    checksumPath: res.checksumPath,
    bundleSha256: res.bundleSha256,
    fileCount: res.fileCount,
    totalBytes: res.totalBytes,
    compressedBytes: res.compressedBytes,
    ...(includeZip
      ? {
          zipFileName: res.zipFileName,
          zipPath: res.zipPath,
          zipChecksumPath: res.zipChecksumPath,
          zipSha256: res.zipSha256,
          zipBytes: res.zipBytes,
        }
      : {}),
  };

  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(
    `[apt build-release-bundle] ERROR (${err?.code || 'BUILD_FAILED'}): ${err?.message || err}\n`,
  );
  process.exit(1);
}

const [nodeMajor, nodeMinor] = String(process.versions?.node || '0.0').split('.').map(Number);
if (!(nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 13))) {
  process.exit(72);
}

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runUpdateWorkerPlan } from '../lib/update-worker.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const THIS_FILE = fileURLToPath(import.meta.url);
const DEFAULT_PLAN_PATH = path.resolve(THIS_DIR, '..', '..', 'plan.json');

function parseArgs(argv) {
  let supervise = false;
  let workerRun = false;
  let planPath = DEFAULT_PLAN_PATH;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--supervise') {
      supervise = true;
    } else if (arg === '--worker-run') {
      workerRun = true;
    } else if (arg === '--plan' && i + 1 < argv.length) {
      planPath = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { supervise, workerRun, planPath };
}

async function main() {
  const { supervise, workerRun, planPath } = parseArgs(process.argv.slice(2));

  if (supervise && !workerRun) {
    const childEnv = { ...process.env };
    if (process.versions.electron) {
      childEnv.ELECTRON_RUN_AS_NODE = '1';
    }
    const child = spawn(
      process.execPath,
      [THIS_FILE, '--worker-run', '--plan', planPath],
      {
        cwd: os.tmpdir(),
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: childEnv,
      }
    );
    child.unref();
    process.exit(0);
    return;
  }

  const result = await runUpdateWorkerPlan(planPath);
  if (result && result.ok === false && result.rolledBack !== true) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  try {
    const { planPath } = parseArgs(process.argv.slice(2));
    const logPath = path.join(path.dirname(planPath), 'update-worker.log');
    fs.appendFileSync(
      logPath,
      `[${new Date().toISOString()}] FATAL (${err?.code || 'ERR'}): ${err?.message || err}\n`,
      'utf8'
    );
  } catch {
    // ignore log fallback errors
  }
  process.exit(1);
});

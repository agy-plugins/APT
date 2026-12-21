import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [nodeMajor, nodeMinor] = String(process.versions?.node || '0.0').split('.').map(Number);
if (!(nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 13))) {
  process.exit(72);
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const THIS_FILE = fileURLToPath(import.meta.url);
const DEFAULT_PLAN_PATH = path.resolve(THIS_DIR, '..', '..', 'plan.json');

function resolveDefaultStateDir() {
  const bootstrapParent = path.resolve(THIS_DIR, '..');
  const jobDir = path.resolve(bootstrapParent, '..');
  const jobsRoot = path.resolve(jobDir, '..');
  if (path.basename(bootstrapParent) === 'bootstrap' && path.basename(jobsRoot) === 'update-jobs') {
    return path.resolve(jobsRoot, '..');
  }
  const envAppData = String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  const envGemini = String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim();
  if (envAppData || envGemini) {
    const appDataDir = envAppData
      ? path.resolve(envAppData)
      : path.join(path.resolve(envGemini), 'antigravity');
    return path.join(appDataDir, 'apt');
  }
  const forbidHostFallback =
    process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR === '1' ||
    Boolean(process.env.NODE_TEST_CONTEXT);
  if (forbidHostFallback) {
    const err = new Error(
      'FORBIDDEN_HOST_STATE_DIR_IN_TEST: refusing to fall back to host ~/.gemini/antigravity/apt in test/isolation mode; pass --state-dir or set ANTIGRAVITY_APP_DATA_DIR / ANTIGRAVITY_GEMINI_DIR.'
    );
    err.code = 'FORBIDDEN_HOST_STATE_DIR_IN_TEST';
    throw err;
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'apt');
}

function parseArgs(argv) {
  let supervise = false;
  let workerRun = false;
  let recover = false;
  let planPath = DEFAULT_PLAN_PATH;
  let stateDir = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--supervise') {
      supervise = true;
    } else if (arg === '--worker-run') {
      workerRun = true;
    } else if (arg === '--recover') {
      recover = true;
    } else if (arg === '--plan' && i + 1 < argv.length) {
      planPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--plan=')) {
      planPath = path.resolve(arg.slice('--plan='.length));
    } else if (arg === '--state-dir' && i + 1 < argv.length) {
      stateDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--state-dir=')) {
      stateDir = path.resolve(arg.slice('--state-dir='.length));
    }
  }
  return { supervise, workerRun, recover, planPath, stateDir };
}

async function main() {
  const { supervise, workerRun, recover, planPath, stateDir } = parseArgs(process.argv.slice(2));

  if (supervise && !workerRun && !recover) {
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

  const { runUpdateWorkerPlan, runStandaloneRecoveryCli } = await import('../lib/update-worker.mjs');

  if (recover) {
    const targetStateDir = stateDir || resolveDefaultStateDir();
    const res = await runStandaloneRecoveryCli(targetStateDir);
    if (res && res.ok === false) {
      process.exitCode = 1;
    }
    return;
  }

  const result = await runUpdateWorkerPlan(planPath);
  if (result && result.ok === false && result.rolledBack !== true) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  try {
    process.stderr.write(`[apt update-worker] FATAL (${err?.code || 'ERR'}): ${err?.message || err}\n`);
  } catch {
    // ignore stderr write errors
  }
  try {
    const { recover, planPath, stateDir } = parseArgs(process.argv.slice(2));
    const logPath = recover
      ? path.join(stateDir || resolveDefaultStateDir(), 'recover-cli.log')
      : path.join(path.dirname(planPath), 'update-worker.log');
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

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  buildTestChildEnv,
  makeTestTempDir,
  removeTestTempDir,
} from './helpers/test-tmp.mjs';

import { DB_FILENAME } from '../lib/db.mjs';
import { getCodexEventsPath, getCodexRunDir } from '../lib/engines/codex-events.mjs';
import { getStateDir } from '../lib/ls-client.mjs';
import {
  dismissMigrationNotice,
  ensureStateDirMigrated,
  getLastMigrationError,
  getMigrationNoticeState,
  getMigrationPaths,
  MIGRATION_MARKER_FILENAME,
  readMigrationMarker,
  remapLegacyPathPrefix,
  remapLegacyStatePath,
  resetStateMigrationCache,
} from '../lib/migration.mjs';
import { exportDatabaseToLegacyJson } from '../lib/sqlite-migration.mjs';
import { loadRegistry, loadSettings, saveRegistry } from '../lib/store.mjs';

function makeTempDir(t, prefix = 'apt-mig-') {
  const dir = makeTestTempDir(prefix);
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevDisable = process.env.APT_DISABLE_AUTO_MIGRATION;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  delete process.env.APT_DISABLE_AUTO_MIGRATION;
  resetStateMigrationCache();

  t.after(() => {
    resetStateMigrationCache();
    if (prevAppData === undefined) {
      delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    } else {
      process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    }
    if (prevDisable === undefined) {
      delete process.env.APT_DISABLE_AUTO_MIGRATION;
    } else {
      process.env.APT_DISABLE_AUTO_MIGRATION = prevDisable;
    }
    removeTestTempDir(dir);
  });

  return dir;
}

function seedLegacyState(appDataDir, workspaceDir) {
  const legacyDir = join(appDataDir, 'project-threads');
  const memDir = join(legacyDir, 'memories');
  const codexDir = join(legacyDir, 'codex-runs', 'thr-001');
  const locksDir = join(legacyDir, 'locks');
  const claimsDir = join(legacyDir, 'sync-claims');
  mkdirSync(memDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(locksDir, { recursive: true });
  mkdirSync(claimsDir, { recursive: true });

  const legacyMemFile = join(memDir, 'scope-repo.md');
  writeFileSync(legacyMemFile, '# Legacy Scoped Memory\n- rule: preserve\n', 'utf8');
  const wsMemFile = join(workspaceDir, '.agents', 'rules', 'project-memory.md');
  mkdirSync(join(workspaceDir, '.agents', 'rules'), { recursive: true });
  writeFileSync(wsMemFile, '# Workspace Memory\n', 'utf8');

  const eventsFile = join(codexDir, 'events.jsonl');
  writeFileSync(
    eventsFile,
    `${JSON.stringify({ type: 'thread.started', thread_id: 'cdx-sess-1' })}\n`,
    'utf8',
  );
  writeFileSync(join(codexDir, 'turn-001.stderr.log'), 'stderr ok\n', 'utf8');

  const registry = {
    version: 1,
    seq: 2,
    decisionSeq: 1,
    projectSeqs: { [workspaceDir]: 2 },
    coordinators: {
      [workspaceDir]: {
        key: workspaceDir,
        conversationId: 'coord-legacy-001',
        workspacePath: workspaceDir,
        repoRoot: workspaceDir,
        title: '[Coordinator] LegacyHub',
        directiveVersion: 18,
        memoryPath: wsMemFile,
      },
      'global:legacy-mem': {
        key: 'global:legacy-mem',
        conversationId: 'coord-legacy-002',
        workspacePath: '',
        title: '[Coordinator] GlobalMem',
        directiveVersion: 17,
        memoryPath: legacyMemFile,
      },
    },
    threads: {
      'thr-001': {
        threadId: 'thr-001',
        localId: 'thr-001',
        conversationId: 'codex:thr-001',
        coordinatorId: 'coord-legacy-001',
        engine: 'codex',
        title: 'Legacy Codex Thread',
        codex: {
          sessionId: 'cdx-sess-1',
          runDir: codexDir,
          eventsFile,
        },
        pendingDecisions: {
          'dec-t1': { id: 'dec-t1', title: 'Keep decision' },
        },
      },
    },
    decisions: {
      'dec-001': {
        id: 'dec-001',
        decisionId: 'dec-001',
        coordinatorId: 'coord-legacy-001',
        title: 'Top-level pending decision',
        status: 'pending',
      },
    },
  };

  writeFileSync(join(legacyDir, 'registry.json'), JSON.stringify(registry, null, 2), 'utf8');
  writeFileSync(
    join(legacyDir, 'settings.json'),
    JSON.stringify({ version: 1, defaults: { worktreeModel: 'gemini-4-neon-high' } }, null, 2),
    'utf8',
  );
  writeFileSync(
    join(legacyDir, 'update-cache.json'),
    JSON.stringify({ channel: 'stable', checkedAt: '2026-10-01T00:00:00Z' }),
    'utf8',
  );
  writeFileSync(join(claimsDir, 'claim-1.json'), '{"claimed":true}\n', 'utf8');

  // Transient noise that must NOT be migrated
  writeFileSync(join(locksDir, 'registry.lock'), 'locked', 'utf8');
  writeFileSync(join(legacyDir, 'ls-endpoint.json'), '{"port":12345}', 'utf8');
  writeFileSync(join(legacyDir, 'registry.json.lock'), 'busy', 'utf8');
  writeFileSync(join(legacyDir, 'orphan.tmp'), 'tmpdata', 'utf8');
  writeFileSync(join(legacyDir, '.pt-mem-race.tmp'), 'memtmp', 'utf8');

  return { legacyDir, legacyMemFile, wsMemFile, eventsFile, codexDir, registry };
}

test('fresh install creates <appDataDir>/apt without marker, and APT_DISABLE_AUTO_MIGRATION=1 skips migration', (t) => {
  const appDataDir = makeTempDir(t, 'apt-fresh-');
  const stateDir = getStateDir();
  assert.equal(resolve(stateDir), resolve(join(appDataDir, 'apt')));
  assert.equal(existsSync(stateDir), true);
  assert.equal(readMigrationMarker(appDataDir), null);

  const disabledDir = makeTempDir(t, 'apt-disabled-');
  const legacyDir = join(disabledDir, 'project-threads');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'registry.json'), '{"version":1,"coordinators":{},"threads":{}}', 'utf8');

  process.env.APT_DISABLE_AUTO_MIGRATION = '1';
  const res = ensureStateDirMigrated(disabledDir);
  assert.equal(res.status, 'disabled');
  assert.equal(res.migrated, false);
  assert.equal(existsSync(join(disabledDir, 'apt', MIGRATION_MARKER_FILENAME)), false);
});

test('first run atomically copies legacy state read-only, skips transient files/symlinks, and rewrites registry paths', (t) => {
  const appDataDir = makeTempDir(t, 'apt-full-mig-');
  const wsDir = join(appDataDir, 'ws-sample');
  const seeded = seedLegacyState(appDataDir, wsDir);

  const outsideDir = join(appDataDir, 'outside-secret-dir');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET_DO_NOT_COPY', 'utf8');
  let junctionCreated = false;
  try {
    symlinkSync(
      outsideDir,
      join(seeded.legacyDir, 'linked-outside'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    junctionCreated = true;
  } catch {
    junctionCreated = false;
  }

  const origLegacyRegistryText = readFileSync(join(seeded.legacyDir, 'registry.json'), 'utf8');
  const stateDir = getStateDir();
  const targetDir = join(appDataDir, 'apt');
  assert.equal(resolve(stateDir), resolve(targetDir));

  const marker = readMigrationMarker(appDataDir);
  assert.ok(marker, 'Migration marker must exist');
  assert.equal(marker.schemaVersion, 1);
  assert.ok(marker.fileCount >= 6);
  assert.ok(marker.rewrittenRegistryPaths >= 3);
  assert.deepEqual(marker.legacyCoordinatorIds.sort(), ['coord-legacy-001', 'coord-legacy-002']);
  if (junctionCreated) {
    assert.ok(marker.skippedSymlinks.includes('linked-outside'));
    assert.equal(existsSync(join(targetDir, 'linked-outside')), false);
  }

  // Transient root artifacts must not appear in apt/
  for (const skipped of ['locks', 'ls-endpoint.json', 'registry.json.lock', 'orphan.tmp', '.pt-mem-race.tmp']) {
    assert.equal(existsSync(join(targetDir, skipped)), false, `${skipped} should be excluded`);
  }

  // Persistent files copied accurately
  assert.equal(
    readFileSync(join(targetDir, 'memories', 'scope-repo.md'), 'utf8'),
    readFileSync(seeded.legacyMemFile, 'utf8'),
  );
  assert.equal(
    readFileSync(join(targetDir, 'codex-runs', 'thr-001', 'events.jsonl'), 'utf8'),
    readFileSync(seeded.eventsFile, 'utf8'),
  );
  assert.equal(
    JSON.parse(readFileSync(join(targetDir, 'update-cache.json'), 'utf8')).channel,
    'stable',
  );

  // Registry paths rewritten cleanly while workspace memoryPath stayed intact
  const migratedReg = loadRegistry({ bypassCache: true });
  assert.equal(resolve(migratedReg.coordinators[wsDir].memoryPath), resolve(seeded.wsMemFile));
  assert.equal(
    resolve(migratedReg.coordinators['global:legacy-mem'].memoryPath),
    resolve(join(targetDir, 'memories', 'scope-repo.md')),
  );
  assert.equal(
    resolve(migratedReg.threads['thr-001'].codex.runDir),
    resolve(join(targetDir, 'codex-runs', 'thr-001')),
  );
  assert.equal(
    resolve(migratedReg.threads['thr-001'].codex.eventsFile),
    resolve(join(targetDir, 'codex-runs', 'thr-001', 'events.jsonl')),
  );
  assert.equal(migratedReg.decisions['dec-001'].title, 'Top-level pending decision');
  assert.equal(loadSettings().defaults?.worktreeModel, 'gemini-4-neon-high');

  // Legacy source directory strictly untouched (read-only guarantee)
  assert.equal(
    readFileSync(join(seeded.legacyDir, 'registry.json'), 'utf8'),
    origLegacyRegistryText,
  );
  assert.equal(existsSync(join(seeded.legacyDir, 'ls-endpoint.json')), true);

  // Subsequent dismiss notice persists safely
  const noticeBefore = getMigrationNoticeState({
    appDataDir,
    scopeKey: wsDir,
    coordinatorId: 'coord-legacy-001',
  });
  assert.equal(noticeBefore.visible, true);

  const dismissed = dismissMigrationNotice({
    appDataDir,
    scopeKey: wsDir,
    coordinatorId: 'coord-legacy-001',
  });
  assert.equal(dismissed.ok, true);
  assert.equal(dismissed.migrationNotice.visible, false);
  assert.equal(dismissed.migrationNotice.dismissed, true);
});

test('multi-process concurrent startup acquires lock cleanly and completes lossless single migration', async (t) => {
  const appDataDir = makeTempDir(t, 'apt-concurrent-mig-');
  const wsDir = join(appDataDir, 'ws-conc');
  seedLegacyState(appDataDir, wsDir);

  const lsClientUrl = new URL('../lib/ls-client.mjs', import.meta.url).href;
  const storeUrl = new URL('../lib/store.mjs', import.meta.url).href;
  const workerScript = `
    import { getStateDir } from ${JSON.stringify(lsClientUrl)};
    import { loadRegistry, loadSettings } from ${JSON.stringify(storeUrl)};
    const dir = getStateDir();
    const reg = loadRegistry({ bypassCache: true });
    const cfg = loadSettings();
    process.stdout.write(JSON.stringify({
      dir,
      coords: Object.keys(reg.coordinators || {}).length,
      threads: Object.keys(reg.threads || {}).length,
      model: cfg.defaults?.worktreeModel || '',
    }));
  `;

  const runChild = (role) =>
    new Promise((resolvePromise, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', workerScript],
        {
          env: buildTestChildEnv({
            ANTIGRAVITY_APP_DATA_DIR: appDataDir,
            APT_TEST_ROLE: role,
          }),
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += d;
      });
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.on('error', reject);
      child.on('close', (code) => resolvePromise({ role, code, stdout, stderr }));
    });

  const results = await Promise.all([runChild('mcp'), runChild('sidecar'), runChild('hook')]);
  for (const res of results) {
    assert.equal(res.code, 0, `${res.role} exited with code ${res.code}: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(resolve(parsed.dir), resolve(join(appDataDir, 'apt')));
    assert.equal(parsed.coords, 2);
    assert.equal(parsed.threads, 1);
    assert.equal(parsed.model, 'gemini-4-neon-high');
  }

  const { lockPath } = getMigrationPaths(appDataDir);
  assert.equal(existsSync(lockPath), false, 'Migration lock must be cleaned up');
  const orphans = readdirSync(appDataDir).filter((n) => n.startsWith('.apt-migration-staging-'));
  assert.equal(orphans.length, 0, 'No staging dirs should remain after migration');
});

test('reclaims stale lock, cleans orphan staging dirs, replaces unmigrated empty shell, and protects populated target', (t) => {
  const appDataDir = makeTempDir(t, 'apt-shell-');
  const wsDir = join(appDataDir, 'ws-shell');
  seedLegacyState(appDataDir, wsDir);

  const { targetDir, lockPath } = getMigrationPaths(appDataDir);
  // Create unmigrated empty shell in targetDir (only ls-endpoint.json + empty locks/)
  mkdirSync(join(targetDir, 'locks'), { recursive: true });
  writeFileSync(join(targetDir, 'ls-endpoint.json'), '{"port":999}', 'utf8');

  // Create stale lock (> 30s old) and old orphan staging dir (> 5 min old)
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: 99999999, startedAt: Date.now() - 45_000, token: 'stale-tok' }),
    'utf8',
  );
  const oldOrphan = join(appDataDir, '.apt-migration-staging-9999-dead');
  mkdirSync(oldOrphan, { recursive: true });
  writeFileSync(join(oldOrphan, 'leftover.txt'), 'old', 'utf8');
  const oldDate = new Date(Date.now() - 10 * 60_000);
  utimesSync(oldOrphan, oldDate, oldDate);

  const res = ensureStateDirMigrated(appDataDir);
  assert.equal(res.status, 'migrated');
  assert.equal(res.migrated, true);
  assert.equal(existsSync(oldOrphan), false);
  assert.equal(existsSync(lockPath), false);
  assert.ok(readMigrationMarker(appDataDir));
  assert.equal(loadSettings().defaults?.worktreeModel, 'gemini-4-neon-high');

  // Populated target WITHOUT marker must NEVER be overwritten
  const populatedDir = makeTempDir(t, 'apt-populated-');
  const popWs = join(populatedDir, 'ws-pop');
  seedLegacyState(populatedDir, popWs);
  const popTarget = join(populatedDir, 'apt');
  mkdirSync(popTarget, { recursive: true });
  writeFileSync(
    join(popTarget, 'registry.json'),
    JSON.stringify({ version: 1, seq: 99, coordinators: {}, threads: {} }),
    'utf8',
  );
  const popRes = ensureStateDirMigrated(populatedDir);
  assert.equal(popRes.status, 'skipped_target_populated');
  assert.equal(popRes.migrated, false);
  assert.equal(JSON.parse(readFileSync(join(popTarget, 'registry.json'), 'utf8')).seq, 99);
});

test('rolls back cleanly on corrupt legacy registry without deleting legacy source', (t) => {
  const appDataDir = makeTempDir(t, 'apt-rollback-');
  const legacyDir = join(appDataDir, 'project-threads');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'registry.json'), '{broken json!!!', 'utf8');
  writeFileSync(join(legacyDir, 'settings.json'), '{"version":1}', 'utf8');

  const res = ensureStateDirMigrated(appDataDir);
  assert.equal(res.status, 'failed');
  assert.equal(res.migrated, false);
  assert.ok(getLastMigrationError(appDataDir)?.message);
  assert.equal(readMigrationMarker(appDataDir), null);
  assert.equal(readFileSync(join(legacyDir, 'registry.json'), 'utf8'), '{broken json!!!');
  const orphans = readdirSync(appDataDir).filter((n) => n.startsWith('.apt-migration-staging-'));
  assert.equal(orphans.length, 0);
});

test('loadRegistry and codex-events self-heal remaining legacy path references at runtime', (t) => {
  const appDataDir = makeTempDir(t, 'apt-selfheal-');
  const targetDir = join(appDataDir, 'apt');
  mkdirSync(join(targetDir, 'memories'), { recursive: true });
  mkdirSync(join(targetDir, 'codex-runs', 'thr-009'), { recursive: true });

  const newMemFile = join(targetDir, 'memories', 'proj-heal.md');
  const oldMemFile = join(appDataDir, 'project-threads', 'memories', 'proj-heal.md');
  writeFileSync(newMemFile, '# Healed Memory\n', 'utf8');

  const newRunDir = join(targetDir, 'codex-runs', 'thr-009');
  const newEventsFile = join(newRunDir, 'events.jsonl');
  const oldRunDir = join(appDataDir, 'project-threads', 'codex-runs', 'thr-009');
  const oldEventsFile = join(oldRunDir, 'events.jsonl');
  writeFileSync(newEventsFile, '{"type":"turn.completed"}\n', 'utf8');

  writeFileSync(
    join(targetDir, MIGRATION_MARKER_FILENAME),
    JSON.stringify({ schemaVersion: 1, migratedAt: new Date().toISOString() }),
    'utf8',
  );

  // Save registry with stale legacy paths while real files live under apt/
  saveRegistry({
    version: 1,
    seq: 9,
    decisionSeq: 0,
    projectSeqs: {},
    coordinators: {
      'k-heal': {
        key: 'k-heal',
        conversationId: 'coord-heal',
        memoryPath: oldMemFile,
      },
    },
    threads: {
      'thr-009': {
        threadId: 'thr-009',
        localId: 'thr-009',
        conversationId: 'codex:thr-009',
        coordinatorId: 'coord-heal',
        engine: 'codex',
        codex: {
          runDir: oldRunDir,
          eventsFile: oldEventsFile,
        },
      },
    },
    decisions: {},
  });

  // Self-healing in codex-events.mjs before loadRegistry rewrites
  const rawThread = {
    threadId: 'thr-009',
    codex: { runDir: oldRunDir, eventsFile: oldEventsFile },
  };
  assert.equal(resolve(getCodexRunDir(rawThread)), resolve(newRunDir));
  assert.equal(resolve(getCodexEventsPath(rawThread)), resolve(newEventsFile));
  assert.equal(resolve(remapLegacyStatePath(oldMemFile, appDataDir) || ''), resolve(newMemFile));

  // Self-healing inside loadRegistry persists rewritten paths back to disk
  const healed = loadRegistry({ bypassCache: true });
  assert.equal(resolve(healed.coordinators['k-heal'].memoryPath), resolve(newMemFile));
  assert.equal(resolve(healed.threads['thr-009'].codex.runDir), resolve(newRunDir));
  assert.equal(resolve(healed.threads['thr-009'].codex.eventsFile), resolve(newEventsFile));

  assert.equal(existsSync(join(targetDir, DB_FILENAME)), true);
  const exportedOnDisk = exportDatabaseToLegacyJson(targetDir);
  assert.equal(resolve(exportedOnDisk.registry.coordinators['k-heal'].memoryPath), resolve(newMemFile));
});

test('P0-2 & P2-3(2): orphaned paths, symlinked/transient registry targets do not trigger false rollback', (t) => {
  const appDataDir = makeTempDir(t, 'apt-orphan-sym-');
  const wsDir = join(appDataDir, 'ws-edge');
  const seeded = seedLegacyState(appDataDir, wsDir);
  const { legacyDir, targetDir } = getMigrationPaths(appDataDir);

  const outsideTarget = join(appDataDir, 'outside-codex-target');
  mkdirSync(join(outsideTarget, 'sub'), { recursive: true });
  writeFileSync(join(outsideTarget, 'sub', 'events.jsonl'), '{"type":"ext"}\n', 'utf8');

  let symlinked = false;
  try {
    symlinkSync(
      outsideTarget,
      join(legacyDir, 'linked-outside'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    symlinked = true;
  } catch {
    symlinked = false;
  }

  const orphanRunDir = join(legacyDir, 'codex-runs', 'thr-cleaned-orphan');
  const orphanEventsFile = join(orphanRunDir, 'events.jsonl');
  const symEventsFile = join(legacyDir, 'linked-outside', 'sub', 'events.jsonl');
  const symRunDir = join(legacyDir, 'linked-outside', 'sub');
  const transientMemPath = join(legacyDir, 'locks', 'ephemeral.md');

  const reg = JSON.parse(readFileSync(join(legacyDir, 'registry.json'), 'utf8'));
  reg.coordinators['global:transient'] = {
    key: 'global:transient',
    conversationId: 'coord-transient',
    workspacePath: '',
    memoryPath: transientMemPath,
  };
  reg.threads['thr-orphan'] = {
    threadId: 'thr-orphan',
    localId: 'thr-orphan',
    conversationId: 'codex:thr-orphan',
    coordinatorId: 'coord-legacy-001',
    engine: 'codex',
    codex: {
      runDir: orphanRunDir,
      eventsFile: orphanEventsFile,
    },
  };
  reg.threads['thr-symlink'] = {
    threadId: 'thr-symlink',
    localId: 'thr-symlink',
    conversationId: 'codex:thr-symlink',
    coordinatorId: 'coord-legacy-001',
    engine: 'codex',
    codex: {
      runDir: symRunDir,
      eventsFile: symEventsFile,
    },
  };
  writeFileSync(join(legacyDir, 'registry.json'), JSON.stringify(reg, null, 2), 'utf8');

  const res = ensureStateDirMigrated(appDataDir);
  assert.equal(res.status, 'migrated', `Expected migrated without rollback, got error: ${res.error}`);
  assert.equal(res.migrated, true);

  const migratedReg = loadRegistry({ bypassCache: true });
  // Orphaned path prefix is remapped without failing staging existence check
  assert.equal(
    resolve(migratedReg.threads['thr-orphan'].codex.runDir),
    resolve(join(targetDir, 'codex-runs', 'thr-cleaned-orphan')),
  );
  assert.equal(
    resolve(migratedReg.threads['thr-orphan'].codex.eventsFile),
    resolve(join(targetDir, 'codex-runs', 'thr-cleaned-orphan', 'events.jsonl')),
  );
  // Transient root path stays untouched and never causes rollback
  assert.equal(migratedReg.coordinators['global:transient'].memoryPath, transientMemPath);
  if (symlinked) {
    assert.equal(migratedReg.threads['thr-symlink'].codex.runDir, symRunDir);
    assert.equal(migratedReg.threads['thr-symlink'].codex.eventsFile, symEventsFile);
  }
});

test('P1-3(1) & P2-3(2): remapLegacyPathPrefix enforces absolute path, segment boundary, Windows drive case & Unicode length stability', () => {
  // Relative paths rejected
  assert.equal(remapLegacyPathPrefix('project-threads/memories/a.md', '/app/project-threads', '/app/apt'), null);
  assert.equal(remapLegacyPathPrefix('C:rel/project-threads/a.md', 'C:\\app\\project-threads', 'C:\\app\\apt'), null);

  // Sibling prefix directory (project-threads-extra) rejected on both POSIX & Windows
  assert.equal(
    remapLegacyPathPrefix('/app/project-threads-extra/file.md', '/app/project-threads', '/app/apt'),
    null,
  );
  assert.equal(
    remapLegacyPathPrefix('C:\\App\\project-threads-extra\\file.md', 'C:\\App\\project-threads', 'C:\\App\\apt'),
    null,
  );

  // Windows drive casing + Turkish capital I-dot Unicode segment case-folding (length changes in toLowerCase)
  const winMapped = remapLegacyPathPrefix(
    'C:\\Users\\\u0130stanbul\\AppData\\project-threads\\memories\\note.md',
    'c:\\users\\i\u0307stanbul\\appdata\\project-threads',
    'C:\\Users\\AptUser\\apt',
  );
  assert.ok(winMapped, 'Unicode casefold + drive casing should match segment-by-segment cleanly');
  assert.equal(winMapped.relPosix, 'memories/note.md');
  assert.equal(winMapped.remapped, 'C:\\Users\\AptUser\\apt\\memories\\note.md');

  // Trailing Unicode segment after match stays intact without offset shift
  const winSuffix = remapLegacyPathPrefix(
    'D:\\\u0130Lab\\PROJECT-THREADS\\codex-runs\\thr-7\\Events.jsonl',
    'd:\\i\u0307lab\\project-threads',
    'D:\\Target\\apt',
  );
  assert.ok(winSuffix);
  assert.equal(winSuffix.relPosix, 'codex-runs/thr-7/Events.jsonl');
  assert.equal(winSuffix.remapped, 'D:\\Target\\apt\\codex-runs\\thr-7\\Events.jsonl');
});

test('P1-3(2) & P2-1: aborts empty-shell swap if target becomes populated mid-migration, and atomic stale-lock reclaim cleans temp files', (t) => {
  const appDataDir = makeTempDir(t, 'apt-swap-race-');
  const wsDir = join(appDataDir, 'ws-race');
  seedLegacyState(appDataDir, wsDir);
  const { targetDir } = getMigrationPaths(appDataDir);

  // Seed empty shell first
  mkdirSync(join(targetDir, 'locks'), { recursive: true });
  writeFileSync(join(targetDir, 'ls-endpoint.json'), '{"port":1}', 'utf8');

  let hookCalled = false;
  const res = ensureStateDirMigrated(appDataDir, {
    onBeforeSwap: () => {
      hookCalled = true;
      // Concurrent writer populates targetDir right before empty shell cleanup / swap
      writeFileSync(
        join(targetDir, 'registry.json'),
        JSON.stringify({ version: 1, seq: 777, coordinators: {}, threads: {} }),
        'utf8',
      );
    },
  });

  assert.equal(hookCalled, true);
  assert.equal(res.status, 'skipped_target_populated');
  assert.equal(res.migrated, false);
  assert.equal(JSON.parse(readFileSync(join(targetDir, 'registry.json'), 'utf8')).seq, 777);
  const leftoverStaging = readdirSync(appDataDir).filter((n) => n.startsWith('.apt-migration-staging-'));
  assert.equal(leftoverStaging.length, 0);

  // Concurrent stale lock reclaim via atomic rename leave zero reclaim leftovers
  const reclaimDir = makeTempDir(t, 'apt-reclaim-');
  const reclaimWs = join(reclaimDir, 'ws-reclaim');
  seedLegacyState(reclaimDir, reclaimWs);
  const { lockPath } = getMigrationPaths(reclaimDir);
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: 99999999, startedAt: Date.now() - 45_000, token: 'stale-reclaim-tok' }),
    'utf8',
  );
  const r2 = ensureStateDirMigrated(reclaimDir);
  assert.equal(r2.status, 'migrated');
  const leftoverReclaim = readdirSync(reclaimDir).filter((n) => n.includes('.reclaim-'));
  assert.equal(leftoverReclaim.length, 0);
});

test('P0-1(1): dismissMigrationNotice rejects empty/prototype scopes fail-closed, normalizes Windows drive case, and isolates projects A/B', (t) => {
  const appDataDir = makeTempDir(t, 'apt-dismiss-guard-');
  const legacyDir = join(appDataDir, 'project-threads');
  mkdirSync(legacyDir, { recursive: true });
  const wsA = join(appDataDir, 'repo-a');
  const wsB = join(appDataDir, 'repo-b');

  writeFileSync(
    join(legacyDir, 'registry.json'),
    JSON.stringify({
      version: 1,
      coordinators: {
        'C:\\Proj\\RepoA': { key: 'C:\\Proj\\RepoA', conversationId: 'coord-a', workspacePath: wsA },
        'C:\\Proj\\RepoB': { key: 'C:\\Proj\\RepoB', conversationId: 'coord-b', workspacePath: wsB },
      },
      threads: {},
      decisions: {},
    }),
    'utf8',
  );
  assert.equal(ensureStateDirMigrated(appDataDir).status, 'migrated');

  // Empty scope without dismissAll fails closed and NEVER sets dismissedAllAt
  const emptyRes = dismissMigrationNotice({ appDataDir, scopeKey: '   ', coordinatorId: 'coord-a' });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.dismissed, false);
  assert.equal(emptyRes.errorCode, 'missing_scope');
  assert.equal(readMigrationMarker(appDataDir).dismissedAllAt, '');
  assert.equal(getMigrationNoticeState({ appDataDir, scopeKey: 'C:\\Proj\\RepoB', coordinatorId: 'coord-b' }).visible, true);

  // Wildcard '*' or prototype keys rejected fail-closed
  const starRes = dismissMigrationNotice({ appDataDir, scopeKey: '*', coordinatorId: 'coord-a' });
  assert.equal(starRes.ok, false);
  assert.equal(starRes.errorCode, 'missing_scope');
  for (const protoKey of ['__proto__', 'constructor', 'prototype']) {
    const protoRes = dismissMigrationNotice({ appDataDir, scopeKey: protoKey, coordinatorId: 'coord-a' });
    assert.equal(protoRes.ok, false);
    assert.equal(protoRes.errorCode, 'invalid_scope');
    assert.equal(({}).polluted, undefined);
  }

  // Dismissing uppercase C:\Proj\RepoA hides lowercase c:\proj\repoa without affecting RepoB
  const okA = dismissMigrationNotice({
    appDataDir,
    scopeKey: 'C:\\Proj\\RepoA',
    coordinatorId: 'coord-a',
  });
  assert.equal(okA.ok, true);
  assert.equal(okA.dismissed, true);
  assert.equal(
    getMigrationNoticeState({ appDataDir, scopeKey: 'c:\\proj\\repoa\\', coordinatorId: 'coord-a' }).visible,
    false,
  );
  assert.equal(
    getMigrationNoticeState({ appDataDir, scopeKey: 'c:\\proj\\repob', coordinatorId: 'coord-b' }).visible,
    true,
  );
});

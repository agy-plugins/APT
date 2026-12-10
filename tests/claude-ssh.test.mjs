import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { probeClaudeEnvironment, resetClaudeProbeCache } from '../lib/engines/claude-client.mjs';
import {
  assertValidRemoteMirrorClaudeArgs,
  buildClaudeSshExecArgs,
  buildRemoteClaudeTurnCommand,
  buildSshTransportArgs,
  CLAUDE_SSH_DEFAULTS,
  CLAUDE_SSH_HOST_RE,
  CLAUDE_SSH_MIRROR_LIMITS,
  CLAUDE_SSH_MODE_SET,
  CLAUDE_SSH_PROBE_CACHE_TTL_MS,
  CLAUDE_SSH_REMOTE_PATH_RE,
  CLAUDE_TRANSPORT_SET,
  discoverSshCandidates,
  formatPosixPathExpr,
  killRemoteClaudeProcess,
  mapLocalPathToRemotePosix,
  mapRemotePosixPathToLocal,
  normalizeClaudeSshConfig,
  normalizeClaudeSshHostKey,
  probeClaudeSshEnvironment,
  resetClaudeSshProbeCache,
  resolveSshExecutable,
  shellQuotePosix,
  validateClaudeSshConfigPatch,
  validateClaudeSshHost,
  validateClaudeSshMirrorRoot,
  validateClaudeSshPathMappings,
  validateClaudeSshPort,
  validateClaudeSshRemotePath,
} from '../lib/engines/claude-ssh.mjs';

function unwrapExecShC(wrappedCmd) {
  assert.equal(typeof wrappedCmd, 'string');
  assert.ok(
    wrappedCmd.startsWith("exec /bin/sh -c '") && wrappedCmd.endsWith("'"),
    `Expected exec /bin/sh -c '...' wrapper, got: ${wrappedCmd.slice(0, 80)}`,
  );
  return wrappedCmd.slice("exec /bin/sh -c '".length, -1).replace(/'\\''/g, "'");
}
function makeTmp(t, prefix = 'pt-ssh-unit-') {
  const dir = makeTestTempDir(prefix);
  resetClaudeSshProbeCache();
  resetClaudeProbeCache();
  t.after(() => {
    const dir = makeTestTempDir(prefix);
  resetClaudeSshProbeCache();
    resetClaudeProbeCache();
    removeTestTempDir(dir);
  });
  return dir;
}

test('SSH host, port, remotePath, pathMappings, and config patch validation enforce strict whitelists', () => {
  assert.equal(CLAUDE_TRANSPORT_SET.has('local'), true);
  assert.equal(CLAUDE_TRANSPORT_SET.has('ssh'), true);
  assert.equal(CLAUDE_SSH_MODE_SET.has('stdin_review'), true);
  assert.equal(CLAUDE_SSH_MODE_SET.has('remote_workspace'), true);
  assert.equal(CLAUDE_SSH_DEFAULTS.mode, 'stdin_review');
  assert.equal(CLAUDE_SSH_DEFAULTS.serialOnly, true);

  // Valid hosts
  assert.equal(validateClaudeSshHost('work-vm', { required: true }), 'work-vm');
  assert.equal(validateClaudeSshHost('dev@box-01.internal', { required: true }), 'dev@box-01.internal');
  assert.equal(validateClaudeSshHost('alice_1@10.0.0.5', { required: true }), 'alice_1@10.0.0.5');
  assert.equal(validateClaudeSshHost('', { required: false }), '');

  // Host injection / malformed vectors
  for (const badHost of [
    '-oProxyCommand=id',
    '-Jevil',
    'user@-badhost',
    'host name',
    'host;rm -rf /',
    'host..name',
    'host\nname',
    'host\u00b7dot',
    'user@.leadingdot',
    123,
  ]) {
    assert.throws(
      () => validateClaudeSshHost(badHost, { required: true }),
      (err) => err instanceof Error && (!('statusCode' in err) || err.statusCode === 400),
      `Expected badHost to be rejected: ${String(badHost)}`,
    );
    assert.equal(CLAUDE_SSH_HOST_RE.test(String(badHost).startsWith('-') ? String(badHost) : ''), false);
  }
  assert.throws(() => validateClaudeSshHost('', { required: true }), /SSH host is required/);

  // Port validation & hostKey normalization
  assert.equal(validateClaudeSshPort(null), null);
  assert.equal(validateClaudeSshPort(''), null);
  assert.equal(validateClaudeSshPort(22), 22);
  assert.equal(validateClaudeSshPort('2222'), 2222);
  for (const badPort of [0, -1, 65536, 22.5, 'abc', true, {}]) {
    assert.throws(() => validateClaudeSshPort(badPort));
  }
  assert.equal(normalizeClaudeSshHostKey('Dev@Work-VM.Local', null), 'Dev@work-vm.local:default');
  assert.equal(normalizeClaudeSshHostKey('Work-VM', 22), 'work-vm:22');
  assert.equal(normalizeClaudeSshHostKey('Work-VM', 2222), 'work-vm:2222');

  // Remote paths
  assert.equal(validateClaudeSshRemotePath('/usr/local/bin/claude', { required: true }), '/usr/local/bin/claude');
  assert.equal(validateClaudeSshRemotePath('~/.local/bin/claude', { required: true }), '~/.local/bin/claude');
  assert.equal(validateClaudeSshRemotePath('~/work/my repo/', { required: true, allowTrailingSlash: true }), '~/work/my repo');
  assert.ok(CLAUDE_SSH_REMOTE_PATH_RE.test('/opt/claude'));
  for (const badRemote of [
    'claude',
    'relative/bin/claude',
    '/tmp/../etc/passwd',
    '~/foo/../../bar',
    '/tmp/a;rm',
    '/tmp/$(id)',
    '/tmp/x\u00b7y',
    '/tmp/line\nbreak',
    '/tmp/no-trail/',
  ]) {
    assert.throws(
      () => validateClaudeSshRemotePath(badRemote, { required: true, allowTrailingSlash: false }),
      `Expected badRemote rejection: ${badRemote}`,
    );
  }

  // pathMappings + pathMap sugar
  const fromSugar = validateClaudeSshPathMappings(undefined, {
    pathMap: { localRoot: 'C:\\Work', remoteRoot: '/home/dev/work/' },
  });
  assert.deepEqual(fromSugar, [{ localPrefix: 'C:\\Work', remotePrefix: '/home/dev/work' }]);

  const tooMany = Array.from({ length: 17 }, (_, i) => ({
    localPrefix: `/work/${i}`,
    remotePrefix: `/srv/${i}`,
  }));
  assert.throws(() => validateClaudeSshPathMappings(tooMany), /maximum 16/);
  assert.throws(
    () => validateClaudeSshPathMappings([{ localPrefix: 'relative/path', remotePrefix: '/srv/app' }]),
    /localPrefix/,
  );
  assert.throws(
    () => validateClaudeSshPathMappings([{ localPrefix: '/work/app', remotePrefix: '~/srv' }]),
    /remotePrefix/,
  );
  assert.throws(
    () => validateClaudeSshPathMappings([{ localPrefix: '/work/app', remotePrefix: '/srv/../etc' }]),
    /remotePrefix/,
  );

  // Config patch validation & stdin_review serialOnly guard
  assert.equal(validateClaudeSshConfigPatch({ mode: 'stdin_review', serialOnly: false }).ok, false);
  assert.equal(validateClaudeSshConfigPatch({ mode: 'remote_workspace', serialOnly: false }).ok, true);
  const norm = normalizeClaudeSshConfig({ mode: 'stdin_review', host: 'work-vm', serialOnly: false });
  assert.equal(norm.serialOnly, true);
});

test('POSIX quoting, ~/ expansion via $HOME, SSH hardening flags, and physical --bare ban', () => {
  assert.equal(shellQuotePosix("it's safe"), "'it'\\''s safe'");
  assert.throws(() => shellQuotePosix('bad\nline'));
  assert.throws(() => shellQuotePosix('bad\0nul'));

  // Never wrap ~/ inside single quotes; expand via "$HOME"/'...'
  assert.equal(formatPosixPathExpr('~/.local/bin/claude'), '"$HOME"/\'.local/bin/claude\'');
  assert.equal(formatPosixPathExpr('~/work/my repo'), '"$HOME"/\'work/my repo\'');
  assert.equal(formatPosixPathExpr('/opt/my repo/claude'), '\'/opt/my repo/claude\'');

  const transportArgs = buildSshTransportArgs({
    host: 'dev@work-vm',
    port: 2222,
    connectTimeoutSec: 15,
    remoteCommand: 'true',
  });
  assert.deepEqual(transportArgs, [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=15',
    '-o',
    'ForwardAgent=no',
    '-o',
    'ForwardX11=no',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'PermitLocalCommand=no',
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'ServerAliveCountMax=3',
    '-p',
    '2222',
    '--',
    'dev@work-vm',
    'true',
  ]);

  const stdinArgs = buildClaudeSshExecArgs({
    sshMode: 'stdin_review',
    model: 'claude-sonnet-4-6',
    effort: 'high',
    sessionId: 'ignored-in-stdin',
  });
  assert.equal(stdinArgs.includes('--bare'), false);
  assert.equal(stdinArgs.includes('--resume'), false);
  assert.equal(stdinArgs.includes('--no-session-persistence'), true);
  assert.equal(stdinArgs.includes('--strict-mcp-config'), true);
  assert.equal(stdinArgs[stdinArgs.indexOf('--tools') + 1], '');
  assert.equal(stdinArgs[stdinArgs.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(stdinArgs[stdinArgs.indexOf('--setting-sources') + 1], 'user');
  assert.equal(stdinArgs[stdinArgs.indexOf('--disallowedTools') + 1], 'mcp__*');

  const wrappedCmd = buildRemoteClaudeTurnCommand({
    sshMode: 'stdin_review',
    remoteWorkDir: '~/reviews',
    remoteBinaryPath: '~/.local/bin/claude',
    claudeArgs: stdinArgs,
    runToken: 'tok_abcdef123456',
  });
  const cmd = unwrapExecShC(wrappedCmd);
  assert.match(cmd, /^cd "\$HOME"\/'reviews' \|\| exit 1;/);
  assert.match(cmd, /unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_CHILD_SESSION;/);
  assert.match(cmd, /en_US\.UTF-8/);
  assert.match(cmd, /C\.UTF-8/);
  assert.match(cmd, /export APT_SSH_RUN_TOKEN='tok_abcdef123456';/);
  assert.match(cmd, /printf '\{"type":"pt\.ssh_meta","remotePid":%d,"runToken":"%s"\}\\n' "\$\$" 'tok_abcdef123456';/);
  assert.match(cmd, /exec "\$HOME"\/'\.local\/bin\/claude' /);
  assert.equal(wrappedCmd.includes('--bare'), false);

  // Attempting to smuggle --bare or --resume under stdin_review throws
  assert.throws(
    () =>
      buildRemoteClaudeTurnCommand({
        sshMode: 'remote_workspace',
        remoteWorkDir: '/tmp',
        remoteBinaryPath: '/usr/bin/claude',
        claudeArgs: ['-p', '--bare'],
        runToken: 'tok_abcdef123456',
      }),
    /--bare/,
  );
  assert.throws(
    () =>
      buildRemoteClaudeTurnCommand({
        sshMode: 'stdin_review',
        remoteWorkDir: '/tmp',
        remoteBinaryPath: '/usr/bin/claude',
        claudeArgs: [...stdinArgs, '--resume', '11111111-1111-1111-1111-111111111111'],
        runToken: 'tok_abcdef123456',
      }),
    /Forbidden/,
  );

  const remoteWsArgs = buildClaudeSshExecArgs({
    sshMode: 'remote_workspace',
    threadType: 'worktree',
    createWorktree: true,
    isWorktree: true,
    permissionMode: 'acceptEdits',
    sessionId: '11111111-2222-3333-4444-555555555555',
    hasImageAttachments: true,
    model: 'claude-opus-4-6',
  });
  assert.equal(remoteWsArgs.includes('--bare'), false);
  assert.equal(remoteWsArgs.includes('--resume'), true);
  assert.equal(remoteWsArgs[remoteWsArgs.indexOf('--input-format') + 1], 'stream-json');
  assert.equal(remoteWsArgs[remoteWsArgs.indexOf('--permission-mode') + 1], 'acceptEdits');
});

test('discoverSshCandidates & resolveSshExecutable enforce fail-closed explicit config and pure-FS discovery', (t) => {
  const dir = makeTmp(t, 'pt-ssh-exe-');
  const winBin = join(dir, 'custom-win', 'ssh.exe');
  const shimPs1 = join(dir, 'custom-win', 'ssh.ps1');
  const posixBin = join(dir, 'usr-bin', 'ssh');
  const pathDirWin = join(dir, 'path-win');
  const sysRoot = join(dir, 'WinSys');
  mkdirSync(join(dir, 'custom-win'), { recursive: true });
  mkdirSync(join(dir, 'usr-bin'), { recursive: true });
  mkdirSync(pathDirWin, { recursive: true });
  mkdirSync(join(sysRoot, 'System32', 'OpenSSH'), { recursive: true });

  writeFileSync(winBin, 'stub', 'utf8');
  writeFileSync(shimPs1, 'Write-Output "bad"', 'utf8');
  writeFileSync(posixBin, '#!/bin/sh\n', 'utf8');
  const pathSshWin = join(pathDirWin, 'ssh.exe');
  writeFileSync(pathSshWin, 'path-stub', 'utf8');
  const fallbackSysSsh = join(sysRoot, 'System32', 'OpenSSH', 'ssh.exe');
  writeFileSync(fallbackSysSsh, 'sys-stub', 'utf8');

  // Explicit winBin succeeds
  const explicitWin = resolveSshExecutable({
    configuredPath: winBin,
    platform: 'win32',
    skipSystemPathLookup: true,
  });
  assert.equal(explicitWin.found, true);
  assert.equal(explicitWin.source, 'configured');

  // Explicit .ps1 shim or missing path MUST fail closed without falling back to PATH/System32
  const explicitBadShim = resolveSshExecutable({
    configuredPath: shimPs1,
    platform: 'win32',
    env: { PATH: pathDirWin, SystemRoot: sysRoot },
    skipSystemPathLookup: true,
  });
  assert.equal(explicitBadShim.found, false);

  const explicitMissing = resolveSshExecutable({
    configuredPath: join(dir, 'nonexistent', 'ssh.exe'),
    platform: 'win32',
    env: { PATH: pathDirWin, SystemRoot: sysRoot },
    skipSystemPathLookup: true,
  });
  assert.equal(explicitMissing.found, false);

  // PATH discovery on Win32 without configuredPath
  const pathFound = discoverSshCandidates({
    platform: 'win32',
    env: { PATH: pathDirWin, SystemRoot: sysRoot },
    skipSystemPathLookup: true,
  });
  assert.equal(pathFound[0]?.path, pathSshWin);
  assert.equal(pathFound[0]?.source, 'path');
  assert.equal(pathFound[1]?.path, fallbackSysSsh);
  assert.equal(pathFound[1]?.source, 'system32-openssh');

  // POSIX explicit
  const explicitPosix = resolveSshExecutable({
    configuredPath: posixBin,
    platform: 'linux',
    skipSystemPathLookup: true,
  });
  assert.equal(explicitPosix.found, true);
});

test('mapLocalPathToRemotePosix and mapRemotePosixPathToLocal handle boundaries, longest prefix, sibling worktrees, symlinks, and escapes', (t) => {
  const dir = makeTmp(t, 'pt-ssh-map-');
  const mappings = [
    { localPrefix: 'C:\\Work', remotePrefix: '/home/dev/work' },
    { localPrefix: 'C:\\Work\\SubRepo', remotePrefix: '/opt/special/subrepo' },
  ];

  // Win32 case-insensitivity + longest prefix wins + sibling .worktrees/<repo>/
  assert.equal(
    mapLocalPathToRemotePosix('c:\\work\\.worktrees\\MyRepo\\thr-100', mappings, { resolveSymlinks: false }),
    '/home/dev/work/.worktrees/MyRepo/thr-100',
  );
  assert.equal(
    mapLocalPathToRemotePosix('C:\\work\\subrepo\\src', mappings, { resolveSymlinks: false }),
    '/opt/special/subrepo/src',
  );

  // Boundary check: C:\Work2 MUST NOT match C:\Work
  assert.throws(
    () => mapLocalPathToRemotePosix('C:\\Work2\\repo', mappings, { resolveSymlinks: false }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_path_unmapped' && /\.worktrees\/<repo>\//.test(err.message),
  );

  // Traversal rejection
  assert.throws(
    () => mapLocalPathToRemotePosix('C:\\Work\\repo\\..\\other', mappings, { resolveSymlinks: false }),
    /\.\./,
  );

  // Symlink resolution test (when platform permits symlinks)
  const insideRoot = join(dir, 'workspace');
  const outsideRoot = join(dir, 'outside-secret');
  mkdirSync(insideRoot, { recursive: true });
  mkdirSync(outsideRoot, { recursive: true });
  const linkPath = join(insideRoot, 'escape-link');
  let symlinkCreated = false;
  try {
    symlinkSync(outsideRoot, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    symlinkCreated = existsSync(linkPath);
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    assert.throws(
      () => mapLocalPathToRemotePosix(linkPath, [{ localPrefix: insideRoot, remotePrefix: '/srv/ws' }]),
      (err) => err.statusCode === 400 && err.code === 'claude_ssh_path_unmapped',
    );
  }

  // Reverse mapping POSIX -> Win32 & POSIX -> POSIX
  assert.equal(
    mapRemotePosixPathToLocal(
      '/home/dev/work/.worktrees/repo/thr-1/lib/a.mjs',
      '/home/dev/work/.worktrees/repo/thr-1',
      'C:\\Work\\.worktrees\\repo\\thr-1',
    ),
    'C:\\Work\\.worktrees\\repo\\thr-1\\lib\\a.mjs',
  );
  assert.equal(
    mapRemotePosixPathToLocal('/srv/app/src/index.js', '/srv/app', '/Users/dev/app'),
    '/Users/dev/app/src/index.js',
  );
  // Out-of-bounds, sibling, traversal, or root '/' -> empty string
  assert.equal(mapRemotePosixPathToLocal('/home/dev/other/secret.txt', '/home/dev/work', 'C:\\Work'), '');
  assert.equal(mapRemotePosixPathToLocal('/home/dev/work/../etc/passwd', '/home/dev/work', 'C:\\Work'), '');
  assert.equal(mapRemotePosixPathToLocal('/etc/passwd', '/', 'C:\\Work'), '');
  assert.equal(mapRemotePosixPathToLocal('/home/dev\\bad', '/home/dev', '/local/dev'), '');
});

test('probeClaudeSshEnvironment scrubs PII, respects cacheOnly & full sig LRU cache, and routes via probeClaudeEnvironment', async (t) => {
  const dir = makeTmp(t, 'pt-ssh-probe-');
  const fakeSsh = join(dir, process.platform === 'win32' ? 'ssh.exe' : 'ssh');
  writeFileSync(fakeSsh, 'stub', 'utf8');

  assert.equal(CLAUDE_SSH_PROBE_CACHE_TTL_MS, 5 * 60 * 1000);

  let execCalls = 0;
  const capturedTimeouts = [];
  let lastProbeRemoteCmd = '';
  const mockExecFile = (file, args, opts, cb) => {
    execCalls += 1;
    capturedTimeouts.push(opts?.timeout);
    assert.equal(file, fakeSsh);
    assert.ok(args.includes('BatchMode=yes'));
    const remoteCmd = args[args.length - 1];
    lastProbeRemoteCmd = remoteCmd;
    assert.equal(remoteCmd.includes('--bare'), false);
    const innerProbe = unwrapExecShC(remoteCmd);
    assert.match(innerProbe, /C\.UTF-8/);
    const fakeAuthToken = ['sk', 'ant', 'should', 'never', 'appear'].join('-');
    const fakeStdout = [
      'PT_PROBE_BIN=1',
      'PT_PROBE_VER_START',
      '2.1.45 (Claude Code)',
      'PT_PROBE_VER_END',
      'PT_PROBE_AUTH_START',
      JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        email: 'sensitive-user@private.example.com',
        orgId: 'org_9988776655',
        token: fakeAuthToken,
      }),
      'PT_PROBE_AUTH_END',
      'PT_PROBE_DIR=1',
      'PT_PROBE_WRITABLE=1',
      'PT_PROBE_LOCALE=UTF-8',
    ].join('\n');
    cb(null, fakeStdout, '');
  };

  // cacheOnly: true makes ZERO SSH calls
  const cacheOnlyRes = await probeClaudeSshEnvironment({
    ssh: { host: 'dev@work-vm', mode: 'stdin_review', sshBinaryPath: fakeSsh },
    cacheOnly: true,
    platform: process.platform,
    execFileFn: mockExecFile,
  });
  assert.equal(execCalls, 0);
  assert.equal(cacheOnlyRes.cacheOnly, true);
  assert.equal(cacheOnlyRes.probed, false);
  assert.deepEqual(cacheOnlyRes.gitBash, { required: false, available: true, path: '', source: 'ssh_not_required' });

  // Active probe parses auth status and strips ALL PII / tokens / email
  const res1 = await probeClaudeEnvironment({
    transport: 'ssh',
    ssh: { host: 'dev@work-vm', port: 2222, mode: 'stdin_review', sshBinaryPath: fakeSsh, remoteCwd: '/tmp' },
    platform: process.platform,
    execFileFn: mockExecFile,
  });
  assert.equal(execCalls, 1);
  assert.equal(res1.ok, true);
  assert.equal(res1.transport, 'ssh');
  assert.equal(res1.installed, true);
  assert.equal(res1.version, '2.1.45');
  assert.equal(res1.loginStatus.loggedIn, true);
  assert.equal(res1.loginStatus.authMode, 'claude.ai');
  assert.equal(res1.remoteDir.ok, true);
  assert.equal(res1.remoteDir.writable, true);
  assert.equal(res1.locale.ok, true);

  const serialized = JSON.stringify(res1);
  assert.equal(serialized.includes('sensitive-user@private.example.com'), false);
  assert.equal(serialized.includes('org_9988776655'), false);
  assert.equal(serialized.includes(['sk', 'ant', 'should', 'never', 'appear'].join('-')), false);

  // Repeat same sig -> hits cache (zero new SSH calls)
  const resCached = await probeClaudeSshEnvironment({
    ssh: { host: 'dev@work-vm', port: 2222, mode: 'stdin_review', sshBinaryPath: fakeSsh, remoteCwd: '/tmp' },
    platform: process.platform,
    execFileFn: mockExecFile,
  });
  assert.equal(execCalls, 1);
  assert.equal(resCached.cached, true);

  // Changing port / mode / remoteWorkDir misses cache
  await probeClaudeSshEnvironment({
    ssh: { host: 'dev@work-vm', port: 2223, mode: 'stdin_review', sshBinaryPath: fakeSsh, remoteCwd: '/tmp' },
    platform: process.platform,
    execFileFn: mockExecFile,
  });
  assert.equal(execCalls, 2);

  // forceRefresh bypasses cache
  await probeClaudeSshEnvironment({
    ssh: { host: 'dev@work-vm', port: 2222, mode: 'stdin_review', sshBinaryPath: fakeSsh, remoteCwd: '/tmp' },
    forceRefresh: true,
    platform: process.platform,
    execFileFn: mockExecFile,
  });
  assert.equal(execCalls, 3);
  assert.ok(lastProbeRemoteCmd.startsWith("exec /bin/sh -c '"));

  // Default timeout scales cleanly with Math.max((connectTimeoutSec + 5) * 1000, 15000)
  assert.equal(capturedTimeouts[0], 15000);
  await probeClaudeSshEnvironment({
    ssh: {
      host: 'dev@timeout-big-vm',
      mode: 'stdin_review',
      sshBinaryPath: fakeSsh,
      connectTimeoutSec: 25,
    },
    disableCache: true,
    platform: process.platform,
    execFileFn: mockExecFile,
  });
  assert.equal(capturedTimeouts[capturedTimeouts.length - 1], 30000);

  await probeClaudeSshEnvironment({
    ssh: {
      host: 'dev@timeout-small-vm',
      mode: 'stdin_review',
      sshBinaryPath: fakeSsh,
      connectTimeoutSec: 3,
    },
    disableCache: true,
    platform: process.platform,
    execFileFn: mockExecFile,
  });
  assert.equal(capturedTimeouts[capturedTimeouts.length - 1], 15000);
});

test('killRemoteClaudeProcess verifies APT_SSH_RUN_TOKEN and escalates TERM -> sleep 1 -> KILL', async (t) => {
  const dir = makeTmp(t, 'pt-ssh-kill-');
  const fakeSsh = join(dir, process.platform === 'win32' ? 'ssh.exe' : 'ssh');
  writeFileSync(fakeSsh, 'stub', 'utf8');

  let capturedArgs = null;
  let replyMarker = 'PT_REMOTE_KILL=killed';
  const mockExec = (_file, args, _opts, cb) => {
    capturedArgs = args;
    cb(null, `${replyMarker}\n`, '');
  };

  const killedRes = await killRemoteClaudeProcess({
    host: 'work-vm',
    port: 2200,
    sshBinaryPath: fakeSsh,
    remotePid: 43210,
    runToken: 'tok_verify_998877',
    platform: process.platform,
    execFileFn: mockExec,
  });
  assert.equal(killedRes.ok, true);
  assert.equal(killedRes.killed, true);
  assert.equal(killedRes.verified, true);
  assert.equal(killedRes.status, 'killed');
  const wrappedRemoteCmd = capturedArgs[capturedArgs.length - 1];
  const remoteCmd = unwrapExecShC(wrappedRemoteCmd);
  assert.match(remoteCmd, /\/proc\/\$RPID\/environ/);
  assert.match(remoteCmd, /ps eww -p "\$RPID"/);
  assert.match(remoteCmd, /APT_SSH_RUN_TOKEN=\$TOK/);
  assert.match(remoteCmd, /kill -TERM "\$TARGET"/);
  assert.match(remoteCmd, /sleep 1/);
  assert.match(remoteCmd, /kill -KILL "\$TARGET"/);

  replyMarker = 'PT_REMOTE_KILL=already_exited';
  const exitedRes = await killRemoteClaudeProcess({
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    remotePid: 43210,
    runToken: 'tok_verify_998877',
    platform: process.platform,
    execFileFn: mockExec,
  });
  assert.equal(exitedRes.ok, true);
  assert.equal(exitedRes.alreadyExited, true);
  assert.equal(exitedRes.verified, true);

  replyMarker = 'PT_REMOTE_KILL=token_mismatch';
  const mismatchRes = await killRemoteClaudeProcess({
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    remotePid: 43210,
    runToken: 'tok_verify_998877',
    platform: process.platform,
    execFileFn: mockExec,
  });
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.killed, false);
  assert.equal(mismatchRes.alreadyExited, false);
  assert.equal(mismatchRes.verified, false);
  assert.equal(mismatchRes.pidMismatch, true);
  assert.equal(mismatchRes.status, 'token_mismatch');
  assert.equal(mismatchRes.reason, 'token_mismatch');
  assert.match(mismatchRes.error || '', /APT_SSH_RUN_TOKEN/);

  const invalidPid = await killRemoteClaudeProcess({
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    remotePid: 1,
    runToken: 'tok_verify_998877',
    platform: process.platform,
    execFileFn: mockExec,
  });
  assert.equal(invalidPid.ok, false);
  assert.equal(invalidPid.verified, false);
  assert.equal(invalidPid.status, 'invalid_remote_pid');
});

test('remote_mirror tri-state SSH config validation, defaults, CLI arg enforcement, and turn wrapper', () => {
  assert.equal(CLAUDE_SSH_MODE_SET.has('remote_mirror'), true);
  assert.equal(CLAUDE_SSH_MODE_SET.size, 3);
  assert.equal(CLAUDE_SSH_DEFAULTS.mirrorRoot, '~/.apt-mirrors');
  assert.equal(CLAUDE_SSH_DEFAULTS.maxBundleBytes, 50 * 1024 * 1024);
  assert.equal(CLAUDE_SSH_DEFAULTS.snapshotTtlHours, 24);
  assert.equal(CLAUDE_SSH_DEFAULTS.maxSnapshots, 8);
  assert.equal(CLAUDE_SSH_DEFAULTS.cleanupMirrorOnArchive, true);

  assert.equal(validateClaudeSshMirrorRoot('~/.apt-mirrors', { required: true }), '~/.apt-mirrors');
  assert.equal(validateClaudeSshMirrorRoot('/var/tmp/apt-mirrors/', { required: true }), '/var/tmp/apt-mirrors');
  for (const badMirror of [
    '/',
    '~/',
    '~/.',
    '/.',
    '/tmp/.',
    '~/foo/./bar',
    '/tmp/./x',
    '//tmp/a',
    '~/a//b',
    '~//.',
    '/..',
    '~/../escape',
    '/tmp/a;rm',
    '~/bad`id`',
    '/tmp/a\u00b7b',
    '/tmp/bad\nline',
  ]) {
    assert.throws(() => validateClaudeSshMirrorRoot(badMirror, { required: true }), { statusCode: 400 });
  }
  assert.equal(
    validateClaudeSshConfigPatch({ mode: 'remote_mirror', host: 'work-vm', mirrorRoot: '~/.' }).ok,
    false,
  );
  assert.equal(
    validateClaudeSshConfigPatch({ mode: 'remote_mirror', host: 'work-vm', mirrorRoot: '/.' }).ok,
    false,
  );
  assert.equal(
    normalizeClaudeSshConfig({ mode: 'remote_mirror', host: 'work-vm', mirrorRoot: '~/.' }).mirrorRoot,
    CLAUDE_SSH_DEFAULTS.mirrorRoot,
  );

  const normalized = normalizeClaudeSshConfig({
    mode: 'remote_mirror',
    host: 'work-vm',
    mirrorRoot: '/srv/apt-mirrors',
    maxBundleBytes: 8 * 1024 * 1024,
    snapshotTtlHours: 48,
    maxSnapshots: 12,
    cleanupMirrorOnArchive: false,
    serialOnly: false,
  });
  assert.equal(normalized.mode, 'remote_mirror');
  assert.equal(normalized.mirrorRoot, '/srv/apt-mirrors');
  assert.equal(normalized.maxBundleBytes, 8 * 1024 * 1024);
  assert.equal(normalized.snapshotTtlHours, 48);
  assert.equal(normalized.maxSnapshots, 12);
  assert.equal(normalized.cleanupMirrorOnArchive, false);
  assert.equal(normalized.serialOnly, false);

  const patchOk = validateClaudeSshConfigPatch({
    mode: 'remote_mirror',
    host: 'work-vm',
    mirrorRoot: '~/.apt-mirrors',
    maxBundleBytes: CLAUDE_SSH_MIRROR_LIMITS.minBundleBytes,
    snapshotTtlHours: 24,
    maxSnapshots: 8,
    cleanupMirrorOnArchive: true,
    serialOnly: false,
  });
  assert.equal(patchOk.ok, true);

  const inheritOk = validateClaudeSshConfigPatch({ mode: 'inherit' }, { isProjectOverride: true });
  assert.equal(inheritOk.ok, true);

  for (const badPatch of [
    { mode: 'remote_mirror', maxBundleBytes: 128 },
    { mode: 'remote_mirror', maxBundleBytes: CLAUDE_SSH_MIRROR_LIMITS.maxBundleBytes + 1 },
    { mode: 'remote_mirror', snapshotTtlHours: 0 },
    { mode: 'remote_mirror', snapshotTtlHours: 721 },
    { mode: 'remote_mirror', maxSnapshots: 0 },
    { mode: 'remote_mirror', maxSnapshots: 65 },
    { mode: 'remote_mirror', mirrorRoot: '/' },
    { mode: 'remote_mirror', cleanupMirrorOnArchive: 'yes' },
  ]) {
    assert.equal(validateClaudeSshConfigPatch(badPatch).ok, false);
  }

  const mirrorArgs = buildClaudeSshExecArgs({
    sshMode: 'remote_mirror',
    sessionId: 'sess-123',
    model: 'sonnet',
    effort: 'high',
  });
  assert.equal(mirrorArgs.includes('--resume'), true);
  assert.equal(mirrorArgs.includes('--bare'), false);
  assert.equal(mirrorArgs.includes('--input-format'), false);
  assert.equal(mirrorArgs[mirrorArgs.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(mirrorArgs[mirrorArgs.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(mirrorArgs[mirrorArgs.indexOf('--setting-sources') + 1], 'user');
  assert.equal(mirrorArgs.includes('--strict-mcp-config'), true);
  assert.equal(mirrorArgs[mirrorArgs.indexOf('--disallowedTools') + 1], 'mcp__*');
  assertValidRemoteMirrorClaudeArgs(mirrorArgs);

  assert.throws(() => assertValidRemoteMirrorClaudeArgs(['-p', '--permission-mode', 'bypassPermissions']), {
    statusCode: 400,
  });
  assert.throws(
    () =>
      assertValidRemoteMirrorClaudeArgs([
        '--permission-mode',
        'dontAsk',
        '--tools',
        'Read,Bash',
        '--setting-sources',
        'user',
        '--strict-mcp-config',
        '--disallowedTools',
        'mcp__*',
      ]),
    { statusCode: 400 },
  );
  assert.throws(
    () =>
      assertValidRemoteMirrorClaudeArgs([
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--permission-mode',
        'dontAsk',
        '--tools',
        'Read,Grep,Glob',
        '--setting-sources',
        'user,project',
        '--strict-mcp-config',
        '--disallowedTools',
        'mcp__*',
      ]),
    { statusCode: 400 },
  );
  assert.throws(
    () =>
      assertValidRemoteMirrorClaudeArgs([
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--permission-mode',
        'dontAsk',
        '--tools',
        'Read,Grep,Glob',
        '--setting-sources',
        'user',
        '--disallowedTools',
        'mcp__*',
      ]),
    { statusCode: 400 },
  );

  const cmd = buildRemoteClaudeTurnCommand({
    sshMode: 'remote_mirror',
    remoteBinaryPath: '~/.local/bin/claude',
    remoteWorkDir: '/home/dev/.apt-mirrors/snapshots/0123456789abcdef/th-thr-607',
    runToken: 'tok_mirror_1234',
    claudeArgs: mirrorArgs,
  });
  const inner = unwrapExecShC(cmd);
  assert.match(inner, /cd '\/home\/dev\/\.apt-mirrors\/snapshots\/0123456789abcdef\/th-thr-607'/);
  assert.match(inner, /'--setting-sources' 'user'/);
  assert.match(inner, /'--strict-mcp-config'/);
  assert.match(inner, /'--disallowedTools' 'mcp__\*'/);
  assert.match(inner, /APT_SSH_RUN_TOKEN='tok_mirror_1234'/);
  assert.match(inner, /exec "\$HOME"\/'\.local\/bin\/claude'/);
});

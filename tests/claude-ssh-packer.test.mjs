import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { redactPotentialSecrets } from '../lib/engines/codex-client.mjs';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  CLAUDE_SSH_REVIEW_CONTEXT_MODES,
  computeSafeBacktickFence,
  isBinaryBuffer,
  isExcludedSensitiveOrLockPath,
  isFileBinaryHead,
  packStdinReviewPayload,
  redactSecretsInHistoricalText,
  resolveValidatedReviewTargetDir,
  scanTextForHardcodedSecrets,
  validateReviewContextInput,
} from '../lib/engines/claude-ssh-packer.mjs';

function makeTmpRepo(t, prefix = 'pt-packer-') {
  const tempRoot = makeTestTempDir(prefix);
  const repoDir = join(tempRoot, 'demo-repo');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  t.after(() => removeTestTempDir(tempRoot));
  return { tempRoot, repoDir };
}

test('validateReviewContextInput supports all 6 modes and rejects gitRange option injection & traversal', () => {
  assert.deepEqual([...CLAUDE_SSH_REVIEW_CONTEXT_MODES], [
    'prompt_only',
    'unstaged',
    'staged',
    'head',
    'range',
    'files',
  ]);
  assert.deepEqual(validateReviewContextInput(null), {
    mode: 'prompt_only',
    gitRange: '',
    files: [],
    targetWorktreePath: '',
  });
  assert.equal(validateReviewContextInput({ mode: 'range', gitRange: 'HEAD~1..HEAD' }).gitRange, 'HEAD~1..HEAD');
  assert.deepEqual(validateReviewContextInput({ mode: 'files', files: ['src/app.mjs', 'src/app.mjs'] }).files, ['src/app.mjs']);

  for (const bad of [
    { mode: 'bogus' },
    { mode: 'range' },
    { mode: 'range', gitRange: '-u' },
    { mode: 'range', gitRange: '--output=/etc/passwd' },
    { mode: 'range', gitRange: 'HEAD;id' },
    { mode: 'files', files: [] },
    { mode: 'files', files: ['../secret.txt'] },
    { mode: 'files', files: ['/etc/passwd'] },
    { mode: 'files', files: ['C:\\Windows\\win.ini'] },
    { mode: 'files', files: ['.git/config'] },
    { mode: 'files', files: ['CON.txt'] },
  ]) {
    assert.throws(
      () => validateReviewContextInput(bad),
      (err) => err.statusCode === 400,
      `Expected 400 for ${JSON.stringify(bad)}`,
    );
  }
});

test('packStdinReviewPayload runs prompt_only with zero repo scan and packs unstaged/staged/head/range/files cleanly', async (t) => {
  // 1. prompt_only works even when repoRoot does not exist and zero git calls occur
  let gitCalled = false;
  const promptOnly = await packStdinReviewPayload({
    repoRoot: '',
    targetDir: '',
    taskPrompt: 'Please review the design tradeoffs of mutex vs rwlock.',
    reviewContext: { mode: 'prompt_only' },
    execFileFn: () => {
      gitCalled = true;
    },
  });
  assert.equal(gitCalled, false);
  assert.equal(promptOnly.mode, 'prompt_only');
  assert.deepEqual(promptOnly.includedFiles, []);
  assert.match(promptOnly.payload, /\[APT Isolated Stdin Review - Diskless Read-Only Mode\]/);
  assert.match(promptOnly.payload, /mutex vs rwlock/);

  // 2. Real git modes
  const { tempRoot, repoDir } = makeTmpRepo(t, 'pt-packer-git-');
  writeFileSync(join(repoDir, 'src', 'app.mjs'), 'export const v = 2;\nexport const backticks = "```js\\nx\\n```";\n', 'utf8');
  execFileSync('git', ['add', 'src/app.mjs'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'bump v2'], { cwd: repoDir, stdio: 'ignore' });

  // head mode
  const headRes = await packStdinReviewPayload({
    repoRoot: repoDir,
    taskPrompt: 'Inspect HEAD commit.',
    reviewContext: { mode: 'head' },
  });
  assert.equal(headRes.mode, 'head');
  assert.deepEqual(headRes.includedFiles, ['src/app.mjs']);
  assert.match(headRes.payload, /bump v2/);
  // Dynamic fence: content contains ``` so outer diff fence uses at least 4 backticks
  assert.match(headRes.payload, /````diff[\s\S]*````/);

  // range mode
  const rangeRes = await packStdinReviewPayload({
    repoRoot: repoDir,
    taskPrompt: 'Inspect range.',
    reviewContext: { mode: 'range', gitRange: 'HEAD~1..HEAD' },
  });
  assert.equal(rangeRes.mode, 'range');
  assert.deepEqual(rangeRes.includedFiles, ['src/app.mjs']);

  // staged & unstaged + exclusions
  writeFileSync(join(repoDir, 'src', 'app.mjs'), 'export const v = 3;\n', 'utf8');
  writeFileSync(join(repoDir, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
  writeFileSync(join(repoDir, '.env.local'), 'PORT=3000\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'blob.bin'), Buffer.from([0x61, 0x00, 0x62, 0x63]));
  execFileSync('git', ['add', 'src/app.mjs', 'package-lock.json', '.env.local', 'src/blob.bin'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  const stagedRes = await packStdinReviewPayload({
    repoRoot: repoDir,
    taskPrompt: 'Review staged edits.',
    reviewContext: { mode: 'staged' },
  });
  assert.deepEqual(stagedRes.includedFiles, ['src/app.mjs']);
  assert.ok(stagedRes.excludedFiles.some((e) => e.path === 'package-lock.json' && e.reason === 'lockfile'));
  assert.ok(stagedRes.excludedFiles.some((e) => e.path === '.env.local' && e.reason === 'sensitive_file'));
  assert.ok(stagedRes.excludedFiles.some((e) => e.path === 'src/blob.bin' && e.reason === 'binary'));
  assert.equal(stagedRes.payload.includes('lockfileVersion'), false);
  assert.equal(stagedRes.payload.includes('PORT=3000'), false);

  // unstaged mode
  writeFileSync(join(repoDir, 'src', 'app.mjs'), 'export const v = 4;\n', 'utf8');
  const unstagedRes = await packStdinReviewPayload({
    repoRoot: repoDir,
    taskPrompt: 'Review unstaged diff.',
    reviewContext: { mode: 'unstaged' },
  });
  assert.deepEqual(unstagedRes.includedFiles, ['src/app.mjs']);
  assert.match(unstagedRes.payload, /export const v = 4/);

  // files mode + fence check
  const filesRes = await packStdinReviewPayload({
    repoRoot: repoDir,
    taskPrompt: 'Inspect explicit files.',
    reviewContext: { mode: 'files', files: ['src/app.mjs', '.env.local', 'src/blob.bin', 'package-lock.json'] },
  });
  assert.deepEqual(filesRes.includedFiles, ['src/app.mjs']);
  assert.equal(filesRes.excludedFiles.length, 3);
  assert.equal(computeSafeBacktickFence('no ticks'), '```');
  assert.equal(computeSafeBacktickFence('contains ``` and ```` ticks'), '`````');

  // Sibling worktree target dir is allowed; outside symlinked target dir is blocked
  const siblingWt = join(tempRoot, '.worktrees', 'demo-repo', 'thr-1');
  mkdirSync(siblingWt, { recursive: true });
  assert.equal(
    typeof resolveValidatedReviewTargetDir({ repoRoot: repoDir, targetWorktreePath: siblingWt }),
    'string',
  );
  const evilDir = join(tempRoot, 'outside-dir');
  mkdirSync(evilDir, { recursive: true });
  assert.throws(
    () => resolveValidatedReviewTargetDir({ repoRoot: repoDir, targetWorktreePath: evilDir }),
    (err) => err.statusCode === 400,
  );

  // Symlinked file inside repo blocked in files mode
  const secretOutsideFile = join(evilDir, 'outside.txt');
  writeFileSync(secretOutsideFile, 'secret', 'utf8');
  const linkInRepo = join(repoDir, 'src', 'link.txt');
  let linked = false;
  try {
    symlinkSync(secretOutsideFile, linkInRepo);
    linked = existsSync(linkInRepo);
  } catch {
    linked = false;
  }
  if (linked) {
    await assert.rejects(
      () =>
        packStdinReviewPayload({
          repoRoot: repoDir,
          taskPrompt: 'Try symlink.',
          reviewContext: { mode: 'files', files: ['src/link.txt'] },
        }),
      (err) => err.statusCode === 403 && err.code === 'SYMLINK_ESCAPE',
    );
  }
  void dirname;
});

test('Secret scanning catches all 8 rule classes Fail-Closed without echoing raw secrets and ignores placeholders', async (t) => {
  // Construct test specimens dynamically to avoid static pattern false triggers
  const secretCases = [
    ['pem_private_key', `${'-----BEGIN '}${'RSA PRIVATE KEY-----'}\nABCDEF123456\n${'-----END '}${'RSA PRIVATE KEY-----'}`],
    ['anthropic_or_openai_key', `${'sk-ant-'}${'api03_'}${'A1B2C3D4E5F6G7H8I9J0'}`],
    ['github_token', `${'ghp_'}${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'}`],
    ['aws_access_key', `${'AKIA'}${'9876543210ABCDEF'}`],
    ['google_api_key', `${'AIza'}${'SyB_1234567890abcdefGHIJKLMN0123456'}`],
    ['slack_token', `${'xoxb-'}${'12345678901-123456789012-abcDEFghiJKL'}`],
    ['jwt_token', `${'eyJ'}${'hbGciOiJIUzI1NiJ9'}.${'eyJ'}${'zdWIiOiIxMjM0NTY3ODkwIn0'}.${'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'}`],
    ['high_entropy_secret_assignment', `api_key = "${'Kx9mPq2wRz8vTn4bYc6jLh0dFs7gAe1X'}"`],
  ];

  for (const [ruleName, specimen] of secretCases) {
    const scanRes = scanTextForHardcodedSecrets(specimen, { filePath: 'src/config.mjs' });
    assert.equal(scanRes.ok, false, `Expected rule ${ruleName} to match`);
    assert.equal(scanRes.findings[0].rule, ruleName);
    assert.equal(Object.keys(scanRes.findings[0]).sort().join(','), 'line,path,rule');
    const coreFrag = specimen.slice(-12);
    assert.equal(JSON.stringify(scanRes).includes(coreFrag), false, `Must NEVER leak secret value for ${ruleName}`);
  }

  // Placeholders must NOT false-positive
  for (const safeLine of [
    'const api_key = "your_api_key_placeholder";',
    'const password = process.env.DB_PASSWORD;',
    'const secret = "lib/engines/claude-ssh.mjs";',
  ]) {
    assert.equal(scanTextForHardcodedSecrets(safeLine).ok, true, `False positive on safe line: ${safeLine}`);
  }

  // Pack-time Fail-Closed on staged diff with secret & on oversized payload
  const { repoDir } = makeTmpRepo(t, 'pt-packer-sec-');
  const syntheticToken = `${'ghp_'}${'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6'}`;
  writeFileSync(join(repoDir, 'src', 'app.mjs'), `export const tok = "${syntheticToken}";\n`, 'utf8');
  execFileSync('git', ['add', 'src/app.mjs'], { cwd: repoDir, stdio: 'ignore' });

  await assert.rejects(
    () =>
      packStdinReviewPayload({
        repoRoot: repoDir,
        taskPrompt: 'Review.',
        reviewContext: { mode: 'staged' },
      }),
    (err) =>
      err.statusCode === 400 &&
      err.code === 'claude_ssh_secret_detected' &&
      !err.message.includes(syntheticToken) &&
      !JSON.stringify(err.findings || []).includes(syntheticToken),
  );

  // Clean file exceeding maxPayloadBytes -> claude_ssh_payload_too_large
  writeFileSync(join(repoDir, 'src', 'app.mjs'), `// ${'a'.repeat(600)}\n`, 'utf8');
  execFileSync('git', ['add', 'src/app.mjs'], { cwd: repoDir, stdio: 'ignore' });
  await assert.rejects(
    () =>
      packStdinReviewPayload({
        repoRoot: repoDir,
        taskPrompt: 'Review large file.',
        reviewContext: { mode: 'files', files: ['src/app.mjs'] },
        maxPayloadBytes: 300,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_payload_too_large' && err.actualBytes > 300,
  );

  // Exclusion & binary helper unit assertions
  assert.equal(isExcludedSensitiveOrLockPath('a/b/.git/HEAD').reason, 'git_internal');
  assert.equal(isExcludedSensitiveOrLockPath('yarn.lock').reason, 'lockfile');
  assert.equal(isExcludedSensitiveOrLockPath('keys/prod.pem').reason, 'sensitive_file');
  assert.equal(isExcludedSensitiveOrLockPath('id_ed25519').reason, 'sensitive_file');
  assert.equal(isBinaryBuffer(Buffer.from([0x65, 0x00, 0x66])), true);
  assert.equal(isBinaryBuffer(Buffer.from('plain utf8 text', 'utf8')), false);
  assert.equal(isFileBinaryHead(join(repoDir, 'src', 'app.mjs')), false);
});

test('Phase 1.1 security regressions: ReDoS < 200ms, git diff hardening (--literal-pathspecs & noprefix/mnemonicPrefix), fail-closed diff parse, and Windows 8.3 short-name rejection', async (t) => {
  // 1. P1-1: PEM regex ReDoS regression (10,000 spaces must complete < 200ms) + 64KB chunked single-line scan
  const redosSpecimen = `${'-----BEGIN '}${' '.repeat(10_000)}X`;
  const t0 = performance.now();
  const redosScan = scanTextForHardcodedSecrets(redosSpecimen);
  const elapsedMs = performance.now() - t0;
  assert.equal(redosScan.ok, true);
  assert.ok(elapsedMs < 200, `Expected ReDoS scan < 200ms, took ${elapsedMs.toFixed(2)}ms`);

  const lateToken = `${'ghp_'}${'M9n8B7v6C5x4Z3a2S1d0F9g8H7j6'}`;
  const hugeLine = `${'a'.repeat(70_000)} ${lateToken}`;
  const chunkScan = scanTextForHardcodedSecrets(hugeLine);
  assert.equal(chunkScan.ok, false);
  assert.equal(chunkScan.findings[0].rule, 'github_token');

  // Verify 64KB chunk overlap catches a secret spanning offset 65536
  const crossBoundaryLine = `${'x'.repeat(65_530)} ${lateToken}`;
  const overlapScan = scanTextForHardcodedSecrets(crossBoundaryLine);
  assert.equal(overlapScan.ok, false);
  assert.equal(overlapScan.findings[0].rule, 'github_token');

  // Redact helper strips historical assistant secret examples cleanly
  const sampleHistory = `Note: avoid ${'-----BEGIN '}${'RSA PRIVATE KEY-----'} and ${lateToken}`;
  const redactedHist = redactSecretsInHistoricalText(sampleHistory);
  assert.equal(scanTextForHardcodedSecrets(redactedHist).ok, true);

  // 2. P2-1: Real repo with diff.noprefix=true & diff.mnemonicPrefix=true + glob metachar file (foo[1].mjs) alongside .env
  const { tempRoot, repoDir } = makeTmpRepo(t, 'pt-packer-sec11-');
  execFileSync('git', ['config', 'diff.noprefix', 'true'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'diff.mnemonicPrefix', 'true'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'src', 'glob[1].mjs'), 'export const g = 1;\n', 'utf8');
  writeFileSync(join(repoDir, '.env'), 'TOP=secret\n', 'utf8');
  execFileSync('git', ['add', 'src/glob[1].mjs', '.env'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add glob file'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'src', 'glob[1].mjs'), 'export const g = 2;\n', 'utf8');
  writeFileSync(join(repoDir, '.env'), 'TOP=changed\n', 'utf8');

  const noprefixRes = await packStdinReviewPayload({
    repoRoot: repoDir,
    taskPrompt: 'Inspect unstaged with noprefix.',
    reviewContext: { mode: 'unstaged' },
  });
  assert.deepEqual(noprefixRes.includedFiles, ['src/glob[1].mjs']);
  assert.ok(noprefixRes.excludedFiles.some((e) => e.path === '.env'));
  assert.equal(noprefixRes.payload.includes('TOP=changed'), false);

  // Mock git verifying exact top-level -c flags, --literal-pathspecs, --src-prefix=a/, --dst-prefix=b/, --no-textconv, and POSIX '*' filename
  const recordedGitCalls = [];
  const mockWildcardRes = await packStdinReviewPayload({
    repoRoot: repoDir,
    taskPrompt: 'Inspect POSIX wildcard filename.',
    reviewContext: { mode: 'staged' },
    execFileFn: (_bin, args, _opts, cb) => {
      recordedGitCalls.push(args);
      if (args.includes('--name-only')) {
        cb(null, 'src/wild*card.mjs\0.env\0', '');
        return;
      }
      cb(
        null,
        'diff --git a/src/wild*card.mjs b/src/wild*card.mjs\nindex 111..222 100644\n--- a/src/wild*card.mjs\n+++ b/src/wild*card.mjs\n@@ -1 +1 @@\n-a\n+b\n',
        '',
      );
    },
  });
  assert.deepEqual(mockWildcardRes.includedFiles, ['src/wild*card.mjs']);
  const batchDiffCall = recordedGitCalls.find((a) => !a.includes('--name-only'));
  assert.ok(batchDiffCall);
  assert.ok(batchDiffCall.indexOf('--literal-pathspecs') > 0);
  assert.ok(batchDiffCall.indexOf('--literal-pathspecs') < batchDiffCall.indexOf('diff'));
  assert.ok(batchDiffCall.includes('diff.mnemonicPrefix=false'));
  assert.ok(batchDiffCall.includes('diff.noprefix=false'));
  assert.ok(batchDiffCall.includes('--no-textconv'));
  assert.ok(batchDiffCall.includes('--src-prefix=a/'));
  assert.ok(batchDiffCall.includes('--dst-prefix=b/'));

  // Malformed diff header MUST Fail-Closed 400 claude_ssh_diff_parse_failed (no '<diff>' fallback!)
  await assert.rejects(
    () =>
      packStdinReviewPayload({
        repoRoot: repoDir,
        taskPrompt: 'Malformed header test.',
        reviewContext: { mode: 'unstaged' },
        execFileFn: (_bin, args, _opts, cb) => {
          if (args.includes('--name-only')) {
            cb(null, 'src/app.mjs\0', '');
            return;
          }
          cb(null, 'diff --git src/app.mjs src/app.mjs\n+injected=line\n', '');
        },
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_diff_parse_failed',
  );

  // 3. P3-2: Windows 8.3 short-name blocking in files and targetWorktreePath on Windows
  if (process.platform === 'win32') {
    for (const shortPath of ['GIT~1/config', 'ENV~1', 'sub/SEC~1.ENV']) {
      assert.throws(
        () => validateReviewContextInput({ mode: 'files', files: [shortPath] }),
        (err) => err.statusCode === 400,
        `Expected 8.3 short-name rejection for ${shortPath}`,
      );
    }
    const shortTarget = join(tempRoot, '.worktrees', 'demo-repo', 'GIT~1');
    mkdirSync(shortTarget, { recursive: true });
    assert.throws(
      () => resolveValidatedReviewTargetDir({ repoRoot: repoDir, targetWorktreePath: shortTarget }),
      (err) => err.statusCode === 400,
    );
  } else {
    assert.throws(
      () =>
        resolveValidatedReviewTargetDir({
          repoRoot: repoDir,
          targetWorktreePath: join(repoDir, 'ENV~1'),
          platform: 'win32',
        }),
      (err) => err.statusCode === 400,
    );
  }
});

test('ASSIGNMENT_SECRET_RE catches quoted, JSON, .env/YAML secrets while ignoring unquoted code expressions in O(N)', () => {
  const synthVal = ['Kx9mPq2w', 'Rz8vTn4b', 'Yc6jLh0d', 'Fs7gAe1X'].join('');
  const synthEnvVal = ['AbCdEf12', '34567890', 'GhIjKlMn'].join('');
  const eq = '=';
  const col = ':';

  // 1. Positive detections: quoted (`"`, `'`, non-interpolated `` ` ``), JSON `"client_secret": "..."`, Go `:=`, .env / YAML unquoted
  const positiveCases = [
    ['double-quoted JS assignment', `const apiKey ${eq} "${synthVal}";`],
    ['single-quoted YAML/JS field', `secret${col} '${synthVal}'`],
    ['non-interpolated backtick string', `const api_key ${eq} \`${synthVal}\`;`],
    ['JSON quoted key', `{"client_secret"${col} "${synthVal}"}`],
    ['Go short var decl', `client_secret ${col}${eq} "${synthVal}"`],
    ['.env unquoted literal', `API_SECRET${eq}${synthEnvVal}`],
    ['.env unquoted literal with comment', `API_SECRET${eq}${synthEnvVal} # prod`],
    ['YAML unquoted literal', `client_secret${col} ${synthEnvVal}`],
  ];

  for (const [label, line] of positiveCases) {
    const scanRes = scanTextForHardcodedSecrets(line, { filePath: 'src/config.mjs' });
    assert.equal(scanRes.ok, false, `Expected detection for ${label}`);
    assert.equal(scanRes.findings[0].rule, 'high_entropy_secret_assignment', `Unexpected rule for ${label}`);
    const coreFrag = synthVal.slice(-12);
    assert.equal(JSON.stringify(scanRes).includes(coreFrag), false);

    const redacted = redactSecretsInHistoricalText(line);
    assert.equal(scanTextForHardcodedSecrets(redacted).ok, true, `Redacted output still flagged for ${label}`);
    assert.match(redacted, /\[redacted-secret\]/);
    assert.equal(redacted.includes(synthVal), false);
    assert.equal(redacted.includes(synthEnvVal), false);
  }

  // Mixed line: benign property chain followed by real quoted secret on the same line
  const mixedLine = `const xSecret ${eq} obj.prop.chain; const apiKey ${eq} "${synthVal}";`;
  const mixedScan = scanTextForHardcodedSecrets(mixedLine, { filePath: 'src/mixed.mjs' });
  assert.equal(mixedScan.ok, false);
  assert.equal(mixedScan.findings[0].rule, 'high_entropy_secret_assignment');
  const mixedRedacted = redactSecretsInHistoricalText(mixedLine);
  assert.match(mixedRedacted, /obj\.prop\.chain/);
  assert.match(mixedRedacted, /const apiKey = "\[redacted-secret\]";/);
  assert.equal(mixedRedacted.includes(synthVal), false);

  // 2. Negative cases: unquoted code expressions must NOT false-positive
  const safeCodeLines = [
    `const callsBeforeCommittedSecret ${eq} harness.state.queryCalls;`,
    `const apiSecret ${eq} obj.prop.chain;`,
    `this.apiKey ${eq} this.config.apiSecret;`,
    `const mySecret ${eq} process.env.MY_SECRET;`,
    `const viteSecret ${eq} import.meta.env.VITE_SECRET_KEY;`,
    `const runtimeSecret ${eq} getRuntimeApiSecret(env);`,
    `const methodSecret ${eq} obj.getRuntimeSecret(cfg);`,
    `const mappedSecret ${eq} cachedSecretsByTenant[tenantId];`,
    `const optSecret ${eq} longProviderConfig?.apiSecret;`,
    `const cmpA ${eq} (cfg.apiSecret ${eq}${eq}${eq} expectedSecretHashValue);`,
    `const cmpNoSpace ${eq} cfg.apiSecret${eq}${eq}${eq}expectedSecretHashValue;`,
    `const templatedKey ${eq} \`prefix_\${runtimeApiKeyValue}_suffix\`;`,
    `const templatedPrefix ${eq} \`${synthVal.slice(0, 16)}\${dynamicSuffix}\`;`,
    `const relPathSecret ${eq} ../fixtures/sample_secret_fixture;`,
  ];

  for (const safeLine of safeCodeLines) {
    const scanRes = scanTextForHardcodedSecrets(safeLine, { filePath: 'src/safe.mjs' });
    assert.equal(scanRes.ok, true, `Unexpected false positive on code line: ${safeLine}`);
    assert.equal(redactSecretsInHistoricalText(safeLine), safeLine, `Safe code line was altered by redactor: ${safeLine}`);
  }

  // 3. O(N) / ReDoS guard on 64KB hostile assignment lines
  const hostileInputs = [
    `secret${' '.repeat(64_000)}`,
    `secret ${eq} "${'A'.repeat(64_000)}!`,
    `secret ${eq} obj.${'prop.'.repeat(12_000)}chain`,
    `secret ${eq} ${'Ab'.repeat(30_000)}`,
    'secret   '.repeat(7_000),
  ];
  for (const hostile of hostileInputs) {
    const t0 = performance.now();
    const res = scanTextForHardcodedSecrets(hostile, { filePath: 'src/hostile.mjs' });
    const elapsed = performance.now() - t0;
    assert.equal(res.ok, true);
    assert.ok(elapsed < 200, `Expected linear ASSIGNMENT_SECRET_RE scan < 200ms, took ${elapsed.toFixed(2)}ms`);
  }
});

test('thr-675 scanner regressions: vendor tokens, dot/space bypasses, quoted special chars, chained/AWS/Rails keys, PEM blocks, URLs & 64KB -eyJ ReDoS', () => {
  const eq = '=';
  const col = ':';
  const randAlnum = ['A1b2C3d4', 'E5f6G7h8', 'I9j0K1l2'].join('');
  const randAlpha = ['KxMPqWRz', 'VTnBYcJL', 'hDFsGAeX'].join('');
  const randSpecialDq = ['Kx9mPq2w', 'Rz8vTn4b', '!Yc6j'].join('');
  const randAzure = ['aBc8Q~dE', 'fGhIjKlM', 'nOpQrStU'].join('');
  const randSpecialSq = ['p@ss#9W$', 'x2%Lm8!Q', 'z7^Tr'].join('');
  const ghpTok = ['ghp', ['A1b2C3d4', 'E5f6G7h8', 'I9j0K1l2', 'M3n4'].join('')].join('_');
  const sgTok = ['SG', ['AbCd1234', 'EfGh5678', 'IjKl'].join(''), ['MnOp9012', 'QrSt3456', 'UvWx'].join('')].join('.');
  const hvsTok = ['hvs', ['CAESIJ12', '34567890', 'AbCdEfGh'].join('')].join('.');
  const dpTok = ['dp', 'pt', ['ProdTok1', '23456789', 'AbCdEfGh'].join('')].join('.');

  // 1. P2-1: Vendor rules (SendGrid / HashiCorp Vault / Doppler) & token-like property chains
  for (const [expectedRule, line] of [
    ['sendgrid_api_key', `SENDGRID_KEY${eq}${sgTok}`],
    ['hashicorp_vault_token', `vault_token ${col} ${hvsTok}`],
    ['doppler_token', `DOPPLER_TOKEN${eq}${dpTok}`],
    ['high_entropy_secret_assignment', `api_key ${eq} prefix.${randAlnum}`],
    ['high_entropy_secret_assignment', `api_key ${eq} prefix.${randAlpha}`],
  ]) {
    const scanRes = scanTextForHardcodedSecrets(line, { filePath: 'src/vendor.mjs' });
    assert.equal(scanRes.ok, false, `Expected ${expectedRule} for ${line}`);
    assert.equal(scanRes.findings[0].rule, expectedRule);
    const redacted = redactSecretsInHistoricalText(line);
    assert.equal(scanTextForHardcodedSecrets(redacted).ok, true, `Redacted vendor line still flagged`);
    assert.match(redacted, /\[redacted-secret\]/);
  }

  // Legitimate multi-segment camelCase property chain must still pass
  assert.equal(scanTextForHardcodedSecrets(`const api_key ${eq} ctx.getRuntimeApiSecret.value;`).ok, true);

  // 2. P2-2: Trailing whitespace before `(`/ `[` must NOT exempt; non-identifier or token-like values before `(`/ `[` must NOT exempt;
  // historical redactor must run assignment redaction BEFORE vendor rules
  for (const line of [
    `client_secret${col} ${randAlnum} (prod)`,
    `password${col} ${randAlnum} [staging]`,
    `password${col} ${randAlnum}[staging]`,
    `api_key${eq}${['AbCd+EfG', 'h/IjKlMn', 'OpQr12=='].join('')}[0]`,
    `api_key${eq}${['Kx9m-Pq2w', '-Rz8v-Tn4b'].join('')}(test)`,
  ]) {
    const res = scanTextForHardcodedSecrets(line, { filePath: 'src/trailing.mjs' });
    assert.equal(res.ok, false, `Expected detection on trailing bypass specimen: ${line}`);
    const redacted = redactSecretsInHistoricalText(line);
    assert.equal(scanTextForHardcodedSecrets(redacted).ok, true);
  }

  const dualSameLine = `secret${eq}${randAlnum} ${ghpTok}`;
  const dualJoinedLine = `secret${eq}${randAlnum}_${ghpTok}`;
  for (const line of [dualSameLine, dualJoinedLine, `secret${eq}${ghpTok}`]) {
    const redacted = redactSecretsInHistoricalText(line);
    assert.equal(redacted.includes(randAlnum), false, 'Bare secret= prefix leaked in historical redaction');
    assert.equal(redacted.includes(ghpTok), false, 'ghp_ token leaked in historical redaction');
    assert.equal(scanTextForHardcodedSecrets(redacted).ok, true, 'Rescan failed after historical redaction');
    assert.match(redacted, /\[redacted-secret\]/);
  }

  // 3. P2-3: Quoted special characters (`!`, `@`, `#`, `$`, `%`, `~`) + URLs / placeholders / template exemptions
  for (const line of [
    `password ${eq} "${randSpecialDq}"`,
    `client_secret ${eq} "${randAzure}"`,
    `api_key ${eq} '${randSpecialSq}'`,
    `password ${eq} \`${randSpecialDq}\``,
    `secret ${eq} "https://admin:${['S3cur3P@', 'ssw0rd123'].join('')}@example.com/api"`,
  ]) {
    const res = scanTextForHardcodedSecrets(line, { filePath: 'src/quoted.mjs' });
    assert.equal(res.ok, false, `Expected quoted special-char secret detection: ${line}`);
    const redacted = redactSecretsInHistoricalText(line);
    assert.equal(scanTextForHardcodedSecrets(redacted).ok, true, `Rescan failed for ${line}`);
    assert.match(redacted, /\[redacted-secret\]/);
  }

  for (const safeLine of [
    `api_key ${eq} "https://example.com/docs/v1/api-key-guide"`,
    `secret ${eq} "http://localhost:8080/oauth/callback/path"`,
    `private_key ${eq} "file:///C:/Users/demo/.ssh/config_file"`,
    `secret ${eq} "ssh://git@github.com/org/private-repo.git"`,
    `password ${eq} "please-enter-your-password-here"`,
    `secret ${eq} "[redacted-secret]"`,
    `secret ${eq} \`prefix_\${runtimeApiKeyValue}_suffix\``,
  ]) {
    assert.equal(scanTextForHardcodedSecrets(safeLine).ok, true, `False positive on safe line: ${safeLine}`);
    assert.equal(redactSecretsInHistoricalText(safeLine), safeLine);
  }

  // 4. P3-1 & P3-2: Chained assignment + AWS_SECRET_ACCESS_KEY / SECRET_KEY_BASE
  const chainedLine = `this.secret ${eq} this.config.clientSecret ${eq} "${randSpecialDq}"`;
  const chainedEnvLine = `const api_key ${eq} process.env.SECRET_KEY ${eq} "${randSpecialDq}"`;
  for (const line of [chainedLine, chainedEnvLine]) {
    const res = scanTextForHardcodedSecrets(line, { filePath: 'src/chained.mjs' });
    assert.equal(res.ok, false, `Chained assignment bypassed scanner: ${line}`);
    const redacted = redactSecretsInHistoricalText(line);
    assert.equal(redacted.includes(randSpecialDq), false);
    assert.match(redacted, /\[redacted-secret\]/);
    assert.equal(scanTextForHardcodedSecrets(redacted).ok, true);
  }
  assert.match(redactSecretsInHistoricalText(chainedLine), /this\.config\.clientSecret = "\[redacted-secret\]"/);

  for (const keyLine of [
    `AWS_SECRET_ACCESS_KEY${eq}${['wJalrXUt', 'nFEMI/K7', 'MDENG/bP', 'xRfiCY9Z'].join('')}`,
    `SECRET_KEY_BASE${eq}${['7b9a1f4c', '8e2d0b6a', '3c5e7f9a', '1b3d5e7f'].join('')}`,
  ]) {
    const res = scanTextForHardcodedSecrets(keyLine, { filePath: '.env.prod' });
    assert.equal(res.ok, false, `Expected detection for ${keyLine}`);
    assert.equal(scanTextForHardcodedSecrets(redactSecretsInHistoricalText(keyLine)).ok, true);
  }

  // 5. P3-5: Full PEM block & truncated PEM block (missing END) redaction + O(N) guard
  const pemBegin = `${'-----BEGIN '}${'RSA PRIVATE KEY-----'}`;
  const pemEnd = `${'-----END '}${'RSA PRIVATE KEY-----'}`;
  const b64Line1 = ['MIIEowIB', 'AAKCAQEA', 'v1234567', '890AbCdEfGh'].join('');
  const b64Line2 = ['GhIjKlMn', 'OpQrStUv', 'WxYz1234', '56+/=='].join('');

  const fullPemHistory = [
    'Before key',
    pemBegin,
    'Proc-Type: 4,ENCRYPTED',
    b64Line1,
    b64Line2,
    pemEnd,
    'After safe line',
  ].join('\n');
  const redactedFullPem = redactSecretsInHistoricalText(fullPemHistory);
  assert.equal(redactedFullPem, 'Before key\n[redacted-secret]\nAfter safe line');
  assert.equal(scanTextForHardcodedSecrets(redactedFullPem).ok, true);

  const truncPemWithProse = [
    pemBegin,
    'Proc-Type: 4,ENCRYPTED',
    'DEK-Info: AES-128-CBC,AABBCC',
    '',
    b64Line1,
    b64Line2,
    'Normal follow-up question from user.',
  ].join('\n');
  const redactedTruncPem = redactSecretsInHistoricalText(truncPemWithProse);
  assert.equal(redactedTruncPem.includes(b64Line1), false);
  assert.equal(redactedTruncPem.includes(b64Line2), false);
  assert.equal(redactedTruncPem, '[redacted-secret]\nNormal follow-up question from user.');
  assert.equal(scanTextForHardcodedSecrets(redactedTruncPem).ok, true);

  const truncPemEof = `${pemBegin}\n${b64Line1}\nAbCd12==`;
  assert.equal(redactSecretsInHistoricalText(truncPemEof), '[redacted-secret]');

  const tPem0 = performance.now();
  const hostilePem = `${pemBegin}\n`.repeat(5_000);
  const hostilePemRedacted = redactSecretsInHistoricalText(hostilePem);
  assert.ok(performance.now() - tPem0 < 200, 'Hostile repeated PEM BEGIN redaction exceeded 200ms');
  assert.equal(scanTextForHardcodedSecrets(hostilePemRedacted).ok, true);

  // 6. P3-6: 64KB repeated `-eyJ` ReDoS guard (< 200ms for both scan & redact)
  for (const hostileJwt of [
    '-eyJ'.repeat(16_000),
    'a-eyJ'.repeat(12_000),
    '.eyJaaaaaaaaaa.eyJaaaaaaaaaa.x'.repeat(2_000),
  ]) {
    const t0 = performance.now();
    const scanRes = scanTextForHardcodedSecrets(hostileJwt, { filePath: 'src/jwt-hostile.mjs' });
    const redRes = redactSecretsInHistoricalText(hostileJwt);
    const dt = performance.now() - t0;
    assert.equal(scanRes.ok, true);
    assert.equal(redRes, hostileJwt);
    assert.ok(dt < 200, `Expected linear JWT scan+redact < 200ms, took ${dt.toFixed(2)}ms`);
  }
});

test('thr-678 review regressions: whole-var refs, unquoted camelCase/equals chains, camelCase segment allowlist, and linear ReDoS bounds', () => {
  const eq = '=';
  const col = ':';
  const randSpecialDq = ['Kx9mPq2w', 'Rz8vTn4b', '!Yc6j'].join('');
  const randDollarPw = ['$x2%Lm8!Q', '9z7^Tr4v', 'W3n@Kp'].join('');
  const randDollarAlnumPw = ['$', 'Kx9mPq2w', 'Rz8vTn4b', 'Yc6j'].join('');
  const oauthEnvRef = ['$', 'OAUTH2', '_', 'CLIENT', '_', 'SECRET'].join('');
  const camelDollarRef = ['$', 'default', 'Client', 'Secret'].join('');

  // 1. P2-A #1: Whole-value variable/template refs must NOT false-positive, while real passwords starting with `$` (including `$` + 20-char alnum) MUST still block
  for (const safeVarLine of [
    `export PGPASSWORD${eq}"$POSTGRES_PASSWORD"`,
    `export API_SECRET${eq}"${oauthEnvRef}"`,
    `const client_secret ${eq} "${camelDollarRef}"`,
    `const secret ${eq} "$(get_secret_value)"`,
    `const api_key ${eq} "{{secrets.API_TOKEN}}"`,
  ]) {
    assert.equal(scanTextForHardcodedSecrets(safeVarLine, { filePath: 'scripts/deploy.sh' }).ok, true, `False positive on var ref: ${safeVarLine}`);
    assert.equal(redactSecretsInHistoricalText(safeVarLine), safeVarLine);
  }

  for (const dollarRaw of [randDollarPw, randDollarAlnumPw]) {
    const dollarPwLine = `const password ${eq} "${dollarRaw}"`;
    const dollarScan = scanTextForHardcodedSecrets(dollarPwLine, { filePath: 'src/cfg.mjs' });
    assert.equal(dollarScan.ok, false, 'Real password starting with $ must NOT be exempted');
    assert.equal(dollarScan.findings[0].rule, 'high_entropy_secret_assignment');
    const dollarRedacted = redactSecretsInHistoricalText(dollarPwLine);
    assert.equal(dollarRedacted.includes(dollarRaw), false);
    assert.equal(scanTextForHardcodedSecrets(dollarRedacted).ok, true);
  }

  // 2. P2-A #2 + P3-A + P3-D: Unquoted camelCase single identifiers, clean camelCase multi-word chains with <=2 digits, and chained `=` assignments
  for (const safeCodeLine of [
    `const user ${eq} { password${col} hashedUserPassword };`,
    `const secret ${eq} config.oauth2ClientCredentials;`,
    `const secret ${eq} config.getDefaultWorkspaceConfigurationProvider;`,
    `const api_key ${eq} oauth2ClientCredentials;`,
  ]) {
    assert.equal(scanTextForHardcodedSecrets(safeCodeLine, { filePath: 'src/code.mjs' }).ok, true, `False positive on camelCase code: ${safeCodeLine}`);
    assert.equal(redactSecretsInHistoricalText(safeCodeLine), safeCodeLine);
  }

  // Real chained assignments with spaces and without spaces (including `=...="secret"`) must still detect & redact cleanly
  const chainedCamel = `const clientSecret ${eq} defaultClientSecret ${eq} "${randSpecialDq}"`;
  const chainedNoSpaceEnv = `api_key${eq}process.env.SECRET_KEY${eq}"${randSpecialDq}"`;
  const chainedNoSpaceCamel = `const clientSecret${eq}defaultClientSecret${eq}"${randSpecialDq}"`;
  for (const line of [chainedCamel, chainedNoSpaceEnv, chainedNoSpaceCamel]) {
    const res = scanTextForHardcodedSecrets(line, { filePath: 'src/chain.mjs' });
    assert.equal(res.ok, false, `Chained assignment bypassed scanner: ${line}`);
    const redacted = redactSecretsInHistoricalText(line);
    assert.equal(redacted.includes(randSpecialDq), false);
    assert.match(redacted, /\[redacted-secret\]/);
    assert.equal(scanTextForHardcodedSecrets(redacted).ok, true, `Rescan failed after redacting: ${line}`);
  }
  assert.equal(
    redactSecretsInHistoricalText(chainedCamel),
    `const clientSecret ${eq} defaultClientSecret ${eq} "[redacted-secret]"`,
  );
  assert.equal(
    redactSecretsInHistoricalText(chainedNoSpaceEnv),
    `api_key${eq}process.env.SECRET_KEY${eq}"[redacted-secret]"`,
  );

  // 3. P3-B: Linear < 200ms guarantees on 60k colons after https://, 60k unclosed `${`, and codex-client 64KB `-eyJ`
  const hostileUrl = `secret ${eq} "https://${':'.repeat(60_000)}"`;
  const tUrl0 = performance.now();
  assert.equal(scanTextForHardcodedSecrets(hostileUrl, { filePath: 'src/url-redos.mjs' }).ok, true);
  assert.ok(performance.now() - tUrl0 < 200, '60k colons URL scan exceeded 200ms');

  const hostileDollarBrace = `secret ${eq} "${randSpecialDq}${'${'.repeat(30_000)}"`;
  const tTpl0 = performance.now();
  assert.equal(scanTextForHardcodedSecrets(hostileDollarBrace, { filePath: 'src/tpl-redos.mjs' }).ok, true);
  assert.ok(performance.now() - tTpl0 < 200, '60k unclosed ${ scan exceeded 200ms');

  const realJwt = `${'eyJ'}${'hbGciOiJIUzI1NiJ9'}.${'eyJ'}${'zdWIiOiIxMjM0NTY3ODkwIn0'}.${'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'}`;
  assert.equal(redactPotentialSecrets(`token=${realJwt}`), 'token=[redacted]');
  for (const hostileCodexJwt of ['-eyJ'.repeat(16_000), 'a-eyJ'.repeat(12_000)]) {
    const tCodex0 = performance.now();
    const out = redactPotentialSecrets(hostileCodexJwt);
    const dt = performance.now() - tCodex0;
    assert.equal(out, hostileCodexJwt);
    assert.ok(dt < 200, `codex-client redactPotentialSecrets exceeded 200ms: ${dt.toFixed(2)}ms`);
  }
});

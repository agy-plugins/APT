import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  openStoreDb,
  closeStoreDb,
  queryTasksByKeys,
  updateTaskLastDossierRefreshInDb,
} from '../lib/db.mjs';
import { resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  executeTaskDossierAction,
  executeTaskTodosAction,
  initCoordinator,
  loadRegistry,
  manageTasks,
  manageTaskTodos,
  resetRepoInfoCache,
  resetStorePerfCaches,
  saveRegistry,
} from '../lib/store.mjs';
import {
  applyTodoMutationToMarkdown,
  applyTodoOpsToMarkdown,
  computeDossierContentSha256,
  queryTodosFromScanned,
  resolveDossierSectionKeyFromHeading,
  scanMarkdownTodos,
  stripTrailingHeadingHashes,
  trimEdgeNewlines,
  trimTrailingNewlines,
} from '../lib/task-todos.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const STORE_URL = pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href;
const DB_URL = pathToFileURL(join(REPO_ROOT, 'lib', 'db.mjs')).href;

function createTempEnv(t, prefix = 'pt-task-todos-crud-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'APT_PLUGIN_ROOT',
    'PROJECT_THREADS_PLUGIN_ROOT',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.APT_PLUGIN_ROOT;
  delete process.env.PROJECT_THREADS_PLUGIN_ROOT;
  resetModelConfigCache();
  resetRepoInfoCache();
  resetStorePerfCaches();

  t.after(() => {
    closeStoreDb(stateDir);
    resetModelConfigCache();
    resetRepoInfoCache();
    resetStorePerfCaches();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function callMcpBatch(env, requests) {
  const res = spawnSync(process.execPath, ['mcp/server.mjs'], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      },
      { tempRoot: env.tempRoot },
    ),
    input: `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `MCP exited ${res.status}: ${res.stderr}`);
  return res.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('Pure task-todos engine: lossless scan, orphan-indent delete_todo fix, cascade subtree rules, insert/update/moveTo/batch atomicity', () => {
  const dossierMd = [
    '# [tsk-001] Engine Test',
    '',
    '## 背景与目标',
    '',
    '- [ ] 背景条目不应混入待办',
    '',
    '## 当前待办与路线图',
    '',
    '- [ ] Leaf with notes',
    '  - Detail note 1',
    '  ```sh',
    '  echo "keep block boundary"',
    '  ```',
    '- [ ] Parent task',
    '  - Parent note line',
    '  - [ ] Child task A',
    '    - Child note line',
    '  - [x] Child task B',
    '- [ ] Trailing sibling',
    '',
  ].join('\n');

  const scanned = scanMarkdownTodos(dossierMd);
  assert.equal(scanned.hasTodosSection, true);
  assert.equal(scanned.todos.length, 5);
  assert.equal(scanned.todos[0].childCount, 0);
  assert.equal(scanned.todos[1].childCount, 2);
  assert.equal(scanned.todos[2].parentTodoId, scanned.todos[1].todoId);
  assert.match(scanned.todos[0].todoId, /^[0-9a-f]{16}#\d+$/);

  // 1. delete_todo on leaf MUST clean indented note + indented code fence without orphan indentation
  const leafDeleted = applyTodoMutationToMarkdown(dossierMd, {
    action: 'delete_todo',
    todoIndex: 0,
  });
  assert.equal(leafDeleted.markdown.includes('Leaf with notes'), false);
  assert.equal(leafDeleted.markdown.includes('Detail note 1'), false);
  assert.equal(leafDeleted.markdown.includes('echo "keep block boundary"'), false);
  assert.equal(leafDeleted.markdown.includes('<!--'), false);
  assert.ok(leafDeleted.markdown.includes('- [ ] Parent task'));

  // 2. delete_todo on parent with children fails closed (400 todo_has_children + childCount) unless cascade: true
  assert.throws(
    () =>
      applyTodoMutationToMarkdown(dossierMd, {
        action: 'delete_todo',
        lineHash: scanned.todos[1].todoId,
      }),
    (err) => err?.code === 'todo_has_children' && err?.statusCode === 400 && err?.childCount === 2,
  );
  const cascadeDeleted = applyTodoMutationToMarkdown(dossierMd, {
    action: 'delete_todo',
    lineHash: scanned.todos[1].todoId,
    cascade: true,
  });
  assert.equal(cascadeDeleted.markdown.includes('Parent task'), false);
  assert.equal(cascadeDeleted.markdown.includes('Child task A'), false);
  assert.equal(cascadeDeleted.markdown.includes('Child note line'), false);
  assert.ok(cascadeDeleted.markdown.includes('- [ ] Trailing sibling'));

  // 3. insert: parentTodoId (+2 spaces & inherited marker), afterTodoId, beforeTodoId, sectionHeading + createSectionIfMissing
  const childIns = applyTodoOpsToMarkdown(dossierMd, {
    action: 'insert',
    parentTodoId: scanned.todos[1].todoId,
    position: 'bottom',
    items: [
      { text: 'Child task C', checked: false, notes: ['Added under Parent'] },
    ],
  });
  assert.equal(childIns.content.includes('<!--'), false);
  const afterInsScan = scanMarkdownTodos(childIns.content);
  const addedChildC = afterInsScan.todos.find((td) => td.text === 'Child task C');
  assert.ok(addedChildC);
  assert.equal(addedChildC.depth, 1);
  assert.equal(addedChildC.parentTodoId, afterInsScan.todos[1].todoId);
  assert.deepEqual(addedChildC.noteLines, ['Added under Parent']);

  const secIns = applyTodoOpsToMarkdown(childIns.content, {
    action: 'insert',
    sectionHeading: 'Phase 2',
    createSectionIfMissing: true,
    text: 'New phase deliverable thr-009',
  });
  assert.ok(secIns.content.includes('### Phase 2'));
  const p2Scan = scanMarkdownTodos(secIns.content);
  const p2Item = p2Scan.todos.find((td) => td.sectionHeading === 'Phase 2');
  assert.ok(p2Item);
  assert.deepEqual(p2Item.linkedThreadIds, ['thr-009']);

  // 4. update: partial field preservation, appendNote, notes replace, moveTo (parent re-indent + anti-cycle)
  const updAppend = applyTodoOpsToMarkdown(secIns.content, {
    action: 'update',
    todoId: p2Item.todoId,
    checked: true,
    appendNote: 'Verified locally',
  });
  const p2Updated = scanMarkdownTodos(updAppend.content).todos.find((td) => td.text === 'New phase deliverable thr-009');
  assert.equal(p2Updated.checked, true);
  assert.deepEqual(p2Updated.noteLines, ['Verified locally']);

  // Anti-cycle check on moveTo self or descendant subtree
  const beforeMoveScan = scanMarkdownTodos(updAppend.content);
  const parentItem = beforeMoveScan.todos.find((td) => td.text === 'Parent task');
  const childItemA = beforeMoveScan.todos.find((td) => td.text === 'Child task A');
  assert.throws(
    () =>
      applyTodoOpsToMarkdown(updAppend.content, {
        action: 'update',
        todoId: parentItem.todoId,
        moveTo: { parentTodoId: childItemA.todoId },
      }),
    (err) => err?.code === 'invalid_todo_reorder_hierarchy' && err?.statusCode === 400,
  );

  // Move leaf p2Updated under Parent task
  const movedRes = applyTodoOpsToMarkdown(updAppend.content, {
    action: 'update',
    todoId: p2Updated.todoId,
    moveTo: { parentTodoId: parentItem.todoId },
  });
  const movedScan = scanMarkdownTodos(movedRes.content);
  const landed = movedScan.todos.find((td) => td.text === 'New phase deliverable thr-009');
  assert.equal(landed.depth, 1);
  assert.equal(landed.parentTodoId, parentItem.todoId);
  assert.deepEqual(landed.noteLines, ['Verified locally']);

  // 5. batch atomicity: deleting parent with cascade=true + updating its child in the same batch MUST roll back cleanly with failedOpIndex=1
  const snapForBatch = scanMarkdownTodos(movedRes.content);
  const bParent = snapForBatch.todos.find((td) => td.text === 'Parent task');
  const bChild = snapForBatch.todos.find((td) => td.text === 'Child task A');
  assert.throws(
    () =>
      applyTodoOpsToMarkdown(movedRes.content, {
        action: 'batch',
        ops: [
          { op: 'delete', todoId: bParent.todoId, cascade: true },
          { op: 'update', todoId: bChild.todoId, checked: true },
        ],
      }),
    (err) => err?.code === 'batch_conflict' && err?.failedOpIndex === 1,
  );

  // Duplicate lines + batch edit + insert remains unambiguous via pre-batch snapshot anchors
  const dupMd = [
    '# [tsk-002] Duplicate Anchors',
    '',
    '## Roadmap & Todos',
    '',
    '- [ ] Repeat item',
    '- [ ] Repeat item',
    '',
  ].join('\n');
  const dupScan = scanMarkdownTodos(dupMd);
  assert.notEqual(dupScan.todos[0].todoId, dupScan.todos[1].todoId);
  const dupBatch = applyTodoOpsToMarkdown(dupMd, {
    action: 'batch',
    ops: [
      { op: 'update', todoId: dupScan.todos[0].todoId, text: 'First renamed', checked: true },
      { op: 'update', todoId: dupScan.todos[1].todoId, appendNote: 'Second note' },
    ],
  });
  const afterDup = scanMarkdownTodos(dupBatch.content);
  assert.equal(afterDup.todos[0].text, 'First renamed');
  assert.equal(afterDup.todos[0].checked, true);
  assert.equal(afterDup.todos[1].text, 'Repeat item');
  assert.deepEqual(afterDup.todos[1].noteLines, ['Second note']);

  // Query & filter projection
  const qRes = queryTodosFromScanned(afterDup, {
    status: 'open',
    includeNotes: true,
    limit: 10,
    offset: 0,
  });
  assert.equal(qRes.todos.length, 1);
  assert.deepEqual(qRes.todos[0].noteLines, ['Second note']);
});

test('manageTaskTodos service + CRLF external doc + CAS + cross-project isolation + running bg refresh bypass', async (t) => {
  const env = createTempEnv(t, 'pt-todos-svc-');
  const repoA = join(env.tempRoot, 'repo-a');
  const repoB = join(env.tempRoot, 'repo-b');
  initGitRepo(repoA);
  initGitRepo(repoB);

  const coordA = 'conv-coord-todos-a';
  const coordB = 'conv-coord-todos-b';
  await initCoordinator({ workspacePath: repoA, conversationId: coordA, title: 'Proj A' });
  await initCoordinator({ workspacePath: repoB, conversationId: coordB, title: 'Proj B' });

  const tA = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: coordA,
    title: '待办引擎测试',
  });
  await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoA,
    coordinatorId: coordA,
    taskId: tA.task.localId,
  });

  // Simulated running background refresh MUST NOT block manageTaskTodos or partial update_dossier
  const db = openStoreDb();
  updateTaskLastDossierRefreshInDb(db, tA.task.taskKey, {
    status: 'running',
    threadId: 'pt-running-refresh-1',
    startedAt: '2026-12-10T01:00:00.000Z',
  });

  const insA = await manageTaskTodos({
    action: 'insert',
    workspacePath: repoA,
    coordinatorId: coordA,
    taskId: tA.task.localId,
    callerSource: 'mcp',
    items: [
      { text: 'P0 Fix bug thr-001', notes: ['First note'] },
      { text: 'Write unit tests' },
    ],
  });
  assert.equal(insA.ok, true);
  assert.equal(insA.todos.length, 2);

  // Verify ledger records todo_crud, touchedSections: ['todos'], touchedTodoIds, and timestamps
  const savedTask = queryTasksByKeys(db, [tA.task.taskKey])[tA.task.taskKey];
  const lastLedger = savedTask.dossierWriteLedger.at(-1);
  assert.equal(lastLedger.kind, 'todo_crud');
  assert.deepEqual(lastLedger.touchedSections, ['todos']);
  assert.equal(lastLedger.touchedTodoIds.length, 2);
  assert.ok(savedTask.lastManualOrCoordWriteAt);
  assert.ok(savedTask.lastCoordinatorSyncedAt);

  // Partial update_dossier also allowed while bg refresh is running, with CAS
  const partialOk = await manageTasks({
    action: 'update_dossier',
    workspacePath: repoA,
    coordinatorId: coordA,
    taskId: tA.task.localId,
    section: 'solution',
    mode: 'replace',
    content: 'Architecture finalized.',
    expectedBaseSha256: insA.contentSha256,
  });
  assert.equal(partialOk.ok, true);

  // Stale expectedBaseSha256 -> 409 dossier_conflict with currentSha256 & latestTodos
  await assert.rejects(
    () =>
      manageTaskTodos({
        action: 'update',
        workspacePath: repoA,
        coordinatorId: coordA,
        taskId: tA.task.localId,
        todoId: insA.todos[0].todoId,
        checked: true,
        expectedBaseSha256: insA.contentSha256,
      }),
    (err) =>
      err?.code === 'dossier_conflict' &&
      err?.statusCode === 409 &&
      err?.currentSha256 === partialOk.dossier.contentSha256 &&
      Array.isArray(err?.latestTodos) &&
      err.latestTodos.length === 2,
  );

  // Omitting expectedBaseSha256 still succeeds when todoId matches verbatim
  const omitCasUpdate = await manageTaskTodos({
    action: 'update',
    workspacePath: repoA,
    coordinatorId: coordA,
    taskId: tA.task.localId,
    todoId: insA.todos[0].todoId,
    checked: true,
    appendNote: 'Done without explicit SHA',
  });
  assert.equal(omitCasUpdate.todos[0].checked, true);

  // Cross-project fail-closed rejection
  await assert.rejects(
    () =>
      manageTaskTodos({
        action: 'list',
        workspacePath: repoB,
        coordinatorId: coordB,
        taskId: tA.task.taskKey,
      }),
    /Cross-project access denied|not found/i,
  );

  // External CRLF checklist document mount + lossless CRUD
  const docsDir = join(repoA, 'docs');
  mkdirSync(docsDir, { recursive: true });
  const extChecklist = join(docsDir, 'release-check.md');
  const crlfInitial = '# Release Checklist\r\n\r\n## QA\r\n- [ ] Smoke check\r\n  Existing note\r\n- [x] Build signed\r\n';
  writeFileSync(extChecklist, crlfInitial, 'utf8');

  const mountRes = await executeTaskTodosAction({
    action: 'mount_checklist_doc',
    workspacePath: repoA,
    coordinatorId: coordA,
    filePath: extChecklist,
    label: 'Release QA',
  });
  const docId = mountRes.doc.docId;

  // Scope-wide list aggregates both task dossier & mounted doc
  const aggList = await manageTaskTodos({
    action: 'list',
    workspacePath: repoA,
    coordinatorId: coordA,
    includeNotes: true,
  });
  assert.equal(aggList.sources.length, 2);
  assert.equal(aggList.todos.length, 4);

  const docTodos = aggList.todos.filter((td) => td.sourceId === docId);
  const docBatch = await manageTaskTodos({
    action: 'batch',
    workspacePath: repoA,
    coordinatorId: coordA,
    docId,
    expectedBaseSha256: mountRes.source.contentSha256,
    ops: [
      { op: 'update', todoId: docTodos[0].todoId, checked: true },
      { op: 'insert', sectionHeading: 'QA', position: 'bottom', text: 'Verify changelog' },
    ],
  });
  assert.equal(docBatch.ok, true);
  const rawAfter = readFileSync(extChecklist, 'utf8');
  assert.ok(rawAfter.includes('\r\n'), 'CRLF line endings must be preserved in external checklist');
  assert.equal(rawAfter.replace(/\r\n/g, '').includes('\n'), false, 'Must not inject bare LF into CRLF checklist');
  assert.ok(rawAfter.includes('  Existing note\r\n'));
  assert.ok(rawAfter.includes('- [x] Smoke check\r\n'));
  assert.ok(rawAfter.includes('- [ ] Verify changelog'));

  // Deleting empty in task dossier restores placeholder
  const leafList = await manageTaskTodos({
    action: 'list',
    workspacePath: repoA,
    coordinatorId: coordA,
    taskId: tA.task.localId,
  });
  const delAll = await manageTaskTodos({
    action: 'delete',
    workspacePath: repoA,
    coordinatorId: coordA,
    taskId: tA.task.localId,
    todoIds: leafList.todos.map((td) => td.todoId),
  });
  assert.equal(delAll.todos.length, 0);
  assert.ok(readFileSync(join(repoA, '.agents', 'tasks', 'tsk-001.md'), 'utf8').includes('_暂无待办条目'));
});

test('MCP E2E: manage_task_todos (10 tools) + manage_tasks expectedBaseSha256 & lightweight get_dossier', async (t) => {
  const env = createTempEnv(t, 'pt-todos-mcp-');
  const repoA = join(env.tempRoot, 'mcp-repo');
  initGitRepo(repoA);
  const coordId = 'conv-mcp-todos-01';
  await initCoordinator({ workspacePath: repoA, conversationId: coordId, title: 'MCP Todos' });

  const created = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: coordId,
    title: 'MCP 待办端到端',
  });
  const taskId = created.task.localId;

  const batch1 = callMcpBatch(env, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'manage_task_todos',
        arguments: {
          action: 'insert',
          workspacePath: repoA,
          coordinatorId: coordId,
          taskId,
          items: [
            { text: 'Parent step', notes: ['initial detail'] },
            { text: 'Second step' },
          ],
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'get_dossier',
          workspacePath: repoA,
          coordinatorId: coordId,
          taskId,
          section: 'solution',
          includeContent: false,
          timelineLimit: 1,
        },
      },
    },
  ]);

  const byId1 = new Map(batch1.map((m) => [m.id, m.result]));
  const tools = byId1.get(2).tools;
  assert.equal(tools.length, 10, 'MCP server must expose 10 tools including manage_task_todos');
  assert.ok(tools.some((x) => x.name === 'manage_task_todos'));

  const insRes = byId1.get(3);
  assert.notEqual(insRes.isError, true);
  const sha1 = insRes.structuredContent.contentSha256;
  const todo0 = insRes.structuredContent.todos[0];
  const todo1 = insRes.structuredContent.todos[1];

  const getLight = byId1.get(4).structuredContent;
  assert.equal(getLight.dossier.content, '');
  assert.equal(getLight.dossier.contentOmitted, true);
  assert.equal(getLight.dossier.contentSha256, sha1);
  assert.ok(Array.isArray(getLight.dossier.sections) && getLight.dossier.sections.length >= 5);

  const batch2 = callMcpBatch(env, [
    { jsonrpc: '2.0', id: 10, method: 'initialize', params: {} },
    // Insert nested child under todo0, toggle todo1 via batch
    {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'manage_task_todos',
        arguments: {
          action: 'batch',
          workspacePath: repoA,
          coordinatorId: coordId,
          taskId,
          expectedBaseSha256: sha1,
          ops: [
            { op: 'insert', parentTodoId: todo0.todoId, text: 'Nested sub-task' },
            { op: 'update', todoId: todo1.todoId, checked: true },
          ],
        },
      },
    },
    // Fail deleting parent without cascade
    {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'manage_task_todos',
        arguments: {
          action: 'delete',
          workspacePath: repoA,
          coordinatorId: coordId,
          taskId,
          todoId: todo0.todoId,
        },
      },
    },
    // Stale expectedBaseSha256 on manage_tasks(update_dossier) -> error
    {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'update_dossier',
          workspacePath: repoA,
          coordinatorId: coordId,
          taskId,
          section: 'solution',
          mode: 'replace',
          content: 'Should conflict',
          expectedBaseSha256: sha1,
        },
      },
    },
    // List with includeNotes=true & query filter
    {
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'manage_task_todos',
        arguments: {
          action: 'list',
          workspacePath: repoA,
          coordinatorId: coordId,
          taskId,
          includeNotes: true,
          query: 'Parent',
        },
      },
    },
  ]);

  const byId2 = new Map(batch2.map((m) => [m.id, m.result]));
  assert.notEqual(byId2.get(11).isError, true);
  assert.equal(byId2.get(11).structuredContent.todos.length, 3);
  assert.equal(byId2.get(12).isError, true);
  assert.match(byId2.get(12).content[0].text, /todo_has_children/);
  assert.equal(byId2.get(13).isError, true);
  assert.match(byId2.get(13).content[0].text, /currentSha256/);
  assert.equal(byId2.get(14).structuredContent.todos.length, 1);
  assert.deepEqual(byId2.get(14).structuredContent.todos[0].noteLines, ['initial detail']);
});

test('manageTaskTodos respects #89 host-state os.tmpdir write-through guard (blocks insert, permits delete cleanup)', (t) => {
  const tempRoot = makeTestTempDir('pt-todos-tmpdir-');
  const fakeHome = join(tempRoot, 'home');
  const simTmp = join(tempRoot, 'tmp');
  const repoTmp = join(simTmp, 'ephemeral-repo');
  mkdirSync(join(fakeHome, '.gemini', 'antigravity', 'apt'), { recursive: true });
  mkdirSync(repoTmp, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoTmp, stdio: 'ignore' });
  t.after(() => removeTestTempDir(tempRoot));

  const runSub = (script, allowTmp = false) => {
    const childEnv = buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: undefined,
        ANTIGRAVITY_APP_DATA_DIR: undefined,
        APT_FORBID_DEFAULT_HOST_STATE_DIR: undefined,
        APT_ALLOW_TMPDIR_IN_HOST_STATE: allowTmp ? '1' : undefined,
        NODE_TEST_CONTEXT: undefined,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        TEMP: simTmp,
        TMP: simTmp,
        TMPDIR: simTmp,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      },
      { tempRoot, isolateChildTmp: false },
    );
    delete childEnv.NODE_TEST_CONTEXT;
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      env: childEnv,
      encoding: 'utf8',
    });
  };

  // Seed a historical Temp scope task + dossier when explicitly opted in
  const seedOut = runSub(
    `import { initCoordinator, manageTasks, manageTaskTodos } from ${JSON.stringify(STORE_URL)};
     import { closeStoreDb } from ${JSON.stringify(DB_URL)};
     await initCoordinator({ workspacePath: ${JSON.stringify(repoTmp)}, conversationId: 'conv-tmp-coord', title: 'Tmp' });
     await manageTasks({ action: 'create', workspacePath: ${JSON.stringify(repoTmp)}, coordinatorId: 'conv-tmp-coord', title: 'Tmp Task' });
     await manageTaskTodos({ action: 'insert', workspacePath: ${JSON.stringify(repoTmp)}, coordinatorId: 'conv-tmp-coord', taskId: 'tsk-001', text: 'Cleanup me' });
     closeStoreDb();`,
    true,
  );
  assert.equal(seedOut.status, 0, seedOut.stderr);

  // Without APT_ALLOW_TMPDIR_IN_HOST_STATE: insert MUST fail closed, while delete cleanup succeeds!
  const guardOut = runSub(
    `import assert from 'node:assert/strict';
     import { manageTaskTodos } from ${JSON.stringify(STORE_URL)};
     import { closeStoreDb } from ${JSON.stringify(DB_URL)};
     await assert.rejects(
       () => manageTaskTodos({ action: 'insert', workspacePath: ${JSON.stringify(repoTmp)}, coordinatorId: 'conv-tmp-coord', taskId: 'tsk-001', text: 'Should fail' }),
       (err) => err?.code === 'TMPDIR_WORKSPACE_IN_HOST_STATE_FORBIDDEN',
     );
     const listed = await manageTaskTodos({ action: 'list', workspacePath: ${JSON.stringify(repoTmp)}, coordinatorId: 'conv-tmp-coord', taskId: 'tsk-001' });
     assert.equal(listed.todos.length, 1);
     const del = await manageTaskTodos({ action: 'delete', workspacePath: ${JSON.stringify(repoTmp)}, coordinatorId: 'conv-tmp-coord', taskId: 'tsk-001', todoId: listed.todos[0].todoId });
     assert.equal(del.todos.length, 0);
     closeStoreDb();`,
    false,
  );
  assert.equal(guardOut.status, 0, guardOut.stderr);
});

test('R1 P0-1/P1-1/P1-2/P1-3 pure engine: nested cascade multi-delete, blank-gap moveTo, fenced block reindent, and 40KB trailing-space ReDoS immunity', () => {
  // 1. P0-1: Deleting both [parentId, childId] (and [childId, parentId]) with cascade=true must not double-splice sibling or ## Docs
  const nestedDoc = [
    '# [tsk-001] Nested Cascade & Blank Gap',
    '',
    '## 当前待办与路线图',
    '',
    '- [ ] Parent task',
    '  - Parent note',
    '  - [ ] Child task A',
    '    - Child note',
    '- [ ] Neighbor sibling task',
    '',
    '## 关联文档与链接',
    '',
    '- [Spec](docs/spec.md)',
  ].join('\n') + '\n';

  const scannedNested = scanMarkdownTodos(nestedDoc);
  const parentId = scannedNested.todos[0].todoId;
  const childId = scannedNested.todos[1].todoId;
  for (const order of [
    [parentId, childId],
    [childId, parentId],
  ]) {
    const delDirect = applyTodoOpsToMarkdown(nestedDoc, {
      action: 'delete',
      todoIds: order,
      cascade: true,
    });
    assert.match(delDirect.content, /^- \[ \] Neighbor sibling task/m);
    assert.match(delDirect.content, /^## 关联文档与链接/m);
    assert.match(delDirect.content, /^- \[Spec\]\(docs\/spec\.md\)/m);
    assert.equal(delDirect.content.includes('Parent task'), false);
    assert.equal(delDirect.content.includes('Child task A'), false);

    const delBatch = applyTodoOpsToMarkdown(nestedDoc, {
      action: 'batch',
      ops: [{ op: 'delete', todoIds: order, cascade: true }],
    });
    assert.equal(delBatch.content, delDirect.content);
  }

  // 2. P1-1: moveTo when blank line sits between moved child and trailing parent boundary must stay inside `todos` section
  const blankGapDoc = [
    '# [tsk-001] Blank Gap MoveTo',
    '',
    '## 当前待办与路线图',
    '',
    '- [ ] Parent task',
    '',
    '  - [ ] Target child',
    '',
    '- [ ] Next sibling',
    '',
    '## 关联文档与链接',
    '',
    '- keep docs intact',
  ].join('\n') + '\n';
  const scannedGap = scanMarkdownTodos(blankGapDoc);
  const gapParentId = scannedGap.todos[0].todoId;
  const gapChildId = scannedGap.todos[1].todoId;
  const gapMoved = applyTodoOpsToMarkdown(blankGapDoc, {
    action: 'update',
    todoId: gapChildId,
    moveTo: { afterTodoId: gapParentId },
  });
  assert.ok(gapMoved.todo !== null, 'Moved todo must remain detectable inside todos section');
  const todosSecIdx = gapMoved.content.indexOf('## 当前待办与路线图');
  const docsSecIdx = gapMoved.content.indexOf('## 关联文档与链接');
  const movedChildIdx = gapMoved.content.indexOf('- [ ] Target child');
  assert.ok(movedChildIdx > todosSecIdx && movedChildIdx < docsSecIdx, 'Moved child must stay inside todos section');

  // 3. P1-2: Cross-depth moveTo on todo containing indented fenced code block preserves relative body indent and fence parity
  const fenceMoveDoc = [
    '# [tsk-001] Fence Move',
    '',
    '## 当前待办与路线图',
    '',
    '- [ ] Container',
    '  - [ ] Nested wrapper',
    '    - [ ] Item with code block',
    '      ```js',
    '        const nested = true;',
    '      console.log(nested);',
    '      ```',
    '- [ ] Tail item',
  ].join('\n') + '\n';
  const scannedFence = scanMarkdownTodos(fenceMoveDoc);
  const codeTodoId = scannedFence.todos[2].todoId;
  const tailId = scannedFence.todos[3].todoId;

  const outdented = applyTodoOpsToMarkdown(fenceMoveDoc, {
    action: 'update',
    todoId: codeTodoId,
    moveTo: { afterTodoId: tailId },
  });
  assert.match(outdented.content, /^- \[ \] Item with code block/m);
  assert.match(outdented.content, /^  ```js\n    const nested = true;\n  console\.log\(nested\);\n  ```$/m);

  const reIndented = applyTodoOpsToMarkdown(outdented.content, {
    action: 'update',
    todoId: outdented.todo.todoId,
    moveTo: { parentTodoId: scannedFence.todos[0].todoId, position: 'bottom' },
  });
  assert.match(reIndented.content, /^  - \[ \] Item with code block/m);
  assert.match(reIndented.content, /^    ```js\n      const nested = true;\n    console\.log\(nested\);\n    ```$/m);

  // Also test clamp when opening fence is indented under deep todo (4 spaces) while an inner code line is shallow (2 spaces) and parent moves out by delta = -4
  const clampDoc = [
    '# [tsk-001] Fence Clamp',
    '',
    '## 当前待办与路线图',
    '',
    '    - [ ] Deep todo',
    '      ```txt',
    '        indented inner line',
    '  shallow inner line',
    '      ```',
    '- [ ] Anchor root',
  ].join('\n') + '\n';
  const scannedClamp = scanMarkdownTodos(clampDoc);
  const clamped = applyTodoOpsToMarkdown(clampDoc, {
    action: 'update',
    todoId: scannedClamp.todos[0].todoId,
    moveTo: { afterTodoId: scannedClamp.todos[1].todoId },
  });
  assert.match(
    clamped.content,
    /^- \[ \] Deep todo\n  ```txt\n    indented inner line\nshallow inner line\n  ```/m,
  );

  // 4. P1-3: 40 KB single-line trailing whitespace does not cause catastrophic regex backtracking
  const hugeTrailingDoc = [
    `# [tsk-001] ReDoS Test   ${' '.repeat(40_000)}`,
    '',
    `## 当前待办与路线图${' '.repeat(40_000)}`,
    '',
    `- [ ] Huge trailing spaces${' '.repeat(40_000)}`,
    `- [ ]${' '.repeat(40_000)}`,
    '- [x] Normal item',
  ].join('\n') + '\n';
  const t0 = Date.now();
  const hugeScanned = scanMarkdownTodos(hugeTrailingDoc);
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 500, `40KB trailing-space scan must complete linearly (<500ms), got ${elapsedMs}ms`);
  assert.equal(hugeScanned.todos.length, 2, 'All-space checkbox line must not be treated as a valid todo');
  assert.equal(hugeScanned.todos[0].text, 'Huge trailing spaces');
  assert.equal(hugeScanned.todos[1].text, 'Normal item');
});

test('R1 P1-4/P1-5/P2-7/P2-10: 260+ todo pagination & counts accuracy, SHA normalization, cache view isolation, and zero MCP duplicate switch cases', async (t) => {
  const mcpSrc = readFileSync(join(REPO_ROOT, 'mcp', 'server.mjs'), 'utf8');
  const seenCases = new Map();
  for (const line of mcpSrc.split(/\r?\n/)) {
    const m = /^\s*case\s+'([^']+)'\s*:/.exec(line);
    if (m) seenCases.set(m[1], (seenCases.get(m[1]) || 0) + 1);
  }
  const dupCases = [...seenCases.entries()].filter(([, cnt]) => cnt > 1);
  assert.deepEqual(dupCases, [], `mcp/server.mjs must not have duplicate switch cases: ${JSON.stringify(dupCases)}`);

  const env = createTempEnv(t, 'pt-todos-pagination-');
  const repoDir = join(env.tempRoot, 'repo-page');
  initGitRepo(repoDir);
  await initCoordinator({ workspacePath: repoDir, conversationId: 'conv-page', title: 'Page' });
  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: 'conv-page',
    title: '265 Todos Scale Test',
  });
  const taskId = created.task.localId;

  const manyLines = Array.from({ length: 265 }, (_, idx) => `- [${idx % 2 === 0 ? 'x' : ' '}] Scale item ${idx + 1}`);
  const bulkMd = [
    `# [${taskId}] 265 Todos Scale Test`,
    '',
    '## 背景与目标',
    '',
    '- [ ] Outside todos section bullet',
    '',
    '## 当前待办与路线图',
    '',
    ...manyLines,
    '',
    '## 关联文档与链接',
    '',
    '- _暂无_',
    '',
  ].join('\n');
  mkdirSync(join(repoDir, '.agents', 'tasks'), { recursive: true });
  writeFileSync(join(repoDir, '.agents', 'tasks', `${taskId}.md`), bulkMd, 'utf8');

  const page1 = await manageTaskTodos({
    action: 'list',
    workspacePath: repoDir,
    coordinatorId: 'conv-page',
    taskId,
    offset: 200,
    limit: 50,
  });
  assert.equal(page1.totalMatched, 265);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.todos.length, 50);
  assert.equal(page1.todos[0].todoIndex, 200);
  assert.equal(page1.todos[0].text, 'Scale item 201');
  assert.equal(page1.sources[0].counts.total, 265);
  assert.equal(page1.sources[0].counts.done, 133);
  assert.equal(page1.sources[0].counts.open, 132);

  // P2-10: Cache isolation between includeAllSections=false vs true
  const pageAll = await manageTaskTodos({
    action: 'list',
    workspacePath: repoDir,
    coordinatorId: 'conv-page',
    taskId,
    includeAllSections: true,
    offset: 0,
    limit: 5,
  });
  assert.equal(pageAll.totalMatched, 266);
  assert.equal(pageAll.todos[0].text, 'Outside todos section bullet');

  const page2 = await manageTaskTodos({
    action: 'list',
    workspacePath: repoDir,
    coordinatorId: 'conv-page',
    taskId,
    offset: 250,
    limit: 50,
  });
  assert.equal(page2.totalMatched, 265);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.todos.length, 15);
  assert.equal(page2.todos[0].todoIndex, 250);

  // P2-7: Whitespace + uppercase expectedBaseSha256 works identically; whitespace-only string does not false-409
  const shaUpperPadded = `  ${page2.sources[0].contentSha256.toUpperCase()}  `;
  const insRes = await manageTaskTodos({
    action: 'insert',
    workspacePath: repoDir,
    coordinatorId: 'conv-page',
    taskId,
    text: 'Scale item 266',
    expectedBaseSha256: shaUpperPadded,
  });
  assert.equal(insRes.source.counts.total, 266, 'Write source.counts must not truncate at 200');
  assert.equal(insRes.source.counts.open, 133);

  const updEmptySha = await manageTaskTodos({
    action: 'update',
    workspacePath: repoDir,
    coordinatorId: 'conv-page',
    taskId,
    todoId: insRes.todo.todoId,
    checked: true,
    expectedBaseSha256: '   ',
  });
  assert.equal(updEmptySha.todo.checked, true);
  assert.equal(updEmptySha.source.counts.done, 134);

  const dosEmptySha = await manageTasks({
    action: 'update_dossier',
    workspacePath: repoDir,
    coordinatorId: 'conv-page',
    taskId,
    section: 'background',
    mode: 'replace',
    content: 'Updated background with blank CAS string.',
    expectedBaseSha256: '  ',
  });
  assert.equal(dosEmptySha.section, 'background');
});

test('R2 P1-1/P1-2/P2-1: batch delete preserves deleted[].todoId & touchedTodoIds/ledger, cascade records entire subtree todoIds, and linear tail trimming beats 40KB ReDoS (<20ms)', async (t) => {
  // 1. P1-2: 40KB heading / colon / hash / newline tail trimming runs linearly (<20ms)
  const paddedHeadingNoHash = `## 当前待办与路线图${' '.repeat(40_000)}`;
  const paddedHashes = `Heading Title${' '.repeat(20_000)}${'#'.repeat(20_000)}`;
  const paddedNonMatchHashes = `${'#'.repeat(40_000)}NonTrailing`;
  const paddedNewlines = `${'\n'.repeat(10_000)}body${'\n'.repeat(40_000)}`;
  const paddedNewlineTrap = `prefix${'\n'.repeat(40_000)}suffix`;

  const t0 = performance.now();
  assert.equal(resolveDossierSectionKeyFromHeading(paddedHeadingNoHash.slice(3)), 'todos');
  assert.equal(resolveDossierSectionKeyFromHeading(`${' '.repeat(40_000)}nonmatching`), '');
  assert.equal(stripTrailingHeadingHashes(paddedHashes), 'Heading Title');
  assert.equal(stripTrailingHeadingHashes(paddedNonMatchHashes), `${'#'.repeat(40_000)}NonTrailing`);
  assert.equal(trimTrailingNewlines(paddedNewlineTrap), paddedNewlineTrap);
  assert.equal(trimEdgeNewlines(paddedNewlines), 'body');
  const hugeHeadingDoc = [
    '# [tsk-001] 40KB Title' + ' '.repeat(20_000) + '#'.repeat(20_000),
    '',
    `## 当前待办与路线图 : ${'#'.repeat(40_000)}`,
    '',
    `- [ ] Fast todo${' '.repeat(40_000)}`,
    '',
  ].join('\n');
  const scannedFast = scanMarkdownTodos(hugeHeadingDoc);
  const dtMs = performance.now() - t0;
  assert.ok(dtMs < 20, `40KB linear heading/newline trimming & scan must finish in <20ms, took ${dtMs.toFixed(2)}ms`);
  assert.equal(scannedFast.todos.length, 1);
  assert.equal(scannedFast.todos[0].text, 'Fast todo');

  // 2. P1-1 & P2-1: Single cascade delete & batch delete preserve deleted[].todoId + full subtree in touchedTodoIds & dossierWriteLedger
  const env = createTempEnv(t, 'pt-todos-r2-trace-');
  const repoDir = join(env.tempRoot, 'repo-r2');
  initGitRepo(repoDir);
  await initCoordinator({ workspacePath: repoDir, conversationId: 'conv-r2', title: 'R2' });
  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: 'conv-r2',
    title: 'R2 Delete Traceability',
  });
  const taskId = created.task.localId;
  const taskKey = created.task.taskKey;

  const initialMd = [
    `# [${taskId}] R2 Delete Traceability`,
    '',
    '## 背景与目标',
    '',
    'Trace deleted todoIds.',
    '',
    '## 当前待办与路线图',
    '',
    '- [ ] Standalone to batch-delete',
    '- [ ] Parent batch cascade',
    '  - [ ] Child B1',
    '    - [ ] Grandchild B2',
    '- [ ] Parent single cascade',
    '  - [ ] Child S1',
    '- [ ] Survivor item',
    '',
    '## 关联文档与链接',
    '',
    '- _暂无_',
    '',
  ].join('\n');
  mkdirSync(join(repoDir, '.agents', 'tasks'), { recursive: true });
  writeFileSync(join(repoDir, '.agents', 'tasks', `${taskId}.md`), initialMd, 'utf8');

  const listed = await manageTaskTodos({
    action: 'list',
    workspacePath: repoDir,
    coordinatorId: 'conv-r2',
    taskId,
  });
  const byText = new Map(listed.todos.map((td) => [td.text, td.todoId]));
  const soloId = byText.get('Standalone to batch-delete');
  const batchParentId = byText.get('Parent batch cascade');
  const batchChildId = byText.get('Child B1');
  const batchGrandId = byText.get('Grandchild B2');
  const singleParentId = byText.get('Parent single cascade');
  const singleChildId = byText.get('Child S1');

  const batchDelRes = await manageTaskTodos({
    action: 'batch',
    workspacePath: repoDir,
    coordinatorId: 'conv-r2',
    taskId,
    ops: [
      { op: 'delete', todoId: soloId },
      { op: 'delete', todoId: batchParentId, cascade: true },
    ],
  });
  assert.equal(batchDelRes.opResults.length, 2);
  assert.equal(batchDelRes.opResults[0].deleted.length, 1);
  assert.equal(batchDelRes.opResults[0].deleted[0].todoId, soloId);
  assert.equal(batchDelRes.opResults[1].deleted.length, 1);
  assert.equal(batchDelRes.opResults[1].deleted[0].todoId, batchParentId);
  assert.deepEqual(
    Object.keys(batchDelRes.opResults[1].deleted[0]).sort(),
    ['checked', 'childCount', 'lineIndex', 'text', 'todoId', 'todoIndex'],
    'deleted[i] summary must preserve exact legacy key schema',
  );
  for (const expId of [soloId, batchParentId, batchChildId, batchGrandId]) {
    assert.ok(batchDelRes.touchedTodoIds.includes(expId), `batch touchedTodoIds missing ${expId}`);
  }

  const db = openStoreDb(env.stateDir);
  const afterBatchTask = queryTasksByKeys(db, [taskKey])[taskKey];
  const batchLedgerLast = afterBatchTask.dossierWriteLedger[afterBatchTask.dossierWriteLedger.length - 1];
  for (const expId of [soloId, batchParentId, batchChildId, batchGrandId]) {
    assert.ok(batchLedgerLast.touchedTodoIds.includes(expId), `ledger after batch missing ${expId}`);
  }

  const singleDelRes = await manageTaskTodos({
    action: 'delete',
    workspacePath: repoDir,
    coordinatorId: 'conv-r2',
    taskId,
    todoId: singleParentId,
    cascade: true,
  });
  assert.equal(singleDelRes.deleted.length, 1);
  assert.equal(singleDelRes.deleted[0].todoId, singleParentId);
  assert.deepEqual(
    Object.keys(singleDelRes.deleted[0]).sort(),
    ['checked', 'childCount', 'lineIndex', 'text', 'todoId', 'todoIndex'],
  );
  assert.deepEqual(new Set(singleDelRes.touchedTodoIds), new Set([singleParentId, singleChildId]));

  const afterSingleTask = queryTasksByKeys(db, [taskKey])[taskKey];
  const singleLedgerLast = afterSingleTask.dossierWriteLedger[afterSingleTask.dossierWriteLedger.length - 1];
  assert.deepEqual(new Set(singleLedgerLast.touchedTodoIds), new Set([singleParentId, singleChildId]));
});

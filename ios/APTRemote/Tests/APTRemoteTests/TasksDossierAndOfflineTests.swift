import XCTest
@testable import APTRemote

@MainActor
final class TasksDossierAndOfflineTests: XCTestCase {
    func testOfflineSafeTaskMutationsSucceedWhileCoordinatorActionsEnforceLsOnline() async {
        let client = MockAPTRemoteClient()
        client.dossierFetchHandler = { host, scopeKey, coordId, taskId in
            let tk = RemoteTaskDTO(
                taskKey: taskId,
                localId: "tsk-083",
                scopeKey: scopeKey ?? "/repo/apt",
                coordinatorId: coordId ?? "coord-1",
                projectName: "APT",
                title: "Remote Access",
                status: .active
            )
            let ds = TaskDossierDTO(
                exists: true,
                briefPath: ".agents/tasks/tsk-083.md",
                contentSha256: String(repeating: "1", count: 64),
                roadmapSummary: TaskRoadmapSummaryDTO(done: 0, total: 1, nextTodo: "Ship Phase 2"),
                todos: [TaskTodoItemDTO(index: 0, lineHash: "lh0", text: "Ship Phase 2", checked: false)],
                hasTodosSection: true
            )
            return TaskDossierResponse(
                hostName: host.name,
                scopeKey: scopeKey ?? "/repo/apt",
                coordinatorId: coordId,
                projectName: "APT",
                lsOnline: false,
                task: tk,
                dossier: ds
            )
        }

        let host = HostProfile(id: UUID(), name: "Home", origin: "https://home.ts.net", role: .control, deviceId: "d1")
        let vm = TaskDossierViewModel(
            host: host,
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            taskId: "tsk-083",
            initialLsOnline: false,
            client: client
        )

        await vm.loadDossier()
        XCTAssertFalse(vm.lsOnline)
        XCTAssertTrue(vm.canMutateOfflineSafe)
        XCTAssertFalse(vm.canRunCoordinatorActions)

        // LS 离线时允许勾选待办与新增待办
        await vm.toggleTodo(TaskTodoItemDTO(index: 0, lineHash: "lh0", text: "Ship Phase 2", checked: false))
        await vm.addTodo(text: "Verify offline creation")
        XCTAssertEqual(client.recordedDossierActions.map(\.action), [.toggleTodo, .addTodo])

        // LS 离线时允许纯任务完成/归档（archiveThreads=false）
        await vm.performTaskLifecycle(action: .complete)
        await vm.performTaskLifecycle(action: .archive, archiveThreads: false)
        XCTAssertEqual(client.recordedTaskActions.map(\.action), [.complete, .archive])

        // LS 离线时 archiveThreads=true、refreshByCoordinator 与 advanceTodos 严禁放行
        await vm.performTaskLifecycle(action: .archive, archiveThreads: true)
        XCTAssertEqual(client.recordedTaskActions.count, 2)

        await vm.refreshByCoordinator()
        let advancedOffline = await vm.advanceTodos(
            todos: [TaskTodoItemDTO(index: 0, lineHash: "lh0", text: "Ship Phase 2", checked: false)],
            command: .goal,
            note: "请加速推进"
        )
        XCTAssertFalse(advancedOffline)
        XCTAssertEqual(client.recordedDossierActions.count, 2)
        XCTAssertEqual(client.recordedAdvanceTodoRequests.count, 0)
    }

    func testDossier409ConflictRefreshesSha256AndAllowsCleanRetry() async {
        let client = MockAPTRemoteClient()
        let attemptBox = LockedBox(0)
        let freshSha = String(repeating: "f", count: 64)

        client.dossierActionHandler = { _, req in
            let idx = attemptBox.mutate { val -> Int in
                val += 1
                return val
            }
            if idx == 1 {
                let latestDossier = TaskDossierDTO(
                    exists: true,
                    briefPath: ".agents/tasks/tsk-083.md",
                    contentSha256: freshSha,
                    todos: [TaskTodoItemDTO(index: 0, lineHash: "lh0", text: "Item", checked: false)],
                    hasTodosSection: true
                )
                throw APTRemoteError.dossierConflict(
                    currentSha256: freshSha,
                    dossier: latestDossier,
                    task: nil,
                    message: "Checksum mismatch"
                )
            }
            XCTAssertEqual(req.expectedBaseSha256, freshSha)
            let updated = TaskDossierDTO(
                exists: true,
                briefPath: ".agents/tasks/tsk-083.md",
                contentSha256: String(repeating: "9", count: 64),
                todos: [TaskTodoItemDTO(index: 0, lineHash: "lh0", text: "Item", checked: true)],
                hasTodosSection: true
            )
            return TaskDossierActionResponse(ok: true, action: req.action.rawValue, scopeKey: req.workspaceKey, task: nil, dossier: updated, currentSha256: updated.contentSha256, sentCount: nil)
        }

        let host = HostProfile(id: UUID(), name: "Home", origin: "https://home.ts.net", role: .control, deviceId: "d1")
        let vm = TaskDossierViewModel(host: host, scopeKey: "/repo/apt", coordinatorId: "coord-1", taskId: "tsk-083", initialLsOnline: true, client: client)
        await vm.loadDossier()

        await vm.toggleTodo(TaskTodoItemDTO(index: 0, lineHash: "lh0", text: "Item", checked: false))
        XCTAssertEqual(vm.dossier?.contentSha256, freshSha)
        XCTAssertNotNil(vm.statusBannerMessage)

        await vm.toggleTodo(TaskTodoItemDTO(index: 0, lineHash: "lh0", text: "Item", checked: false))
        XCTAssertEqual(vm.dossier?.contentSha256, String(repeating: "9", count: 64))
    }

    func testAdvanceCommandFormattingAndReadonlyGuards() async {
        XCTAssertEqual(TaskDossierViewModel.composeAdvanceNote(command: .goal, note: "实现多机同步"), "/goal 实现多机同步")
        XCTAssertEqual(TaskDossierViewModel.composeAdvanceNote(command: .plan, note: ""), "/plan")
        XCTAssertEqual(TaskDossierViewModel.composeAdvanceNote(command: .none, note: "只做检查"), "只做检查")

        let client = MockAPTRemoteClient()
        let roHost = HostProfile(id: UUID(), name: "Home", origin: "https://home.ts.net", role: .readonly, deviceId: "d_ro")
        let vm = TaskDossierViewModel(host: roHost, scopeKey: "/repo/apt", coordinatorId: "coord-1", taskId: "tsk-083", initialLsOnline: true, client: client)

        XCTAssertFalse(vm.isControlRole)
        XCTAssertFalse(vm.canMutateOfflineSafe)
        XCTAssertFalse(vm.canRunCoordinatorActions)

        await vm.addTodo(text: "Should be blocked")
        await vm.performTaskLifecycle(action: .complete)
        XCTAssertEqual(client.recordedDossierActions.count, 0)
        XCTAssertEqual(client.recordedTaskActions.count, 0)
    }

    func testOnlineAdvanceTodosSendsRealIndicesAndLineHashesViaAdvanceTodosEndpoint() async throws {
        let client = MockAPTRemoteClient()
        let host = HostProfile(id: UUID(), name: "Home", origin: "https://home.ts.net", role: .control, deviceId: "d1")
        let vm = TaskDossierViewModel(
            host: host,
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            taskId: "tsk-083",
            initialLsOnline: true,
            client: client
        )

        let targetTodo = TaskTodoItemDTO(index: 3, lineHash: "lh_real_3", text: "Complete CI pipeline", checked: false)
        let ok = await vm.advanceTodos(todos: [targetTodo], command: .goal, note: "加速完成")
        XCTAssertTrue(ok)
        XCTAssertEqual(client.recordedDossierActions.count, 0)

        let recorded = try XCTUnwrap(client.recordedAdvanceTodoRequests.first)
        XCTAssertEqual(recorded.coordinatorId, "coord-1")
        XCTAssertEqual(recorded.workspaceKey, "/repo/apt")
        XCTAssertEqual(recorded.taskId, "tsk-083")
        XCTAssertEqual(recorded.todoIndices, [3])
        XCTAssertEqual(recorded.todoLineHashes, ["lh_real_3"])
        XCTAssertEqual(recorded.note, "/goal 加速完成")
    }
}

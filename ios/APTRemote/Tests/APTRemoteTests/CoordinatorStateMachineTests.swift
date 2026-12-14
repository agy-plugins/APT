import XCTest
@testable import APTRemote

@MainActor
final class CoordinatorStateMachineTests: XCTestCase {
    private func makeViewModel(client: MockAPTRemoteClient, role: RemoteRole = .control) -> (CoordinatorChatViewModel, URL) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("apt-coord-test-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let idem = IdempotencyKeyManager(storageURL: dir.appendingPathComponent("idem.json"))
        let host = HostProfile(id: UUID(), name: "Host", origin: "https://h.ts.net", role: role, deviceId: "d1")
        let vm = CoordinatorChatViewModel(
            host: host,
            scopeKey: "/repo/a",
            coordinatorId: "coord-1",
            projectName: "RepoA",
            initialLsOnline: true,
            client: client,
            idempotencyManager: idem
        )
        return (vm, dir)
    }

    func testWaitingForUserLocksInputAndNeverOffersBypass() async {
        let client = MockAPTRemoteClient()
        client.sendHandler = { _, _ in
            throw APTRemoteError.coordinatorWaitingForUser(
                envelope: RemoteAPIErrorEnvelope(
                    statusCode: 409,
                    code: "COORDINATOR_WAITING_FOR_USER",
                    error: "Coordinator waiting for desktop approval",
                    requiresDesktopApproval: true,
                    runState: "RUN_STATE_WAITING_FOR_USER"
                )
            )
        }

        let (vm, dir) = makeViewModel(client: client)
        defer { try? FileManager.default.removeItem(at: dir) }

        vm.composerText = "Please proceed"
        let sent = await vm.sendDraft()
        XCTAssertFalse(sent)
        XCTAssertTrue(vm.waitingForUserLocked)
        XCTAssertFalse(vm.canComposeAndSend)
        XCTAssertNil(vm.busyConfirmation)
        XCTAssertEqual(vm.composerText, "Please proceed")

        await vm.emergencyCancel()
        XCTAssertFalse(vm.waitingForUserLocked)
    }

    func testBusyRunningForbidsSendAnywayAndCancelAndSendReusesClientRequestId() async throws {
        let client = MockAPTRemoteClient()
        let attemptBox = LockedBox(0)

        client.sendHandler = { _, req in
            let current = attemptBox.mutate { val -> Int in
                val += 1
                return val
            }
            if current == 1 {
                throw APTRemoteError.coordinatorBusy(
                    envelope: RemoteAPIErrorEnvelope(
                        statusCode: 409,
                        code: "COORDINATOR_BUSY",
                        error: "Coordinator running",
                        recommendedAction: "cancel_and_send",
                        runState: "RUN_STATE_RUNNING",
                        liveState: CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true, currentStepTitle: "Running tests")
                    )
                )
            }
            let json = """
            {"ok":true,"sent":true,"deduplicated":false,"clientRequestId":"\(req.clientRequestId)","coordinatorId":"coord-1","sentAt":"2026-12-14T00:00:00Z"}
            """.data(using: .utf8)!
            return try JSONDecoder().decode(CoordinatorSendResponse.self, from: json)
        }

        let (vm, dir) = makeViewModel(client: client)
        defer { try? FileManager.default.removeItem(at: dir) }

        vm.composerText = "Switch focus"
        _ = await vm.sendDraft()

        let busy = try XCTUnwrap(vm.busyConfirmation)
        XCTAssertEqual(busy.allowsSendAnyway, false)

        // RUN_STATE_RUNNING 状态下调用 sendAnyway 必须被拦截
        let rejectedAnyway = await vm.confirmBusySendAnyway()
        XCTAssertFalse(rejectedAnyway)

        // 先停再发复用同一个 clientRequestId 成功
        let retried = await vm.confirmBusyCancelAndSend()
        XCTAssertTrue(retried)
        XCTAssertEqual(client.recordedSendRequests.count, 2)
        XCTAssertEqual(client.recordedSendRequests[0].clientRequestId, client.recordedSendRequests[1].clientRequestId)
        XCTAssertEqual(client.recordedSendRequests[1].forceMode, .cancelAndSend)
        XCTAssertEqual(vm.composerText, "")
    }

    func testBusyUnknownAllowsSendAnywayAfterConfirmation() async {
        let client = MockAPTRemoteClient()
        let attemptBox = LockedBox(0)

        client.sendHandler = { _, req in
            let current = attemptBox.mutate { val -> Int in
                val += 1
                return val
            }
            if current == 1 {
                throw APTRemoteError.coordinatorBusy(
                    envelope: RemoteAPIErrorEnvelope(
                        statusCode: 409,
                        code: "COORDINATOR_BUSY",
                        error: "Probe timed out",
                        recommendedAction: "cancel_and_send",
                        runState: "UNKNOWN"
                    )
                )
            }
            let json = """
            {"ok":true,"sent":true,"deduplicated":false,"clientRequestId":"\(req.clientRequestId)","coordinatorId":"coord-1","sentAt":"2026-12-14T00:00:00Z"}
            """.data(using: .utf8)!
            return try JSONDecoder().decode(CoordinatorSendResponse.self, from: json)
        }

        let (vm, dir) = makeViewModel(client: client)
        defer { try? FileManager.default.removeItem(at: dir) }

        vm.composerText = "Check status"
        _ = await vm.sendDraft()
        XCTAssertEqual(vm.busyConfirmation?.allowsSendAnyway, true)

        let ok = await vm.confirmBusySendAnyway()
        XCTAssertTrue(ok)
        XCTAssertEqual(client.recordedSendRequests.last?.forceMode, .sendAnyway)
    }

    func testTimeout504ProducesUncertainStateAndManualSafeRetryReusesKey() async {
        let client = MockAPTRemoteClient()
        let attemptBox = LockedBox(0)

        client.sendHandler = { _, req in
            let current = attemptBox.mutate { val -> Int in
                val += 1
                return val
            }
            if current == 1 {
                throw APTRemoteError.coordinatorSendUncertain(statusCode: 504, verifiedDelivered: false, message: "RPC timeout")
            }
            let json = """
            {"ok":true,"sent":true,"deduplicated":true,"idempotentReplay":true,"clientRequestId":"\(req.clientRequestId)","coordinatorId":"coord-1","sentAt":"2026-12-14T00:00:00Z"}
            """.data(using: .utf8)!
            return try JSONDecoder().decode(CoordinatorSendResponse.self, from: json)
        }

        let (vm, dir) = makeViewModel(client: client)
        defer { try? FileManager.default.removeItem(at: dir) }

        vm.composerText = "Run build"
        let firstOk = await vm.sendDraft()
        XCTAssertFalse(firstOk)
        XCTAssertNotNil(vm.uncertainSendState)
        // 绝不后台自动重发
        XCTAssertEqual(client.recordedSendRequests.count, 1)

        let manualRetryOk = await vm.retryUncertainSendSafely()
        XCTAssertTrue(manualRetryOk)
        XCTAssertNil(vm.uncertainSendState)
        XCTAssertEqual(client.recordedSendRequests.count, 2)
        XCTAssertEqual(client.recordedSendRequests[0].clientRequestId, client.recordedSendRequests[1].clientRequestId)
    }

    func testLsOffline503DisablesComposerAndPreservesDraft() async {
        let client = MockAPTRemoteClient()
        client.sendHandler = { _, _ in
            throw APTRemoteError.lsOffline(message: "LS offline", engine: nil)
        }
        let (vm, dir) = makeViewModel(client: client)
        defer { try? FileManager.default.removeItem(at: dir) }

        vm.composerText = "Draft stays safe"
        let ok = await vm.sendDraft()
        XCTAssertFalse(ok)
        XCTAssertFalse(vm.lsOnline)
        XCTAssertFalse(vm.canComposeAndSend)
        XCTAssertEqual(vm.composerText, "Draft stays safe")
    }

    func testRejectsOver64KBAndMapsTransportAndTimeoutToUncertainStateAndRespectsExecutable() async {
        let client = MockAPTRemoteClient()
        let (vm, dir) = makeViewModel(client: client)
        defer { try? FileManager.default.removeItem(at: dir) }

        // 超过 64 KB（65536 字节）前置阻断，不触发网络请求
        vm.composerText = String(repeating: "a", count: 65_537)
        let tooLargeOk = await vm.sendDraft()
        XCTAssertFalse(tooLargeOk)
        XCTAssertEqual(client.recordedSendRequests.count, 0)
        XCTAssertTrue((vm.errorMessage ?? "").contains("64 KB"))

        // .timeout(35s) 进入未确认送达态，手工重试复用同一 clientRequestId
        let timeoutAttempt = LockedBox(0)
        client.sendHandler = { _, req in
            let idx = timeoutAttempt.mutate { val -> Int in
                val += 1
                return val
            }
            if idx == 1 {
                throw APTRemoteError.timeout(seconds: 35)
            }
            let json = """
            {"ok":true,"sent":true,"deduplicated":true,"idempotentReplay":true,"clientRequestId":"\(req.clientRequestId)","coordinatorId":"coord-1","sentAt":"2026-12-14T00:00:00Z"}
            """.data(using: .utf8)!
            return try JSONDecoder().decode(CoordinatorSendResponse.self, from: json)
        }
        vm.composerText = "Verify timeout path"
        let firstTimeout = await vm.sendDraft()
        XCTAssertFalse(firstTimeout)
        XCTAssertNotNil(vm.uncertainSendState)
        XCTAssertEqual(client.recordedSendRequests.count, 1)

        let retriedTimeout = await vm.retryUncertainSendSafely()
        XCTAssertTrue(retriedTimeout)
        XCTAssertNil(vm.uncertainSendState)
        XCTAssertEqual(client.recordedSendRequests.count, 2)
        XCTAssertEqual(client.recordedSendRequests[0].clientRequestId, client.recordedSendRequests[1].clientRequestId)

        // .transport 同样进入未确认态供手动安全重试
        client.sendHandler = { _, _ in
            throw APTRemoteError.transport("Network connection lost")
        }
        vm.composerText = "Verify transport path"
        let transportOk = await vm.sendDraft()
        XCTAssertFalse(transportOk)
        XCTAssertNotNil(vm.uncertainSendState)

        // 决策选项尊重 executable=false
        let decision = RemoteDecisionDTO(
            id: "dec-1",
            title: "Confirm",
            summary: "Pick",
            scopeKey: "/repo/a",
            coordinatorId: "coord-1",
            projectName: "RepoA",
            lsOnline: true,
            canMutate: true
        )
        let disabledOpt = DecisionOptionDTO(id: "o1", label: "Disabled", requiresLsOnline: false, executable: false)
        let enabledOpt = DecisionOptionDTO(id: "o2", label: "Enabled", requiresLsOnline: false, executable: true)
        XCTAssertFalse(DecisionTriageCardView.isOptionEnabled(disabledOpt, decision: decision))
        XCTAssertTrue(DecisionTriageCardView.isOptionEnabled(enabledOpt, decision: decision))
    }

    func testCancelFeedbackStatesAndBusyCancelConfirmationFailedNotSwallowed() async throws {
        let client = MockAPTRemoteClient()
        let (vm, dir) = makeViewModel(client: client)
        defer { try? FileManager.default.removeItem(at: dir) }

        // 1. emergencyCancel() 期间 isCanceling == true 且展示顶部悬浮加载提示；防连点拦截；完成后展示 3s 成功 Toast
        struct StartGateState: Sendable {
            var started = false
            var waiter: CheckedContinuation<Void, Never>?
        }
        let startGate = LockedBox(StartGateState())
        let cancelCallCount = LockedBox(0)
        let releaseCancel = LockedBox<CheckedContinuation<CoordinatorCancelResponse, Error>?>(nil)

        client.cancelHandler = { _, _ in
            cancelCallCount.mutate { $0 += 1 }
            return try await withCheckedThrowingContinuation { continuation in
                releaseCancel.set(continuation)
                let waiter = startGate.mutate { state -> CheckedContinuation<Void, Never>? in
                    state.started = true
                    let w = state.waiter
                    state.waiter = nil
                    return w
                }
                waiter?.resume()
            }
        }

        let cancelTask = Task {
            await vm.emergencyCancel()
        }
        await withCheckedContinuation { (waiter: CheckedContinuation<Void, Never>) in
            let alreadyStarted = startGate.mutate { state -> Bool in
                if state.started {
                    return true
                }
                state.waiter = waiter
                return false
            }
            if alreadyStarted {
                waiter.resume()
            }
        }

        XCTAssertTrue(vm.isCanceling)
        XCTAssertEqual(vm.transientBanner?.kind, .info)
        XCTAssertEqual(vm.transientBanner?.isProgress, true)
        XCTAssertEqual(vm.transientBanner?.message, "正在停止总控…")
        XCTAssertGreaterThanOrEqual(vm.cancelFeedbackToken, 1)

        // isCanceling == true 期间连点必须被防重拦截
        await vm.emergencyCancel()
        XCTAssertEqual(cancelCallCount.get(), 1)

        let pendingCont = releaseCancel.mutate { c -> CheckedContinuation<CoordinatorCancelResponse, Error>? in
            let copy = c
            c = nil
            return copy
        }
        pendingCont?.resume(
            returning: try JSONDecoder().decode(
                CoordinatorCancelResponse.self,
                from: Data(#"{"ok":true,"canceled":true,"alreadyIdle":false,"coordinatorId":"coord-1"}"#.utf8)
            )
        )
        await cancelTask.value

        XCTAssertFalse(vm.isCanceling)
        XCTAssertEqual(vm.transientBanner?.kind, .success)
        XCTAssertEqual(vm.transientBanner?.message, "已发送停止指令")
        XCTAssertEqual(vm.transientBanner?.autoDismissSeconds, 3)

        // 2. alreadyIdle == true 时明确提示「总控已停止」
        client.cancelHandler = { _, _ in
            try JSONDecoder().decode(
                CoordinatorCancelResponse.self,
                from: Data(#"{"ok":true,"canceled":false,"alreadyIdle":true,"coordinatorId":"coord-1"}"#.utf8)
            )
        }
        await vm.emergencyCancel()
        XCTAssertEqual(vm.transientBanner?.kind, .success)
        XCTAssertEqual(vm.transientBanner?.message, "总控已停止")
        XCTAssertEqual(vm.transientBanner?.autoDismissSeconds, 3)

        // 3. cancelCoordinator() 失败时弹出错误 Toast 且不自动消失（autoDismissSeconds == nil），支持手动关闭
        client.cancelHandler = { _, _ in
            throw APTRemoteError.serverError(statusCode: 500, code: "cancel_failed", message: "LS pipe closed", envelope: nil)
        }
        await vm.emergencyCancel()
        XCTAssertFalse(vm.isCanceling)
        XCTAssertEqual(vm.transientBanner?.kind, .error)
        XCTAssertNil(vm.transientBanner?.autoDismissSeconds)
        XCTAssertTrue((vm.transientBanner?.message ?? "").contains("停止失败："))
        XCTAssertTrue((vm.transientBanner?.message ?? "").contains("LS pipe closed"))
        let errBannerId = try XCTUnwrap(vm.transientBanner?.id)
        vm.dismissTransientBanner(matching: errBannerId)
        XCTAssertNil(vm.transientBanner)

        // 4. confirmBusyCancelAndSend() 遇到 409 CANCEL_CONFIRMATION_FAILED 时绝不静默吞错
        let sendPhase = LockedBox(0)
        client.sendHandler = { _, _ in
            let step = sendPhase.mutate { v -> Int in v += 1; return v }
            if step == 1 {
                throw APTRemoteError.coordinatorBusy(
                    envelope: RemoteAPIErrorEnvelope(
                        statusCode: 409,
                        code: "COORDINATOR_BUSY",
                        error: "Coordinator running",
                        recommendedAction: "cancel_and_send",
                        runState: "RUN_STATE_RUNNING"
                    )
                )
            }
            throw APTRemoteError.serverError(
                statusCode: 409,
                code: "CANCEL_CONFIRMATION_FAILED",
                message: "总控未能停止，请稍后再试",
                envelope: RemoteAPIErrorEnvelope(statusCode: 409, code: "CANCEL_CONFIRMATION_FAILED", error: "总控未能停止，请稍后再试")
            )
        }

        vm.composerText = "Test cancel_and_send failure"
        let firstAttempt = await vm.sendDraft()
        XCTAssertFalse(firstAttempt)
        XCTAssertNotNil(vm.busyConfirmation)

        let cancelAndSendOk = await vm.confirmBusyCancelAndSend()
        XCTAssertFalse(cancelAndSendOk)
        XCTAssertTrue((vm.errorMessage ?? "").contains("总控未能停止"))
        XCTAssertEqual(vm.transientBanner?.kind, .error)
        XCTAssertNil(vm.transientBanner?.autoDismissSeconds)
        XCTAssertTrue((vm.transientBanner?.message ?? "").contains("总控未能停止"))

        // 5. ThreadChatViewModel 的顶部悬浮 Toast、静默轮询不清除发送/附件错误、isLoading 保持与 401 回调 (thr-1036 P1-3 / P2-4 / P2-9)
        let unauthorizedReason = LockedBox<String?>(nil)
        let idem = IdempotencyKeyManager(storageURL: dir.appendingPathComponent("thread-idem.json"))
        let host = HostProfile(id: UUID(), name: "Host", origin: "https://h.ts.net", role: .control, deviceId: "d1")
        let threadVM = ThreadChatViewModel(
            host: host,
            scopeKey: "/repo/a",
            coordinatorId: "coord-1",
            threadId: "thr-1031",
            titleHint: "Stream 2",
            initialLsOnline: true,
            client: client,
            idempotencyManager: idem,
            onUnauthorized: { msg in unauthorizedReason.set(msg) }
        )
        threadVM.reportAttachmentError("附件读取失败")
        XCTAssertEqual(threadVM.transientBanner?.kind, .error)
        XCTAssertEqual(threadVM.transientBanner?.message, "附件读取失败")
        XCTAssertNil(threadVM.transientBanner?.autoDismissSeconds)

        // 静默轮询成功后，不得清除非 .load 来源（发送/附件）错误 Toast，且 isLoading 不触发全页加载态
        await threadVM.loadMessages(silent: true)
        XCTAssertFalse(threadVM.isLoading)
        XCTAssertEqual(threadVM.transientBanner?.kind, .error)
        XCTAssertEqual(threadVM.transientBanner?.origin, .attachment)
        XCTAssertEqual(threadVM.transientBanner?.message, "附件读取失败")

        threadVM.dismissTransientBanner()
        XCTAssertNil(threadVM.transientBanner)

        // 401 时触发 onUnauthorized 通知外层 Store
        client.threadMessagesHandler = { _, _, _, _ in
            throw APTRemoteError.unauthorized(code: "unauthorized", message: "Token revoked")
        }
        await threadVM.loadMessages(silent: false)
        XCTAssertEqual(unauthorizedReason.get(), "Token revoked")

        // 6. 取消弹窗清理、总控加载失败不覆盖未关闭业务错误 Toast、以及取消成功 Toast 不被后续刷新误杀 (thr-1036 P2-5 / thr-1035 P1-2 / thr-1040 P2-1)
        vm.dismissBusyConfirmation()
        XCTAssertNil(vm.busyConfirmation)
        XCTAssertNil(vm.errorMessage)
        XCTAssertNil(vm.transientBanner)

        vm.reportAttachmentError("附件解码失败")
        client.messagesHandler = { _, _, _, _, _ in
            throw APTRemoteError.timeout(seconds: 10)
        }
        await vm.loadMessages(refresh: true)
        XCTAssertEqual(vm.transientBanner?.kind, .error)
        XCTAssertEqual(vm.transientBanner?.origin, .attachment)
        XCTAssertEqual(vm.transientBanner?.message, "附件解码失败")

        vm.dismissTransientBanner()
        client.cancelHandler = { _, _ in
            try JSONDecoder().decode(
                CoordinatorCancelResponse.self,
                from: Data(##"{"ok":true,"canceled":true,"alreadyIdle":false,"coordinatorId":"coord-1"}"##.utf8)
            )
        }
        await vm.emergencyCancel()
        XCTAssertEqual(vm.transientBanner?.kind, .success)
        XCTAssertEqual(vm.transientBanner?.message, "已发送停止指令")
    }

    func testSinceStampUnchangedPreservesItemsWhileUpdatingLiveStateAndSideThreads() async {
        let client = MockAPTRemoteClient()
        let (vm, dir) = makeViewModel(client: client)
        defer { try? FileManager.default.removeItem(at: dir) }

        let initialItems = [
            TranscriptItemDTO(id: "u1", kind: "user", text: "检查状态"),
            TranscriptItemDTO(id: "a1", kind: "assistant", text: "一切正常"),
        ]
        let side1 = RemoteSideThreadDTO(threadId: "thr-1", localId: "thr-001", title: "Stream A", status: "idle", engine: "codex")
        let side2 = RemoteSideThreadDTO(threadId: "thr-1", localId: "thr-001", title: "Stream A", status: "running", engine: "codex")

        let phase = LockedBox(0)
        client.messagesWithStampHandler = { _, scopeKey, coordId, _, refresh, sinceStamp in
            let step = phase.mutate { v -> Int in v += 1; return v }
            if step == 1 {
                XCTAssertNil(sinceStamp)
                XCTAssertFalse(refresh)
                return CoordinatorMessagesResponse(
                    scopeKey: scopeKey ?? "/repo/a",
                    coordinatorId: coordId,
                    projectName: "RepoA",
                    lsOnline: true,
                    waitingForUserLocked: false,
                    liveState: CoordinatorLiveDTO(conversationId: coordId, runState: "RUN_STATE_IDLE", isRunning: false),
                    activeActivity: "",
                    stepCount: 2,
                    totalItems: 2,
                    hasMore: false,
                    items: initialItems,
                    sideThreads: [side1],
                    unchanged: false,
                    stamp: "stamp-v1"
                )
            }
            if step == 2 {
                XCTAssertEqual(sinceStamp, "stamp-v1")
                // unchanged=true 且省略 sideThreads：保留 items 与 sideThreads，但增量更新 liveState 与 lsOnline
                return CoordinatorMessagesResponse(
                    scopeKey: scopeKey ?? "/repo/a",
                    coordinatorId: coordId,
                    projectName: "RepoA",
                    lsOnline: false,
                    waitingForUserLocked: false,
                    liveState: CoordinatorLiveDTO(
                        conversationId: coordId,
                        runState: "RUN_STATE_RUNNING",
                        isRunning: true,
                        currentStepTitle: "编译校验",
                        activeToolLabel: "run_command"
                    ),
                    items: [],
                    sideThreads: [],
                    unchanged: true,
                    stamp: "stamp-v1",
                    hasLiveStateField: true,
                    hasWaitingForUserLockedField: true,
                    hasSideThreadsField: false,
                    hasActiveActivityField: false
                )
            }
            if step == 3 {
                XCTAssertEqual(sinceStamp, "stamp-v1")
                // unchanged=true 但显式附带新 sideThreads：同步更新 sideThreads 仍原样保留 items
                return CoordinatorMessagesResponse(
                    scopeKey: scopeKey ?? "/repo/a",
                    coordinatorId: coordId,
                    projectName: "RepoA",
                    lsOnline: true,
                    waitingForUserLocked: false,
                    liveState: CoordinatorLiveDTO(conversationId: coordId, runState: "RUN_STATE_RUNNING", isRunning: true),
                    items: [],
                    sideThreads: [side2],
                    unchanged: true,
                    stamp: "stamp-v2",
                    hasLiveStateField: true,
                    hasWaitingForUserLockedField: true,
                    hasSideThreadsField: true,
                    hasActiveActivityField: false
                )
            }
            // step 4: 手动下拉刷新必须传 sinceStamp == nil 强制全量
            XCTAssertTrue(refresh)
            XCTAssertNil(sinceStamp)
            return CoordinatorMessagesResponse(
                scopeKey: scopeKey ?? "/repo/a",
                coordinatorId: coordId,
                projectName: "RepoA",
                lsOnline: true,
                waitingForUserLocked: false,
                liveState: CoordinatorLiveDTO(conversationId: coordId, runState: "RUN_STATE_IDLE", isRunning: false),
                items: initialItems,
                sideThreads: [side2],
                unchanged: false,
                stamp: "stamp-v3"
            )
        }

        await vm.loadMessages(refresh: false, silent: false)
        XCTAssertEqual(vm.items, initialItems)
        XCTAssertEqual(vm.lastMessagesStamp, "stamp-v1")
        XCTAssertEqual(vm.sideThreads, [side1])

        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertEqual(vm.items, initialItems, "unchanged=true 绝不可清空既有 items")
        XCTAssertEqual(vm.sideThreads, [side1], "unchanged=true 未携带 sideThreads 时须保留原数组")
        XCTAssertFalse(vm.lsOnline)
        XCTAssertTrue(vm.liveState.isRunning)
        XCTAssertEqual(vm.liveState.activeToolLabel, "run_command")
        XCTAssertEqual(vm.liveState.currentStepTitle, "编译校验")

        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertEqual(vm.items, initialItems)
        XCTAssertTrue(vm.lsOnline)
        XCTAssertEqual(vm.sideThreads, [side2])
        XCTAssertEqual(vm.lastMessagesStamp, "stamp-v2")

        await vm.loadMessages(refresh: true)
        XCTAssertEqual(vm.lastMessagesStamp, "stamp-v3")

        // ThreadChatViewModel 对称支持 sinceStamp 与 unchanged=true
        let idem = IdempotencyKeyManager(storageURL: dir.appendingPathComponent("thread-stamp-idem.json"))
        let host = HostProfile(id: UUID(), name: "Host", origin: "https://h.ts.net", role: .control, deviceId: "d1")
        let threadVM = ThreadChatViewModel(
            host: host,
            scopeKey: "/repo/a",
            coordinatorId: "coord-1",
            threadId: "thr-1",
            titleHint: "Thread 1",
            client: client,
            idempotencyManager: idem
        )
        let threadPhase = LockedBox(0)
        let threadMsgs = [TranscriptItemDTO(id: "tm1", kind: "user", text: "Go")]
        client.threadMessagesWithStampHandler = { _, scopeKey, threadId, _, sinceStamp in
            let s = threadPhase.mutate { v -> Int in v += 1; return v }
            if s == 1 {
                XCTAssertNil(sinceStamp)
                return ThreadMessagesResponse(
                    scopeKey: scopeKey,
                    threadId: threadId,
                    status: "idle",
                    liveState: CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false),
                    messages: threadMsgs,
                    unchanged: false,
                    stamp: "ts-1"
                )
            }
            XCTAssertEqual(sinceStamp, "ts-1")
            return ThreadMessagesResponse(
                scopeKey: scopeKey,
                threadId: threadId,
                status: "running",
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true, activeToolLabel: "edit_file"),
                messages: [],
                unchanged: true,
                stamp: "ts-1",
                hasLiveStateField: true,
                hasStatusField: true
            )
        }

        await threadVM.loadMessages(silent: false, forceFull: true)
        XCTAssertEqual(threadVM.messages, threadMsgs)
        XCTAssertEqual(threadVM.lastMessagesStamp, "ts-1")

        await threadVM.loadMessages(silent: true)
        XCTAssertEqual(threadVM.messages, threadMsgs)
        XCTAssertEqual(threadVM.status, "running")
        XCTAssertTrue(threadVM.liveState.isRunning)
        XCTAssertEqual(threadVM.liveState.activeToolLabel, "edit_file")
    }

    func testZeroMsOptimisticBubbleLifecycleDeduplicationAndDraftRollback() async throws {
        let client = MockAPTRemoteClient()
        let (vm, dir) = makeViewModel(client: client)
        defer { try? FileManager.default.removeItem(at: dir) }

        // 先加载包含同文历史用户消息的对话基线，校验同文本重发不被旧消息误消
        let existingItems = [
            TranscriptItemDTO(id: "u-old", kind: "user", text: "1"),
            TranscriptItemDTO(id: "a-old", kind: "assistant", text: "已完成上一轮"),
        ]
        let serverItemsBox = LockedBox(existingItems)
        client.messagesWithStampHandler = { _, scopeKey, coordId, _, _, _ in
            CoordinatorMessagesResponse(
                scopeKey: scopeKey ?? "/repo/a",
                coordinatorId: coordId,
                projectName: "RepoA",
                lsOnline: true,
                waitingForUserLocked: false,
                liveState: CoordinatorLiveDTO(conversationId: coordId, runState: "RUN_STATE_RUNNING", isRunning: true),
                items: serverItemsBox.get(),
                unchanged: false,
                stamp: "s-\(serverItemsBox.get().count)"
            )
        }
        await vm.loadMessages(refresh: false)

        // 挂起网络请求，验证 await 返回前乐观气泡已 0ms 入列且草稿清空
        struct SendGate: Sendable {
            var started = false
            var waiter: CheckedContinuation<Void, Never>?
        }
        let startGate = LockedBox(SendGate())
        let releaseSend = LockedBox<CheckedContinuation<CoordinatorSendResponse, Error>?>(nil)

        client.sendHandler = { _, _ in
            try await withCheckedThrowingContinuation { cont in
                releaseSend.set(cont)
                startGate.mutate { state -> CheckedContinuation<Void, Never>? in
                    state.started = true
                    let w = state.waiter
                    state.waiter = nil
                    return w
                }?.resume()
            }
        }

        vm.composerText = "1"
        let beforeToken = vm.forceScrollToBottomToken
        let sendTask = Task { await vm.sendDraft() }
        await withCheckedContinuation { (waiter: CheckedContinuation<Void, Never>) in
            let already = startGate.mutate { state -> Bool in
                if state.started { return true }
                state.waiter = waiter
                return false
            }
            if already { waiter.resume() }
        }

        XCTAssertEqual(vm.optimisticMessages.count, 1)
        XCTAssertEqual(vm.optimisticMessages.first?.text, "1")
        XCTAssertEqual(vm.optimisticMessages.first?.status, .sending)
        XCTAssertEqual(vm.composerText, "")
        XCTAssertGreaterThan(vm.forceScrollToBottomToken, beforeToken)
        XCTAssertTrue(vm.isLiveThinkingActive)

        // 200 OK 返回后但 LS 尚未刷盘：切换为 .deliveredAwaitingFlush，且不被 u-old("1") 误消
        let sendReqId = try XCTUnwrap(client.recordedSendRequests.first?.clientRequestId)
        let okSendJSON = """
        {"ok":true,"sent":true,"deduplicated":false,"clientRequestId":"\(sendReqId)","coordinatorId":"coord-1","sentAt":"2026-12-14T00:00:00Z"}
        """
        releaseSend.mutate { c -> CheckedContinuation<CoordinatorSendResponse, Error>? in
            let copy = c; c = nil; return copy
        }?.resume(
            returning: try JSONDecoder().decode(
                CoordinatorSendResponse.self,
                from: Data(okSendJSON.utf8)
            )
        )
        let ok = await sendTask.value
        XCTAssertTrue(ok)
        XCTAssertEqual(vm.optimisticMessages.count, 1)
        XCTAssertEqual(vm.optimisticMessages.first?.status, .deliveredAwaitingFlush)

        // 真实用户消息落盘后自动无感去重归零
        serverItemsBox.set(existingItems + [TranscriptItemDTO(id: "u-new", kind: "user", text: "1")])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertTrue(vm.optimisticMessages.isEmpty, "同文本新用户消息落盘后须无闪烁去重")

        // 失败回滚零丢草稿（409 COORDINATOR_BUSY + 保留附件；先停再发 cancel_and_send 同样接入乐观气泡）
        let att = DraftAttachment(name: "trace.log", mimeType: "text/plain", rawData: Data("log".utf8))
        let busyStep = LockedBox(0)
        client.sendHandler = { _, req in
            let s = busyStep.mutate { v -> Int in v += 1; return v }
            if s == 1 {
                throw APTRemoteError.coordinatorBusy(
                    envelope: RemoteAPIErrorEnvelope(
                        statusCode: 409,
                        code: "COORDINATOR_BUSY",
                        error: "Busy",
                        recommendedAction: "cancel_and_send",
                        runState: "RUN_STATE_RUNNING"
                    )
                )
            }
            let replyJSON = """
            {"ok":true,"sent":true,"deduplicated":false,"clientRequestId":"\(req.clientRequestId)","coordinatorId":"coord-1","sentAt":"2026-12-14T00:00:00Z"}
            """
            return try JSONDecoder().decode(
                CoordinatorSendResponse.self,
                from: Data(replyJSON.utf8)
            )
        }

        vm.composerText = "切入下一阶段"
        vm.draftAttachments = [att]
        let busyRes = await vm.sendDraft()
        XCTAssertFalse(busyRes)
        XCTAssertTrue(vm.optimisticMessages.isEmpty, "409 COORDINATOR_BUSY 必须移除乐观气泡防幽灵")
        XCTAssertEqual(vm.composerText, "切入下一阶段")
        XCTAssertEqual(vm.draftAttachments.map(\.name), ["trace.log"])
        XCTAssertNotNil(vm.busyConfirmation)

        // 先停再发 cancel_and_send 接入乐观气泡，并在网络 401 时也能回滚
        let cancelOk = await vm.confirmBusyCancelAndSend()
        XCTAssertTrue(cancelOk)
        XCTAssertEqual(vm.optimisticMessages.count, 1)
        XCTAssertEqual(vm.optimisticMessages.first?.status, .deliveredAwaitingFlush)
        XCTAssertEqual(vm.optimisticMessages.first?.attachmentNames, ["trace.log"])

        // 清空等待队列后验证 401 错误回滚乐观气泡并恢复草稿
        serverItemsBox.set(existingItems + [
            TranscriptItemDTO(id: "u-new", kind: "user", text: "1"),
            TranscriptItemDTO(id: "u-2", kind: "user", text: "切入下一阶段"),
        ])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertTrue(vm.optimisticMessages.isEmpty)

        client.sendHandler = { _, _ in
            throw APTRemoteError.unauthorized(code: "unauthorized", message: "Revoked")
        }
        vm.composerText = "未发出的草稿"
        let unauthOk = await vm.sendDraft()
        XCTAssertFalse(unauthOk)
        XCTAssertTrue(vm.isUnauthorized)
        XCTAssertTrue(vm.optimisticMessages.isEmpty)
        XCTAssertEqual(vm.composerText, "未发出的草稿")
    }

    func testTailScrollSignatureDetectsChangesInFixed80WindowAndAdaptivePollingExitsOn401() async {
        let client = MockAPTRemoteClient()
        let (vm, dir) = makeViewModel(client: client)
        defer { try? FileManager.default.removeItem(at: dir) }

        func makeWindow(start: Int, count: Int) -> [TranscriptItemDTO] {
            (start..<(start + count)).map { idx in
                TranscriptItemDTO(id: "item-\(idx)", kind: idx % 2 == 0 ? "user" : "assistant", text: "msg-\(idx)")
            }
        }

        let windowBox = LockedBox(makeWindow(start: 1, count: 80))
        let liveBox = LockedBox(CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false))
        let unchangedBox = LockedBox(false)

        client.messagesWithStampHandler = { _, scopeKey, coordId, _, _, _ in
            CoordinatorMessagesResponse(
                scopeKey: scopeKey ?? "/repo/a",
                coordinatorId: coordId,
                projectName: "RepoA",
                lsOnline: true,
                waitingForUserLocked: false,
                liveState: liveBox.get(),
                stepCount: 80,
                totalItems: 504,
                hasMore: true,
                items: unchangedBox.get() ? [] : windowBox.get(),
                unchanged: unchangedBox.get(),
                stamp: "win-\(windowBox.get().last?.id ?? "")"
            )
        }

        await vm.loadMessages(refresh: false)
        XCTAssertEqual(vm.items.count, 80)
        let sig1 = vm.tailScrollSignature

        // 80 -> 80 滑动窗口（新增 item-81，挤掉 item-1）：items.count 仍为 80，但签名必然变化
        windowBox.set(makeWindow(start: 2, count: 80))
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertEqual(vm.items.count, 80)
        let sig2 = vm.tailScrollSignature
        XCTAssertNotEqual(sig1, sig2)

        // 尾条 id 不变但正文/轨迹增长（80 -> 80）：签名必然变化
        var grown = windowBox.get()
        grown[79] = TranscriptItemDTO(id: "item-81", kind: "assistant", text: "msg-81-expanded-content")
        windowBox.set(grown)
        await vm.loadMessages(refresh: false, silent: true)
        let sig3 = vm.tailScrollSignature
        XCTAssertNotEqual(sig2, sig3)

        // unchanged=true 保持签名稳定
        unchangedBox.set(true)
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertEqual(vm.tailScrollSignature, sig3)

        // 运行态切换（展示 LiveThinkingStatusCard）改变签名
        liveBox.set(CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true))
        await vm.loadMessages(refresh: false, silent: true)
        let sig4 = vm.tailScrollSignature
        XCTAssertNotEqual(sig3, sig4)

        // 轮询退避档位：运行态/发送加速窗 1.5s vs 空闲 8.0s + 遇 401 立刻退出
        let baseDate = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertEqual(vm.pollingIntervalSeconds(now: baseDate), 1.5) // isRunning == true

        liveBox.set(CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false))
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertEqual(vm.pollingIntervalSeconds(now: baseDate), 8.0) // idle

        client.sendHandler = { _, req in
            let boostReplyJSON = """
            {"ok":true,"sent":true,"deduplicated":false,"clientRequestId":"\(req.clientRequestId)","coordinatorId":"coord-1","sentAt":"2026-12-14T00:00:00Z"}
            """
            return try JSONDecoder().decode(
                CoordinatorSendResponse.self,
                from: Data(boostReplyJSON.utf8)
            )
        }
        vm.composerText = "触发 15s 加速窗"
        _ = await vm.sendDraft()
        let sendAnchor = Date()
        XCTAssertEqual(vm.pollingIntervalSeconds(now: sendAnchor.addingTimeInterval(4)), 1.5)
        // 若清除乐观项且超过 15s 窗口则退回 8.0s
        windowBox.set(makeWindow(start: 3, count: 80) + [TranscriptItemDTO(id: "u-boost", kind: "user", text: "触发 15s 加速窗")])
        unchangedBox.set(false)
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertTrue(vm.optimisticMessages.isEmpty)
        XCTAssertEqual(vm.pollingIntervalSeconds(now: sendAnchor.addingTimeInterval(20)), 8.0)

        // runForegroundPollingLoop 遇 401 立刻退出
        let pollStep = LockedBox(0)
        let recordedIntervals = LockedBox<[TimeInterval]>([])
        client.messagesWithStampHandler = { _, scopeKey, coordId, _, _, _ in
            let s = pollStep.mutate { v -> Int in v += 1; return v }
            if s == 1 {
                return CoordinatorMessagesResponse(
                    scopeKey: scopeKey ?? "/repo/a",
                    coordinatorId: coordId,
                    projectName: "RepoA",
                    lsOnline: true,
                    waitingForUserLocked: false,
                    liveState: CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true),
                    items: [],
                    stamp: "p1"
                )
            }
            throw APTRemoteError.unauthorized(code: "unauthorized", message: "Expired")
        }
        await vm.runForegroundPollingLoop(
            isSceneActive: { true },
            isHostUnauthorized: { false },
            nowProvider: { Date() },
            sleepAction: { sec in
                recordedIntervals.mutate { $0.append(sec) }
            }
        )
        XCTAssertTrue(vm.isUnauthorized)
        XCTAssertEqual(recordedIntervals.get(), [1.5])
        XCTAssertEqual(pollStep.get(), 2)

        // ThreadChatViewModel 对称覆盖：80 -> 80 tailScrollSignature、0ms 乐观气泡去重与 401 退出轮询
        let threadIdem = IdempotencyKeyManager(storageURL: dir.appendingPathComponent("thread-full-idem.json"))
        let host = HostProfile(id: UUID(), name: "Host", origin: "https://h.ts.net", role: .control, deviceId: "d1")
        let threadVM = ThreadChatViewModel(
            host: host,
            scopeKey: "/repo/a",
            coordinatorId: "coord-1",
            threadId: "thr-1073",
            titleHint: "Stream B",
            client: client,
            idempotencyManager: threadIdem
        )
        let tWindowBox = LockedBox(makeWindow(start: 1, count: 80))
        client.threadMessagesWithStampHandler = { _, scopeKey, threadId, _, _ in
            ThreadMessagesResponse(
                scopeKey: scopeKey,
                threadId: threadId,
                status: "idle",
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false),
                messages: tWindowBox.get(),
                unchanged: false,
                stamp: "tw-\(tWindowBox.get().last?.id ?? "")"
            )
        }
        await threadVM.loadMessages(forceFull: true)
        let tSig1 = threadVM.tailScrollSignature
        tWindowBox.set(makeWindow(start: 2, count: 80))
        await threadVM.loadMessages(silent: true)
        let tSig2 = threadVM.tailScrollSignature
        XCTAssertEqual(threadVM.messages.count, 80)
        XCTAssertNotEqual(tSig1, tSig2)

        threadVM.composerText = "子线程乐观发送"
        let tSendOk = await threadVM.sendDraft()
        XCTAssertTrue(tSendOk)
        XCTAssertEqual(threadVM.optimisticMessages.count, 1)
        XCTAssertEqual(threadVM.optimisticMessages.first?.status, .deliveredAwaitingFlush)

        tWindowBox.set(makeWindow(start: 3, count: 80) + [TranscriptItemDTO(id: "tu-new", kind: "user", text: "子线程乐观发送")])
        await threadVM.loadMessages(silent: true)
        XCTAssertTrue(threadVM.optimisticMessages.isEmpty)

        let tPollStep = LockedBox(0)
        let tIntervals = LockedBox<[TimeInterval]>([])
        client.threadMessagesWithStampHandler = { _, scopeKey, threadId, _, _ in
            let s = tPollStep.mutate { v -> Int in v += 1; return v }
            if s == 1 {
                return ThreadMessagesResponse(
                    scopeKey: scopeKey,
                    threadId: threadId,
                    status: "idle",
                    liveState: CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false),
                    messages: [],
                    stamp: "t-idle"
                )
            }
            throw APTRemoteError.unauthorized(code: "unauthorized", message: "Revoked")
        }
        await threadVM.runForegroundPollingLoop(
            isSceneActive: { true },
            isHostUnauthorized: { false },
            nowProvider: { Date().addingTimeInterval(30) },
            sleepAction: { sec in
                tIntervals.mutate { $0.append(sec) }
            }
        )
        XCTAssertTrue(threadVM.isUnauthorized)
        XCTAssertEqual(tIntervals.get(), [8.0])
        XCTAssertEqual(tPollStep.get(), 2)
    }
}

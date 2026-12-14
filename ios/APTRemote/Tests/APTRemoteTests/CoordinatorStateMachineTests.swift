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

    func testSinceStampUnchangedPreservesItemsWhileUpdatingLiveStateAndSideThreads() async throws {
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
                    hasLsOnlineField: true,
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

        // 验证真实 JSONDecoder 解码 minimal unchanged + lsOnline=false 时正确置位 hasLsOnlineField
        let decodedLsOffline = try JSONDecoder().decode(
            CoordinatorMessagesResponse.self,
            from: Data(##"{"ok":true,"unchanged":true,"lsOnline":false}"##.utf8)
        )
        XCTAssertTrue(decodedLsOffline.hasLsOnlineField)
        XCTAssertFalse(decodedLsOffline.lsOnline)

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

    func testReviewFixesOneToOneDeduplicationInlineAttachments401HealingAndScrollGeometry() async throws {
        let client = MockAPTRemoteClient()
        let (vm, dir) = makeViewModel(client: client)
        defer { try? FileManager.default.removeItem(at: dir) }

        // 1. 连发两条相同文本 "1" 时严格执行 1-to-1 消费，单条落盘绝不批量误消两条乐观气泡 (thr-1074 P1-2 / P2-4)
        client.sendHandler = { _, req in
            let json = """
            {"ok":true,"sent":true,"deduplicated":false,"clientRequestId":"\(req.clientRequestId)","coordinatorId":"coord-1","sentAt":"2026-12-14T00:00:00Z"}
            """
            return try JSONDecoder().decode(CoordinatorSendResponse.self, from: Data(json.utf8))
        }
        let serverBox = LockedBox([TranscriptItemDTO(id: "base-0", kind: "assistant", text: "Ready")])
        client.messagesWithStampHandler = { _, scopeKey, coordId, _, _, _ in
            CoordinatorMessagesResponse(
                scopeKey: scopeKey ?? "/repo/a",
                coordinatorId: coordId,
                projectName: "RepoA",
                lsOnline: true,
                waitingForUserLocked: false,
                liveState: CoordinatorLiveDTO(conversationId: coordId, runState: "RUN_STATE_RUNNING", isRunning: true),
                items: serverBox.get(),
                unchanged: false,
                stamp: "st-\(serverBox.get().count)"
            )
        }
        await vm.loadMessages(refresh: false)

        vm.composerText = "1"
        let r1SentFirst = await vm.sendDraft()
        XCTAssertTrue(r1SentFirst)
        vm.composerText = "1"
        let r1SentSecond = await vm.sendDraft()
        XCTAssertTrue(r1SentSecond)
        XCTAssertEqual(vm.optimisticMessages.count, 2)

        // 仅第 1 条真实 user("1") 与其后续 trace 落盘：只消第 1 条，第 2 条须稳健保留
        serverBox.set([
            TranscriptItemDTO(id: "base-0", kind: "assistant", text: "Ready"),
            TranscriptItemDTO(id: "u-dup-1", kind: "user", text: "1"),
            TranscriptItemDTO(id: "t-dup-1", kind: "trace", activeHeader: "思考中", createdAt: ISO8601DateFormatter().string(from: Date())),
        ])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertEqual(vm.optimisticMessages.count, 1, "单条真实 user('1') 与其 trace 只应 1-to-1 消费首条乐观气泡")

        // 第 2 条真实 user("1") 落盘后归零
        serverBox.set(serverBox.get() + [TranscriptItemDTO(id: "u-dup-2", kind: "user", text: "1")])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertTrue(vm.optimisticMessages.isEmpty)

        // 2. 文本附件内联格式 [Attached File: ...] 精准匹配去重，且 DraftAttachment 类别/图片缩略图完整保留 (thr-1074 P1-3 / thr-1076 P1-2)
        let logAtt = DraftAttachment(name: "app.log", mimeType: "text/plain", rawData: Data("err\n".utf8), category: .text)
        vm.composerText = "排查日志"
        vm.draftAttachments = [logAtt]
        let noticeBeforeTextAtt = vm.incomingContentNoticeToken
        let sentTextAtt = await vm.sendDraft()
        XCTAssertTrue(sentTextAtt)
        XCTAssertEqual(vm.optimisticMessages.first?.attachments.first?.category, .text)

        serverBox.set(serverBox.get() + [
            TranscriptItemDTO(
                id: "u-log-1",
                kind: "user",
                text: "排查日志\n\n[Attached File: app.log (text/plain)]\n```\nerr\n```",
                attachments: nil
            ),
        ])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertTrue(vm.optimisticMessages.isEmpty)
        XCTAssertEqual(vm.incomingContentNoticeToken, noticeBeforeTextAtt, "文本附件落盘不应误触发新消息胶囊")

        // 仅文本附件（空正文）同样可精准匹配内联格式
        let mdAtt = DraftAttachment(name: "notes.md", mimeType: "text/markdown", rawData: Data("# hi".utf8), category: .markdown)
        vm.composerText = ""
        vm.draftAttachments = [mdAtt]
        let sentMdOnly = await vm.sendDraft()
        XCTAssertTrue(sentMdOnly)
        serverBox.set(serverBox.get() + [
            TranscriptItemDTO(
                id: "u-md-1",
                kind: "user",
                text: "[Attached File: notes.md (text/markdown)]\n```\n# hi\n```",
                attachments: nil
            ),
        ])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertTrue(vm.optimisticMessages.isEmpty)

        // 3. 504 未确认态下用户改写无关新草稿后点击安全重试，绝不覆盖新草稿 (thr-1074 P2-3)
        let retryAttempt = LockedBox(0)
        client.sendHandler = { _, req in
            let step = retryAttempt.mutate { v -> Int in v += 1; return v }
            if step == 1 {
                throw APTRemoteError.coordinatorSendUncertain(statusCode: 504, verifiedDelivered: false, message: "Timeout")
            }
            let json = """
            {"ok":true,"sent":true,"deduplicated":true,"clientRequestId":"\(req.clientRequestId)","coordinatorId":"coord-1","sentAt":"2026-12-14T00:00:00Z"}
            """
            return try JSONDecoder().decode(CoordinatorSendResponse.self, from: Data(json.utf8))
        }
        vm.composerText = "旧超时指令"
        let sentTimedOut = await vm.sendDraft()
        XCTAssertFalse(sentTimedOut)
        XCTAssertNotNil(vm.uncertainSendState)
        vm.composerText = "用户新输入草稿"
        let retriedSafely = await vm.retryUncertainSendSafely()
        XCTAssertTrue(retriedSafely)
        XCTAssertEqual(vm.composerText, "用户新输入草稿")

        // 4. 401 清理乐观气泡/lastMessagesStamp/思考卡 + 同宿主机重新配对自愈复位 + 静默 URLError(.cancelled) 不计失败 (thr-1074 P1-1 / P2-1 / P2-2)
        client.messagesWithStampHandler = { _, _, _, _, _, _ in
            throw URLError(.cancelled)
        }
        let failuresBeforeCancel = vm.consecutivePollFailures
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertEqual(vm.consecutivePollFailures, failuresBeforeCancel)

        // 保留 lsOnline=true 检验精简 unchanged=true 缺省 lsOnline 时不误锁
        client.messagesWithStampHandler = { _, scopeKey, coordId, _, _, _ in
            CoordinatorMessagesResponse(
                scopeKey: scopeKey ?? "/repo/a",
                coordinatorId: coordId,
                projectName: "RepoA",
                lsOnline: false,
                waitingForUserLocked: false,
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true),
                unchanged: true,
                stamp: "st-kept",
                hasLsOnlineField: false
            )
        }
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertTrue(vm.lsOnline, "unchanged=true 省略 lsOnline 时必须保留既有 lsOnline")

        // 触发 401：清空 lastMessagesStamp / optimisticMessages / liveState，停止思考卡
        client.messagesWithStampHandler = { _, _, _, _, _, _ in
            throw APTRemoteError.unauthorized(code: "unauthorized", message: "Revoked")
        }
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertTrue(vm.isUnauthorized)
        XCTAssertNil(vm.lastMessagesStamp)
        XCTAssertTrue(vm.optimisticMessages.isEmpty)
        XCTAssertFalse(vm.isLiveThinkingActive)

        // 模拟重新配对后（!isHostUnauthorized），重启前景轮询须自愈复位 isUnauthorized 并恢复拉取
        let reauthPolls = LockedBox(0)
        let hostUnauthorized = LockedBox(false)
        client.messagesWithStampHandler = { _, scopeKey, coordId, _, _, sinceStamp in
            let cnt = reauthPolls.mutate { v -> Int in v += 1; return v }
            if cnt == 1 {
                XCTAssertNil(sinceStamp, "401 重置清空后首次恢复拉取应走全量")
                return CoordinatorMessagesResponse(
                    scopeKey: scopeKey ?? "/repo/a",
                    coordinatorId: coordId,
                    projectName: "RepoA",
                    lsOnline: true,
                    waitingForUserLocked: false,
                    liveState: CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false),
                    items: serverBox.get(),
                    stamp: "reauth-s1"
                )
            }
            XCTAssertEqual(sinceStamp, "reauth-s1")
            hostUnauthorized.set(true)
            return CoordinatorMessagesResponse(
                scopeKey: scopeKey ?? "/repo/a",
                coordinatorId: coordId,
                projectName: "RepoA",
                lsOnline: true,
                waitingForUserLocked: false,
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false),
                unchanged: true,
                stamp: "reauth-s1"
            )
        }
        await vm.runForegroundPollingLoop(
            isSceneActive: { true },
            isHostUnauthorized: { hostUnauthorized.get() },
            sleepAction: { _ in }
        )
        XCTAssertFalse(vm.isUnauthorized)
        XCTAssertEqual(reauthPolls.get(), 2)

        // 5. ThreadChatViewModel 在 unchanged=true 省略 status 时按 liveState 收敛空闲，退避至 8.0s 且前景恢复复用 stamp (thr-1075 P1-2 / P2-1)
        let tIdem = IdempotencyKeyManager(storageURL: dir.appendingPathComponent("thr-p12.json"))
        let tHost = HostProfile(id: UUID(), name: "Host", origin: "https://h.ts.net", role: .control, deviceId: "d1")
        let tVM = ThreadChatViewModel(
            host: tHost,
            scopeKey: "/repo/a",
            coordinatorId: "coord-1",
            threadId: "thr-p12",
            titleHint: "Perf",
            client: client,
            idempotencyManager: tIdem
        )
        let tStep = LockedBox(0)
        let tStamps = LockedBox<[String?]>([])
        client.threadMessagesWithStampHandler = { _, scopeKey, threadId, _, sinceStamp in
            tStamps.mutate { $0.append(sinceStamp) }
            let s = tStep.mutate { v -> Int in v += 1; return v }
            if s == 1 {
                return ThreadMessagesResponse(
                    scopeKey: scopeKey,
                    threadId: threadId,
                    status: "running",
                    liveState: CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true),
                    messages: [TranscriptItemDTO(id: "tm-1", kind: "assistant", text: "working")],
                    unchanged: false,
                    stamp: "ts-run"
                )
            }
            return ThreadMessagesResponse(
                scopeKey: scopeKey,
                threadId: threadId,
                status: "",
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false),
                messages: [],
                unchanged: true,
                stamp: "ts-run",
                hasLiveStateField: true,
                hasStatusField: false
            )
        }
        await tVM.loadMessages()
        XCTAssertTrue(tVM.isLiveRunning)
        XCTAssertEqual(tVM.pollingIntervalSeconds(), 1.5)

        // 前台恢复（第二次调用 runForegroundPollingLoop）必须复用 stamp "ts-run"，并在收到 idle liveState 后退出 running
        let loopActive = LockedBox(true)
        await tVM.runForegroundPollingLoop(
            isSceneActive: { loopActive.get() },
            isHostUnauthorized: { false },
            sleepAction: { _ in loopActive.set(false) }
        )
        XCTAssertEqual(tStamps.get(), [nil, "ts-run"])
        XCTAssertEqual(tVM.status, "idle")
        XCTAssertFalse(tVM.isLiveRunning)
        XCTAssertFalse(tVM.isLiveThinkingActive)
        XCTAssertEqual(tVM.pollingIntervalSeconds(), 8.0)

        // 6. ScrollGeometry 距底数学测试（含顶部导航安全区、Composer bottomInset 与软键盘弹起）(thr-1074 P1-4 / thr-1075 P1-3 / thr-1076 P1-3)
        // 常规长列表静止在物理底部（contentHeight=2000, containerHeight=800, topInset=104, bottomInset=150 => maxOffsetY=1350）
        XCTAssertEqual(
            ChatScrollTracker.distanceFromBottom(
                contentHeight: 2000,
                containerHeight: 800,
                contentOffsetY: 1350,
                topInset: 104,
                bottomInset: 150
            ),
            0
        )
        XCTAssertTrue(
            ChatScrollTracker.isNearBottom(
                contentHeight: 2000,
                containerHeight: 800,
                contentOffsetY: 1350,
                topInset: 104,
                bottomInset: 150
            )
        )
        // 用户向上翻阅 200pt（即使叠加软键盘 bottomInset=460，maxOffsetY=1660 -> offsetY=1460），真实距底仍为 200pt > 140pt，绝不可误判近底
        XCTAssertFalse(
            ChatScrollTracker.isNearBottom(
                contentHeight: 2000,
                containerHeight: 800,
                contentOffsetY: 1460,
                topInset: 104,
                bottomInset: 460
            )
        )
        // 短会话（contentHeight=280 < containerHeight=800，静止 offsetY = -topInset = -104）距底为 0，稳定判定近底
        XCTAssertTrue(
            ChatScrollTracker.isNearBottom(
                contentHeight: 280,
                containerHeight: 800,
                contentOffsetY: -104,
                topInset: 104,
                bottomInset: 150
            )
        )
    }

    func testR2FixesCrossPollDeduplicationCausalBaselineAndCumulativeKeyboardReanchor() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("apt-r2-fixes-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let idem = IdempotencyKeyManager(storageURL: tempDir.appendingPathComponent("idem.json"))
        let client = MockAPTRemoteClient()
        let host = HostProfile(id: UUID(), name: "Home", origin: "https://home.ts.net", role: .control, deviceId: "d-r2")
        let vm = CoordinatorChatViewModel(
            host: host,
            scopeKey: "/repo/r2",
            coordinatorId: "coord-r2",
            projectName: "RepoR2",
            initialLsOnline: true,
            client: client,
            idempotencyManager: idem
        )

        // 1. 跨两轮轮询持久化消费集合：先仅落盘首条 u-dup-1，下一轮追加 t-dup-1 时绝不二次消费 u-dup-1 (thr-1079 P0-1 / P1-1)
        client.sendHandler = { _, req in
            let json = ##"""
            {"ok":true,"sent":true,"deduplicated":false,"clientRequestId":"\##(req.clientRequestId)","coordinatorId":"\##(req.coordinatorId)","sentAt":"2026-12-14T00:00:00Z"}
            """##
            return try JSONDecoder().decode(CoordinatorSendResponse.self, from: Data(json.utf8))
        }
        let serverItemsBox = LockedBox([TranscriptItemDTO(id: "base-0", kind: "assistant", text: "Ready")])
        let serverRunningBox = LockedBox(false)
        client.messagesWithStampHandler = { _, scopeKey, coordId, _, _, _ in
            let running = serverRunningBox.get()
            let current = serverItemsBox.get()
            return CoordinatorMessagesResponse(
                scopeKey: scopeKey ?? "/repo/r2",
                coordinatorId: coordId,
                projectName: "RepoR2",
                lsOnline: true,
                waitingForUserLocked: false,
                liveState: CoordinatorLiveDTO(
                    conversationId: coordId,
                    runState: running ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE",
                    isRunning: running
                ),
                items: current,
                unchanged: false,
                stamp: "st-\(current.count)-\(running ? 1 : 0)"
            )
        }
        await vm.loadMessages(refresh: false)

        vm.composerText = "1"
        let r2SentFirst = await vm.sendDraft()
        XCTAssertTrue(r2SentFirst)
        vm.composerText = "1"
        let r2SentSecond = await vm.sendDraft()
        XCTAssertTrue(r2SentSecond)
        XCTAssertEqual(vm.optimisticMessages.count, 2)

        // 轮询 N：仅 u-dup-1 落盘（无 trace）-> 仅消费第 1 条，记录 consumedOptimisticServerIds["u-dup-1"]
        serverRunningBox.set(true)
        serverItemsBox.set([
            TranscriptItemDTO(id: "base-0", kind: "assistant", text: "Ready"),
            TranscriptItemDTO(id: "u-dup-1", kind: "user", text: "1"),
        ])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertEqual(vm.optimisticMessages.count, 1)

        // 轮询 N+1：追加 t-dup-1（第 2 条仍未落盘）-> 不得二次消费 u-dup-1，也不得因 trace 误消第 2 条
        serverItemsBox.set([
            TranscriptItemDTO(id: "base-0", kind: "assistant", text: "Ready"),
            TranscriptItemDTO(id: "u-dup-1", kind: "user", text: "1"),
            TranscriptItemDTO(id: "t-dup-1", kind: "trace", activeHeader: "思考中"),
        ])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertEqual(vm.optimisticMessages.count, 1, "跨轮不得二次消费已被首条占用的 u-dup-1，且 postBaseline 含 user 项时不得被 trace 误消")

        // 轮询 N+2：第 2 条 u-dup-2 落盘后归零
        serverItemsBox.set([
            TranscriptItemDTO(id: "base-0", kind: "assistant", text: "Ready"),
            TranscriptItemDTO(id: "u-dup-1", kind: "user", text: "1"),
            TranscriptItemDTO(id: "t-dup-1", kind: "trace", activeHeader: "思考中"),
            TranscriptItemDTO(id: "u-dup-2", kind: "user", text: "1"),
        ])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertTrue(vm.optimisticMessages.isEmpty)

        // 2. 纯因果基线验证（免疫宿主机与手机端 ±60s 时钟差）：
        // 2a) 发送时服务端处于运行态 (wasRunningAtSend=true)，即使后续 trace 的 createdAt 超前客户端 +60s，绝不提前误消
        let futureISO = ISO8601DateFormatter().string(from: Date().addingTimeInterval(60))
        vm.composerText = "run-clock-ahead"
        let sentAhead = await vm.sendDraft()
        XCTAssertTrue(sentAhead)
        XCTAssertEqual(vm.optimisticMessages.count, 1)

        serverItemsBox.set(serverItemsBox.get() + [
            TranscriptItemDTO(id: "t-ahead-60s", kind: "trace", activeHeader: "旧任务收尾", createdAt: futureISO),
        ])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertEqual(vm.optimisticMessages.count, 1, "wasRunningAtSend=true 时即便宿主机时钟快 +60s 也不得误消未落盘乐观气泡")

        serverItemsBox.set(serverItemsBox.get() + [
            TranscriptItemDTO(id: "u-ahead", kind: "user", text: "run-clock-ahead"),
        ])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertTrue(vm.optimisticMessages.isEmpty)

        // 2b) 发送时服务端处于空闲态 (wasRunningAtSend=false)，即使助手回复 createdAt 落后客户端 -60s，仍可因果确认消除
        serverRunningBox.set(false)
        await vm.loadMessages(refresh: false, silent: true)
        let pastISO = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-60))
        vm.composerText = "idle-headless-clock-behind"
        let sentBehind = await vm.sendDraft()
        XCTAssertTrue(sentBehind)
        serverItemsBox.set(serverItemsBox.get() + [
            TranscriptItemDTO(id: "a-behind-60s", kind: "assistant", text: "Done", createdAt: pastISO),
        ])
        await vm.loadMessages(refresh: false, silent: true)
        XCTAssertTrue(vm.optimisticMessages.isEmpty, "wasRunningAtSend=false 且基线后无 user 项的进展步骤应无视宿主机时钟落后直接消解")

        // 2c) ThreadChatViewModel 对称持久化消费集合验证
        let threadClient = MockAPTRemoteClient()
        let threadItemsBox = LockedBox([TranscriptItemDTO(id: "th-0", kind: "assistant", text: "Thread Ready")])
        threadClient.threadMessagesWithStampHandler = { _, scopeKey, threadId, _, _ in
            let current = threadItemsBox.get()
            return ThreadMessagesResponse(
                scopeKey: scopeKey,
                threadId: threadId,
                status: "running",
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true),
                messages: current,
                unchanged: false,
                stamp: "tst-\(current.count)"
            )
        }
        let threadVM = ThreadChatViewModel(
            host: host,
            scopeKey: "/repo/r2",
            coordinatorId: "coord-r2",
            threadId: "thr-900",
            titleHint: "R2 Thread",
            initialLsOnline: true,
            client: threadClient,
            idempotencyManager: idem
        )
        await threadVM.loadMessages()
        threadVM.composerText = "1"
        let threadSentFirst = await threadVM.sendDraft()
        XCTAssertTrue(threadSentFirst)
        threadVM.composerText = "1"
        let threadSentSecond = await threadVM.sendDraft()
        XCTAssertTrue(threadSentSecond)

        threadItemsBox.set([
            TranscriptItemDTO(id: "th-0", kind: "assistant", text: "Thread Ready"),
            TranscriptItemDTO(id: "tu-1", kind: "user", text: "1"),
        ])
        await threadVM.loadMessages(silent: true)
        XCTAssertEqual(threadVM.optimisticMessages.count, 1)

        threadItemsBox.set([
            TranscriptItemDTO(id: "th-0", kind: "assistant", text: "Thread Ready"),
            TranscriptItemDTO(id: "tu-1", kind: "user", text: "1"),
            TranscriptItemDTO(id: "tt-1", kind: "trace", activeHeader: "执行中"),
        ])
        await threadVM.loadMessages(silent: true)
        XCTAssertEqual(threadVM.optimisticMessages.count, 1)

        threadItemsBox.set(threadItemsBox.get() + [TranscriptItemDTO(id: "tu-2", kind: "user", text: "1")])
        await threadVM.loadMessages(silent: true)
        XCTAssertTrue(threadVM.optimisticMessages.isEmpty)

        // 3. 平滑软键盘动画多帧小步累计收缩（单帧 20~25pt <= 48pt，累计 70pt > 48pt）重锚并保近底态 (thr-1079 P2-1)
        let tracker = ChatScrollTracker()
        var reanchorCount = 0
        XCTAssertTrue(tracker.isNearBottom)

        tracker.processScrollGeometry(
            oldMetrics: ChatScrollGeometryMetrics(isNearBottom: true, viewportHeightBucket: 700),
            newMetrics: ChatScrollGeometryMetrics(isNearBottom: true, viewportHeightBucket: 675),
            onReanchor: { reanchorCount += 1 }
        )
        XCTAssertEqual(reanchorCount, 0)
        XCTAssertTrue(tracker.isNearBottom)

        // 动画中段 bottomInset 增大导致瞬时 isNearBottom 变 false，单步收缩仍 < 48pt，须抑制 false 并保留参考高度
        tracker.processScrollGeometry(
            oldMetrics: ChatScrollGeometryMetrics(isNearBottom: true, viewportHeightBucket: 675),
            newMetrics: ChatScrollGeometryMetrics(isNearBottom: false, viewportHeightBucket: 655),
            onReanchor: { reanchorCount += 1 }
        )
        XCTAssertEqual(reanchorCount, 0)
        XCTAssertTrue(tracker.isNearBottom, "软键盘逐帧收缩期间不得丢失近底态")

        // 下一帧累计收缩达 70pt > 48pt：触发重锚且保持近底
        tracker.processScrollGeometry(
            oldMetrics: ChatScrollGeometryMetrics(isNearBottom: false, viewportHeightBucket: 655),
            newMetrics: ChatScrollGeometryMetrics(isNearBottom: false, viewportHeightBucket: 630),
            onReanchor: { reanchorCount += 1 }
        )
        XCTAssertEqual(reanchorCount, 1)
        XCTAssertTrue(tracker.isNearBottom)

        // 视口高度稳定后的主动上滑（非收缩帧）须如实切换 isNearBottom = false，不误触发重锚
        tracker.processScrollGeometry(
            oldMetrics: ChatScrollGeometryMetrics(isNearBottom: true, viewportHeightBucket: 630),
            newMetrics: ChatScrollGeometryMetrics(isNearBottom: false, viewportHeightBucket: 630),
            onReanchor: { reanchorCount += 1 }
        )
        XCTAssertEqual(reanchorCount, 1)
        XCTAssertFalse(tracker.isNearBottom)

        // 4. 小幅稳态收缩（<= 48pt）后再主动上滑超过 188pt（isBeyondSuppressZone=true）或局部回弹时，绝不锁死 isNearBottom = true (thr-1082 P2-1)
        let recoveryTracker = ChatScrollTracker()
        var recoveryReanchors = 0
        recoveryTracker.processScrollGeometry(
            oldMetrics: ChatScrollGeometryMetrics(isNearBottom: true, viewportHeightBucket: 700),
            newMetrics: ChatScrollGeometryMetrics(isNearBottom: true, viewportHeightBucket: 675),
            onReanchor: { recoveryReanchors += 1 }
        )
        XCTAssertEqual(recoveryReanchors, 0)
        XCTAssertTrue(recoveryTracker.isNearBottom)

        // 局部回弹（675 -> 685，仍 < 700）应立即刷新参考高度与近底状态
        recoveryTracker.processScrollGeometry(
            oldMetrics: ChatScrollGeometryMetrics(isNearBottom: true, viewportHeightBucket: 675),
            newMetrics: ChatScrollGeometryMetrics(isNearBottom: false, isBeyondSuppressZone: false, viewportHeightBucket: 685),
            onReanchor: { recoveryReanchors += 1 }
        )
        XCTAssertFalse(recoveryTracker.isNearBottom, "局部回弹（>= oldHeight）必须立刻解除近底抑制")

        // 重新回到底部后先发生 <= 48pt 小缩进（700 -> 680），即使后续微缩 1pt 且距离超过 188pt（isBeyondSuppressZone=true）也必须解锁
        let suppressZoneTracker = ChatScrollTracker()
        var suppressZoneReanchors = 0
        suppressZoneTracker.processScrollGeometry(
            oldMetrics: ChatScrollGeometryMetrics(isNearBottom: true, viewportHeightBucket: 700),
            newMetrics: ChatScrollGeometryMetrics(isNearBottom: true, viewportHeightBucket: 680),
            onReanchor: { suppressZoneReanchors += 1 }
        )
        suppressZoneTracker.processScrollGeometry(
            oldMetrics: ChatScrollGeometryMetrics(isNearBottom: true, isBeyondSuppressZone: false, viewportHeightBucket: 680),
            newMetrics: ChatScrollGeometryMetrics(isNearBottom: false, isBeyondSuppressZone: true, viewportHeightBucket: 679),
            onReanchor: { suppressZoneReanchors += 1 }
        )
        XCTAssertEqual(suppressZoneReanchors, 0)
        XCTAssertFalse(suppressZoneTracker.isNearBottom, "超出 188pt 抑制区即使伴随微缩也必须解除 isNearBottom 锁定")
        XCTAssertTrue(
            ChatScrollTracker.isBeyondSuppressZone(
                contentHeight: 2000,
                containerHeight: 800,
                contentOffsetY: 1160,
                topInset: 104,
                bottomInset: 150
            )
        )
    }
}

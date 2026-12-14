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
}

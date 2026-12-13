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
}

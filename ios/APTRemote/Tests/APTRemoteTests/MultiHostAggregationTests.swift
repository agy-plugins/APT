import XCTest
@testable import APTRemote

@MainActor
final class MultiHostAggregationTests: XCTestCase {
    func testSingleHostTimeoutIsolatesHangingHostAndPreservesSWRSnapshot() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("apt-swr-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let hostA = HostProfile(id: UUID(), name: "Home-PC", origin: "https://home.ts.net", role: .control, deviceId: "dA")
        let hostB = HostProfile(id: UUID(), name: "Hanging-PC", origin: "https://hang.ts.net", role: .control, deviceId: "dB")
        let hostC = HostProfile(id: UUID(), name: "Lab-Server", origin: "https://lab.ts.net", role: .control, deviceId: "dC")

        let cache = NonSensitiveSWRStore(directoryURL: tempDir)
        cache.saveHosts([hostA, hostB, hostC])
        let oldProjectB = ProjectSummaryDTO(scopeKey: "/repo/b", coordinatorId: "cB", projectName: "CachedProjB")
        cache.saveMetadataSnapshots([
            hostB.id: HostRuntimeSnapshot(
                hostId: hostB.id,
                hostName: hostB.name,
                status: .online,
                lsOnline: true,
                apiRevision: 42,
                role: .control,
                projectCount: 1,
                projects: [oldProjectB]
            ),
        ])

        let client = MockAPTRemoteClient()
        client.summaryHandler = { host in
            if host.id == hostA.id {
                try? await Task.sleep(for: .milliseconds(15))
                return HostSummaryResponse(
                    hostName: "Home-PC",
                    lsOnline: true,
                    apiRevision: 42,
                    projectCount: 1,
                    activeThreadCount: 2,
                    runningThreadCount: 1,
                    pendingDecisionCount: 0,
                    openTodoCount: 3,
                    projects: [ProjectSummaryDTO(scopeKey: "/repo/a", coordinatorId: "cA", projectName: "ProjA")]
                )
            }
            if host.id == hostB.id {
                // 模拟永久挂起主机
                try await Task.sleep(for: .seconds(20))
                return HostSummaryResponse(hostName: "Hanging-PC", lsOnline: true)
            }
            // Host C: 返回 503 LS_OFFLINE（注意在 /summary 即使 lsOnline=false 也正常返回快照）
            return HostSummaryResponse(
                hostName: "Lab-Server",
                lsOnline: false,
                apiRevision: 42,
                projectCount: 1,
                projects: [ProjectSummaryDTO(scopeKey: "/repo/c", coordinatorId: "cC", projectName: "ProjC")]
            )
        }

        let vault = InMemoryTokenVault(initialTokens: [
            hostA.id: "aptr_tokenA_123456789012345678901234",
            hostB.id: "aptr_tokenB_123456789012345678901234",
            hostC.id: "aptr_tokenC_123456789012345678901234",
        ])

        let store = MultiHostStore(
            client: client,
            tokenVault: vault,
            cacheStore: cache,
            perHostTimeout: .milliseconds(250)
        )
        store.hydrateFromSWR()
        XCTAssertEqual(store.snapshotsByHostId[hostB.id]?.projects.first?.projectName, "CachedProjB")

        await store.refreshAllHosts(reason: .coldStart)

        XCTAssertEqual(store.snapshotsByHostId[hostA.id]?.status, .online)
        XCTAssertEqual(store.snapshotsByHostId[hostC.id]?.status, .lsOffline)
        // 第 1 次超时受 2 次连续失败防抖保护，不立即触发 .unreachable，保留此前缓存元数据
        XCTAssertEqual(store.consecutiveFailureCount(for: hostB.id), 1)
        XCTAssertNotEqual(store.snapshotsByHostId[hostB.id]?.status, .unreachable)
        XCTAssertEqual(store.snapshotsByHostId[hostB.id]?.projects.first?.projectName, "CachedProjB")

        // 第 2 次连续超时达到阈值 (= 2)，才标记 .unreachable，且依然保留缓存项目元数据
        await store.refreshAllHosts(reason: .timer)
        XCTAssertEqual(store.consecutiveFailureCount(for: hostB.id), 2)
        XCTAssertEqual(store.snapshotsByHostId[hostB.id]?.status, .unreachable)
        XCTAssertEqual(store.snapshotsByHostId[hostB.id]?.projects.first?.projectName, "CachedProjB")
        XCTAssertEqual(store.aggregatedProjects.count, 3)

        // SWR 落盘内容绝对不含任何令牌
        let persistedText = try String(contentsOf: tempDir.appendingPathComponent("snapshots.json"), encoding: .utf8)
        XCTAssertFalse(persistedText.contains("aptr_"))
    }

    func testConsecutiveFailureDebounceAndSuccessResetAndAdaptivePollingBackoff() async {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("apt-debounce-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let host = HostProfile(id: UUID(), name: "Aliyun-Relay-PC", origin: "https://shawn.ts.net", role: .control, deviceId: "d1")
        let authHost = HostProfile(id: UUID(), name: "Expired-PC", origin: "https://expired.ts.net", role: .control, deviceId: "d2")
        let cache = NonSensitiveSWRStore(directoryURL: tempDir)
        cache.saveHosts([host, authHost])

        enum Mode: Sendable {
            case online
            case timeout
            case unauthorized
        }
        let hostModeBox = LockedBox<Mode>(.online)

        let client = MockAPTRemoteClient()
        client.summaryHandler = { target in
            if target.id == authHost.id {
                throw APTRemoteError.unauthorized(code: "unauthorized", message: "Token expired")
            }
            switch hostModeBox.get() {
            case .online:
                return HostSummaryResponse(
                    hostName: "Aliyun-Relay-PC",
                    lsOnline: true,
                    apiRevision: 44,
                    projectCount: 1,
                    projects: [ProjectSummaryDTO(scopeKey: "/repo/apt", coordinatorId: "c1", projectName: "APT")]
                )
            case .timeout:
                throw APTRemoteError.timeout(seconds: 10)
            case .unauthorized:
                throw APTRemoteError.unauthorized(code: "unauthorized", message: "Expired")
            }
        }

        let store = MultiHostStore(client: client, tokenVault: InMemoryTokenVault(), cacheStore: cache)
        store.hydrateFromSWR()

        // 先建立健康在线态，同时验证 401 无需防抖立即标记 .unauthorized
        await store.refreshAllHosts(reason: .coldStart)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .online)
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 0)
        XCTAssertEqual(store.snapshotsByHostId[authHost.id]?.status, .unauthorized)

        // 第 1 次超时抖动：保持 .online 与 lsOnline == true，不误报不可达
        hostModeBox.set(.timeout)
        await store.refreshAllHosts(reason: .timer)
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 1)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .online)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.lsOnline, true)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.projects.first?.projectName, "APT")

        // 第 2 次连续超时：触发 .unreachable（即便此前 coordinator/threads 在线，不可达宿主也不得阻塞空闲 27s 退避）
        await store.refreshAllHosts(reason: .timer)
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 2)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .unreachable)
        XCTAssertFalse(store.isAnyCoordinatorRunning)
        XCTAssertFalse(store.hasAnyReachableRunningThreads)

        // 401 宿主不得保留错误失败计数阻塞为瞬时抖动 (thr-1036 P1-2)
        XCTAssertEqual(store.consecutiveFailureCount(for: authHost.id), 0)

        // 不可达退避冷却期内，.timer 轮询自动跳过（不打后端）；.manual 手动刷新可立即探测并恢复 .online
        hostModeBox.set(.online)
        await store.refreshAllHosts(reason: .timer)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .unreachable)

        await store.refreshAllHosts(reason: .manual)
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 0)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .online)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.lsOnline, true)

        // 轮询退避节奏校验：空闲总控页不高频打中继，单次瞬时抖动放宽至 10s，长期不可达退避 27s
        XCTAssertEqual(
            MultiHostStore.adaptivePollingIntervalSeconds(destination: .chat, isAnyCoordinatorRunning: false, hasRunningThreads: false),
            18
        )
        XCTAssertEqual(
            MultiHostStore.adaptivePollingIntervalSeconds(destination: .chat, isAnyCoordinatorRunning: true, hasRunningThreads: false),
            12
        )
        XCTAssertEqual(
            MultiHostStore.adaptivePollingIntervalSeconds(destination: .chat, isAnyCoordinatorRunning: false, hasRunningThreads: false, hasTransientFailure: true),
            10
        )
        XCTAssertEqual(
            MultiHostStore.adaptivePollingIntervalSeconds(destination: .inbox, isAnyCoordinatorRunning: false, hasRunningThreads: false, hasUnreachableHost: true),
            27
        )
    }

    func testRateLimit429IsolatesOnlyAffectedHost() async {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("apt-429-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let hostA = HostProfile(id: UUID(), name: "A", origin: "https://a.ts.net", role: .control, deviceId: "dA")
        let hostB = HostProfile(id: UUID(), name: "B", origin: "https://b.ts.net", role: .control, deviceId: "dB")
        let cache = NonSensitiveSWRStore(directoryURL: tempDir)
        cache.saveHosts([hostA, hostB])

        let client = MockAPTRemoteClient()
        client.summaryHandler = { host in
            if host.id == hostA.id {
                throw APTRemoteError.rateLimited(retryAfterSec: 15, message: "Rate limit exceeded")
            }
            return HostSummaryResponse(hostName: "B", lsOnline: true, projectCount: 1)
        }

        let store = MultiHostStore(client: client, tokenVault: InMemoryTokenVault(), cacheStore: cache)
        store.hydrateFromSWR()
        await store.refreshAllHosts(reason: .manual)

        XCTAssertEqual(store.snapshotsByHostId[hostA.id]?.status, .rateLimited)
        XCTAssertTrue(store.isHostInCooldown(hostA.id))
        XCTAssertFalse(store.isHostInCooldown(hostB.id))
        XCTAssertEqual(store.snapshotsByHostId[hostB.id]?.status, .online)
    }

    func testResolveDecisionPreservesOptionSemanticsFields() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("apt-decision-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let host = HostProfile(id: UUID(), name: "Home", origin: "https://home.ts.net", role: .control, deviceId: "d1")
        let cache = NonSensitiveSWRStore(directoryURL: tempDir)
        cache.saveHosts([host])

        let client = MockAPTRemoteClient()
        let store = MultiHostStore(client: client, tokenVault: InMemoryTokenVault(), cacheStore: cache)
        store.hydrateFromSWR()

        let option = DecisionOptionDTO(
            id: "merge_and_archive",
            label: "合入 dev 并归档",
            action: "send_to_coordinator",
            message: "请将 thr-971 提交合入 dev 并归档线程",
            style: "primary"
        )
        let decision = RemoteDecisionDTO(
            id: "auto:thr-971",
            source: "auto",
            autoKind: "unmerged_worktree",
            lastCommit: "3ec07da",
            threadId: "thr-971",
            title: "合入隔离分支改动",
            summary: "等待用户确认合入与验收归档",
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            projectName: "APT",
            options: [option]
        )

        try await store.resolveDecision(host: host, decision: decision, option: option)

        let req = try XCTUnwrap(client.recordedResolveDecisionRequests.first)
        XCTAssertNil(req.decisionId)
        XCTAssertEqual(req.optionId, "merge_and_archive")
        XCTAssertEqual(req.action, "send_to_coordinator")
        XCTAssertEqual(req.message, "请将 thr-971 提交合入 dev 并归档线程")
        XCTAssertEqual(req.label, "合入 dev 并归档")
        XCTAssertEqual(req.title, "合入隔离分支改动")
        XCTAssertEqual(req.summary, "等待用户确认合入与验收归档")
        XCTAssertEqual(req.autoKind, "unmerged_worktree")
        XCTAssertEqual(req.lastCommit, "3ec07da")
    }

    func testMarkHostUnauthorizedColdStartCreatesSnapshotWithoutCache() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("apt-p0-unauth-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let host = HostProfile(id: UUID(), name: "Cold-PC", origin: "https://cold.ts.net", role: .control, deviceId: "d1")
        let cache = NonSensitiveSWRStore(directoryURL: tempDir)
        cache.saveHosts([host])

        let store = MultiHostStore(client: MockAPTRemoteClient(), tokenVault: InMemoryTokenVault(), cacheStore: cache)
        store.hydrateFromSWR()

        // snapshotsByHostId[host.id] == nil 时直接调用 markHostUnauthorized 也必须构造 .unauthorized 并写盘 SWR
        XCTAssertNil(store.snapshotsByHostId[host.id])
        store.markHostUnauthorized(host.id, message: "凭证已吊销")
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .unauthorized)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.errorMessage, "凭证已吊销")
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 0)
        XCTAssertEqual(cache.loadSnapshots()[host.id]?.status, .unauthorized)
    }

    func testCancellationSafetyReachableRunningThreadsSingleFlightAndGenerationGuard() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("apt-p0-cancel-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let host = HostProfile(id: UUID(), name: "Cold-PC", origin: "https://cold.ts.net", role: .control, deviceId: "d1")
        let cache = NonSensitiveSWRStore(directoryURL: tempDir)
        cache.saveHosts([host])

        let client = MockAPTRemoteClient()
        let store = MultiHostStore(client: client, tokenVault: InMemoryTokenVault(), cacheStore: cache)
        store.hydrateFromSWR()

        // 1. 建立健康在线态且带活跃总控快照，随后验证 CancellationError / URLError(.cancelled) 绝不计入失败防抖
        client.summaryHandler = { _ in
            HostSummaryResponse(
                hostName: "Cold-PC",
                lsOnline: true,
                apiRevision: 44,
                projectCount: 1,
                activeThreadCount: 1,
                runningThreadCount: 1,
                projects: [
                    ProjectSummaryDTO(
                        scopeKey: "/repo/apt",
                        coordinatorId: "c1",
                        projectName: "APT",
                        activeThreadCount: 1,
                        runningThreadCount: 1,
                        coordinatorLive: CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true)
                    ),
                ]
            )
        }
        await store.refreshAllHosts(reason: .manual)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .online)
        XCTAssertTrue(store.isAnyCoordinatorRunning)
        XCTAssertTrue(store.hasAnyReachableRunningThreads)

        client.summaryHandler = { _ in
            throw URLError(.cancelled)
        }
        await store.refreshAllHosts(reason: .timer)
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 0)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .online)

        // 2. 连续 2 次超时触发 .unreachable 后，isAnyCoordinatorRunning 与 hasAnyReachableRunningThreads 立即忽略离线缓存 (thr-1034 P1-3)
        client.summaryHandler = { _ in
            throw APTRemoteError.timeout(seconds: 10)
        }
        await store.refreshAllHosts(reason: .manual)
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 1)
        await store.refreshAllHosts(reason: .manual)
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 2)
        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .unreachable)
        XCTAssertFalse(store.isAnyCoordinatorRunning)
        XCTAssertFalse(store.hasAnyReachableRunningThreads)

        // 4. 并发 refreshAllHosts 单飞互斥与宿主重配对代际隔离 (thr-1034 P1-4 / thr-1036 P2-1/P2-2)
        client.summaryHandler = { _ in
            HostSummaryResponse(hostName: "Cold-PC", lsOnline: true, apiRevision: 44, projectCount: 0, projects: [])
        }
        await store.refreshAllHosts(reason: .manual)
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 0)

        let callCount = LockedBox(0)
        client.summaryHandler = { _ in
            callCount.mutate { $0 += 1 }
            try await Task.sleep(for: .milliseconds(40))
            throw APTRemoteError.timeout(seconds: 10)
        }
        async let r1: Void = store.refreshAllHosts(reason: .manual)
        async let r2: Void = store.refreshAllHosts(reason: .manual)
        _ = await (r1, r2)
        XCTAssertEqual(callCount.get(), 1)
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 1)

        // 先恢复清零计数，再验证代际隔离：请求在途时重新配对覆盖宿主，旧错误结果不得覆盖新代际或增加失败计数
        client.summaryHandler = { _ in
            HostSummaryResponse(hostName: "Cold-PC", lsOnline: true, apiRevision: 44, projectCount: 0, projects: [])
        }
        await store.refreshAllHosts(reason: .manual)
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 0)

        struct AsyncSignalGate: Sendable {
            var signaled = false
            var waiter: CheckedContinuation<Void, Never>?
        }
        let startedGate = LockedBox(AsyncSignalGate())
        let releaseGate = LockedBox(AsyncSignalGate())

        client.summaryHandler = { target in
            if target.deviceId == "dev_1" {
                return HostSummaryResponse(hostName: "Cold-PC-New", lsOnline: true, apiRevision: 44, projectCount: 0, projects: [])
            }
            startedGate.mutate { state -> CheckedContinuation<Void, Never>? in
                state.signaled = true
                let w = state.waiter
                state.waiter = nil
                return w
            }?.resume()
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                let alreadyReleased = releaseGate.mutate { state -> Bool in
                    if state.signaled {
                        return true
                    }
                    state.waiter = c
                    return false
                }
                if alreadyReleased {
                    c.resume()
                }
            }
            throw APTRemoteError.unauthorized(code: "unauthorized", message: "Stale 401")
        }
        let inFlightTask = Task {
            await store.refreshAllHosts(reason: .manual)
        }
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            let alreadyStarted = startedGate.mutate { state -> Bool in
                if state.signaled {
                    return true
                }
                state.waiter = c
                return false
            }
            if alreadyStarted {
                c.resume()
            }
        }
        _ = try await store.pairWithHost(
            originURL: try XCTUnwrap(URL(string: "https://cold.ts.net")),
            pairToken: "pair_token_new",
            shortCode: nil,
            fallbackHostName: "Cold-PC-New",
            deviceName: "iPhone",
            replacingHostId: host.id
        )
        releaseGate.mutate { state -> CheckedContinuation<Void, Never>? in
            state.signaled = true
            let w = state.waiter
            state.waiter = nil
            return w
        }?.resume()
        await inFlightTask.value

        XCTAssertEqual(store.snapshotsByHostId[host.id]?.status, .online)
        XCTAssertEqual(store.consecutiveFailureCount(for: host.id), 0)
    }
}
